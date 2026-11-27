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

| Operation                    | PostgREST requests                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | one `GET` with `Type=eq.file&Parent=eq.&or=(Name.eq.hello.md,…)`, one clause per registered extension |
| `getFolder('notes')`         | one `GET` with `Type=eq.folder&Path=eq.notes`                                                         |
| `listAtomSummaries('notes')` | a folder lookup (skipped at the root), then `GET ?Parent=eq.notes` per level                          |
| `createObject`               | duplicate check, a lookup and possibly a `POST` per ancestor folder, one `POST`, read-back            |
| `updateObject`               | lookup, one `PATCH ?Path=eq.<key>` setting `Content` and `updated_at`, read-back                      |
| `removeAtoms(keys)`          | per key a folder lookup, then a children check or object lookup; then one `DELETE ?Path=in.(…)`       |

The exported `encodePostgrestValue` URL-encodes a value for your own filters.

## Behaviour notes

- **Missing folders.** Listing a folder with no folder row completes with `total: 0` and a
  recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`. All
  resolved keys go in one `DELETE`; if it fails, every one of them is reported as skipped. The
  repository doesn't check how many rows a `PATCH` or `DELETE` affected, so a write that row-level
  security filters out without an error still counts as done.
- **Listings are one request.** A folder level is a single `GET` with no `limit`. A server-side row
  cap (Supabase's API "Max rows" setting) truncates larger folders.
- **No optimistic concurrency.** `metadata.revisionId` is the row's `updated_at`, but it isn't
  checked on write.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported.

## Errors

| Response      | Error                                  |
| ------------- | -------------------------------------- |
| network error | `ServiceUnavailableError`              |
| 401           | `AuthenticationError`                  |
| 403           | `ForbiddenError` (RLS or grant denial) |
| 404           | `NotFoundError`                        |
| 429           | `TooManyRequestsError`                 |
| 5xx           | `ServiceUnavailableError`              |
| other non-2xx | `InternalError`                        |
