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
db.storage.createIndex({ type: 1, parent: 1, name: 1 }, { unique: true });
```

The `(type, parent, name)` index makes extension-free key lookups
(`findOne({ type: 'file', parent, name })`) an indexed read.

## Document shape

One document per file or folder:

```json
// File: key = "notes/hello"
{
  "_id":       "notes/hello.md",
  "type":      "file",
  "parent":    "notes",
  "name":      "hello",
  "extension": "md",
  "content":   "...",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}

// Folder: key = "notes"
{
  "_id":       "notes",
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
| `createObject`                    | `findOne` probe, then `insertOne` (duplicate key → `EntryAlreadyExistsError`)               |
| `updateObject`                    | `findOne`, then `replaceOne({ _id }, …, { upsert: true })`                                  |
| `createOrUpdateObject`            | `findOne`, then `replaceOne({ _id }, …, { upsert: true })`                                  |
| `createFolder(key)`               | `findOne({ _id: key })`, then `insertOne` if missing                                        |
| `getFolder(key)`                  | `findOne({ _id: key })`, then `countDocuments({ parent: key })`                             |
| `listAtoms` / `listAtomSummaries` | `aggregate([{ $match: { parent } }, { $sort: { name: 1 } }, { $project: { content: 0 } }])` |
| `removeAtoms(keys)`               | one `findOne` per key in parallel, then one `deleteMany({ _id: { $in } })`                  |

## Behaviour notes

- **Listings.** The `$project: { content: 0 }` stage keeps document bodies out of listing results,
  so listing a large folder doesn't transfer its content. `listAtoms` then reads each object with
  `getObject`. Listing a folder that doesn't exist completes empty with `total: 0`.
- **Folders.** `createFolder` writes a folder document. Creating an object doesn't write folder
  documents for its ancestors. `getFolder` also resolves a folder that has no document but has
  direct children, but a listing only shows a sub-folder once it has a folder document.
- **Removal.** `removeAtoms` deletes all found files in one `deleteMany`. Empty folders are deleted
  too. A non-empty folder is skipped with a recoverable `ForbiddenError`, a missing key with a
  recoverable `NotFoundError`.
- **No transactions.** Every write is a single-document operation. Cross-key consistency, such as
  moving a subtree, is up to the caller.
- **Capabilities.** Pagination is in-memory offset/page slicing over the pipeline output; `$skip`
  and `$limit` are not pushed down. Cursor pagination and `subscribeChanges` are not supported.

## Errors

| Driver error                                     | Error                     |
| ------------------------------------------------ | ------------------------- |
| duplicate key (`11000`, `DuplicateKey`)          | `EntryAlreadyExistsError` |
| `MongoNetworkError`, `MongoServerSelectionError` | `ServiceUnavailableError` |
| anything else                                    | `InternalError`           |
