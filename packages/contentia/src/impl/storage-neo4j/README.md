# Neo4j

`contentia/storage/neo4j` is a `StorageRepository` on [Neo4j](https://neo4j.com/) through its
transactional HTTP endpoint (`POST /db/{database}/tx/commit`). It only needs `fetch`, so it runs on
Node, Bun, Deno, Cloudflare Workers and in the browser, against self-hosted Neo4j or Neo4j AuraDB.

Files and folders are nodes, and the hierarchy is a `[:CHILD_OF]` relationship from each child to
its parent folder.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { Neo4jDataSource, Neo4jStorageRepository } from 'contentia/storage/neo4j';

const repo = new Neo4jStorageRepository({
  dataSource: new Neo4jDataSource({
    url: 'http://neo4j.example.com:7474',
    database: 'cms',
    auth: { basic: { username: 'neo4j', password: process.env.NEO4J_PASSWORD! } },
  }),
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### `Neo4jDataSourceOptions`

| Option     | Required | Default                   | Description                                                      |
| ---------- | -------- | ------------------------- | ---------------------------------------------------------------- |
| `url`      | no       | `'http://localhost:7474'` | Base URL of the Neo4j HTTP API. Trailing slashes are stripped.   |
| `database` | no       | `'neo4j'`                 | Database name.                                                   |
| `auth`     | no       | —                         | `Neo4jAuth`, see below. Omit for a server with auth disabled.    |
| `fetch`    | no       | `globalThis.fetch`        | `fetch` implementation, for tests and runtimes without a global. |

`Neo4jAuth` takes one of `basic: { username, password }`, `bearer: string` (AuraDB or SSO-fronted
deployments) or `headerProvider: () => headers`, an async hook whose headers replace the static
fields.

### `Neo4jStorageRepositoryOptions`

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `Neo4jDataSource`.                                                                 |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `fileLabel`            | no       | `'ContentiaFile'`                                                                                | Node label for files. Must match `^[A-Z][A-Za-z0-9_]*$`.                             |
| `folderLabel`          | no       | `'ContentiaFolder'`                                                                              | Node label for folders. Must match `^[A-Z][A-Za-z0-9_]*$`.                           |
| `relationshipType`     | no       | `'CHILD_OF'`                                                                                     | Relationship from child to parent. Must match `^[A-Z][A-Z0-9_]*$`.                   |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

Cypher can't take labels or relationship types as parameters, so they are interpolated into the
query text. The constructor throws `BadRequestError` for any value outside the patterns above.

### Indexes and constraints

The repository expects these but does not create them:

```cypher
CREATE INDEX contentia_file_lookup IF NOT EXISTS
  FOR (f:ContentiaFile) ON (f.parent, f.name);
CREATE INDEX contentia_file_path IF NOT EXISTS
  FOR (f:ContentiaFile) ON (f.path);
CREATE INDEX contentia_folder_path IF NOT EXISTS
  FOR (f:ContentiaFolder) ON (f.path);

// Optional: enforce path uniqueness.
CREATE CONSTRAINT contentia_file_path_unique IF NOT EXISTS
  FOR (f:ContentiaFile) REQUIRE f.path IS UNIQUE;
CREATE CONSTRAINT contentia_folder_path_unique IF NOT EXISTS
  FOR (f:ContentiaFolder) REQUIRE f.path IS UNIQUE;
```

With the uniqueness constraints, a duplicate create fails with Neo4j's `ConstraintValidationFailed`,
which surfaces as `EntryAlreadyExistsError`.

## Graph model

```
(:ContentiaFile { path: "notes/hello.md", parent: "notes", name: "hello",
                  extension: "md", content: "...", revision: 1, createdAt, updatedAt })
  -[:CHILD_OF]->
(:ContentiaFolder { path: "notes", parent: "", name: "notes", createdAt, updatedAt })
```

Root-level nodes have no outgoing `[:CHILD_OF]` relationship. Every other node is linked to its
parent folder, and every folder above it exists and is linked the same way.

## Operation mapping

| Contentia operation               | Cypher                                                                                                    |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `getObject(key)`                  | `MATCH (f:ContentiaFile {parent, name}) RETURN f LIMIT 1`                                                 |
| `createObject`                    | probe, then one `tx/commit`: `CREATE` the file, `MERGE` each folder above it with its edge, link the file |
| `updateObject`                    | probe, then `MATCH (f) WHERE f.revision = $expected SET f.content = …, f.revision = f.revision + 1`       |
| `createOrUpdateObject`            | probe, then `updateObject` or `createObject`                                                              |
| `createFolder(key)`               | one `tx/commit`: `MERGE` the folder and each folder above it, each with its edge                          |
| `listAtoms` / `listAtomSummaries` | `MATCH (p:ContentiaFolder {path: $parent})<-[:CHILD_OF]-(c) RETURN c`                                     |
| `removeAtoms(keys)`               | one probe per key, then one `tx/commit` with a `DETACH DELETE` per file                                   |

## Behaviour notes

- **Transactions.** Every `tx/commit` body runs as one transaction, so the statements of a create or
  a multi-key delete commit or roll back together.
- **Listings.** `listAtoms` reads each listed object with `getObject`. Listing a folder that doesn't
  exist completes empty with `total: 0`.
- **Removal.** `DETACH DELETE` removes a node together with its relationships. Empty folders are
  deleted too. A folder with a file or a sub-folder in it is skipped with a recoverable
  `ForbiddenError`, a missing key with a recoverable `NotFoundError`. Only nodes with the
  repository's labels count as children.
- **`revisionId`** is the file node's `revision` counter: 1 on create, raised by one on every
  update. `updateObject` fails with `VersionMismatchError` when a `metadata.revisionId` you pass is
  not the current revision. The check is a `WHERE` on the revision in the same statement as the
  write, so an update that lands between the repository's read and its write is caught too. A node
  written by something else, without `revision`, has no `revisionId` until its first update.
- **Lookups.** A failed request is never read as "not found": `getObject`, `createObject`,
  `removeAtoms` and the rest fail with its error.
- **HTTP only.** Bolt, Neo4j's binary protocol, is not supported; it needs the official
  `neo4j-driver`. Every `tx/commit` returns its full result set in one response.
- **Capabilities.** Pagination is in-memory offset/page slicing over the Cypher result rows; `SKIP`
  and `LIMIT` are not pushed down. Cursor pagination and `subscribeChanges` are not supported.

## Errors

| Neo4j response                                            | Error                     |
| --------------------------------------------------------- | ------------------------- |
| network failure                                           | `ServiceUnavailableError` |
| 401                                                       | `AuthenticationError`     |
| 403                                                       | `ForbiddenError`          |
| 404                                                       | `NotFoundError`           |
| 429                                                       | `TooManyRequestsError`    |
| 5xx                                                       | `ServiceUnavailableError` |
| other non-2xx                                             | `InternalError`           |
| body that isn't JSON                                      | `InternalError`           |
| 200 with `ConstraintValidationFailed` or "already exists" | `EntryAlreadyExistsError` |
| 200 with `EntityNotFound`                                 | `NotFoundError`           |
| 200 with any other Cypher error                           | `InternalError`           |
