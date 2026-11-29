# libSQL / Turso

`contentia/storage/libsql` is a `StorageRepository` on a [libSQL](https://turso.tech/libsql)
database: [Turso](https://turso.tech) Cloud, self-hosted `sqld`, or anything else that serves the
hrana HTTP pipeline protocol (`POST /v2/pipeline`). It only needs `fetch`, so it runs on Node, Bun,
Deno, Cloudflare Workers and in the browser. For Cloudflare's SQLite service, use
[`contentia/storage/d1`](../storage-d1).

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { LibSqlDataSource, LibSqlStorageRepository } from 'contentia/storage/libsql';

const dataSource = new LibSqlDataSource({
  url: 'https://example-org.turso.io',
  auth: { token: process.env.TURSO_TOKEN! },
});

const repo = new LibSqlStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `LibSqlDataSource` options

| Option  | Required | Default            | Description                                                                                                        |
| ------- | -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `url`   | yes      | —                  | Base URL, e.g. `https://<db>.turso.io` or `http://localhost:8080` for `sqld`. Trailing slashes are stripped.       |
| `auth`  | no       | —                  | `{ token }` or `{ tokenProvider: () => string \| Promise<string> }`; `tokenProvider` wins. Sent as a Bearer token. |
| `fetch` | no       | `globalThis.fetch` | `fetch` implementation, for tests and other runtimes.                                                              |

Omit `auth` for an `sqld` that doesn't require it.

### `LibSqlStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `LibSqlDataSource`.                                                                |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `tableName`            | no       | `'contentia_storage'`                                                                            | Table holding the rows. Must be a plain identifier (`[A-Za-z_][A-Za-z0-9_]*`).       |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## Schema

The repository never runs DDL. Create the table once:

```sql
CREATE TABLE contentia_storage (
  Path      TEXT PRIMARY KEY,
  Parent    TEXT NOT NULL,
  Name      TEXT NOT NULL,
  Type      TEXT NOT NULL CHECK (Type IN ('file', 'folder')),
  Extension TEXT,
  Content   TEXT,
  Revision  TEXT,
  CreatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UpdatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (Type, Parent, Name)
);
CREATE INDEX contentia_storage_parent_idx ON contentia_storage (Parent);
```

`Path` includes the extension (`notes/hello.md`); `Parent` and `Name` don't. The
`(Type, Parent, Name)` constraint makes extension-free lookups an index lookup, and makes a second
object with the same key fail even when it has another extension. `Revision` is a random value the
repository writes with every change to an object. `CreatedAt` and `UpdatedAt` are ISO 8601 UTC
timestamps from the server's clock.

## Behaviour notes

- **Statements.** Every call is a `POST /v2/pipeline`, with arguments sent as typed hrana values
  (`{ type: 'text', value }`, `{ type: 'integer', value: '42' }` and so on). `bind`, `unbind` and
  `rowToObject` are exported for your own statements. Integers come back as strings so they keep
  their precision past 2^53.
- **Transactions.** A write of more than one statement is one hrana `batch`: `BEGIN`, the statements
  (each runs only if the previous one succeeded), `COMMIT`, and a `ROLLBACK` that runs if the
  `COMMIT` didn't. It is applied completely or not at all. `LibSqlDataSource.batch` does the same
  for your own statements.
- **Writes.** `createObject` inserts the object and a folder row for each missing ancestor in one
  transaction. `updateObject` is an `UPDATE` of `Content`, `Revision` and `UpdatedAt`, and
  `createOrUpdateObject` an `INSERT … ON CONFLICT(Path) DO UPDATE` with the ancestor folder rows.
  Each write reads the row back through `getObject`.
- **Revisions.** `metadata.revisionId` is the row's `Revision`, which changes on every write. Pass
  it to `updateObject` in `metadata.revisionId` and the `UPDATE` only applies to that revision; a
  stale one fails with `VersionMismatchError`.
- **Folders.** `createObject`, `createOrUpdateObject` and `createFolder` write a folder row for the
  folder and every folder above it (`ON CONFLICT DO NOTHING`, so existing rows stay). A folder also
  exists if some row has it as `Parent`, which covers rows written by other tools. Listing a folder
  that doesn't exist completes empty, with no warning.
- **Deletes.** `removeAtoms` looks each key up, then deletes every resolved row in one transaction:
  either all of the deletes are applied or none is, and if the transaction fails the call fails with
  that error. A folder is deleted only if nothing is left inside it, checked in the same transaction
  after the other deletes of the call, so a folder can be removed together with its contents. The
  storage root, missing keys and non-empty folders are skipped with a recoverable `ForbiddenError`
  or `NotFoundError`; a key whose lookup fails is skipped with that error.
- **Timestamps.** A new row takes `CreatedAt` and `UpdatedAt` from the column defaults. Every write
  to an object sets `UpdatedAt` and keeps `CreatedAt`. `getFolder` reports a folder row's
  timestamps; the root and a folder that exists only through its children have none.
- **Transport.** Only the HTTP pipeline is used. Embedded replicas (which need `@libsql/client`) and
  hrana over WebSocket are not supported. Listings don't fetch `Content`; `sqld` rejects a response
  over its `--max-response-size` (10 MB by default) with an error rather than truncating it.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `SELECT` results. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares all three preconditions `enforced`. SQLite runs one
write transaction at a time, and each check is part of the statement that writes:

| Precondition | Value      | Why                                                                                                                                                                                                                                                      |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | The object `INSERT` fails on `UNIQUE (Type, Parent, Name)`, whatever the extension, with `EntryAlreadyExistsError`. The ancestor folder rows are in the same transaction and are rolled back with it.                                                    |
| `ifVersion`  | `enforced` | With `metadata.revisionId`, the `UPDATE` carries `AND Revision = ?`. A write that landed after the read leaves it matching no row, and it fails with `VersionMismatchError`.                                                                             |
| `ifEmpty`    | `enforced` | The folder `DELETE` carries `AND NOT EXISTS (SELECT 1 … WHERE Parent = ?)`, and every object is inserted in one transaction with its folder rows. A child created at the same time either lands first, and the folder is kept, or re-creates the folder. |

## Errors

| libSQL response                           | Error                     |
| ----------------------------------------- | ------------------------- |
| network failure                           | `ServiceUnavailableError` |
| 401                                       | `AuthenticationError`     |
| 403                                       | `ForbiddenError`          |
| 404 (no such endpoint or database)        | `InternalError`           |
| 429                                       | `TooManyRequestsError`    |
| 5xx                                       | `ServiceUnavailableError` |
| other non-2xx, unreadable response body   | `InternalError`           |
| statement error, unique constraint failed | `EntryAlreadyExistsError` |
| any other statement error                 | `InternalError`           |

A key that doesn't exist fails with `NotFoundError`; every lookup passes any other failure on as the
error above. Stored content its serializer can't parse fails with `InvalidData`.
