import type { StorageContractCase } from 'contentia/storage/testing';

import { type ArangoCursorResponse, ArangoDataSource } from '../arango-datasource.js';
import { ArangoStorageRepository } from '../arango-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory ArangoDB HTTP fake. It answers the three endpoints the data
// source uses, and only the AQL shapes the repository sends:
//
//   POST /_db/{db}/_api/cursor               → AQL query
//   POST /_db/{db}/_api/document/{coll}      → insert with ?overwriteMode=…
//   GET  /_db/{db}/_api/document/{coll}/{k}  → read by _key
//
// It is as strict as ArangoDB where the repository depends on it:
//
//   - Collections must exist; anything else is 404 with errorNum 1203.
//   - A missing document is 404 with errorNum 1202, for reads, UPDATE and REMOVE.
//   - A `_key` outside ArangoDB's allowed characters, or over 254 bytes, is 400/1221.
//   - A duplicate `_key` is 409/1210; a `_rev` precondition that fails is 409/1200.
//   - Error bodies are `{ error, code, errorNum, errorMessage }`.
// ---------------------------------------------------------------------------

export const FAKE_ARANGO_URL = 'https://arango.test:8529';
export const FAKE_ARANGO_DATABASE = 'test-db';

export interface FakeArangoDoc {
  _key: string;
  _id: string;
  _rev: string;
  [field: string]: unknown;
}

/** One request the fake received. `query` is the AQL with whitespace collapsed. */
export interface FakeArangoRequest {
  readonly method: string;
  readonly path: string;
  readonly searchParams: URLSearchParams;
  readonly query?: string;
  readonly bindVars?: Record<string, unknown>;
  readonly body?: unknown;
}

export interface FakeArangoOptions {
  readonly url?: string;
  readonly database?: string;
  /** The exact `Authorization` header every request must carry; others get 401. Unset: no check. */
  readonly authorization?: string;
  /** Collections that exist. Default `contentia_files` and `contentia_folders`. */
  readonly collections?: readonly string[];
}

export interface FakeArango {
  readonly url: string;
  readonly database: string;
  readonly fetch: typeof fetch;
  /** collection name → `_key` → document. */
  readonly collections: Map<string, Map<string, FakeArangoDoc>>;
  /** Every request received, in order, including intercepted ones. */
  readonly requests: FakeArangoRequest[];
  /** Normalised AQL of every cursor request, in order. */
  aql(): string[];
  /**
   * Run `hook` before the fake handles each request. Return a `Response` to answer it yourself,
   * or `undefined` to let the fake handle it (after any state changes the hook made).
   */
  intercept(hook: (request: FakeArangoRequest) => Response | undefined): void;
}

const VALID_KEY = /^[A-Za-z0-9_\-:.@()+,=;$!*'%]{1,254}$/;

class ArangoFailure extends Error {
  constructor(readonly status: number, readonly errorNum: number, message: string) {
    super(message);
  }
}

const errorResponse = (status: number, errorNum: number, errorMessage: string): Response =>
  new Response(JSON.stringify({ error: true, code: status, errorNum, errorMessage }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** An ArangoDB-shaped error response, for intercept hooks. */
export const arangoErrorResponse = errorResponse;

export const createFakeArango = (options: FakeArangoOptions = {}): FakeArango => {
  const url = options.url ?? FAKE_ARANGO_URL;
  const database = options.database ?? FAKE_ARANGO_DATABASE;
  const collections = new Map<string, Map<string, FakeArangoDoc>>(
    (options.collections ?? ['contentia_files', 'contentia_folders']).map(name => [name, new Map()]),
  );
  const requests: FakeArangoRequest[] = [];
  const hooks: Array<(request: FakeArangoRequest) => Response | undefined> = [];
  let revCounter = 0;
  const nextRev = (): string => `_${(++revCounter).toString(36)}`;

  const collection = (name: string): Map<string, FakeArangoDoc> => {
    const coll = collections.get(name);
    if (!coll) throw new ArangoFailure(404, 1203, `collection or view not found: ${name}`);
    return coll;
  };

  const insert = (collName: string, doc: Record<string, unknown>, overwriteMode: string): FakeArangoDoc | null => {
    const coll = collection(collName);
    const key = doc['_key'];
    if (typeof key !== 'string' || !VALID_KEY.test(key)) {
      throw new ArangoFailure(400, 1221, `illegal document key: ${String(key)}`);
    }
    const existing = coll.get(key);
    if (existing) {
      if (overwriteMode === 'ignore') return null;
      if (overwriteMode === 'conflict') {
        throw new ArangoFailure(409, 1210, `unique constraint violated - in index primary; conflicting key: ${key}`);
      }
    }
    const base = overwriteMode === 'update' && existing ? existing : {};
    const stored: FakeArangoDoc = { ...base, ...doc, _key: key, _id: `${collName}/${key}`, _rev: nextRev() };
    coll.set(key, stored);
    return stored;
  };

  const update = (
    collName: string,
    key: string,
    rev: string | undefined,
    changes: Record<string, unknown>,
  ): FakeArangoDoc => {
    const coll = collection(collName);
    const existing = coll.get(key);
    if (!existing) throw new ArangoFailure(404, 1202, 'document not found');
    if (rev !== undefined && existing._rev !== rev) {
      throw new ArangoFailure(409, 1200, 'conflict, _rev values do not match');
    }
    const updated: FakeArangoDoc = { ...existing, ...changes, _key: key, _id: existing._id, _rev: nextRev() };
    coll.set(key, updated);
    return updated;
  };

  const evalAql = (q: string, bindVars: Record<string, unknown>): unknown[] => {
    let m = q.match(
      /^FOR doc IN (\w+) FILTER doc\.type == @type AND doc\.parent == @parent AND doc\.name == @name LIMIT 1 RETURN doc$/,
    );
    if (m) {
      const found = [...collection(m[1]!).values()].find(
        d => d['type'] === bindVars['type'] && d['parent'] === bindVars['parent'] && d['name'] === bindVars['name'],
      );
      return found ? [found] : [];
    }

    m = q.match(/^FOR doc IN (\w+) LIMIT 1 RETURN doc$/);
    if (m) return [...collection(m[1]!).values()].slice(0, 1);

    m = q.match(/^FOR doc IN (\w+) FILTER doc\.parent == @parent LIMIT 1 RETURN doc$/);
    if (m) return [...collection(m[1]!).values()].filter(d => d['parent'] === bindVars['parent']).slice(0, 1);

    m = q.match(/^FOR doc IN (\w+) FILTER doc\.parent == @parent RETURN doc$/);
    if (m) return [...collection(m[1]!).values()].filter(d => d['parent'] === bindVars['parent']);

    m = q.match(/^INSERT @doc INTO (\w+) RETURN NEW$/);
    if (m) return [insert(m[1]!, bindVars['doc'] as Record<string, unknown>, 'conflict')];

    m = q.match(/^FOR f IN @folders INSERT f INTO (\w+) OPTIONS \{ overwriteMode: "ignore" \}$/);
    if (m) {
      for (const doc of bindVars['folders'] as Array<Record<string, unknown>>) insert(m[1]!, doc, 'ignore');
      return [];
    }

    m = q.match(/^UPDATE @key WITH @changes IN (\w+) RETURN NEW$/);
    if (m) {
      return [update(m[1]!, String(bindVars['key']), undefined, bindVars['changes'] as Record<string, unknown>)];
    }

    m = q.match(
      /^UPDATE \{ _key: @key, _rev: @rev \} WITH @changes IN (\w+) OPTIONS \{ ignoreRevs: false \} RETURN NEW$/,
    );
    if (m) {
      return [
        update(
          m[1]!,
          String(bindVars['key']),
          String(bindVars['rev']),
          bindVars['changes'] as Record<string, unknown>,
        ),
      ];
    }

    m = q.match(/^FOR doc IN (\w+) FILTER doc\.path IN @paths REMOVE doc IN (\w+) RETURN OLD\._key$/);
    if (m) {
      const coll = collection(m[1]!);
      const paths = bindVars['paths'] as string[];
      const removed: string[] = [];
      for (const [key, doc] of coll) {
        if (paths.includes(doc['path'] as string)) {
          coll.delete(key);
          removed.push(key);
        }
      }
      return removed;
    }

    m = q.match(/^REMOVE @key IN (\w+) RETURN OLD\._key$/);
    if (m) {
      const coll = collection(m[1]!);
      const key = String(bindVars['key']);
      if (!coll.delete(key)) throw new ArangoFailure(404, 1202, 'document not found');
      return [key];
    }

    throw new ArangoFailure(400, 1501, `fake: unrecognised AQL: ${q.slice(0, 200)}`);
  };

  const handle = (request: FakeArangoRequest): Response => {
    const dbPrefix = `/_db/${database}/_api`;
    if (!request.path.startsWith(`${dbPrefix}/`)) return errorResponse(404, 1228, 'database not found');
    const rest = request.path.slice(dbPrefix.length);

    if (request.method === 'POST' && rest === '/cursor') {
      const envelope: ArangoCursorResponse<unknown> = {
        result: evalAql(request.query ?? '', request.bindVars ?? {}),
        hasMore: false,
        error: false,
        code: 201,
      };
      return new Response(JSON.stringify(envelope), { status: 201 });
    }

    let m = rest.match(/^\/document\/([^/]+)\/([^/]+)$/);
    if (m && request.method === 'GET') {
      const doc = collection(decodeURIComponent(m[1]!)).get(decodeURIComponent(m[2]!));
      if (!doc) return errorResponse(404, 1202, 'document not found');
      return new Response(JSON.stringify(doc), { status: 200 });
    }

    m = rest.match(/^\/document\/([^/]+)$/);
    if (m && request.method === 'POST') {
      const collName = decodeURIComponent(m[1]!);
      const doc = request.body as Record<string, unknown>;
      const stored = insert(collName, doc, request.searchParams.get('overwriteMode') ?? 'conflict');
      if (!stored) {
        const existing = collection(collName).get(doc['_key'] as string)!;
        return new Response(JSON.stringify({ _id: existing._id, _key: existing._key, _rev: existing._rev }), {
          status: 202,
        });
      }
      return new Response(JSON.stringify({ _id: stored._id, _key: stored._key, _rev: stored._rev, new: stored }), {
        status: 202,
      });
    }

    return errorResponse(404, 404, 'unknown path');
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input as URL).toString();
    if (!href.startsWith(url)) return new Response('unknown host', { status: 404 });
    const u = new URL(href);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    const cursor = method === 'POST' && u.pathname.endsWith('/_api/cursor')
      ? body as { query: string, bindVars?: Record<string, unknown> }
      : undefined;
    const request: FakeArangoRequest = {
      method,
      path: u.pathname,
      searchParams: u.searchParams,
      body,
      ...(cursor ? { query: cursor.query.replace(/\s+/g, ' ').trim(), bindVars: cursor.bindVars ?? {} } : {}),
    };
    requests.push(request);
    for (const hook of hooks) {
      const answer = hook(request);
      if (answer) return answer;
    }
    if (options.authorization !== undefined && headers['Authorization'] !== options.authorization) {
      return errorResponse(401, 11, 'not authorized to execute this request');
    }
    try {
      return handle(request);
    } catch (err) {
      if (err instanceof ArangoFailure) return errorResponse(err.status, err.errorNum, err.message);
      throw err;
    }
  };

  return {
    url,
    database,
    fetch: fakeFetch,
    collections,
    requests,
    aql: () => requests.flatMap(r => (r.query === undefined ? [] : [r.query])),
    intercept: hook => {
      hooks.push(hook);
    },
  };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const arangoContractCase: StorageContractCase = {
  name: 'ArangoStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const fake = createFakeArango();
    const dataSource = new ArangoDataSource({
      url: fake.url,
      database: fake.database,
      auth: { bearer: 'test-token' },
      fetch: fake.fetch,
    });
    return new ArangoStorageRepository({
      dataSource,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
