import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { PostgrestStorageRepository } from '../postgrest-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory PostgREST fake.
//
// Serves `/rest/v1/<table>` the way PostgREST does for the requests the
// repository sends:
//
//   - Filters are parsed with PostgREST's grammar: a top-level `col=eq.v`
//     takes the rest of the string as the value; inside `in.(…)` and
//     `or=(…)` a value is either double-quoted (with `\` escapes) or runs to
//     the next `,` or `)`. Like PostgREST's parser, input after a complete
//     filter is ignored, so an unquoted `)` silently ends the filter early.
//   - `select`, `order`, `limit`, `offset`, `Prefer: count=exact` and the
//     `Content-Range` header (206 / 416 statuses) follow PostgREST.
//   - `maxRows` models `db-max-rows` (Supabase's "Max rows"): no response
//     holds more rows, whatever `limit` asks for.
//   - `canWrite` models row-level security on writes: PATCH and DELETE
//     silently skip rows it rejects; an INSERT of such a row fails with
//     42501 (403).
//   - The documented schema's constraints, checked at the end of each
//     statement like Postgres' `NO ACTION` foreign keys. The unique
//     ("Type", "Path") fails a duplicate INSERT with 23505 (409). The foreign
//     key from the generated "ParentType" and "Parent" to the folder's
//     ("Type", "Path") fails, with 23503 (409), an INSERT into a missing
//     folder and a DELETE of a folder that still has rows in it. A failed
//     statement changes nothing.
//   - `on_conflict=Type,Path` with `Prefer: resolution=ignore-duplicates` is
//     `ON CONFLICT DO NOTHING`: conflicting rows are skipped and not returned.
//     A bulk INSERT's objects must all have the same keys.
//   - Timestamps come back the way Postgres renders `timestamptz` in JSON
//     (`2026-01-01T00:00:00.123+00:00`) and compare as timestamps.
// ---------------------------------------------------------------------------

export const MOCK_POSTGREST_URL = 'https://mock.supabase.test/rest/v1';
export const MOCK_POSTGREST_TABLE = 'contentia_storage';
export const MOCK_POSTGREST_ANON_KEY = 'anon-test-key';

export interface MockPostgrestRow {
  id: string;
  Parent: string;
  Name: string;
  Path: string;
  Type: 'file' | 'folder';
  Extension: string | null;
  Content: string | null;
  created_at: string;
  updated_at: string;
  /** Generated: `'folder'` below the root, `null` at it. */
  ParentType: 'folder' | null;
}

export interface MockPostgrestOptions {
  /** `db-max-rows`: the most rows one response may hold. Default: no cap. */
  readonly maxRows?: number;
  /** Row-level security on writes. Rows for which this returns `false` can't be inserted, updated or deleted. */
  readonly canWrite?: (row: MockPostgrestRow) => boolean;
}

export interface MockPostgrestRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
}

const COLUMNS = new Set([
  'id',
  'Parent',
  'Name',
  'Path',
  'Type',
  'Extension',
  'Content',
  'created_at',
  'updated_at',
  'ParentType',
]);
const GENERATED_COLUMNS = new Set(['ParentType']);
const TIMESTAMP_COLUMNS = new Set(['created_at', 'updated_at']);
const SIMPLE_OPERATORS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch']);
const RESERVED_PARAMS = new Set(['select', 'order', 'limit', 'offset', 'or', 'and', 'on_conflict', 'columns']);

const FOREIGN_KEY = 'contentia_storage_ParentType_Parent_fkey';

/** Postgres' JSON rendering of a `timestamptz` in UTC, trailing fractional zeros dropped. */
const pgTimestamp = (ms: number): string => {
  const iso = new Date(ms).toISOString(); // 2026-01-01T00:00:00.120Z
  const [seconds, fraction = ''] = iso.slice(0, -1).split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return `${seconds}${trimmed ? `.${trimmed}` : ''}+00:00`;
};

// ---- Filter grammar (after PostgREST's QueryParams.hs) -------------------

class ParseError extends Error {}

type Condition =
  | { kind: 'op', negate: boolean, column: string, operator: string, value: string }
  | { kind: 'in', negate: boolean, column: string, values: string[] }
  | { kind: 'logic', negate: boolean, operator: 'and' | 'or', children: Condition[] };

class Cursor {
  i = 0;
  constructor(readonly s: string) {}
  peek(): string | undefined {
    return this.s[this.i];
  }
  eof(): boolean {
    return this.i >= this.s.length;
  }
  take(literal: string): boolean {
    if (!this.s.startsWith(literal, this.i)) return false;
    this.i += literal.length;
    return true;
  }
  expect(literal: string): void {
    if (!this.take(literal)) throw new ParseError(`expected "${literal}" at ${this.i} in ${this.s}`);
  }
  ws(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.i += 1;
  }
}

/** `"…"` with backslash escapes; `undefined` (nothing consumed) when not followed by `,`, `)` or the end. */
const parseQuotedListValue = (c: Cursor): string | undefined => {
  const start = c.i;
  if (!c.take('"')) return undefined;
  let out = '';
  while (!c.eof() && c.peek() !== '"') {
    if (c.peek() === '\\') {
      c.i += 1;
      if (c.eof()) break;
    }
    out += c.peek();
    c.i += 1;
  }
  if (!c.take('"') || !(c.eof() || c.peek() === ',' || c.peek() === ')')) {
    c.i = start;
    return undefined;
  }
  return out;
};

const parseUntilDelimiter = (c: Cursor): string => {
  let out = '';
  while (!c.eof() && c.peek() !== ',' && c.peek() !== ')') {
    out += c.peek();
    c.i += 1;
  }
  return out;
};

const parseListElement = (c: Cursor): string => parseQuotedListValue(c) ?? parseUntilDelimiter(c);

const parseList = (c: Cursor): string[] => {
  c.ws();
  c.expect('(');
  c.ws();
  const items = [parseListElement(c)];
  while (c.take(',')) items.push(parseListElement(c));
  c.ws();
  c.expect(')');
  c.ws();
  return items;
};

const parseLogicValue = (c: Cursor): string => {
  const quoted = parseQuotedListValue(c);
  if (quoted !== undefined) return quoted;
  if (c.peek() === '{') {
    const close = c.s.indexOf('}', c.i);
    const inner = close === -1 ? '' : c.s.slice(c.i + 1, close);
    if (close !== -1 && !inner.includes('{')) {
      const out = c.s.slice(c.i, close + 1);
      c.i = close + 1;
      return out;
    }
  }
  return parseUntilDelimiter(c);
};

const parseOpExpr = (c: Cursor, column: string, value: (c: Cursor) => string): Condition => {
  const negate = c.take('not.');
  if (c.take('in.')) return { kind: 'in', negate, column, values: parseList(c) };
  const match = /^[a-z]+/.exec(c.s.slice(c.i));
  const operator = match?.[0] ?? '';
  if (!SIMPLE_OPERATORS.has(operator) || c.s[c.i + operator.length] !== '.') {
    throw new ParseError(`unknown operator at ${c.i} in ${c.s}`);
  }
  c.i += operator.length + 1;
  return { kind: 'op', negate, column, operator, value: value(c) };
};

const parseFieldName = (c: Cursor): string => {
  const quoted = c.peek() === '"' ? parseQuotedListValue(c) : undefined;
  if (quoted !== undefined) return quoted;
  const match = /^[A-Za-z0-9_ $]+/.exec(c.s.slice(c.i));
  if (!match) throw new ParseError(`expected a field name at ${c.i} in ${c.s}`);
  c.i += match[0].length;
  return match[0].trim();
};

const parseLogicTree = (c: Cursor): Condition => {
  const start = c.i;
  try {
    const column = parseFieldName(c);
    c.expect('.');
    return parseOpExpr(c, column, parseLogicValue);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    c.i = start;
  }
  const negate = c.take('not.');
  const operator = c.take('and') ? 'and' : c.take('or') ? 'or' : undefined;
  if (!operator) throw new ParseError(`expected a filter or a logic operator at ${c.i} in ${c.s}`);
  c.ws();
  c.expect('(');
  c.ws();
  const children = [parseLogicTree(c)];
  for (;;) {
    c.ws();
    if (!c.take(',')) break;
    c.ws();
    children.push(parseLogicTree(c));
  }
  c.ws();
  c.expect(')');
  c.ws();
  // As in PostgREST, whatever follows a complete tree is ignored.
  return { kind: 'logic', negate, operator, children };
};

const parseParams = (params: URLSearchParams): Condition[] => {
  const conditions: Condition[] = [];
  for (const [key, value] of params) {
    if (key === 'or' || key === 'and') {
      conditions.push(parseLogicTree(new Cursor(`${key}${value}`)));
    } else if (!RESERVED_PARAMS.has(key)) {
      conditions.push(parseOpExpr(new Cursor(value), key, c => {
        const rest = c.s.slice(c.i);
        c.i = c.s.length;
        return rest;
      }));
    }
  }
  return conditions;
};

const columnsOf = (condition: Condition): string[] =>
  condition.kind === 'logic' ? condition.children.flatMap(columnsOf) : [condition.column];

const compare = (column: string, cell: unknown, value: string): number => {
  if (TIMESTAMP_COLUMNS.has(column)) {
    const a = Date.parse(String(cell));
    const b = Date.parse(value);
    if (Number.isNaN(b)) throw new ParseError(`invalid input syntax for type timestamp with time zone: "${value}"`);
    return a - b;
  }
  const a = String(cell);
  return a < value ? -1 : a > value ? 1 : 0;
};

const evaluate = (condition: Condition, row: MockPostgrestRow): boolean => {
  let result: boolean;
  if (condition.kind === 'logic') {
    result = condition.operator === 'or'
      ? condition.children.some(child => evaluate(child, row))
      : condition.children.every(child => evaluate(child, row));
  } else {
    const cell = (row as unknown as Record<string, unknown>)[condition.column];
    // SQL NULL compares as unknown, which filters the row out either way.
    if (cell === null || cell === undefined) return false;
    if (condition.kind === 'in') {
      result = condition.values.some(v => compare(condition.column, cell, v) === 0);
    } else {
      const diff = compare(condition.column, cell, condition.value);
      switch (condition.operator) {
        case 'eq':
          result = diff === 0;
          break;
        case 'neq':
          result = diff !== 0;
          break;
        default:
          throw new ParseError(`operator ${condition.operator} is not supported by the fake`);
      }
    }
  }
  return condition.negate ? !result : result;
};

// ---- Fake server ----------------------------------------------------------

export const createMockPostgrest = (options: MockPostgrestOptions = {}) => {
  /** The table, by `id`. */
  const rows = new Map<string, MockPostgrestRow>();
  const requests: MockPostgrestRequest[] = [];
  const canWrite = options.canWrite ?? (() => true);
  let idCounter = 0;
  /** Runs before the fake handles a request; return a `Response` to answer it instead. */
  let before: ((request: MockPostgrestRequest) => Response | undefined | Promise<Response | undefined>) | undefined;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const error = (status: number, code: string, message: string) =>
    json({ code, message, details: null, hint: null }, status);

  class StatementError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
      super(message);
    }
  }

  const find = (type: MockPostgrestRow['Type'], path: string): MockPostgrestRow | undefined =>
    [...rows.values()].find(r => r.Type === type && r.Path === path);

  const toRow = (input: Record<string, unknown>, existing?: MockPostgrestRow): MockPostgrestRow => {
    for (const column of Object.keys(input)) {
      if (!COLUMNS.has(column)) throw new ParseError(`column "${column}" does not exist`);
      if (GENERATED_COLUMNS.has(column)) {
        throw new StatementError(400, '428C9', `cannot insert a non-DEFAULT value into column "${column}"`);
      }
    }
    const now = pgTimestamp(Date.now());
    const merged = { ...existing, ...input } as Record<string, unknown>;
    const timestamp = (column: string): string =>
      merged[column] === undefined ? now : pgTimestamp(Date.parse(String(merged[column])));
    const parent = merged['Parent'] as string;
    return {
      id: String(merged['id'] ?? `row-${++idCounter}`),
      Parent: parent,
      Name: merged['Name'] as string,
      Path: merged['Path'] as string,
      Type: merged['Type'] as MockPostgrestRow['Type'],
      Extension: (merged['Extension'] ?? null) as string | null,
      Content: (merged['Content'] ?? null) as string | null,
      created_at: timestamp('created_at'),
      updated_at: timestamp('updated_at'),
      ParentType: typeof parent === 'string' && parent !== '' ? 'folder' : null,
    };
  };

  const missingRequired = (row: MockPostgrestRow): string | undefined =>
    (['Parent', 'Name', 'Path', 'Type'] as const).find(c => row[c] === undefined || row[c] === null);

  /** The end-of-statement checks of `unique ("Type", "Path")` and the foreign key. */
  const checkConstraints = (written: readonly MockPostgrestRow[], deleted: readonly MockPostgrestRow[]) => {
    const identities = new Set<string>();
    for (const row of rows.values()) {
      const identity = `${row.Type}\u0000${row.Path}`;
      if (identities.has(identity)) {
        throw new StatementError(
          409,
          '23505',
          'duplicate key value violates unique constraint "contentia_storage_Type_Path_key"',
        );
      }
      identities.add(identity);
    }
    for (const row of written) {
      if (row.ParentType !== null && !find(row.ParentType, row.Parent)) {
        throw new StatementError(
          409,
          '23503',
          `insert or update on table "contentia_storage" violates foreign key constraint "${FOREIGN_KEY}"`,
        );
      }
    }
    for (const gone of deleted) {
      if (gone.Type !== 'folder' || find('folder', gone.Path)) continue;
      if ([...rows.values()].some(r => r.ParentType === 'folder' && r.Parent === gone.Path)) {
        throw new StatementError(
          409,
          '23503',
          `update or delete on table "contentia_storage" violates foreign key constraint "${FOREIGN_KEY}" `
            + 'on table "contentia_storage"',
        );
      }
    }
  };

  /** Run one statement: it applies completely, or it changes nothing and throws. */
  const statement = <A>(run: () => { result: A, written: MockPostgrestRow[], deleted: MockPostgrestRow[] }): A => {
    const snapshot = new Map(rows);
    try {
      const { result, written, deleted } = run();
      checkConstraints(written, deleted);
      return result;
    } catch (e) {
      rows.clear();
      for (const [id, row] of snapshot) rows.set(id, row);
      throw e;
    }
  };

  const project = (row: MockPostgrestRow, select: string | null): Record<string, unknown> => {
    if (!select || select === '*') return { ...row };
    const out: Record<string, unknown> = {};
    for (const column of select.split(',').map(c => c.trim())) {
      if (!COLUMNS.has(column)) throw new ParseError(`column contentia_storage.${column} does not exist`);
      out[column] = (row as unknown as Record<string, unknown>)[column];
    }
    return out;
  };

  const sortRows = (matched: MockPostgrestRow[], order: string | null): MockPostgrestRow[] => {
    if (!order) return matched;
    const terms = order.split(',').map(term => {
      const [column = '', direction = 'asc'] = term.trim().split('.');
      if (!COLUMNS.has(column)) throw new ParseError(`column contentia_storage.${column} does not exist`);
      return { column, sign: direction === 'desc' ? -1 : 1 };
    });
    return [...matched].sort((a, b) => {
      for (const { column, sign } of terms) {
        const av = String((a as unknown as Record<string, unknown>)[column] ?? '');
        const bv = String((b as unknown as Record<string, unknown>)[column] ?? '');
        if (av !== bv) return av < bv ? -sign : sign;
      }
      return 0;
    });
  };

  const handle = (method: string, url: URL, headers: Record<string, string>, body: string): Response => {
    const prefer = headers['Prefer'] ?? '';
    const representation = prefer.includes('return=representation');
    const conditions = parseParams(url.searchParams);
    for (const column of conditions.flatMap(columnsOf)) {
      if (!COLUMNS.has(column)) return error(400, '42703', `column contentia_storage.${column} does not exist`);
    }
    const matching = () => [...rows.values()].filter(row => conditions.every(c => evaluate(c, row)));

    if (method === 'GET') {
      const matched = sortRows(matching(), url.searchParams.get('order'));
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Math.min(
        url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : Infinity,
        options.maxRows ?? Infinity,
      );
      const page = matched.slice(offset, offset + limit);
      const total = prefer.includes('count=exact') ? matched.length : undefined;
      const lower = offset;
      const upper = lower + page.length - 1;
      if (total !== undefined && lower > total) {
        return error(416, 'PGRST103', 'Requested range not satisfiable');
      }
      const range = total !== 0 && lower <= upper ? `${lower}-${upper}` : '*';
      const status = total !== undefined && page.length < total ? 206 : 200;
      return json(page.map(row => project(row, url.searchParams.get('select'))), status, {
        'Content-Range': `${range}/${total ?? '*'}`,
      });
    }

    if (method === 'POST') {
      const parsed = JSON.parse(body || '[]') as Record<string, unknown> | Array<Record<string, unknown>>;
      const inputs = Array.isArray(parsed) ? parsed : [parsed];
      const keys = (input: Record<string, unknown>) => Object.keys(input).sort().join(',');
      if (inputs.some(input => keys(input) !== keys(inputs[0]!))) {
        return error(400, 'PGRST102', 'All object keys must match');
      }
      const onConflict = url.searchParams.get('on_conflict');
      const ignoreDuplicates = prefer.includes('resolution=ignore-duplicates');
      if (onConflict !== null && onConflict !== 'Type,Path') {
        return error(
          400,
          '42P10',
          'there is no unique or exclusion constraint matching the ON CONFLICT specification',
        );
      }
      const inserted = statement(() => {
        const written: MockPostgrestRow[] = [];
        for (const input of inputs) {
          const row = toRow(input);
          const missing = missingRequired(row);
          if (missing) {
            throw new StatementError(400, '23502', `null value in column "${missing}" violates not-null constraint`);
          }
          // ON CONFLICT ("Type", "Path") DO NOTHING; without it the unique check fails the statement.
          if (ignoreDuplicates && onConflict !== null && find(row.Type, row.Path)) continue;
          if (!canWrite(row)) {
            throw new StatementError(
              403,
              '42501',
              'new row violates row-level security policy for table "contentia_storage"',
            );
          }
          rows.set(row.id, row);
          written.push(row);
        }
        return { result: written, written, deleted: [] };
      });
      return representation ? json(inserted, 201) : new Response(null, { status: 201 });
    }

    if (method === 'PATCH') {
      const patch = JSON.parse(body || '{}') as Record<string, unknown>;
      const updated = statement(() => {
        // Row-level security's USING clause: rows it rejects are skipped without an error.
        const written = matching().filter(canWrite).map(row => toRow(patch, row));
        for (const row of written) {
          if (!canWrite(row)) {
            throw new StatementError(
              403,
              '42501',
              'new row violates row-level security policy for table "contentia_storage"',
            );
          }
          rows.set(row.id, row);
        }
        return { result: written, written, deleted: [] };
      });
      return representation ? json(updated) : new Response(null, { status: 204 });
    }

    if (method === 'DELETE') {
      const deleted = statement(() => {
        const gone = matching().filter(canWrite);
        for (const row of gone) rows.delete(row.id);
        return { result: gone, written: [], deleted: gone };
      });
      return representation ? json(deleted) : new Response(null, { status: 204 });
    }

    return error(405, 'PGRST117', `Unsupported HTTP method: ${method}`);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    const request: MockPostgrestRequest = { method, url, headers };
    requests.push(request);
    const answered = await before?.(request);
    if (answered) return answered;
    if (url.pathname !== `/rest/v1/${MOCK_POSTGREST_TABLE}`) {
      return error(404, 'PGRST205', `Could not find the table 'public.${url.pathname}' in the schema cache`);
    }
    if (!headers['apikey']) return json({ message: 'No API key found in request' }, 401);
    try {
      return handle(method, url, headers, (init?.body as string | undefined) ?? '');
    } catch (e) {
      if (e instanceof ParseError) return error(400, 'PGRST100', e.message);
      if (e instanceof StatementError) return error(e.status, e.code, e.message);
      throw e;
    }
  };

  return {
    /** The table, by `id`. Use {@link file}, {@link folder}, {@link put} and {@link drop} to address rows by key. */
    rows,
    fetch: fetchImpl,
    /** Every request the fake received, in order. */
    requests,
    lastApikey: (): string | undefined => requests.at(-1)?.headers['apikey'],
    /** Set a hook that can answer a request before the fake does (inject failures, simulate concurrent writers). */
    setBefore(hook: typeof before): void {
      before = hook;
    },
    /** The object row at `path`. */
    file: (path: string): MockPostgrestRow | undefined => find('file', path),
    /** The folder row at `path`. */
    folder: (path: string): MockPostgrestRow | undefined => find('folder', path),
    /**
     * Write a row as another client would have, replacing the row with the
     * same ("Type", "Path"). Skips the constraint checks, so a test can set up
     * any state.
     */
    put(
      row: Partial<MockPostgrestRow> & Pick<MockPostgrestRow, 'Parent' | 'Name' | 'Path' | 'Type'>,
    ): MockPostgrestRow {
      const existing = find(row.Type, row.Path);
      const { ParentType: _generated, ...input } = { ...existing, ...row };
      const written = toRow(input, undefined);
      rows.set(written.id, written);
      return written;
    },
    /** Delete a row as another client would have. */
    drop(type: MockPostgrestRow['Type'], path: string): void {
      const existing = find(type, path);
      if (existing) rows.delete(existing.id);
    },
  };
};

export type MockPostgrest = ReturnType<typeof createMockPostgrest>;

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const postgrestContractCase: StorageContractCase = {
  name: 'PostgrestStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    // A small row cap, so the contract's listings have to page.
    const mock = createMockPostgrest({ maxRows: 5 });
    return new PostgrestStorageRepository({
      url: MOCK_POSTGREST_URL,
      tableName: MOCK_POSTGREST_TABLE,
      auth: { anonKey: MOCK_POSTGREST_ANON_KEY },
      fetch: mock.fetch,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
