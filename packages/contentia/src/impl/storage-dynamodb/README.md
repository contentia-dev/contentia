# `contentia/storage/dynamodb`

A `StorageRepository` on a single Amazon DynamoDB table. Each file and each folder is one row, and
each folder is one partition, so listing a folder is a `Query` against that partition.

`@aws-sdk/lib-dynamodb` is not a dependency of `contentia`. You pass in your own
`DynamoDBDocumentClient` and the command classes, so code that doesn't use DynamoDB never bundles
the AWS SDK.

```bash
pnpm add contentia @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
```

## Usage

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { jsonSerializer } from 'contentia/serializers/json';
import { DdbStorageRepository } from 'contentia/storage/dynamodb';

const repo = new DdbStorageRepository({
  client: DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-1' })),
  commands: { GetCommand, PutCommand, QueryCommand, DeleteCommand, TransactWriteCommand },
  tableName: 'contentia-storage',
  serializerRegistry: { json: jsonSerializer },
  defaultFileExtension: 'json',
});
```

Pass the Document Client, not a plain `DynamoDBClient`: the repository sends native JavaScript
values, and only the Document Client marshals them into DynamoDB attribute values.

The table needs a composite primary key of two string attributes, `PK` (partition key) and `SK`
(sort key), unless you rename them with `pkAttribute` / `skAttribute`. No secondary indexes are
used.

### Options

| Option                 | Type                         | Required | Default                     | Description                                                                                                                    |
| ---------------------- | ---------------------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `client`               | `DynamoDBDocumentClientLike` | yes      | —                           | A `DynamoDBDocumentClient` from `@aws-sdk/lib-dynamodb`, or anything with the same `send(command)` method.                     |
| `commands`             | `DynamoDBCommands`           | yes      | —                           | `GetCommand`, `PutCommand`, `QueryCommand`, `DeleteCommand` and `TransactWriteCommand` from `@aws-sdk/lib-dynamodb`.           |
| `tableName`            | `string`                     | yes      | —                           | The table to read from and write to.                                                                                           |
| `serializerRegistry`   | `StorageSerializerRegistry`  | yes      | —                           | Maps file extension → `StorageSerializer`, same as every other `StorageRepository`.                                            |
| `defaultFileExtension` | `string`                     | yes      | —                           | Extension used for new objects when no other extension is determined.                                                          |
| `partitionPrefix`      | `string`                     | no       | `'STORAGE#'`                | Prepended to every partition key. Give each tenant its own prefix (`'TENANT_42#STORAGE#'`) to share one table between tenants. |
| `pkAttribute`          | `string`                     | no       | `'PK'`                      | Name of the table's partition key attribute.                                                                                   |
| `skAttribute`          | `string`                     | no       | `'SK'`                      | Name of the table's sort key attribute.                                                                                        |
| `determineExtension`   | `DetermineExtension`         | no       | `defaultDetermineExtension` | Overrides how the extension of a new object is chosen.                                                                         |

## Table layout

One row per file or folder:

```
PK        = "<partitionPrefix><parentKey>"   one partition per folder, e.g. "STORAGE#posts"
SK        = "<basename>"                     file name with extension ("hello.json"), or folder name
Type      = "file" | "folder"
Content   = string                           files only: the serialized object
Extension = string                           files only
CreatedAt = ISO timestamp
UpdatedAt = ISO timestamp
ETag      = opaque per-write tag             exposed as metadata.revisionId
```

## Behaviour notes

- **Folders.** Folders are explicit `Type: 'folder'` rows. Writing `posts/2026/hello` creates the
  `posts` and `posts/2026` folder rows if they don't exist yet, so every folder you can reach is
  listable.
- **Missing folders.** Because folders are real rows, a missing folder and an empty one are told
  apart. Listing a folder that doesn't exist returns `total: 0` with a recoverable `NotFoundError`.
- **Extensions.** Objects are stored as `<key>.<extension>`, and the public API never shows the
  extension: `getObject('posts/a')` is one `Query` for `begins_with(SK, "a.")` in the `posts`
  partition, keeping the row named `a.<ext>` for a registered extension. A dotted sibling such as
  `a.v2.json` (the key `a.v2`) is not mistaken for `a`. `createObject` fails with
  `EntryAlreadyExistsError` if the key exists under any registered extension; see
  [Concurrent writes](#concurrent-writes).
- **`createdAt` survives overwrites.** Updates carry the row's `CreatedAt` forward and refresh
  `UpdatedAt` and `ETag`.
- **Consistency.** Every `GetItem` and `Query` is sent with `ConsistentRead: true`, so a read always
  sees the write before it. A strongly consistent read costs twice the read capacity of an
  eventually consistent one.
- **Deletes.** `removeAtoms` refuses a folder that still has children with a `ForbiddenError` and
  reports a key that doesn't exist as skipped with a `NotFoundError`. Both come back as recoverable
  errors, not failures.
- **Item size.** DynamoDB items are at most 400 KB, which bounds the size of one serialized object.
  Keep large binaries in an assets repository.
- **Capabilities.** Listings follow `LastEvaluatedKey` to the end of the partition, then apply
  offset/page pagination in memory. Cursor pagination and change signals (`getSyncToken`,
  `listChanges`, `subscribeChanges`) are not supported.

## Concurrent writes

`getCapabilities().writePreconditions` reports how each write precondition holds up when two writers
race:

| Precondition | Value         | Why                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ifAbsent`   | `enforced`    | `createObject` puts the row with `attribute_not_exists(SK)`. With more than one registered extension it is a `TransactWriteItems` instead: the put, plus a `ConditionCheck` that each `<key>.<other extension>` row doesn't exist. A create that lands first makes this one fail with `EntryAlreadyExistsError`.                     |
| `ifVersion`  | `enforced`    | `updateObject` with a `metadata.revisionId` puts the row with `ETag = :revisionId`. A write that landed since makes it fail with `VersionMismatchError`. Without a `revisionId` the last write wins, but the put still requires the row to exist, so a row removed since the read fails with `NotFoundError` instead of coming back. |
| `ifEmpty`    | `best-effort` | `removeAtoms` queries the folder's partition, then deletes the folder row. A DynamoDB condition names single items, so none can require a partition to be empty: a child written between the two requests is left without its folder row.                                                                                            |

When DynamoDB cancels a transaction because another transaction on the same rows is in flight, the
write fails with `ConflictError`; retry it.

## Errors

DynamoDB reports a missing item as an empty result, so no DynamoDB error becomes a `NotFoundError`.

| DynamoDB error                                                                                                                                             | Error                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `ResourceNotFoundException` (the table doesn't exist, or is still being created)                                                                           | `InternalError`           |
| `UnrecognizedClientException`, `MissingAuthenticationTokenException`, `IncompleteSignatureException`, `InvalidSignatureException`, `ExpiredTokenException` | `AuthenticationError`     |
| `AccessDeniedException`                                                                                                                                    | `ForbiddenError`          |
| `ProvisionedThroughputExceededException`, `ThrottlingException`, `RequestLimitExceeded`                                                                    | `TooManyRequestsError`    |
| `InternalServerError`, `ServiceUnavailable`, any 5xx                                                                                                       | `ServiceUnavailableError` |
| `ConditionalCheckFailedException`, or a `TransactionCanceledException` with a `ConditionalCheckFailed` reason                                              | see Concurrent writes     |
| `TransactionConflictException`, or a `TransactionCanceledException` with a `TransactionConflict` reason                                                    | `ConflictError`           |
| anything else                                                                                                                                              | `InternalError`           |

A write first reads the rows it depends on (the existing object, the folder chain). If that read
fails, the write fails with the same error and nothing is written.

## Testing

`testing/index.ts` exports `InMemoryDynamoDBDocumentClient` and `inMemoryDynamoDBCommands`, an
in-memory table that follows DynamoDB's semantics for the five commands above: key-schema
validation, `attribute_exists` / `attribute_not_exists` / `<attribute> = :value` conditions,
all-or-nothing `TransactWriteItems` with per-action cancellation reasons, `Query` key conditions
with `begins_with`, UTF-8 sort-key order, and `ExclusiveStartKey` / `LastEvaluatedKey` paging (set
`maxPageItems` to force small pages). It throws on anything it doesn't model.
`client.beforeNextWrite(hook)` runs `hook` once, just before the next write is applied, to race a
conflicting write in. It also exports `ddbContractCase`, which runs the shared storage contract
against it. See the [storage testkit convention](../storage-fs/testing/README.md).
