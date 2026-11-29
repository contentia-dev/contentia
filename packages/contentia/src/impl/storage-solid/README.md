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
| `updateObject`                    | `HEAD` probes, then `PUT` (with `If-Match` when `metadata.revisionId` is set)                       |
| `createOrUpdateObject`            | `HEAD` probes, ancestor containers, then `PUT`                                                      |
| `createFolder(key)`               | `HEAD`/`PUT` (`Content-Type: text/turtle`) for the container and each missing ancestor              |
| `listAtoms` / `listAtomSummaries` | `GET` on the container with `Accept: text/turtle`, then parse `ldp:contains`                        |
| `removeAtoms(keys)`               | per key, in parallel: resolve, then `DELETE`                                                        |

## Behaviour notes

- **Lookups.** Only a 404 or 410 means a key is missing. Any other failed probe (401, 403, 5xx, a
  network error) fails the operation with its own error, so `createObject` never writes over a key
  it couldn't check.
- **Listings.** A container listing is one `GET` returning Turtle; `ldp:contains` gives the
  children, and `rdf:type ldp:Container` (or a trailing slash) marks the sub-containers. Listing a
  container that doesn't exist completes empty with `total: 0` and a recoverable `NotFoundError`.
  With `depth`, a nested container that 404s (one removed mid-walk) is skipped with a recoverable
  `NotFoundError`; any other failure fails the listing.
- **Turtle parser.** The parser handles the LDP listing subset: `@prefix`, prefixed names, IRI
  references, `a`, `;` and `,` continuations, with relative IRIs resolved against the container URL.
  Blank nodes, collections and typed or language-tagged literals are not supported. `parseTurtle`,
  `serializeTurtle`, `resolveIri` and `RDF_TYPE_IRI` are exported.
- **Writes.** Missing ancestor containers are created explicitly, because LDP servers differ on
  creating them. `Content-Type` follows the extension (`application/json`, `text/markdown`,
  `text/yaml`, …, otherwise `application/octet-stream`).
- **Revisions.** `metadata.revisionId` is the resource's ETag, or `undefined` when the server sends
  none.
- **Metadata.** `createdAt` and `updatedAt` both come from `Last-Modified`.
- **Removal.** LDP has no bulk delete, so `removeAtoms` sends one `DELETE` per key. An empty
  container is deleted. A non-empty one is skipped with a recoverable `ForbiddenError`. A missing
  key is skipped with a recoverable `NotFoundError`, and any other failed request with its own
  error.
- **Stored content.** A resource whose content doesn't parse with its extension's serializer fails
  `getObject` with `InvalidData`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full container listing; LDP
  paging through `Link` headers is not used. Cursor pagination and `subscribeChanges` are not
  supported.

## Concurrent writes

The Solid Protocol requires servers to conform to HTTP Semantics (RFC 9110), and RFC 9110 has the
origin server evaluate `If-Match` and `If-None-Match` before it writes. The repository relies on
that.

- **`ifAbsent`: `enforced` with one registered extension, otherwise `best-effort`.** `createObject`
  sends its `PUT` with `If-None-Match: *`, so the server refuses it with 412 when the resource
  exists, and the create fails with `EntryAlreadyExistsError`. The check is per URL: with several
  extensions registered, a racing create of the same key under another extension goes to another
  URL, and only the `HEAD` probes catch it.
- **`ifVersion`: `enforced`.** `updateObject` with a `metadata.revisionId` sends it as `If-Match`,
  so the server refuses the `PUT` with 412 when the ETag has changed, and the update fails with
  `VersionMismatchError`. The repository also compares it with the ETag from its `HEAD` probe, so a
  stale update fails without being sent. A server that sends no ETag gives no revision to check.
- **`ifEmpty`: `enforced`.** The Solid Protocol requires a server to answer 409 to a `DELETE` on a
  container that still contains resources. The repository lists the container first and skips it
  when it has children; a 409 for a child added in the meantime is skipped the same way, with a
  recoverable `ForbiddenError`.

## Errors

| Pod response                   | Error                                                          |
| ------------------------------ | -------------------------------------------------------------- |
| network failure                | `ServiceUnavailableError`                                      |
| 401                            | `AuthenticationError`                                          |
| 403                            | `ForbiddenError`                                               |
| 404, 410                       | `NotFoundError` (a missing resource on `GET`/`HEAD` is a miss) |
| 409 on a container `DELETE`    | `ForbiddenError` (the container isn't empty)                   |
| 409 otherwise                  | `EntryAlreadyExistsError`                                      |
| 412 on a `PUT` with `If-Match` | `VersionMismatchError`                                         |
| 412 otherwise                  | `EntryAlreadyExistsError`                                      |
| 429                            | `TooManyRequestsError`                                         |
| 5xx                            | `ServiceUnavailableError`                                      |
| other non-2xx                  | `InternalError`                                                |
| invalid Turtle                 | `InternalError`                                                |
