# Notion

`contentia/storage/notion` is a `StorageRepository` on a Notion page tree through the
[Notion API](https://developers.notion.com). Pages with child pages are folders, leaf pages are
objects, and an object's content is the text of its paragraph blocks. It only needs `fetch`, so it
runs on Node, Bun, Deno, Cloudflare Workers and in the browser.

## Usage

```ts
import { NotionStorageRepository } from 'contentia/storage/notion';

const repo = new NotionStorageRepository({
  auth: {
    accessToken: process.env.NOTION_INTEGRATION_TOKEN!,
    // or: tokenProvider: () => refreshedAccessToken(),
  },
  rootPageId: '1a2b3c4d-5e6f-7890-abcd-ef0123456789',
});
```

No serializers are involved: objects are read and written as `{ body: string }`.

### Options

| Option               | Required | Default                       | Description                                                                         |
| -------------------- | -------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| `rootPageId`         | yes      | —                             | Notion page that acts as the storage root. Pages above it are invisible.            |
| `auth.accessToken`   | one of   | —                             | Integration token or OAuth2 access token.                                           |
| `auth.tokenProvider` | one of   | —                             | `() => string \| Promise<string>`, called before every request. Wins if both set.   |
| `auth.headers`       | no       | —                             | Extra headers merged into every request.                                            |
| `notionVersion`      | no       | `'2022-06-28'`                | `Notion-Version` header sent with every request (exported as `NOTION_API_VERSION`). |
| `apiUrl`             | no       | `'https://api.notion.com/v1'` | API base URL.                                                                       |
| `fetch`              | no       | `globalThis.fetch`            | `fetch` implementation, for tests and runtimes without a global.                    |
| `serializerRegistry` | no       | `{}`                          | Only advertised in `getCapabilities()`; never used to read or write.                |

The constructor throws if neither `auth.accessToken` nor `auth.tokenProvider` is set.

### Auth setup

1. Create an internal integration at
   [notion.so/my-integrations](https://www.notion.so/my-integrations).
2. Copy the integration secret.
3. Share the root page with the integration through Notion's "Share" menu. Notion uses page-level
   access, so the token alone isn't enough.
4. Pass the token as `auth.accessToken`, or return a fresh one from `auth.tokenProvider`.

## How it maps

| Contentia                          | Notion                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| Root                               | the page `rootPageId`                                                             |
| Folder                             | a page with at least one `child_page` block                                       |
| Object                             | a page with no `child_page` blocks                                                |
| Object content                     | `{ body }`: the page's paragraph blocks as plain text, joined with `\n`           |
| `createFolder('x')`                | creates an empty page titled `x`                                                  |
| `createObject('x/y', {body: '…'})` | finds or creates page `x`, then creates page `y` with the body as paragraphs      |
| `updateObject('x/y', …)`           | archives every non-`child_page` block of `y`, then appends the body as paragraphs |
| `removeAtoms(['x'])`               | archives page `x` (Notion's soft delete)                                          |

## Behaviour notes

- **Empty folders look like objects.** Notion has no folder marker, so a page without child pages is
  listed as an `object-summary`. `createFolder('x')` succeeds, and `x` becomes a `folder-summary`
  once something is created under it.
- **Plain text only.** Reads keep only paragraph blocks; headings, lists, embeds and databases are
  skipped. Writes produce plain paragraphs, so formatting is lost.
- **Long bodies.** Notion takes at most 2000 characters per rich text item, 100 items per paragraph,
  and 100 blocks and 500KB per request
  ([request limits](https://developers.notion.com/reference/request-limits)). A body is written as
  one paragraph, split into 2000-character items, until it passes about 200,000 characters; then it
  becomes several paragraphs, each ending at a line break so it reads back unchanged, sent over as
  many requests as needed. A single line longer than one paragraph holds fails with `InvalidData`
  before anything is written. An update is not atomic: it archives the old blocks, then appends, so
  a failure part-way leaves part of the body.
- **Path resolution.** Notion addresses pages by id. The repository walks titles from `rootPageId`
  one segment at a time and caches the resolved ids per instance, without revalidating them. When
  two sibling pages share a title, the first one wins.
- **Listings cost a request per child.** `has_children` on a block is true for any child block, not
  only child pages, so listing a folder fetches each child page's blocks to tell folders from
  objects. Listing a folder that doesn't exist completes with `total: 0` and a recoverable
  `NotFoundError`.
- **Revisions.** Notion pages have no version, and `last_edited_time` is rounded down to the minute,
  so it can't tell two edits apart. `metadata.revisionId` is a digest of the body instead. It
  changes when the body does.
- **Deletes.** `removeAtoms` archives pages. It refuses the root page and non-empty folders with a
  recoverable `ForbiddenError` and reports missing keys as skipped with a recoverable
  `NotFoundError`.
- **Capabilities.** Notion's `next_cursor` pages are drained internally; pagination is in-memory
  offset/page slicing. Cursor pagination and `subscribeChanges` are not supported.

## Concurrent writes

The Notion API has no conditional page or block writes and no unique titles. Each check is a read
sent before the write, so a write by someone else that lands between the two goes unseen.

| Precondition | Value         | Why                                                                                                                                                                                         |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `best-effort` | `createObject` looks for a child page with the title, then creates one. Two racing creates can both succeed; reads then use the first page with that title.                                 |
| `ifVersion`  | `best-effort` | `updateObject` reads the body and compares its digest with the given `revisionId`, then replaces the body. Notion cannot make the block writes conditional.                                 |
| `ifEmpty`    | `best-effort` | `removeAtoms` checks the page for child pages, then archives it. Notion does not refuse to archive a page with children, so a child page created in between ends up under an archived page. |

## Errors

| Notion response | Error                     |
| --------------- | ------------------------- |
| network failure | `ServiceUnavailableError` |
| 401             | `AuthenticationError`     |
| 403             | `ForbiddenError`          |
| 404             | `NotFoundError`           |
| 409             | `ConflictError`           |
| 429             | `TooManyRequestsError`    |
| 5xx             | `ServiceUnavailableError` |
| other non-2xx   | `InternalError`           |
| non-JSON 2xx    | `InternalError`           |
