# Contentful

`contentia/storage/contentful` is a `StorageRepository` on a Contentful space, using the
[Content Management API](https://www.contentful.com/developers/docs/references/content-management-api/)
over `fetch`. It runs anywhere `fetch` does.

```bash
pnpm add contentia
```

## Usage

```ts
import { ContentfulStorageRepository } from 'contentia/storage/contentful';

const repo = new ContentfulStorageRepository({
  spaceId: process.env.CONTENTFUL_SPACE_ID!,
  environmentId: 'master', // optional
  defaultLocale: 'en-US', // optional
  auth: {
    accessToken: process.env.CONTENTFUL_CMA_TOKEN!,
    // or: tokenProvider: () => refreshedToken(),
  },
});
```

### Options

| Option          | Required | Default                      | Description                                                                                            |
| --------------- | -------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `spaceId`       | yes      | —                            | The Contentful space.                                                                                  |
| `auth`          | yes      | —                            | `{ accessToken }` or `{ tokenProvider }` (called before every request), plus optional extra `headers`. |
| `environmentId` | no       | `'master'`                   | The environment within the space.                                                                      |
| `defaultLocale` | no       | `'en-US'`                    | Locale that field values are read from and written under.                                              |
| `apiUrl`        | no       | `https://api.contentful.com` | CMA base URL.                                                                                          |
| `fetch`         | no       | `globalThis.fetch`           | Custom `fetch`, for tests and non-standard runtimes.                                                   |

## Key layout

Contentful stores structured fields, not files, so there is no serializer step, no extension hiding
and no `.keep` placeholder. Keys are at most two segments deep:

```
<contentTypeId>/<entryId>     a Contentful entry, an "object"
<contentTypeId>               a Contentful content type, a "folder"
<root>                        the environment, a folder of content types
```

Object content is the entry's `fields` flattened to `defaultLocale`. Writes wrap each value back
under that locale. Object keys with more than two segments fail with `BadRequestError`. Entry ids
are unique across the environment, so `blog/x` and `news/x` cannot both exist.

## Concurrent writes

`getCapabilities().writePreconditions` reports:

- **`ifAbsent`: `enforced`.** `createObject` sends `PUT /entries/<entryId>` without
  `X-Contentful-Version`. Contentful creates the entry only if the id is free; on an existing id it
  answers 409, and the call fails with `EntryAlreadyExistsError`.
- **`ifVersion`: `enforced`.** Contentful's `sys.version` counter is returned as
  `metadata.revisionId`. `updateObject` with it sends that version as `X-Contentful-Version`; if
  anything else has changed the entry since, Contentful answers 409 and the call fails with
  `VersionMismatchError`.
- **`ifEmpty`: `enforced`.** `removeAtoms` never deletes a content type, empty or not, and
  Contentful refuses to deactivate, and so to delete, a content type that still has entries.

```ts
const post = await ContentiaTask.runPromise(repo.getObject('blog/hello'));
await ContentiaTask.runPromise(repo.updateObject({
  key: 'blog/hello',
  content: { body: 'edited' },
  metadata: { revisionId: post.metadata?.revisionId },
}));
```

Without `revisionId`, the repository reads the current version and writes with it, so the last
writer wins. `updateObject` and `createOrUpdateObject` merge the given fields into the entry's
existing fields rather than replacing them.

## Content types as folders

`createFolder('blog')` creates a content type with id `blog` and a single optional `body` field of
type `Text`, then activates it. If the content type already exists it is returned unchanged; the
repository never edits an existing content type's fields, so manage richer schemas in Contentful.

| Operation                            | Behaviour                                                          |
| ------------------------------------ | ------------------------------------------------------------------ |
| `listAtomSummaries('')`              | every content type as a folder summary                             |
| `listAtomSummaries('blog')`          | every entry of `blog` as an object summary                         |
| `listAtomSummaries('blog/x')`        | recoverable `NotFoundError`, not a valid folder key                |
| `createObject({key: 'blog/x', ...})` | creates entry `x`; fails with `NotFoundError` if `blog` is missing |
| `createOrUpdateObject`               | creates the content type first if it is missing                    |
| `removeAtoms(['blog/x'])`            | deletes entry `x`, sending the version it just read                |
| `removeAtoms(['blog'])`              | refused with a recoverable `ForbiddenError`                        |
| `removeAtoms([''])`                  | refused with a recoverable `ForbiddenError`                        |
| `removeAtoms(['blog/a/b'])`          | refused with a recoverable `BadRequestError`                       |

Deleting content types is left to the Contentful web app or the CMA.

## Behaviour notes

- **Locales.** Reads prefer `defaultLocale` and fall back to the first locale a field has, so
  content isn't dropped silently. Writes always use `defaultLocale`. Multi-locale writes belong in a
  layer above this repository.
- **No publishing.** Entries are created and updated as drafts. Publishing is a Contentful workflow
  outside the storage contract; call the CMA for it.
- **Validation happens in Contentful.** Writes that don't match the content type's fields and
  validations fail with `InvalidData` (HTTP 422).
- **Capabilities.** `fileExtensions` is unsupported. Pagination is in-memory offset/page slicing
  over the CMA's `skip`/`limit` pages. Cursor pagination and `subscribeChanges` are not supported.

## Errors

| HTTP                 | Contentia error                                              |
| -------------------- | ------------------------------------------------------------ |
| 401                  | `AuthenticationError`                                        |
| 403                  | `ForbiddenError`                                             |
| 404                  | `NotFoundError`                                              |
| 409                  | `VersionMismatchError` (`EntryAlreadyExistsError` on create) |
| 422                  | `InvalidData`                                                |
| 429                  | `TooManyRequestsError`                                       |
| 5xx, network failure | `ServiceUnavailableError`                                    |
| Other                | `InternalError`                                              |
