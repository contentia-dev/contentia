# `contentia/storage/r2`

A `StorageRepository` implementation backed by a Cloudflare R2 bucket (or anything shaped like the
Workers `R2Bucket` binding). R2 is a flat object store, so this implementation simulates a
hierarchical file system on top of it: folders are key prefixes, empty folders are `.keep` objects,
and file extensions are handled transparently.

## Why R2?

R2 storage is one of the two flagship backends for Contentia: zero egress fees, S3-compatible API,
and it runs natively alongside a Cloudflare Workers deployment. It requires an `R2Bucket` binding
(from `@cloudflare/workers-types`, an optional peer dependency of this package), so it's typically
used from a Worker with a `wrangler.toml` R2 bucket binding. To reach R2 from outside a Worker, use
[`contentia/storage/s3`](../storage-s3) against R2's S3 endpoint.

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { R2StorageRepository } from 'contentia/storage/r2';

export default {
  async fetch(request: Request, env: { CONTENT_BUCKET: R2Bucket }) {
    const repo = new R2StorageRepository(
      env.CONTENT_BUCKET, // R2Bucket binding
      { json: jsonSerializer }, // serializerRegistry
      'json', // defaultFileExtension
    );

    const post = await repo.getObject('posts/hello-world');
    return Response.json(post);
  },
};
```

### Constructor parameters

`R2StorageRepository` takes positional constructor arguments (not an options object):

| Parameter              | Position | Required | Default                                                                                          | Description                                                                                                              |
| ---------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `bucket`               | 1st      | yes      | —                                                                                                | An `R2Bucket` (the Workers binding, or any object implementing the same `head`/`get`/`put`/`delete`/`list` methods).     |
| `serializerRegistry`   | 2nd      | yes      | —                                                                                                | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                                      |
| `defaultFileExtension` | 3rd      | yes      | —                                                                                                | Extension used for newly created objects when no other extension is determined.                                          |
| `ignoreList`           | 4th      | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings.                                     |
| `determineExtension`   | 5th      | no       | `defaultDetermineExtension`                                                                      | Callback overriding how the on-write extension is chosen. Same contract as the other repositories' `determineExtension`. |

## Behaviour notes

- **Folder simulation.** Directories don't exist natively in R2; a folder is inferred from key
  prefixes, and an empty folder is represented by a `.keep` object so it survives listing.
- **`createdAt` survives overwrites.** R2's `uploaded` timestamp resets on every `put`, which would
  otherwise clobber an object's original creation time on update. This repository stores the
  original `createdAt` in R2 custom metadata (`x-contentia-created-at`) on create, and carries it
  forward on every subsequent `updateObject`.
- **Eventual consistency on writes.** After `createObject`/`createOrUpdateObject` writes, the
  repository tries to read the object back to return the canonical server-side view. If R2's
  eventual-consistency window means the readback briefly fails, it emits a recoverable warning and
  synthesizes the returned `StorageObject` from the write input instead of failing — the data that
  was written is durable even if it isn't immediately readable.
- **Extension handling.** Keys never carry a file extension in the public API —
  `getObject('posts/a')` resolves whichever registered extension exists in the bucket.
  `createObject` fails with `EntryAlreadyExistsError` if an object already exists under any
  registered extension.
- **Deletes.** `removeAtoms` deletes objects. A folder is removed only when it holds nothing but its
  `.keep` marker; a folder with anything else in it is skipped with a recoverable `ForbiddenError`.
  A key that is neither is skipped with a recoverable `NotFoundError`.
- **Capabilities.** `getCapabilities()` reports pagination as in-memory offset/page slicing (no
  cursor support) and `changes: unsupportedChanges` — R2 has no live change notifications, so
  `subscribeChanges` is not supported by this implementation.
- **Listings on missing folders.** R2 has no real folder concept, so an empty prefix listing (no
  objects, no common prefixes — not even a `.keep`) is indistinguishable from a nonexistent one.
  This repository treats that case as missing: `listAtoms`/`listAtomSummaries` return `total: 0`
  with no data, plus a `recoverableError` (`NotFoundError`) callers can inspect. This matches
  `storage-fs`'s `listAtoms` (though not its `listAtomSummaries`, which is deliberately silent — see
  LCMS-809 in that package's README), `storage-web`, `storage-web-fs`, WebDAV, GitLab, and Bitbucket
  on both methods, but differs from `contentia/storage-github`, `storage-drizzle`, and
  `storage-github-cdn`, which silently return `total: 0` either way. `storage-s3` behaves the same
  way, for the same reason. See LCMS-1004.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                                                                                                                                           |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | `createObject` puts with `onlyIf: { etagDoesNotMatch: '*' }`. R2 checks the condition as part of the write, and `put` resolves to `null` without storing anything when an object exists. `best-effort` when more than one extension is registered, since a key can then be stored under several object names. |
| `ifVersion`  | `enforced`    | `metadata.revisionId` is the object's unquoted etag. `updateObject` given one puts with `onlyIf: { etagMatches }`, and R2 stores nothing when the object changed or was deleted.                                                                                                                              |
| `ifEmpty`    | `best-effort` | R2 has no delete-if-prefix-empty. `removeAtoms` lists the folder, then deletes its `.keep` marker. Only the marker is deleted, so an object written in between survives.                                                                                                                                      |

A refused create fails with `EntryAlreadyExistsError`, a refused update with `VersionMismatchError`.
An update without a `revisionId` is unconditional; the last write wins.

## Testing

`packages/contentia/src/impl/storage-r2/testing.ts` exports `InMemoryR2Bucket`, an in-memory
`R2Bucket` stub that honours `onlyIf` the way R2 does (unquoted etags, `*` matches any object, a
failed condition resolves `put` to `null`), and `r2StorageContractCase`, which runs the shared
storage contract against it. `bucket.beforeNext(method, action)` runs `action` just before the next
call to `method`, to put another Worker's write between two of the repository's. See the
[storage testkit convention](../storage-fs/testing/README.md) for how to write your own.
