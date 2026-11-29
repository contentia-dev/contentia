# Hygraph

`contentia/storage/hygraph` is a `StorageRepository` on [Hygraph](https://hygraph.com) (formerly
GraphCMS) through its GraphQL Content API. It only needs `fetch`, so it runs on any runtime that has
one. Unlike [`contentia/storage/sanity`](../storage-sanity), which queries with GROQ, it sends
standard GraphQL operations.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { HygraphStorageRepository } from 'contentia/storage/hygraph';

const repo = new HygraphStorageRepository({
  endpoint: 'https://api-eu-west-2.hygraph.com/v2/<project-id>/master',
  auth: {
    token: process.env.HYGRAPH_PAT!,
    // or: tokenProvider: () => refreshedPat(),
  },
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                       |
| ---------------------- | -------- | --------------------------- | --------------------------------------------------------------------------------- |
| `endpoint`             | yes      | —                           | The project's Content API URL. Trailing slashes are stripped.                     |
| `auth.token`           | one of   | —                           | Permanent Auth Token, sent as a Bearer token.                                     |
| `auth.tokenProvider`   | one of   | —                           | `() => string \| Promise<string>`, called before every request. Takes precedence. |
| `auth.headers`         | no       | —                           | Extra headers merged into every request.                                          |
| `stage`                | no       | `'DRAFT'`                   | Stage reads come from: `'DRAFT'` or `'PUBLISHED'`. See Stages below.              |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                                        |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.                   |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                            |
| `fetch`                | no       | `globalThis.fetch`          | `fetch` implementation, for tests and runtimes without a global.                  |

The constructor throws if neither `auth.token` nor `auth.tokenProvider` is set.

### Content models

The repository never changes the schema. Create both models in Hygraph Studio first (the model names
are exported as `TYPE_FILE_MODEL` and `TYPE_FOLDER_MODEL`):

```
model ContentiaObject {
  parent     String
  name       String
  path       String      # set as unique (Validations → "Set field as unique")
  extension  String
  content    String      # long-text / multi-line
}

model ContentiaFolder {
  parent  String
  name    String
  path    String
}
```

Without them, every query fails with a `Cannot query field …` GraphQL error, surfaced as
`InternalError`. An object's `name` includes its extension (`hello.md`); its `path` doesn't.

`ContentiaObject.path` must be set as unique. The repository looks objects up with
`contentiaObject(where: { path })`, which Hygraph only accepts for a unique field, so with a
non-unique `path` every object read and write fails with an `InternalError` rather than allowing two
entries for one key.

## Operations

| Operation                    | GraphQL operation                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | `FindContentiaObject`, `contentiaObject(where: { path: "hello" })`                                                  |
| `getFolder('notes')`         | `GetContentiaFolder`, `where: { path: "notes" }`                                                                    |
| `listAtomSummaries('notes')` | `ListContentiaChildren`, both models' connections by parent in one request, 100 per page, until neither has more    |
| `createObject`               | `CreateContentiaObject`, plus `CreateContentiaFolder` for each missing ancestor; `Publish…` for each with PUBLISHED |
| `updateObject`               | `UpdateContentiaObject`; `PublishContentiaObject` with PUBLISHED                                                    |
| `removeAtoms`                | `DeleteContentiaObject` / `DeleteContentiaFolder`, after `HasContentiaChildren` for a folder                        |

Every request sends `operationName`.

## Stages

Hygraph keeps content in stages, typically `DRAFT` and `PUBLISHED`. Every entry exists in `DRAFT`,
and Hygraph's create, update and delete mutations change only `DRAFT`; `publish…` copies an entry to
`PUBLISHED`.

- **Reads** (`getObject`, `getFolder`, listings) use `stage`.
- **With `stage: 'PUBLISHED'`**, the repository publishes every entry it creates or updates, and
  every folder above it that isn't published yet, so a write is visible to the next read. Content
  you edit in Hygraph Studio stays in `DRAFT` until you publish it.
- **Checks that must see every entry read `DRAFT`**: `createObject` fails with
  `EntryAlreadyExistsError` for a key that exists only as an unpublished draft, the ancestor folders
  are looked up there before one is created, and `removeAtoms` counts unpublished children when it
  decides whether a folder is empty.

## Behaviour notes

- **Missing folders.** Listing a folder with no `ContentiaFolder` record completes with `total: 0`
  and a recoverable `NotFoundError`.
- **Listings.** Hygraph returns 10 entries when a query sets no `first`, and at most 100 per page,
  so listings page through each model's Relay connection with `after` = `endCursor`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`.
- **`revisionId`** is a digest of the entry's `updatedAt` and its stored content. Hygraph has no
  version counter, and two writes can share an `updatedAt`; the digest still changes when the
  content does.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listings. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | How                                                                                                                                                                                                           |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | `path` is unique, and Hygraph won't save an entry whose `path` another entry in the stage holds. `path` has no extension, so a racing create under another extension loses too.                               |
| `ifVersion`  | `best-effort` | `updateObject` compares a `metadata.revisionId` you pass with the current one, then updates. Single-entry mutations take only a unique `where` (`id` or a unique field), so there is nothing to condition on. |
| `ifEmpty`    | `best-effort` | `removeAtoms` runs `HasContentiaChildren`, then deletes the folder. The Content API has no transactions.                                                                                                      |

A create that loses the race comes back from Hygraph as a GraphQL error. Its wording isn't
documented, so `createObject` looks the key up again and fails with `EntryAlreadyExistsError` when
an entry is there; otherwise it fails with Hygraph's error. On the `best-effort` axes, a write that
lands between the check and the write goes undetected: an update overwrites it, and a folder deleted
around a new child leaves that child where listings don't reach it. `createOrUpdateObject` is last
write wins.

## Errors

| Response                             | Error                     |
| ------------------------------------ | ------------------------- |
| network failure                      | `ServiceUnavailableError` |
| 401                                  | `AuthenticationError`     |
| 403                                  | `ForbiddenError`          |
| 404                                  | `NotFoundError`           |
| 429                                  | `TooManyRequestsError`    |
| 5xx                                  | `ServiceUnavailableError` |
| other non-2xx                        | `InternalError`           |
| body that isn't JSON                 | `InternalError`           |
| 200 with GraphQL `errors`            | `InternalError`           |
| 200 with neither `data` nor `errors` | `InternalError`           |

A failed lookup is never read as "not found": `getAtom`, `createObject` and the rest fail with its
error.

Stored content that doesn't parse fails `getObject` with `InvalidData`, and an extension with no
registered serializer with `UnsupportedFileTypeError`.
