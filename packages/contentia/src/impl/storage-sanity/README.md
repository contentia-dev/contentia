# Sanity

`contentia/storage/sanity` is a `StorageRepository` on [Sanity](https://www.sanity.io) through the
[Content Lake HTTP API](https://www.sanity.io/docs/http-api): GROQ queries for reads, transactional
`/mutate` batches for writes. It only needs `fetch` and Web Crypto (`crypto.subtle.digest('SHA-256',
…)`), so it runs on any runtime that has both.

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { SanityStorageRepository } from 'contentia/storage/sanity';

const repo = new SanityStorageRepository({
  projectId: process.env.SANITY_PROJECT_ID!,
  dataset: process.env.SANITY_DATASET ?? 'production',
  auth: {
    token: process.env.SANITY_API_TOKEN!,
    // or: tokenProvider: () => refreshedToken(),
  },
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});
```

### Options

| Option                 | Required | Default                                | Description                                                                       |
| ---------------------- | -------- | -------------------------------------- | --------------------------------------------------------------------------------- |
| `projectId`            | yes      | —                                      | Sanity project id.                                                                |
| `dataset`              | yes      | —                                      | Dataset to read and write, e.g. `'production'`.                                   |
| `auth.token`           | one of   | —                                      | API token, sent as a Bearer token.                                                |
| `auth.tokenProvider`   | one of   | —                                      | `() => string \| Promise<string>`, called before every request. Takes precedence. |
| `auth.headers`         | no       | —                                      | Extra headers merged into every request.                                          |
| `apiUrl`               | no       | `https://<projectId>.api.sanity.io`    | API base URL.                                                                     |
| `apiVersion`           | no       | `'v2024-09-01'` (`SANITY_API_VERSION`) | API version segment of every request URL.                                         |
| `idFor`                | no       | `hashId` (SHA-256 hex of the path)     | `(fullPath) => string \| Promise<string>`, derives each document's `_id`.         |
| `serializerRegistry`   | yes      | —                                      | Maps file extension → `StorageSerializer`.                                        |
| `defaultFileExtension` | yes      | —                                      | Extension used for new objects when no other one is determined.                   |
| `determineExtension`   | no       | `defaultDetermineExtension`            | Overrides how the extension of a new object is chosen.                            |
| `fetch`                | no       | `globalThis.fetch`                     | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.token` nor `auth.tokenProvider` is set.

## Document layout

The repository stores two document types in the dataset (exported as `TYPE_FOLDER` and `TYPE_FILE`):

```
_type: 'contentiaFolder'   parent, name, path
_type: 'contentiaObject'   parent, name, path, extension, content (serialized string)
```

An object's `name` includes its extension (`hello.json`); its `path` doesn't. Sanity's `_id` forbids
`/`, so each `_id` is the SHA-256 hex digest of the full path. Pass `idFor` for a different,
slash-free encoding (`^[a-zA-Z0-9_.][a-zA-Z0-9_.-]*$`). The documents sit alongside whatever else is
in the dataset; add both types to your Studio schema if you want to edit them there.

## Operations

| Operation              | Sanity requests                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `getObject`            | one GROQ query: `*[_type == 'contentiaObject' && parent == $p && name in [k.json, k.md, ...]]`            |
| `getFolder`            | one GROQ query: `*[_type == 'contentiaFolder' && parent == $p && name == $n]`                             |
| `listAtomSummaries`    | a folder-existence query (skipped at the root), then `*[(_type in [...]) && parent == $folder]` per level |
| `createObject`         | duplicate check, one `/mutate` with the ancestor folders and the object, then a read-back                 |
| `createFolder`         | one `/mutate` with the folder and its ancestors, then a read-back                                         |
| `updateObject`         | lookup, one `/mutate` patch, then a read-back                                                             |
| `removeAtoms`, per key | folder lookup, then a children check (folders) or an object lookup (objects), then one `/mutate` delete   |

`createObject('a/b/c')` sends a single transaction:

```
[
  { createIfNotExists: { _type: 'contentiaFolder', path: 'a',   ... } },
  { createIfNotExists: { _type: 'contentiaFolder', path: 'a/b', ... } },
  { create:            { _type: 'contentiaObject', path: 'a/b/c', content: '...' } },
]
```

The ancestor folders and the object commit together or not at all.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | How                                                                                                                                                                                                                       |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | The object is written with `create`, which Sanity refuses with a 409 when a document with that `_id` exists. The `_id` comes from the path, which has no extension, so a racing create under another extension loses too. |
| `ifVersion`  | `enforced`    | `updateObject` sends a `metadata.revisionId` you pass as `ifRevisionID` on the patch. Sanity rejects it with a 409 when the document's `_rev` has moved on.                                                               |
| `ifEmpty`    | `best-effort` | `removeAtoms` queries for children, then deletes the folder in a second request. A mutation can't be made conditional on a query; a delete by `query` runs that query against the search store, which lags behind.        |

Sanity checks `create` and `ifRevisionID` inside the transaction, so of two racing writes one gets
the 409: `createObject` fails with `EntryAlreadyExistsError` and `updateObject` with
`VersionMismatchError`. The transaction is all or nothing, so a refused `createObject` leaves no
ancestor folders behind.

`getObject` returns the document's `_rev` as `metadata.revisionId`:

```ts
const obj = await repo.getObject('hello');
// ... someone else updates the document, _rev changes ...
await repo.updateObject({
  key: 'hello',
  content: { body: 'edited' },
  metadata: { revisionId: obj.metadata?.revisionId }, // rejected on a stale _rev
});
```

Without a `revisionId`, the patch is unconditional. `createOrUpdateObject` never sends one, so it is
last write wins. Something written into a folder between `removeAtoms`' check and its delete keeps
its document, but the folder's marker goes: listings don't reach the child until the folder is
created again.

## Behaviour notes

- **Missing folders.** Listing a folder with no `contentiaFolder` document completes with `total: 0`
  and a recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`.
- **One dataset per repository.** Use separate datasets, and separate repositories, for separate
  tenants.
- **Capabilities.** Pagination is in-memory offset/page slicing over the GROQ results. Cursor
  pagination and `subscribeChanges` are not supported; use Sanity's own `listen()` API for live
  updates.

## Errors

| Response      | Error                                            |
| ------------- | ------------------------------------------------ |
| network error | `ServiceUnavailableError`                        |
| 401           | `AuthenticationError`                            |
| 403           | `ForbiddenError`                                 |
| 404           | `NotFoundError`                                  |
| 409           | `VersionMismatchError` (`ifRevisionID` mismatch) |
| 429           | `TooManyRequestsError`                           |
| 5xx           | `ServiceUnavailableError`                        |
| other non-2xx | `InternalError`                                  |

A 409 on `createObject` is `EntryAlreadyExistsError`: its `create` is the only mutation in that
transaction that can conflict. Stored content that doesn't parse fails `getObject` with
`InvalidData`, and an extension with no registered serializer with `UnsupportedFileTypeError`.
