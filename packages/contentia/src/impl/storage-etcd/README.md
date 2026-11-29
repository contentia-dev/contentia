# etcd

`contentia/storage/etcd` is a `StorageRepository` on an [etcd](https://etcd.io/) v3 cluster, through
etcd's gRPC JSON gateway. It only needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers
and in the browser.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { EtcdDataSource, EtcdStorageRepository } from 'contentia/storage/etcd';

const dataSource = new EtcdDataSource({
  url: 'http://etcd:2379',
  // Optional. Get a token from POST /v3/auth/authenticate when auth is enabled.
  auth: { token: process.env.ETCD_TOKEN },
});

const repo = new EtcdStorageRepository({
  dataSource,
  basePath: '/contentia', // optional key prefix
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `EtcdDataSource` options

| Option  | Required | Default                 | Description                                                  |
| ------- | -------- | ----------------------- | ------------------------------------------------------------ |
| `url`   | no       | `http://localhost:2379` | Gateway base URL, `http(s)://host:port`.                     |
| `auth`  | no       | none                    | `{ token }` or `{ tokenProvider }`, plus optional `headers`. |
| `fetch` | no       | `globalThis.fetch`      | Custom `fetch`, for tests and non-standard runtimes.         |

### `EtcdStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                                                   |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `dataSource`           | yes      | —                                                                                                | An `EtcdDataSource`.                                                                                          |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                                         |
| `basePath`             | no       | `''`                                                                                             | Key prefix. Instances with different prefixes (`/contentia/site-a`, `/contentia/site-b`) can share a cluster. |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings.                          |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                                                        |

## Key layout

```
/<basePath>/d/<full-path>            ← folder marker
/<basePath>/f/<full-path>.<ext>      ← file
```

The type is a path segment (`/d/` or `/f/`), so a folder `notes` and a file `notes` never share a
key, and one prefix scan returns all files or all folders. Each value is JSON holding the type, the
extension, the serialized content and `createdAt`/`updatedAt` timestamps.

## How the gateway works

- **Base64 on the wire.** The JSON gateway expects every `key` and `value` base64-encoded, even for
  ASCII. The data source encodes and decodes at the boundary; callers see UTF-8 strings.
- **Prefix scans are `[key, range_end)` ranges.** There is no `prefix` parameter. To scan everything
  under `/notes/`, `range_end` is the prefix with its last byte incremented (`/` → `0`). The
  exported `prefixRangeEnd()` computes it.
- **`Txn` is the atomic primitive.** Every conditional write goes through a transaction, whose
  compares and writes etcd applies as one linearisable step; see
  [Concurrent writes](#concurrent-writes). `removeAtoms` packs every object delete into one
  transaction, which etcd commits all or nothing.

`metadata.revisionId` is the key's `mod_revision`, the cluster revision of its last write.

## Concurrent writes

| Precondition | Value      | How                                                                                                                                                                                                                                    |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | `createObject` puts through a `Txn` that compares `create_revision = 0` on `/f/<key>.<ext>` for every registered extension. A file under any extension makes it fail: `EntryAlreadyExistsError`.                                       |
| `ifVersion`  | `enforced` | `updateObject` with a `revisionId` puts through a `Txn` that compares `mod_revision` with it. A write since then makes it fail: `VersionMismatchError`. Without a `revisionId` the `Txn` only requires the key to exist.               |
| `ifEmpty`    | `enforced` | An empty folder's marker is deleted by a `Txn` that compares `create_revision = 0` over the ranges `/f/<folder>/` and `/d/<folder>/`, which holds only while no key is in them. A non-empty folder is skipped with a `ForbiddenError`. |

A range compare needs etcd 3.3 or later.

## Operation mapping

| Contentia operation         | etcd call(s)                                                                     |
| --------------------------- | -------------------------------------------------------------------------------- |
| `getObject(key)`            | `POST /v3/kv/range` (prefix scan of `/f/<key>.`)                                 |
| `createObject(key, …)`      | `range` (probe), then `txn` (create if absent)                                   |
| `updateObject(key, …)`      | `range`, then `txn` (put if unchanged)                                           |
| `createOrUpdateObject`      | `range`, then `put`                                                              |
| `createFolder(key)`         | `range` (probe), then `put` if missing                                           |
| `removeAtoms([k₁…kₙ])`      | `range` per key, **one `txn` deleting every object**, one `txn` per empty folder |
| `listAtomSummaries(folder)` | Two `range` scans per folder level, over `/d/<folder>/` and `/f/<folder>/`       |
| `getCapabilities()`         | No I/O.                                                                          |

## Auth

The gateway takes the token as `Authorization: <token>`, without a `Bearer` prefix. The token comes
from `POST /v3/auth/authenticate`. Pass it directly or through an async provider:

```ts
new EtcdDataSource({
  url: BASE,
  auth: {
    token: process.env.ETCD_TOKEN,
    // ...or:
    tokenProvider: async () => fetchTokenFromVault(),
    headers: { 'X-Tenant-Id': 'site-a' }, // merged onto every request
  },
});
```

`tokenProvider` is called before every request; caching and refreshing the token is up to you.

## Caveats

- **Range scans return every descendant.** etcd has no delimiter, so a listing reads every key under
  the folder and keeps the direct children. Deep trees make listings near the root expensive.
- **Single-key reads are prefix scans.** The extension is part of the key, so `getObject` scans
  `/f/<key>.` and takes the first registered extension it finds.
- **`createOrUpdateObject` is unconditional.** It uses a plain `put`; the last writer wins. So does
  `updateObject` without a `revisionId`, as long as the object exists.
- **Transaction size.** etcd limits the number of operations in one transaction (`--max-txn-ops`,
  128 by default), which bounds how many objects one `removeAtoms` call can delete.
- **Keys and values are UTF-8 strings.** etcd allows arbitrary bytes; the data source does not.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported; etcd watches are not used.
- **Folders.** A folder exists if it has a `/d/` marker or anything below it, so creating `a/b/leaf`
  makes `a` and `a/b` show up in listings and in `getFolder`. `removeAtoms` deletes a folder only
  when it is empty and skips a non-empty one with a recoverable `ForbiddenError`.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 429 →
  `TooManyRequestsError`, 5xx → `ServiceUnavailableError`, anything else (including a response body
  that isn't JSON or base64) → `InternalError`. A key that doesn't exist fails `getObject`,
  `getFolder` and `getAtom` with `NotFoundError`; a failed lookup fails them with its own error, and
  `createObject` does not write after one.
