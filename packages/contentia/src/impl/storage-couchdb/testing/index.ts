import type { StorageContractCase } from 'contentia/storage/testing';

import { CouchDbDataSource, type StorageDoc } from '../couchdb-datasource.js';
import { CouchDbStorageRepository } from '../couchdb-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory CouchDB fake — per-instance state so every makeRepo() call gets
// a fully isolated document store.
//
// Endpoints:
//
//   HEAD /db/{id}                  → 200 with ETag _rev / 404
//   GET  /db/{id}                  → full doc or 404
//   PUT  /db/{id}                  → create or update; 409 when the _rev isn't
//                                    the current one (including a _rev for a
//                                    missing doc, or none for an existing one)
//   POST /db/_find {selector}      → Mango query, default limit 25
//   POST /db/_bulk_docs {docs}     → per-doc writes, same conflict rule
//
// The Mango evaluator handles exactly the operators the repository emits:
// plain field equality, $or, $and, $in and $eq.
// ---------------------------------------------------------------------------

export const COUCH_BASE = 'https://couch.contract.test/cms';
export const COUCH_USER = 'admin';
export const COUCH_PASS = 'password';
const expectedAuth = `Basic ${btoa(`${COUCH_USER}:${COUCH_PASS}`)}`;

type Predicate = (doc: StorageDoc) => boolean;

/**
 * The document id in `/{db}/{path}`, or `undefined` when `path` is an
 * attachment path. CouchDB reads a raw `/` as `/{doc}/{attachment}`, so a
 * document id with a slash has to arrive encoded as `%2F`.
 */
export const couchDocIdFromPath = (path: string): string | undefined =>
  path.includes('/') ? undefined : decodeURIComponent(path);

/** What the fakes answer for an attachment path: they don't model attachments. */
export const attachmentPathResponse = (path: string): Response =>
  new Response(
    JSON.stringify({ error: 'bad_request', reason: `"${path}" is an attachment path; encode "/" in the id as %2F` }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );

const valueMatches = (docValue: unknown, expected: unknown): boolean => {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    const ops = expected as Record<string, unknown>;
    for (const [op, opVal] of Object.entries(ops)) {
      if (op === '$in' && Array.isArray(opVal)) {
        if (!opVal.includes(docValue)) return false;
      } else if (op === '$eq') {
        if (docValue !== opVal) return false;
      } else {
        throw new Error(`unsupported operator: ${op}`);
      }
    }
    return true;
  }
  return docValue === expected;
};

const makeSelector = (selector: Record<string, unknown>): Predicate => {
  const subs: Predicate[] = [];
  for (const [k, v] of Object.entries(selector)) {
    if (k === '$or' && Array.isArray(v)) {
      const inner = (v as Record<string, unknown>[]).map(makeSelector);
      subs.push(doc => inner.some(p => p(doc)));
    } else if (k === '$and' && Array.isArray(v)) {
      const inner = (v as Record<string, unknown>[]).map(makeSelector);
      subs.push(doc => inner.every(p => p(doc)));
    } else {
      subs.push(doc => valueMatches((doc as unknown as Record<string, unknown>)[k], v));
    }
  }
  return doc => subs.every(p => p(doc));
};

const conflict = (): Response =>
  new Response(JSON.stringify({ error: 'conflict', reason: 'Document update conflict.' }), {
    status: 409,
    headers: { 'content-type': 'application/json' },
  });

export interface InMemoryCouchDb {
  readonly fetch: typeof fetch;
  /** Live documents keyed by `_id`. */
  readonly docs: Map<string, StorageDoc>;
  /** How many `_find` and `_bulk_docs` requests were made. */
  readonly calls: { find: number, bulkDocs: number };
}

export const createInMemoryCouchDb = (): InMemoryCouchDb => {
  const docs = new Map<string, StorageDoc>();
  const calls = { find: 0, bulkDocs: 0 };
  let revCounter = 0;

  const nextRev = (oldRev?: string): string => {
    revCounter += 1;
    const generation = oldRev ? Number(oldRev.split('-')[0]!) + 1 : 1;
    return `${generation}-mock${revCounter.toString(16).padStart(8, '0')}`;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : (input as URL).toString();
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== expectedAuth) return new Response('Unauthorized', { status: 401 });

    const path = url.pathname.replace(/^\/cms\/?/, '');

    if (method === 'POST' && path === '_find') {
      calls.find += 1;
      const body = JSON.parse(init?.body as string) as {
        selector: Record<string, unknown>,
        limit?: number,
        sort?: Array<Record<string, 'asc' | 'desc'>>,
      };
      const predicate = makeSelector(body.selector);
      const allDocs = [...docs.values()].filter(d => predicate(d));
      if (body.sort) {
        const [sortSpec] = body.sort;
        if (sortSpec) {
          const [[field, dir]] = Object.entries(sortSpec);
          allDocs.sort((a, b) => {
            const va = String((a as unknown as Record<string, unknown>)[field!]);
            const vb = String((b as unknown as Record<string, unknown>)[field!]);
            return (dir === 'desc' ? -1 : 1) * va.localeCompare(vb);
          });
        }
      }
      const limited = allDocs.slice(0, body.limit ?? 25);
      return new Response(JSON.stringify({ docs: limited }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'POST' && path === '_bulk_docs') {
      calls.bulkDocs += 1;
      const body = JSON.parse(init?.body as string) as {
        docs: Array<Partial<StorageDoc> & { _id: string, _rev?: string, _deleted?: boolean }>,
      };
      const results = body.docs.map(doc => {
        if (doc._deleted) {
          const current = docs.get(doc._id);
          if (!current) return { id: doc._id, error: 'not_found', reason: 'missing' };
          if (current._rev !== doc._rev) {
            return { id: doc._id, error: 'conflict', reason: 'Document update conflict.' };
          }
          docs.delete(doc._id);
          return { id: doc._id, rev: nextRev(current._rev), ok: true };
        }
        const current = docs.get(doc._id);
        if (current?._rev !== doc._rev) {
          return { id: doc._id, error: 'conflict', reason: 'Document update conflict.' };
        }
        const newRev = nextRev(current?._rev);
        docs.set(doc._id, { ...(doc as StorageDoc), _rev: newRev });
        return { id: doc._id, rev: newRev, ok: true };
      });
      return new Response(JSON.stringify(results), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (path && !path.startsWith('_')) {
      const id = couchDocIdFromPath(path);
      if (id === undefined) return attachmentPathResponse(path);

      if (method === 'HEAD') {
        const doc = docs.get(id);
        if (!doc) return new Response(null, { status: 404 });
        return new Response(null, { status: 200, headers: { etag: `"${doc._rev}"` } });
      }

      if (method === 'GET') {
        const doc = docs.get(id);
        if (!doc) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'PUT') {
        const body = JSON.parse(init?.body as string) as Partial<StorageDoc> & { _rev?: string };
        const current = docs.get(id);
        if (current?._rev !== body._rev) return conflict();
        if (current) {
          const newRev = nextRev(current._rev);
          docs.set(id, { ...(body as StorageDoc), _id: id, _rev: newRev });
          return new Response(JSON.stringify({ id, rev: newRev, ok: true }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        const newRev = nextRev();
        docs.set(id, { ...(body as StorageDoc), _id: id, _rev: newRev });
        return new Response(JSON.stringify({ id, rev: newRev, ok: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    return new Response('not found', { status: 404 });
  };

  return { fetch: fetchImpl, docs, calls };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const couchdbContractCase: StorageContractCase = {
  name: 'CouchDbStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo(): Promise<CouchDbStorageRepository> {
    const couch = createInMemoryCouchDb();
    const ds = new CouchDbDataSource({
      auth: { basic: { username: COUCH_USER, password: COUCH_PASS } },
      url: COUCH_BASE,
      fetch: couch.fetch,
    });
    return new CouchDbStorageRepository({
      dataSource: ds,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
