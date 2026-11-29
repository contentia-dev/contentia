import type { StorageSerializerRegistry } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { D1StorageRepository } from '../d1-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Cloudflare D1 REST API.
//
//   POST /accounts/:accountId/d1/database/:databaseId/query
//   Body:  { sql: string, params: unknown[] }  or  { batch: [{ sql, params }] }
//   Reply: { success: true, errors: [], messages: [], result: [{ results, success, meta }] }
//
// It evaluates the fixed set of statements the repository emits against a map
// keyed by the primary key (parent_key, name), and models the D1 behaviour the
// repository relies on:
//
//   - the table's constraints: the (parent_key, name) primary key and
//     UNIQUE (parent_key, stem), where NULL stems never collide; a violation
//     fails with SQLite's `UNIQUE constraint failed` message;
//   - a `batch` body runs as one transaction, one result per statement: when
//     a statement fails, every statement of the batch is rolled back;
//   - a `LIKE` / `GLOB` pattern longer than 50 bytes fails the query;
//   - more than 100 bound parameters fails the query.
//
// A failed statement comes back as HTTP 400 with `success: false` and the
// message in `errors[]`. Unknown SQL fails too, so a query the fake doesn't
// model can't pass silently.
// ---------------------------------------------------------------------------

export const D1_FAKE_ACCOUNT_ID = 'fake-account';
export const D1_FAKE_DATABASE_ID = 'fake-db';
export const D1_FAKE_API_URL = 'https://d1-fake.internal/client/v4';
export const D1_FAKE_TOKEN = 'd1-fake-token';
export const D1_FAKE_TABLE = 'contentia_storage';

/** D1's limit on the length of a `LIKE` or `GLOB` pattern, in bytes. */
export const D1_MAX_LIKE_PATTERN_BYTES = 50;
/** D1's limit on bound parameters per query. */
export const D1_MAX_BOUND_PARAMETERS = 100;

export interface D1FakeRow {
  parent_key: string;
  name: string;
  /** Files only: the name without its extension. */
  stem?: string | null;
  type: 'file' | 'folder';
  extension: string | null;
  content: string | null;
  created_at: string;
  updated_at: string;
  etag: string;
}

export interface D1Fake {
  /** The table, keyed by {@link d1RowKey}. Tests may seed or inspect it directly. */
  readonly rows: Map<string, D1FakeRow>;
  readonly fetch: typeof fetch;
  /** Every statement received, in order; a batch adds one entry per statement. */
  readonly queries: Array<{ sql: string, params: unknown[] }>;
  /** Every request, as its statements; `batch` when it was a `{ batch }` body. */
  readonly requests: Array<{ batch: boolean, statements: Array<{ sql: string, params: unknown[] }> }>;
  /**
   * Called for each statement of a request before any of them runs. Return a
   * response to send it instead of running the request; a test can also
   * write to `rows` here, which lands before the request's transaction.
   */
  respond?: (query: { sql: string, params: unknown[] }) => Response | undefined;
}

export const d1RowKey = (parentKey: string, name: string): string => `${parentKey}\u0000${name}`;

const COLUMNS = [
  'parent_key',
  'name',
  'stem',
  'type',
  'extension',
  'content',
  'created_at',
  'updated_at',
  'etag',
] as const;

class SqlError extends Error {}

const checkLimits = (sql: string, params: unknown[]): void => {
  if (params.length > D1_MAX_BOUND_PARAMETERS) throw new SqlError('too many SQL variables: SQLITE_ERROR');
  // The n-th `?` binds params[n]; check the pattern bound to every `LIKE ?` / `GLOB ?`.
  const placeholders: number[] = [];
  for (let i = 0; i < sql.length; i += 1) if (sql[i] === '?') placeholders.push(i);
  const re = /\b(?:LIKE|GLOB)\s+\?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const pattern = String(params[placeholders.indexOf(sql.indexOf('?', m.index))] ?? '');
    if (new TextEncoder().encode(pattern).length > D1_MAX_LIKE_PATTERN_BYTES) {
      throw new SqlError('LIKE or GLOB pattern too complex: SQLITE_ERROR');
    }
  }
};

export const createD1Fake = (): D1Fake => {
  const rows = new Map<string, D1FakeRow>();
  const restore = (snapshot: Map<string, D1FakeRow>) => {
    rows.clear();
    for (const [k, v] of snapshot) rows.set(k, v);
  };

  const project = (columnList: string, matched: D1FakeRow[]): Array<Record<string, unknown>> => {
    if (columnList.trim() === '*') return matched.map(r => ({ ...r }));
    if (columnList.trim() === '1') return matched.map(() => ({ 1: 1 }));
    const cols = columnList.split(',').map(c => c.trim());
    for (const c of cols) {
      if (!(COLUMNS as readonly string[]).includes(c)) throw new SqlError(`no such column: ${c}: SQLITE_ERROR`);
    }
    return matched.map(r => Object.fromEntries(cols.map(c => [c, r[c as keyof D1FakeRow]])));
  };

  const insert = (row: D1FakeRow, ignoreConflict: boolean): number => {
    const k = d1RowKey(row.parent_key, row.name);
    const stem = row.stem ?? null;
    const sameStem = stem !== null
      && [...rows.values()].some(r => r.parent_key === row.parent_key && (r.stem ?? null) === stem);
    if (rows.has(k) || sameStem) {
      if (ignoreConflict) return 0;
      const columns = rows.has(k) ? 'parent_key, name' : 'parent_key, stem';
      throw new SqlError(
        `UNIQUE constraint failed: ${
          columns.split(', ').map(c => `${D1_FAKE_TABLE}.${c}`).join(', ')
        }: SQLITE_CONSTRAINT`,
      );
    }
    rows.set(k, row);
    return 1;
  };

  const run = (rawSql: string, params: unknown[]): { results: Array<Record<string, unknown>>, changes: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    checkLimits(sql, params);
    const p = (i: number) => (params[i] === null || params[i] === undefined ? null : String(params[i]));
    const all = () => [...rows.values()];
    let m: RegExpMatchArray | null;

    if (/^CREATE TABLE/i.test(sql)) return { results: [], changes: 0 };

    m = sql.match(/^SELECT (.+?) FROM "\w+" WHERE parent_key = \? AND name = \?$/i);
    if (m) {
      const row = rows.get(d1RowKey(p(0)!, p(1)!));
      return { results: project(m[1]!, row ? [row] : []), changes: 0 };
    }

    m = sql.match(/^SELECT (.+?) FROM "\w+" WHERE parent_key = \? AND stem = \?$/i);
    if (m) {
      const matched = all().filter(r => r.parent_key === p(0) && (r.stem ?? null) === p(1));
      return { results: project(m[1]!, matched), changes: 0 };
    }

    m = sql.match(/^SELECT (.+?) FROM "\w+" WHERE parent_key = \?( LIMIT 1)?$/i);
    if (m) {
      const matched = all().filter(r => r.parent_key === p(0));
      return { results: project(m[1]!, m[2] ? matched.slice(0, 1) : matched), changes: 0 };
    }

    m = sql.match(/^INSERT INTO "\w+" \(([^)]+)\) VALUES (.+?)( ON CONFLICT DO NOTHING)?$/i);
    if (m) {
      const cols = m[1]!.split(',').map(c => c.trim());
      const tuples = m[2]!.match(/\([^)]*\)/g) ?? [];
      let changes = 0;
      tuples.forEach((_, t) => {
        const row: Record<string, unknown> = { stem: null, extension: null, content: null };
        cols.forEach((c, i) => {
          row[c] = params[t * cols.length + i] ?? null;
        });
        changes += insert(row as unknown as D1FakeRow, Boolean(m![3]));
      });
      return { results: [], changes };
    }

    m = sql.match(
      /^UPDATE "\w+" SET content = \?, updated_at = \?, etag = \? WHERE parent_key = \? AND name = \?( AND etag = \?)? RETURNING etag$/i,
    );
    if (m) {
      const k = d1RowKey(p(3)!, p(4)!);
      const r = rows.get(k);
      if (!r || (m[1] && r.etag !== p(5))) return { results: [], changes: 0 };
      rows.set(k, { ...r, content: p(0), updated_at: p(1)!, etag: p(2)! });
      return { results: [{ etag: p(2) }], changes: 1 };
    }

    m = sql.match(/^DELETE FROM "\w+" WHERE parent_key = \? AND name = \? RETURNING name$/i);
    if (m) {
      const k = d1RowKey(p(0)!, p(1)!);
      const r = rows.get(k);
      if (!r) return { results: [], changes: 0 };
      rows.delete(k);
      return { results: [{ name: r.name }], changes: 1 };
    }

    m = sql.match(
      /^DELETE FROM "\w+" WHERE parent_key = \? AND name = \? AND type = \? AND NOT EXISTS \(SELECT 1 FROM "\w+" WHERE parent_key = \?\) RETURNING name$/i,
    );
    if (m) {
      const k = d1RowKey(p(0)!, p(1)!);
      const r = rows.get(k);
      if (!r || r.type !== p(2) || all().some(c => c.parent_key === p(3))) return { results: [], changes: 0 };
      rows.delete(k);
      return { results: [{ name: r.name }], changes: 1 };
    }

    throw new SqlError(`fake: unrecognised SQL: ${sql.slice(0, 200)}`);
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const fake: D1Fake = {
    rows,
    queries: [],
    requests: [],
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const expected = `/client/v4/accounts/${D1_FAKE_ACCOUNT_ID}/d1/database/${D1_FAKE_DATABASE_ID}/query`;
      if (url.pathname !== expected) {
        return json({ success: false, errors: [{ code: 7404, message: 'Could not route' }], messages: [] }, 404);
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
      if (auth !== `Bearer ${D1_FAKE_TOKEN}`) {
        return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [] }, 401);
      }
      const body = JSON.parse((init?.body as string) ?? '{}') as {
        sql?: string,
        params?: unknown[],
        batch?: Array<{ sql: string, params?: unknown[] }>,
      };
      const statements = (body.batch ?? [{ sql: body.sql ?? '', params: body.params }])
        .map(s => ({ sql: s.sql, params: s.params ?? [] }));
      fake.requests.push({ batch: body.batch !== undefined, statements });
      fake.queries.push(...statements);
      for (const statement of statements) {
        const injected = fake.respond?.(statement);
        if (injected) return injected;
      }
      // Every request runs in one transaction: a failing statement undoes the others.
      const snapshot = new Map(rows);
      try {
        const result = statements.map(statement => {
          const { results, changes } = run(statement.sql, statement.params);
          return { success: true, results, meta: { changes, changed_db: changes > 0, rows_written: changes } };
        });
        return json({ success: true, errors: [], messages: [], result });
      } catch (error) {
        if (!(error instanceof SqlError)) throw error;
        restore(snapshot);
        return json(
          { success: false, errors: [{ code: 7500, message: error.message }], messages: [], result: [] },
          400,
        );
      }
    },
  };
  return fake;
};

const jsonSerializerRegistry: StorageSerializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as never,
  },
};

/** A repository on a {@link createD1Fake}. */
export const makeD1FakeRepository = (
  fake: D1Fake = createD1Fake(),
  options: { serializerRegistry?: StorageSerializerRegistry, defaultFileExtension?: string } = {},
): D1StorageRepository =>
  new D1StorageRepository({
    auth: { apiToken: D1_FAKE_TOKEN },
    accountId: D1_FAKE_ACCOUNT_ID,
    databaseId: D1_FAKE_DATABASE_ID,
    apiUrl: D1_FAKE_API_URL,
    tableName: D1_FAKE_TABLE,
    fetch: fake.fetch,
    serializerRegistry: options.serializerRegistry ?? jsonSerializerRegistry,
    defaultFileExtension: options.defaultFileExtension ?? 'json',
  });

export const d1ContractCase: StorageContractCase = {
  name: 'D1StorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    return makeD1FakeRepository();
  },
};
