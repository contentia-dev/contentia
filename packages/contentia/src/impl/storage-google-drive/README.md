# Google Drive

`contentia/storage/google-drive` is a `StorageRepository` on Google Drive through the Drive REST v3
API. Each object is one Drive file and each folder is a real Drive folder (`mimeType:
'application/vnd.google-apps.folder'`). It only needs `fetch`, with no SDK dependency. You own the
OAuth2 flow and pass in a static access token or a token provider.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { GoogleDriveStorageRepository } from 'contentia/storage/google-drive';

const repo = new GoogleDriveStorageRepository({
  auth: {
    // Either a static token...
    accessToken: process.env.GOOGLE_ACCESS_TOKEN!,
    // ...or an async provider, called before every request:
    // tokenProvider: () => fetchFreshAccessToken(),
  },
  rootFolderId: '1a2b3c-DriveFolderIdForYourApp', // optional, defaults to My Drive
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                       |
| ---------------------- | -------- | --------------------------- | --------------------------------------------------------------------------------- |
| `auth.accessToken`     | one of   | —                           | Static OAuth2 bearer token.                                                       |
| `auth.tokenProvider`   | one of   | —                           | `() => string \| Promise<string>`, called before every request so it can refresh. |
| `auth.headers`         | no       | —                           | Extra headers merged into every request.                                          |
| `rootFolderId`         | no       | `'root'` (My Drive)         | Drive folder id that acts as the storage root. Shared-drive folder ids work too.  |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                                        |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.                   |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                            |
| `fetch`                | no       | `globalThis.fetch`          | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.accessToken` nor `auth.tokenProvider` is set.

### OAuth2 setup

1. Create a Google Cloud project and enable the **Google Drive API**.
2. Create an OAuth client ID (Web application) and configure your redirect URI.
3. Request the `drive.file` scope, which limits access to files the app itself created. Use `drive`
   only if you need to read existing user files.
4. Persist the refresh token and have `tokenProvider` return a fresh access token.

## Behaviour notes

- **Folders.** Drive has native folders, so `createFolder` creates a real folder and no `.keep`
  marker is needed. Creating an object creates any missing parent folders. Listing a folder that
  doesn't exist completes with `total: 0` and a recoverable `NotFoundError`.
- **Extensions.** Keys are extension-free. The Drive file name is `<key>.<ext>`, with `<ext>` taken
  from the registered serializers. Files without a registered extension are left out of listings.
  `createObject` fails with `EntryAlreadyExistsError` if the key exists under any registered
  extension.
- **Path resolution costs round-trips.** Drive addresses files by id, not path. The repository walks
  the path one segment at a time from the root and caches the resolved ids per instance; a cached id
  is checked with one metadata request before it is used. Keep one repository instance alive across
  requests so lookups hit the cache.
- **Duplicate names.** Drive allows several files with the same name in one folder. The repository
  uses the first match.
- **Deletes are permanent.** `removeAtoms` calls `DELETE /files/{id}`, which skips the Drive trash.
  It refuses to delete a non-empty folder (recoverable `ForbiddenError`) and reports missing keys as
  skipped with a recoverable `NotFoundError`.
- **`revisionId`** is the file's `version`, or its `md5Checksum` when Drive returns no `version`.
- **Shared drives.** Every request sets `supportsAllDrives=true`.
- **Uploads.** New files are a single `multipart/related` request and updates a single
  `uploadType=media` request. There are no resumable uploads, so this suits content files rather
  than large binaries.
- **Google-native formats** (Docs, Sheets and so on) are not exported or converted.
- **Capabilities.** `files.list` is paged through `nextPageToken` to completion, then offset/page
  slicing is applied in memory. Cursor pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares all three preconditions `best-effort`. Drive v3
documents no precondition on any write: `files.create`, `files.update` and `files.delete` list no
`If-Match` or other conditional parameter. The repository checks, then writes, in separate requests:

| Precondition | Value         | How                                                                                                                                                                     |
| ------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `best-effort` | `createObject` looks the key up under every registered extension, then creates the file. Names in a Drive folder aren't unique, so a racing create makes a second file. |
| `ifVersion`  | `best-effort` | `updateObject` compares a `metadata.revisionId` you pass with the file's `version`, then uploads.                                                                       |
| `ifEmpty`    | `best-effort` | `removeAtoms` lists a folder's children, then deletes the folder. Drive deletes a folder with every descendant you own.                                                 |

A write that lands between the check and the write goes undetected: a racing create leaves two files
with the same name (reads then use the first match), an update overwrites it, and a folder delete
removes the new child permanently. `createOrUpdateObject` is last write wins.

## Errors

| Drive response  | Error                     |
| --------------- | ------------------------- |
| network failure | `ServiceUnavailableError` |
| 400             | `InternalError`           |
| 401             | `AuthenticationError`     |
| 403             | `ForbiddenError`          |
| 404             | `NotFoundError`           |
| 409, 412        | `ConflictError`           |
| 429             | `TooManyRequestsError`    |
| 5xx             | `ServiceUnavailableError` |
| other non-2xx   | `InternalError`           |

Stored content that doesn't parse fails `getObject` with `InvalidData`.
