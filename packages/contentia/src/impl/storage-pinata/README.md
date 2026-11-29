# Pinata (IPFS)

`contentia/storage/pinata` is a `StorageRepository` on IPFS through
[Pinata](https://www.pinata.cloud)'s pinning API. It only needs `fetch` and Web Crypto. Unlike
path-addressed stores such as [`contentia/storage/s3`](../storage-s3), IPFS addresses content by its
hash (the CID), so the same content always has the same address and a write never changes existing
content: it pins new content under a new CID.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { PinataStorageRepository } from 'contentia/storage/pinata';

const repo = new PinataStorageRepository({
  auth: { token: process.env.PINATA_JWT! },
  gatewayUrl: 'https://your-dedicated-gateway.mypinata.cloud/ipfs', // optional
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                               | Description                                                                       |
| ---------------------- | -------- | ------------------------------------- | --------------------------------------------------------------------------------- |
| `auth.token`           | one of   | —                                     | Pinata JWT, sent as a Bearer token.                                               |
| `auth.tokenProvider`   | one of   | —                                     | `() => string \| Promise<string>`, called before every request. Takes precedence. |
| `auth.headers`         | no       | —                                     | Extra headers merged into every API request.                                      |
| `apiUrl`               | no       | `'https://api.pinata.cloud'`          | Pinning API base URL.                                                             |
| `gatewayUrl`           | no       | `'https://gateway.pinata.cloud/ipfs'` | Gateway content is read from, as `<gatewayUrl>/<cid>`.                            |
| `serializerRegistry`   | yes      | —                                     | Maps file extension → `StorageSerializer`.                                        |
| `defaultFileExtension` | yes      | —                                     | Extension used for new objects when no other one is determined.                   |
| `determineExtension`   | no       | `defaultDetermineExtension`           | Overrides how the extension of a new object is chosen.                            |
| `fetch`                | no       | `globalThis.fetch`                    | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.token` nor `auth.tokenProvider` is set. Gateway requests
carry no auth headers. The public gateway is rate-limited; set `gatewayUrl` to a dedicated gateway
for production.

## Pin metadata

CIDs are immutable; storage keys aren't. The key → CID mapping lives in each pin's metadata:

```
metadata.name                  = storage path, with the extension for objects ("notes/hello.md")
metadata.keyvalues.type        = 'file' | 'folder'
metadata.keyvalues.parent      = parent folder path
metadata.keyvalues.extension   = file extension (objects only)
metadata.keyvalues.path        = full key without the extension
```

Reads search `GET /data/pinList` by `metadata[keyvalues]` with `op: 'eq'`: `type` and `path` for a
lookup, `parent` for a listing, draining every page. They don't search by `metadata[name]`, which
[matches every name that contains the value](https://github.com/PinataCloud/Pinata-SDK#pinList-anchor),
so `a.md` would also find `ba.md` and `notes/a.md`.

## One CID per key

Pinata keeps one record per CID:
[`unpin`](https://docs.pinata.cloud/api-reference/endpoint/ipfs/unpin-file) and
[`hashMetadata`](https://github.com/PinataCloud/Pinata-SDK#hashMetadata-anchor) take a CID, and
pinning a CID the account already has answers `isDuplicate: true`. If two keys pinned the same CID,
the second would have no record of its own, and unpinning either would remove both. So no two keys
ever pin the same CID:

- **Objects** are pinned as a folder holding one file, with
  [Pinata's folder upload](https://docs.pinata.cloud/api-reference/endpoint/ipfs/pin-file-to-ipfs):
  the file part is named `contentia/<file>`, where `<file>` is the SHA-256 of the object's name
  (`notes/hello.md`) plus the extension. A folder's CID covers its file names as well as their
  bytes, so equal content at two keys gets two CIDs. Reads fetch `<gatewayUrl>/<cid>/<file>`, which
  serves the serialized content as is. The two folders share the file's blocks, which IPFS keeps
  while either is pinned.
- **Folder markers** are files whose bytes are their own path, so each folder has its own CID.

`metadata.revisionId` is the object's folder CID. It changes when the content changes and not
otherwise.

### Why not the v3 Files API

Pinata's [v3 Files API](https://docs.pinata.cloud/api-reference/endpoint/upload-a-file) deletes by
file id, but doesn't give equal content a record per upload: its upload answers `is_duplicate`, and
Pinata's SDK documents that a duplicate upload is folded into the earlier one ("Pinata kept an
earlier folder with the same content and removed this one, so its group and keyvalues may differ
from the ones requested"). Whether deleting one file id leaves a CID that another id still uses
isn't documented either. Moving to v3 would not separate two keys with the same bytes; separate CIDs
do, so the adapter stays on the pinning API.

## Updates

`updateObject` is copy-on-write:

```
1. pin the new content as the key's folder        → new CID
2. unpin the CID that was read
```

Between the two steps a search returns both pins. Reads and listings always take the one with the
latest `date_pinned`. When the content is unchanged, the new pin has the old CID and step 2 is
skipped.

## Operations

| Operation           | Pinata requests                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `getObject`         | one `pinList` search by `type` and `path`, then one gateway fetch of `<cid>/<file>`                          |
| `getFolder`         | one `pinList` search                                                                                         |
| `listAtomSummaries` | a folder lookup (skipped at the root), then one `pinList` search by `parent` per level                       |
| `createObject`      | duplicate check, a lookup and possibly a `pinFileToIPFS` per ancestor folder, one `pinFileToIPFS`, read-back |
| `updateObject`      | lookup, one `pinFileToIPFS`, one `unpin` unless the CID is unchanged, read-back                              |
| `removeAtoms`       | per key: folder lookup, then a children check or object lookup, then `unpin` for each of the key's CIDs      |

## Behaviour notes

- **Index lag.** Reads go through Pinata's `pinList` search, not the pin call itself. If the index
  lags behind a write, a read straight after it can miss the new pin or return the previous CID.
- **Metadata.** `metadata.revisionId` is the key's CID; see [Concurrent writes](#concurrent-writes).
  `createdAt` and `updatedAt` are both the pin's `date_pinned`, so `createdAt` moves on every
  update.
- **Missing folders.** Listing a folder with no folder pin completes with `total: 0` and a
  recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`. An
  `unpin` that answers 404 counts as done.
- **Unpinning is not deletion.** Pinata bills pinned size, so unpinned content stops counting, but
  it may stay retrievable through IPFS gateways until it is garbage-collected. Anyone who knows a
  CID can fetch its content, so treat everything you pin as public.
- **Capabilities.** Pagination is in-memory offset/page slicing over the search results. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                                                               |
| ------------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `best-effort` | `pinFileToIPFS` takes no precondition. `createObject` searches for the key, then pins, so a create that lands in between leaves two records for the key; reads take the newest.                                                   |
| `ifVersion`  | `best-effort` | `metadata.revisionId` is the key's CID. `updateObject` given one compares it with the newest record and fails with `VersionMismatchError` when they differ, then pins. A record pinned between the check and the pin is not seen. |
| `ifEmpty`    | `best-effort` | `removeAtoms` searches a folder for children by `parent`, then unpins the folder's marker. Only the marker is unpinned, so an object pinned in between survives.                                                                  |

Every check reads the `pinList` index, which can lag behind writes (see Index lag), so the window is
wider than one request. An update without a `revisionId` is unconditional; the last write wins.

## Errors

Pinning API and gateway responses map the same way:

| Response      | Error                     |
| ------------- | ------------------------- |
| network error | `ServiceUnavailableError` |
| 401           | `AuthenticationError`     |
| 403           | `ForbiddenError`          |
| 404           | `NotFoundError`           |
| 429           | `TooManyRequestsError`    |
| 5xx           | `ServiceUnavailableError` |
| other non-2xx | `InternalError`           |
