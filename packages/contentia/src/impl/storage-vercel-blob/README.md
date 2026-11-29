# Vercel Blob

`contentia/storage/vercel-blob` is a `StorageRepository` on
[Vercel Blob](https://vercel.com/docs/storage/vercel-blob) through its HTTP API. It only needs
`fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers, Vercel Edge and in the browser. No
`@vercel/blob` dependency.

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { VercelBlobDataSource, VercelBlobStorageRepository } from 'contentia/storage/vercel-blob';

const dataSource = new VercelBlobDataSource({
  auth: { token: process.env.BLOB_READ_WRITE_TOKEN! },
});

const repo = new VercelBlobStorageRepository({
  dataSource,
  basePath: 'cms', // optional key prefix
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { title: 'hi' } });
```

### `VercelBlobDataSource` options

| Option               | Required | Default                             | Description                                                                       |
| -------------------- | -------- | ----------------------------------- | --------------------------------------------------------------------------------- |
| `auth.token`         | one of   | —                                   | Read-write token from the Vercel dashboard (`BLOB_READ_WRITE_TOKEN`).             |
| `auth.tokenProvider` | one of   | —                                   | `() => string \| Promise<string>`, called before every request. Wins if both set. |
| `auth.headers`       | no       | —                                   | Extra headers merged into every API request.                                      |
| `apiUrl`             | no       | `'https://blob.vercel-storage.com'` | API base URL.                                                                     |
| `fetch`              | no       | `globalThis.fetch`                  | `fetch` implementation, for tests and runtimes without a global.                  |

The token is sent as `Authorization: Bearer …` on API requests, with `x-api-version: 13`, the API
version the `@vercel/blob` 2.9 SDK sends. Reads fetch the blob's public URL without the token. The
constructor throws if neither `auth.token` nor `auth.tokenProvider` is set.

### `VercelBlobStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `VercelBlobDataSource`.                                                            |
| `basePath`             | no       | `''`                                                                                             | Stores every key under this prefix. Callers never see it.                            |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## Operation mapping

| Operation                   | Vercel Blob call(s)                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `getObject(key)`            | `GET /?prefix=<key>.`, then GET of the blob URL                                                        |
| `createObject`              | `GET /?prefix=<key>.`, then `PUT /?pathname=<key>.<ext>` with `x-allow-overwrite: 0`                   |
| `updateObject`              | `GET /?prefix=<key>.`, then `PUT` to the resolved pathname with `x-allow-overwrite: 1` or `x-if-match` |
| `createOrUpdateObject`      | `GET /?prefix=<key>.`, then `PUT` to the existing or new pathname, overwrite allowed                   |
| `createFolder(key)`         | `PUT /?pathname=<key>/.keep`                                                                           |
| `removeAtoms([k₁…kₙ])`      | n × `GET /?prefix=…`, then one `POST /delete` with every URL                                           |
| `listAtomSummaries(folder)` | `GET /?prefix=<folder>/&cursor=…` until `hasMore` is false                                             |

The `GET /?prefix=<key>.` probe pages through the cursor until it finds `<key>.<extension>` for a
registered extension. If it fails, the operation fails with that error; a failed probe never counts
as a missing key. Every write re-reads the object afterwards, which adds another list and blob GET.

## Behaviour notes

- **Uploads.** Uploads send their options as headers, as the SDK does: `x-add-random-suffix: 0`, so
  a key always maps to the same pathname, and `x-vercel-blob-access: public`. Creates send
  `x-allow-overwrite: 0`; updates send `x-allow-overwrite: 1`, plus `x-if-match` when they carry a
  `revisionId`. See [Concurrent writes](#concurrent-writes).
- **Folders.** Vercel Blob has no folders. `createFolder` writes an empty `.keep` blob, and a folder
  exists while anything is stored under its prefix. Listing a folder that doesn't exist completes
  empty, with no warning.
- **Listings read the whole subtree.** The list endpoint has no delimiter, so listing a folder pages
  through every descendant and groups them by their next path segment. Keep hot folders shallow.
- **Extensions.** Pathnames are `<key>.<ext>`. `createObject` fails with `EntryAlreadyExistsError`
  if the key exists under any registered extension.
- **Deletes.** `POST /delete` takes URLs, not pathnames, so `removeAtoms` resolves each key to its
  URL first, then deletes them all in one request. A folder key deletes the folder's `.keep` when
  that is all it holds; a folder with anything else in it is skipped with a recoverable
  `ForbiddenError`. A missing key is skipped with a recoverable `NotFoundError`.
- **Metadata.** `revisionId` is the blob's ETag, which changes on every write. `createdAt` and
  `updatedAt` are both the blob's `uploadedAt`, which an overwrite moves.
- **Caching.** Reads go through Vercel's CDN, which can serve the previous content for up to 60
  seconds after an overwrite or delete. The `revisionId` comes from the list API and is current, so
  in that window it can be newer than the content it comes with.
- **Access.** Blobs are readable by anyone with the URL. For private content, serve reads through
  your own function.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                                                                                                                                           |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | `createObject` uploads with `x-allow-overwrite: 0`, and the Blob API [refuses a pathname that already exists](https://vercel.com/docs/vercel-blob#overwriting-blobs) as part of the upload. `best-effort` when more than one extension is registered, since a key can then be stored under several pathnames. |
| `ifVersion`  | `enforced`    | `metadata.revisionId` is the blob's ETag. `updateObject` given one uploads with `x-if-match` set to it, a [conditional write](https://vercel.com/docs/vercel-blob#conditional-writes): the Blob API replaces the blob only while its ETag matches.                                                            |
| `ifEmpty`    | `best-effort` | The Blob API has no delete-if-prefix-empty, and `x-if-match` on a delete guards one blob, not a folder. `removeAtoms` lists the folder, then deletes its `.keep`. Only the marker is deleted, so an object written in between survives.                                                                       |

A refused create fails with `EntryAlreadyExistsError`, a refused update with `VersionMismatchError`.
An update without a `revisionId` is unconditional; the last write wins. The conditions are checked
against the stored blob, but reads are not: in the CDN window described under Caching, `getObject`
can return the previous content with the current `revisionId`, and an update based on that read
passes the check.

## Errors

The API's error body carries a code, which decides the error, as it does in the SDK:

| Vercel Blob response                 | Error                                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| network failure                      | `ServiceUnavailableError`                                                                     |
| `not_found`                          | `NotFoundError`                                                                               |
| `store_not_found`                    | `InternalError`                                                                               |
| `forbidden`                          | `ForbiddenError`                                                                              |
| `bad_request` saying the blob exists | `EntryAlreadyExistsError`                                                                     |
| `precondition_failed`                | `VersionMismatchError`                                                                        |
| `rate_limited`                       | `TooManyRequestsError`                                                                        |
| `service_unavailable`                | `ServiceUnavailableError`                                                                     |
| no code: 401 / 403 / 429 / 5xx       | `AuthenticationError` / `ForbiddenError` / `TooManyRequestsError` / `ServiceUnavailableError` |
| anything else, including a bare 404  | `InternalError`                                                                               |

A blob URL that answers 404 on read is a `NotFoundError`.
