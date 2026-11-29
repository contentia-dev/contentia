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

| Option     | Default                 | Description                                                                                                 |
| ---------- | ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `url`      | `http://localhost:8123` | HTTP interface base URL.                                                                                    |
| `database` | `default`               | Sent as the `database` URL parameter on every statement.                                                    |
| `settings` | none                    | ClickHouse settings sent as URL parameters on every statement, e.g. `{ select_sequential_consistency: 1 }`. |
| `auth`     | none                    | See [Auth](#auth).                                                                                          |
| `fetch`    | `globalThis.fetch`      | Custom `fetch`, for tests and non-standard runtimes.                                                        |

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
written in ClickHouse's escaped text format (the exported `formatQueryParam` does this), except the
path list of a delete, which is sent as escaped string literals.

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
  rowId      String DEFAULT '',
  extension  String DEFAULT '',
  content    String DEFAULT '',
  version    UInt64 DEFAULT toUnixTimestamp64Milli(now64()),
  createdAt  String DEFAULT toString(now64()),
  updatedAt  String DEFAULT toString(now64())
) ENGINE = ReplacingMergeTree(version)
PRIMARY KEY (type, parent, name)
ORDER BY (type, parent, name, rowId);
```

`ReplacingMergeTree(version)` keeps, per `ORDER BY` key, the row with the highest `version`. The
repository writes `Date.now()` for a new row and, for a write to an existing one, the larger of
`Date.now()` and the current version plus one, so every write gets a higher version.

`rowId` is a fresh random id for every created object, kept by its updates, and `''` for every
folder row. It is in the `ORDER BY` key so that two creates of one key stay two rows, which a create
needs to see to detect the other (see [Concurrent writes](#concurrent-writes)); updates of an
object, and two writers creating the same folder, still fold into one row.

`DELETE FROM … SETTINGS lightweight_deletes_sync = 2` needs ClickHouse 24.4 or later.

## Operation mapping

| Contentia operation         | ClickHouse                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | `SELECT … FROM table FINAL WHERE type = 'file' AND parent = {parent:String} AND name = {name:String} ORDER BY createdAt, rowId LIMIT 1` |
| `createObject(key, …)`      | 1 × probe + 1 × folder lookup + 1 × `INSERT INTO table FORMAT JSONEachRow` (NDJSON body) + 1 × `SELECT rowId` of the key's live rows    |
| `updateObject(key, …)`      | 1 × probe + 1 × `INSERT` of the row with a higher `version` + readback                                                                  |
| `createOrUpdateObject`      | `updateObject` when the object exists, `createObject` otherwise                                                                         |
| `createFolder(key)`         | 1 × folder lookup + 1 × `INSERT` of the missing `folder` rows + readback                                                                |
| `removeAtoms([k₁…kₙ])`      | probes per key + 1 × `DELETE FROM table WHERE (type, parent, name) IN (…) SETTINGS lightweight_deletes_sync = 2`                        |
| `listAtomSummaries(folder)` | `SELECT … FROM table FINAL WHERE parent = {parent:String} ORDER BY type, name, rowId LIMIT … OFFSET …` per level                        |
| `getCapabilities()`         | no I/O                                                                                                                                  |

SQL travels in the `query` URL parameter and `INSERT` rows travel in the body as NDJSON
(`FORMAT JSONEachRow`). Reads ask for `JSONEachRow` too. `parseNdjson` and `serializeNdjson` are
exported for code that talks to the same tables directly.

## Behaviour notes

- **Folders.** Folders are rows. `createObject`, `createOrUpdateObject` and `createFolder` look up
  the folders above the key in one query and insert the missing ones in the same `INSERT` as the new
  row; existing folder rows are left as they are. `getFolder` also succeeds for a folder with no row
  as long as something sits directly inside it. Listing a folder that doesn't exist completes empty,
  with no warning.
- **Deletes.** `removeAtoms` removes objects and empty folders with one lightweight `DELETE` sent
  with `lightweight_deletes_sync = 2`, so the rows are gone on every replica when the call returns.
  Storage is reclaimed on a later background merge. A folder with something inside it is skipped
  with a recoverable `ForbiddenError`, the root likewise, and a missing key with a recoverable
  `NotFoundError`. If the `DELETE` fails, every key in it is skipped with that error. An object's
  `DELETE` takes every row of the key, whatever its extension or `rowId`.
- **Revisions.** `metadata.revisionId` is the row's `version`. `updateObject` with a
  `metadata.revisionId` that isn't the current version fails with `VersionMismatchError`.
- **`UInt64` values.** `version` is read whether the server writes 64-bit integers as JSON numbers
  or as strings (`output_format_json_quote_64bit_integers`).
- **Listings page.** Each folder level is read in pages of 1000 rows until a page comes back empty,
  so a server profile with `max_result_rows` and `result_overflow_mode = 'break'` can't truncate a
  listing. Listings load the whole folder before applying the caller's pagination.
- **`FINAL` costs read performance.** Every read merges on the fly. For heavy read traffic, put a
  materialized view or a cache in front.
- **Buffered reads.** The data source reads the whole NDJSON response before parsing it.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 429 →
  `TooManyRequestsError`, 5xx or an unreachable server → `ServiceUnavailableError`. A 404 means an
  unknown endpoint, table, database or setting, never a missing key, so it is an `InternalError`, as
  is anything else or an unparseable response. Stored content that its serializer can't parse fails
  with `InvalidData`. Only an empty result is a `NotFoundError`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                                                                                                                       |
| ------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | ClickHouse has no unique constraint, so `createObject` inserts, then verifies (below). Of two racing creates of one key at most one succeeds; both may fail.                                                                                                                              |
| `ifVersion`  | `best-effort` | ClickHouse has no compare-and-set. `updateObject` checks the version, then inserts a newer row, in two statements: two updates from the same revision can both pass, and the higher `version` wins. A merge drops the replaced version, so a lost race can't be undone afterwards either. |
| `ifEmpty`    | `best-effort` | A lightweight `DELETE` can't be made conditional on rows inserted while it runs. The emptiness check and the `DELETE` are separate statements, so an object created inside the folder in between is left without its folder row.                                                          |

**Insert, then verify.** Each create inserts its object row with a fresh `rowId`. Once ClickHouse
acknowledges the `INSERT`, the create reads the `rowId` of every live row for the key. If any row
other than its own is there, it deletes its own row (by `rowId`) and fails with
`EntryAlreadyExistsError`. Two creates can't both succeed: whichever reads second sees the other's
row, because that row was acknowledged before its own `INSERT`, and so before its read. While both
rows are live, every reader picks the one with the earliest `createdAt`, then the lowest `rowId`,
and a listing shows the key once. If deleting its own row fails, the create still fails with
`EntryAlreadyExistsError`, with the delete's error as its cause, and the row stays until
`removeAtoms` removes the key. A create that doesn't find its own row in the read fails with
`InternalError` instead of guessing, and removes the row.

This holds when a read sees every `INSERT` acknowledged before it began:

- **One server, `MergeTree` family:** it does. With `async_insert` on (the default on recent
  versions), keep `wait_for_async_insert = 1`, its default, so the `INSERT` is only acknowledged
  once its rows are in the table.
- **`ReplicatedMergeTree`:** set `insert_quorum` (to `'auto'` or the number of replicas),
  `insert_quorum_parallel = 0` and `select_sequential_consistency = 1`. Without
  `insert_quorum_parallel = 0`, `select_sequential_consistency` has no effect. With it, a second
  `INSERT` into the table fails while the previous one is still reaching its quorum.
- **`SharedMergeTree` (ClickHouse Cloud):** inserts are quorum inserts already. Set
  `select_sequential_consistency = 1`, because the HTTP endpoint can send the read to another
  replica than the `INSERT`.

Set these in the user's settings profile, or pass them to `ClickHouseDataSource` as `settings`.
