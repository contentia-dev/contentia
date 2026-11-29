---
'contentia': minor
---

Add 39 service adapters as subpaths of `contentia`, restored from the per-service packages removed
in June and ported to the current repository contracts.

**Storage** (`contentia/storage/<key>`): `airtable`, `algolia`, `arangodb`, `atproto`, `azure-blob`,
`b2`, `clickhouse`, `contentful`, `convex`, `couchdb`, `d1`, `dropbox`, `dynamodb`, `etcd`,
`firestore`, `gel`, `gist`, `google-drive`, `hygraph`, `influxdb`, `ldap`, `libsql`, `meilisearch`,
`mongodb`, `neo4j`, `notion`, `onedrive`, `pinata`, `pocketbase`, `postgrest`, `sanity`, `solid`,
`surrealdb`, `trello`, `upstash-redis`, `vercel-blob`.

**Assets** (`contentia/assets/<key>`): `s3`, `cloudinary`, `cloudflare-images`.

Each one is also exported under the `contentia/storage-<key>` / `contentia/assets-<key>` alias, like
the existing adapters. None adds a dependency: the HTTP adapters only use `fetch`, and the ones that
wrap a vendor SDK (DynamoDB, S3 assets, Azure Blob, MongoDB, LDAP) take the caller's client through
a structural interface. Every storage adapter runs the shared `StorageRepository` contract tests
against an in-memory fake of its service, advertises `changes: unsupportedChanges`, and forwards
recoverable warnings from the reads it makes after a write.

Each one declares the write guarantees its service gives in `writePreconditions` (see the write
preconditions changeset), and `updateAsset` works on all three asset adapters.

Service requirements, each in the adapter's README:

- SurrealDB 3.x, and ClickHouse 24.4 or later.
- Unique keys the adapters rely on to refuse a duplicate create:
  - a `stem` column with `UNIQUE (parent_key, stem)` in D1;
  - `UNIQUE (Type, Parent, Name)` in libSQL;
  - `unique ("Type", "Path")` in PostgREST, plus the generated `"ParentType"` column and its foreign
    key;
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
