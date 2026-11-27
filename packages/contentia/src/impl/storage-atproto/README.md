# AT Protocol

`contentia/storage/atproto` is a `StorageRepository` on an [AT Protocol](https://atproto.com/) repo:
the DID-identified record store a PDS (Personal Data Server) hosts for each account. It works
against Bluesky's hosted PDS, a self-hosted `pds`, or any other AT Protocol host, and only needs
`fetch`, so it runs on Node, Bun, Deno, Cloudflare Workers and in the browser.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { AtprotoDataSource, AtprotoStorageRepository } from 'contentia/storage/atproto';

// Get a session JWT from /xrpc/com.atproto.server.createSession first.
const dataSource = new AtprotoDataSource({
  pdsUrl: 'https://bsky.social', // or your self-hosted PDS
  repo: 'did:plc:abc123…',
  auth: {
    accessJwt: process.env.ATPROTO_ACCESS_JWT!,
    // …or:
    tokenProvider: async () => refreshSession(),
  },
});

const repo = new AtprotoStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ key: 'notes/hello', content: { body: 'hi' } });
await repo.removeAtoms(['notes/hello']).collect();
```

### `AtprotoDataSource` options

| Option               | Required | Default               | Description                                                                              |
| -------------------- | -------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `auth.accessJwt`     | one of   | —                     | The `accessJwt` from `com.atproto.server.createSession`, sent as a Bearer token.         |
| `auth.tokenProvider` | one of   | —                     | Called before every request; overrides `accessJwt`. Refreshing the session is up to you. |
| `repo`               | yes      | —                     | DID of the repo to read from and write to (`did:plc:…` or `did:web:…`).                  |
| `pdsUrl`             | no       | `https://bsky.social` | PDS base URL.                                                                            |
| `fetch`              | no       | `globalThis.fetch`    | Custom `fetch`, for tests and non-standard runtimes.                                     |

### `AtprotoStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | An `AtprotoDataSource`.                                                              |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.  |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other extension is determined.                |
| `fileCollection`       | no       | `dev.contentia.file`                                                                             | Collection NSID for object records.                                                  |
| `folderCollection`     | no       | `dev.contentia.folder`                                                                           | Collection NSID for folder records.                                                  |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## Record shape

```json
// File: key = "notes/hello"
{
  "uri": "at://did:plc:abc/dev.contentia.file/notes:hello.md",
  "cid": "bafyrei…",
  "value": {
    "$type":     "dev.contentia.file",
    "path":      "notes/hello",
    "parent":    "notes",
    "name":      "hello",
    "extension": "md",
    "content":   "...",
    "createdAt": "2026-…",
    "updatedAt": "2026-…"
  }
}

// Folder: key = "notes"
{
  "uri": "at://did:plc:abc/dev.contentia.folder/notes",
  "cid": "bafyrei…",
  "value": {
    "$type":  "dev.contentia.folder",
    "path":   "notes",
    "parent": "",
    "name":   "notes",
    "createdAt": "2026-…",
    "updatedAt": "2026-…"
  }
}
```

`content` is the serialized file body as a string. Every record has a CID, a hash of its encoded
contents that changes on every write; it is returned as `metadata.revisionId`.

## Path ↔ rkey encoding

Record keys (rkeys) must match `^[a-zA-Z0-9_~.:-]{1,512}$`, so `/` is not allowed. The repository
uses `:` as the path delimiter instead:

- Contentia key `notes/hello` → rkey `notes:hello`
- Contentia key `a/b/c` → rkey `a:b:c`

Keys must therefore not contain `:`, and characters outside the rkey alphabet are rejected by the
PDS. The exported `pathToRkey()` and `rkeyToPath()` do the conversion for code that reads the
records directly.

## Operation mapping

| Contentia operation         | AT Protocol call(s)                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getObject(key)`            | One `getRecord` per registered extension, in parallel.                                                                                                                                                             |
| `createObject(key, …)`      | `getRecord` probes, then `createRecord`.                                                                                                                                                                           |
| `updateObject(key, …)`      | `getRecord` probes, then `putRecord` with `swapRecord` set to the CID it read.                                                                                                                                     |
| `createOrUpdateObject`      | `getRecord` probes, then `putRecord` without `swapRecord`.                                                                                                                                                         |
| `createFolder(key)`         | `getRecord` on the folder collection, then `putRecord` if it is missing.                                                                                                                                           |
| `removeAtoms([k₁…kₙ])`      | Each key is resolved in turn: file probes, then, on a miss, a folder `getRecord` and a `listRecords` probe for children. Then **one `applyWrites`** with a `#delete` action for every file and empty folder found. |
| `listAtomSummaries(folder)` | Two `listRecords` calls per folder level, one per collection, bounded by `rkeyStart`/`rkeyEnd`.                                                                                                                    |
| `getCapabilities()`         | No I/O.                                                                                                                                                                                                            |

`applyWrites` commits the whole batch or none of it. A non-empty folder is not deleted and is
reported as a recoverable `ForbiddenError`; a key that is neither a file nor a folder is reported as
a recoverable `NotFoundError`.

## rkey range scans

`listRecords` takes `rkeyStart` and `rkeyEnd`, and the repository uses them to scan one folder:

```
rkeyStart = 'notes:'
rkeyEnd   = 'notes;'   // `;` is the next ASCII character after `:`
```

The direct children are then picked out by each record's `parent` field. Folders that have no folder
record of their own appear as soon as a file exists under them.

## Caveats

- **Records are public.** Anything in an AT Protocol repo can be read by anyone who can reach the
  PDS.
- **Unknown lexicons.** `dev.contentia.*` is not a published lexicon, so the PDS stores these
  records without validating them against a schema.
- **Concurrency.** Only `updateObject` sends `swapRecord`; `createOrUpdateObject` is last write
  wins. A swap that loses the race is rejected by the PDS (`InvalidSwap`) and currently surfaces as
  an `InternalError`.
- **Listing size.** Each folder level reads one `listRecords` page of up to 100 records per
  collection; further pages are not fetched. Pagination is in-memory offset/page slicing over that
  result. Cursor pagination and `subscribeChanges` are not supported.
- **Errors.** HTTP 401 → `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 409
  or `RecordAlreadyExists` → `EntryAlreadyExistsError`, 429 → `TooManyRequestsError`, 5xx →
  `ServiceUnavailableError`, anything else → `InternalError`.
