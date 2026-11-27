# Cloudflare D1

`contentia/storage/d1` is a `StorageRepository` backed by
[Cloudflare D1](https://developers.cloudflare.com/d1/) through its HTTP REST API. It runs anywhere
`fetch` runs (Node, Bun, Deno, Workers, the browser) and needs no SQLite driver.

Inside a Worker with a D1 binding you can also use [`contentia/storage/drizzle`](../storage-drizzle)
with `drizzle-orm/d1`. This adapter is for code that talks to D1 from outside Cloudflare, or that
wants no ORM.

```bash
pnpm add contentia
```

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { D1StorageRepository } from 'contentia/storage/d1';

const repo = new D1StorageRepository({
  auth: {
    apiToken: process.env.CLOUDFLARE_API_TOKEN!,
    // or: tokenProvider: () => refreshedToken(),
  },
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
  databaseId: process.env.D1_DATABASE_ID!,
  tableName: 'site_a_storage', // optional
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});
```

## Options

| Option                 | Required | Default                                | Description                                                                                   |
| ---------------------- | -------- | -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `auth`                 | yes      | —                                      | `{ apiToken }` or `{ tokenProvider }` (called before every request), plus optional `headers`. |
| `accountId`            | yes      | —                                      | Cloudflare account id.                                                                        |
| `databaseId`           | yes      | —                                      | D1 database id.                                                                               |
| `serializerRegistry`   | yes      | —                                      | Maps file extension → `StorageSerializer`.                                                    |
| `defaultFileExtension` | yes      | —                                      | Extension used for new objects when no other extension is determined.                         |
| `tableName`            | no       | `contentia_storage`                    | Must match `^[A-Za-z_][A-Za-z0-9_]*$`; the constructor throws `BadRequestError` otherwise.    |
| `determineExtension`   | no       | `defaultDetermineExtension`            | Overrides how the extension of a new object is chosen.                                        |
| `apiUrl`               | no       | `https://api.cloudflare.com/client/v4` | API base URL.                                                                                 |
| `fetch`                | no       | `globalThis.fetch`                     | Custom `fetch`, for tests and non-standard runtimes.                                          |

`D1DataSource` takes the connection options on their own, for running your own SQL against the same
database.

## Provision the schema once

The repository does not run DDL; it expects the table to exist. Create it once at deploy time with
Wrangler or the dashboard:

```bash
wrangler d1 execute my-db --remote --command "$(cat schema.sql)"
```

`schema.sql` comes from the exported `schemaDdl()` helper:

```ts
import { schemaDdl } from 'contentia/storage/d1';

console.log(schemaDdl('contentia_storage'));
// =>
//   CREATE TABLE IF NOT EXISTS "contentia_storage" (
//     parent_key TEXT NOT NULL,
//     name       TEXT NOT NULL,
//     type       TEXT NOT NULL CHECK (type IN ('file', 'folder')),
//     extension  TEXT,
//     content    TEXT,
//     created_at TEXT NOT NULL,
//     updated_at TEXT NOT NULL,
//     etag       TEXT NOT NULL,
//     PRIMARY KEY (parent_key, name)
//   )
```

## How operations map to SQL

| Operation                    | SQL                                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | `SELECT * FROM "<t>" WHERE parent_key = '' AND name LIKE 'hello.%'` → filter to registered extensions          |
| `getFolder('notes')`         | `SELECT * FROM "<t>" WHERE parent_key = '' AND name = 'notes'`                                                 |
| `listAtomSummaries('notes')` | the `getFolder` lookup, then `SELECT * FROM "<t>" WHERE parent_key = 'notes'`                                  |
| `createObject`               | a lookup per parent folder (inserting missing ones), then `INSERT OR REPLACE INTO "<t>" (...) VALUES (?, ...)` |
| `updateObject`               | `INSERT OR REPLACE INTO "<t>" (...) VALUES (?, ...)`                                                           |
| `removeAtoms` (file)         | `DELETE FROM "<t>" WHERE parent_key = ? AND name = ?`                                                          |
| `removeAtoms` (folder)       | refused if `SELECT 1 FROM "<t>" WHERE parent_key = ? LIMIT 1` finds any row                                    |

`getObject` resolves the extension with a single `LIKE` query instead of probing each registered
serializer extension separately: it receives every row whose name starts with `hello.` and returns
the first whose extension is registered. That is one round-trip whatever the registry size.

## Trade-offs

- **You provision the table.** No schema check on first use, which saves a round-trip per startup
  and leaves migrations to you.
- **One table per repository instance.** Pass `tableName` per tenant for multi-tenant deployments.
  D1 does not accept identifiers as bound parameters, so the validated name is interpolated.
- **Folders are rows.** `createObject` and `createFolder` write a `folder` row for every missing
  parent. Listing a folder that has no row returns `total: 0` with a recoverable `NotFoundError`.
- **`metadata.revisionId`** is an opaque per-write `etag` (a UUID). Updates are not conditional: the
  repository does not send the etag back for `If-Match`-style checks.
- **Text content only.** Content is stored in one `TEXT` column, produced by the registered
  serializer. Use the `json` serializer for structured content.
- **2 MB per row**, D1's limit. Fine for content; put large binaries in R2.
- **Basenames up to 48 bytes.** D1 rejects `LIKE` patterns longer than 50 bytes, and the lookup
  pattern is `<name>.%`.

## Errors

| Cause                      | Contentia error                             |
| -------------------------- | ------------------------------------------- |
| HTTP 401                   | `AuthenticationError`                       |
| HTTP 403                   | `ForbiddenError`                            |
| HTTP 404                   | `NotFoundError`                             |
| HTTP 429                   | `TooManyRequestsError`                      |
| HTTP 5xx, network failure  | `ServiceUnavailableError`                   |
| SQL-level `success: false` | `InternalError` (with the upstream message) |
| any other HTTP status      | `InternalError`                             |
