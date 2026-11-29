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
  DynamoDBTransactWriteInput,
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
  TransactWriteCommand: class TransactWriteCommand extends Command<DynamoDBTransactWriteInput> {},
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
const CONDITION = new RegExp(
  String.raw`^\s*(?:(attribute_exists|attribute_not_exists)\(\s*(${PATH})\s*\)|(${PATH})\s*=\s*(${VALUE}))\s*$`,
);
const KEY_CONDITION = new RegExp(String.raw`^\s*(${PATH})\s*=\s*(${VALUE})\s*(?:AND\s+(.+?))?\s*$`, 'i');
const BEGINS_WITH = new RegExp(String.raw`^begins_with\(\s*(${PATH})\s*,\s*(${VALUE})\s*\)$`);

/** DynamoDB's cap on the actions in one `TransactWriteItems` request. */
const MAX_TRANSACT_ITEMS = 100;

type Condition = (item: DynamoDBItem | undefined) => boolean;

/**
 * Compile a `ConditionExpression`: `attribute_exists(<path>)`,
 * `attribute_not_exists(<path>)` or `<path> = <value>`, evaluated against the
 * item as it is when the write applies (`undefined` when there is none, so
 * `=` is false). Placeholders resolve now, so unused ones fail validation
 * before any condition is checked, as on DynamoDB.
 */
const compileCondition = (expression: string, placeholders: Placeholders): Condition => {
  const match = CONDITION.exec(expression);
  if (!match) throw new Error(`InMemoryDynamoDBDocumentClient: unsupported ConditionExpression ${expression}`);
  if (match[1] !== undefined) {
    const attribute = placeholders.name(match[2]!);
    const wantPresent = match[1] === 'attribute_exists';
    return item => (item !== undefined && attribute in item) === wantPresent;
  }
  const attribute = placeholders.name(match[3]!);
  const value = placeholders.value(match[4]!);
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error('InMemoryDynamoDBDocumentClient: `=` is only modelled for string and number values');
  }
  return item => item !== undefined && item[attribute] === value;
};

const conditionalCheckFailed = () => awsError('ConditionalCheckFailedException', 'The conditional request failed');

/**
 * An in-memory DynamoDB table behind a `DynamoDBDocumentClientLike`, following
 * DynamoDB's semantics for the four commands `DdbStorageDataSource` sends:
 *
 * - Keys must be exactly the table's partition and sort key, both non-empty
 *   strings; anything else is a `ValidationException`. Unknown tables fail
 *   with `ResourceNotFoundException`.
 * - `Get` returns `{ Item }` or `{}`; `Delete` is idempotent.
 * - `Put` honours `attribute_exists(…)`, `attribute_not_exists(…)` and
 *   `<path> = :value` conditions, failing with
 *   `ConditionalCheckFailedException`.
 * - `TransactWrite` takes 1–100 `Put` / `ConditionCheck` actions on distinct
 *   items. It checks every condition first and applies every put or none;
 *   a failed condition cancels it with `TransactionCanceledException`,
 *   whose `CancellationReasons` hold one `Code` per action.
 * - `Query` takes `<pk> = :v`, optionally `AND begins_with(<sk>, :v)`, returns
 *   rows in UTF-8 sort-key order and pages through `ExclusiveStartKey` /
 *   `LastEvaluatedKey`. Like DynamoDB, a full page carries a
 *   `LastEvaluatedKey` even when nothing follows it.
 * - Unused `ExpressionAttributeNames` / `Values` are rejected, as DynamoDB does.
 *
 * Any other expression or command throws, so a datasource change that relies
 * on more of DynamoDB fails loudly here instead of passing against a fake that
 * silently ignores it.
 *
 * {@link beforeNextWrite} races a conflicting write in between a caller's
 * read and its write.
 */
export class InMemoryDynamoDBDocumentClient implements DynamoDBDocumentClientLike {
  /** Rows per table. */
  readonly tables = new Map<string, InMemoryDynamoDBTable>();
  /** Every command received, in order — for asserting on request shape. */
  readonly sent: object[] = [];
  private readonly schemas: Record<string, InMemoryDynamoDBKeySchema>;
  private readonly maxPageItems: number;
  private nextWriteHook: (() => Promise<void> | void) | undefined;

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

  /**
   * Run `hook` once, just before the next `Put`, `Delete` or `TransactWrite`
   * is applied: a write the hook makes lands between the caller's reads and
   * its write. The hook is cleared before it runs, so its own writes go
   * straight through.
   */
  beforeNextWrite(hook: () => Promise<void> | void): void {
    this.nextWriteHook = hook;
  }

  async send(command: object): Promise<unknown> {
    this.sent.push(command);
    const c = inMemoryDynamoDBCommands;
    const isWrite = command instanceof c.PutCommand || command instanceof c.DeleteCommand
      || command instanceof c.TransactWriteCommand;
    if (isWrite && this.nextWriteHook) {
      const hook = this.nextWriteHook;
      this.nextWriteHook = undefined;
      await hook();
    }
    if (command instanceof c.GetCommand) return this.get(command.input);
    if (command instanceof c.PutCommand) return this.put(command.input);
    if (command instanceof c.QueryCommand) return this.query(command.input);
    if (command instanceof c.DeleteCommand) return this.delete(command.input);
    if (command instanceof c.TransactWriteCommand) return this.transactWrite(command.input);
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

  /** Validate one conditional action and return its target key and compiled condition. */
  private prepare(
    input: {
      TableName: string,
      ConditionExpression?: string,
      ExpressionAttributeNames?: Record<string, string>,
      ExpressionAttributeValues?: DynamoDBItem,
    },
    key: DynamoDBItem,
    exactKey: boolean,
  ): { table: InMemoryDynamoDBTable, pk: string, sk: string, condition: Condition } {
    const { table, schema } = this.resolve(input.TableName);
    const [pk, sk] = this.keyOf(schema, key, exactKey);
    const placeholders = new Placeholders(input.ExpressionAttributeNames, input.ExpressionAttributeValues);
    const condition = input.ConditionExpression === undefined
      ? () => true
      : compileCondition(input.ConditionExpression, placeholders);
    placeholders.assertAllUsed();
    return { table, pk, sk, condition };
  }

  private write(table: InMemoryDynamoDBTable, pk: string, sk: string, item: DynamoDBItem): void {
    let partition = table.get(pk);
    if (!partition) table.set(pk, partition = new Map());
    partition.set(sk, structuredClone(item));
  }

  private put(input: DynamoDBPutInput): object {
    const { table, pk, sk, condition } = this.prepare(input, input.Item, false);
    if (!condition(table.get(pk)?.get(sk))) throw conditionalCheckFailed();
    this.write(table, pk, sk, input.Item);
    return {};
  }

  private transactWrite({ TransactItems }: DynamoDBTransactWriteInput): object {
    if (!Array.isArray(TransactItems) || TransactItems.length < 1 || TransactItems.length > MAX_TRANSACT_ITEMS) {
      throw validation(
        `1 validation error detected: Value at 'transactItems' failed to satisfy constraint: `
          + `Member must have length between 1 and ${MAX_TRANSACT_ITEMS}`,
      );
    }
    const targets = new Set<string>();
    const actions = TransactItems.map(action => {
      const kinds = Object.entries(action).filter(([, value]) => value !== undefined).map(([kind]) => kind);
      if (kinds.length !== 1) {
        throw validation('TransactItems can only contain one of Check, Put, Update or Delete');
      }
      let prepared: ReturnType<InMemoryDynamoDBDocumentClient['prepare']>;
      let tableName: string;
      let item: DynamoDBItem | undefined;
      if (action.Put) {
        prepared = this.prepare(action.Put, action.Put.Item, false);
        tableName = action.Put.TableName;
        item = action.Put.Item;
      } else if (action.ConditionCheck) {
        if (!action.ConditionCheck.ConditionExpression) {
          throw validation('ConditionExpression is required for a ConditionCheck');
        }
        prepared = this.prepare(action.ConditionCheck, action.ConditionCheck.Key, true);
        tableName = action.ConditionCheck.TableName;
      } else {
        throw new Error(`InMemoryDynamoDBDocumentClient: unsupported transaction action ${kinds[0]}`);
      }
      const target = JSON.stringify([tableName, prepared.pk, prepared.sk]);
      if (targets.has(target)) {
        throw validation('Transaction request cannot include multiple operations on one item');
      }
      targets.add(target);
      return { ...prepared, item };
    });
    const reasons = actions.map(({ table, pk, sk, condition }) =>
      condition(table.get(pk)?.get(sk))
        ? { Code: 'None' }
        : { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' }
    );
    if (reasons.some(reason => reason.Code !== 'None')) {
      throw Object.assign(
        awsError(
          'TransactionCanceledException',
          `Transaction cancelled, please refer cancellation reasons for specific reasons [${
            reasons.map(reason => reason.Code).join(', ')
          }]`,
        ),
        { CancellationReasons: reasons },
      );
    }
    for (const { table, pk, sk, item } of actions) {
      if (item) this.write(table, pk, sk, item);
    }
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
