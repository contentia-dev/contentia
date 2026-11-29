# Gel

`contentia/storage/gel` is a `StorageRepository` on [Gel](https://gel.com) (formerly EdgeDB),
talking to its HTTP EdgeQL endpoint over `fetch`. It runs anywhere `fetch` does.

Objects and folders are rows of two EdgeQL object types, `ContentiaFile` and `ContentiaFolder` by
default. The endpoint runs one statement per request.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { GelDataSource, GelStorageRepository } from 'contentia/storage/gel';

const dataSource = new GelDataSource({
  url: 'http://gel.example.com:5656',
  branch: 'main',
  auth: { basic: { username: 'admin', password: process.env.GEL_PASSWORD! } },
});

const repo = new GelStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `GelDataSource` options

| Option   | Default                 | Description                                                     |
| -------- | ----------------------- | --------------------------------------------------------------- |
| `url`    | `http://localhost:5656` | Base URL of the Gel HTTP server.                                |
| `branch` | `main`                  | Branch to query. Requests go to `POST /branch/{branch}/edgeql`. |
| `auth`   | none                    | See [Auth](#auth).                                              |
| `fetch`  | `globalThis.fetch`      | Custom `fetch`, for tests and non-standard runtimes.            |

### `GelStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `GelDataSource`.                                                                   |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                |
| `fileType`             | no       | `ContentiaFile`                                                                                  | Object type holding objects.                                                         |
| `folderType`           | no       | `ContentiaFolder`                                                                                | Object type holding folders.                                                         |
| `moduleName`           | no       | none                                                                                             | Qualifies both types as `module::Type`, e.g. `'cms'` → `cms::ContentiaFile`.         |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

EdgeQL has no parameter casts for type or module names, so they are interpolated into the query. The
constructor throws `BadRequestError` for any of them that doesn't match `^[A-Za-z_][A-Za-z0-9_]*$`.

## Auth

Pick one:

```ts
auth: { basic: { username, password } }       // self-hosted, a role's password
auth: { bearer: 'gel_cloud_jwt' }             // Gel Cloud / SSO JWT
auth: { headerProvider: async () => ({ … }) } // any other scheme
```

`headerProvider` is called before every request and replaces the static fields. With both `basic`
and `bearer` set, `basic` wins.

## Schema setup

Gel is schema-first and the repository never runs DDL. Add the types to your schema and apply it
with `gel migration create` / `gel migrate`:

```edgeql
using extension edgeql_http;

module default {
  type ContentiaFile {
    required path: str { constraint exclusive };
    required parent: str;
    required name: str;
    required extension: str;
    content: str;
    required revision: int64;
    required createdAt: str;
    required updatedAt: str;

    constraint exclusive on ((.parent, .name));
    index on (.parent);
  }

  type ContentiaFolder {
    required path: str { constraint exclusive };
    required parent: str;
    required name: str;
    required createdAt: str;
    required updatedAt: str;

    index on (.parent);
  }
}
```

`revision` is the write counter behind `revisionId`; see [Behaviour notes](#behaviour-notes).

The exclusive constraint on `(.parent, .name)` makes the extension-free key unique, so two objects
can't share a key under different extensions. It also indexes the `getObject` lookup. Both
constraints are needed for [concurrent writes](#concurrent-writes) to hold.

## Concurrent writes

Gel runs each EdgeQL statement as one serializable transaction, and every check sits inside the
statement that writes.

| Precondition | Value      | How                                                                                                                                                                                                                                                 |
| ------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | The `INSERT` fails on the exclusive constraint on `path` or `(.parent, .name)` when the key is taken, whatever the extension, and that surfaces as `EntryAlreadyExistsError`.                                                                       |
| `ifVersion`  | `enforced` | `updateObject` with a `revisionId` filters on `.revision = <int64>$revision`. A changed object matches no row; a concurrent update makes the statement fail with a transaction conflict. Both surface as `VersionMismatchError`.                    |
| `ifEmpty`    | `enforced` | An empty folder is deleted by `DELETE ContentiaFolder FILTER .path = <str>$path AND NOT EXISTS (…children…)`. Something written into the folder before the statement runs keeps it, and `removeAtoms` skips it with a recoverable `ForbiddenError`. |

## Operation mapping

| Contentia operation         | EdgeQL                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getObject(key)`            | `SELECT ContentiaFile { … } FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1`                                                                          |
| `getAtom(key)`              | the `getObject` lookup, then `getFolder` if it is not an object                                                                                                    |
| `createObject(key, …)`      | 1 × lookup + 1 × `INSERT ContentiaFolder … UNLESS CONFLICT ON .path` per folder above it + 1 × `INSERT` + readback                                                 |
| `updateObject(key, …)`      | 1 × lookup + 1 × `UPDATE ContentiaFile FILTER .path = <str>$path SET { …, revision := .revision + 1 }` + readback                                                  |
| `createOrUpdateObject`      | 1 × lookup + the folder inserts + 1 × `INSERT … UNLESS CONFLICT ON .path ELSE ( UPDATE … )` + readback                                                             |
| `createFolder(key)`         | 1 × `INSERT ContentiaFolder { … } UNLESS CONFLICT ON .path` for it and each folder above it + readback                                                             |
| `removeAtoms([k₁…kₙ])`      | a lookup per key, 1 × `FOR p IN array_unpack(<array<str>>$paths) UNION ( DELETE ContentiaFile … )`, then 1 × conditional `DELETE ContentiaFolder` per empty folder |
| `listAtomSummaries(folder)` | 2 × `SELECT … FILTER .parent = <str>$parent` per folder level, one per type                                                                                        |
| `getCapabilities()`         | no I/O                                                                                                                                                             |

Every parameter carries its type in the query text (`<str>$path`, `<array<str>>$paths`), and writes
assign with `:=` while filters compare with `=`.

## Behaviour notes

- **Folders.** Writing an object inserts a `ContentiaFolder` for every folder above it, one
  statement each, with `UNLESS CONFLICT ON .path` so existing folders are left alone:
  `createObject('a/b/c')` makes `a` and `a/b` show up in listings. `createFolder` does the same for
  the folder and the folders above it. `getFolder` also succeeds for a folder with no row while
  something sits directly inside it.
- **Deletes.** `removeAtoms` resolves every key before it deletes anything, and a failed lookup
  fails the whole call. All objects are deleted by one `FOR … UNION` statement; only the objects it
  returns count as removed. A key that is not an object is treated as a folder: one with an object
  or folder in it is skipped with a recoverable `ForbiddenError`, an empty `ContentiaFolder` row is
  deleted with its own statement, which only deletes it while it is still empty, and anything else
  is skipped with a recoverable `NotFoundError`.
- **`revisionId`** is the `revision` property as a string. Every insert sets it to 1 and every
  update adds 1 in the same statement. Pass it back as `metadata.revisionId` to `updateObject` and
  the update filters on `.revision = <int64>$revision`: if the object changed in the meantime, it
  fails with `VersionMismatchError`. Without a `revisionId` the last writer wins.
- **Errors.** EdgeQL errors come back as HTTP 200 with an `error` body and map by their exact type
  or code: a `ConstraintViolationError` for an exclusivity constraint → `EntryAlreadyExistsError`,
  `TransactionConflictError` and its subtypes → `ConflictError`, `AuthenticationError` →
  `AuthenticationError`, `AccessPolicyError` → `ForbiddenError`, anything else (other constraint
  violations, `MissingRequiredError` included) → `InternalError`. A non-2xx response maps by status:
  401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 (a wrong URL or branch, or no
  `edgeql_http` extension) → `InternalError`, 429 → `TooManyRequestsError`, 5xx or an unreachable
  server → `ServiceUnavailableError`, anything else → `InternalError`. An unreadable response is
  `InternalError`. A lookup that fails never reads as "not found".
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## What this does not do

- No binary protocol. The official `gel` client speaks Gel's binary protocol; this repository only
  uses the HTTP EdgeQL endpoint.
- No migrations. Provision the types yourself, as above.
- No links between types. Folders are tied to their contents by a `parent` string property.
- No multi-statement transactions. The HTTP endpoint runs one statement per request, so writing the
  folders above an object and the object itself are separate statements.
