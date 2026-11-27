# Pinata (IPFS)

`contentia/storage/pinata` is a `StorageRepository` on IPFS through
[Pinata](https://www.pinata.cloud)'s pinning API. It only needs `fetch`. Unlike path-addressed
stores such as [`contentia/storage/s3`](../storage-s3), IPFS addresses content by its hash (the
CID), so the same content always has the same address and a write never changes existing content: it
pins new content under a new CID.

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

Reads search `GET /data/pinList` by `metadata[name]` or by `metadata[keyvalues]` (the `parent`
filter for listings), draining every page. Folders are pins of empty content.

## Updates

`updateObject` is copy-on-write:

```
1. pin the new content under the same metadata.name   → new CID
2. unpin the old CID
```

Between the two steps a search returns both pins. Reads and listings always take the one with the
latest `date_pinned`. When the content is unchanged, the new pin has the old CID and step 2 is
skipped.

## Operations

| Operation           | Pinata requests                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `getObject`         | one `pinList` search per registered extension, in parallel, then one gateway fetch                           |
| `getFolder`         | one `pinList` search                                                                                         |
| `listAtomSummaries` | a folder lookup (skipped at the root), then one `pinList` search by `parent` per level                       |
| `createObject`      | duplicate check, a lookup and possibly a `pinFileToIPFS` per ancestor folder, one `pinFileToIPFS`, read-back |
| `updateObject`      | lookup, one `pinFileToIPFS`, one `unpin` unless the CID is unchanged, read-back                              |
| `removeAtoms`       | per key: folder lookup, then a children check or object lookup, then `unpin` for every pin with that name    |

## Behaviour notes

- **Index lag.** Reads go through Pinata's `pinList` search, not the pin call itself. If the index
  lags behind a write, a read straight after it can miss the new pin or return the previous CID.
- **Metadata.** `metadata.revisionId` is the CID, but it isn't checked on write: there is no
  optimistic concurrency, and concurrent writers race. `createdAt` and `updatedAt` are both the
  pin's `date_pinned`, so `createdAt` moves on every update.
- **Missing folders.** Listing a folder with no folder pin completes with `total: 0` and a
  recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`. An
  `unpin` that answers 404 counts as done.
- **Shared content.** The same bytes at two keys have one CID, and `unpin` takes a CID. Deleting or
  updating one of those keys unpins the content of the other as well. Folder markers pin their own
  path, so each folder has its own CID.
- **Unpinning is not deletion.** Pinata bills pinned size, so unpinned content stops counting, but
  it may stay retrievable through IPFS gateways until it is garbage-collected. Anyone who knows a
  CID can fetch its content, so treat everything you pin as public.
- **Capabilities.** Pagination is in-memory offset/page slicing over the search results. Cursor
  pagination and `subscribeChanges` are not supported.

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
