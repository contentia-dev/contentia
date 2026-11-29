# contentia

## 0.1.0-alpha.3

### Minor Changes

- 7981eb2: Add 39 service adapters as subpaths of `contentia`, restored from the per-service
  packages removed in June and ported to the current repository contracts.

  **Storage** (`contentia/storage/<key>`): `airtable`, `algolia`, `arangodb`, `atproto`,
  `azure-blob`, `b2`, `clickhouse`, `contentful`, `convex`, `couchdb`, `d1`, `dropbox`, `dynamodb`,
  `etcd`, `firestore`, `gel`, `gist`, `google-drive`, `hygraph`, `influxdb`, `ldap`, `libsql`,
  `meilisearch`, `mongodb`, `neo4j`, `notion`, `onedrive`, `pinata`, `pocketbase`, `postgrest`,
  `sanity`, `solid`, `surrealdb`, `trello`, `upstash-redis`, `vercel-blob`.

  **Assets** (`contentia/assets/<key>`): `s3`, `cloudinary`, `cloudflare-images`.

  Each one is also exported under the `contentia/storage-<key>` / `contentia/assets-<key>` alias,
  like the existing adapters. None adds a dependency: the HTTP adapters only use `fetch`, and the
  ones that wrap a vendor SDK (DynamoDB, S3 assets, Azure Blob, MongoDB, LDAP) take the caller's
  client through a structural interface. Every storage adapter runs the shared `StorageRepository`
  contract tests against an in-memory fake of its service, advertises `changes: unsupportedChanges`,
  and forwards recoverable warnings from the reads it makes after a write.

  Each one declares the write guarantees its service gives in `writePreconditions` (see the write
  preconditions changeset), and `updateAsset` works on all three asset adapters.

  Service requirements, each in the adapter's README:

  - SurrealDB 3.x, and ClickHouse 24.4 or later.
  - Unique keys the adapters rely on to refuse a duplicate create:
    - a `stem` column with `UNIQUE (parent_key, stem)` in D1;
    - `UNIQUE (Type, Parent, Name)` in libSQL;
    - `unique ("Type", "Path")` in PostgREST, plus the generated `"ParentType"` column and its
      foreign key;
    - the exclusive constraints on `path` and `(.parent, .name)` in Gel;
    - the two uniqueness constraints in Neo4j;
    - a unique `path` field in Hygraph;
    - a unique index on `path` in PocketBase.
  - Revision and timestamp columns:
    - a `revision` property on Gel's `ContentiaFile`;
    - `Revision`, `CreatedAt` and `UpdatedAt` columns in the libSQL table;
    - a `rowId` column in ClickHouse's `ORDER BY` key.
  - On a sharded MongoDB collection, `_id` as the shard key.
  - `TransactWriteCommand` among the DynamoDB `commands`.
  - The adapter's reference functions deployed to Convex.
  - The `browse` ACL on the Algolia key.
- 7981eb2: The `StorageRepository` contract tests (`contentia/storage/testing`) now also check that:

  - `getObject` and `getAtom` on a missing key fail with `NotFoundError`;
  - creating an object at `a/b/c` makes `a` and `a/b` show up in listings and in `getFolder`;
  - a reported `revisionId` changes when the content changes.

  Fixes in the adapters this caught:

  - **R2:** `getAtom` on a missing key failed with `BadRequestError`.
  - **Drizzle:** listings never returned folders, and `removeAtoms` couldn't remove an empty folder.
    Folders are now marker rows at `<folder>/.keep`, written by `createFolder` and by `createObject`
    for the folders above the object. `DrizzleStorageQueryBuilders` takes a new `depthGt` builder,
    so a listing returns each folder below it once and never the listed folder itself.
  - **In-memory test repository:** listings return folders, created and implied.

  `collectAtomSummariesWithDepth` no longer hides failures in sub-folders. A sub-folder that is gone
  by the time it is listed (`NotFoundError`) is still left out; any other failure (auth, network, a
  5xx) now fails the listing, as a failure on the listed folder itself does. This applies to every
  adapter that walks folders with it, GitHub, GitLab and Bitbucket included.

  The Drizzle README examples now escape `LIKE` wildcards in `keyStartsWith`: unescaped, the key
  `my_post` also matched `myXpost`.
- 7981eb2: Storage `Capabilities` gain a required `writePreconditions` field, served by
  `GET /capabilities`, that says how each storage write holds up against concurrent writers:

  - `ifAbsent`: `createObject` fails with `EntryAlreadyExistsError` when an object exists at the
    key.
  - `ifVersion`: `updateObject` given the `metadata.revisionId` of an earlier read fails with
    `VersionMismatchError` when the object changed since; `unsupported` when it isn't checked.
  - `ifEmpty`: `removeAtoms` refuses a folder with anything in it.

  Each is `enforced` (the backend checks it as part of the write, so of two racing writes one fails)
  or `best-effort` (checked, then written; a write in between goes undetected). Every storage
  adapter declares all three, the contract tests in `contentia/storage/testing` check the
  declarations, and each `enforced` claim has a race test. A repository implemented outside
  Contentia must add the field.

  `contentia/storage` also exports `serializeStorageContent` and `deserializeStorageContent`. Every
  adapter now goes through them, so a serializer that throws fails the call with `InvalidData` (or
  `UnsupportedFileTypeError` for an unregistered extension) instead of escaping as a defect.

  The in-memory test repository now refuses to remove a folder with anything in it.

  Changes to the adapters that were already published, each described in its README under
  "Concurrent writes":

  - **Every adapter that writes:** `removeAtoms` refuses a folder with anything in it, with a
    recoverable `ForbiddenError`, and counts it as skipped.
    - **fs:** this is new. A folder used to go to the trash with everything in it.
    - **web-fs:** this is now enforced, because it removes without `recursive`.
  - **Revisions:** every adapter that writes sets `metadata.revisionId`, and `updateObject` given a
    stale one fails with `VersionMismatchError`:
    - fs and web-fs: a SHA-256 of the file;
    - Drizzle: the `revision` column;
    - web: a hash of the entry;
    - S3 and R2: the ETag;
    - WebDAV: `getetag`;
    - GitHub and Bitbucket: the blob sha;
    - GitLab: `last_commit_id`.
  - **fs:** `createObject` opens the file with `wx`.
  - **S3:** writes send `If-None-Match` / `If-Match`. The new `conditionalWrites` option (default
    `true`) turns that off for a store without conditional `PutObject`.
  - **R2:** writes use `onlyIf`.
  - **WebDAV:** `PUT` sends `If-None-Match: *` / `If-Match`. The new `conditionalRequests` option
    (default `false`) declares them `enforced` for servers that evaluate them (Nextcloud, ownCloud,
    Apache `mod_dav`).
  - **Bitbucket:** `createObject`, `updateObject` and folder deletes commit with the branch head as
    `parents` and rerun on an unrelated move, up to five times.
  - **Drizzle:** the table needs a `revision` text column, and `key` must be the primary key or
    unique. `DrizzleStorageQueryBuilders` gains `revisionEquals`.
  - **Unregistered extension:** an adapter given one fails with `UnsupportedFileTypeError`.

## 0.1.0-alpha.2

### Minor Changes

- 5ff5154: Storage repositories no longer depend on minimatch. `ignoreList` patterns are now matched
  by a built-in matcher that doesn't use regular expressions, so no pattern can make it backtrack
  exponentially. It's also exported as `compileIgnoreList` from `contentia/storage`, for custom
  storage repositories.

  **Breaking:** an `ignoreList` pattern that uses character classes (`[abc]`), extglobs (`@(a|b)`),
  brace ranges (`{1..3}`), nested braces, or negation (`!pattern`) now throws when the repository is
  constructed. A pattern for a nested path, such as `drafts/secret.md`, no longer also hides its
  parent folder (`drafts`) from listings.
- fafc1ad: Add `contentia/server/mcp`, an MCP server that exposes the Contentia API to AI agents
  with two tools: `read_api_spec` (an index of the OpenAPI spec, then the full contract for selected
  operations) and `api_request` (a request to the JSON:API with the caller's own token).
  `contentiaMcp` mounts it over Streamable HTTP next to `contentiaApi`; the CLI's new
  `contentia local mcp` command runs it over stdio. `@modelcontextprotocol/sdk` is a new optional
  peer dependency.

  **Breaking:** `contentia/server/ai` (`decapAi`, `AiSessionCallbacks`, the AI chat and session
  endpoints) is removed, along with the optional `ai` and `@ai-sdk/*` peer dependencies.

  The storage, documents, assets, and catalog API entry points now re-export their OpenAPI builders
  by name. Calling a builder such as `buildStorageOpenApi()` from an esbuild bundle (wrangler, tsup)
  no longer crashes.

### Patch Changes

- 1e3c6f6: `CatalogAssetsRepository` now matches a media collection's `accept` list the way its
  schema describes it, as the HTML `accept` attribute does: MIME types (`image/png`), wildcards
  (`image/*`), and file extensions (`.png`, matched against the asset's filename and key), ignoring
  case and MIME type parameters. Before, only an exact MIME type matched, so a collection that
  accepted `image/*` or `.png` turned away every upload.

  `updateAsset` now also checks a changed `mimeType` against the list, so a PATCH can no longer give
  an asset a type its collection doesn't accept.
- Package metadata: `homepage` links to each package's page on contentia.dev instead of the GitHub
  repo, and `repository` names the package's folder in the monorepo. `@contentia/cli` now ships its
  MIT license text.

## 0.0.1-alpha.1

First Contentia release, published under the `alpha` dist-tag. This package continues `laikacms`,
renamed as part of splitting the content API out of Laika CMS. Its history before the rename is in
the git log.
