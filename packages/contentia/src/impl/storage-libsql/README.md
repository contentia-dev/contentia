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
  UNIQUE (Type, Parent, Name)
);
CREATE INDEX contentia_storage_parent_idx ON contentia_storage (Parent);
```

`Path` includes the extension (`notes/hello.md`); `Parent` and `Name` don't. The
`(Type, Parent, Name)` constraint makes extension-free lookups an index lookup.

## Behaviour notes

- **Statements.** Every call is a `POST /v2/pipeline`, with arguments sent as typed hrana values
  (`{ type: 'text', value }`, `{ type: 'integer', value: '42' }` and so on). `bind`, `unbind` and
  `rowToObject` are exported for your own statements. Integers come back as strings so they keep
  their precision past 2^53.
- **Writes.** `createObject` is an `INSERT`, `updateObject` an `UPDATE` of `Content`, and
  `createOrUpdateObject` an `INSERT … ON CONFLICT(Path) DO UPDATE`. Each write reads the row back
  through `getObject`.
- **Folders.** A folder exists if it has a folder row or any row has it as `Parent`. Creating an
  object doesn't add rows for its ancestors, so a folder only appears in its parent's listing after
  `createFolder`. Listing a folder that doesn't exist completes empty, with no warning.
- **Deletes.** `removeAtoms` looks each key up, then sends one hrana `batch` with a `DELETE` step
  per key; each step runs only if the previous one succeeded. The batch isn't wrapped in
  `BEGIN`/`COMMIT`, so if a step fails, the deletes before it stay applied and the whole call fails
  with that step's error. Missing keys are skipped with a recoverable `NotFoundError`.
- **Timestamps and revisions.** The table has no timestamp columns: `createdAt` and `updatedAt` are
  the time of the read. `metadata.revisionId` is the row's `Path`, which doesn't change on update.
- **Transport.** Only the HTTP pipeline is used. Embedded replicas (which need `@libsql/client`) and
  hrana over WebSocket are not supported.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `SELECT` results. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| libSQL response                           | Error                     |
| ----------------------------------------- | ------------------------- |
| network failure                           | `ServiceUnavailableError` |
| 401                                       | `AuthenticationError`     |
| 403                                       | `ForbiddenError`          |
| 404                                       | `NotFoundError`           |
| 429                                       | `TooManyRequestsError`    |
| 5xx                                       | `ServiceUnavailableError` |
| other non-2xx                             | `InternalError`           |
| statement error, unique constraint failed | `EntryAlreadyExistsError` |
| any other statement error                 | `InternalError`           |

The object lookup behind `getObject`, `updateObject` and `removeAtoms` treats a failed query as a
missing row, so a query error there surfaces as `NotFoundError`. `getAtom` on a key that is neither
an object nor a folder fails with `BadRequestError`.
