# SurrealDB

`contentia/storage/surrealdb` is a `StorageRepository` on [SurrealDB](https://surrealdb.com/) 3.x
through its HTTP `/rpc` endpoint. It only needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare
Workers and in the browser.

Files and folders are records in two tables, with the key as the record id. A file's record id has
no extension, so a key holds one file whatever its extension. Every operation is a SurQL `query`
call to `POST /rpc`, with its variables as a JSON object in the request body. Record references are
built with `type::record($table, $path)`, so paths with slashes and dots bind as parameters without
escaping. `type::record` is the SurrealDB 3.x name; 2.x called it `type::thing`.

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
| `namespace` | yes      | —                         | Sent as the `Surreal-NS` header on every request.                |
| `database`  | yes      | —                         | Sent as the `Surreal-DB` header on every request.                |
| `url`       | no       | `'http://localhost:8000'` | Base URL. Trailing slashes are stripped.                         |
| `auth`      | no       | —                         | `SurrealDbAuth`, see below.                                      |
| `fetch`     | no       | `globalThis.fetch`        | `fetch` implementation, for tests and runtimes without a global. |

Namespace and database travel as headers, not in the URL, so several repositories can share a
cluster with different `(namespace, database)` pairs. The constructor throws if either is empty.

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
DEFINE INDEX contentia_file_name_idx     ON contentia_file   FIELDS type, parent, name;
DEFINE INDEX contentia_folder_parent_idx ON contentia_folder FIELDS parent;
DEFINE INDEX contentia_folder_path_idx   ON contentia_folder FIELDS path UNIQUE;
```

## Record shape

```json
// File: key = "notes/hello", record id type::record("contentia_file", "notes/hello")
{
  "path":      "notes/hello.md",
  "parent":    "notes",
  "name":      "hello",
  "extension": "md",
  "content":   "...",
  "type":      "file",
  "revision":  "5f0c…",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}

// Folder: key = "notes", record id type::record("contentia_folder", "notes")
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

| Contentia operation               | SurQL                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`                  | `SELECT * FROM contentia_file WHERE type = "file" AND parent = $parent AND name = $name LIMIT 1`               |
| `createObject`                    | probe, one request with a `CREATE` per ancestor folder, then `CREATE type::record($table, $id) CONTENT $value` |
| `updateObject`                    | probe, then `UPDATE type::record($table, $id) MERGE $merge WHERE revision = $revision`                         |
| `createOrUpdateObject`            | probe, then as `updateObject` if found, otherwise as `createObject`                                            |
| `createFolder(key)`               | one request with a `CREATE type::record($table, $path) CONTENT $value` per folder and ancestor                 |
| `listAtoms` / `listAtomSummaries` | `SELECT * … WHERE parent = $parent` on each table                                                              |
| `removeAtoms(keys)`               | probes per key, then `BEGIN TRANSACTION; DELETE …; …; COMMIT TRANSACTION;` for files                           |

## Behaviour notes

- **Transactions.** `removeAtoms` deletes all found files in one `BEGIN TRANSACTION; … COMMIT
  TRANSACTION;` request. Query variables are global to the request, so the data source renames them
  per statement (`$id` becomes `$id_0`, `$id_1`, …).
- **Removal.** Empty folders are deleted one by one after the file transaction. A folder with
  children is skipped with a recoverable `ForbiddenError`, a missing key with a recoverable
  `NotFoundError`. If a lookup fails, the whole removal fails and nothing is deleted.
- **Folders.** `createObject` and `createFolder` write a folder record for every ancestor, one
  `CREATE` per folder in a single request. A record that already exists is left as it is; any other
  failed `CREATE` fails the call before the object is written. `getFolder` also resolves a folder
  with no record that has direct children.
- **Listings.** Listing a folder that doesn't exist completes empty with `total: 0`. The listing
  `SELECT *` reads full records, content included.
- **Revisions.** Every file record has a `revision` token, a random string that every content write
  replaces, and `metadata.revisionId` is that token. A content write runs `UPDATE … WHERE revision =
  $revision` with the token it read, so a write that races another one matches nothing and fails
  with `VersionMismatchError`. Passing a `metadata.revisionId` to `updateObject` that isn't the
  current one fails the same way.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `SELECT` results; `LIMIT`
  and `START` are not pushed down. Cursor pagination and `subscribeChanges` are not supported; the
  repository doesn't use `LIVE SELECT`.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

- **`ifAbsent`: `enforced`.** `createObject` is a `CREATE` on the record id, which is the key
  without its extension. `CREATE` fails when the record exists, whatever its extension, as
  `EntryAlreadyExistsError`, and SurrealDB fails the later of two commits that write the same
  record.
- **`ifVersion`: `enforced`.** A content write is one `UPDATE … WHERE revision = $revision` on the
  token it read. A write that lands in between makes it match nothing, which fails with
  `VersionMismatchError`. Tokens are random, so a `revisionId` from before a delete and re-create
  doesn't match the new object.
- **`ifEmpty`: `best-effort`.** `removeAtoms` checks a folder for children, then deletes its record
  in a separate request, so a child created in between goes unnoticed. Putting both in one
  transaction wouldn't change that: SurrealDB runs transactions at snapshot isolation, which doesn't
  see a child that another transaction creates meanwhile, and `SERIALIZABLE` is only available on
  some storage engines. The child is kept, and `getFolder` still finds the folder through it.

## Errors

| SurrealDB response                                                                       | Error                     |
| ---------------------------------------------------------------------------------------- | ------------------------- |
| network failure                                                                          | `ServiceUnavailableError` |
| 401                                                                                      | `AuthenticationError`     |
| 403                                                                                      | `ForbiddenError`          |
| 404                                                                                      | `NotFoundError`           |
| 429                                                                                      | `TooManyRequestsError`    |
| 5xx                                                                                      | `ServiceUnavailableError` |
| other non-2xx, a body that isn't JSON, or an RPC `error`                                 | `InternalError`           |
| statement `status: 'ERR'` with `kind: 'AlreadyExists'`, or mentioning an existing record | `EntryAlreadyExistsError` |
| any other statement `status: 'ERR'`                                                      | `InternalError`           |
| `UPDATE … WHERE revision = $revision` that matches nothing                               | `VersionMismatchError`    |

A failed lookup is never reported as a missing key.
