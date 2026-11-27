# ClickHouse

`contentia/storage/clickhouse` is a `StorageRepository` on a [ClickHouse](https://clickhouse.com/)
`ReplacingMergeTree` table, talking to the ClickHouse HTTP interface over `fetch`. It runs anywhere
`fetch` does, against self-hosted ClickHouse or ClickHouse Cloud.

Every write is an `INSERT` of a whole row with a newer `version`; the engine keeps the highest
version per key, and every read uses `FINAL` so it sees that row.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { ClickHouseDataSource, ClickHouseStorageRepository } from 'contentia/storage/clickhouse';

const dataSource = new ClickHouseDataSource({
  url: 'https://clickhouse.example.com:8443',
  database: 'cms',
  auth: { headers: { username: 'cms_user', password: process.env.CLICKHOUSE_PASSWORD! } },
});

const repo = new ClickHouseStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `ClickHouseDataSource` options

| Option     | Default                 | Description                                              |
| ---------- | ----------------------- | -------------------------------------------------------- |
| `url`      | `http://localhost:8123` | HTTP interface base URL.                                 |
| `database` | `default`               | Sent as the `database` URL parameter on every statement. |
| `auth`     | none                    | See [Auth](#auth).                                       |
| `fetch`    | `globalThis.fetch`      | Custom `fetch`, for tests and non-standard runtimes.     |

### `ClickHouseStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `ClickHouseDataSource`.                                                            |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                |
| `tableName`            | no       | `contentia_storage`                                                                              | Table holding objects and folders.                                                   |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

The table name is interpolated into the SQL, so the constructor throws `BadRequestError` for a name
that doesn't match `^[A-Za-z_][A-Za-z0-9_]*$`. Values travel as `{name:Type}` query parameters,
except the path list of a delete, which is sent as escaped string literals.

## Auth

```ts
auth: { basic: { username: 'admin', password: 'pw' } }   // Authorization: Basic …
auth: { headers: { username: 'admin', password: 'pw' } } // X-ClickHouse-User / X-ClickHouse-Key
auth: { headerProvider: async () => ({ … }) }            // any other scheme
```

`headerProvider` is called before every request and replaces the static fields.

## Schema setup

The repository runs no DDL. Create the table once with `clickhouse-client` or the UI:

```sql
CREATE TABLE contentia_storage (
  path       String,
  parent     String,
  name       String,
  type       LowCardinality(String),
  extension  String DEFAULT '',
  content    String DEFAULT '',
  version    UInt64 DEFAULT toUnixTimestamp64Milli(now64()),
  createdAt  String DEFAULT toString(now64()),
  updatedAt  String DEFAULT toString(now64())
) ENGINE = ReplacingMergeTree(version)
PRIMARY KEY (type, parent, name)
ORDER BY (type, parent, name);
```

`ReplacingMergeTree(version)` keeps, per `ORDER BY` key, the row with the highest `version`. The
repository writes `version = Date.now()`, so two writes to the same key in the same millisecond tie.

## Operation mapping

| Contentia operation         | ClickHouse                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | `SELECT … FROM table FINAL WHERE type = 'file' AND parent = {parent:String} AND name = {name:String} LIMIT 1` |
| `createObject(key, …)`      | 1 × probe + 1 × `INSERT INTO table FORMAT JSONEachRow` with an NDJSON body + readback                         |
| `updateObject(key, …)`      | 1 × probe + 1 × `INSERT` of the row with a newer `version` + readback                                         |
| `createOrUpdateObject`      | 1 × probe + 1 × `INSERT` + readback                                                                           |
| `createFolder(key)`         | 1 × `INSERT` of a `folder` row + readback                                                                     |
| `removeAtoms([k₁…kₙ])`      | n × probe + 1 × `DELETE FROM table WHERE type = 'file' AND path IN (…) SETTINGS mutations_sync = 1`           |
| `listAtomSummaries(folder)` | 1 × `SELECT … FROM table FINAL WHERE parent = {parent:String}` per folder level                               |
| `getCapabilities()`         | no I/O                                                                                                        |

SQL travels in the `query` URL parameter and `INSERT` rows travel in the body as NDJSON
(`FORMAT JSONEachRow`). Reads ask for `JSONEachRow` too. `parseNdjson` and `serializeNdjson` are
exported for code that talks to the same tables directly.

## Behaviour notes

- **Deletes.** `removeAtoms` removes all resolved objects with one lightweight `DELETE` sent with
  `mutations_sync = 1`, so it has been applied when the call returns. Storage is reclaimed on a
  later background merge. Only objects can be removed: folder keys, like missing keys, are skipped
  with a recoverable `NotFoundError`.
- **Folders.** Listings show folders that have a `folder` row. `createObject` does not insert one
  for its parent, so use `createFolder` for every folder that should appear in a listing.
  `getFolder` also succeeds for a folder with no row as long as something sits directly inside it.
- **`revisionId`** is the row's `version`. Writes are unconditional, so the last writer wins.
  ClickHouse has no unique constraint either: `createObject` checks for an existing object first,
  but two concurrent creates both succeed and the higher `version` wins.
- **`FINAL` costs read performance.** Every read merges on the fly. For heavy read traffic, put a
  materialized view or a cache in front.
- **Buffered reads.** The data source reads the whole NDJSON response before parsing it, and
  listings load the full folder before paginating.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 429 →
  `TooManyRequestsError`, 5xx or an unreachable server → `ServiceUnavailableError`, anything else or
  an unparseable response → `InternalError`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.
