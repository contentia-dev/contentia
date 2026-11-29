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
  "uri": "at://did:plc:abc/dev.contentia.file/notes:hello",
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

A file's rkey has no extension; the record value's `extension` field says which serializer reads it.
So a key is one record, whatever its extension.

Keys must therefore not contain `:`, and characters outside the rkey alphabet are rejected by the
PDS. The exported `pathToRkey()` and `rkeyToPath()` do the conversion for code that reads the
records directly.

## Operation mapping

| Contentia operation         | AT Protocol call(s)                                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getObject(key)`            | One `getRecord`.                                                                                                                                                                                                                                     |
| `createObject(key, …)`      | `getRecord`, then `putRecord` with `swapRecord: null`, which only writes if the rkey is still free.                                                                                                                                                  |
| `updateObject(key, …)`      | `getRecord`, then `putRecord` with `swapRecord` set to the CID it read.                                                                                                                                                                              |
| `createOrUpdateObject`      | `getRecord`, then `putRecord` without `swapRecord`.                                                                                                                                                                                                  |
| `createFolder(key)`         | `getRecord` on the folder collection, then `putRecord` if it is missing.                                                                                                                                                                             |
| `getFolder(key)`            | `getRecord` on the folder collection; on a miss, a full read of both collections to look for anything under the key.                                                                                                                                 |
| `removeAtoms([k₁…kₙ])`      | Each key is resolved in turn: a file `getRecord`, then, on a miss, `getLatestCommit` (once), a folder `getRecord` and (once) a full read of both collections to check for children. Then **one `applyWrites`** deleting every file and empty folder. |
| `listAtomSummaries(folder)` | A full read of both collections, then the tree is built in memory.                                                                                                                                                                                   |
| `listAtoms(folder)`         | The same read; objects are built from the records it returned, with no further requests.                                                                                                                                                             |
| `getCapabilities()`         | No I/O.                                                                                                                                                                                                                                              |

`applyWrites` commits the whole batch or none of it. A non-empty folder (one with files or
sub-folders under it) is not deleted and is reported as a recoverable `ForbiddenError`; a key that
is neither a file nor a folder is reported as a recoverable `NotFoundError`.

## Listings

`com.atproto.repo.listRecords` takes only `collection`, `limit` (at most 100), `cursor` and
`reverse`; it has no key-range filter. A "full read" is therefore `listRecords` on each collection,
100 records at a time, following `cursor` until the PDS returns an empty page. The repository picks
out a folder's direct children by each record's `path`. A folder with no folder record of its own
appears as soon as anything exists under it. Listing a folder that doesn't exist completes empty,
with no warning.

The cost of a listing grows with the size of the whole repo, not of the folder.

## Concurrent writes

`getCapabilities().writePreconditions` declares all three preconditions `enforced`. The PDS checks
each one inside the commit it writes:

| Precondition | Value      | How                                                                                                                                                                                                   |
| ------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | `createObject` writes with `swapRecord: null`, so the PDS only writes if the rkey is free. The rkey has no extension, so a racing create under another extension loses too.                           |
| `ifVersion`  | `enforced` | `updateObject` writes with `swapRecord` set to the CID it read, after checking a `metadata.revisionId` you pass against that CID.                                                                     |
| `ifEmpty`    | `enforced` | `removeAtoms` reads the repo's commit before it checks a folder for children, and deletes the folder in an `applyWrites` with that commit as `swapCommit`. Any write to the repo in between fails it. |

A lost swap comes back as `InvalidSwap`: `createObject` then fails with `EntryAlreadyExistsError`
and `updateObject` with `VersionMismatchError`. `removeAtoms` resolves its keys again and retries,
three times in all; a repo that changes before every attempt fails it with `VersionMismatchError`,
and nothing is removed. `swapCommit` covers the whole repo, so an unrelated write to it also costs a
retry. A batch that deletes only files sends no `swapCommit`. `createOrUpdateObject` is last write
wins.

## Caveats

- **Records are public.** Anything in an AT Protocol repo can be read by anyone who can reach the
  PDS.
- **Unknown lexicons.** `dev.contentia.*` is not a published lexicon, so the PDS stores these
  records without validating them against a schema.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full read. Cursor
  pagination and `subscribeChanges` are not supported.
- **Errors.** The lexicon error name wins over the status: `RecordNotFound` → `NotFoundError` (from
  `getRecord`, a miss), `InvalidSwap` → `VersionMismatchError`. Otherwise HTTP 401 →
  `AuthenticationError`, 403 → `ForbiddenError`, 404 → `NotFoundError`, 409 →
  `EntryAlreadyExistsError`, 429 → `TooManyRequestsError`, 5xx → `ServiceUnavailableError`, a body
  that isn't JSON or anything else → `InternalError`. A failed probe is never read as "not found":
  `getObject`, `createObject`, `removeAtoms` and the rest fail with the probe's error. Stored
  content that doesn't parse fails `getObject` with `InvalidData`, and a record whose extension has
  no registered serializer with `UnsupportedFileTypeError`; `listAtoms` reports either as a
  recoverable warning and goes on.
