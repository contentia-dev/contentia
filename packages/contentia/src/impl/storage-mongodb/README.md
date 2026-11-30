# MongoDB

`contentia/storage/mongodb` is a `StorageRepository` on a single [MongoDB](https://www.mongodb.com/)
collection. It works against self-hosted MongoDB, MongoDB Atlas, AWS DocumentDB, Azure Cosmos DB's
Mongo API and FerretDB.

The `mongodb` driver is not a dependency of `contentia`. The repository talks to a structural
`MongoCollectionLike` interface of six methods (`findOne`, `insertOne`, `replaceOne`, `deleteMany`,
`countDocuments`, `aggregate`). The official driver's `Collection` satisfies it, and so can an HTTP
gateway or an in-memory fake.

## Usage

```bash
pnpm add contentia mongodb
```

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import {
  MongoDataSource,
  MongoStorageRepository,
  type StorageDoc,
} from 'contentia/storage/mongodb';
import { MongoClient } from 'mongodb';

const client = new MongoClient(process.env.MONGODB_URI!);
await client.connect();
const collection = client.db('cms').collection<StorageDoc>('storage');

const repo = new MongoStorageRepository({
  dataSource: new MongoDataSource({ collection }),
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `MongoStorageRepositoryOptions`

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `MongoDataSource`, constructed with `{ collection }`.                              |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

### Indexes

The repository expects these indexes but does not create them:

```js
db.storage.createIndex({ parent: 1 });
db.storage.createIndex({ type: 1, parent: 1, name: 1 });
```

The `(type, parent, name)` index makes extension-free key lookups (`findOne({ type: 'file', parent,
name })`) an indexed read. Uniqueness comes from `_id`, see [Concurrent writes](#concurrent-writes).
To shard the collection, shard on `_id`.

## Document shape

One document per file or folder. A file's `_id` is its key without the extension, so a key holds one
file whatever its extension. A folder's `_id` is its key with a trailing `/`.

```json
// File: key = "notes/hello"
{
  "_id":       "notes/hello",
  "type":      "file",
  "parent":    "notes",
  "name":      "hello",
  "extension": "md",
  "content":   "...",
  "revision":  "5f0c…",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}

// Folder: key = "notes"
{
  "_id":       "notes/",
  "type":      "folder",
  "parent":    "",
  "name":      "notes",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}
```

## Operation mapping

| Contentia operation               | MongoDB call(s)                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| `getObject(key)`                  | `findOne({ type: 'file', parent, name })`                                                   |
| `createObject`                    | `findOne` probe, `insertOne` per ancestor folder, then `insertOne` for the file             |
| `updateObject`                    | `findOne`, then `replaceOne({ _id, revision }, …)`                                          |
| `createOrUpdateObject`            | `findOne`, then as `updateObject` if found, otherwise as `createObject`                     |
| `createFolder(key)`               | `insertOne` for the folder and each ancestor                                                |
| `getFolder(key)`                  | `findOne({ _id: key + '/' })`, then `countDocuments({ parent: key })`                       |
| `listAtoms` / `listAtomSummaries` | `aggregate([{ $match: { parent } }, { $sort: { name: 1 } }, { $project: { content: 0 } }])` |
| `removeAtoms(keys)`               | one `findOne` per key in parallel, then one `deleteMany({ _id: { $in } })`                  |

## Behaviour notes

- **Listings.** The `$project: { content: 0 }` stage keeps document bodies out of listing results,
  so listing a large folder doesn't transfer its content. `listAtoms` then reads each object with
  `getObject`. Listing a folder that doesn't exist completes empty with `total: 0`.
- **Folders.** `createObject` and `createFolder` insert a folder document for every ancestor that
  has none; a duplicate key means the folder is already there. `getFolder` also resolves a folder
  that has no document but has direct children.
- **Revisions.** Every file document has a `revision` token, a random string that every content
  write replaces, and `metadata.revisionId` is that token. A content write replaces the document
  with `replaceOne({ _id, revision })`, so a write that races another one fails with
  `VersionMismatchError` instead of overwriting it. Passing a `metadata.revisionId` to
  `updateObject` that isn't the current one fails the same way.
- **Removal.** `removeAtoms` deletes all found files in one `deleteMany`. Empty folders are deleted
  too. A folder with children is skipped with a recoverable `ForbiddenError`, a missing key with a
  recoverable `NotFoundError`. If a lookup fails, the whole removal fails and nothing is deleted.
- **No transactions.** Every write is a single-document operation. Cross-key consistency, such as
  moving a subtree, is up to the caller.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

- **`ifAbsent`: `enforced`.** `createObject` is an `insertOne` on `_id`, and `_id` is the key
  without its extension. A second create of the key fails with a duplicate key error, whatever its
  extension, as `EntryAlreadyExistsError`. On a sharded collection this needs `_id` as the shard
  key, because MongoDB enforces `_id` uniqueness per shard otherwise.
- **`ifVersion`: `enforced`.** A content write is a `replaceOne({ _id, revision })` on the token it
  read. A write that lands in between makes it match nothing, which fails with
  `VersionMismatchError`. Tokens are random, so a `revisionId` from before a delete and re-create
  doesn't match the new object.
- **`ifEmpty`: `best-effort`.** `removeAtoms` counts a folder's children, then deletes the folder
  document in a separate request. A MongoDB delete can only test the document it deletes, so a child
  created in between goes unnoticed and the folder document is deleted anyway. The child is kept,
  and `getFolder` still finds the folder through it.
- **Capabilities.** Pagination is in-memory offset/page slicing over the pipeline output; `$skip`
  and `$limit` are not pushed down. Cursor pagination and `subscribeChanges` are not supported.

## Errors

| Driver error                                     | Error                     |
| ------------------------------------------------ | ------------------------- |
| duplicate key (`11000`, `DuplicateKey`)          | `EntryAlreadyExistsError` |
| `MongoNetworkError`, `MongoServerSelectionError` | `ServiceUnavailableError` |
| anything else                                    | `InternalError`           |

A conditional `replaceOne` that matches nothing (the revision moved on) is a `VersionMismatchError`.
