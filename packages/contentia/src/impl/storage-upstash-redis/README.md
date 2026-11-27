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
<namespace>:file:<path>.<ext>      Redis string holding the serialized content
<namespace>:folder:<path>          empty marker so empty folders surface in listings
```

The repository never touches keys outside its namespace. Creating an object also writes folder
markers for each of its ancestors.

## Behaviour notes

- **Listings.** Listing a folder runs `SCAN MATCH <namespace>:file:<folder>/*` and
  `SCAN MATCH <namespace>:folder:<folder>/*`, then groups the keys by their next path segment, so
  direct files and direct sub-folders both show up. `SCAN` can return a key more than once if keys
  change mid-scan; the repository deduplicates. Listing a folder that has no marker completes with
  `total: 0` and a recoverable `NotFoundError`.
- **Extensions.** Resolving an extension-free key pipelines one `EXISTS` per registered extension in
  a single request, so a read costs the same number of round-trips however many serializers are
  registered.
- **String values.** Redis values are strings. Content goes through the serializer registry like any
  other `StorageRepository`; register the `json` serializer for JSON payloads.
- **No expiry.** Objects don't expire. Configure Redis-level eviction (`allkeys-lru` and so on) if
  you need bounded memory.
- **No `revisionId`.** Redis has no per-key version counter, so there is no optimistic concurrency.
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
| 200 with an `{ error }` result | `InternalError`           |
