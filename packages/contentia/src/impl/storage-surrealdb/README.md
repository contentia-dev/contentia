# SurrealDB

`contentia/storage/surrealdb` is a `StorageRepository` on [SurrealDB](https://surrealdb.com/)
through its HTTP `/sql` endpoint. It only needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare
Workers and in the browser.

Files and folders are records in two tables, with the path as the record id. Every operation is
SurQL posted to `/sql`; record references are built with `type::thing($table, $path)`, so paths with
slashes and dots bind as parameters without escaping.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { SurrealDbDataSource, SurrealDbStorageRepository } from 'contentia/storage/surrealdb';

const repo = new SurrealDbStorageRepository({
  dataSource: new SurrealDbDataSource({
    url: 'http://localhost:8000',
    namespace: 'cms_ns',
    database: 'cms_db',
    auth: { token: process.env.SURREAL_JWT! },
  }),
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### `SurrealDbDataSourceOptions`

| Option      | Required | Default                   | Description                                                      |
| ----------- | -------- | ------------------------- | ---------------------------------------------------------------- |
| `namespace` | yes      | —                         | Sent as the `NS` header on every request.                        |
| `database`  | yes      | —                         | Sent as the `DB` header on every request.                        |
| `url`       | no       | `'http://localhost:8000'` | Base URL. Trailing slashes are stripped.                         |
| `auth`      | no       | —                         | `SurrealDbAuth`, see below.                                      |
| `fetch`     | no       | `globalThis.fetch`        | `fetch` implementation, for tests and runtimes without a global. |

Namespace and database travel as headers, not in the URL, so several repositories can share a
cluster with different `(namespace, database)` pairs.

`SurrealDbAuth` takes `tokenProvider: () => jwt` (async, checked first), `token` (a JWT, for example
from `POST /signin`) or `basic: { username, password }`. Tokens are sent as `Bearer`.

### `SurrealDbStorageRepositoryOptions`

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `SurrealDbDataSource`.                                                             |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `fileTable`            | no       | `'contentia_file'`                                                                               | Table for file records. Must match `^[A-Za-z_][A-Za-z0-9_]*$`.                       |
| `folderTable`          | no       | `'contentia_folder'`                                                                             | Table for folder records. Same rule.                                                 |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

Table names are interpolated into the SurQL text, so the constructor throws `BadRequestError` for
any name outside that pattern.

### Schema

The repository runs no DDL. Define the tables and indexes once:

```sql
DEFINE TABLE contentia_file   SCHEMALESS;
DEFINE TABLE contentia_folder SCHEMALESS;

-- Optional: indexes for the queries the repository runs.
DEFINE INDEX contentia_file_parent_idx   ON contentia_file   FIELDS parent;
DEFINE INDEX contentia_file_name_idx     ON contentia_file   FIELDS type, parent, name UNIQUE;
DEFINE INDEX contentia_folder_parent_idx ON contentia_folder FIELDS parent;
DEFINE INDEX contentia_folder_path_idx   ON contentia_folder FIELDS path UNIQUE;
```

## Record shape

```json
// File: key = "notes/hello", record id type::thing("contentia_file", "notes/hello.md")
{
  "path":      "notes/hello.md",
  "parent":    "notes",
  "name":      "hello",
  "extension": "md",
  "content":   "...",
  "type":      "file",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}

// Folder: key = "notes", record id type::thing("contentia_folder", "notes")
{
  "path":      "notes",
  "parent":    "",
  "name":      "notes",
  "type":      "folder",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}
```

## Operation mapping

| Contentia operation               | SurQL                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `getObject(key)`                  | `SELECT * FROM contentia_file WHERE type = "file" AND parent = $parent AND name = $name LIMIT 1` |
| `createObject`                    | probe, then `CREATE type::thing($table, $path) CONTENT $value`                                   |
| `updateObject`                    | probe, then `UPDATE type::thing($table, $path) MERGE $merge`                                     |
| `createOrUpdateObject`            | probe, then `UPSERT type::thing($table, $path) CONTENT $value`                                   |
| `createFolder(key)`               | `UPSERT type::thing($table, $path) CONTENT $value`                                               |
| `listAtoms` / `listAtomSummaries` | `SELECT * … WHERE parent = $parent` on each table                                                |
| `removeAtoms(keys)`               | probes per key, then `BEGIN TRANSACTION; DELETE …; …; COMMIT TRANSACTION;` for files             |

## Behaviour notes

- **Transactions.** `removeAtoms` deletes all found files in one
  `BEGIN TRANSACTION; … COMMIT
  TRANSACTION;` request. Query variables go in the URL query string
  and are global to the request, so the data source renames them per statement (`$path` becomes
  `$path_0`, `$path_1`, …).
- **Removal.** Empty folders are deleted one by one after the file transaction. A non-empty folder
  is skipped with a recoverable `ForbiddenError`, a missing key with a recoverable `NotFoundError`.
- **Folders.** `createFolder` writes a folder record. Creating an object doesn't write folder
  records for its ancestors. `getFolder` also resolves a folder with no record that has direct
  children, but a listing only shows a sub-folder once it has a folder record.
- **Listings.** Listing a folder that doesn't exist completes empty with `total: 0`. The listing
  `SELECT *` reads full records, content included.
- **`revisionId`.** `metadata.revisionId` is the record id. It stays the same when the object is
  updated.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `SELECT` results; `LIMIT`
  and `START` are not pushed down. Cursor pagination and `subscribeChanges` are not supported; the
  repository doesn't use `LIVE SELECT`.

## Errors

| SurrealDB response                                                         | Error                     |
| -------------------------------------------------------------------------- | ------------------------- |
| network failure                                                            | `ServiceUnavailableError` |
| 401                                                                        | `AuthenticationError`     |
| 403                                                                        | `ForbiddenError`          |
| 404                                                                        | `NotFoundError`           |
| 429                                                                        | `TooManyRequestsError`    |
| 5xx                                                                        | `ServiceUnavailableError` |
| other non-2xx                                                              | `InternalError`           |
| statement `status: 'ERR'` mentioning a duplicate or unique-index violation | `EntryAlreadyExistsError` |
| any other statement `status: 'ERR'`                                        | `InternalError`           |
