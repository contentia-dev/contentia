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

The constructor throws if neither `auth.accessToken` nor `auth.tokenProvider` is set. The
repository's `$batch` sub-requests (key resolution and deletes) always address `/me/drive`, whatever
`drivePath` is set to, so use a delegated token for the drive you want to read.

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

| Operation                   | Microsoft Graph call(s)                                                          |
| --------------------------- | -------------------------------------------------------------------------------- |
| `getObject(key)`            | 1 × `$batch` (one GET per extension) + 1 × GET of `@microsoft.graph.downloadUrl` |
| `createObject`              | 1 × resolve `$batch` + 1 × `PUT :/content?@…conflictBehavior=fail`               |
| `updateObject`              | 1 × resolve `$batch` + 1 × `PUT :/content?@…conflictBehavior=replace`            |
| `createOrUpdateObject`      | 1 × resolve `$batch` + 1 × `PUT :/content?@…conflictBehavior=replace`            |
| `createFolder(key)`         | 1 × `POST :/children` with `{name, folder: {}}`                                  |
| `removeAtoms([k₁…kₙ])`      | n × resolve `$batch`, then `$batch`es of up to 20 `DELETE` sub-requests          |
| `listAtomSummaries(folder)` | 1 × `GET :/children` per folder level                                            |

## Behaviour notes

- **Reads.** Graph returns a short-lived pre-signed `@microsoft.graph.downloadUrl` with every file's
  metadata. `getObject` fetches the content from that URL without an `Authorization` header, so a
  read is one authenticated request plus one unauthenticated one. Don't cache the URL yourself.
- **Conflict behaviour.** `createObject` sends `conflictBehavior=fail`, so a race with another
  writer surfaces as `EntryAlreadyExistsError`. Updates use `replace`. `createFolder` uses `fail`
  and treats "already exists" as success.
- **Extensions.** Keys are extension-free; a file is `<key>.<ext>`. `createObject` fails with
  `EntryAlreadyExistsError` if the key exists under any registered extension. Resolving a key probes
  at most the first 20 registered extensions, one `$batch`.
- **Folders.** Graph has native folders, so no `.keep` marker is needed. Graph answers 404 for the
  children of a missing folder, so listing one fails with `NotFoundError`.
- **Deletes.** `removeAtoms` batches its `DELETE`s, 20 sub-requests per `$batch`. A 404 counts as
  removed. A failed sub-request is reported as skipped with a recoverable `BadRequestError`, a
  non-empty folder with a recoverable `ForbiddenError`, and a missing key with a recoverable
  `NotFoundError`. `$batch` runs sub-requests independently, not as a transaction.
- **`revisionId`** is the item's `eTag`. Updates don't send it back, so there is no optimistic
  concurrency.
- **Uploads.** Writes are a single `PUT …/content` request. Upload sessions are not supported, so
  this suits content files rather than large binaries.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `/children` responses.
  Cursor pagination and `subscribeChanges` are not supported.

## Errors

| Graph response  | Error                     |
| --------------- | ------------------------- |
| network failure | `ServiceUnavailableError` |
| 401             | `AuthenticationError`     |
| 403             | `ForbiddenError`          |
| 404             | `NotFoundError`           |
| 409             | `EntryAlreadyExistsError` |
| 429             | `TooManyRequestsError`    |
| 5xx             | `ServiceUnavailableError` |
| other non-2xx   | `InternalError`           |

Key resolution (the extension-probing `$batch`) treats any failure as "not found", so `getObject`,
`updateObject` and `removeAtoms` report `NotFoundError` rather than the error above when that
request fails.
