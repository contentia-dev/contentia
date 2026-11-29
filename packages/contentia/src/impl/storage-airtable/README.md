# Airtable

`contentia/storage/airtable` is a `StorageRepository` on an [Airtable](https://airtable.com) table:
each file and folder is one record. It talks to the Airtable Web API over `fetch`, so it runs
anywhere `fetch` does.

```bash
pnpm add contentia
```

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { AirtableStorageRepository } from 'contentia/storage/airtable';

const repo = new AirtableStorageRepository({
  baseId: 'appXXXXXXXXXXXX',
  tableName: 'contentia_storage', // or a table id (`tblYYYYYYYYYYYY`)
  auth: { token: process.env.AIRTABLE_PAT! },
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});
```

### Options

| Option                 | Required | Default                       | Description                                                                                  |
| ---------------------- | -------- | ----------------------------- | -------------------------------------------------------------------------------------------- |
| `baseId`               | yes      | —                             | The Airtable base id (`app…`).                                                               |
| `tableName`            | yes      | —                             | Table name or table id (`tbl…`). Ids don't change when the table is renamed.                 |
| `auth`                 | yes      | —                             | `{ token }` (a personal access token) or `{ tokenProvider }`, plus optional extra `headers`. |
| `serializerRegistry`   | yes      | —                             | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.          |
| `defaultFileExtension` | yes      | —                             | Extension used for new files when no other extension is determined.                          |
| `determineExtension`   | no       | `defaultDetermineExtension`   | Overrides how the extension of a new file is chosen.                                         |
| `apiUrl`               | no       | `https://api.airtable.com/v0` | API base URL.                                                                                |
| `fetch`                | no       | `globalThis.fetch`            | Custom `fetch`, for tests and non-standard runtimes.                                         |

`tokenProvider` is called before every request.

### Table schema

The repository never changes the schema. Create the table with these fields first:

| Field       | Type             | Notes                                               |
| ----------- | ---------------- | --------------------------------------------------- |
| `Parent`    | Single line text | Parent folder path, empty for the root.             |
| `Name`      | Single line text | Basename. Files carry their extension (`hello.md`). |
| `Path`      | Single line text | Full key without extension (`notes/hello`).         |
| `Type`      | Single select    | Options `file` and `folder`.                        |
| `Extension` | Single line text | Files only.                                         |
| `Content`   | Long text        | Files only: the serialized content.                 |

Records are created with `typecast: false`, so both `Type` options must already exist. The field
names are fixed.

## Filter formulas

Every lookup is a `filterByFormula` query. Field names go in `{Braces}` and string literals in
double quotes, with embedded `"` doubled (there is no backslash escaping). The exported
`escapeAirtableString` quotes a value that way:

```ts
import { escapeAirtableString } from 'contentia/storage/airtable';

escapeAirtableString('he said "hi"'); // → '"he said ""hi"""'
```

A file lookup checks every registered extension in one query:

```
AND({Type} = "file", {Parent} = "notes", OR({Name} = "hello.md", {Name} = "hello.json"))
```

## Batches

Airtable's create, update and delete endpoints accept at most 10 records per call
(`AIRTABLE_BATCH_LIMIT`). The data source splits larger batches, so `removeAtoms` over 25 keys sends
three `DELETE` calls (10 + 10 + 5) after resolving the keys.

## How operations map

| Operation                    | Airtable calls                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `getObject('hello')`         | One list: `AND({Type}="file", {Parent}="", OR(…names…))`.                                  |
| `getFolder('notes')`         | One list: `AND({Type}="folder", {Path}="notes")`. The root needs no call.                  |
| `listAtomSummaries('notes')` | The folder lookup, then one list `{Parent}="notes"` per folder level.                      |
| `createObject`               | The file lookup, a folder lookup per ancestor, one POST per missing ancestor and the file. |
| `updateObject`               | The file lookup, then one PATCH of `Content`.                                              |
| `createFolder`               | A folder lookup per ancestor, one POST per missing one.                                    |
| `removeAtoms(N keys)`        | Two lookups per key, then `⌈N/10⌉` DELETE calls.                                           |

Every write reads the result back with one more lookup. Lookups that need at most one record (an
object, a folder, whether a folder has children) send `maxRecords=1`, so each is one request.

## Behaviour notes

- **Revisions.** An Airtable record has no version and no modified time, only `createdTime`, so
  `metadata.revisionId` is a digest of the record's `Content`. It changes when the content does.
- **Timestamps.** `createdAt` and `updatedAt` are both the record's `createdTime`, so `updatedAt`
  does not move on update.
- **Deletes.** `removeAtoms` refuses the root and non-empty folders with a recoverable
  `ForbiddenError`, and skips missing keys with a recoverable `NotFoundError`.
- **Missing folders.** Listing a folder that doesn't exist returns `total: 0` with a recoverable
  `NotFoundError`.
- **Rate limits.** Airtable allows 5 requests per second per base. The data source does not
  throttle; a 429 surfaces as `TooManyRequestsError` for the caller to back off on.
- **Capabilities.** Every page of a query is fetched (Airtable's `offset` cursor), then offset/page
  slicing is applied in memory. Cursor pagination and `subscribeChanges` are not supported.

## Concurrent writes

Airtable has no unique fields and takes no precondition on a create, update or delete. Each check is
a `filterByFormula` lookup sent before the write, so a write by someone else that lands between the
two goes unseen.

| Precondition | Value         | Why                                                                                                                                                                            |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ifAbsent`   | `best-effort` | `createObject` looks the key up, then creates the record. Two racing creates can both succeed and leave two records at one key.                                                |
| `ifVersion`  | `best-effort` | `updateObject` compares the given `revisionId` with the digest of the record it just read, then sends the PATCH. Airtable cannot make the PATCH conditional.                   |
| `ifEmpty`    | `best-effort` | `removeAtoms` checks the folder for children, then deletes it. Nothing ties a child's `Parent` to the folder record, so a child created in between is left without its folder. |

## Errors

| HTTP                | Contentia error                          |
| ------------------- | ---------------------------------------- |
| 401                 | `AuthenticationError`                    |
| 403                 | `ForbiddenError`                         |
| 404                 | `NotFoundError`                          |
| 422                 | `InternalError`, with Airtable's message |
| 429                 | `TooManyRequestsError`                   |
| 5xx, or unreachable | `ServiceUnavailableError`                |
| 2xx that isn't JSON | `InternalError`                          |
| anything else       | `InternalError`                          |
