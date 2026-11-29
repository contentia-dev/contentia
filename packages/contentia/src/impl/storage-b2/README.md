# Backblaze B2

`contentia/storage/b2` is a `StorageRepository` on a
[Backblaze B2](https://www.backblaze.com/cloud-storage) bucket that talks the **native B2 API**, not
B2's S3-compatible endpoint. It only needs `fetch` and Web Crypto (for SHA-1), so it runs on Node,
Bun, Deno, Cloudflare Workers and in the browser.

To use B2 through its S3-compatible endpoint instead, use [`contentia/storage/s3`](../storage-s3)
with B2's endpoint on the `S3Client`.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { B2DataSource, B2StorageRepository } from 'contentia/storage/b2';

const dataSource = new B2DataSource({
  auth: {
    keyId: process.env.B2_KEY_ID!,
    applicationKey: process.env.B2_APPLICATION_KEY!,
  },
  bucketId: 'your-bucket-id',
  bucketName: 'your-bucket-name',
});

const repo = new B2StorageRepository({
  dataSource,
  basePath: 'cms', // optional subfolder of the bucket
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `B2DataSource` options

| Option                | Required | Default                       | Description                                                                               |
| --------------------- | -------- | ----------------------------- | ----------------------------------------------------------------------------------------- |
| `auth.keyId`          | yes      | —                             | Application key ID.                                                                       |
| `auth.applicationKey` | yes      | —                             | Application key.                                                                          |
| `bucketId`            | yes      | —                             | Bucket ID, used for uploads, listings and deletes.                                        |
| `bucketName`          | yes      | —                             | Bucket name, used in download URLs.                                                       |
| `authorizeUrl`        | no       | `https://api.backblazeb2.com` | Where `b2_authorize_account` is called. The API and download URLs come from its response. |
| `fetch`               | no       | `globalThis.fetch`            | Custom `fetch`, for tests and non-standard runtimes.                                      |
| `subtle`              | no       | `globalThis.crypto.subtle`    | Web Crypto `SubtleCrypto` used for the SHA-1 digest.                                      |

### `B2StorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `B2DataSource`.                                                                    |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.  |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new files when no other extension is determined.                  |
| `basePath`             | no       | `''`                                                                                             | Stores every file under this prefix. Callers never see it.                           |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new file is chosen.                                 |

## Auth

Create an application key in the Backblaze dashboard. The application key itself is only shown once,
when you create it. The key needs the **listFiles**, **readFiles**, **writeFiles** and
**deleteFiles** capabilities on the bucket.

Many B2 calls take the `bucketId`, while downloads use the `bucketName`, so both are required.

## How the native API works

- **Two-phase uploads.** An upload first calls `b2_get_upload_url`, which returns an upload URL and
  its own authorization token, then POSTs the file to that URL with that token. The data source
  caches the upload URL for 23 hours and fetches a new one when an upload returns 503 (retried
  once).
- **Versions.** Every upload creates a new version of the file name. Listings and reads see the
  latest version. A delete removes one `(fileName, fileId)` pair, so `removeAtoms` lists every
  version of the file and deletes each one.
- **SHA-1 on every upload.** Uploads carry an `X-Bz-Content-Sha1` header, which B2 checks against
  the body. The data source computes it with Web Crypto; `computeSha1Hex` is exported.
- **Bare `Authorization` header.** The token is sent as is, with no `Bearer` or `Basic` prefix,
  which matters if a proxy rewrites auth headers.
- **POST for metadata.** Listing and deleting are POSTs with a JSON body. Downloading content is the
  only GET.
- **Encoded file names.** File names are percent-encoded in download URLs and the `X-Bz-File-Name`
  header, with `/` left as is: B2 doesn't accept `%2F` in a URL path.

## Operation mapping

| Contentia operation         | Backblaze B2 native call(s)                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `getObject(key)`            | `b2_list_file_names` (extension probe), then `GET /file/{bucketName}/{fileName}`                             |
| `createObject(key, …)`      | Probe, then upload (`b2_get_upload_url` when not cached, then `POST <uploadUrl>`)                            |
| `updateObject(key, …)`      | Probe, then upload, which creates a new version                                                              |
| `createOrUpdateObject`      | Probe, then upload                                                                                           |
| `createFolder(key)`         | Upload of an empty `.keep` file                                                                              |
| `removeAtoms([k₁…kₙ])`      | Per key, in parallel: probe, `b2_list_file_versions`, then one `b2_delete_file_version` per version          |
| `listAtomSummaries(folder)` | `b2_list_file_names` with `delimiter: '/'` per folder level, 1000 entries per call, following `nextFileName` |
| `getCapabilities()`         | No I/O.                                                                                                      |

The extension probe is a `b2_list_file_names` for `<key>.` with `delimiter: '/'`, paged until it
finds `<key>.<extension>` for a registered extension. If the probe fails, the operation fails with
that error; a failed probe never counts as a missing key.

`b2_authorize_account` runs on the first call, and its token is cached for the lifetime of the data
source.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                                                                                                                                          |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ifAbsent`   | `best-effort` | [`b2_upload_file`](https://www.backblaze.com/apidocs/b2-upload-file) takes no conditional header, and every upload adds a version. `createObject` probes for the key under every registered extension, then uploads, so a create that lands in between becomes an older version of the same name.            |
| `ifVersion`  | `best-effort` | `metadata.revisionId` is the latest version's `fileId`. `updateObject` given one compares it with the `fileId` the probe finds and fails with `VersionMismatchError` when they differ, then uploads. A version uploaded between the probe and the upload is no longer the latest, but it is not overwritten. |
| `ifEmpty`    | `best-effort` | B2 has no delete-if-prefix-empty. `removeAtoms` lists the folder, then deletes the versions of its `.keep`. Only the marker is deleted, so a file written in between survives.                                                                                                                               |

An update without a `revisionId` is unconditional; the last upload wins.

## Caveats

- **Deleting removes every version.** `removeAtoms` deletes all versions of a file, oldest first, so
  an older version never becomes current. If a delete fails part-way, the newest versions are still
  there and the key reads as before. Unfinished large files are left alone. Updates still leave old
  versions behind until the key is removed; prune them with a B2 lifecycle rule.
- **No batch delete.** B2 has no bulk-delete endpoint, so `removeAtoms` makes one call per version
  and is not atomic. Missing keys are reported as skipped, with a recoverable `NotFoundError`. A
  folder key removes the folder's `.keep` when that is all it holds; a folder with anything else in
  it is skipped with a recoverable `ForbiddenError`.
- **Account-token expiry.** The account token from `b2_authorize_account` lasts about 24 hours. The
  data source doesn't refresh it on a 401; call `dataSource.invalidateAccountAuth()` to make the
  next call authorize again.
- **Timestamps.** `createdAt` and `updatedAt` are both the upload time of the latest version, so
  `createdAt` moves on every write. `metadata.revisionId` is that version's `fileId`.
- **Listing size.** Each folder level is read in full, 1000 entries per `b2_list_file_names` call,
  following `nextFileName` to the last page. Pagination is in-memory offset/page slicing over that
  result. Cursor pagination and `subscribeChanges` are not supported.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 429 →
  `TooManyRequestsError`, 5xx → `ServiceUnavailableError`. A 404 on a download, and B2's
  `file_not_present` on a delete, are `NotFoundError`; a 404 from any other call means a wrong API
  URL and is an `InternalError`, as is anything else.
