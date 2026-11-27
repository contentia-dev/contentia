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
Convex project, invoked by name. Every repository call is a `POST /api/query` or `POST
/api/mutation`
to your deployment URL (`https://<deployment>.convex.cloud`) with a body like:

```json
{ "path": "contentia:getFile", "args": { "parent": "notes", "name": "hello" }, "format": "json" }
```

Convex answers `{ "status": "success", "value": … }` or `{ "status": "error", "errorMessage": … }`,
and the data source unwraps that envelope. Each mutation runs as one Convex transaction, so the
reference `removeFiles` deletes a whole batch atomically.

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
import { v } from 'convex/values';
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
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_path', q => q.eq('path', args.path)).first();
    if (existing) throw new Error(`Document already exists: ${args.path}`);
    return await ctx.db.insert('contentia_files', args);
  },
});

export const updateFile = mutation({
  args: { path: v.string(), content: v.string(), updatedAt: v.string() },
  handler: async (ctx, { path, content, updatedAt }) => {
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_path', q => q.eq('path', path)).first();
    if (!existing) throw new Error(`Document not found: ${path}`);
    await ctx.db.patch(existing._id, { content, updatedAt });
    return await ctx.db.get(existing._id);
  },
});

export const upsertFile = mutation({
  args: fileShape,
  handler: async (ctx, args) => {
    const existing = await ctx.db.query('contentia_files')
      .withIndex('by_path', q => q.eq('path', args.path)).first();
    if (existing) {
      await ctx.db.patch(existing._id, { content: args.content, updatedAt: args.updatedAt });
      return await ctx.db.get(existing._id);
    }
    return await ctx.db.insert('contentia_files', args);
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
    const removed: string[] = [];
    const missing: string[] = [];
    const existing = await ctx.db.query('contentia_folders')
      .withIndex('by_path', q => q.eq('path', path)).first();
    if (existing) {
      await ctx.db.delete(existing._id);
      removed.push(path);
    } else {
      missing.push(path);
    }
    return { removed, missing };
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
and `path` as `<key>.<extension>`. The function names are configurable; the argument and return
shapes are fixed.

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

| Contentia operation         | Convex calls                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | `getFile`                                                                                                                             |
| `getFolder(key)`            | `getFolder`, then `hasDescendants` if there is no folder row. The root `''` calls `hasDescendants` only.                              |
| `getAtom(key)`              | `getFile`, then `getFolder(key)` if there is no file.                                                                                 |
| `createObject`              | `getFile` (existence check), `createFile`, then `getFile` to read the result back.                                                    |
| `updateObject`              | `getFile`, `updateFile`, then `getFile`.                                                                                              |
| `createOrUpdateObject`      | `getFile`, `upsertFile`, then `getFile`.                                                                                              |
| `createFolder(key)`         | `upsertFolder`, then `getFolder`. The root `''` calls `hasDescendants` only.                                                          |
| `removeAtoms([k₁…kₙ])`      | `getFile` per key (plus `getFolder` for keys that aren't files), one `removeFiles` for all file paths, one `removeFolder` per folder. |
| `listAtomSummaries(folder)` | `listChildren` per folder level.                                                                                                      |
| `listAtoms(folder)`         | `listChildren`, then `getFile` or `getFolder` per item.                                                                               |

## Behaviour notes

- **Folders must be created.** Listings come from `listChildren`, which returns the rows whose
  `parent` is the folder. Creating `notes/hello` without `createFolder('notes')` first stores the
  file, but `notes` never shows up when listing `''`. `getFolder('notes')` still succeeds, because
  it falls back to `hasDescendants`.
- **The root folder.** `getFolder('')` and `createFolder('')` only check `hasDescendants`, and fail
  with `NotFoundError` on an empty deployment. Create a non-root folder first.
- **Folder deletes are not recursive.** The reference `removeFolder` deletes the folder row only and
  does not check for children. Add that check to your own mutation if you need it.
- **`revisionId`** is the row's Convex `_id`. It stays the same across updates, so it identifies a
  row, not a version.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 429 →
  `TooManyRequestsError`, 5xx or an unreachable deployment → `ServiceUnavailableError`. An error
  envelope maps by its message: `already exists`, `unique constraint` or `duplicate` →
  `EntryAlreadyExistsError`, `not found` or `missing` → `NotFoundError`, anything else →
  `InternalError`. Keep those words in the errors your own functions throw.
- **Document size.** Convex limits a document to 1 MiB. Store larger payloads in Convex File Storage
  and keep a reference in the content.
- **Capabilities.** Pagination is in-memory offset/page slicing over the `listChildren` result.
  Cursor pagination and `subscribeChanges` are not supported; Convex's reactive subscriptions run
  over WebSocket, and this adapter only uses HTTP.
