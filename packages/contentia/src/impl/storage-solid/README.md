# Solid

`contentia/storage/solid` is a `StorageRepository` on a [Solid Pod](https://solidproject.org/) or
any other [Linked Data Platform](https://www.w3.org/TR/ldp/) server. It only needs `fetch`, and it
reads container listings with its own small Turtle parser, so no RDF library is needed.

Every object is a resource at `<podRoot><key>.<ext>` and every folder is a container at
`<podRoot><key>/`: the trailing slash is what tells a folder from a file.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { SolidDataSource, SolidStorageRepository } from 'contentia/storage/solid';

const repo = new SolidStorageRepository({
  dataSource: new SolidDataSource({
    podRoot: 'https://alice.solidcommunity.net/contentia/', // must end with `/`
    auth: { accessToken: process.env.SOLID_ACCESS_TOKEN! },
  }),
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### `SolidDataSourceOptions`

| Option    | Required | Default            | Description                                                          |
| --------- | -------- | ------------------ | -------------------------------------------------------------------- |
| `podRoot` | yes      | —                  | Root container URL. Must end with `/`, or the constructor throws.    |
| `auth`    | no       | —                  | `SolidAuth`, see below. Omit for a pod that allows anonymous access. |
| `fetch`   | no       | `globalThis.fetch` | `fetch` implementation, for tests and runtimes without a global.     |

`SolidAuth` takes `accessToken` or `tokenProvider` (async, used instead of `accessToken` when set),
sent as `Authorization: Bearer <token>`, and `headers`, a static record merged into every request.
Solid-OIDC DPoP proofs are per request, so a static header can't carry them; generate them outside
this adapter (for example with `@inrupt/solid-client-authn-*`) and pass a `fetch` that adds them.

### `SolidStorageRepositoryOptions`

| Option                 | Required | Default                     | Description                                                                          |
| ---------------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                           | A `SolidDataSource`.                                                                 |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other one is determined.                      |
| `ignoreList`           | no       | see below                   | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                               |

The default `ignoreList` is
`['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia', '**/.acl', '**/.meta']`,
so Web Access Control `.acl` and `.meta` resources stay out of listings. The repository never
creates or edits them.

## Operation mapping

| Contentia operation               | LDP request(s)                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `getObject(key)`                  | one `HEAD` per registered extension in parallel, then `GET`                                         |
| `createObject`                    | `HEAD` probes, `HEAD`/`PUT` for each missing ancestor container, then `PUT` with `If-None-Match: *` |
| `updateObject`                    | `HEAD` probes, then `PUT`                                                                           |
| `createOrUpdateObject`            | `HEAD` probes, ancestor containers, then `PUT`                                                      |
| `createFolder(key)`               | `HEAD`/`PUT` (`Content-Type: text/turtle`) for the container and each missing ancestor              |
| `listAtoms` / `listAtomSummaries` | `GET` on the container with `Accept: text/turtle`, then parse `ldp:contains`                        |
| `removeAtoms(keys)`               | per key, in parallel: resolve, then `DELETE`                                                        |

## Behaviour notes

- **Listings.** A container listing is one `GET` returning Turtle; `ldp:contains` gives the
  children, and `rdf:type ldp:Container` (or a trailing slash) marks the sub-containers. Listing a
  container that doesn't exist completes empty with `total: 0` and a recoverable `NotFoundError`.
  With `depth`, a 404 on a nested container still fails the listing.
- **Turtle parser.** The parser handles the LDP listing subset: `@prefix`, prefixed names, IRI
  references, `a`, `;` and `,` continuations, with relative IRIs resolved against the container URL.
  Blank nodes, collections and typed or language-tagged literals are not supported. `parseTurtle`,
  `serializeTurtle`, `resolveIri` and `RDF_TYPE_IRI` are exported.
- **Writes.** `createObject` sends `If-None-Match: *`, so a concurrent create of the same resource
  fails with `EntryAlreadyExistsError` instead of overwriting it. Missing ancestor containers are
  created explicitly, because LDP servers differ on creating them. `Content-Type` follows the
  extension (`application/json`, `text/markdown`, `text/yaml`, …, otherwise
  `application/octet-stream`).
- **Metadata.** `createdAt` and `updatedAt` both come from `Last-Modified`. `metadata.revisionId` is
  the resource's ETag when the server sends one, otherwise its URL.
- **Removal.** LDP has no bulk delete, so `removeAtoms` sends one `DELETE` per key. An empty
  container is deleted; a non-empty one is skipped with a recoverable `ForbiddenError`, a missing
  key with a recoverable `NotFoundError`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full container listing; LDP
  paging through `Link` headers is not used. Cursor pagination and `subscribeChanges` are not
  supported.

## Errors

| Pod response    | Error                                                          |
| --------------- | -------------------------------------------------------------- |
| network failure | `ServiceUnavailableError`                                      |
| 401             | `AuthenticationError`                                          |
| 403             | `ForbiddenError`                                               |
| 404             | `NotFoundError` (a missing resource on `GET`/`HEAD` is a miss) |
| 409, 412        | `EntryAlreadyExistsError`                                      |
| 429             | `TooManyRequestsError`                                         |
| 5xx             | `ServiceUnavailableError`                                      |
| other non-2xx   | `InternalError`                                                |
| invalid Turtle  | `InternalError`                                                |
