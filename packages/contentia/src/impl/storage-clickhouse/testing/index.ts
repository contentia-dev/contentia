import type { StorageContractCase } from 'contentia/storage/testing';

import { ClickHouseDataSource, parseNdjson } from '../clickhouse-datasource.js';
import { ClickHouseStorageRepository } from '../clickhouse-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory ClickHouse HTTP interface.
//
//   POST /?database=…&query=SELECT … FORMAT JSONEachRow       (empty body)
//   POST /?database=…&query=INSERT INTO t FORMAT JSONEachRow  (NDJSON body)
//   POST /?database=…&query=DELETE FROM t WHERE …             (empty body)
//
// `{name:Type}` placeholders take their value from `param_<name>`, parsed
// from ClickHouse's escaped text format: a raw tab or newline is an error,
// `\N` is NULL. Tables behave as `ReplacingMergeTree(version)` ordered by
// `(type, parent, name, rowId)`: `FINAL` keeps the highest version per key,
// the last insert winning a tie. A lightweight DELETE whose WHERE is
// `(columns) IN (tuples)` removes every matching row. Like one ClickHouse
// node, a read sees every insert acknowledged before it. Settings travel as
// URL parameters.
// Errors use ClickHouse's HTTP statuses: 400 for a syntax error, 404 for an
// unknown table, database or setting.
// ---------------------------------------------------------------------------

export const CLICKHOUSE_FAKE_URL = 'http://ch-mock.test:8123';
const DEFAULT_DATABASE = 'contentia_test';
const DEFAULT_TABLE = 'contentia_storage';

export interface ClickHouseFakeRow {
  path: string;
  parent: string;
  name: string;
  type: 'file' | 'folder';
  rowId: string;
  extension: string;
  content: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ClickHouseFakeRequest {
  readonly url: string;
  /** The SQL from the `query` URL parameter, placeholders intact. */
  readonly sql: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface ClickHouseFakeOptions {
  readonly url?: string;
  readonly database?: string;
  readonly table?: string;
  /** Expected `Authorization` header; any other value gets HTTP 401. Unchecked when omitted. */
  readonly authorization?: string;
  /** Server-side `max_result_rows` with `result_overflow_mode = 'break'`: every SELECT returns at most this many rows. */
  readonly maxResultRows?: number;
  /** `output_format_json_quote_64bit_integers`: `UInt64` values as JSON strings. Default `true`. */
  readonly quote64BitIntegers?: boolean;
}

export interface ClickHouseFake {
  readonly fetch: typeof fetch;
  /**
   * Awaited before each request is handled, after it is recorded. Return a
   * response to answer it instead; delay to hold the request back, e.g. to
   * let another client's request go first.
   */
  beforeRequest?: (request: ClickHouseFakeRequest) => Response | undefined | Promise<Response | undefined>;
  /** Every request, in order. */
  readonly requests: ClickHouseFakeRequest[];
  /** Physical rows, including versions a merge would collapse, optionally for one `path`. */
  physicalRows(path?: string): ClickHouseFakeRow[];
  /** Answer every request whose SQL matches with this status and body instead of running it. */
  failWhen(match: (sql: string) => boolean, status: number, body?: string): void;
}

type Value = string | number | null;
type Cell = Record<string, unknown>;

class FakeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const syntaxError = (sql: string) => new FakeError(400, `Code: 62. DB::Exception: Syntax error: ${sql.slice(0, 120)}`);

/** The settings the fake accepts as URL parameters; any other is an unknown setting. */
const KNOWN_SETTINGS = new Set([
  'insert_quorum',
  'insert_quorum_parallel',
  'insert_quorum_timeout',
  'select_sequential_consistency',
  'async_insert',
  'wait_for_async_insert',
  'max_result_rows',
  'result_overflow_mode',
  'output_format_json_quote_64bit_integers',
]);

/** Parse a `param_<name>` value from ClickHouse's escaped text format. */
const parseEscaped = (name: string, raw: string): string | null => {
  if (raw === '\\N') return null;
  if (/[\t\n]/.test(raw)) {
    throw new FakeError(
      400,
      `Code: 457. DB::Exception: Value ${raw} cannot be parsed as String for query parameter '${name}'`,
    );
  }
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', f: '\f' };
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]!;
    if (c === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      out += escapes[next] ?? next;
      i += 1;
    } else {
      out += c;
    }
  }
  return out;
};

/** Read a single-quoted SQL string literal at `start`; returns the value and the index after it. */
const readLiteral = (src: string, start: number): { value: string, end: number } => {
  if (src[start] !== "'") throw syntaxError(src);
  let value = '';
  let i = start + 1;
  while (i < src.length && src[i] !== "'") {
    if (src[i] === '\\') {
      value += src[i + 1] ?? '';
      i += 2;
    } else {
      value += src[i];
      i += 1;
    }
  }
  if (i >= src.length) throw syntaxError(src);
  return { value, end: i + 1 };
};

export const createClickHouseFake = (options: ClickHouseFakeOptions = {}): ClickHouseFake => {
  const baseUrl = options.url ?? CLICKHOUSE_FAKE_URL;
  const database = options.database ?? DEFAULT_DATABASE;
  const table = options.table ?? DEFAULT_TABLE;
  const quote64 = options.quote64BitIntegers ?? true;
  const stored: ClickHouseFakeRow[] = [];
  const requests: ClickHouseFakeRequest[] = [];
  const failures: Array<{ match: (sql: string) => boolean, status: number, body: string }> = [];

  const finalRows = (): ClickHouseFakeRow[] => {
    const latest = new Map<string, ClickHouseFakeRow>();
    for (const row of stored) {
      const key = `${row.type}\0${row.parent}\0${row.name}\0${row.rowId}`;
      const current = latest.get(key);
      // Later inserts come later in `stored`, so `>=` lets the last one win a tie.
      if (!current || row.version >= current.version) latest.set(key, row);
    }
    return [...latest.values()];
  };

  const checkTable = (name: string) => {
    if (name !== table) throw new FakeError(404, `Code: 60. DB::Exception: Unknown table ${database}.${name}`);
  };

  const resolve = (token: string, params: Record<string, string>): Value => {
    const placeholder = token.match(/^\{(\w+):(\w+)\}$/);
    if (placeholder) {
      const [, name, type] = placeholder;
      const raw = params[name!];
      if (raw === undefined) {
        throw new FakeError(400, `Code: 456. DB::Exception: Substitution \`${name}\` is not set`);
      }
      const value = parseEscaped(name!, raw);
      return type === 'String' || value === null ? value : Number(value);
    }
    if (token.startsWith("'")) {
      const { value, end } = readLiteral(token, 0);
      if (end !== token.length) throw syntaxError(token);
      return value;
    }
    if (/^\d+$/.test(token)) return Number(token);
    throw syntaxError(token);
  };

  const matches = (row: ClickHouseFakeRow, where: string | undefined, params: Record<string, string>): boolean => {
    if (!where) return true;
    return where.split(' AND ').every(cond => {
      const eq = cond.match(/^(\w+) = (.+)$/);
      if (eq) return String((row as unknown as Cell)[eq[1]!]) === String(resolve(eq[2]!, params));
      const inList = cond.match(/^(\w+) IN \((.+)\)$/);
      if (inList) {
        const values = inList[2]!.split(', ').map(t => String(resolve(t, params)));
        return values.includes(String((row as unknown as Cell)[inList[1]!]));
      }
      throw syntaxError(cond);
    });
  };

  const output = (row: Cell): Cell => {
    if (!quote64 || !('version' in row)) return row;
    return { ...row, version: String(row['version']) };
  };

  const select = (sql: string, params: Record<string, string>): Cell[] => {
    const m = sql.match(
      /^SELECT (.+?) FROM (\w+) FINAL(?: WHERE (.+?))?(?: ORDER BY (.+?))?(?: LIMIT (\d+)(?: OFFSET (\d+))?)?$/,
    );
    if (!m) throw syntaxError(sql);
    const [, columns, tableName, where, orderBy, limit, offset] = m;
    checkTable(tableName!);
    let rows = finalRows().filter(row => matches(row, where, params));
    if (columns === 'count() AS c') {
      return [{ c: quote64 ? String(rows.length) : rows.length }];
    }
    if (orderBy) {
      const keys = orderBy.split(', ');
      rows = [...rows].sort((a, b) => {
        for (const k of keys) {
          const x = String((a as unknown as Cell)[k]);
          const y = String((b as unknown as Cell)[k]);
          if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      });
    }
    const from = Number(offset ?? 0);
    rows = rows.slice(from, limit === undefined ? undefined : from + Number(limit));
    if (options.maxResultRows !== undefined) rows = rows.slice(0, options.maxResultRows);
    const picked = columns === '*' ? null : columns!.split(', ');
    return rows.map(row => {
      if (!picked) return output({ ...row });
      const out: Cell = {};
      for (const c of picked) {
        if (!(c in row)) throw new FakeError(404, `Code: 47. DB::Exception: Unknown identifier ${c}`);
        out[c] = (row as unknown as Cell)[c];
      }
      return output(out);
    });
  };

  const insert = (tableName: string, body: string) => {
    checkTable(tableName);
    for (const raw of parseNdjson<Cell>(body)) {
      if (raw['version'] !== undefined && typeof raw['version'] !== 'number') {
        throw new FakeError(400, 'Code: 27. DB::Exception: Cannot parse input: expected a number for version');
      }
      stored.push({
        path: String(raw['path'] ?? ''),
        parent: String(raw['parent'] ?? ''),
        name: String(raw['name'] ?? ''),
        type: raw['type'] === 'folder' ? 'folder' : 'file',
        rowId: String(raw['rowId'] ?? ''),
        extension: String(raw['extension'] ?? ''),
        content: String(raw['content'] ?? ''),
        version: (raw['version'] as number | undefined) ?? Date.now(),
        createdAt: String(raw['createdAt'] ?? new Date().toISOString()),
        updatedAt: String(raw['updatedAt'] ?? new Date().toISOString()),
      });
    }
  };

  const remove = (sql: string) => {
    const m = sql.match(/^DELETE FROM (\w+) WHERE \(([\w, ]+)\) IN \((.+)\)(?: SETTINGS (.+))?$/);
    if (!m) throw syntaxError(sql);
    checkTable(m[1]!);
    for (const setting of (m[4] ?? '').split(', ').filter(Boolean)) {
      const name = setting.split(' = ')[0];
      if (name !== 'lightweight_deletes_sync' && name !== 'mutations_sync') {
        throw new FakeError(404, `Code: 115. DB::Exception: Unknown setting ${name}`);
      }
    }
    const columns = m[2]!.split(', ');
    for (const c of columns) {
      if (!['path', 'parent', 'name', 'type', 'rowId'].includes(c)) {
        throw new FakeError(404, `Code: 47. DB::Exception: Unknown identifier ${c}`);
      }
    }
    const src = m[3]!;
    const targets: string[][] = [];
    let i = 0;
    while (i < src.length) {
      if (src[i] !== '(') throw syntaxError(sql);
      const values: string[] = [];
      let at = i + 1;
      for (let c = 0; c < columns.length; c += 1) {
        if (c > 0) {
          if (src.slice(at, at + 2) !== ', ') throw syntaxError(sql);
          at += 2;
        }
        const literal = readLiteral(src, at);
        values.push(literal.value);
        at = literal.end;
      }
      if (src[at] !== ')') throw syntaxError(sql);
      targets.push(values);
      i = at + 1;
      if (src.slice(i, i + 2) === ', ') i += 2;
    }
    for (let j = stored.length - 1; j >= 0; j -= 1) {
      const row = stored[j]! as unknown as Cell;
      if (targets.some(t => columns.every((c, k) => String(row[c]) === t[k]))) stored.splice(j, 1);
    }
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!url.startsWith(baseUrl)) return new Response('not found', { status: 404 });
    const u = new URL(url);
    if (u.pathname !== '/' || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('There is no handle', { status: 404 });
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (options.authorization !== undefined && headers['Authorization'] !== options.authorization) {
      return new Response('Code: 516. DB::Exception: Authentication failed', { status: 401 });
    }
    const rawSql = u.searchParams.get('query') ?? '';
    const params: Record<string, string> = {};
    for (const [k, v] of u.searchParams.entries()) {
      if (k.startsWith('param_')) params[k.slice(6)] = v;
    }
    const body = (init?.body as string | undefined) ?? '';
    const request = { url, sql: rawSql, params, body };
    requests.push(request);

    const answered = await fake.beforeRequest?.(request);
    if (answered) return answered;

    const failure = failures.find(f => f.match(rawSql));
    if (failure) return new Response(failure.body, { status: failure.status });

    for (const name of u.searchParams.keys()) {
      if (name === 'database' || name === 'query' || name.startsWith('param_') || KNOWN_SETTINGS.has(name)) continue;
      return new Response(`Code: 115. DB::Exception: Unknown setting ${name}`, { status: 404 });
    }

    if (u.searchParams.get('database') !== database) {
      return new Response(`Code: 81. DB::Exception: Database ${u.searchParams.get('database')} does not exist`, {
        status: 404,
      });
    }

    const sql = rawSql.replace(/\s+/g, ' ').trim().replace(/ FORMAT JSONEachRow$/, '');
    try {
      const insertMatch = sql.match(/^INSERT INTO (\w+)$/);
      if (insertMatch && /FORMAT JSONEachRow$/.test(rawSql.trim())) {
        insert(insertMatch[1]!, body);
        return new Response('', { status: 200 });
      }
      if (sql.startsWith('SELECT ')) {
        const rows = select(sql, params);
        return new Response(rows.map(r => `${JSON.stringify(r)}\n`).join(''), {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        });
      }
      if (sql.startsWith('DELETE ')) {
        remove(sql);
        return new Response('', { status: 200 });
      }
      throw syntaxError(sql);
    } catch (error) {
      if (error instanceof FakeError) return new Response(error.message, { status: error.status });
      return new Response(`Code: 1001. DB::Exception: ${(error as Error).message}`, { status: 500 });
    }
  };

  const fake: ClickHouseFake = {
    fetch: fetchImpl,
    requests,
    physicalRows: path => stored.filter(row => path === undefined || row.path === path),
    failWhen: (match, status, body = '') => {
      failures.push({ match, status, body });
    },
  };
  return fake;
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const clickhouseContractCase: StorageContractCase = {
  name: 'ClickHouseStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const authorization = `Basic ${btoa('test:test')}`;
    const fake = createClickHouseFake({ authorization });
    const dataSource = new ClickHouseDataSource({
      url: CLICKHOUSE_FAKE_URL,
      database: DEFAULT_DATABASE,
      auth: { basic: { username: 'test', password: 'test' } },
      fetch: fake.fetch,
    });
    return new ClickHouseStorageRepository({
      dataSource,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
