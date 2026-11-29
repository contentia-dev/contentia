/**
 * The slice of the AWS SDK v3 DynamoDB Document Client API that
 * `DdbStorageRepository` uses, typed structurally so `contentia` never imports
 * `@aws-sdk/lib-dynamodb` itself. Callers pass in the real
 * `DynamoDBDocumentClient` and command classes; anything with the same shape
 * (a test double, a wrapper that adds tracing) works too.
 *
 * Attribute values are native JavaScript values (`string`, `number`, nested
 * objects), not `AttributeValue` maps: the Document Client does the
 * (un)marshalling. A plain `DynamoDBClient` from `@aws-sdk/client-dynamodb`
 * does not, so it can't be passed here directly.
 */

/** A DynamoDB item or key, attribute name → native value. */
export type DynamoDBItem = Record<string, unknown>;

export interface DynamoDBGetInput {
  TableName: string;
  Key: DynamoDBItem;
  ConsistentRead?: boolean;
}

export interface DynamoDBGetOutput {
  Item?: DynamoDBItem;
}

export interface DynamoDBPutInput {
  TableName: string;
  Item: DynamoDBItem;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: DynamoDBItem;
}

/** A condition on an item that a `TransactWriteItems` request checks but doesn't write. */
export interface DynamoDBConditionCheckInput {
  TableName: string;
  Key: DynamoDBItem;
  ConditionExpression: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: DynamoDBItem;
}

/** One action of a `TransactWriteItems` request; set exactly one field. */
export interface DynamoDBTransactWriteItem {
  Put?: DynamoDBPutInput;
  ConditionCheck?: DynamoDBConditionCheckInput;
}

/** A `TransactWriteItems` request: every action applies, or none does. */
export interface DynamoDBTransactWriteInput {
  TransactItems: DynamoDBTransactWriteItem[];
}

export interface DynamoDBQueryInput {
  TableName: string;
  KeyConditionExpression: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: DynamoDBItem;
  ExclusiveStartKey?: DynamoDBItem;
  ConsistentRead?: boolean;
}

export interface DynamoDBQueryOutput {
  Items?: DynamoDBItem[];
  /** Present when the result was cut off; pass it back as `ExclusiveStartKey`. */
  LastEvaluatedKey?: DynamoDBItem;
}

export interface DynamoDBDeleteInput {
  TableName: string;
  Key: DynamoDBItem;
}

/** The `DynamoDBDocumentClient.send(command)` surface of the AWS SDK v3. */
export interface DynamoDBDocumentClientLike {
  send(command: object): Promise<unknown>;
}

/**
 * The command classes from `@aws-sdk/lib-dynamodb`. Passing them in (rather
 * than importing them here) keeps the AWS SDK out of every bundle that doesn't
 * use DynamoDB.
 */
export interface DynamoDBCommands {
  GetCommand: new(input: DynamoDBGetInput) => object;
  PutCommand: new(input: DynamoDBPutInput) => object;
  QueryCommand: new(input: DynamoDBQueryInput) => object;
  DeleteCommand: new(input: DynamoDBDeleteInput) => object;
  TransactWriteCommand: new(input: DynamoDBTransactWriteInput) => object;
}
