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
//     stem       TEXT,
//     type       TEXT NOT NULL CHECK (type IN ('file', 'folder')),
//     extension  TEXT,
//     content    TEXT,
//     created_at TEXT NOT NULL,
//     updated_at TEXT NOT NULL,
//     etag       TEXT NOT NULL,
//     PRIMARY KEY (parent_key, name),
//     UNIQUE (parent_key, stem)
//   )
```

`name` includes the extension for objects (`hello.md`); `stem` is the name without it (`hello`) and
`NULL` for folders. `UNIQUE (parent_key, stem)` allows one object per key whatever its extension,
and indexes the key lookup.

## How operations map to SQL

| Operation                    | SQL                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `getObject('hello')`         | `SELECT * FROM "<t>" WHERE parent_key = '' AND stem = 'hello'`                                                   |
| `getFolder('notes')`         | `SELECT * FROM "<t>" WHERE parent_key = '' AND name = 'notes'`                                                   |
| `listAtomSummaries('notes')` | the `getFolder` lookup, then `SELECT name, type, extension FROM "<t>" WHERE parent_key = 'notes'`                |
| `createObject`               | the lookup, then one batch: `INSERT … ON CONFLICT DO NOTHING` of every parent folder row and `INSERT INTO "<t>"` |
| `createFolder`               | one batch of `INSERT … ON CONFLICT DO NOTHING` of the folder and every folder above it                           |
| `updateObject`               | the lookup, then `UPDATE "<t>" SET content = ?, … WHERE parent_key = ? AND name = ? AND etag = ? RETURNING etag` |
| `removeAtoms` (file)         | `DELETE FROM "<t>" WHERE parent_key = ? AND name = ? RETURNING name`                                             |
| `removeAtoms` (folder)       | the same `DELETE`, plus `AND type = 'folder' AND NOT EXISTS (SELECT 1 FROM "<t>" WHERE parent_key = ?)`          |

A batch is a `{ batch: [{ sql, params }] }` body. D1 runs it as one SQL transaction: if a statement
fails, none of them is applied. `D1DataSource.batch` sends your own statements the same way. The
repository uses no `LIKE`, whose patterns D1 limits to 50 bytes.

## Trade-offs

- **You provision the table.** No schema check on first use, which saves a round-trip per startup
  and leaves migrations to you.
- **One table per repository instance.** Pass `tableName` per tenant for multi-tenant deployments.
  D1 does not accept identifiers as bound parameters, so the validated name is interpolated.
- **Folders are rows.** `createObject` and `createFolder` write a `folder` row for every missing
  parent, keeping the ones that exist, in the same batch as the object. If the object insert fails,
  the folder rows are rolled back with it. Listing a folder that has no row returns `total: 0` with
  a recoverable `NotFoundError`.
- **`metadata.revisionId`** is an opaque per-write `etag` (a UUID). Every `UPDATE` is conditional on
  the etag it read. Pass `metadata.revisionId` to `updateObject` and a stale one fails with
  `VersionMismatchError`; without it, an update that races another write is applied on top of it.
- **Deletes** run one statement per key, objects first and then folders deepest first, so a folder
  can be removed together with everything in it. A folder that still has children is skipped with a
  recoverable `ForbiddenError`; a key that is missing, or gone by the time of its `DELETE`, with a
  recoverable `NotFoundError`. Each key's outcome comes from the `DELETE … RETURNING` rows, not from
  `meta.changes`.
- **Text content only.** Content is stored in one `TEXT` column, produced by the registered
  serializer. Use the `json` serializer for structured content.
- **2 MB per row**, D1's limit. Fine for content; put large binaries in R2. Listings don't read
  `content`, which keeps them far from D1's 50 MB result limit.

## Concurrent writes

`getCapabilities().writePreconditions` declares all three preconditions `enforced`. Each check is
part of the statement that writes, and D1 runs those one at a time on the primary database: a query
over the REST API never goes to a read replica, which only the Workers Sessions API uses.

| Precondition | Value      | Why                                                                                                                                                                                                                                                    |
| ------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ifAbsent`   | `enforced` | The object `INSERT` fails on `UNIQUE (parent_key, stem)`, whatever the extension, with `EntryAlreadyExistsError`. Its folder rows are in the same batch and are rolled back with it.                                                                   |
| `ifVersion`  | `enforced` | The `UPDATE` carries `AND etag = ?`. A write that landed after the read leaves it matching no row, and with `metadata.revisionId` it fails with `VersionMismatchError`.                                                                                |
| `ifEmpty`    | `enforced` | The folder `DELETE` carries `AND NOT EXISTS (SELECT 1 … WHERE parent_key = ?)`, and every object is inserted in one batch with its folder rows. A child created at the same time either lands first, and the folder is kept, or re-creates the folder. |

## Errors

| Cause                                                  | Contentia error                             |
| ------------------------------------------------------ | ------------------------------------------- |
| HTTP 401                                               | `AuthenticationError`                       |
| HTTP 403                                               | `ForbiddenError`                            |
| HTTP 404 (no such account, database or endpoint)       | `InternalError`                             |
| HTTP 429                                               | `TooManyRequestsError`                      |
| HTTP 5xx, network failure                              | `ServiceUnavailableError`                   |
| SQL error `UNIQUE constraint failed`                   | `EntryAlreadyExistsError`                   |
| any other SQL-level error (`success: false`), HTTP 400 | `InternalError` (with the upstream message) |
| any other HTTP status, unreadable response body        | `InternalError`                             |

A key that doesn't exist fails with `NotFoundError`; every lookup passes any other failure on as the
error above. Stored content its serializer can't parse fails with `InvalidData`.
