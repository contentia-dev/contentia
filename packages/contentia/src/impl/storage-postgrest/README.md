# PostgREST

`contentia/storage/postgrest` is a `StorageRepository` on one Postgres table through the
[PostgREST API](https://docs.postgrest.org/en/stable/). It works with the `/rest/v1` endpoint every
Supabase project exposes and with a self-hosted PostgREST. It only needs `fetch`: no Postgres driver
or connection pool, so it runs on edge runtimes too.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { PostgrestStorageRepository } from 'contentia/storage/postgrest';

const repo = new PostgrestStorageRepository({
  url: process.env.SUPABASE_URL! + '/rest/v1', // https://<project-ref>.supabase.co/rest/v1
  tableName: 'contentia_storage',
  auth: { anonKey: process.env.SUPABASE_ANON_KEY! },
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                           |
| ---------------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------- |
| `url`                  | yes      | —                           | PostgREST base URL. Trailing slashes are stripped.                                    |
| `tableName`            | yes      | —                           | Table holding the rows. Case-sensitive.                                               |
| `schema`               | no       | `'public'`                  | Sent as `Accept-Profile` and `Content-Profile`.                                       |
| `auth.anonKey`         | one of   | —                           | Anon or service-role key, sent as `apikey` and as the Bearer token.                   |
| `auth.tokenProvider`   | one of   | —                           | `() => string \| Promise<string>`, called before every request in place of `anonKey`. |
| `auth.userJwt`         | no       | —                           | User JWT sent as the Bearer token instead, while `apikey` keeps the key.              |
| `auth.headers`         | no       | —                           | Extra headers merged into every request.                                              |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                                            |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.                       |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                                |
| `fetch`                | no       | `globalThis.fetch`          | `fetch` implementation, for tests and runtimes without a global.                      |

The constructor throws if neither `auth.anonKey` nor `auth.tokenProvider` is set. Every request
carries both `apikey` and `Authorization: Bearer`. Supabase needs both; with `userJwt`, Supabase
applies [row-level security](https://supabase.com/docs/guides/auth/row-level-security) as that user.

### Table schema

The repository never runs DDL. Create the table first, in Supabase Studio or with `psql`:

```sql
create table contentia_storage (
  id uuid primary key default gen_random_uuid(),
  "Parent"     text not null,
  "Name"       text not null,
  "Path"       text not null unique,
  "Type"       text not null check ("Type" in ('file','folder')),
  "Extension"  text,
  "Content"    text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index contentia_storage_parent_idx on contentia_storage ("Parent");
```

The repository uses the capitalised column names in its filters, so quote them in the DDL to keep
the case. `Name` includes the extension for objects (`hello.md`); `Path` is the key without it.

## Operations

| Operation                    | PostgREST requests                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | one `GET` with `Type=eq.file&Parent=eq.&or=(Name.eq."hello.md",…)`, one condition per registered extension            |
| `getFolder('notes')`         | one `GET` with `Type=eq.folder&Path=eq.notes`                                                                         |
| `listAtomSummaries('notes')` | a folder lookup (skipped at the root), then `GET ?Parent=eq.notes&order=Path.asc&limit=1000&offset=…` pages per level |
| `createObject`               | duplicate check, a lookup and possibly a `POST` per ancestor folder, one `POST`                                       |
| `updateObject`               | lookup, one `PATCH ?Path=eq.<key>&updated_at=eq.<revision>` setting `Content` and `updated_at`                        |
| `removeAtoms(keys)`          | per key a folder lookup, then a children check or object lookup; then one `DELETE ?Path=in.(…)`                       |

Writes send `Prefer: return=representation` and build their result from the rows PostgREST returns,
so they don't read the row back.

Values inside `in.(…)` and `or=(…)` are double-quoted with `"` and `\` backslash-escaped, so keys
can contain PostgREST's reserved characters (`,` `.` `:` `*` `(` `)`). A top-level filter such as
`Parent=eq.<value>` takes the rest of the parameter as the value and is sent unquoted. The exported
`quotePostgrestValue` does the quoting for your own filters.

## Behaviour notes

- **Revisions.** `metadata.revisionId` is the row's `updated_at`. Every write sets `updated_at` to
  now, or 1 ms past the current value when the clock hasn't moved, so the revision changes on every
  write. `updateObject` with `metadata.revisionId` fails with `VersionMismatchError` when the row is
  at another revision.
- **Concurrent writes.** Every `PATCH` filters on the `updated_at` it read, so a write that raced
  another one matches no row. With a `revisionId` that fails with `VersionMismatchError`; without
  one, `updateObject` reads the row again and retries, up to three attempts. A concurrent
  `createObject` of the same key fails on the unique `Path` (409, `23505`) with
  `EntryAlreadyExistsError`; `createOrUpdateObject` then updates the row instead.
- **Row-level security.** Postgres skips rows that a policy's `USING` clause rejects without an
  error, so the repository checks what each write returned. An `updateObject` that matched no row
  fails with `NotFoundError` if the row is gone and `ForbiddenError` if it is still there. A
  `removeAtoms` key whose row the `DELETE` didn't return is skipped the same way, with a recoverable
  `NotFoundError` or `ForbiddenError`. An `INSERT` that a policy rejects fails with `ForbiddenError`
  (or `AuthenticationError` for the anonymous role).
- **Listings.** Each folder level is read in pages of up to 1000 rows ordered by `Path`, with
  `Prefer: count=exact`, until the total from `Content-Range` is reached. A server-side row cap
  (`db-max-rows`, Supabase's API "Max rows") smaller than the page size only means more pages.
  Listing a folder with no folder row completes with `total: 0` and a recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`. Empty
  folders are removed. All resolved keys go in one `DELETE`; if the request fails, every one of them
  is reported as skipped with its error.
- **Folders.** `createObject` and `createFolder` insert a `folder` row for every missing ancestor.
  An object and a folder can't share a key, because both use it as `Path`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full folder listing. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| Response                                 | Error                                        |
| ---------------------------------------- | -------------------------------------------- |
| network error                            | `ServiceUnavailableError`                    |
| 401                                      | `AuthenticationError`                        |
| 403                                      | `ForbiddenError` (RLS or grant denial)       |
| 404 (table or endpoint not found)        | `InternalError`; check `url` and `tableName` |
| 409 with code `23505`                    | `EntryAlreadyExistsError`                    |
| other 409                                | `ConflictError`                              |
| 429                                      | `TooManyRequestsError`                       |
| 5xx                                      | `ServiceUnavailableError`                    |
| other non-2xx, or a body that isn't JSON | `InternalError`                              |
| stored content the serializer rejects    | `InvalidData`                                |

The key is never part of the URL, so a 404 always means a wrong table or endpoint, never a missing
key. A key that doesn't exist is an empty result, which the repository reports as `NotFoundError`.
