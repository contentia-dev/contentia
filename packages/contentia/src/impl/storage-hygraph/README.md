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
  path       String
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

## Operations

| Operation                    | GraphQL operation                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | `FindContentiaObject`, `where: { parent: "", name_in: [...] }`, one entry per registered extension                  |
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
  content does. `updateObject` compares a `metadata.revisionId` you pass with the current one and
  fails with `VersionMismatchError` when they differ. Hygraph mutations take no precondition, so the
  check and the write are separate requests and a write landing between them goes unseen.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full listings. Cursor
  pagination and `subscribeChanges` are not supported.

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
