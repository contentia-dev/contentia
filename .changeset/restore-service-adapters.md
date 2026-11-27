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

Service requirements, each in the adapter's README: SurrealDB 3.x, ClickHouse 24.4 or later, a
`revision` property on Gel's `ContentiaFile`, a `Revision` column in the libSQL table, the adapter's
reference functions deployed to Convex, and the `browse` ACL on the Algolia key.
