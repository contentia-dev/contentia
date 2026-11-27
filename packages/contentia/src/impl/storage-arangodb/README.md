# ArangoDB

`contentia/storage/arangodb` is a `StorageRepository` on [ArangoDB](https://arangodb.com/), talking
to its HTTP API over `fetch`. It runs anywhere `fetch` does.

Objects and folders are documents in two document collections. Reads and deletes are AQL queries;
the upsert and `createFolder` paths use the document endpoint directly.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { ArangoDataSource, ArangoStorageRepository } from 'contentia/storage/arangodb';

const dataSource = new ArangoDataSource({
  url: 'http://arangodb:8529',
  database: 'cms',
  auth: { basic: { username: 'root', password: process.env.ARANGO_PASSWORD! } },
});

const repo = new ArangoStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `ArangoDataSource` options

| Option     | Default                 | Description                                                   |
| ---------- | ----------------------- | ------------------------------------------------------------- |
| `url`      | `http://localhost:8529` | Server base URL.                                              |
| `database` | `_system`               | Database name. It goes in the URL path (`/_db/{database}/…`). |
| `auth`     | none                    | See [Auth](#auth).                                            |
| `fetch`    | `globalThis.fetch`      | Custom `fetch`, for tests and non-standard runtimes.          |

### `ArangoStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | An `ArangoDataSource`.                                                               |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                |
| `fileCollection`       | no       | `contentia_files`                                                                                | Collection holding objects.                                                          |
| `folderCollection`     | no       | `contentia_folders`                                                                              | Collection holding folders.                                                          |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

AQL has no bind parameter for collection names, so they are interpolated into the query. The
constructor throws `BadRequestError` for any name that doesn't match `^[A-Za-z][A-Za-z0-9_-]*$`.

## Auth

Pick one:

```ts
auth: { basic: { username, password } }       // self-hosted
auth: { bearer: 'arango_cloud_jwt' }          // ArangoDB Cloud / SSO JWT
auth: { headerProvider: async () => ({ … }) } // any other scheme
```

`headerProvider` is called before every request and replaces the static fields. With both `basic`
and `bearer` set, `basic` wins.

## Schema setup

The repository does not create its collections. Provision them once with `arangosh` or the web UI:

```js
db._create('contentia_files');
db._create('contentia_folders');

db.contentia_files.ensureIndex({
  type: 'persistent',
  fields: ['type', 'parent', 'name'],
  unique: true,
});
db.contentia_files.ensureIndex({
  type: 'persistent',
  fields: ['parent'],
});

db.contentia_folders.ensureIndex({
  type: 'persistent',
  fields: ['path'],
  unique: true,
});
```

`createObject` checks for an existing object before it inserts. The `(type, parent, name)` unique
index covers the race between two concurrent creates: the second insert fails with errorNum 1210
(`ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED`), which surfaces as `EntryAlreadyExistsError`.

## `_key` encoding

Arango `_key` values must match `[A-Za-z0-9_\-:.@()+,=;$!*'%]`, and `/` is reserved for `_id`
(`collection/key`). The repository encodes `/` as `--`:

| Contentia path   | `_key`             |
| ---------------- | ------------------ |
| `notes/hello.md` | `notes--hello.md`  |
| `a/b/c/deep.md`  | `a--b--c--deep.md` |

`pathToKey` and `keyToPath` are exported. A path that already contains `--` maps to the same `_key`
as its slashed form, so the two cannot coexist.

## Operation mapping

| Contentia operation         | ArangoDB call(s)                                                             |
| --------------------------- | ---------------------------------------------------------------------------- |
| `getObject(key)`            | 1 × AQL `FOR … FILTER … LIMIT 1 RETURN`                                      |
| `createObject(key, …)`      | 1 × probe + 1 × AQL `INSERT @doc INTO … RETURN NEW` + readback               |
| `updateObject(key, …)`      | 1 × probe + 1 × AQL `UPDATE @key WITH @changes IN …` + readback              |
| `createOrUpdateObject`      | 1 × probe + 1 × `POST /_api/document?overwriteMode=replace` + readback       |
| `createFolder(key)`         | 1 × `POST /_api/document?overwriteMode=ignore` + readback                    |
| `removeAtoms([k₁…kₙ])`      | n × probe + 1 × AQL `FOR … FILTER doc.path IN @paths REMOVE …` for the files |
| `listAtomSummaries(folder)` | 2 × AQL `FOR … FILTER doc.parent == @parent RETURN doc` per folder level     |
| `getCapabilities()`         | no I/O                                                                       |

AQL responses come back as a cursor envelope (`{ result, hasMore, id, … }`). When `hasMore` is
`true`, the data source follows the cursor with `POST /_api/cursor/{id}` until it is drained.

## Behaviour notes

- **Atomic deletes.** All objects passed to `removeAtoms` are removed by one AQL query, and a single
  AQL query runs as one transaction. Keys that match no object are looked up as folders: an empty
  folder document is removed with its own query, a folder document with children is skipped with a
  recoverable `ForbiddenError`, and anything else is skipped with a recoverable `NotFoundError`.
- **Folders.** Listings show folders that have a document in the folder collection. `createObject`
  does not create one for its parent, so use `createFolder` for every folder that should appear in a
  listing. `getFolder` also succeeds for a folder with no document as long as an object sits
  directly inside it.
- **`revisionId`** is the document's `_rev`. Writes are unconditional: the repository sends no
  `If-Match`, so the last writer wins.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 409
  or errorNum 1210 → `EntryAlreadyExistsError`, 429 → `TooManyRequestsError`, 5xx or an unreachable
  server → `ServiceUnavailableError`, anything else → `InternalError`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## What this does not do

- No graph edges. Folders are linked to their contents by a `parent` field, not edge collections.
- No transactions spanning several AQL queries. Each query is its own transaction; ArangoDB's
  streaming transactions (`POST /_api/transaction/begin`) are not used.
