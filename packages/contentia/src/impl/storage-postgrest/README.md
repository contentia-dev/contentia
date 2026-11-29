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
  id           uuid primary key default gen_random_uuid(),
  "Parent"     text not null,
  "Name"       text not null,
  "Path"       text not null,
  "Type"       text not null check ("Type" in ('file', 'folder')),
  "Extension"  text,
  "Content"    text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  "ParentType" text generated always as (case when "Parent" <> '' then 'folder' end) stored,
  unique ("Type", "Path"),
  foreign key ("ParentType", "Parent") references contentia_storage ("Type", "Path")
);
create index contentia_storage_parent_idx on contentia_storage ("Parent");
```

The repository uses the capitalised column names in its filters, so quote them in the DDL to keep
the case. `Name` includes the extension for objects (`hello.md`); `Path` is the key without it.

`unique ("Type", "Path")` allows one object and one folder per key, so `notes` can be both. The
foreign key ties every row below the root to its folder's row: `"ParentType"` is `'folder'` for
those rows and `null` at the root, where nothing is checked. Postgres then refuses to delete a
folder that still has rows in it, and to insert a row into a folder that is gone (both `23503`).

## Operations

| Operation                    | PostgREST requests                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | one `GET` with `Type=eq.file&Parent=eq.&or=(Name.eq."hello.md",…)`, one condition per registered extension              |
| `getFolder('notes')`         | one `GET` with `Type=eq.folder&Path=eq.notes`                                                                           |
| `listAtomSummaries('notes')` | a folder lookup (skipped at the root), then `GET ?Parent=eq.notes&order=Path.asc&limit=1000&offset=…` pages per level   |
| `createObject`               | duplicate check, then one `POST ?on_conflict=Type,Path` of the object and every folder above it                         |
| `createFolder`               | one `POST ?on_conflict=Type,Path` of the folder and every folder above it                                               |
| `updateObject`               | lookup, one `PATCH ?Type=eq.file&Path=eq.<key>&updated_at=eq.<revision>` setting `Content` and `updated_at`             |
| `removeAtoms(keys)`          | per key a folder lookup, then a children check or object lookup; one `DELETE ?Type=eq.file&Path=in.(…)`, one per folder |

Writes send `Prefer: return=representation` and build their result from the rows PostgREST returns,
so they don't read the row back. The `POST`s also send `Prefer: resolution=ignore-duplicates`: one
`INSERT … ON CONFLICT ("Type", "Path") DO NOTHING` writes the missing rows and skips the ones that
exist, and returns only what it inserted.

Values inside `in.(…)` and `or=(…)` are double-quoted with `"` and `\` backslash-escaped, so keys
can contain PostgREST's reserved characters (`,` `.` `:` `*` `(` `)`). A top-level filter such as
`Parent=eq.<value>` takes the rest of the parameter as the value and is sent unquoted. The exported
`quotePostgrestValue` does the quoting for your own filters.

## Behaviour notes

- **Revisions.** `metadata.revisionId` is the row's `updated_at`. Every write sets `updated_at` to
  now, or 1 ms past the current value when the clock hasn't moved, so the revision changes on every
  write. `updateObject` with `metadata.revisionId` fails with `VersionMismatchError` when the row is
  at another revision.
- **Blind updates.** Every `PATCH` filters on the `updated_at` it read. Without a `revisionId`, an
  `updateObject` that matched no row because another write landed first reads the row again and
  retries, up to three attempts. `createOrUpdateObject` that loses a create race updates the row
  instead.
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
  folders are removed. The objects go in one `DELETE`; if it fails, every key of the call is
  reported as skipped with its error. Each folder gets a `DELETE` of its own. A key that is both an
  object and a folder resolves to the folder.
- **Folders.** `createObject` and `createFolder` insert a `folder` row for every missing ancestor,
  in the same statement as the object. If a folder above the key is removed while that statement
  runs, the foreign key fails it, and it is retried up to three times; the retry inserts the folder
  again.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full folder listing. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares all three preconditions `enforced`, given the table
schema above. Each check is part of the statement that writes, and Postgres resolves two statements
that race on the same rows: the second waits for the first and sees what it did.

| Precondition | Value      | Why                                                                                                                                                                                                                              |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | The object is inserted with `ON CONFLICT ("Type", "Path") DO NOTHING`. When it already exists, whatever its extension, the insert skips it and `createObject` fails with `EntryAlreadyExistsError`.                              |
| `ifVersion`  | `enforced` | The `PATCH` filters on `updated_at=eq.<revision>`, and every write sets a later `updated_at`. A write that landed after the read leaves it matching no row, and with `metadata.revisionId` it fails with `VersionMismatchError`. |
| `ifEmpty`    | `enforced` | The foreign key makes Postgres refuse the `DELETE` of a folder that has a row in it, even one inserted after the repository's own check. That `DELETE` is skipped with a recoverable `ForbiddenError`.                           |

A table without the foreign key or the `("Type", "Path")` constraint gets none of this: the checks
are then only the lookups before each write.

## Errors

| Response                                 | Error                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| network error                            | `ServiceUnavailableError`                                                       |
| 401                                      | `AuthenticationError`                                                           |
| 403                                      | `ForbiddenError` (RLS or grant denial)                                          |
| 404 (table or endpoint not found)        | `InternalError`; check `url` and `tableName`                                    |
| 409 with code `23505`                    | `EntryAlreadyExistsError`                                                       |
| 409 with code `23503` (foreign key)      | `ConflictError`; a folder `DELETE` reports it as a recoverable `ForbiddenError` |
| other 409                                | `ConflictError`                                                                 |
| 429                                      | `TooManyRequestsError`                                                          |
| 5xx                                      | `ServiceUnavailableError`                                                       |
| other non-2xx, or a body that isn't JSON | `InternalError`                                                                 |
| stored content the serializer rejects    | `InvalidData`                                                                   |

The key is never part of the URL, so a 404 always means a wrong table or endpoint, never a missing
key. A key that doesn't exist is an empty result, which the repository reports as `NotFoundError`.
