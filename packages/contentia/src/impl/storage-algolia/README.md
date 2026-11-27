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

The API key decides what the repository can do. A search-only key is enough for reads; writes need
an admin or write-scoped key.

## Record layout

Every record carries these reserved, underscore-prefixed attributes (exported as `TYPE_ATTR`,
`PARENT_ATTR`, `EXTENSION_ATTR` and `CONTENT_ATTR`):

```
objectID   "<path>.<ext>" for files, "<path>" for folder markers
_type      "file" | "folder"
_parent    parent folder path (empty string for root)
_extension on-server file extension                              (files only)
_content   the serialized object content (string)                (files only)
_createdAt / _updatedAt   ISO timestamps
```

## How operations map

| Operation                               | Algolia call                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `getObject('notes/hello')`              | one `GET /1/indexes/X/notes/hello.<ext>` per registered extension, in parallel                                 |
| `getFolder('notes')`                    | `GET /1/indexes/X/notes`, check `_type === 'folder'`                                                           |
| `createObject` / `createOrUpdateObject` | `PUT /1/indexes/X/<objectID>`. Algolia writes are upserts, so `createObject` checks for an existing key first. |
| `removeAtoms` (file)                    | `DELETE /1/indexes/X/<objectID>`                                                                               |
| `removeAtoms` (folder)                  | refused with a recoverable `ForbiddenError` if non-empty, else `DELETE`                                        |
| `listAtomSummaries('notes')`            | `POST /1/indexes/X/query` with `filters=_parent:"notes"`, paged 1000 hits at a time                            |
| `createFolder`                          | one `PUT` for each folder marker in the chain that is missing                                                  |

Because every record has a `_parent` attribute, listing a folder is a single filtered query that
returns its direct files and subfolders together. Writing an object also writes folder markers for
any missing ancestors.

## Behaviour notes

- **Content is a string.** `_content` holds whatever the registered serializer emits. Content fields
  are not spread onto the record, so search sees them only as part of that string.
- **Eventual consistency.** Algolia applies writes asynchronously, so the index may not reflect a
  write immediately. `AlgoliaDataSource.putRecord` returns a `taskID`, and `waitTask(taskID)` (on
  the data source and the repository) polls `GET /1/indexes/<index>/task/<taskID>` until Algolia
  reports `published`. The repository never waits on its own, and its write methods don't return the
  `taskID`, so read-after-write code that needs the wait has to write through the data source:
  ```ts
  import * as Result from 'effect/Result';
  const put = await dataSource.putRecord(record);
  if (Result.isSuccess(put)) {
    await dataSource.waitTask(put.success.taskID);
    // subsequent reads now see the write
  }
  ```
- **Record size.** Algolia caps record size by plan (10 KB by default). Keep large bodies in an
  object store such as [`contentia/storage/s3`](../storage-s3) and use Algolia as a searchable
  mirror.
- **`revisionId`** is the record's `objectID`, not a version token.
- **Missing folders.** Listing a folder with no marker record returns `total: 0` with a recoverable
  `NotFoundError`.
- **Capabilities.** Pagination is in-memory offset/page slicing after a natural-order sort. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| HTTP                 | Contentia error                                       |
| -------------------- | ----------------------------------------------------- |
| 401                  | `AuthenticationError`                                 |
| 403                  | `ForbiddenError`                                      |
| 404                  | `NotFoundError`                                       |
| 429                  | `TooManyRequestsError`                                |
| 5xx, network failure | `ServiceUnavailableError`                             |
| Other                | `InternalError` (with the upstream message preserved) |
