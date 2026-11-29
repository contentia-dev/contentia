# CouchDB

`contentia/storage/couchdb` is a `StorageRepository` on an
[Apache CouchDB](https://couchdb.apache.org/) database, over CouchDB's HTTP API. It works against
Apache CouchDB, IBM Cloudant and other CouchDB-compatible servers, and only needs `fetch`, so it
runs on Node, Bun, Deno, Cloudflare Workers and in the browser.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { CouchDbDataSource, CouchDbStorageRepository } from 'contentia/storage/couchdb';

const dataSource = new CouchDbDataSource({
  url: 'https://example.cloudant.com/cms',
  auth: {
    basic: { username: 'admin', password: process.env.COUCH_PASSWORD! },
    // or `cookie`, `authorizationHeader`, or `headerProvider`
  },
});

const repo = new CouchDbStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

`CouchDbDataSource` takes `url` (the server URL including the database name), `auth` and an optional
`fetch`. `CouchDbStorageRepository` takes `dataSource`, `serializerRegistry`,
`defaultFileExtension`, and optionally `ignoreList` (default
`['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']`,
see [ignore lists](../../domain/storage/README.md#ignore-lists)) and `determineExtension`.

## Document shape

Each Contentia object is one CouchDB document, and each folder is one with `type: 'folder'`. The
`_id` is the key (with the extension, for files), `parent` is the containing folder path, and `name`
is the last path segment without extension.

```json
// File: key = "notes/hello"
{
  "_id":       "notes/hello.md",
  "_rev":      "1-abc…",
  "type":      "file",
  "parent":    "notes",
  "name":      "hello",
  "extension": "md",
  "content":   "..."
}

// Folder: key = "notes"
{
  "_id":    "notes",
  "_rev":   "1-def…",
  "type":   "folder",
  "parent": "",
  "name":   "notes"
}
```

`metadata.revisionId` is the document's `_rev`. Documents store no timestamps, so `createdAt` and
`updatedAt` are the time of the read.

## Operation mapping

| Contentia operation         | CouchDB call(s)                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | `POST /_find {selector: {type, parent, name}}`                                                                                                 |
| `createObject(key, …)`      | `POST /_find` (probe), `POST /_bulk_docs` with the ancestor folder documents, then `PUT /{id}`                                                 |
| `updateObject(key, …)`      | `POST /_find` (reads `_rev`), then `PUT /{id}` with that `_rev`, or with `metadata.revisionId` when the caller passes one                      |
| `createOrUpdateObject`      | The same as `updateObject` when the probe finds a document, otherwise as `createObject`                                                        |
| `createFolder(key)`         | `POST /_bulk_docs` with the folder document and its ancestors                                                                                  |
| `removeAtoms([k₁…kₙ])`      | One `POST /_find` for all file keys, two more `POST /_find` per key that isn't a file (folder document, children), then one `POST /_bulk_docs` |
| `listAtomSummaries(folder)` | `POST /_find {selector: {parent: folder}}` per folder level                                                                                    |
| `getCapabilities()`         | No I/O.                                                                                                                                        |

`{id}` is the whole `_id`, URL-encoded: `notes/hello.md` is requested as `/notes%2Fhello.md`,
because CouchDB reads a raw `/` as `/{doc}/{attachment}`.

`removeAtoms` deletes all resolved files and empty folders in one `_bulk_docs` request with
`_deleted: true` markers. A non-empty folder is reported as a recoverable `ForbiddenError`, a
missing key as a recoverable `NotFoundError`, and a document that changed after it was read as a
recoverable `VersionMismatchError`.

## Auth

```ts
new CouchDbDataSource({
  url: BASE,
  auth: {
    basic: { username, password }, // HTTP Basic
    cookie: 'AuthSession=…', // from POST /_session; refreshing it is up to you
    authorizationHeader: 'Bearer <iam-token>', // Cloudant IAM, etc.
    headerProvider: async () => ({ Authorization: '…' }),
  },
});
```

At least one is required. `headerProvider` replaces all the others when present. Otherwise
`authorizationHeader` takes precedence over `basic`, and `cookie` is sent alongside either.

## Caveats

- **The repository never creates indexes.** Without a Mango index, CouchDB answers `_find` with a
  full scan and a warning. Create indexes on `parent` and on `(type, parent, name)`:
  ```bash
  curl -X POST $BASE/_index -d '{"index": {"fields": ["parent"]}}'
  curl -X POST $BASE/_index -d '{"index": {"fields": ["type", "parent", "name"]}}'
  ```
- **Folders.** `createObject` and `createFolder` write a folder document for every ancestor in one
  `_bulk_docs`; a conflict there means the folder already exists, and any other per-document error
  fails the call before the object is written. `getFolder` also finds a folder that has no document
  but has children.
- **Revisions.** `updateObject` fails with `VersionMismatchError` when the caller's
  `metadata.revisionId` isn't the `_rev` it reads, and otherwise writes with that `_rev`. If the
  document moved on in between, CouchDB answers 409 and the update fails with
  `VersionMismatchError`. A 409 on create means the key is taken: `EntryAlreadyExistsError`. See
  [Concurrent writes](#concurrent-writes) for when CouchDB gives that 409.
- **`_bulk_docs` is atomic per document, not per batch.** One document can be deleted while another
  conflicts. Conflicts are reported as recoverable errors and counted as skipped.
- **Listing size.** Each folder level is one `_find` with `limit: 1000`; bookmarks are not followed.
  Pagination is in-memory offset/page slicing over that result. Cursor pagination and
  `subscribeChanges` are not supported.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 on a document →
  `NotFoundError`, 409 → `EntryAlreadyExistsError` (create) or `VersionMismatchError` (update), 429
  → `TooManyRequestsError`, 5xx → `ServiceUnavailableError`, anything else → `InternalError`. A 404
  from `_find` or `_bulk_docs` means the database doesn't exist, so it is an `InternalError`, and so
  is a response body that isn't JSON. A failed lookup is never reported as a missing key.

## Concurrent writes

`getCapabilities().writePreconditions` declares `best-effort` for all three:

- **`ifAbsent`: `best-effort`.** `createObject` looks the key up, then `PUT`s the document without a
  `_rev`, and CouchDB answers 409 if the `_id` exists. The `_id` carries the extension, so a create
  of the key in another extension that lands between the lookup and the `PUT` goes unnoticed. And
  CouchDB only promises the 409 on a single node; see below.
- **`ifVersion`: `best-effort`.** `updateObject` `PUT`s with the `_rev` it read, and a single node
  answers 409 when the document has moved on. Across shard copies (IBM Cloudant, or a CouchDB
  cluster with `n` above 1) or across replicas, two racing writes can both be accepted. CouchDB then
  keeps one as the winner and the other as a conflict revision, so neither write fails.
- **`ifEmpty`: `best-effort`.** `removeAtoms` checks a folder for children, then deletes its
  document in a separate `_bulk_docs` request, so a child created in between goes unnoticed. CouchDB
  has no multi-document transactions. The child is kept, and `getFolder` still finds the folder
  through it.
