# ArangoDB

`contentia/storage/arangodb` is a `StorageRepository` on [ArangoDB](https://arangodb.com/), talking
to its HTTP API over `fetch`. It runs anywhere `fetch` does.

Objects and folders are documents in two document collections. Everything goes through AQL except
`createOrUpdateObject`, which uses the document endpoint in replace mode, and folder reads by
`_key`.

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
db.contentia_folders.ensureIndex({
  type: 'persistent',
  fields: ['parent'],
});
```

A missing collection fails every call with `InternalError`, not `NotFoundError`.

`createObject` checks for an existing object before it inserts. The `(type, parent, name)` unique
index and the `_key` cover the race between two concurrent creates: the second insert fails with
errorNum 1210 (`ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED`), which surfaces as
`EntryAlreadyExistsError`.

## `_key` encoding

Arango `_key` values must match `[A-Za-z0-9_\-:.@()+,=;$!*'%]`, and `/` is reserved for `_id`
(`collection/key`). The repository percent-encodes the path: every byte outside the allowed
characters, plus `%` itself and `:` (reserved by SmartGraphs), is written as `%XX` in upper case
hex. Two different paths never share a `_key`.

| Contentia path   | `_key`                   |
| ---------------- | ------------------------ |
| `notes/hello.md` | `notes%2Fhello.md`       |
| `a/b/c/deep.md`  | `a%2Fb%2Fc%2Fdeep.md`    |
| `a--b.md`        | `a--b.md`                |
| `100%.md`        | `100%25.md`              |
| `my notes/é.md`  | `my%20notes%2F%C3%A9.md` |

`pathToKey` and `keyToPath` are exported. ArangoDB caps a `_key` at 254 bytes; a path whose encoded
form is longer fails with errorNum 1221 (`ERROR_ARANGO_DOCUMENT_KEY_BAD`), as `InternalError`.

## Operation mapping

| Contentia operation         | ArangoDB call(s)                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | 1 × AQL `FOR … FILTER … LIMIT 1 RETURN`                                                                              |
| `getAtom(key)`              | the `getObject` lookup, then `getFolder` if it is not an object                                                      |
| `createObject(key, …)`      | 1 × lookup + 1 × folder AQL `INSERT … OPTIONS { overwriteMode: "ignore" }` + 1 × AQL `INSERT @doc INTO …` + readback |
| `updateObject(key, …)`      | 1 × lookup + 1 × AQL `UPDATE … WITH @changes IN …` + readback                                                        |
| `createOrUpdateObject`      | 1 × lookup + 1 × folder AQL insert + 1 × `POST /_api/document?overwriteMode=replace` + readback                      |
| `createFolder(key)`         | 1 × folder AQL insert + readback                                                                                     |
| `removeAtoms([k₁…kₙ])`      | a lookup per key, then 1 × AQL `FOR … FILTER doc.path IN @paths REMOVE …` for the objects                            |
| `listAtomSummaries(folder)` | 2 × AQL `FOR … FILTER doc.parent == @parent RETURN doc` per folder level                                             |
| `getCapabilities()`         | no I/O                                                                                                               |

AQL responses come back as a cursor envelope (`{ result, hasMore, id, … }`). When `hasMore` is
`true`, the data source follows the cursor with `POST /_api/cursor/{id}` until it is drained.

## Behaviour notes

- **Folders.** Writing an object writes a folder document for every folder above it, in one AQL
  query that leaves existing ones alone, so `createObject('a/b/c')` makes `a` and `a/b` show up in
  listings. `createFolder` does the same for the folder and the folders above it. `getFolder` also
  succeeds for a folder with no document while something sits directly inside it.
- **Deletes.** `removeAtoms` resolves every key before it deletes anything, and a failed lookup
  fails the whole call. All objects are removed by one AQL query, which runs as one transaction;
  only the documents it reports back count as removed. A key that is not an object is treated as a
  folder: one with an object or folder in it is skipped with a recoverable `ForbiddenError`, an
  empty folder document is removed with its own query, and anything else is skipped with a
  recoverable `NotFoundError`.
- **`revisionId`** is the document's `_rev`, which ArangoDB changes on every write. Pass it back as
  `metadata.revisionId` to `updateObject` and the update sends it as `_rev` with
  `ignoreRevs: false`: if the document changed in the meantime, the update fails with
  `VersionMismatchError`. Without a `revisionId` the last writer wins.
- **Errors.** The ArangoDB `errorNum` decides first: 1210 → `EntryAlreadyExistsError`, 1200
  (`ERROR_ARANGO_CONFLICT`) → `VersionMismatchError`, 1202 (`ERROR_ARANGO_DOCUMENT_NOT_FOUND`) →
  `NotFoundError`. Otherwise HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, any other 404
  (a missing collection or database) → `InternalError`, any other 409 → `ConflictError`, 429 →
  `TooManyRequestsError`, 410, 5xx or an unreachable server → `ServiceUnavailableError`, and
  anything else, including an unreadable response, → `InternalError`. A lookup that fails never
  reads as "not found".
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## What this does not do

- No graph edges. Folders are linked to their contents by a `parent` field, not edge collections.
- No transactions spanning several AQL queries. Each query is its own transaction; ArangoDB's
  streaming transactions (`POST /_api/transaction/begin`) are not used. Writing the folders above an
  object and the object itself are two queries.
