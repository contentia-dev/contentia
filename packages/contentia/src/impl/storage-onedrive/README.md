# OneDrive

`contentia/storage/onedrive` is a `StorageRepository` on a OneDrive personal drive, OneDrive for
Business or a SharePoint document library, through the
[Microsoft Graph API](https://learn.microsoft.com/en-us/graph/). It only needs `fetch`, so it runs
on Node, Bun, Deno, Cloudflare Workers and in the browser. You acquire the access token (MSAL,
`@azure/identity`, device-code flow) and pass it in.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { OneDriveDataSource, OneDriveStorageRepository } from 'contentia/storage/onedrive';

const dataSource = new OneDriveDataSource({
  auth: {
    accessToken: process.env.GRAPH_ACCESS_TOKEN!,
    // ...or an async provider, called before every request:
    // tokenProvider: async () => fetchFreshTokenFromMsal(),
  },
});

const repo = new OneDriveStorageRepository({
  dataSource,
  basePath: 'cms', // optional subfolder of the drive
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `OneDriveDataSource` options

| Option               | Required | Default                              | Description                                                                       |
| -------------------- | -------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| `auth.accessToken`   | one of   | —                                    | Bearer token from Microsoft Entra.                                                |
| `auth.tokenProvider` | one of   | —                                    | `() => string \| Promise<string>`, called before every request. Wins if both set. |
| `auth.headers`       | no       | —                                    | Extra headers merged into every request.                                          |
| `drivePath`          | no       | `'/me/drive'`                        | Drive to address, e.g. `/drives/{driveId}` or `/sites/{siteId}/drive`.            |
| `apiUrl`             | no       | `'https://graph.microsoft.com/v1.0'` | Graph API base URL.                                                               |
| `fetch`              | no       | `globalThis.fetch`                   | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.accessToken` nor `auth.tokenProvider` is set. Every request,
including the repository's `$batch` sub-requests, addresses `drivePath`.

### `OneDriveStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `OneDriveDataSource`.                                                              |
| `basePath`             | no       | `''` (drive root)                                                                                | Scopes every key under this folder of the drive.                                     |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## Operation mapping

Graph addresses drive items by path (`{drive}/root:/notes/hello.md:`), so no key-to-id lookup is
needed.

| Operation                   | Microsoft Graph call(s)                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| `getObject(key)`            | 1 × `$batch` (one GET per extension) + 1 × GET of `@microsoft.graph.downloadUrl`                |
| `createObject`              | 1 × resolve `$batch` + parent folders (see below) + 1 × `PUT :/content?@…conflictBehavior=fail` |
| `updateObject`              | 1 × resolve `$batch` + 1 × `PUT :/content?@…conflictBehavior=replace`                           |
| `createOrUpdateObject`      | 1 × resolve `$batch` + parent folders for a new key + 1 × `PUT …conflictBehavior=replace`       |
| `createFolder(key)`         | The folder and any missing folder above it (see below)                                          |
| `removeAtoms([k₁…kₙ])`      | n × resolve `$batch`, then `$batch`es of up to 20 `DELETE` sub-requests                         |
| `listAtomSummaries(folder)` | `GET :/children` per folder level, following `@odata.nextLink` to the last page                 |

## Behaviour notes

- **Reads.** Graph returns a short-lived pre-signed `@microsoft.graph.downloadUrl` with every file's
  metadata. `getObject` fetches the content from that URL without an `Authorization` header, so a
  read is one authenticated request plus one unauthenticated one. Don't cache the URL yourself.
- **Parent folders.** Before uploading a new object, and in `createFolder`, the repository makes
  sure every folder above the key exists: a GET of the parent, and on a 404 the same for its parent,
  then `POST :/children` with `{name, folder: {}}` for each missing one. A folder another writer
  created first counts as created. With `basePath`, the base folder is created the same way.
- **`revisionId`** is the item's `eTag`.
- **Extensions.** Keys are extension-free; a file is `<key>.<ext>`. `createObject` fails with
  `EntryAlreadyExistsError` if the key exists under any registered extension. Resolving a key probes
  at most the first 20 registered extensions, one `$batch`.
- **Folders.** Graph has native folders, so no `.keep` marker is needed. Graph answers 404 for the
  children of a missing folder, so listing one completes empty with `total: 0` and a recoverable
  `NotFoundError`.
- **Deletes.** `removeAtoms` batches its `DELETE`s, 20 sub-requests per `$batch`. A 404 counts as
  removed. A failed sub-request is reported as skipped with its mapped error (see below), a
  non-empty folder with a recoverable `ForbiddenError`, and a missing key with a recoverable
  `NotFoundError`. `$batch` runs sub-requests independently, not as a transaction.
- **Uploads.** Writes are a single `PUT …/content` request. Upload sessions are not supported, so
  this suits content files rather than large binaries.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full `/children` listings.
  Cursor pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value                                                        | How                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` with one registered extension, else `best-effort` | `createObject` uploads with `conflictBehavior=fail`, and Graph refuses the `PUT` with a 409 when a file of that name exists. The name carries the extension, so with several registered, a racing create under another extension is only caught by the probe before the upload.    |
| `ifVersion`  | `best-effort`                                                | `updateObject` compares a `metadata.revisionId` you pass with the `eTag` it reads, then uploads. Graph documents no precondition on the simple upload; its `if-match` is documented on `createUploadSession`, where it is checked when the session opens, not when the bytes land. |
| `ifEmpty`    | `best-effort`                                                | `removeAtoms` reads a folder's `childCount`, then deletes it. `DELETE` takes `if-match`, but a folder's `eTag` doesn't change when children are added, and OneDrive for Business and SharePoint don't return a folder `cTag`.                                                      |

A lost `ifAbsent` race fails with `EntryAlreadyExistsError`. On the `best-effort` axes, a write that
lands between the check and the write goes undetected: an update overwrites it, and a folder delete
takes the new child with it (Graph deletes a folder with its contents, into the recycle bin).
`createOrUpdateObject` is last write wins.

## Errors

| Graph response       | Error                     |
| -------------------- | ------------------------- |
| network failure      | `ServiceUnavailableError` |
| 401                  | `AuthenticationError`     |
| 403                  | `ForbiddenError`          |
| 404                  | `NotFoundError`           |
| 409                  | `EntryAlreadyExistsError` |
| 412                  | `VersionMismatchError`    |
| 429                  | `TooManyRequestsError`    |
| 5xx                  | `ServiceUnavailableError` |
| body that isn't JSON | `InternalError`           |
| other non-2xx        | `InternalError`           |

`$batch` sub-responses are mapped the same way. Key resolution treats only a 404 as "not found": any
other failure, of the batch or of one probe, fails `getObject`, `createObject`, `removeAtoms` and
the rest with the error above.

Stored content that doesn't parse fails `getObject` with `InvalidData`.
