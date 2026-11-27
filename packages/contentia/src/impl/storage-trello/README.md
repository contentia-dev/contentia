# Trello

`contentia/storage/trello` is a `StorageRepository` on a single [Trello](https://trello.com) board
through the Trello REST API. Folders are lists, objects are cards, and an object's serialized
content is the card's `desc`. It only needs `fetch`.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { TrelloDataSource, TrelloStorageRepository } from 'contentia/storage/trello';

const dataSource = new TrelloDataSource({
  boardId: 'your-board-id',
  auth: {
    apiKey: process.env.TRELLO_API_KEY!, // https://trello.com/app-key
    token: process.env.TRELLO_TOKEN!,
  },
});

const repo = new TrelloStorageRepository({
  dataSource,
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### `TrelloDataSource` options

| Option        | Required | Default                      | Description                                                            |
| ------------- | -------- | ---------------------------- | ---------------------------------------------------------------------- |
| `boardId`     | yes      | —                            | The board to read from and write to.                                   |
| `auth.apiKey` | yes      | —                            | Trello API key, from [trello.com/app-key](https://trello.com/app-key). |
| `auth.token`  | yes      | —                            | Trello token issued for that key.                                      |
| `apiUrl`      | no       | `'https://api.trello.com/1'` | API base URL.                                                          |
| `fetch`       | no       | `globalThis.fetch`           | `fetch` implementation, for tests and runtimes without a global.       |

Trello authenticates with `?key=…&token=…` query parameters rather than an `Authorization` header;
the data source appends both to every request. Obtaining the token (the app-key page, or Trello's
OAuth 1.0a flow for per-user tokens) is up to you.

### `TrelloStorageRepository` options

| Option                 | Required | Default                                                                                          | Description                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `dataSource`           | yes      | —                                                                                                | A `TrelloDataSource`.                                                                |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                           |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                      |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings. |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                               |

## How it maps

A board has two levels (lists and cards), so the folder path is stored in the list name:

| Contentia key    | Trello                                      |
| ---------------- | ------------------------------------------- |
| `standalone`     | card `"standalone.md"` in list `"__root__"` |
| `notes/hello`    | card `"hello.md"` in list `"notes"`         |
| `notes/sub/deep` | card `"deep.md"` in list `"notes/sub"`      |
| `notes` (folder) | list named `"notes"`                        |

Root-level objects live in a list named `__root__`, which is never listed as a folder.

## Behaviour notes

- **Lookups.** Every key lookup fetches the board's open lists, then the cards of the matching list,
  so a read is at least two requests. Archived lists and cards are invisible.
- **Folders.** A list with no cards is an empty folder, so no `.keep` marker is needed. Listing a
  folder with no matching list completes empty, with no warning.
- **Extensions.** Card names are `<name>.<ext>`. `createObject` fails with `EntryAlreadyExistsError`
  if the key exists under any registered extension.
- **Ordering.** New lists and cards are created with `pos: 'bottom'`. Listings are sorted by key,
  not by Trello's `pos`.
- **`revisionId`** is the card's `dateLastActivity`, which Trello updates on every card change. It
  also fills `createdAt` and `updatedAt`. Updates don't send it back, so there is no optimistic
  concurrency.
- **Deletes.** Trello has no bulk delete, so `removeAtoms` resolves and deletes each key in
  parallel. Cards are deleted with `DELETE /1/cards/:id`; lists can only be archived
  (`closed=true`). A folder whose list still has cards is refused with a recoverable
  `ForbiddenError`; a missing key is reported as skipped with a recoverable `NotFoundError`.
- **Size.** Content lives in the card's `desc`, which Trello caps at 16,384 characters. Attachments
  are not used.
- **Rate limits.** Trello allows 300 requests per 10 seconds per API key and 100 per 10 seconds per
  token. The repository doesn't back off; wrap `fetch` if you need pacing.
- **Capabilities.** Pagination is in-memory offset/page slicing. Cursor pagination and
  `subscribeChanges` are not supported.

## Errors

| Trello response | Error                     |
| --------------- | ------------------------- |
| network failure | `ServiceUnavailableError` |
| 401             | `AuthenticationError`     |
| 403             | `ForbiddenError`          |
| 404             | `NotFoundError`           |
| 409             | `EntryAlreadyExistsError` |
| 429             | `TooManyRequestsError`    |
| 5xx             | `ServiceUnavailableError` |
| other non-2xx   | `InternalError`           |

Key lookups (`getObject`, `updateObject`, `removeAtoms`) treat a failed list or card request as "not
found", so those operations report `NotFoundError` rather than the error above.
