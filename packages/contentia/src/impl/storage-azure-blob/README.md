# Azure Blob Storage

`contentia/storage/azure-blob` is a `StorageRepository` on an Azure Blob Storage container. Folders
are `/`-delimited prefixes of blob names, the same model as [`contentia/storage/s3`](../storage-s3).

`@azure/storage-blob` is not a dependency of `contentia`. Install it yourself and hand a
`ContainerClient` to `azureContainerOps`, which only relies on the few `ContainerClient` methods it
calls.

```bash
pnpm add contentia @azure/storage-blob
```

## Usage

```ts
import { BlobServiceClient } from '@azure/storage-blob';
import { markdownSerializer } from 'contentia/serializers/markdown';
import { AzureBlobStorageRepository, azureContainerOps } from 'contentia/storage/azure-blob';

const blobServiceClient = BlobServiceClient.fromConnectionString(
  process.env.AZURE_STORAGE_CONNECTION_STRING!,
);
const containerClient = blobServiceClient.getContainerClient('contentia-content');

const repo = new AzureBlobStorageRepository({
  ops: azureContainerOps(containerClient),
  basePath: 'site-a', // optional
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                                                          |
| ---------------------- | -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ops`                  | yes      | —                           | A `BlobOps`, see below. `azureContainerOps(containerClient)` builds one from an SDK `ContainerClient`.               |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                                  |
| `defaultFileExtension` | yes      | —                           | Extension used for new blobs when no other extension is determined. A leading `.` is stripped.                       |
| `basePath`             | no       | `''`                        | Stores every blob under this prefix, e.g. `'site-a'` stores `docs/x.md` as `site-a/docs/x.md`. Callers never see it. |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new blob is chosen.                                                                 |

### Credentials

The repository never sees credentials: the `ContainerClient` owns them. Build it the way your
deployment authenticates:

```ts
// Connection string
const blobServiceClient = BlobServiceClient.fromConnectionString(connStr);

// Account key
const credential = new StorageSharedKeyCredential('account', 'key');
const blobServiceClient = new BlobServiceClient(
  `https://account.blob.core.windows.net`,
  credential,
);

// Managed identity / DefaultAzureCredential
import { DefaultAzureCredential } from '@azure/identity';
const blobServiceClient = new BlobServiceClient(
  `https://account.blob.core.windows.net`,
  new DefaultAzureCredential(),
);
```

### `BlobOps`

The repository reaches Azure through `BlobOps`, five methods: `exists`, `download`, `upload`,
`delete` and `listByHierarchy`. `download` returns the content together with the ETag and
`Last-Modified` of the version it read, from one Get Blob request. `upload` takes optional
`conditions` (`ifMatch`, `ifNoneMatch`), passed to the SDK's `conditions` option.
`azureContainerOps` implements them over the SDK and turns the download stream (Node) or `Blob`
(browser) into a string. Implement `BlobOps` yourself to run without the SDK, or to test against a
plain in-memory object.

## Behaviour notes

- **Folders.** A folder is a name prefix. Listings use `listBlobsByHierarchy` with a `/` delimiter
  and return the direct children; `depth` walks further down one level at a time. `createFolder`
  writes an empty `.keep` blob so an empty folder can still be listed, and `.keep` blobs never
  appear in listings. Azure keeps no folder timestamps, so a folder's `createdAt` and `updatedAt`
  are the time of the request.
- **Extensions.** Blobs are named `<key>.<extension>`, and the public API never shows the extension:
  `getObject('posts/a')` finds whichever registered extension exists. `createObject` fails with
  `EntryAlreadyExistsError` if the key exists under any registered extension. The blob's content
  type follows the extension (`application/json`, `text/markdown`, `text/yaml`, …), with
  `application/octet-stream` for anything unrecognised.
- **Timestamps.** `createdAt` and `updatedAt` both come from the blob's `Last-Modified`, so
  `createdAt` moves on every write.
- **`revisionId`** is the blob's ETag, taken from the same download as the content, so it always
  belongs to the content returned. Pass it back as `metadata.revisionId` on `updateObject` to make
  the upload conditional; see [Concurrent writes](#concurrent-writes).
- **Deletes.** `removeAtoms` resolves each key first. A key with no blob is a folder: one that holds
  only its `.keep` blob is removed, one that holds anything else is refused with a recoverable
  `ForbiddenError`. Missing keys are reported as skipped, with a recoverable `NotFoundError`.
- **Errors.** SDK errors map to Contentia errors: `BlobNotFound`, `ContainerNotFound` and HTTP 404 →
  `NotFoundError`, 401 → `AuthenticationError`, 403 → `ForbiddenError`, 409 `BlobAlreadyExists` →
  `EntryAlreadyExistsError`, 412 or `ConditionNotMet` → `VersionMismatchError`, 429 →
  `TooManyRequestsError`, 5xx → `ServiceUnavailableError`, anything else → `InternalError`.
  `getObject`, `getFolder` and `getAtom` fail with `NotFoundError` only when nothing exists at the
  key. When an `exists`, `download` or listing call fails, they fail with that call's mapped error,
  and `createObject` does not upload.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports how each write precondition holds up when two writers
race:

| Precondition | Value                                                        | Why                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` with one registered extension, else `best-effort` | `createObject` uploads with `If-None-Match: *`, so Azure refuses it when the blob exists (409 `BlobAlreadyExists`, reported as `EntryAlreadyExistsError`). The same key under another registered extension is a different blob: with several extensions, only the existence probe before the upload sees a create of `<key>.<other>`. |
| `ifVersion`  | `enforced`                                                   | `updateObject` with a `metadata.revisionId` uploads with `If-Match: <revisionId>`, so Azure refuses it when the blob changed since (412, reported as `VersionMismatchError`). Without a `revisionId` the upload is unconditional and the last write wins.                                                                             |
| `ifEmpty`    | `best-effort`                                                | `removeAtoms` lists the folder, then deletes its `.keep` blob. Azure has no condition across blobs, so a blob written into the folder between the two requests goes unnoticed.                                                                                                                                                        |

## What this does not do

- Block blobs only: each write is a single upload of the serialized body. No append or page blobs.
- No snapshot or soft-delete handling. Those are container settings you configure in Azure.
- No SAS token issuance. Bring a `ContainerClient` that already has credentials.
