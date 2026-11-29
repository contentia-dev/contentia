import type { StorageContractCase } from 'contentia/storage/testing';

import { type FirestoreFields, toFirestoreFields } from '../firestore-datasource.js';
import { FirestoreStorageRepository } from '../firestore-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Firestore REST API. Handles the alternating collection/document
// path scheme the repository emits, and models the parts of Firestore the
// repository relies on:
//
//   - `updateTime` "increases monotonically with each change to the
//     document", at microsecond precision;
//   - `PATCH` and each write of a `:commit` honour `currentDocument.exists`
//     (ALREADY_EXISTS / NOT_FOUND) and `currentDocument.updateTime`
//     (FAILED_PRECONDITION); a commit applies all its writes or none;
//   - read-write transactions (`:beginTransaction`, `:batchGet` and
//     `:runQuery` with a `transaction`, `:commit`, `:rollback`) under
//     optimistic concurrency: a commit fails with ABORTED when a document
//     the transaction read, or the result of a query it ran, changed since.
//     That is how Firestore keeps transactions serializable without locks;
//     with pessimistic locks the other writer waits instead, and the outcome
//     is the same serial order;
//   - errors use Google's JSON error body, `{ error: { code, message, status } }`.
// ---------------------------------------------------------------------------

const DB = '(default)';

interface StoredDoc {
  fields: FirestoreFields;
  createTime: string;
  updateTime: string;
}

export interface MockFirestoreOptions {
  readonly projectId: string;
  /** Must end in `/v1`. */
  readonly apiUrl: string;
}

export interface MockFirestore {
  /** Documents by wire path under `documents/`, e.g. `contentia/a/items/b.md`. */
  readonly docs: Map<string, StoredDoc>;
  /** Ids of the transactions begun and neither committed, aborted nor rolled back. */
  readonly openTransactions: ReadonlySet<string>;
  readonly fetch: typeof fetch;
}

/** What a transaction read: a document's `updateTime` (`null` when missing), or a query's result. */
type TransactionRead =
  | { readonly kind: 'doc', readonly path: string, readonly updateTime: string | null }
  | { readonly kind: 'query', readonly collection: string, readonly result: string };

/** A `Write` of a commit, as the REST API takes it. */
interface WireWrite {
  readonly update?: { readonly name: string, readonly fields?: FirestoreFields };
  readonly delete?: string;
  readonly currentDocument?: { readonly exists?: boolean, readonly updateTime?: string };
}

export const createMockFirestore = ({ projectId, apiUrl }: MockFirestoreOptions): MockFirestore => {
  const docs = new Map<string, StoredDoc>();
  const transactions = new Map<string, TransactionRead[]>();
  let transactionCounter = 0;
  const database = `${new URL(apiUrl).pathname}/projects/${projectId}/databases/${encodeURIComponent(DB)}`;
  const prefix = `${database}/documents/`;

  // Microseconds since the epoch of the last write, so every write gets a later time.
  let lastMicros = 0;
  const nextTimestamp = (): string => {
    lastMicros = Math.max(Date.now() * 1000, lastMicros + 1);
    const iso = new Date(Math.floor(lastMicros / 1000)).toISOString(); // …T12:00:00.123Z
    return `${iso.slice(0, -1)}${String(lastMicros % 1000).padStart(3, '0')}Z`;
  };

  const fullName = (path: string) => `projects/${projectId}/databases/${DB}/documents/${path}`;

  const json = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });

  const error = (code: number, status: string, message: string) =>
    json({ error: { code, message, status } }, { status: code });

  const asDocument = (path: string, doc: StoredDoc) => ({
    name: fullName(path),
    fields: doc.fields,
    createTime: doc.createTime,
    updateTime: doc.updateTime,
  });

  // Document paths have an odd number of segments; collection paths an even one.
  const isCollectionPath = (path: string): boolean => path.split('/').length % 2 === 1;

  /** The wire path of a resource name, `projects/.../documents/<path>`. */
  const pathOfName = (name: string): string => name.slice(fullName('').length);

  /** Paths of the documents directly in `collection`, in name order, as Firestore returns them. */
  const childrenOf = (collection: string): string[] =>
    [...docs.keys()]
      .filter(docPath =>
        docPath.startsWith(`${collection}/`) && docPath.slice(collection.length + 1).split('/').length === 1
      )
      .sort();

  /** Everything a query over `collection` could see, to tell whether its result changed. */
  const queryFingerprint = (collection: string): string =>
    childrenOf(collection).map(docPath => `${docPath}@${docs.get(docPath)?.updateTime}`).join('\n');

  const readBody = <T>(init: RequestInit | undefined): T => JSON.parse((init?.body as string) ?? '{}') as T;

  const invalidTransaction = () => error(400, 'INVALID_ARGUMENT', 'Transaction is invalid or has expired.');

  /** `:beginTransaction`, `:batchGet`, `:commit` and `:rollback`, on the database. */
  const databaseRpc = (rpc: string, init: RequestInit | undefined): Response => {
    if (rpc === 'beginTransaction') {
      const transaction = btoa(`transaction-${++transactionCounter}`);
      transactions.set(transaction, []);
      return json({ transaction });
    }

    if (rpc === 'rollback') {
      const { transaction = '' } = readBody<{ transaction?: string }>(init);
      if (!transactions.delete(transaction)) return invalidTransaction();
      return json({});
    }

    if (rpc === 'batchGet') {
      const { documents = [], transaction } = readBody<{ documents?: string[], transaction?: string }>(init);
      if (documents.length === 0) return error(400, 'INVALID_ARGUMENT', 'documents must not be empty');
      const reads = transaction === undefined ? undefined : transactions.get(transaction);
      if (transaction !== undefined && !reads) return invalidTransaction();
      const readTime = new Date().toISOString();
      return json(documents.map(name => {
        const path = pathOfName(name);
        const doc = docs.get(path);
        reads?.push({ kind: 'doc', path, updateTime: doc?.updateTime ?? null });
        return doc ? { found: asDocument(path, doc), readTime } : { missing: name, readTime };
      }));
    }

    if (rpc === 'commit') {
      const { writes = [], transaction } = readBody<{ writes?: WireWrite[], transaction?: string }>(init);
      if (transaction !== undefined) {
        const reads = transactions.get(transaction);
        if (!reads) return invalidTransaction();
        transactions.delete(transaction);
        const changed = reads.some(read =>
          read.kind === 'doc'
            ? (docs.get(read.path)?.updateTime ?? null) !== read.updateTime
            : queryFingerprint(read.collection) !== read.result
        );
        if (changed) {
          return error(
            409,
            'ABORTED',
            'Aborted due to cross-transaction contention. This occurs when multiple transactions attempt to '
              + 'access the same data, requiring Firestore to abort at least one in order to enforce serializability.',
          );
        }
      }
      // Writes apply in order to a staged copy, and land together only if every precondition holds.
      const staged = new Map(docs);
      const now = nextTimestamp();
      const writeResults: Array<{ updateTime?: string }> = [];
      for (const write of writes) {
        const name = write.update?.name ?? write.delete ?? '';
        const path = pathOfName(name);
        const existing = staged.get(path);
        const precondition = write.currentDocument;
        if (precondition?.exists === false && existing) {
          return error(409, 'ALREADY_EXISTS', `Document already exists: ${name}`);
        }
        if (precondition?.exists === true && !existing) {
          return error(404, 'NOT_FOUND', `No document to update: ${name}`);
        }
        if (precondition?.updateTime !== undefined && existing?.updateTime !== precondition.updateTime) {
          return error(400, 'FAILED_PRECONDITION', 'the stored version does not match the required base version');
        }
        if (write.update) {
          staged.set(path, {
            fields: write.update.fields ?? {},
            createTime: existing?.createTime ?? now,
            updateTime: now,
          });
          writeResults.push({ updateTime: now });
        } else {
          staged.delete(path);
          writeResults.push({});
        }
      }
      docs.clear();
      for (const [path, doc] of staged) docs.set(path, doc);
      return json({ writeResults, commitTime: now });
    }

    return error(501, 'UNIMPLEMENTED', rpc);
  };

  /** `:runQuery` for the items of the document at `parent` (or of the root collection). */
  const runQuery = (parent: string, init: RequestInit | undefined): Response => {
    const { structuredQuery, transaction } = readBody<{
      structuredQuery?: { from?: Array<{ collectionId: string }>, limit?: number },
      transaction?: string,
    }>(init);
    const collectionId = structuredQuery?.from?.[0]?.collectionId;
    if (!collectionId) return error(400, 'INVALID_ARGUMENT', 'structuredQuery.from is required');
    const reads = transaction === undefined ? undefined : transactions.get(transaction);
    if (transaction !== undefined && !reads) return invalidTransaction();
    const collection = parent === '' ? collectionId : `${parent}/${collectionId}`;
    reads?.push({ kind: 'query', collection, result: queryFingerprint(collection) });
    const readTime = new Date().toISOString();
    const results = childrenOf(collection).slice(0, structuredQuery?.limit ?? Infinity);
    if (results.length === 0) return json([{ readTime }]);
    return json(results.map(docPath => ({ document: asDocument(docPath, docs.get(docPath)!), readTime })));
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.pathname.startsWith(`${database}/documents:`)) {
      const rpc = url.pathname.slice(`${database}/documents:`.length);
      return rpc === 'runQuery' ? runQuery('', init) : databaseRpc(rpc, init);
    }
    if (!url.pathname.startsWith(prefix)) return error(404, 'NOT_FOUND', 'bad route');
    const path = url.pathname.slice(prefix.length);

    if (method === 'POST' && path.endsWith(':runQuery')) return runQuery(path.slice(0, -':runQuery'.length), init);

    if (method === 'GET' && isCollectionPath(path)) {
      return json({ documents: childrenOf(path).map(docPath => asDocument(docPath, docs.get(docPath)!)) });
    }

    if (method === 'GET') {
      const doc = docs.get(path);
      if (!doc) return error(404, 'NOT_FOUND', `Document "${fullName(path)}" not found.`);
      return json(asDocument(path, doc));
    }

    if (method === 'PATCH') {
      const existing = docs.get(path);
      const exists = url.searchParams.get('currentDocument.exists');
      const updateTime = url.searchParams.get('currentDocument.updateTime');
      if (exists === 'false' && existing) {
        return error(409, 'ALREADY_EXISTS', `Document already exists: ${fullName(path)}`);
      }
      if (exists === 'true' && !existing) return error(404, 'NOT_FOUND', `No document to update: ${fullName(path)}`);
      if (updateTime !== null && existing?.updateTime !== updateTime) {
        return error(400, 'FAILED_PRECONDITION', 'the stored version does not match the required base version');
      }
      const body = JSON.parse((init?.body as string) ?? '{}') as { fields?: FirestoreFields };
      const now = nextTimestamp();
      const doc = { fields: body.fields ?? {}, createTime: existing?.createTime ?? now, updateTime: now };
      docs.set(path, doc);
      return json(asDocument(path, doc));
    }

    if (method === 'DELETE') {
      docs.delete(path);
      return json({});
    }

    return error(501, 'UNIMPLEMENTED', `${method} ${url.pathname}`);
  };

  return {
    docs,
    get openTransactions() {
      return new Set(transactions.keys());
    },
    fetch: fetchImpl,
  };
};

const PROJECT = 'contract-test-project';
const API_URL = 'https://mock.firestore.contract/v1';

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
  },
});

export const firestoreContractCase: StorageContractCase = {
  name: 'FirestoreStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockFirestore({ projectId: PROJECT, apiUrl: API_URL });
    return new FirestoreStorageRepository({
      auth: { accessToken: 'ya29.fake' },
      projectId: PROJECT,
      apiUrl: API_URL,
      fetch: mock.fetch,
      rootCollection: 'contentia',
      itemsCollection: 'items',
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};

export { toFirestoreFields };
