import type { StorageContractCase } from 'contentia/storage/testing';

import { jsonSerializer } from '../../../serializers/storage-serializers-json/index.js';
import type {
  DynamoDBCommands,
  DynamoDBDeleteInput,
  DynamoDBDocumentClientLike,
  DynamoDBGetInput,
  DynamoDBGetOutput,
  DynamoDBItem,
  DynamoDBPutInput,
  DynamoDBQueryInput,
  DynamoDBQueryOutput,
} from '../ddb-client.js';
import { DdbStorageRepository } from '../ddb-storage-repository.js';

class Command<I> {
  constructor(readonly input: I) {}
}

/** Command classes shaped like `@aws-sdk/lib-dynamodb`'s, for the in-memory client. */
export const inMemoryDynamoDBCommands = {
  GetCommand: class GetCommand extends Command<DynamoDBGetInput> {},
  PutCommand: class PutCommand extends Command<DynamoDBPutInput> {},
  QueryCommand: class QueryCommand extends Command<DynamoDBQueryInput> {},
  DeleteCommand: class DeleteCommand extends Command<DynamoDBDeleteInput> {},
} satisfies DynamoDBCommands;

/** Attribute names of a table's composite primary key. Both keys are strings. */
export interface InMemoryDynamoDBKeySchema {
  partitionKey: string;
  sortKey: string;
}

export interface InMemoryDynamoDBOptions {
  /** The tables that exist, by name. Any other `TableName` fails with `ResourceNotFoundException`. */
  tables: Record<string, InMemoryDynamoDBKeySchema>;
  /**
   * Items per `Query` page before the result is cut off with a
   * `LastEvaluatedKey`, standing in for DynamoDB's 1 MB page limit. Defaults
   * to no limit.
   */
  maxPageItems?: number;
}

/** A table's rows: partition-key value → sort-key value → item. */
export type InMemoryDynamoDBTable = Map<string, Map<string, DynamoDBItem>>;

const awsError = (name: string, message: string, httpStatusCode = 400) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });

const validation = (message: string) => awsError('ValidationException', message);

const encoder = new TextEncoder();

/** DynamoDB orders string sort keys by their UTF-8 bytes. */
const compareSortKeys = (a: string, b: string): number => {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return x.length - y.length;
};

/**
 * Resolves `#name` / `:value` placeholders against an expression's maps and
 * remembers which ones were used: DynamoDB rejects requests that pass unused
 * placeholders.
 */
class Placeholders {
  private readonly usedNames = new Set<string>();
  private readonly usedValues = new Set<string>();

  constructor(
    private readonly names: Record<string, string> = {},
    private readonly values: DynamoDBItem = {},
  ) {}

  name(token: string): string {
    if (!token.startsWith('#')) return token;
    const name = this.names[token];
    if (name === undefined) {
      throw validation(
        `An expression attribute name used in the document path is not defined; attribute name: ${token}`,
      );
    }
    this.usedNames.add(token);
    return name;
  }

  value(token: string): unknown {
    if (!(token in this.values)) {
      throw validation(`An expression attribute value used in expression is not defined; attribute value: ${token}`);
    }
    this.usedValues.add(token);
    return this.values[token];
  }

  assertAllUsed(): void {
    const unusedNames = Object.keys(this.names).filter(n => !this.usedNames.has(n));
    if (unusedNames.length > 0) {
      throw validation(
        `Value provided in ExpressionAttributeNames unused in expressions: keys: {${unusedNames.join(', ')}}`,
      );
    }
    const unusedValues = Object.keys(this.values).filter(v => !this.usedValues.has(v));
    if (unusedValues.length > 0) {
      throw validation(
        `Value provided in ExpressionAttributeValues unused in expressions: keys: {${unusedValues.join(', ')}}`,
      );
    }
  }
}

const PATH = String.raw`#?[A-Za-z0-9_]+`;
const VALUE = String.raw`:[A-Za-z0-9_]+`;
const CONDITION = new RegExp(String.raw`^\s*(attribute_exists|attribute_not_exists)\(\s*(${PATH})\s*\)\s*$`);
const KEY_CONDITION = new RegExp(String.raw`^\s*(${PATH})\s*=\s*(${VALUE})\s*(?:AND\s+(.+?))?\s*$`, 'i');
const BEGINS_WITH = new RegExp(String.raw`^begins_with\(\s*(${PATH})\s*,\s*(${VALUE})\s*\)$`);

/**
 * An in-memory DynamoDB table behind a `DynamoDBDocumentClientLike`, following
 * DynamoDB's semantics for the four commands `DdbStorageDataSource` sends:
 *
 * - Keys must be exactly the table's partition and sort key, both non-empty
 *   strings; anything else is a `ValidationException`. Unknown tables fail
 *   with `ResourceNotFoundException`.
 * - `Get` returns `{ Item }` or `{}`; `Delete` is idempotent.
 * - `Put` honours `attribute_exists(…)` / `attribute_not_exists(…)` conditions,
 *   failing with `ConditionalCheckFailedException`.
 * - `Query` takes `<pk> = :v`, optionally `AND begins_with(<sk>, :v)`, returns
 *   rows in UTF-8 sort-key order and pages through `ExclusiveStartKey` /
 *   `LastEvaluatedKey`. Like DynamoDB, a full page carries a
 *   `LastEvaluatedKey` even when nothing follows it.
 * - Unused `ExpressionAttributeNames` / `Values` are rejected, as DynamoDB does.
 *
 * Any other expression or command throws, so a datasource change that relies
 * on more of DynamoDB fails loudly here instead of passing against a fake that
 * silently ignores it.
 */
export class InMemoryDynamoDBDocumentClient implements DynamoDBDocumentClientLike {
  /** Rows per table. */
  readonly tables = new Map<string, InMemoryDynamoDBTable>();
  /** Every command received, in order — for asserting on request shape. */
  readonly sent: object[] = [];
  private readonly schemas: Record<string, InMemoryDynamoDBKeySchema>;
  private readonly maxPageItems: number;

  constructor(options: InMemoryDynamoDBOptions) {
    this.schemas = options.tables;
    this.maxPageItems = options.maxPageItems ?? Number.POSITIVE_INFINITY;
    for (const name of Object.keys(options.tables)) this.tables.set(name, new Map());
  }

  /** The rows of `name`, for seeding and assertions. */
  table(name: string): InMemoryDynamoDBTable {
    const table = this.tables.get(name);
    if (!table) throw new Error(`InMemoryDynamoDBDocumentClient: no table ${name}`);
    return table;
  }

  async send(command: object): Promise<unknown> {
    this.sent.push(command);
    const c = inMemoryDynamoDBCommands;
    if (command instanceof c.GetCommand) return this.get(command.input);
    if (command instanceof c.PutCommand) return this.put(command.input);
    if (command instanceof c.QueryCommand) return this.query(command.input);
    if (command instanceof c.DeleteCommand) return this.delete(command.input);
    throw new Error(`InMemoryDynamoDBDocumentClient: unsupported command ${command.constructor.name}`);
  }

  private resolve(tableName: string): { table: InMemoryDynamoDBTable, schema: InMemoryDynamoDBKeySchema } {
    const schema = this.schemas[tableName];
    if (!schema) {
      throw awsError('ResourceNotFoundException', `Requested resource not found: Table: ${tableName} not found`);
    }
    return { table: this.table(tableName), schema };
  }

  /** Validate a full primary key (or an item's key attributes) and return its two values. */
  private keyOf(schema: InMemoryDynamoDBKeySchema, item: DynamoDBItem, exact: boolean): [string, string] {
    if (exact && Object.keys(item).length !== 2) {
      throw validation('The provided key element does not match the schema');
    }
    const pk = item[schema.partitionKey];
    const sk = item[schema.sortKey];
    if (typeof pk !== 'string' || typeof sk !== 'string') {
      throw validation('The provided key element does not match the schema');
    }
    if (pk === '' || sk === '') {
      throw validation('The AttributeValue for a key attribute cannot contain an empty string value.');
    }
    return [pk, sk];
  }

  private get({ TableName, Key }: DynamoDBGetInput): DynamoDBGetOutput {
    const { table, schema } = this.resolve(TableName);
    const [pk, sk] = this.keyOf(schema, Key, true);
    const item = table.get(pk)?.get(sk);
    return item ? { Item: structuredClone(item) } : {};
  }

  private put({ TableName, Item, ConditionExpression, ExpressionAttributeNames }: DynamoDBPutInput): object {
    const { table, schema } = this.resolve(TableName);
    const [pk, sk] = this.keyOf(schema, Item, false);
    const placeholders = new Placeholders(ExpressionAttributeNames);
    const existing = table.get(pk)?.get(sk);
    if (ConditionExpression !== undefined) {
      const match = CONDITION.exec(ConditionExpression);
      if (!match) {
        throw new Error(`InMemoryDynamoDBDocumentClient: unsupported ConditionExpression ${ConditionExpression}`);
      }
      const attribute = placeholders.name(match[2]);
      const present = existing !== undefined && attribute in existing;
      if (present !== (match[1] === 'attribute_exists')) {
        throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
      }
    }
    placeholders.assertAllUsed();
    let partition = table.get(pk);
    if (!partition) table.set(pk, partition = new Map());
    partition.set(sk, structuredClone(Item));
    return {};
  }

  private query(input: DynamoDBQueryInput): DynamoDBQueryOutput {
    const { table, schema } = this.resolve(input.TableName);
    const placeholders = new Placeholders(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const match = KEY_CONDITION.exec(input.KeyConditionExpression);
    if (!match) {
      throw new Error(
        `InMemoryDynamoDBDocumentClient: unsupported KeyConditionExpression ${input.KeyConditionExpression}`,
      );
    }
    if (placeholders.name(match[1]) !== schema.partitionKey) {
      throw validation('Query condition missed key schema element: ' + schema.partitionKey);
    }
    const pk = placeholders.value(match[2]);
    let skPrefix: string | undefined;
    if (match[3] !== undefined) {
      const sortCondition = BEGINS_WITH.exec(match[3]);
      if (!sortCondition) throw new Error(`InMemoryDynamoDBDocumentClient: unsupported sort key condition ${match[3]}`);
      if (placeholders.name(sortCondition[1]) !== schema.sortKey) {
        throw validation('Query key condition not supported');
      }
      const prefix = placeholders.value(sortCondition[2]);
      if (typeof prefix !== 'string') {
        throw validation(
          'Invalid KeyConditionExpression: Incorrect operand type for operator or function: begins_with',
        );
      }
      skPrefix = prefix;
    }
    placeholders.assertAllUsed();
    if (typeof pk !== 'string') throw validation('Condition parameter type does not match schema type');

    let rows = [...(table.get(pk) ?? new Map<string, DynamoDBItem>()).entries()]
      .filter(([sk]) => skPrefix === undefined || sk.startsWith(skPrefix))
      .sort(([a], [b]) => compareSortKeys(a, b));

    if (input.ExclusiveStartKey) {
      const [startPk, startSk] = this.keyOf(schema, input.ExclusiveStartKey, true);
      if (startPk !== pk) throw validation('The provided starting key is invalid');
      rows = rows.filter(([sk]) => compareSortKeys(sk, startSk) > 0);
    }

    const page = rows.slice(0, this.maxPageItems);
    const full = page.length === this.maxPageItems;
    const last = page.at(-1);
    return {
      Items: page.map(([, item]) => structuredClone(item)),
      LastEvaluatedKey: full && last ? { [schema.partitionKey]: pk, [schema.sortKey]: last[0] } : undefined,
    };
  }

  private delete({ TableName, Key }: DynamoDBDeleteInput): object {
    const { table, schema } = this.resolve(TableName);
    const [pk, sk] = this.keyOf(schema, Key, true);
    const partition = table.get(pk);
    partition?.delete(sk);
    if (partition?.size === 0) table.delete(pk);
    return {};
  }
}

export const ddbContractCase: StorageContractCase = {
  name: 'DdbStorageRepository (in-memory DynamoDB client)',
  makeRepo: async () =>
    new DdbStorageRepository({
      client: new InMemoryDynamoDBDocumentClient({
        tables: { 'storage-table': { partitionKey: 'PK', sortKey: 'SK' } },
        // Small pages so every listing in the contract crosses a page boundary.
        maxPageItems: 2,
      }),
      commands: inMemoryDynamoDBCommands,
      tableName: 'storage-table',
      serializerRegistry: { json: jsonSerializer },
      defaultFileExtension: 'json',
    }),
  // Folders are explicit marker rows, so a missing folder is told apart from
  // an empty one and reported with a recoverable NotFoundError.
  missingFolderBehavior: 'warning',
};
