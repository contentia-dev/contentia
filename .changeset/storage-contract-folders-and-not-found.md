---
'contentia': minor
---

The `StorageRepository` contract tests (`contentia/storage/testing`) now also check that:

- `getObject` and `getAtom` on a missing key fail with `NotFoundError`;
- creating an object at `a/b/c` makes `a` and `a/b` show up in listings and in `getFolder`;
- a reported `revisionId` changes when the content changes.

Fixes in the adapters this caught:

- **R2:** `getAtom` on a missing key failed with `BadRequestError`.
- **Drizzle:** listings never returned folders, and `removeAtoms` couldn't remove an empty folder.
  Folders are now marker rows at `<folder>/.keep`, written by `createFolder` and by `createObject`
  for the folders above the object. `DrizzleStorageQueryBuilders` takes a new `depthGt` builder, so
  a listing returns each folder below it once and never the listed folder itself.
- **In-memory test repository:** listings return folders, created and implied.

`collectAtomSummariesWithDepth` no longer hides failures in sub-folders. A sub-folder that is gone
by the time it is listed (`NotFoundError`) is still left out; any other failure (auth, network, a
5xx) now fails the listing, as a failure on the listed folder itself does. This applies to every
adapter that walks folders with it, GitHub, GitLab and Bitbucket included.

The Drizzle README examples now escape `LIKE` wildcards in `keyStartsWith`: unescaped, the key
`my_post` also matched `myXpost`.
