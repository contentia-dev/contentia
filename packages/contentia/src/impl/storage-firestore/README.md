# Cloud Firestore

`contentia/storage/firestore` is a `StorageRepository` on Cloud Firestore, using the Firestore REST
API over `fetch`. Every folder is a Firestore document that owns an `items` subcollection of its
children, so listing a folder is one native subcollection `GET` rather than a prefix scan. It runs
anywhere `fetch` does.

```bash
pnpm add contentia
```

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { FirestoreStorageRepository } from 'contentia/storage/firestore';

const repo = new FirestoreStorageRepository({
  auth: {
    accessToken: process.env.GCP_ACCESS_TOKEN!,
    // or: tokenProvider: () => mintFreshGcpAccessToken(),
  },
  projectId: 'my-gcp-project',
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});
```

### Options

| Option                 | Required | Default                               | Description                                                                                            |
| ---------------------- | -------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `auth`                 | yes      | —                                     | `{ accessToken }` or `{ tokenProvider }` (called before every request), plus optional extra `headers`. |
| `projectId`            | yes      | —                                     | The GCP project id.                                                                                    |
| `serializerRegistry`   | yes      | —                                     | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                    |
| `defaultFileExtension` | yes      | —                                     | Extension used for new objects when no other extension is determined. A leading `.` is stripped.       |
| `databaseId`           | no       | `'(default)'`                         | The Firestore database.                                                                                |
| `rootCollection`       | no       | `'contentia'`                         | Top-level collection that every key lives under.                                                       |
| `itemsCollection`      | no       | `'items'`                             | Name of the subcollection that holds a folder's children.                                              |
| `determineExtension`   | no       | `defaultDetermineExtension`           | Overrides how the extension of a new object is chosen.                                                 |
| `apiUrl`               | no       | `https://firestore.googleapis.com/v1` | API base URL.                                                                                          |
| `fetch`                | no       | `globalThis.fetch`                    | Custom `fetch`, for tests and non-standard runtimes.                                                   |

### Auth

The repository sends the token as `Authorization: Bearer …` and never refreshes it itself; pass a
`tokenProvider` to hand it fresh tokens. Firestore accepts two kinds:

- A Google OAuth2 access token, for example for a service account. Access is governed by IAM and
  bypasses Firestore security rules.
- A Firebase Authentication ID token. Requests are evaluated against your security rules, and a
  denied request fails with `ForbiddenError`.

## Path mapping

Firestore alternates `collection / document / collection / document / ...`. The repository maps each
`/`-separated key segment onto a document, with folders as `_type: 'folder'` marker documents and
files as documents named `<segment>.<extension>`:

```
Key / atom              Wire path
"" (root)               contentia                               (collection)
folder hello            contentia/hello                         (document)
file hello/world        contentia/hello/items/world.json        (document)
folder a/b              contentia/a/items/b                     (document)
file a/b/c              contentia/a/items/b/items/c.json        (document)
```

Listing `a/b` is one `GET contentia/a/items/b/items`, which returns only its direct children.
Writing an object creates marker documents for any missing parent folders. Because a file's document
id is `<name>.<extension>`, the folder `a.json` and the file `a` would be the same document; writing
`a.json/b` while `a` exists fails with `EntryAlreadyExistsError` instead of replacing the file.

### Document layout

Each document carries reserved fields, converted to and from Firestore's typed values with the
exported `toFirestoreFields` / `fromFirestoreFields`:

```
_type       'file' | 'folder'
_extension  on-server file extension                    (files only)
_content    serialized object content (string)          (files only)
```

Firestore's own `createTime` / `updateTime` become `createdAt` / `updatedAt`.

### Key segments

Each key segment must match `^[A-Za-z0-9._-]+$` (exported as `SEGMENT_REGEX`), must not be `.` or
`..` (Firestore rejects them as document ids, and a URL would resolve them as relative segments),
and must not have the form `__*__`, which Firestore reserves. Other keys fail up front with
`BadRequestError`, before any request. Sanitize keys on the way in if your editors produce
human-readable names.

## Behaviour notes

- **`revisionId`** is the document's `updateTime`, which Firestore advances on every change.
  `createObject` and `updateObject` return the update time of their own write, from the commit or
  `PATCH` response, not from a read-back that could see a later write.
- **Writes.** `createObject` and `createFolder` commit the file and any missing parent folders in
  one transaction. `updateObject` is a `PATCH` that replaces the whole document. Without a
  `revisionId` it sends `currentDocument.exists=true` and the last writer wins, but a document
  deleted since it was read fails with `NotFoundError` instead of being recreated.
- **Deletes.** `removeAtoms` deletes one document at a time. It refuses to delete a non-empty folder
  or the root, reporting either as a recoverable `ForbiddenError`.
- **Missing folders.** Listing a folder with no marker document returns `total: 0` with a
  recoverable `NotFoundError`. With `depth`, a nested folder whose marker is gone (one removed
  mid-walk) is skipped with a recoverable `NotFoundError`; any other failure fails the listing.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full subcollection listing.
  Cursor pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports `enforced` on all three axes. Firestore isolates a
read-write transaction serializably: its reads and its commit count as happening at the commit time,
so the commit lands only if nothing it read has changed. Depending on the database's concurrency
mode, a conflicting writer either waits for the transaction's locks or makes its commit fail with
`ABORTED`. The repository retries an aborted transaction from a fresh read, up to five times, then
fails with `ConflictError`.

- **`ifAbsent`: `enforced`.** `createObject` reads the key under every registered extension, and
  each parent folder, in a transaction, and commits the file with `currentDocument.exists=false`. A
  create of the same key that lands first, under any extension, makes it fail with
  `EntryAlreadyExistsError`. A parent folder removed in the meantime is written again, so an object
  never ends up in a folder without a marker.
- **`ifVersion`: `enforced`.** `updateObject` sends the given `revisionId` as
  `currentDocument.updateTime`, so Firestore refuses the `PATCH` when the document changed since,
  and the call fails with `VersionMismatchError`.
- **`ifEmpty`: `enforced`.** `removeAtoms` reads the folder marker and queries the folder for one
  item in the transaction that deletes the marker. An item written in between aborts the commit; the
  retry finds it and refuses with `ForbiddenError`.

A transaction costs a `beginTransaction`, a read and a `commit` (or a `rollback` when nothing is
written), so `createFolder` on an existing folder sends four requests.

## Errors

| HTTP                                                   | Contentia error           |
| ------------------------------------------------------ | ------------------------- |
| 401                                                    | `AuthenticationError`     |
| 403                                                    | `ForbiddenError`          |
| 404                                                    | `NotFoundError`           |
| `ALREADY_EXISTS` (409)                                 | `EntryAlreadyExistsError` |
| `ABORTED` (409), after the retries of a transaction    | `ConflictError`           |
| `FAILED_PRECONDITION` (400) on a write with a revision | `VersionMismatchError`    |
| other 409, 412                                         | `VersionMismatchError`    |
| 429                                                    | `TooManyRequestsError`    |
| 5xx, network failure                                   | `ServiceUnavailableError` |
| Other                                                  | `InternalError`           |

## What this does not do

- No real-time listeners. `onSnapshot` is not part of the storage contract; use the Firestore SDK
  directly for it.
