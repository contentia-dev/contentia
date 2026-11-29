# Upstash Redis

`contentia/storage/upstash-redis` is a `StorageRepository` on Redis through the
[Upstash Redis REST API](https://upstash.com/docs/redis/features/restapi). It only needs `fetch`, so
it runs on Node, Bun, Deno, Cloudflare Workers, Vercel Edge and in the browser, including runtimes
that can't open a TCP connection to a Redis server.

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { UpstashRedisStorageRepository } from 'contentia/storage/upstash-redis';

const repo = new UpstashRedisStorageRepository({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  namespace: 'site-a:storage', // optional, defaults to "contentia:storage"
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});
```

### Options

| Option                 | Required | Default                     | Description                                                      |
| ---------------------- | -------- | --------------------------- | ---------------------------------------------------------------- |
| `url`                  | yes      | —                           | Upstash REST URL. Trailing slashes are stripped.                 |
| `token`                | yes      | —                           | Upstash REST token, sent as a Bearer token.                      |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                       |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.  |
| `namespace`            | no       | `'contentia:storage'`       | Prefix for every key the repository touches. Set one per tenant. |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.           |
| `fetch`                | no       | `globalThis.fetch`          | `fetch` implementation, for tests and runtimes without a global. |
| `headers`              | no       | —                           | Extra headers merged into every request.                         |

## Key layout

```
<namespace>:file:<path>.<ext>      hash: `content` (the serialized content), `revision` (write counter)
<namespace>:folder:<path>          empty marker so empty folders surface in listings
<namespace>:children:<path>        set: one entry per child, `f:<name>.<ext>` or `d:<name>`
```

The repository never touches keys outside its namespace. Creating an object also writes folder
markers for each of its ancestors, in the same script. Each folder has a child index (the root's is
`<namespace>:children:`). The scripts that create or delete an object or a folder update the index
of the folder it sits in, in the same step as the write.

## Concurrent writes

Every conditional write is one Lua script sent with `EVAL`. Redis runs a script as one atomic step,
so no other command runs between its check and its write. Upstash runs a script without the
`allow-key-locking` flag under its global lock; these scripts don't set the flag.

| Precondition | Value      | How                                                                                                                                                                                                                              |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | `createObject`'s script checks `EXISTS` on the key under every registered extension, then writes the object, its folder markers and their child index entries. A key that is taken makes it fail with `EntryAlreadyExistsError`. |
| `ifVersion`  | `enforced` | `updateObject`'s script compares the hash's `revision` with the `revisionId`, then writes the content and adds 1 to `revision`. A write since then makes it fail with `VersionMismatchError`.                                    |
| `ifEmpty`    | `enforced` | The folder delete's script runs `SCARD` on the folder's child index and deletes the marker only when it is 0. A non-empty folder is skipped with a `ForbiddenError`.                                                             |

`SCARD` is O(1), so a folder delete costs the same however big the database is. Every script names
the keys it touches in `KEYS`. Keys written by anything other than this repository are not in a
child index: a folder delete doesn't see them, and listings don't show them.

## Behaviour notes

- **Listings.** Listing a folder reads its child index with one `SMEMBERS`, which returns its direct
  objects and sub-folders. A listing deeper than one level reads one index per folder. Listing a
  folder that has no marker completes with `total: 0` and a recoverable `NotFoundError`.
- **Extensions.** Resolving an extension-free key pipelines one `EXISTS` per registered extension in
  a single request, so a read costs the same number of round-trips however many serializers are
  registered.
- **String values.** Redis values are strings. Content goes through the serializer registry like any
  other `StorageRepository`; register the `json` serializer for JSON payloads.
- **No expiry.** Objects don't expire. Configure Redis-level eviction (`allkeys-lru` and so on) if
  you need bounded memory.
- **`revisionId`** is the hash's `revision` field: 1 on create, plus 1 on every write. Pass it back
  as `metadata.revisionId` to `updateObject` and the update fails with `VersionMismatchError` if the
  object changed since. Without a `revisionId` the last writer wins. `createOrUpdateObject` always
  writes.
- **Capabilities.** Pagination is in-memory offset/page slicing after a natural-order sort. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| Upstash response               | Error                     |
| ------------------------------ | ------------------------- |
| network failure                | `ServiceUnavailableError` |
| 401                            | `AuthenticationError`     |
| 403                            | `ForbiddenError`          |
| 429                            | `TooManyRequestsError`    |
| 5xx                            | `ServiceUnavailableError` |
| other non-2xx                  | `InternalError`           |
| 400 or 200 with an `{ error }` | `InternalError`           |
