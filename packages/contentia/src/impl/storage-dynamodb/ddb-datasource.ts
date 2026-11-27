import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  type ContentiaError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

import type {
  DynamoDBCommands,
  DynamoDBDocumentClientLike,
  DynamoDBGetOutput,
  DynamoDBItem,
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

  /** Write (or overwrite) a file row, ensuring every ancestor folder marker exists first. */
  async putFile(
    parentKey: string,
    name: string,
    content: string,
    extension: string,
  ): Promise<ContentiaResult<StorageItem>> {
    const ensured = await this.ensureFolderChain(parentKey);
    if (Result.isFailure(ensured)) return Result.fail(ensured.failure);

    // Preserve an existing `createdAt` if we are overwriting.
    const existing = await this.getItem(parentKey, name);
    if (Result.isFailure(existing)) return Result.fail(existing.failure);
    const createdAt = existing.success?.type === 'file' ? existing.success.createdAt : new Date().toISOString();

    const item: StorageItem = {
      type: 'file',
      name,
      parentKey: trimSlashes(parentKey),
      content,
      extension,
      createdAt,
      updatedAt: new Date().toISOString(),
      etag: newEtag(),
    };
    try {
      await this.client.send(
        new this.commands.PutCommand({
          TableName: this.tableName,
          Item: {
            [this.pkAttr]: this.pk(parentKey),
            [this.skAttr]: name,
            [TYPE_ATTR]: 'file',
            [CONTENT_ATTR]: content,
            [EXTENSION_ATTR]: extension,
            [CREATED_AT_ATTR]: item.createdAt,
            [UPDATED_AT_ATTR]: item.updatedAt,
            [ETAG_ATTR]: item.etag,
          },
        }),
      );
      return Result.succeed(item);
    } catch (error) {
      return Result.fail(mapError(error, `${parentKey}/${name}`, this.tableName));
    }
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
