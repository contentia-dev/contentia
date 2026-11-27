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

Each object or folder is a point in the measurement. Tags are indexed and used in filters and delete
predicates; the content is a field:

| Column                                | Kind  | Contents                                                      |
| ------------------------------------- | ----- | ------------------------------------------------------------- |
| `kind`                                | tag   | `file` or `folder`                                            |
| `parent`, `name`, `extension`, `path` | tag   | parent folder, base name, extension, full path with extension |
| `content`                             | field | serialized content (empty for folders)                        |
| `_time`                               | time  | write time                                                    |

Writes use line protocol (`POST /api/v2/write`), reads are Flux queries (`POST /api/v2/query`) whose
annotated CSV responses are parsed by `parseAnnotatedCsv`, and deletes go through
`POST /api/v2/delete` with an `_measurement="…" AND path="…"` predicate. The line protocol and CSV
helpers are exported from the subpath as well. Requests authenticate with
`Authorization: Token <token>`, not `Bearer`; a proxy that rewrites the scheme breaks them.

## Behaviour notes

- **Versions.** `updateObject` and `createOrUpdateObject` write a new point; older points stay in
  the bucket until the entry is deleted or expires. Concurrent writes to the same entry produce two
  points and the later one wins on read.
- **Timestamps.** `createdAt`, `updatedAt` and `metadata.revisionId` are all the `_time` of the
  latest point, so `createdAt` moves on every update. Timestamps are written as nanosecond strings
  from `Date.now()`, so they have millisecond resolution.
- **Folders.** A folder exists if it has a folder point or any entry has it as `parent`. Creating an
  object does not write folder points for its ancestors, so a folder only appears in its parent's
  listing after `createFolder`. Listing a folder that doesn't exist completes empty, with no
  warning.
- **Deletes.** `removeAtoms` looks up each key and then sends one delete request per key in
  parallel. InfluxDB's delete predicates only support `=` joined with `AND`, so there is no bulk
  delete. Only objects are resolved: a missing key, or a key that names a folder, is reported as
  skipped with a recoverable `NotFoundError`.
- **Cardinality.** Every entry is its own series. Large content sets can reach the bucket's series
  cardinality limit; split tenants across buckets if that becomes a problem.
- **Capabilities.** Pagination is in-memory offset/page slicing over the query result. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| InfluxDB response    | Error                     |
| -------------------- | ------------------------- |
| network failure      | `ServiceUnavailableError` |
| 401                  | `AuthenticationError`     |
| 403                  | `ForbiddenError`          |
| 404                  | `NotFoundError`           |
| 429                  | `TooManyRequestsError`    |
| 5xx                  | `ServiceUnavailableError` |
| other non-2xx        | `InternalError`           |
| unparseable CSV body | `InternalError`           |

The object lookup behind `getObject`, `updateObject` and `removeAtoms` treats a failed query as a
missing object, so a query error there surfaces as `NotFoundError` rather than the mapped error.
`getAtom` on a key that is neither an object nor a folder fails with `BadRequestError`.
