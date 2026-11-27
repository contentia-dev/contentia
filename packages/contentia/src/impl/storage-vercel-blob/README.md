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

The token is sent as `Authorization: Bearer …` on API requests. Reads fetch the blob's public URL
without it. The constructor throws if neither `auth.token` nor `auth.tokenProvider` is set.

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

| Operation                   | Vercel Blob call(s)                                               |
| --------------------------- | ----------------------------------------------------------------- |
| `getObject(key)`            | `GET /?prefix=<key>.`, then GET of the blob URL                   |
| `createObject`              | `GET /?prefix=<key>.`, then `PUT /<key>.<ext>?addRandomSuffix=0`  |
| `updateObject`              | `GET /?prefix=<key>.`, then `PUT` to the resolved pathname        |
| `createOrUpdateObject`      | `GET /?prefix=<key>.`, then `PUT` to the existing or new pathname |
| `createFolder(key)`         | `PUT /<key>/.keep`                                                |
| `removeAtoms([k₁…kₙ])`      | n × `GET /?prefix=…`, then one `POST /delete` with every URL      |
| `listAtomSummaries(folder)` | `GET /?prefix=<folder>/&cursor=…` until `hasMore` is false        |

Every write re-reads the object afterwards, which adds another list and blob GET.

## Behaviour notes

- **No random suffix.** Vercel Blob appends a random suffix to uploaded pathnames by default. The
  data source sends `addRandomSuffix=0` on every upload so a key always maps to the same pathname
  and overwrites replace the blob.
- **Folders.** Vercel Blob has no folders. `createFolder` writes an empty `.keep` blob, and a folder
  exists while anything is stored under its prefix. Listing a folder that doesn't exist completes
  empty, with no warning.
- **Listings read the whole subtree.** The list endpoint has no delimiter, so listing a folder pages
  through every descendant and groups them by their next path segment. Keep hot folders shallow.
- **Extensions.** Pathnames are `<key>.<ext>`. `createObject` fails with `EntryAlreadyExistsError`
  if the key exists under any registered extension.
- **Deletes.** `POST /delete` takes URLs, not pathnames, so `removeAtoms` resolves each key to its
  URL first, then deletes them all in one request. Only objects are resolved: a missing key, and a
  folder key, are reported as skipped with a recoverable `NotFoundError`.
- **Metadata.** `revisionId` is the blob URL, which doesn't change on overwrite, so there is no
  optimistic concurrency. `createdAt` and `updatedAt` are the time of the read.
- **Access.** Blobs are readable by anyone with the URL. For private content, serve reads through
  your own function.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported.

## Errors

| Vercel Blob response | Error                     |
| -------------------- | ------------------------- |
| network failure      | `ServiceUnavailableError` |
| 401                  | `AuthenticationError`     |
| 403                  | `ForbiddenError`          |
| 404                  | `NotFoundError`           |
| 429                  | `TooManyRequestsError`    |
| 5xx                  | `ServiceUnavailableError` |
| other non-2xx        | `InternalError`           |

Key resolution treats a failed list request as "not found", so `getObject`, `updateObject` and
`removeAtoms` report `NotFoundError` rather than the error above when that request fails.
