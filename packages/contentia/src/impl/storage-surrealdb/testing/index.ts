import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type SurqlStatementResult, SurrealDbDataSource } from '../surrealdb-datasource.js';
import { SurrealDbStorageRepository } from '../surrealdb-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory SurrealDB fake.
//
// Speaks `POST /rpc` with the `query` method, the way SurrealDB does: the
// body is `{id, method: 'query', params: [surql, vars]}`, the answer is
// `{id, result: [...]}` with one `{status, time, result}` entry per
// statement. Requests need the `Surreal-NS` / `Surreal-DB` headers and the
// test token.
//
// Handles only the SurQL fragments the repository emits, dispatched by
// fingerprint:
//
//   BEGIN TRANSACTION / COMMIT TRANSACTION   (a failed statement inside
//                                             rolls the whole lot back)
//   CREATE  type::record($table, $id) CONTENT $value
//   UPDATE  type::record($table, $id) MERGE $merge WHERE revision = $revision
//   UPDATE  type::record($table, $id) MERGE $merge WHERE revision = NONE
//   DELETE  type::record($table, $id)
//   SELECT  * FROM <table> WHERE type = "file" AND parent = $parent AND name = $name LIMIT 1
//   SELECT  * FROM <table> WHERE parent = $parent
//   SELECT  id FROM <table> [WHERE path = $path | WHERE parent = $parent] LIMIT 1
//
// Anything else (including the pre-3.0 `type::thing`) is a parse error.
//
// `onceBeforeStatement` runs a hook just before a statement is evaluated, so
// a test can land a concurrent write between the repository's check and its
// write.
// ---------------------------------------------------------------------------

export const SURREAL_API = 'http://surreal.test:8000';
export const SURREAL_NS = 'cms_ns';
export const SURREAL_DB = 'cms_db';
export const SURREAL_TOKEN = 'surreal_test_jwt';

export interface SurrealRecord {
  id: string;
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  type: 'file' | 'folder';
  revision?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SurrealRequest {
  readonly surql: string;
  readonly vars: Record<string, unknown>;
  /** Request headers, names lower-cased. */
  readonly headers: Record<string, string>;
}

export interface InMemorySurrealDb {
  readonly fetch: typeof fetch;
  /** Records keyed by `<table>:<path>`. */
  readonly store: Map<string, SurrealRecord>;
  /** Every query that reached the fake, in order. */
  readonly requests: SurrealRequest[];
  /** CREATE / UPDATE / DELETE statements that ran inside a transaction. */
  readonly stats: { transactionWrites: number };
  /**
   * Run `run` once, just before the first statement that `when` accepts is evaluated. `statement`
   * has its whitespace collapsed; `vars` are the request's variables, renamed ones included.
   */
  onceBeforeStatement(when: (statement: string, vars: Record<string, unknown>) => boolean, run: () => void): void;
}

const makeId = (table: string, path: string): string => `${table}:${path}`;

const result = (status: 'OK' | 'ERR', value: unknown, kind?: string): SurqlStatementResult => ({
  status,
  time: '1ms',
  result: value,
  ...(kind ? { kind } : {}),
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const createInMemorySurrealDb = (): InMemorySurrealDb => {
  let store = new Map<string, SurrealRecord>();
  const requests: SurrealRequest[] = [];
  const stats = { transactionWrites: 0 };
  const statementHooks: Array<{
    when: (statement: string, vars: Record<string, unknown>) => boolean,
    run: () => void,
  }> = [];

  const beforeStatement = (statement: string, vars: Record<string, unknown>): void => {
    const normalized = statement.replace(/\s+/g, ' ').trim();
    const index = statementHooks.findIndex(hook => hook.when(normalized, vars));
    if (index === -1) return;
    const [hook] = statementHooks.splice(index, 1);
    hook!.run();
  };

  const evalStatement = (stmt: string, vars: Record<string, unknown>, inTransaction: boolean): SurqlStatementResult => {
    const trimmed = stmt.replace(/\s+/g, ' ').trim();
    const text = (name: string): string => String(vars[name]);
    const write = () => {
      if (inTransaction) stats.transactionWrites += 1;
    };

    let m = trimmed.match(/^CREATE type::record\(\$(\w+), \$(\w+)\) CONTENT \$(\w+)$/i);
    if (m) {
      const table = text(m[1]!);
      const path = text(m[2]!);
      const value = vars[m[3]!] as Omit<SurrealRecord, 'id'>;
      const id = makeId(table, path);
      if (store.has(id)) {
        return result('ERR', `Database record \`${table}:⟨${path}⟩\` already exists`, 'AlreadyExists');
      }
      store.set(id, { ...value, id });
      write();
      return result('OK', [{ ...value, id }]);
    }

    m = trimmed.match(/^UPDATE type::record\(\$(\w+), \$(\w+)\) MERGE \$(\w+) WHERE revision = (NONE|\$\w+)$/i);
    if (m) {
      const id = makeId(text(m[1]!), text(m[2]!));
      const existing = store.get(id);
      // UPDATE never creates a record; a WHERE that doesn't hold matches nothing.
      const expected = m[4]!.toUpperCase() === 'NONE' ? undefined : vars[m[4]!.slice(1)];
      if (!existing || existing.revision !== expected) return result('OK', []);
      const merged = { ...existing, ...(vars[m[3]!] as Partial<SurrealRecord>) };
      store.set(id, merged);
      write();
      return result('OK', [merged]);
    }

    m = trimmed.match(/^DELETE type::record\(\$(\w+), \$(\w+)\)$/i);
    if (m) {
      store.delete(makeId(text(m[1]!), text(m[2]!)));
      write();
      return result('OK', []);
    }

    const inTable = (table: string) => [...store.values()].filter(r => r.id.startsWith(`${table}:`));

    m = trimmed.match(/^SELECT \* FROM (\w+) WHERE type = "file" AND parent = \$(\w+) AND name = \$(\w+) LIMIT 1$/i);
    if (m) {
      const parent = text(m[2]!);
      const name = text(m[3]!);
      return result(
        'OK',
        inTable(m[1]!).filter(r => r.type === 'file' && r.parent === parent && r.name === name).slice(0, 1),
      );
    }

    m = trimmed.match(/^SELECT \* FROM (\w+) WHERE parent = \$(\w+)$/i);
    if (m) {
      const parent = text(m[2]!);
      return result('OK', inTable(m[1]!).filter(r => r.parent === parent));
    }

    m = trimmed.match(/^SELECT id FROM (\w+)(?: WHERE (path|parent) = \$(\w+))? LIMIT 1$/i);
    if (m) {
      const field = m[2] as 'path' | 'parent' | undefined;
      const value = m[3] ? text(m[3]) : undefined;
      const rows = inTable(m[1]!).filter(r => field === undefined || r[field] === value);
      return result('OK', rows.slice(0, 1).map(r => ({ id: r.id })));
    }

    return result('ERR', `Parse error: unexpected query ${trimmed.slice(0, 100)}`);
  };

  const run = (surql: string, vars: Record<string, unknown>): SurqlStatementResult[] => {
    const stmts = surql.split(';').map(s => s.trim()).filter(s => s.length > 0);
    const results: SurqlStatementResult[] = [];
    let transaction: { start: number, snapshot: Map<string, SurrealRecord> } | null = null;
    for (const stmt of stmts) {
      if (/^BEGIN TRANSACTION$/i.test(stmt)) {
        transaction = { start: results.length + 1, snapshot: new Map(store) };
        results.push(result('OK', null));
        continue;
      }
      if (/^COMMIT TRANSACTION$/i.test(stmt) && transaction) {
        const inner = results.slice(transaction.start);
        if (inner.some(r => r.status === 'ERR')) {
          // A failed statement cancels the whole transaction.
          store = transaction.snapshot;
          for (let i = transaction.start; i < results.length; i += 1) {
            if (results[i]!.status === 'OK') {
              results[i] = result('ERR', 'The query was not executed due to a failed transaction');
            }
          }
        }
        results.push(result('OK', null));
        transaction = null;
        continue;
      }
      beforeStatement(stmt, vars);
      results.push(evalStatement(stmt, vars, transaction !== null));
    }
    return results;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
    if (url.origin !== SURREAL_API || url.pathname !== '/rpc' || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('not found', { status: 404 });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    if (headers['authorization'] !== `Bearer ${SURREAL_TOKEN}`) {
      return json({ id: null, error: { code: -32000, kind: 'NotAllowed', message: 'Authentication failed' } }, 401);
    }

    let body: { id?: unknown, method?: string, params?: [string, Record<string, unknown>?] };
    try {
      body = JSON.parse(init?.body as string) as typeof body;
    } catch {
      return json({ id: null, error: { code: -32700, kind: 'Validation', message: 'Parse error' } }, 400);
    }
    if (body.method !== 'query' || typeof body.params?.[0] !== 'string') {
      return json({ id: body.id, error: { code: -32602, kind: 'Validation', message: 'Invalid params' } });
    }
    if (headers['surreal-ns'] !== SURREAL_NS || headers['surreal-db'] !== SURREAL_DB) {
      return json({
        id: body.id,
        error: { code: -32000, kind: 'Configuration', message: 'Specify a namespace and database to use' },
      });
    }

    const [surql, vars = {}] = body.params;
    requests.push({ surql, vars, headers });
    return json({ id: body.id, result: run(surql, vars) });
  };

  return {
    fetch: fetchImpl,
    get store() {
      return store;
    },
    requests,
    stats,
    onceBeforeStatement: (when, run) => {
      statementHooks.push({ when, run });
    },
  };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const surrealdbContractCase: StorageContractCase = {
  name: 'SurrealDbStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const surreal = createInMemorySurrealDb();
    const ds = new SurrealDbDataSource({
      url: SURREAL_API,
      namespace: SURREAL_NS,
      database: SURREAL_DB,
      auth: { token: SURREAL_TOKEN },
      fetch: surreal.fetch,
    });
    return new SurrealDbStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
