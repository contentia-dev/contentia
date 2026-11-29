# PocketBase

`contentia/storage/pocketbase` is a `StorageRepository` on [PocketBase](https://pocketbase.io), the
self-hosted single-binary backend (SQLite underneath, REST and JWT on the wire). Every storage entry
is a record in one PocketBase collection. It only needs `fetch`.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { PocketBaseStorageRepository } from 'contentia/storage/pocketbase';

const repo = new PocketBaseStorageRepository({
  url: 'https://pb.example.com',
  auth: {
    token: process.env.POCKETBASE_TOKEN!,
    // or: tokenProvider: () => refreshAuthToken(),
  },
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                       |
| ---------------------- | -------- | --------------------------- | --------------------------------------------------------------------------------- |
| `url`                  | yes      | —                           | Base URL of the PocketBase deployment. Trailing slashes are stripped.             |
| `auth.token`           | one of   | —                           | PocketBase auth token, sent as a Bearer token.                                    |
| `auth.tokenProvider`   | one of   | —                           | `() => string \| Promise<string>`, called before every request. Takes precedence. |
| `auth.headers`         | no       | —                           | Extra headers merged into every request.                                          |
| `collectionName`       | no       | `'contentia_storage'`       | Collection holding the records (`DEFAULT_COLLECTION_NAME`). Set one per tenant.   |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                                        |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.                   |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                            |
| `fetch`                | no       | `globalThis.fetch`          | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.token` nor `auth.tokenProvider` is set. PocketBase tokens
expire, so a long-running repository should use `tokenProvider`.

### Collection schema

The repository never creates or changes collections. Create the collection in the PocketBase admin
UI or with a migration before pointing the repository at it:

| Field       | Type   | Notes                                                        |
| ----------- | ------ | ------------------------------------------------------------ |
| `parent`    | TEXT   | parent folder path (empty string for the root)               |
| `name`      | TEXT   | basename, including the extension for objects                |
| `path`      | TEXT   | full storage key without the extension; needs a unique index |
| `type`      | SELECT | `file` or `folder`                                           |
| `extension` | TEXT   | objects only                                                 |
| `content`   | TEXT   | objects only, the serialized content                         |

Add the unique index on `path` in the collection's indexes:

```sql
CREATE UNIQUE INDEX idx_contentia_storage_path ON contentia_storage (path)
```

Without it, two concurrent `createObject` calls for the same key can both succeed (see
[Concurrent writes](#concurrent-writes)).

## Operations

| Operation                    | PocketBase requests                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | one lookup: `type="file" && parent="" && (name="hello.md" \|\| name="hello.json" \|\| ...)`               |
| `getFolder('notes')`         | one lookup: `type="folder" && path="notes"`                                                               |
| `listAtomSummaries('notes')` | a folder lookup (skipped at the root), then a list with `parent="notes"` per level                        |
| `createObject`               | duplicate check, a lookup and possibly a `POST` per ancestor folder, one `POST`; no read-back             |
| `updateObject`               | lookup, one `PATCH /records/<id>`, read-back                                                              |
| `removeAtoms`, per key       | lookup by `path`, then a child check (folders) or an object lookup (objects), then `DELETE /records/<id>` |

Lists drain every page (`page`/`perPage`, 500 per page) before the repository slices them. Lookups,
including the check for whether a folder has children, ask for one record with `perPage=1` and
`skipTotal=1`, so each is one request and PocketBase skips the count query.

The exported `escapePbFilterValue` quotes a value for PocketBase's filter syntax:

```ts
import { escapePbFilterValue } from 'contentia/storage/pocketbase';

escapePbFilterValue(`hello "world"`);
// → "hello \"world\""
```

## Behaviour notes

- **Folders.** Creating an object writes a folder record for each missing ancestor. `createFolder`
  on an existing folder is a no-op.
- **Missing folders.** Listing a folder with no folder record completes with `total: 0` and a
  recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`. A
  `DELETE` that answers 404 counts as done.
- **Revisions.** `metadata.revisionId` is the record's `updated` timestamp plus a fingerprint of its
  content, so it changes whenever the content does, even for two writes in the same millisecond
  (`updated` has millisecond resolution). Pass it back in `updateObject`'s `metadata.revisionId` and
  the update fails with `VersionMismatchError` if the record changed since.
- **Text only.** Content is stored as serialized text in the `content` field. The PocketBase files
  API is not used.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported; PocketBase's realtime API is not used.

## Concurrent writes

`getCapabilities().writePreconditions` reports:

- **`ifAbsent`: `enforced`.** The unique index on `path` makes PocketBase refuse a second record for
  a key, also when two creates race past the duplicate lookup. An object's `path` carries no
  extension, so this holds across extensions too. PocketBase answers 400 with
  `data.path.code: "validation_not_unique"`, and `createObject` fails with
  `EntryAlreadyExistsError`. A folder record that another writer creates first, while `createObject`
  writes the ancestors of a new key, counts as created.
- **`ifVersion`: `best-effort`.** PocketBase's `PATCH` takes no precondition. `updateObject`
  compares the given `revisionId` with a fresh read, then patches: a write that lands in between
  wins.
- **`ifEmpty`: `best-effort`.** PocketBase's `DELETE` takes no precondition. `removeAtoms` looks for
  one child, then deletes the folder record: a child created in between is left without its folder.

## Errors

| Response                         | Error                     |
| -------------------------------- | ------------------------- |
| network error                    | `ServiceUnavailableError` |
| 401                              | `AuthenticationError`     |
| 403                              | `ForbiddenError`          |
| 404                              | `NotFoundError`           |
| 400 with `validation_not_unique` | `EntryAlreadyExistsError` |
| 429                              | `TooManyRequestsError`    |
| 5xx                              | `ServiceUnavailableError` |
| other non-2xx                    | `InternalError`           |
| non-JSON 2xx                     | `InternalError`           |
