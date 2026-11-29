# GitHub Gist

`contentia/storage/gist` is a `StorageRepository` on a single GitHub Gist, using the GitHub REST API
over `fetch`. Each object is one file in the gist, and every write goes through `PATCH /gists/{id}`
with the file changes in one request. For a Git repository, use
[`contentia/storage/github`](../storage-github) instead.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { GistStorageRepository } from 'contentia/storage/gist';

const repo = new GistStorageRepository({
  gistId: 'abc123...', // an existing gist; create it yourself
  auth: { token: process.env.GITHUB_PAT! }, // token with the `gist` scope
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                     | Description                                                                                      |
| ---------------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------------------ |
| `gistId`               | yes      | —                           | The gist to read and write. The repository never creates one.                                    |
| `auth`                 | yes      | —                           | `{ token }` or `{ tokenProvider }` (called before every request), plus optional extra `headers`. |
| `serializerRegistry`   | yes      | —                           | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.              |
| `defaultFileExtension` | yes      | —                           | Extension used for new objects when no other extension is determined. A leading `.` is stripped. |
| `determineExtension`   | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                                           |
| `userAgent`            | no       | `'contentia'`               | `User-Agent` header. GitHub requires one on every API call.                                      |
| `apiUrl`               | no       | `https://api.github.com`    | API base URL.                                                                                    |
| `fetch`                | no       | `globalThis.fetch`          | Custom `fetch`, for tests and non-standard runtimes.                                             |

## Multi-file commits

The repository uses two endpoints: `GET /gists/{id}` and `PATCH /gists/{id}`. The PATCH body maps
filenames to new content, or to `null` to delete:

```ts
{ files: {
    "hello.md":     { content: "new content" },     // create or update
    "goodbye.md":   null,                           // delete
    "notes__a.md":  { content: "atomically with the rest" },
}}
```

All changes in one PATCH land as a single revision in the gist's history.
`removeAtoms(['a', 'b',
'c'])` resolves all three keys to filenames, then sends one PATCH with three
`null` values. Like [`contentia/storage/bitbucket`](../storage-bitbucket)'s `POST /src` and
[`contentia/storage/sanity`](../storage-sanity)'s `/mutate`, a batch either lands whole or not at
all.

## Filenames

GitHub doesn't allow `/` in gist filenames, so `/` in a key is stored as `__`:

```
storage key       on-gist filename
hello             hello.md
notes/hello       notes__hello.md
a/b/c             a__b__c.md
```

Keys that contain `__` themselves fail with `BadRequestError`, so the encoding stays unambiguous.
`encodeGistFilename` and `decodeGistFilename` are exported for working with raw filenames.

Folders are encoded prefixes. A folder exists while any file starts with its prefix, and
`createFolder` writes a `.keep` file (`notes__.keep`) so an empty folder can still be listed. GitHub
treats a blank file as missing, so the `.keep` holds a one-line placeholder. `.keep` files never
appear in listings.

## Operation cost

| Operation                                     | Round-trips                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------- |
| `getObject`, `getFolder`, `listAtomSummaries` | one `GET /gists/{id}`                                                       |
| `listAtoms`                                   | one `GET`, plus one `GET` per object listed                                 |
| `createObject`, `updateObject`                | one `GET` (find the existing extension), one `PATCH`, one `GET` (read back) |
| `createOrUpdateObject`                        | one extra `GET` on top of `createObject` / `updateObject`                   |
| `removeAtoms(keys)`                           | one `GET` (resolve every key) + one `PATCH` (delete them all)               |
| `createFolder`                                | one `PATCH` (writes a `.keep`)                                              |

GitHub returns at most 1 MB of each file in the gist response. For a file flagged `truncated`,
`getObject` also fetches its `raw_url`. That URL is on `gist.githubusercontent.com` and readable
without auth (secret gists included), so the request carries no token and none of `auth.headers`.
GitHub serves files over 10 MB only through `git clone`, so reading one fails with
`FileTooLargeError`.

## Behaviour notes

- **One gist per repository, at most 300 files.** GitHub lists at most 300 files per gist and flags
  the gist `truncated` past that. In a truncated gist, a lookup that finds nothing fails with
  `NotImplementedError` rather than `NotFoundError`, `createObject` is refused (the key may be among
  the unlisted files), `removeAtoms` skips keys it can't find with the same error, and listings
  return the listed files plus a recoverable `NotImplementedError`. Use several gists, or another
  adapter, for larger stores.
- **Revisions.** `metadata.revisionId` is the latest entry in the gist's `history`, shared by every
  file in the gist. Pass it back on `updateObject` and the update fails with `VersionMismatchError`
  if the gist has moved on, including when a different file changed.
- **Blank content.** GitHub treats a file with empty or whitespace-only content as missing (an
  update to blank deletes the file), so `createObject` and `updateObject` refuse content that
  serializes to blank with `BadRequestError`.
- **Timestamps** are the gist's `created_at` and `updated_at`, shared by every file in it.
- **Visibility.** The repository never changes a gist's visibility. Public gists are world-readable,
  and secret gists are unlisted but readable by anyone with the URL, so treat both as public.
- **Deletes.** `removeAtoms` refuses to delete a folder that holds anything besides its own `.keep`
  (a subfolder counts), reporting it as a recoverable `ForbiddenError`. Missing keys are reported as
  skipped with a recoverable `NotFoundError`.
- **Missing folders.** Listing a folder with nothing under it returns `total: 0` with a recoverable
  `NotFoundError`.
- **Stored content.** A file whose content doesn't parse with its extension's serializer fails
  `getObject` with `InvalidData`.
- **Capabilities.** Pagination is in-memory offset/page slicing over the gist's file map. Cursor
  pagination and `subscribeChanges` are not supported.

## Concurrent writes

GitHub supports conditional requests only on reads; `PATCH /gists/{id}` takes no `If-Match`, sha or
version. Every precondition is checked on the `GET` just before the `PATCH`, and a write by another
client between the two goes undetected.

- **`ifAbsent`: `best-effort`.** A `PATCH` creates a file or overwrites it, with no create-only
  form. `createObject` refuses a key the `GET` finds; another create of the same key that lands
  between the `GET` and the `PATCH` is overwritten.
- **`ifVersion`: `best-effort`.** `updateObject` compares the caller's `revisionId` with the gist's
  latest revision from the `GET`. Another write to the same file that lands between the `GET` and
  the `PATCH` is overwritten.
- **`ifEmpty`: `best-effort`.** `removeAtoms` refuses a folder the `GET` finds anything in. Removing
  an empty folder deletes only its `.keep`, so a file added to the folder between the `GET` and the
  `PATCH` is kept, and the folder with it.

## Errors

| HTTP                 | Contentia error           |
| -------------------- | ------------------------- |
| 401                  | `AuthenticationError`     |
| 403                  | `ForbiddenError`          |
| 404                  | `NotFoundError`           |
| 429                  | `TooManyRequestsError`    |
| 5xx, network failure | `ServiceUnavailableError` |
| Unreadable response  | `InternalError`           |
| Other                | `InternalError`           |
