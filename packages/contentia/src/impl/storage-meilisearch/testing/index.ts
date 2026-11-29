import type { StorageContractCase } from 'contentia/storage/testing';

import { MeiliDataSource, type MeiliDocument } from '../meilisearch-datasource.js';
import { MeiliStorageRepository } from '../meilisearch-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory MeiliSearch, per-instance state. It holds to the behaviour the
// repository has to cope with on the real service:
//
//  - Every write is a task. It's applied only when processed: a task reports
//    `enqueued` on its first status poll, and on the next poll it (and every
//    task before it) is processed in order and reports `succeeded` or
//    `failed`. A read that doesn't wait for the task misses the write.
//  - A document id may only hold `A-Z a-z 0-9 - _` and at most 511 bytes;
//    otherwise the whole batch fails with `invalid_document_id`.
//  - Filters only work on filterable attributes, and `=` on strings is
//    case-insensitive. `= ""` matches nothing: the docs don't say it matches
//    an empty string.
//  - Search returns at most `maxTotalHits` (1000) hits, whatever the offset;
//    `documents/fetch` isn't capped. Both default to `limit: 20`.
// ---------------------------------------------------------------------------

export const MEILI_TEST_URL = 'https://meilisearch.test:7700';
export const MEILI_TEST_API_KEY = 'meili_master_test';

const MAX_TOTAL_HITS = 1000;

export interface MockMeiliIndex {
  primaryKey: string;
  filterableAttributes: string[];
  documents: Map<string, MeiliDocument>;
}

export interface MockMeili {
  readonly fetch: typeof fetch;
  /** Index uid → applied state. Seed fixtures here directly. */
  readonly indexes: Map<string, MockMeiliIndex>;
  /** Tasks accepted but not yet processed. */
  readonly pendingTasks: () => number;
  readonly calls: { getTask: number, search: number, fetchDocuments: number, upsert: number, bulkDelete: number };
  /** The id array of the most recent `delete-batch`. */
  readonly lastBulkDeleteIds: () => string[] | null;
}

interface Task {
  readonly uid: number;
  readonly indexUid: string;
  readonly type: string;
  readonly enqueuedAt: string;
  /** Applies the write; returns an error code to fail the task instead. */
  readonly apply: () => { code: string, message: string } | undefined;
  status: 'enqueued' | 'succeeded' | 'failed';
  error?: { code: string, message: string, type: string };
  polled: boolean;
}

type Predicate = (doc: MeiliDocument) => boolean;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const apiError = (status: number, code: string, message: string) =>
  json({ message, code, type: 'invalid_request', link: `https://docs.meilisearch.com/errors#${code}` }, status);

const validDocumentId = (id: unknown): boolean =>
  (typeof id === 'number' && Number.isInteger(id))
  || (typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) && new TextEncoder().encode(id).byteLength <= 511);

/** The filter shape the repository sends: `field = "value"` clauses joined by `AND`. */
const parseFilter = (filter: string, filterable: readonly string[]): Predicate | { error: string } => {
  const predicates: Predicate[] = [];
  for (const clause of filter.split(/\s+AND\s+/)) {
    const m = clause.match(/^(\w+)\s*=\s*"((?:\\.|[^"\\])*)"$/);
    if (!m) return { error: `unrecognised filter clause: ${clause}` };
    const [, field, raw] = m;
    if (!filterable.includes(field!)) return { error: `Attribute \`${field}\` is not filterable.` };
    const value = raw!.replace(/\\(.)/g, '$1').toLowerCase();
    predicates.push(doc => {
      const actual = (doc as unknown as Record<string, unknown>)[field!];
      // The docs don't say `= ""` matches an empty string, so it never does here.
      return typeof actual === 'string' && value !== '' && actual.toLowerCase() === value;
    });
  }
  return doc => predicates.every(p => p(doc));
};

export const createMockMeili = (): MockMeili => {
  const indexes = new Map<string, MockMeiliIndex>();
  const tasks: Task[] = [];
  const calls = { getTask: 0, search: 0, fetchDocuments: 0, upsert: 0, bulkDelete: 0 };
  let lastBulkDeleteIds: string[] | null = null;

  const enqueue = (indexUid: string, type: string, apply: Task['apply']): Response => {
    const task: Task = {
      uid: tasks.length,
      indexUid,
      type,
      enqueuedAt: new Date().toISOString(),
      apply,
      status: 'enqueued',
      polled: false,
    };
    tasks.push(task);
    return json({ taskUid: task.uid, indexUid, status: 'enqueued', type, enqueuedAt: task.enqueuedAt }, 202);
  };

  const processUpTo = (uid: number): void => {
    for (const task of tasks) {
      if (task.uid > uid) break;
      if (task.status !== 'enqueued') continue;
      const failure = task.apply();
      if (failure) {
        task.status = 'failed';
        task.error = { ...failure, type: 'invalid_request' };
      } else {
        task.status = 'succeeded';
      }
    }
  };

  /** Applying a write to an index that doesn't exist yet creates it, as Meilisearch does. */
  const indexFor = (uid: string): MockMeiliIndex => {
    let index = indexes.get(uid);
    if (!index) {
      index = { primaryKey: 'id', filterableAttributes: [], documents: new Map() };
      indexes.set(uid, index);
    }
    return index;
  };

  const filtered = (index: MockMeiliIndex, filter: string | undefined): MeiliDocument[] | Response => {
    const docs = [...index.documents.values()];
    if (!filter) return docs;
    const pred = parseFilter(filter, index.filterableAttributes);
    if (typeof pred !== 'function') return apiError(400, 'invalid_document_filter', pred.error);
    return docs.filter(pred);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!url.startsWith(MEILI_TEST_URL)) return new Response('not found', { status: 404 });
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== `Bearer ${MEILI_TEST_API_KEY}`) {
      return apiError(401, 'invalid_api_key', 'The provided API key is invalid.');
    }
    const path = new URL(url).pathname;
    const body = init?.body === undefined ? undefined : JSON.parse(init.body as string) as unknown;

    let m = path.match(/^\/tasks\/(\d+)$/);
    if (m && method === 'GET') {
      calls.getTask += 1;
      const task = tasks[Number(m[1])];
      if (!task) return apiError(404, 'task_not_found', `Task \`${m[1]}\` not found.`);
      if (task.status === 'enqueued') {
        if (!task.polled) task.polled = true;
        else processUpTo(task.uid);
      }
      return json({
        uid: task.uid,
        indexUid: task.indexUid,
        status: task.status,
        type: task.type,
        enqueuedAt: task.enqueuedAt,
        ...(task.error ? { error: task.error } : {}),
      });
    }

    if (path === '/indexes' && method === 'POST') {
      const { uid, primaryKey } = body as { uid: string, primaryKey: string };
      return enqueue(uid, 'indexCreation', () => {
        if (indexes.has(uid)) return { code: 'index_already_exists', message: `Index \`${uid}\` already exists.` };
        indexes.set(uid, { primaryKey, filterableAttributes: [], documents: new Map() });
        return undefined;
      });
    }

    m = path.match(/^\/indexes\/([^/]+)(\/.*)?$/);
    if (!m) return new Response('not found', { status: 404 });
    const uid = decodeURIComponent(m[1]!);
    const rest = m[2] ?? '';
    const index = indexes.get(uid);

    if (rest === '' && method === 'GET') {
      if (!index) return apiError(404, 'index_not_found', `Index \`${uid}\` not found.`);
      return json({ uid, primaryKey: index.primaryKey });
    }

    if (rest === '/settings/filterable-attributes' && method === 'PUT') {
      return enqueue(uid, 'settingsUpdate', () => {
        indexFor(uid).filterableAttributes = body as string[];
        return undefined;
      });
    }

    if (rest === '/documents' && (method === 'PUT' || method === 'POST')) {
      calls.upsert += 1;
      const docs = body as MeiliDocument[];
      return enqueue(uid, 'documentAdditionOrUpdate', () => {
        const target = indexFor(uid);
        const bad = docs.find(doc => !validDocumentId((doc as unknown as Record<string, unknown>)[target.primaryKey]));
        if (bad) {
          return {
            code: 'invalid_document_id',
            message: `Document identifier \`${JSON.stringify(bad.id)}\` is invalid. A document identifier can be `
              + 'of type integer or string, only composed of alphanumeric characters (a-z A-Z 0-9), hyphens (-) '
              + 'and underscores (_), and can not be more than 511 bytes.',
          };
        }
        for (const doc of docs) {
          // PUT adds or updates (fields merge); POST adds or replaces.
          const previous = method === 'PUT' ? target.documents.get(doc.id) : undefined;
          target.documents.set(doc.id, { ...previous, ...doc });
        }
        return undefined;
      });
    }

    if (rest === '/documents/delete-batch' && method === 'POST') {
      calls.bulkDelete += 1;
      const ids = body as string[];
      lastBulkDeleteIds = ids;
      return enqueue(uid, 'documentDeletion', () => {
        for (const id of ids) indexFor(uid).documents.delete(id);
        return undefined;
      });
    }

    if (!index) return apiError(404, 'index_not_found', `Index \`${uid}\` not found.`);

    if (rest === '/search' && method === 'POST') {
      calls.search += 1;
      const { filter, offset = 0, limit = 20 } = body as { filter?: string, offset?: number, limit?: number };
      const docs = filtered(index, filter);
      if (docs instanceof Response) return docs;
      const reachable = docs.slice(0, MAX_TOTAL_HITS);
      return json({
        hits: reachable.slice(offset, offset + limit),
        offset,
        limit,
        estimatedTotalHits: reachable.length,
      });
    }

    if (rest === '/documents/fetch' && method === 'POST') {
      calls.fetchDocuments += 1;
      const { filter, offset = 0, limit = 20 } = body as { filter?: string, offset?: number, limit?: number };
      const docs = filtered(index, filter);
      if (docs instanceof Response) return docs;
      return json({ results: docs.slice(offset, offset + limit), offset, limit, total: docs.length });
    }

    m = rest.match(/^\/documents\/([^/]+)$/);
    if (m && method === 'GET') {
      const doc = index.documents.get(decodeURIComponent(m[1]!));
      if (!doc) return apiError(404, 'document_not_found', `Document \`${m[1]}\` not found.`);
      return json(doc);
    }

    return new Response('not found', { status: 404 });
  };

  return {
    fetch: fetchImpl,
    indexes,
    pendingTasks: () => tasks.filter(t => t.status === 'enqueued').length,
    calls,
    lastBulkDeleteIds: () => lastBulkDeleteIds,
  };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const meilisearchContractCase: StorageContractCase = {
  name: 'MeiliStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo(): Promise<MeiliStorageRepository> {
    const mock = createMockMeili();
    const ds = new MeiliDataSource({
      url: MEILI_TEST_URL,
      auth: { apiKey: MEILI_TEST_API_KEY },
      fetch: mock.fetch,
      taskTimeoutMs: 2000,
      taskPollIntervalMs: 0,
    });
    return new MeiliStorageRepository({
      dataSource: ds,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
