# Meilisearch

`contentia/storage/meilisearch` is a `StorageRepository` on a single
[Meilisearch](https://www.meilisearch.com/) index, self-hosted or on Meilisearch Cloud. It only
needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers and in the browser. For Algolia,
use [`contentia/storage/algolia`](../storage-algolia).

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { MeiliDataSource, MeiliStorageRepository } from 'contentia/storage/meilisearch';

const dataSource = new MeiliDataSource({
  url: 'http://meilisearch:7700',
  auth: { apiKey: process.env.MEILI_API_KEY! },
});

const repo = new MeiliStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `MeiliDataSource` options

| Option               | Required | Default                 | Description                                           |
| -------------------- | -------- | ----------------------- | ----------------------------------------------------- |
| `auth`               | yes      | —                       | `{ apiKey }`, sent as a Bearer token.                 |
| `url`                | no       | `http://localhost:7700` | Base URL. Trailing slashes are stripped.              |
| `taskTimeoutMs`      | no       | `30000`                 | How long to wait for a write task to finish.          |
| `taskPollIntervalMs` | no       | `50`                    | Delay between task status polls.                      |
| `fetch`              | no       | `globalThis.fetch`      | `fetch` implementation, for tests and other runtimes. |

### `MeiliStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `MeiliDataSource`.                                                                 |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `indexUid`             | no       | `'contentia_storage'`                                                                            | Index to use. Letters, digits, `_` and `-` only.                                     |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

### Index setup and API key

On first use, the repository creates the index with primary key `id` if it doesn't exist (another
client creating it first is fine), and sets its filterable attributes to `type`, `parent`, `name`
and `extension`. The API key therefore needs the `indexes.get`, `indexes.create` and
`settings.update` actions as well as `documents.get`, `documents.add`, `documents.delete` and
`tasks.get`.

## Document shape

```json
{
  "id": "f_bm90ZXMvaGVsbG8ubWQ",
  "type": "file",
  "parent": "notes",
  "name": "hello",
  "path": "notes/hello.md",
  "extension": "md",
  "content": "...",
  "revision": "…",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}
```

A Meilisearch id may only hold `A-Z a-z 0-9 - _` and at most 511 bytes, so the id is `f_` (file) or
`d_` (folder) followed by the path in unpadded base64url. A path too long for that fails with
`BadRequestError`. A folder document has `"type": "folder"`, `parent`, `name`, `path` and the two
timestamps, without `extension`, `content` or `revision`. Entries at the root have `"parent": "/"`.

Objects and folders are looked up by id. Listings page through `POST /indexes/{uid}/documents/fetch`
with Meilisearch's filter syntax (`parent = "notes"`). `eqFilter`, `andFilter` and
`escapeFilterString` are exported for your own queries.

## Behaviour notes

- **Writes wait for their task.** Meilisearch applies writes asynchronously and answers with a task
  uid. `MeiliDataSource` polls `GET /tasks/{uid}` until the task succeeds, fails or is canceled, or
  until `taskTimeoutMs` passes, so a write has been applied when the repository call returns.
- **Timestamps and revisions.** `createdAt` and `updatedAt` are stored on the document; `createdAt`
  survives updates. `metadata.revisionId` is the document's `revision`, a random token written with
  every write. `updateObject` with a `metadata.revisionId` that is no longer current fails with
  `VersionMismatchError`.
- **Folders.** Creating an object or a folder also writes a folder document for every ancestor that
  doesn't have one, so `a/b/leaf` makes `a` and `a/b` show up in listings and `getFolder`.
  `createFolder` on an existing folder writes nothing. Listing a folder that doesn't exist completes
  empty, with no warning.
- **Complete listings.** Each folder level pages through `documents/fetch` 1000 documents at a time
  until a page comes back short. Search would stop at the index's `pagination.maxTotalHits` (1000 by
  default); `documents/fetch` isn't capped. Filters compare strings case-insensitively, so a listing
  keeps only documents whose `parent` matches exactly.
- **Deletes.** `removeAtoms` looks each key up, then deletes all of them with one `POST
  /indexes/{uid}/documents/delete-batch` task. A folder is deleted only when it has no children; a
  non-empty folder is skipped with a recoverable `ForbiddenError`, and a missing key with a
  recoverable `NotFoundError`. Deleting an object leaves its folders in place.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports how each write precondition holds up when two writers
race. Meilisearch adds, replaces and deletes documents with no condition on their current state:
`skipCreation` only skips documents that don't exist, and the edit-by-function route is an
experimental feature. So every precondition is a lookup, then a queued write task, and a write that
lands in between goes undetected:

| Precondition | Value         | Why                                                                                                    |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------ |
| `ifAbsent`   | `best-effort` | `createObject` looks the key up under every registered extension, then enqueues the add.               |
| `ifVersion`  | `best-effort` | `updateObject` compares the document's `revision` with `metadata.revisionId`, then enqueues the write. |
| `ifEmpty`    | `best-effort` | `removeAtoms` fetches one child of the folder, then enqueues the delete.                               |

## Errors

| Meilisearch response                       | Error                     |
| ------------------------------------------ | ------------------------- |
| network failure                            | `ServiceUnavailableError` |
| 401                                        | `AuthenticationError`     |
| 403                                        | `ForbiddenError`          |
| 404                                        | `NotFoundError`           |
| 409                                        | `EntryAlreadyExistsError` |
| 429                                        | `TooManyRequestsError`    |
| 5xx                                        | `ServiceUnavailableError` |
| other non-2xx, or a body that isn't JSON   | `InternalError`           |
| task failed with an `*already_exists` code | `EntryAlreadyExistsError` |
| task failed otherwise, or canceled         | `InternalError`           |
| task still running after `taskTimeoutMs`   | `ServiceUnavailableError` |

`getObject`, `getFolder` and `getAtom` fail with `NotFoundError` only when nothing exists at the
key. A failed lookup fails them with its own error, and `createObject` does not write after one.
