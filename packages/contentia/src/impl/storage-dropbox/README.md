# Dropbox

`contentia/storage/dropbox` is a `StorageRepository` on a Dropbox account, using the
[Dropbox HTTP API v2](https://www.dropbox.com/developers/documentation/http/documentation) over
`fetch`. It runs on Node, Bun, Deno, Cloudflare Workers and in the browser.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { DropboxStorageRepository } from 'contentia/storage/dropbox';

const repo = new DropboxStorageRepository({
  auth: {
    // Either a static token...
    accessToken: process.env.DROPBOX_ACCESS_TOKEN!,
    // ...or an async provider, called before every request, so refreshed tokens are picked up:
    // tokenProvider: () => fetchFreshAccessToken(),
  },
  rootPath: '/contentia-content', // optional
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                            | Description                                                                                      |
| ---------------------- | -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `auth`                 | yes      | —                                  | `{ accessToken }` or `{ tokenProvider }`, plus optional extra `headers` sent with every request. |
| `serializerRegistry`   | yes      | —                                  | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.              |
| `defaultFileExtension` | yes      | —                                  | Extension used for new files when no other extension is determined.                              |
| `rootPath`             | no       | the app's root                     | Dropbox folder that holds the store, so one account can host several stores.                     |
| `determineExtension`   | no       | `defaultDetermineExtension`        | Overrides how the extension of a new file is chosen.                                             |
| `apiUrl`               | no       | `https://api.dropboxapi.com/2`     | Metadata API base URL.                                                                           |
| `contentUrl`           | no       | `https://content.dropboxapi.com/2` | Content (upload/download) API base URL.                                                          |
| `fetch`                | no       | `globalThis.fetch`                 | Custom `fetch`, for tests and non-standard runtimes.                                             |

### OAuth2 setup

The repository takes an access token; the OAuth2 flow is yours.

1. Create an app in the [Dropbox developer console](https://www.dropbox.com/developers/apps).
2. Pick the **App folder** permission type so the app only sees its own folder, or **Full Dropbox**
   if it needs more.
3. Request the `files.content.read` and `files.content.write` scopes.
4. Store the refresh token, mint access tokens from it, and return them from `tokenProvider`.

## Concurrent writes

`getCapabilities().writePreconditions` reports:

- **`ifAbsent`: `enforced` with one registered extension, `best-effort` with several.**
  `createObject` uploads with mode `add`, so Dropbox refuses the upload when the file exists and the
  call fails with `EntryAlreadyExistsError`. A file is stored as `<key>.<extension>`, though, so two
  racing creates of one key under different extensions write different paths and Dropbox sees no
  conflict.
- **`ifVersion`: `enforced`.** `getObject` returns the file's `rev` as `metadata.revisionId`.
  `updateObject` with it uploads with mode `update` at that `rev`, so Dropbox writes only if the
  file is still at it; otherwise the call fails with `VersionMismatchError`.
- **`ifEmpty`: `best-effort`.** `delete_v2` deletes a folder with everything in it and has no
  empty-only option. `removeAtoms` asks for one child first; a file written between that check and
  the delete is deleted with the folder.

Revision-checked updates and `createObject` uploads send `strict_conflict: true`. Without it,
Dropbox reports no conflict when the file already holds the same content, and recreates a file
deleted since the given `rev`. Without a `revisionId`, `updateObject` overwrites.

```ts
const obj = await repo.getObject('hello');
await repo.updateObject({
  key: 'hello',
  content: { body: 'edited' },
  metadata: { revisionId: obj.metadata?.revisionId },
});
```

## Behaviour notes

- **Paths, not ids.** Dropbox addresses files by path and keeps names unique per folder
  (case-insensitively). Unlike [`contentia/storage/google-drive`](../storage-google-drive), there is
  no path-to-id walk and no duplicate names to choose between.
- **Real folders.** Empty folders exist natively, so there are no `.keep` placeholders. Creating an
  object creates any missing parent folders first, one `create_folder_v2` call per path segment.
- **Extensions.** Files are stored as `<key>.<extension>`, and the public API never shows the
  extension. A read checks each registered extension with `get_metadata` until one exists, then
  downloads it. Files whose extension has no registered serializer are left out of listings.
- **Timestamps.** `createdAt` is the file's `client_modified`, `updatedAt` its `server_modified`.
- **Deletes.** `removeAtoms` calls `/files/delete_v2`, which moves the file to Dropbox's deleted
  files, where it can be restored for as long as the account's plan keeps them. Non-empty folders
  are refused with a recoverable `ForbiddenError`, missing keys are skipped with a recoverable
  `NotFoundError`. The emptiness check asks `list_folder` for one entry (`limit: 1`) instead of
  reading the whole folder, and counts every child, including files no serializer reads.
- **Content is required.** `createObject` and `createOrUpdateObject` without content fail with
  `InvalidData`.
- **Missing folders.** Listing a folder that doesn't exist returns `total: 0` with a recoverable
  `NotFoundError`.
- **Two hostnames.** Metadata calls go to `api.dropboxapi.com`; uploads and downloads go to
  `content.dropboxapi.com` with their arguments in the `Dropbox-API-Arg` header. Uploads are always
  sent as `application/octet-stream`, the only `Content-Type` the upload endpoint accepts.
- **Errors.** A 409 whose body says `not_found` → `NotFoundError`; a write conflict on a
  revision-checked update → `VersionMismatchError`, on `createObject` → `EntryAlreadyExistsError`;
  any other 409 → `ConflictError`. 401 → `AuthenticationError`, 403 → `ForbiddenError`, 429 →
  `TooManyRequestsError`, 5xx, an unreachable API or a failing `tokenProvider` →
  `ServiceUnavailableError`, an unreadable response or anything else → `InternalError`.
- **Capabilities.** `/files/list_folder` is paged through `list_folder/continue` until `has_more` is
  false, then offset/page slicing is applied in memory. Cursor pagination and `subscribeChanges` are
  not supported.

## What this does not do

- No chunked or resumable uploads. Each write is a single `/files/upload` of the serialized body,
  which suits content, not large binary assets.
- No share links and no team-folder handling.
- No Dropbox Paper or other non-file content.
