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
| `stage`                | no       | `'DRAFT'`                   | Stage every query reads from: `'DRAFT'` or `'PUBLISHED'`. See Stages below.       |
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

| Operation                    | GraphQL operation                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | `FindContentiaObject`, `where: { parent: "", name_in: [...] }`, one entry per registered extension   |
| `getFolder('notes')`         | `GetContentiaFolder`, `where: { path: "notes" }`                                                     |
| `listAtomSummaries('notes')` | `ListContentiaChildren`, querying `contentiaObjects` and `contentiaFolders` by parent in one request |
| `createObject`               | `CreateContentiaObject`, plus `CreateContentiaFolder` for each missing ancestor                      |
| `updateObject`               | `UpdateContentiaObject`                                                                              |
| `removeAtoms`                | `DeleteContentiaObject` / `DeleteContentiaFolder`                                                    |

Every request sends `operationName`.

## Stages

Hygraph keeps content in stages, typically `DRAFT` and `PUBLISHED`. `stage` is passed to every
query. The create, update and delete mutations take no stage, and the repository never calls
Hygraph's `publish*` mutations, so writes land in `DRAFT` and publishing is up to you. With
`stage: 'PUBLISHED'`, the repository reads published content only, which suits read-only use.

## Behaviour notes

- **Missing folders.** Listing a folder with no `ContentiaFolder` record completes with `total: 0`
  and a recoverable `NotFoundError`.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and reports missing keys as skipped with a recoverable `NotFoundError`.
- **No optimistic concurrency.** Hygraph mutations take no revision precondition.
  `metadata.revisionId` carries `updatedAt` but isn't checked on write.
- **Capabilities.** Pagination is in-memory offset/page slicing over the list queries. Cursor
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
| 200 with GraphQL `errors`            | `InternalError`           |
| 200 with neither `data` nor `errors` | `InternalError`           |
