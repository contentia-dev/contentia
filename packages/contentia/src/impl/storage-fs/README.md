# `contentia/storage/fs`

A `StorageRepository` implementation backed by the local (or server) filesystem via Node's
`fs/promises`. Objects are stored as files, folders as directories, and empty folders as `.keep`
markers — the same simulated-hierarchy convention used by every other `StorageRepository`
implementation in this package.

## Why filesystem storage?

It's the simplest possible backend: no external service, no credentials, just files on disk. Good
fit for local development, CLIs (`contentia local serve` uses it), self-hosted deployments that
already have a persistent volume, and as a real, non-mocked backend for tests. It also has the
richest capability set of any implementation here — it's the only backend with live filesystem
change notifications (`subscribeChanges`, via `fs.watch`).

## Usage

```ts
import { jsonSerializer } from 'contentia/serializers/json';
import { FileSystemStorageRepository } from 'contentia/storage/fs';

const repo = new FileSystemStorageRepository(
  '/path/to/content', // root directory — every key is resolved relative to this
  { json: jsonSerializer }, // serializerRegistry
  'json', // defaultFileExtension
);

const post = await repo.getObject('posts/hello-world');
```

### Constructor parameters

`FileSystemStorageRepository` takes positional constructor arguments (not an options object):

| Parameter              | Position | Required | Default                                                                                                         | Description                                                                                                                         |
| ---------------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `rootDirectory`        | 1st      | yes      | —                                                                                                               | Absolute (or process-relative) directory every key resolves under. Created lazily by write operations; never deleted by this class. |
| `serializerRegistry`   | 2nd      | yes      | —                                                                                                               | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                                                 |
| `defaultFileExtension` | 3rd      | yes      | —                                                                                                               | Extension used for newly created objects when no other extension is determined. A leading `.` is stripped if present.               |
| `ignoreList`           | 4th      | no       | `['**/.keep', '**/.gitkeep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings and from `subscribeChanges` notifications.      |
| `determineExtension`   | 5th      | no       | `defaultDetermineExtension`                                                                                     | Callback overriding how the on-write extension is chosen. Same contract as the other repositories' `determineExtension`.            |

## Behaviour notes

- **Folder simulation.** Directories map to folders one-to-one; an empty directory is represented on
  disk by a `.keep` file so it survives round-trips through backends that can't store empty
  directories natively.
- **Extension handling.** Keys never carry a file extension in the public API —
  `getObject('posts/a')` resolves whichever registered extension exists on disk (`posts/a.json`,
  `posts/a.md`, …). `createObject` fails with `EntryAlreadyExistsError` if an object already exists
  under any registered extension.
- **Deletes.** `removeAtoms` resolves each key to its on-disk path (trying each registered extension
  in turn) before deleting, so `releases/v1.2-notes` isn't misparsed as having a `.2-notes`
  extension. Files go to the OS trash, or are deleted when no trash is available. Only empty folders
  are removed; a folder with anything in it is skipped with a recoverable `ForbiddenError`.
- **Live change notifications.** `subscribeChanges` lazily starts a single recursive `fs.watch` on
  `rootDirectory`, shared by all subscribers. Emissions are debounced (50ms) and coalesced by key,
  so a burst of writes to one file yields a single change event; a rename surfaces as a delete of
  the old key plus an add of the new key. The watch handle is closed once the last subscriber
  unsubscribes.
- **Capabilities.** `getCapabilities()` reports pagination as in-memory offset/page slicing (no
  cursor support) and `changes.subscription: true` with no sync token or change feed.
- **Listings on missing folders differ by method.** On a `folderKey` that doesn't exist on disk,
  both `listAtoms` and `listAtomSummaries` return `total: 0` with no data, but only `listAtoms` also
  emits a `recoverableError` (`NotFoundError`). `listAtomSummaries` stays silent on purpose
  (LCMS-809): it backs the assets/media browser, and a brand-new deployment's not-yet-created upload
  folder isn't a warning-worthy condition — every fresh install would otherwise log a spurious
  "recoverable warning" on first admin visit. `listAtoms`'s warning matches GitLab, Bitbucket,
  WebDAV, `storage-r2`/`storage-s3`, `storage-web`, and `storage-web-fs`; the silent
  `listAtomSummaries` matches `contentia/storage-github`, `storage-drizzle`, and
  `storage-github-cdn` (which are silent on both methods). See LCMS-1004.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value                                                             | Why                                                                                                                                                                                                                                                  |
| ------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` with one registered extension, otherwise `best-effort` | `createObject` opens the file with the exclusive-create flag (`wx`), so of two racing creates of the same file, one fails. A key can be stored under any registered extension, and two creates that pick different extensions write different files. |
| `ifVersion`  | `best-effort`                                                     | `metadata.revisionId` is a SHA-256 of the file. `updateObject` compares it with the file on disk right before writing, but the filesystem has no compare-and-swap, so a write between the two steps goes undetected.                                 |
| `ifEmpty`    | `enforced`                                                        | `removeAtoms` deletes a folder with `rmdir`, which fails on a non-empty directory. Files the ignore list hides (`.keep`, `.DS_Store`, ...) don't count as content and are deleted with the folder.                                                   |

The declaration assumes a local file system. Node's `fs` docs note that the exclusive-create flag
might not work on a network file system; on one that ignores it, `ifAbsent` is only best-effort.

## Testing

`packages/contentia/src/impl/storage-fs/testing/index.ts` exports `storagefsContractCase`, a
`StorageContractCase` that backs a real `FileSystemStorageRepository` with a fresh OS tmp directory
(`fs.mkdtemp`) — see the [storage testkit convention](./testing/README.md) for how to write your
own.
