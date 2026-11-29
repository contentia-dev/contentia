import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ConflictError,
  type ContentiaError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  VersionMismatchError,
} from 'contentia/core';

import type {
  DynamoDBCommands,
  DynamoDBDocumentClientLike,
  DynamoDBGetOutput,
  DynamoDBItem,
  DynamoDBPutInput,
  DynamoDBQueryOutput,
} from './ddb-client.js';

/** Persisted shape of a single row — files store content + extension, folders are markers only. */
export interface StorageItem {
  readonly type: 'file' | 'folder';
  /** Basename within the parent folder. Files include their extension; folders do not. */
  readonly name: string;
  readonly parentKey: string;
  readonly content?: string;
  readonly extension?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Opaque per-write tag — exposed to callers as `metadata.revisionId`. */
  readonly etag: string;
}

/** Configuration for a {@link DdbStorageDataSource}. */
export interface DdbStorageDataSourceOptions {
  /** A `DynamoDBDocumentClient` from `@aws-sdk/lib-dynamodb` (or anything with the same `send`). */
  readonly client: DynamoDBDocumentClientLike;
  /** The command classes from `@aws-sdk/lib-dynamodb`. */
  readonly commands: DynamoDBCommands;
  /** Name of the DynamoDB table backing the storage. */
  readonly tableName: string;
  /**
   * Logical prefix for the partition key. Defaults to `STORAGE#`. Set this if
   * multiple Contentia tenants share the same table.
   */
  readonly partitionPrefix?: string;
  /** Override the partition key attribute name. Defaults to `PK`. */
  readonly pkAttribute?: string;
  /** Override the sort key attribute name. Defaults to `SK`. */
  readonly skAttribute?: string;
  /** Available serializer extensions — used for the "find an existing object" probe. */
  readonly availableExtensions: readonly string[];
}

/**
 * What a file write requires of the table. DynamoDB checks it as part of the
 * write, so of two racing writes that conflict, one fails.
 *
 * - `absent`: no row exists at the file's name, nor at any of `siblings`
 *   (the same key under the other registered extensions). Fails with
 *   `EntryAlreadyExistsError`.
 * - `revision`: the row exists and its `ETag` is `etag`. Fails with
 *   `VersionMismatchError`.
 * - `exists`: the row exists. Fails with `NotFoundError`.
 * - `none`: no condition; the write creates or replaces the row.
 */
export type FileWriteCondition =
  | { readonly kind: 'absent', readonly siblings: readonly string[] }
  | { readonly kind: 'revision', readonly etag: string }
  | { readonly kind: 'exists' }
  | { readonly kind: 'none' };

/** A file row for {@link DdbStorageDataSource.putFile} to write. */
export interface PutFileInput {
  readonly parentKey: string;
  /** Row name: the basename with its extension. */
  readonly name: string;
  readonly content: string;
  readonly extension: string;
  /** Creation time to store; an update passes the row's current one. */
  readonly createdAt: string;
  readonly condition: FileWriteCondition;
}

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** Split a key into its parent folder path and basename. */
export const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/** DynamoDB exceptions that mean the credentials or the request signature are bad. */
const AUTHENTICATION_ERRORS = new Set([
  'UnrecognizedClientException',
  'MissingAuthenticationTokenException',
  'IncompleteSignatureException',
  'InvalidSignatureException',
  'ExpiredTokenException',
]);

/** DynamoDB exceptions that mean the request rate is over a limit. */
const THROTTLING_ERRORS = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
]);

/**
 * Map a DynamoDB SDK error onto a Contentia error. None is a
 * `NotFoundError`: DynamoDB reports a missing item as an empty result, never
 * as an error. Its `ResourceNotFoundException` means the table doesn't exist
 * (or is still being created), which is a configuration error.
 */
const mapError = (error: unknown, context: string, tableName: string): ContentiaError => {
  const e = (typeof error === 'object' && error !== null ? error : {}) as {
    name?: string,
    $metadata?: { httpStatusCode?: number },
  };
  const name = e.name ?? '';
  const status = e.$metadata?.httpStatusCode;
  if (name === 'ResourceNotFoundException') {
    return new InternalError(
      `DynamoDB table "${tableName}" not found or not active; check the table name and region (${context})`,
      { cause: error },
    );
  }
  if (AUTHENTICATION_ERRORS.has(name) || status === 401) {
    return new AuthenticationError(`DynamoDB authentication failed: ${context}`, { cause: error });
  }
  if (name === 'AccessDeniedException' || status === 403) {
    return new ForbiddenError(`DynamoDB access denied: ${context}`, { cause: error });
  }
  if (THROTTLING_ERRORS.has(name)) {
    return new TooManyRequestsError(`DynamoDB throttled: ${context}`, { cause: error });
  }
  if (name === 'InternalServerError' || name === 'ServiceUnavailable' || (status !== undefined && status >= 500)) {
    return new ServiceUnavailableError(`DynamoDB unavailable${status ? ` (HTTP ${status})` : ''}: ${context}`, {
      cause: error,
    });
  }
  return new InternalError(`DynamoDB operation failed: ${context}`, { cause: error });
};

/** The `Code` of each cancellation reason of a `TransactionCanceledException`, `[]` for any other error. */
const cancellationCodes = (error: unknown): string[] => {
  const reasons = typeof error === 'object' && error !== null
    ? (error as { CancellationReasons?: unknown }).CancellationReasons
    : undefined;
  if (!Array.isArray(reasons)) return [];
  return reasons.map(reason => String((reason as { Code?: unknown } | null)?.Code ?? 'None'));
};

const errorName = (error: unknown): string =>
  typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';

/** `parent/name`, or `name` at the root, for error messages. */
const rowPath = (parentKey: string, name: string): string => {
  const parent = trimSlashes(parentKey);
  return parent === '' ? name : `${parent}/${name}`;
};

const DEFAULT_PARTITION_PREFIX = 'STORAGE#';
const DEFAULT_PK_ATTR = 'PK';
const DEFAULT_SK_ATTR = 'SK';

const TYPE_ATTR = 'Type';
const CONTENT_ATTR = 'Content';
const EXTENSION_ATTR = 'Extension';
const CREATED_AT_ATTR = 'CreatedAt';
const UPDATED_AT_ATTR = 'UpdatedAt';
const ETAG_ATTR = 'ETag';

/** Generate an opaque per-write tag. `crypto.randomUUID` is available on Node 22 + Workers + Bun + Deno. */
const newEtag = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * Low-level DynamoDB I/O for the storage repository. Single-table design:
 * each row is one file or folder marker, keyed by
 * `(PK = prefix + parentPath, SK = basename)`. Listing a folder is a `Query`
 * against its partition; finding a file by extension-free key is a `Query` with
 * `begins_with(SK, "<base>.")`, then a client-side filter to
 * `<base>.<registered extension>`. Both follow `LastEvaluatedKey` to the end.
 * Every read is strongly consistent (`ConsistentRead: true`), so the readback
 * after a write always sees it.
 */
export class DdbStorageDataSource {
  private readonly client: DynamoDBDocumentClientLike;
  private readonly commands: DynamoDBCommands;
  private readonly tableName: string;
  private readonly partitionPrefix: string;
  private readonly pkAttr: string;
  private readonly skAttr: string;
  private readonly availableExtensions: readonly string[];

  constructor(options: DdbStorageDataSourceOptions) {
    this.client = options.client;
    this.commands = options.commands;
    this.tableName = options.tableName;
    this.partitionPrefix = options.partitionPrefix ?? DEFAULT_PARTITION_PREFIX;
    this.pkAttr = options.pkAttribute ?? DEFAULT_PK_ATTR;
    this.skAttr = options.skAttribute ?? DEFAULT_SK_ATTR;
    this.availableExtensions = options.availableExtensions;
  }

  private pk(parentKey: string): string {
    return `${this.partitionPrefix}${trimSlashes(parentKey)}`;
  }

  private rowToItem(row: DynamoDBItem): StorageItem | null {
    const type = row[TYPE_ATTR];
    if (type !== 'file' && type !== 'folder') return null;
    const skRaw = row[this.skAttr];
    const pkRaw = row[this.pkAttr];
    if (typeof skRaw !== 'string' || typeof pkRaw !== 'string') return null;
    const parentKey = pkRaw.startsWith(this.partitionPrefix)
      ? pkRaw.slice(this.partitionPrefix.length)
      : pkRaw;
    return {
      type,
      name: skRaw,
      parentKey,
      content: typeof row[CONTENT_ATTR] === 'string' ? (row[CONTENT_ATTR] as string) : undefined,
      extension: typeof row[EXTENSION_ATTR] === 'string' ? (row[EXTENSION_ATTR] as string) : undefined,
      createdAt: typeof row[CREATED_AT_ATTR] === 'string'
        ? (row[CREATED_AT_ATTR] as string)
        : new Date(0).toISOString(),
      updatedAt: typeof row[UPDATED_AT_ATTR] === 'string'
        ? (row[UPDATED_AT_ATTR] as string)
        : new Date(0).toISOString(),
      etag: typeof row[ETAG_ATTR] === 'string' ? (row[ETAG_ATTR] as string) : '',
    };
  }

  /** Lookup a single item by (parentKey, name). Returns `null` for a 404. */
  async getItem(parentKey: string, name: string): Promise<ContentiaResult<StorageItem | null>> {
    try {
      const out = (await this.client.send(
        new this.commands.GetCommand({
          TableName: this.tableName,
          Key: { [this.pkAttr]: this.pk(parentKey), [this.skAttr]: name },
          ConsistentRead: true,
        }),
      )) as DynamoDBGetOutput;
      if (!out.Item) return Result.succeed(null);
      const item = this.rowToItem(out.Item);
      return Result.succeed(item);
    } catch (error) {
      return Result.fail(mapError(error, `${parentKey}/${name}`, this.tableName));
    }
  }

  /**
   * Find the row behind an extension-free key: a `Query` for
   * `begins_with(SK, "<base>.")` against the parent partition, keeping the
   * first row (in sort-key order) named exactly `<base>.<ext>` for a
   * registered `ext`. The prefix also matches `<base>.<more>.<ext>`, the row
   * of a different, dotted key, so those are skipped.
   */
  async findFile(
    parentKey: string,
    baseName: string,
  ): Promise<ContentiaResult<{ item: StorageItem, extension: string } | null>> {
    try {
      let exclusiveStartKey: DynamoDBItem | undefined;
      do {
        const out = (await this.client.send(
          new this.commands.QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
            ExpressionAttributeNames: { '#pk': this.pkAttr, '#sk': this.skAttr },
            ExpressionAttributeValues: { ':pk': this.pk(parentKey), ':prefix': `${baseName}.` },
            ExclusiveStartKey: exclusiveStartKey,
            ConsistentRead: true,
          }),
        )) as DynamoDBQueryOutput;
        for (const row of out.Items ?? []) {
          const item = this.rowToItem(row);
          if (!item || item.type !== 'file') continue;
          const dot = item.name.lastIndexOf('.');
          if (dot <= 0) continue;
          const ext = item.name.slice(dot + 1);
          if (item.name.slice(0, dot) !== baseName) continue;
          if (this.availableExtensions.includes(ext)) {
            return Result.succeed({ item, extension: ext });
          }
        }
        exclusiveStartKey = out.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return Result.succeed(null);
    } catch (error) {
      return Result.fail(mapError(error, `${parentKey}/${baseName}`, this.tableName));
    }
  }

  /** List the direct children of a folder, paginating through `LastEvaluatedKey`. */
  async listChildren(parentKey: string): Promise<ContentiaResult<StorageItem[]>> {
    try {
      const out: StorageItem[] = [];
      let exclusiveStartKey: DynamoDBItem | undefined;
      do {
        const response = (await this.client.send(
          new this.commands.QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: '#pk = :pk',
            ExpressionAttributeNames: { '#pk': this.pkAttr },
            ExpressionAttributeValues: { ':pk': this.pk(parentKey) },
            ExclusiveStartKey: exclusiveStartKey,
            ConsistentRead: true,
          }),
        )) as DynamoDBQueryOutput;
        for (const row of response.Items ?? []) {
          const item = this.rowToItem(row);
          if (item) out.push(item);
        }
        exclusiveStartKey = response.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return Result.succeed(out);
    } catch (error) {
      return Result.fail(mapError(error, parentKey || '<root>', this.tableName));
    }
  }

  /**
   * Write a file row under `input.condition`, ensuring every ancestor folder
   * marker exists first. One `PutItem` with a `ConditionExpression`; an
   * `absent` condition with siblings is a `TransactWriteItems` instead, the
   * put plus a `ConditionCheck` per sibling row, so the key is free under
   * every extension when the row lands.
   */
  async putFile(input: PutFileInput): Promise<ContentiaResult<StorageItem>> {
    const ensured = await this.ensureFolderChain(input.parentKey);
    if (Result.isFailure(ensured)) return Result.fail(ensured.failure);

    const item: StorageItem = {
      type: 'file',
      name: input.name,
      parentKey: trimSlashes(input.parentKey),
      content: input.content,
      extension: input.extension,
      createdAt: input.createdAt,
      updatedAt: new Date().toISOString(),
      etag: newEtag(),
    };
    const put: DynamoDBPutInput = {
      TableName: this.tableName,
      Item: {
        [this.pkAttr]: this.pk(input.parentKey),
        [this.skAttr]: input.name,
        [TYPE_ATTR]: 'file',
        [CONTENT_ATTR]: input.content,
        [EXTENSION_ATTR]: input.extension,
        [CREATED_AT_ATTR]: item.createdAt,
        [UPDATED_AT_ATTR]: item.updatedAt,
        [ETAG_ATTR]: item.etag,
      },
      ...this.conditionExpression(input.condition),
    };
    const siblings = input.condition.kind === 'absent' ? input.condition.siblings : [];
    try {
      if (siblings.length === 0) {
        await this.client.send(new this.commands.PutCommand(put));
      } else {
        await this.client.send(
          new this.commands.TransactWriteCommand({
            TransactItems: [
              { Put: put },
              ...siblings.map(sibling => ({
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: { [this.pkAttr]: this.pk(input.parentKey), [this.skAttr]: sibling },
                  ConditionExpression: 'attribute_not_exists(#sk)',
                  ExpressionAttributeNames: { '#sk': this.skAttr },
                },
              })),
            ],
          }),
        );
      }
      return Result.succeed(item);
    } catch (error) {
      return Result.fail(this.mapWriteError(error, input.condition, rowPath(input.parentKey, input.name)));
    }
  }

  private conditionExpression(condition: FileWriteCondition): Partial<DynamoDBPutInput> {
    switch (condition.kind) {
      case 'absent':
        return { ConditionExpression: 'attribute_not_exists(#sk)', ExpressionAttributeNames: { '#sk': this.skAttr } };
      case 'exists':
        return { ConditionExpression: 'attribute_exists(#sk)', ExpressionAttributeNames: { '#sk': this.skAttr } };
      case 'revision':
        return {
          ConditionExpression: '#etag = :etag',
          ExpressionAttributeNames: { '#etag': ETAG_ATTR },
          ExpressionAttributeValues: { ':etag': condition.etag },
        };
      case 'none':
        return {};
    }
  }

  /** A failed condition becomes the error its {@link FileWriteCondition} names; anything else goes through `mapError`. */
  private mapWriteError(error: unknown, condition: FileWriteCondition, path: string): ContentiaError {
    const name = errorName(error);
    const codes = cancellationCodes(error);
    if (name === 'ConditionalCheckFailedException' || codes.includes('ConditionalCheckFailed')) {
      switch (condition.kind) {
        case 'absent':
          return new EntryAlreadyExistsError(`An object already exists at "${path}"`, { cause: error });
        case 'revision':
          return new VersionMismatchError(`"${path}" changed since revision ${condition.etag}`, { cause: error });
        case 'exists':
        case 'none':
          return new NotFoundError(`"${path}" was removed before the write`, { cause: error });
      }
    }
    // Another transaction on the same rows was in flight: DynamoDB cancels one
    // of the two instead of ordering them.
    if (name === 'TransactionConflictException' || codes.includes('TransactionConflict')) {
      return new ConflictError(`A concurrent write to "${path}" is in progress; retry`, { cause: error });
    }
    if (codes.includes('ThrottlingError') || codes.includes('ProvisionedThroughputExceeded')) {
      return new TooManyRequestsError(`DynamoDB throttled: ${path}`, { cause: error });
    }
    return mapError(error, path, this.tableName);
  }

  /** Idempotently write a folder marker for every ancestor of `folderKey`. */
  async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const key = trimSlashes(folderKey);
    if (key === '') return Result.succeed(undefined);
    const segments = key.split('/');
    for (let i = 0; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/');
      const name = segments[i];
      const existing = await this.getItem(parent, name);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success) continue;
      const written = await this.writeFolderMarker(parent, name);
      if (Result.isFailure(written)) return written;
    }
    return Result.succeed(undefined);
  }

  private async writeFolderMarker(parentKey: string, name: string): Promise<ContentiaResult<void>> {
    const now = new Date().toISOString();
    try {
      await this.client.send(
        new this.commands.PutCommand({
          TableName: this.tableName,
          Item: {
            [this.pkAttr]: this.pk(parentKey),
            [this.skAttr]: name,
            [TYPE_ATTR]: 'folder',
            [CREATED_AT_ATTR]: now,
            [UPDATED_AT_ATTR]: now,
            [ETAG_ATTR]: newEtag(),
          },
          ConditionExpression: 'attribute_not_exists(#sk)',
          ExpressionAttributeNames: { '#sk': this.skAttr },
        }),
      );
      return Result.succeed(undefined);
    } catch (error) {
      // ConditionalCheckFailed = the marker was concurrently written; that's fine.
      if (
        typeof error === 'object' && error !== null
        && (error as { name?: string }).name === 'ConditionalCheckFailedException'
      ) {
        return Result.succeed(undefined);
      }
      return Result.fail(mapError(error, `${parentKey}/${name}`, this.tableName));
    }
  }

  /** Delete a single row. Returns success even when the row was already gone. */
  async deleteItem(parentKey: string, name: string): Promise<ContentiaResult<void>> {
    try {
      await this.client.send(
        new this.commands.DeleteCommand({
          TableName: this.tableName,
          Key: { [this.pkAttr]: this.pk(parentKey), [this.skAttr]: name },
        }),
      );
      return Result.succeed(undefined);
    } catch (error) {
      return Result.fail(mapError(error, `${parentKey}/${name}`, this.tableName));
    }
  }

  /** Probe whether a folder marker exists at (parentKey, name). */
  async folderExists(folderKey: string): Promise<ContentiaResult<boolean>> {
    const key = trimSlashes(folderKey);
    if (key === '') return Result.succeed(true);
    const { parent, name } = splitKey(key);
    const item = await this.getItem(parent, name);
    if (Result.isFailure(item)) return Result.fail(item.failure);
    return Result.succeed(item.success?.type === 'folder');
  }

  /**
   * Diagnostic helper for tests/logging — surface the configured table /
   * partition prefix so misconfiguration is easy to spot.
   */
  describe(): { table: string, partitionPrefix: string } {
    return { table: this.tableName, partitionPrefix: this.partitionPrefix };
  }
}
