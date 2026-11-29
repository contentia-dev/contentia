---
'contentia': minor
---

Storage `Capabilities` gain a required `writePreconditions` field, served by `GET /capabilities`,
that says how each storage write holds up against concurrent writers:

- `ifAbsent`: `createObject` fails with `EntryAlreadyExistsError` when an object exists at the key.
- `ifVersion`: `updateObject` given the `metadata.revisionId` of an earlier read fails with
  `VersionMismatchError` when the object changed since; `unsupported` when it isn't checked.
- `ifEmpty`: `removeAtoms` refuses a folder with anything in it.

Each is `enforced` (the backend checks it as part of the write, so of two racing writes one fails)
or `best-effort` (checked, then written; a write in between goes undetected). Every storage adapter
declares all three, the contract tests in `contentia/storage/testing` check the declarations, and
each `enforced` claim has a race test. A repository implemented outside Contentia must add the
field.

`contentia/storage` also exports `serializeStorageContent` and `deserializeStorageContent`. Every
adapter now goes through them, so a serializer that throws fails the call with `InvalidData` (or
`UnsupportedFileTypeError` for an unregistered extension) instead of escaping as a defect.

The in-memory test repository now refuses to remove a folder with anything in it.

Changes to the adapters that were already published, each described in its README under "Concurrent
writes":

- **Every adapter that writes:** `removeAtoms` refuses a folder with anything in it, with a
  recoverable `ForbiddenError`, and counts it as skipped.
  - **fs:** this is new. A folder used to go to the trash with everything in it.
  - **web-fs:** this is now enforced, because it removes without `recursive`.
- **Revisions:** every adapter that writes sets `metadata.revisionId`, and `updateObject` given a
  stale one fails with `VersionMismatchError`:
  - fs and web-fs: a SHA-256 of the file;
  - Drizzle: the `revision` column;
  - web: a hash of the entry;
  - S3 and R2: the ETag;
  - WebDAV: `getetag`;
  - GitHub and Bitbucket: the blob sha;
  - GitLab: `last_commit_id`.
- **fs:** `createObject` opens the file with `wx`.
- **S3:** writes send `If-None-Match` / `If-Match`. The new `conditionalWrites` option (default
  `true`) turns that off for a store without conditional `PutObject`.
- **R2:** writes use `onlyIf`.
- **WebDAV:** `PUT` sends `If-None-Match: *` / `If-Match`. The new `conditionalRequests` option
  (default `false`) declares them `enforced` for servers that evaluate them (Nextcloud, ownCloud,
  Apache `mod_dav`).
- **Bitbucket:** `createObject`, `updateObject` and folder deletes commit with the branch head as
  `parents` and rerun on an unrelated move, up to five times.
- **Drizzle:** the table needs a `revision` text column, and `key` must be the primary key or
  unique. `DrizzleStorageQueryBuilders` gains `revisionEquals`.
- **Unregistered extension:** an adapter given one fails with `UnsupportedFileTypeError`.
