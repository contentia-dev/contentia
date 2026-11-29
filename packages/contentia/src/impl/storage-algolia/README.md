# Algolia

`contentia/storage/algolia` is a `StorageRepository` on a single [Algolia](https://www.algolia.com/)
index, talking to the Algolia REST API over `fetch`. Each object is one Algolia record, so the
content you store is indexed like any other record in that index. It runs anywhere `fetch` does.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { AlgoliaStorageRepository } from 'contentia/storage/algolia';

const repo = new AlgoliaStorageRepository({
  auth: {
    applicationId: process.env.ALGOLIA_APP_ID!,
    apiKey: process.env.ALGOLIA_ADMIN_API_KEY!, // admin / write key
  },
  indexName: 'contentia-content',
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

Folder listings filter on `_parent`, so declare it for filtering in the index settings
(`attributesForFaceting: ['filterOnly(_parent)']`).

### Options

| Option                 | Required | Default                                   | Description                                                                                      |
| ---------------------- | -------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `auth`                 | yes      | —                                         | `{ applicationId, apiKey }`, plus optional extra `headers` sent on every request.                |
| `indexName`            | yes      | —                                         | The index to read from and write to.                                                             |
| `serializerRegistry`   | yes      | —                                         | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.              |
| `defaultFileExtension` | yes      | —                                         | Extension used for new objects when no other extension is determined. A leading `.` is stripped. |
| `determineExtension`   | no       | `defaultDetermineExtension`               | Overrides how the extension of a new object is chosen.                                           |
| `apiUrl`               | no       | `https://<applicationId>-dsn.algolia.net` | API base URL.                                                                                    |
| `fetch`                | no       | `globalThis.fetch`                        | Custom `fetch`, for tests and non-standard runtimes.                                             |
| `taskTimeoutMs`        | no       | `30000`                                   | How long a write waits for its Algolia task to publish.                                          |
| `taskPollIntervalMs`   | no       | `200`                                     | Delay between task status polls.                                                                 |

The API key decides what the repository can do. Reads need the `search` ACL and listings the
`browse` ACL, which a default search-only key doesn't have. Writes need `addObject` and
`deleteObject`; checking a write's task status needs `addObject` too.

## Record layout

Every record carries these reserved, underscore-prefixed attributes (exported as `TYPE_ATTR`,
`PARENT_ATTR`, `EXTENSION_ATTR`, `CONTENT_ATTR` and `REVISION_ATTR`):

```
objectID   "<path>.<ext>" for files, "<path>" for folder markers
_type      "file" | "folder"
_parent    parent folder path, "/" for the root (exported as ROOT_PARENT)
_extension on-server file extension                              (files only)
_content   the serialized object content (string)                (files only)
_revision  random token, new on every write                      (files only)
_createdAt / _updatedAt   ISO timestamps
```

The root is `"/"` rather than an empty string because Algolia can't filter on an empty value.

## How operations map

| Operation                               | Algolia call                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `getObject('notes/hello')`              | one `GET /1/indexes/X/notes/hello.<ext>` per registered extension, in parallel                                 |
| `getFolder('notes')`                    | `GET /1/indexes/X/notes`, check `_type === 'folder'`                                                           |
| `createObject` / `createOrUpdateObject` | `PUT /1/indexes/X/<objectID>`. Algolia writes are upserts, so `createObject` checks for an existing key first. |
| `removeAtoms` (file)                    | `DELETE /1/indexes/X/<objectID>`                                                                               |
| `removeAtoms` (folder)                  | refused with a recoverable `ForbiddenError` if non-empty, else `DELETE`                                        |
| `listAtomSummaries('notes')`            | `POST /1/indexes/X/browse` with `filters: '_parent:"notes"'`, following `cursor` to the last page              |
| `createFolder`                          | one `PUT` for each folder marker in the chain that is missing                                                  |
| every `PUT` and `DELETE`                | then `GET /1/indexes/X/task/<taskID>` until it reports `published`                                             |

Because every record has a `_parent` attribute, listing a folder is a single filtered query that
returns its direct files and subfolders together. Writing an object also writes folder markers for
any missing ancestors.

## Behaviour notes

- **Content is a string.** `_content` holds whatever the registered serializer emits. Content fields
  are not spread onto the record, so search sees them only as part of that string.
- **Writes wait for indexing.** Algolia applies writes asynchronously and answers with a `taskID`.
  Each write polls `GET /1/indexes/<index>/task/<taskID>` until Algolia reports `published`, so a
  read that follows sees it. A task that hasn't published after `taskTimeoutMs` fails the call with
  `ServiceUnavailableError`; the write may still publish later.
- **Complete listings.** Search stops at `paginationLimitedTo` hits (1000 by default), so listings
  use the browse endpoint, which has no such cap, and follow its cursor to the last page. Facet
  filters match case-insensitively, so the hits are narrowed to an exact `_parent` match.
- **Record size.** Algolia caps record size by plan (10 KB by default). Keep large bodies in an
  object store such as [`contentia/storage/s3`](../storage-s3) and use Algolia as a searchable
  mirror.
- **`revisionId`** is the record's `_revision`, a random token written with every write.
  `updateObject` with a `metadata.revisionId` that is no longer current fails with
  `VersionMismatchError`.
- **Missing folders.** Listing a folder with no marker record returns `total: 0` with a recoverable
  `NotFoundError`.
- **Capabilities.** Pagination is in-memory offset/page slicing after a natural-order sort. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports how each write precondition holds up when two writers
race. Every precondition is a lookup, then a queued write task, so a write that lands in between
goes undetected:

| Precondition | Value         | Why                                                                                     |
| ------------ | ------------- | --------------------------------------------------------------------------------------- |
| `ifAbsent`   | `best-effort` | `createObject` gets the key under every registered extension, then PUTs the record.     |
| `ifVersion`  | `best-effort` | `updateObject` compares the record's `_revision` with `metadata.revisionId`, then PUTs. |
| `ifEmpty`    | `best-effort` | `removeAtoms` browses for one child of the folder, then DELETEs the folder marker.      |

Algolia's PUT and DELETE take no condition. Its partial-update operation `IncrementFrom` is a
compare-and-set on a numeric attribute. The repository doesn't use it, because:

- A rejected update fails silently: the task reports no outcome, and Algolia notes that an ignored
  operation may not show as `published`. The repository would have to poll the record instead.
- The counter starts again at 1 when a record is deleted and created anew, so an update made from a
  read of the old record would match the new one and overwrite it.
- An object's `objectID` includes its extension, so a create under another extension is a different
  record and no condition on one record covers it.

## Errors

| HTTP                 | Contentia error                                       |
| -------------------- | ----------------------------------------------------- |
| 401                  | `AuthenticationError`                                 |
| 403                  | `ForbiddenError`, including an invalid API key        |
| 404                  | `NotFoundError`                                       |
| 429                  | `TooManyRequestsError`                                |
| 5xx, network failure | `ServiceUnavailableError`                             |
| Other                | `InternalError` (with the upstream message preserved) |
