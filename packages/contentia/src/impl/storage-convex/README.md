# Convex

`contentia/storage/convex` is a `StorageRepository` on a [Convex](https://convex.dev) deployment. It
calls a fixed set of Convex query and mutation functions over Convex's HTTP API with `fetch`, so it
runs anywhere `fetch` does. You deploy those functions to your Convex project; a reference module is
below.

```bash
pnpm add contentia
```

## How it works

Convex has no query language on the wire: queries and mutations are TypeScript functions in your
Convex project, invoked by name. Every repository call is a POST to `/api/query` or `/api/mutation`
on your deployment URL (`https://<deployment>.convex.cloud`) with a body like:

```json
{ "path": "contentia:getFile", "args": { "parent": "notes", "name": "hello" }, "format": "json" }
```

Convex answers HTTP 200 with `{ "status": "success", "value": … }`, or HTTP 560 with
`{ "status": "error", "errorMessage": …, "errorData": … }` when the function throws, and the data
source unwraps that envelope. Each mutation runs as one Convex transaction, so the reference
functions check and write in one step: `createFile` refuses a taken key, `updateFile` a stale
revision, `removeFolder` a folder with something in it, and `removeFiles` deletes a whole batch
atomically. See [Concurrent writes](#concurrent-writes).

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { ConvexDataSource, ConvexStorageRepository } from 'contentia/storage/convex';

const dataSource = new ConvexDataSource({
  url: 'https://my-app.convex.cloud',
  auth: { accessToken: process.env.CONVEX_AUTH_TOKEN }, // optional
});

const repo = new ConvexStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createFolder({ type: 'folder', key: 'notes' });
await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `ConvexDataSource` options

| Option  | Required | Description                                                                                                |
| ------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `url`   | yes      | The deployment URL, e.g. `https://my-app.convex.cloud`. A trailing slash is stripped.                      |
| `auth`  | no       | `{ accessToken }` or `{ tokenProvider }` (called before every request), sent as `Authorization: Bearer …`. |
| `fetch` | no       | Custom `fetch`, for tests and non-standard runtimes. Defaults to `globalThis.fetch`.                       |

### `ConvexStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                              |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `dataSource`           | yes      | —                                                                                                | A `ConvexDataSource` for your deployment.                                                |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.      |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                    |
| `functions`            | no       | `contentia:<name>`                                                                               | Override the Convex function paths, see [Custom function paths](#custom-function-paths). |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings.     |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                                   |

## Required Convex functions

Copy this reference module into `convex/contentia.ts`:

```ts
// convex/contentia.ts
import { ConvexError, v } from 'convex/values';
import { mutation, query } from './_generated/server';

const fileShape = {
  path: v.string(),
  parent: v.string(),
  name: v.string(),
  extension: v.string(),
  content: v.string(),
  createdAt: v.string(),
  updatedAt: v.string(),
};
const folderShape = {
  path: v.string(),
  parent: v.string(),
  name: v.string(),
  createdAt: v.string(),
  updatedAt: v.string(),
};

// The repository reads `code` from the error data; production deployments redact the message.
const fail = (code: 'entry_already_exists' | 'not_found' | 'version_mismatch') =>
  new ConvexError({ code });

export const getFile = query({
  args: { parent: v.string(), name: v.string() },
  handler: async (ctx, { parent, name }) => {
    return await ctx.db
      .query('contentia_files')
      .withIndex('by_parent_name', q => q.eq('parent', parent).eq('name', name))
      .first();
  },
});

export const getFolder = query({
  args: { path: v.string() },
  handler: async (ctx, { path }) => {
    return await ctx.db
      .query('contentia_folders')
      .withIndex('by_path', q => q.eq('path', path))
      .first();
  },
});

export const listChildren = query({
  args: { parent: v.string() },
  handler: async (ctx, { parent }) => {
    const files = await ctx.db.query('contentia_files')
      .withIndex('by_parent', q => q.eq('parent', parent)).collect();
    const folders = await ctx.db.query('contentia_folders')
      .withIndex('by_parent', q => q.eq('parent', parent)).collect();
    return [
      ...files.map(f => ({
        _id: f._id,
        type: 'file',
        path: f.path,
        parent: f.parent,
        name: f.name,
        extension: f.extension,
      })),
      ...folders.map(f => ({
        _id: f._id,
        type: 'folder',
        path: f.path,
        parent: f.parent,
        name: f.name,
      })),
    ];
  },
});

export const hasDescendants = query({
  args: { parent: v.string() },
  handler: async (ctx, { parent }) => {
    const f = await ctx.db.query('contentia_files')
      .withIndex('by_parent', q => q.eq('parent', parent)).first();
    if (f) return true;
    const d = await ctx.db.query('contentia_folders')
      .withIndex('by_parent', q => q.eq('parent', parent)).first();
    return d !== null;
  },
});

export const createFile = mutation({
  args: fileShape,
  handler: async (ctx, args) => {
    // The key is `(parent, name)`: a file under another extension takes it too.
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_parent_name', q => q.eq('parent', args.parent).eq('name', args.name)).first();
    if (existing) throw fail('entry_already_exists');
    return await ctx.db.insert('contentia_files', { ...args, revision: 1 });
  },
});

export const updateFile = mutation({
  args: {
    path: v.string(),
    content: v.string(),
    updatedAt: v.string(),
    expectedRevision: v.optional(v.number()),
  },
  handler: async (ctx, { path, content, updatedAt, expectedRevision }) => {
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_path', q => q.eq('path', path)).first();
    if (!existing) throw fail('not_found');
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw fail('version_mismatch');
    }
    await ctx.db.patch(existing._id, { content, updatedAt, revision: existing.revision + 1 });
    return await ctx.db.get(existing._id);
  },
});

export const upsertFile = mutation({
  args: fileShape,
  handler: async (ctx, args) => {
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_path', q => q.eq('path', args.path)).first();
    if (existing) {
      await ctx.db.patch(existing._id, {
        content: args.content,
        updatedAt: args.updatedAt,
        revision: existing.revision + 1,
      });
      return await ctx.db.get(existing._id);
    }
    return await ctx.db.insert('contentia_files', { ...args, revision: 1 });
  },
});

export const upsertFolder = mutation({
  args: folderShape,
  handler: async (ctx, args) => {
    const existing = await ctx.db.query('contentia_folders')
      .withIndex('by_path', q => q.eq('path', args.path)).first();
    if (existing) return existing;
    return await ctx.db.insert('contentia_folders', args);
  },
});

export const removeFiles = mutation({
  args: { paths: v.array(v.string()) },
  handler: async (ctx, { paths }) => {
    const removed: string[] = [];
    const missing: string[] = [];
    for (const path of paths) {
      const existing = await ctx.db.query('contentia_files')
        .withIndex('by_path', q => q.eq('path', path)).first();
      if (existing) {
        await ctx.db.delete(existing._id);
        removed.push(path);
      } else {
        missing.push(path);
      }
    }
    return { removed, missing };
  },
});

export const removeFolder = mutation({
  args: { path: v.string() },
  handler: async (ctx, { path }) => {
    const existing = await ctx.db.query('contentia_folders')
      .withIndex('by_path', q => q.eq('path', path)).first();
    if (!existing) return 'missing';
    const file = await ctx.db.query('contentia_files')
      .withIndex('by_parent', q => q.eq('parent', path)).first();
    const folder = await ctx.db.query('contentia_folders')
      .withIndex('by_parent', q => q.eq('parent', path)).first();
    if (file || folder) return 'not_empty';
    await ctx.db.delete(existing._id);
    return 'removed';
  },
});
```

Schema (`convex/schema.ts`):

```ts
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

export default defineSchema({
  contentia_files: defineTable({
    path: v.string(),
    parent: v.string(),
    name: v.string(),
    extension: v.string(),
    content: v.string(),
    revision: v.number(),
    createdAt: v.string(),
    updatedAt: v.string(),
  })
    .index('by_path', ['path'])
    .index('by_parent', ['parent'])
    .index('by_parent_name', ['parent', 'name']),

  contentia_folders: defineTable({
    path: v.string(),
    parent: v.string(),
    name: v.string(),
    createdAt: v.string(),
    updatedAt: v.string(),
  })
    .index('by_path', ['path'])
    .index('by_parent', ['parent']),
});
```

Deploy with `npx convex deploy`.

A file row stores the extension-free key as `parent` + `name`, the serialized content as a string,
`path` as `<key>.<extension>`, and `revision` as a write counter. The function names are
configurable; the arguments, return values and `ConvexError` codes are fixed.

## Concurrent writes

Convex mutations are serializable transactions: when two conflict, Convex re-runs one against the
other's result. The reference functions do their check and their write in the same mutation, so
every precondition holds against concurrent writers.

| Precondition | Value      | How                                                                                                                                                       |
| ------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | `createFile` looks the key up with `by_parent_name` and throws `entry_already_exists` when a file has it, under any extension: `EntryAlreadyExistsError`. |
| `ifVersion`  | `enforced` | `updateFile` compares `expectedRevision` with the row's `revision` and throws `version_mismatch` when they differ: `VersionMismatchError`.                |
| `ifEmpty`    | `enforced` | `removeFolder` looks for a child with `by_parent` and returns `not_empty` when it finds one; `removeAtoms` skips the folder with a `ForbiddenError`.      |

These guarantees hold for the reference module. Functions of your own under `functions` must check
and write in the same mutation to keep them.

## Custom function paths

If the reference module doesn't fit your project layout, override any of the ten function paths
(`getFile`, `getFolder`, `listChildren`, `hasDescendants`, `createFile`, `updateFile`, `upsertFile`,
`upsertFolder`, `removeFiles`, `removeFolder`):

```ts
new ConvexStorageRepository({
  dataSource,
  serializerRegistry,
  defaultFileExtension: 'md',
  functions: {
    getFile: 'cms/files:get', // module: cms/files, function: get
    createFile: 'cms/files:create',
  },
});
```

## Operation mapping

| Contentia operation         | Convex calls                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | `getFile`                                                                                                                                                  |
| `getFolder(key)`            | `getFolder`, then `hasDescendants` if there is no folder row. The root `''` calls `hasDescendants` only.                                                   |
| `getAtom(key)`              | `getFile`, then `getFolder(key)` if there is no file.                                                                                                      |
| `createObject`              | `getFile` (existence check), `upsertFolder` per folder above the key, `createFile`, then `getFile`.                                                        |
| `updateObject`              | `getFile`, `updateFile` (with `expectedRevision` when a `revisionId` is passed), then `getFile`.                                                           |
| `createOrUpdateObject`      | `getFile`, `upsertFolder` per folder above the key, `upsertFile`, then `getFile`.                                                                          |
| `createFolder(key)`         | `upsertFolder` for the folder and each folder above it, then `getFolder`. The root `''` calls `hasDescendants`.                                            |
| `removeAtoms([k₁…kₙ])`      | `getFile` per key (plus `getFolder` and `hasDescendants` for keys that aren't files), one `removeFiles` for all file paths, one `removeFolder` per folder. |
| `listAtomSummaries(folder)` | `listChildren` per folder level.                                                                                                                           |
| `listAtoms(folder)`         | `listChildren`, then `getFile` or `getFolder` per item.                                                                                                    |

## Behaviour notes

- **Folders.** Writing an object upserts a folder row for every folder above it, so
  `createObject('a/b/c')` makes `a` and `a/b` show up in listings. `createFolder` does the same for
  the folder and the folders above it. `getFolder` also succeeds for a folder with no row while
  something sits directly inside it.
- **The root folder.** `getFolder('')` and `createFolder('')` only check `hasDescendants`, and fail
  with `NotFoundError` on an empty deployment. Create a non-root folder first.
- **Deletes.** `removeAtoms` resolves every key before it deletes anything, and a failed lookup
  fails the whole call. Only the paths `removeFiles` reports in `removed` count as removed; the rest
  are skipped with a recoverable `NotFoundError`. `removeFolder` deletes a folder row only when
  nothing sits in it; a folder with something in it, with or without a row, is skipped with a
  recoverable `ForbiddenError`. A malformed report from either mutation fails the call with
  `InternalError`.
- **`revisionId`** is the row's `revision` as a string: 1 on insert, plus 1 on every update. Pass it
  back as `metadata.revisionId` to `updateObject` and the repository sends it as `expectedRevision`,
  which `updateFile` compares inside its transaction: if the row changed in the meantime, the update
  fails with `VersionMismatchError`. Without a `revisionId` the last writer wins.
- **Errors.** A function that throws `ConvexError({ code })` maps by that code:
  `entry_already_exists` → `EntryAlreadyExistsError`, `not_found` → `NotFoundError`,
  `version_mismatch` → `VersionMismatchError`. Any other function error, including a plain `Error`
  or a failed argument validation, is `InternalError`; the message is never inspected, because
  production deployments redact it. A request that never reached a function maps by HTTP status: 401
  → `AuthenticationError`, 403 → `ForbiddenError`, 404 (a wrong deployment URL) → `InternalError`,
  429 → `TooManyRequestsError`, 5xx or an unreachable deployment → `ServiceUnavailableError`,
  anything else → `InternalError`. An unreadable response is `InternalError`. A lookup that fails
  never reads as "not found".
- **Document size.** Convex limits a document to 1 MiB. Store larger payloads in Convex File Storage
  and keep a reference in the content.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `listChildren` result.
  Cursor pagination and `subscribeChanges` are not supported; Convex's reactive subscriptions run
  over WebSocket, and this adapter only uses HTTP.
