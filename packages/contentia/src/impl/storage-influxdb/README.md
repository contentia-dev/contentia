# InfluxDB

`contentia/storage/influxdb` is a `StorageRepository` on [InfluxDB v2](https://www.influxdata.com/)
over its HTTP API. It only needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers and in
the browser.

InfluxDB is a time-series database: every write appends a new point at the current time, and reads
take the latest point per entry with `|> last()`. That suits small and medium content sets where
keeping old versions until they are deleted or expire is acceptable.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { InfluxDbDataSource, InfluxDbStorageRepository } from 'contentia/storage/influxdb';

const dataSource = new InfluxDbDataSource({
  url: 'http://influxdb:8086',
  org: 'my-org',
  bucket: 'cms',
  auth: { token: process.env.INFLUX_TOKEN! },
});

const repo = new InfluxDbStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

Create the bucket with infinite retention (`influx bucket create -n cms -o my-org -r 0`). With a
retention period, entries whose latest point has expired disappear.

### `InfluxDbDataSource` options

| Option   | Required | Default                 | Description                                           |
| -------- | -------- | ----------------------- | ----------------------------------------------------- |
| `auth`   | yes      | —                       | `{ token }`, an InfluxDB API token.                   |
| `org`    | yes      | —                       | Organisation name or ID.                              |
| `bucket` | yes      | —                       | Bucket to read from and write to.                     |
| `url`    | no       | `http://localhost:8086` | Base URL. Trailing slashes are stripped.              |
| `fetch`  | no       | `globalThis.fetch`      | `fetch` implementation, for tests and other runtimes. |

### `InfluxDbStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | An `InfluxDbDataSource`.                                                             |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `measurement`          | no       | `'contentia_storage'`                                                                            | Measurement to write into. Must be a plain identifier (`[A-Za-z_][A-Za-z0-9_]*`).    |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## Data model

Each object or folder is a series in the measurement. Tags are indexed and used in filters and
delete predicates; the content is a field:

| Column         | Kind  | Contents                                            |
| -------------- | ----- | --------------------------------------------------- |
| `kind`         | tag   | `file` or `folder`                                  |
| `parent`       | tag   | parent folder path, `/` for the root                |
| `name`, `path` | tag   | base name, full path (with the extension for files) |
| `extension`    | tag   | file extension (files only)                         |
| `content`      | field | serialized content as a JSON string (files only)    |
| `revision`     | field | random token, new on every write                    |
| `createdAt`    | field | creation time, on every point after the first       |
| `_time`        | time  | write time                                          |

InfluxDB rejects empty tag values, so the root's `parent` is `/`, and folders carry no `extension`
tag. Line protocol can't hold a newline inside a value, so `content` stores the serialized text
JSON-encoded and reads decode it.

Writes use line protocol (`POST /api/v2/write`), reads are Flux queries (`POST /api/v2/query`) whose
CSV responses are parsed by `parseAnnotatedCsv`, and deletes go through `POST /api/v2/delete` with
an `_measurement="…" AND kind="…" AND path="…"` predicate. The line protocol and CSV helpers are
exported from the subpath as well. Requests authenticate with `Authorization: Token <token>`, not
`Bearer`; a proxy that rewrites the scheme breaks them.

## Behaviour notes

- **Versions.** `updateObject` and `createOrUpdateObject` write a new point; older points stay in
  the bucket until the entry is deleted or expires. Concurrent writes to the same entry produce two
  points and the later one wins on read. Two writes to the same entry in the same millisecond land
  on the same timestamp, and InfluxDB keeps the newer field values.
- **Timestamps and revisions.** `updatedAt` is the `_time` of the latest point. `createdAt` is the
  `_time` of the first point: every later write carries it forward in a `createdAt` field, so it
  stays put across updates. Timestamps are written as nanosecond strings from `Date.now()`, so they
  have millisecond resolution. `metadata.revisionId` is the point's `revision` field, so it changes
  on every write even within one millisecond. `updateObject` with a `metadata.revisionId` that is no
  longer current fails with `VersionMismatchError`.
- **Folders.** Creating an object or a folder also writes a folder point for every ancestor that
  doesn't have one, so `a/b/leaf` makes `a` and `a/b` show up in listings and `getFolder`.
  `createFolder` on an existing folder writes nothing. Listing a folder that doesn't exist completes
  empty, with no warning.
- **Deletes.** `removeAtoms` looks up each key and then sends one delete request per key in
  parallel. InfluxDB's delete predicates only support `=` joined with `AND`, so there is no bulk
  delete. A folder is deleted only when nothing has it as its parent; a non-empty folder is skipped
  with a recoverable `ForbiddenError`, and a missing key with a recoverable `NotFoundError`.
  Deleting an object leaves its folders in place.
- **Cardinality.** Every entry is its own series. Large content sets can reach the bucket's series
  cardinality limit; split tenants across buckets if that becomes a problem.
- **Capabilities.** Pagination is in-memory offset/page slicing over the query result. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports how each write precondition holds up when two writers
race. InfluxDB writes and deletes points with no condition on what is stored, so every precondition
is a Flux query, then a write or delete, and a write that lands in between goes undetected:

| Precondition | Value         | Why                                                                                                           |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `best-effort` | `createObject` queries for the entry, then writes its first point.                                            |
| `ifVersion`  | `best-effort` | `updateObject` compares the latest point's `revision` with `metadata.revisionId`, then writes the next point. |
| `ifEmpty`    | `best-effort` | `removeAtoms` queries for anything with the folder as its `parent`, then deletes the folder's series.         |

## Errors

| InfluxDB response                                  | Error                     |
| -------------------------------------------------- | ------------------------- |
| network failure                                    | `ServiceUnavailableError` |
| 401                                                | `AuthenticationError`     |
| 403                                                | `ForbiddenError`          |
| 404                                                | `NotFoundError`           |
| 429                                                | `TooManyRequestsError`    |
| 5xx                                                | `ServiceUnavailableError` |
| other non-2xx                                      | `InternalError`           |
| unparseable CSV body, or an `error` table in a 200 | `InternalError`           |
| stored `content` that doesn't decode or parse      | `InvalidData`             |
| a point line protocol can't carry                  | `BadRequestError`         |

`getObject`, `getFolder` and `getAtom` fail with `NotFoundError` only when nothing exists at the
key. A failed query fails them with its own error, and `createObject` does not write after one.
