# `contentia/storage/drizzle`

A `StorageRepository` implementation backed by any SQL database via
[Drizzle ORM](https://orm.drizzle.team/). The repository is database-agnostic: you supply
query-builder callbacks and it handles the Contentia storage contract. Tested with SQLite (via
`better-sqlite3` and Cloudflare D1), PostgreSQL, and MySQL.

## Usage

```ts
import { DrizzleStorageRepository } from 'contentia/storage/drizzle';
import { and, count, eq, gt, lte, sql } from 'drizzle-orm';

import { db, storageTable } from './db'; // your Drizzle db instance and table

const repo = new DrizzleStorageRepository({
  queryBuilders: {
    keyEquals: value => eq(storageTable.key, value),
    revisionEquals: value => eq(storageTable.revision, value),
    // Escape LIKE wildcards, so the key `my_post` doesn't match `myXpost`. `!` works as the
    // escape character in SQLite, PostgreSQL and MySQL alike.
    keyStartsWith: prefix =>
      sql`${storageTable.key} LIKE ${prefix.replace(/[!%_]/g, '!$&') + '%'} ESCAPE '!'`,
    depthGt: value => gt(storageTable.depth, value),
    depthLte: value => lte(storageTable.depth, value),
    and: (...conditions) => and(...conditions),
  },
  callbacks: {
    insert: ({ values }) => db.insert(storageTable).values(values).returning(),
    update: ({ where, values }) => db.update(storageTable).set(values).where(where).returning(),
    delete: ({ where }) => db.delete(storageTable).where(where).returning(),
    select: ({ where, limit, offset }) =>
      db.select().from(storageTable).where(where).limit(limit ?? 100).offset(offset ?? 0),
    // optional — enables correct meta.total for paginated responses
    count: ({ where }) =>
      db.select({ count: count() }).from(storageTable).where(where).then(([r]) => r?.count ?? 0),
  },
});

const stream = repo.listAtoms('posts/', { depth: 1, pagination: { offset: 0, limit: 50 } });
```

## Constructor

```ts
new DrizzleStorageRepository(options: DrizzleStorageRepositoryOptions)
```

### `DrizzleStorageRepositoryOptions`

| Field           | Type                                                    | Description                                                              |
| --------------- | ------------------------------------------------------- | ------------------------------------------------------------------------ |
| `queryBuilders` | `DrizzleStorageQueryBuilders`                           | Functions that produce SQL conditions for your specific Drizzle dialect. |
| `callbacks`     | `DrizzleStorageCallbacks`                               | Async functions that execute each class of SQL statement.                |
| `logger`        | `Pick<Console, 'error' \| 'warn' \| 'info' \| 'debug'>` | Optional logger; defaults to no logging.                                 |

### `DrizzleStorageQueryBuilders`

The repository never imports Drizzle directly; instead it asks you to provide condition factories.
Return whatever your Drizzle version produces — the types are `unknown` at the boundary.

| Field            | Signature                               | Description                                                                            |
| ---------------- | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `keyEquals`      | `(value: string) => unknown`            | Exact match on the `key` column.                                                       |
| `revisionEquals` | `(value: string) => unknown`            | Exact match on the `revision` column (guards `updateObject` given a `revisionId`).     |
| `keyStartsWith`  | `(prefix: string) => unknown`           | Prefix scan on the `key` column (used for folder listings and child-existence checks). |
| `depthGt`        | `(value: number) => unknown`            | Exclusive lower bound on the `depth` column.                                           |
| `depthLte`       | `(value: number) => unknown`            | Upper bound on the `depth` column (controls recursion depth for `listAtoms`).          |
| `and`            | `(...conditions: unknown[]) => unknown` | Combines multiple conditions with logical AND.                                         |

### `DrizzleStorageCallbacks`

| Field    | Signature                                                                          | Description                                                                                                                                                                                                                                                  |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `insert` | `({ values: StorageModel }) => Promise<StorageModel[]>`                            | Insert a single row; return the inserted rows. Must reject when the key exists, which the table's unique `key` column does.                                                                                                                                  |
| `update` | `({ where: unknown, values: Partial<StorageModel> }) => Promise<StorageModel[]>`   | Update rows matching `where`; return affected rows.                                                                                                                                                                                                          |
| `delete` | `({ where: unknown }) => Promise<StorageModel[]>`                                  | Delete rows matching `where`; return deleted rows.                                                                                                                                                                                                           |
| `select` | `({ where: unknown, limit?: number, offset?: number }) => Promise<StorageModel[]>` | Query rows; apply `LIMIT`/`OFFSET` when provided.                                                                                                                                                                                                            |
| `count`  | `({ where: unknown }) => Promise<number>` _(optional)_                             | Return the total row count matching `where` (no LIMIT/OFFSET). When provided, `listAtoms` / `listAtomSummaries` populate `done.total` with the full matching count instead of the page count, enabling correct `meta.total` in JSON:API paginated responses. |

### `StorageModel`

The shape of a database row as the repository reads and writes it:

```ts
type StorageModel = {
  key: string, // slash-separated path, e.g. "posts/hello"
  type: string, // "object", or "keep-file" for a folder marker
  content: string, // JSON-serialized StorageObjectContent
  depth: number, // number of path segments; for a folder marker, the folder's
  revision: string, // opaque token, replaced on every write; exposed as metadata.revisionId
  createdAt: string, // ISO 8601
  updatedAt: string, // ISO 8601
};
```

`key` must be the table's primary key, or carry a unique constraint. For SQLite:

```ts
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const storageTable = sqliteTable('storage', {
  key: text('key').primaryKey(),
  type: text('type').notNull(),
  content: text('content').notNull(),
  depth: integer('depth').notNull(),
  revision: text('revision').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});
```

## Pagination

Both `offset`/`limit` and page-based (`page`/`perPage`) pagination styles are supported and
translated to SQL `OFFSET`/`LIMIT` by the repository. Cursor pagination is not supported.

Valid `pagination` shapes for `listAtoms` / `listAtomSummaries`:

```ts
{ offset: 0, limit: 50 }     // offset style
{ page: 1, perPage: 50 }     // page style
```

## Behaviour notes

- **Folders.** A folder is a marker row at `<folder>/.keep` (`type: 'keep-file'`). `createFolder`
  writes one for the folder and each folder above it that has none, and so does `createObject` for
  the folders above the new object. Listings return marker rows as folders. `getFolder` finds a
  folder by any row under its prefix.
- **Depth.** `depth` is the number of slash-separated path segments; a marker row stores its
  folder's depth. `listAtoms` filters rows with `baseDepth < depth <= baseDepth + options.depth`, so
  a listing returns each folder below it once and never the listed folder itself.
- **Duplicate keys.** `createObject` fails with `EntryAlreadyExistsError` if the key already exists.
  Use `createOrUpdateObject` for upsert semantics; when it loses a race to create the key, it
  updates the row instead.
- **Safe deletes.** `removeAtoms` removes an empty folder (its marker row) and refuses a folder with
  anything under it, as a recoverable `ForbiddenError`.
- **Listings on missing folders.** SQL cannot distinguish an empty folder from a missing one — both
  produce zero matching rows. `listAtoms`/`listAtomSummaries` return `total: 0` with no data and
  **no** `recoverableError` for a missing folder key. This matches `contentia/storage-github`
  behaviour but differs from GitLab, WebDAV, `web`, and `web-fs`, which surface a `NotFoundError`
  recoverableError so callers can detect stale or misspelled folder keys.
- **Content serialization.** `StorageObjectContent` is stored as a JSON string in the `content`
  column; invalid JSON on read surfaces as an `InvalidData` recoverableError.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value         | Why                                                                                                                                                                                         |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced`    | `createObject` inserts the row, and the unique `key` column makes a duplicate insert fail. A failed insert whose key exists afterwards becomes `EntryAlreadyExistsError`.                   |
| `ifVersion`  | `enforced`    | `updateObject` given `metadata.revisionId` runs `UPDATE ... WHERE key = ? AND revision = ?`, a compare-and-set in one statement. When no row matches, it fails with `VersionMismatchError`. |
| `ifEmpty`    | `best-effort` | `removeAtoms` selects the rows under a folder, then deletes its marker row, in two statements. A row inserted under the folder in between goes undetected.                                  |

## Known limitations

- **LCMS-179:** Cursor pagination is advertised as unsupported in `getCapabilities()` and is not
  implemented. Pass `offset`/`limit` or `page`/`perPage` instead.
