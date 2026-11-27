# Gel

`contentia/storage/gel` is a `StorageRepository` on [Gel](https://gel.com) (formerly EdgeDB),
talking to its HTTP EdgeQL endpoint over `fetch`. It runs anywhere `fetch` does.

Objects and folders are rows of two EdgeQL object types, `ContentiaFile` and `ContentiaFolder` by
default.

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
module default {
  type ContentiaFile {
    required path: str { constraint exclusive };
    required parent: str;
    required name: str;
    required extension: str;
    content: str;
    required createdAt: str;
    required updatedAt: str;

    index on ((.parent, .name));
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

`createObject` checks for an existing object before it inserts. The `constraint exclusive` on `path`
covers the race between two concurrent creates: the second insert fails with
`ConstraintViolationError`, which surfaces as `EntryAlreadyExistsError`.

## Operation mapping

| Contentia operation         | EdgeQL                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `getObject(key)`            | `SELECT ContentiaFile { … } FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1`        |
| `createObject(key, …)`      | 1 × probe + 1 × `INSERT ContentiaFile { path := <str>$path, … }` + readback                      |
| `updateObject(key, …)`      | 1 × probe + 1 × `UPDATE ContentiaFile FILTER .path = <str>$path SET { content := … }` + readback |
| `createOrUpdateObject`      | 1 × probe + 1 × `INSERT … UNLESS CONFLICT ON .path ELSE ( UPDATE … )` + readback                 |
| `createFolder(key)`         | 1 × `INSERT ContentiaFolder { … } UNLESS CONFLICT ON .path` + readback                           |
| `removeAtoms([k₁…kₙ])`      | n × probe + 1 × `FOR p IN array_unpack(<array<str>>$paths) UNION ( DELETE ContentiaFile … )`     |
| `listAtomSummaries(folder)` | 2 × `SELECT … FILTER .parent = <str>$parent` per folder level, one per type                      |
| `getCapabilities()`         | no I/O                                                                                           |

Every parameter carries its type in the query text (`<str>$path`, `<array<str>>$paths`), and writes
assign with `:=` while filters compare with `=`.

## Behaviour notes

- **Atomic deletes.** All objects passed to `removeAtoms` are deleted by one `FOR … UNION` query,
  which runs as one transaction. Keys that match no object are looked up as folders, at up to three
  extra queries each: an empty `ContentiaFolder` row is deleted with its own query, a folder with
  children is skipped with a recoverable `ForbiddenError`, and anything else is skipped with a
  recoverable `NotFoundError`.
- **Folders.** Listings show folders that have a `ContentiaFolder` row. `createObject` does not
  create one for its parent, so use `createFolder` for every folder that should appear in a listing.
  `getFolder` also succeeds for a folder with no row as long as an object sits directly inside it.
- **`revisionId`** is the row's Gel `id`. It does not change when the object is updated, and writes
  are unconditional, so the last writer wins.
- **Errors.** EdgeQL `ConstraintViolationError` / `ExclusivityViolationError` →
  `EntryAlreadyExistsError`, `NoDataError` / `MissingRequiredError` → `NotFoundError`, any other
  EdgeQL error → `InternalError`. Without an EdgeQL error in the body, HTTP 401 →
  `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 429 →
  `TooManyRequestsError`, 5xx or an unreachable server → `ServiceUnavailableError`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listing. Cursor
  pagination and `subscribeChanges` are not supported.

## What this does not do

- No binary protocol. The official `gel` client speaks Gel's binary protocol; this repository only
  uses the HTTP EdgeQL endpoint.
- No migrations. Provision the types yourself, as above.
- No links between types. Folders are tied to their contents by a `parent` string property.
