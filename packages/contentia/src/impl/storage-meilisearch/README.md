# Meilisearch

`contentia/storage/meilisearch` is a `StorageRepository` on a single
[Meilisearch](https://www.meilisearch.com/) index, self-hosted or on Meilisearch Cloud. It only
needs `fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers and in the browser. For Algolia,
use [`contentia/storage/algolia`](../storage-algolia).

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { MeiliDataSource, MeiliStorageRepository } from 'contentia/storage/meilisearch';

const dataSource = new MeiliDataSource({
  url: 'http://meilisearch:7700',
  auth: { apiKey: process.env.MEILI_API_KEY! },
});

const repo = new MeiliStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `MeiliDataSource` options

| Option               | Required | Default                 | Description                                           |
| -------------------- | -------- | ----------------------- | ----------------------------------------------------- |
| `auth`               | yes      | —                       | `{ apiKey }`, sent as a Bearer token.                 |
| `url`                | no       | `http://localhost:7700` | Base URL. Trailing slashes are stripped.              |
| `taskTimeoutMs`      | no       | `30000`                 | How long to wait for a write task to finish.          |
| `taskPollIntervalMs` | no       | `50`                    | Delay between task status polls.                      |
| `fetch`              | no       | `globalThis.fetch`      | `fetch` implementation, for tests and other runtimes. |

### `MeiliStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `MeiliDataSource`.                                                                 |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `indexUid`             | no       | `'contentia_storage'`                                                                            | Index to use. Letters, digits, `_` and `-` only.                                     |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

### Index setup and API key

On first use, the repository creates the index with primary key `id` if it doesn't exist, and sets
its filterable attributes to `type`, `parent`, `name` and `extension`. The API key therefore needs
the `indexes.get`, `indexes.create` and `settings.update` actions as well as `documents.get`,
`documents.add`, `documents.delete`, `search` and `tasks.get`.

## Document shape

```json
{
  "id": "file:notes/hello.md",
  "type": "file",
  "parent": "notes",
  "name": "hello",
  "extension": "md",
  "content": "...",
  "createdAt": "2026-…",
  "updatedAt": "2026-…"
}
```

A folder document has `"id": "folder:notes"`, `"type": "folder"`, `parent`, `name` and the two
timestamps, without `extension` or `content`.

Lookups and listings are searches with Meilisearch's filter syntax
(`type = "file" AND parent = "notes" AND name = "hello"`). `eqFilter`, `andFilter` and
`escapeFilterString` are exported for your own queries.

## Behaviour notes

- **Writes wait for their task.** Meilisearch applies writes asynchronously and answers with a task
  uid. `MeiliDataSource` polls `GET /tasks/{uid}` until the task succeeds, fails or is canceled, or
  until `taskTimeoutMs` passes, so a write has been applied when the repository call returns.
- **Timestamps and revisions.** `createdAt` and `updatedAt` are stored on the document; `createdAt`
  survives updates. `metadata.revisionId` is the document's `updatedAt`.
- **Folders.** A folder exists if it has a folder document or any document has it as `parent`.
  Creating an object doesn't create documents for its ancestors, so a folder only appears in its
  parent's listing after `createFolder`. Listing a folder that doesn't exist completes empty, with
  no warning.
- **Listing size.** Each folder level is one search with `limit: 1000`, so a folder lists at most
  1000 direct children.
- **Deletes.** `removeAtoms` looks each key up, then deletes all of them with one
  `POST /indexes/{uid}/documents/delete-batch` task. Missing keys are skipped with a recoverable
  `NotFoundError`. Only objects are resolved, so a folder key is reported as missing.
- **Capabilities.** Pagination is in-memory offset/page slicing over the search results. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

| Meilisearch response                       | Error                     |
| ------------------------------------------ | ------------------------- |
| network failure                            | `ServiceUnavailableError` |
| 401                                        | `AuthenticationError`     |
| 403                                        | `ForbiddenError`          |
| 404                                        | `NotFoundError`           |
| 409                                        | `EntryAlreadyExistsError` |
| 429                                        | `TooManyRequestsError`    |
| 5xx                                        | `ServiceUnavailableError` |
| other non-2xx                              | `InternalError`           |
| task failed with an `*already_exists` code | `EntryAlreadyExistsError` |
| task failed otherwise, or canceled         | `InternalError`           |
| task still running after `taskTimeoutMs`   | `ServiceUnavailableError` |

The object lookup behind `getObject`, `updateObject` and `removeAtoms` treats a failed search as a
missing document, so a search error there surfaces as `NotFoundError`. `getAtom` on a key that is
neither an object nor a folder fails with `BadRequestError`.
