import type { StorageObjectContent, StorageSerializerRegistry } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import {
  type LibSqlArg,
  type LibSqlBatchStep,
  LibSqlDataSource,
  type LibSqlExecuteResult,
} from '../libsql-datasource.js';
import { LibSqlStorageRepository } from '../libsql-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory libSQL server speaking the hrana HTTP pipeline (`POST /v2/pipeline`).
//
// It evaluates the fixed set of statements the repository emits against a
// map of rows and models the parts of the real server the repository relies
// on:
//
//   - the table's constraints: `Path` primary key and `UNIQUE (Type, Parent, Name)`;
//   - the `CreatedAt` / `UpdatedAt` defaults and `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
//     both the server's clock;
//   - `BEGIN` / `COMMIT` / `ROLLBACK`, with a transaction still open when the
//     request ends rolled back (the server drops the stream);
//   - hrana batch conditions (`ok`, `error`, `not`, `and`, `or`): a step whose
//     condition is false is skipped, and a failing step does not stop the
//     batch by itself;
//   - statement errors reported in-band, HTTP errors as HTTP statuses.
//
// Unknown SQL fails the statement, so a query the fake doesn't model can't
// pass silently.
// ---------------------------------------------------------------------------

export const LIBSQL_FAKE_URL = 'https://db.libsql-fake.internal';
export const LIBSQL_FAKE_TOKEN = 'libsql_fake_token';

export interface LibSqlFakeRow {
  Path: string;
  Parent: string;
  Name: string;
  Type: 'file' | 'folder';
  Extension?: string | null;
  Content?: string | null;
  Revision?: string | null;
  CreatedAt?: string | null;
  UpdatedAt?: string | null;
}

type PipelineRequest =
  | { type: 'execute', stmt: { sql: string, args?: LibSqlArg[] } }
  | { type: 'batch', batch: { steps: LibSqlBatchStep[] } }
  | { type: 'close' };

export interface LibSqlFake {
  /** The table, keyed by `Path`. Tests may seed or inspect it directly. */
  readonly rows: Map<string, LibSqlFakeRow>;
  readonly fetch: typeof fetch;
  /** Every pipeline body received, in order. */
  readonly pipelineBodies: Array<{ requests: PipelineRequest[] }>;
  /** Return an error (a message, or a message and code) to make that statement fail. */
  failStatement?: (sql: string, args: readonly unknown[]) => string | { message: string, code: string } | undefined;
  /** Return a response to send instead of running the pipeline. */
  respond?: (body: { requests: PipelineRequest[] }) => Response | undefined;
}

const TEXT_COLUMNS = [
  'Path',
  'Parent',
  'Name',
  'Type',
  'Extension',
  'Content',
  'Revision',
  'CreatedAt',
  'UpdatedAt',
] as const;

/** `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`: the server's clock, to the millisecond. */
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const serverNow = (): string => new Date().toISOString();
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NOW_RE = escapeRe(NOW_SQL);

const unwrap = (arg: LibSqlArg | undefined): unknown => {
  if (!arg) return undefined;
  switch (arg.type) {
    case 'null':
      return null;
    case 'text':
    case 'integer':
      return arg.value;
    case 'float':
      return arg.value;
    case 'blob':
      return arg.base64;
  }
};

const text = (arg: LibSqlArg | undefined): string | null => {
  const v = unwrap(arg);
  return v === null || v === undefined ? null : String(v);
};

const toWire = (value: unknown): LibSqlArg =>
  value === null || value === undefined ? { type: 'null' } : { type: 'text', value: String(value) };

const ok = (affected = 0): LibSqlExecuteResult => ({ cols: [], rows: [], affected_row_count: affected });

const one = (found: boolean): LibSqlExecuteResult => ({
  cols: [{ name: '1' }],
  rows: found ? [[{ type: 'integer', value: '1' }]] : [],
  affected_row_count: 0,
});

class StatementError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export const createLibSqlFake = (): LibSqlFake => {
  let rows = new Map<string, LibSqlFakeRow>();
  let snapshot: Map<string, LibSqlFakeRow> | null = null;

  const project = (columnList: string, matched: LibSqlFakeRow[]): LibSqlExecuteResult => {
    const cols = columnList.split(',').map(c => c.trim());
    for (const c of cols) {
      if (!(TEXT_COLUMNS as readonly string[]).includes(c)) throw new StatementError(`no such column: ${c}`);
    }
    return {
      cols: cols.map(name => ({ name })),
      rows: matched.map(r => cols.map(c => toWire(r[c as keyof LibSqlFakeRow]))),
      affected_row_count: 0,
    };
  };

  const insert = (input: LibSqlFakeRow, onConflict: 'fail' | 'nothing' | 'update'): number => {
    // The column defaults, evaluated once per row.
    const now = serverNow();
    const row: LibSqlFakeRow = { CreatedAt: now, UpdatedAt: now, ...input };
    const samePath = rows.get(row.Path);
    const sameName = [...rows.values()].find(r =>
      r.Type === row.Type && r.Parent === row.Parent && r.Name === row.Name && r.Path !== row.Path
    );
    if (onConflict === 'nothing' && (samePath || sameName)) return 0;
    if (sameName) {
      throw new StatementError(
        'UNIQUE constraint failed: contentia_storage.Type, contentia_storage.Parent, contentia_storage.Name',
      );
    }
    if (samePath) {
      if (onConflict === 'fail') throw new StatementError('UNIQUE constraint failed: contentia_storage.Path');
      rows.set(row.Path, {
        ...samePath,
        Content: row.Content,
        Extension: row.Extension,
        Revision: row.Revision,
        UpdatedAt: serverNow(),
      });
      return 1;
    }
    rows.set(row.Path, row);
    return 1;
  };

  const evalStatement = (rawSql: string, args: LibSqlArg[]): LibSqlExecuteResult => {
    const s = rawSql.replace(/\s+/g, ' ').trim();
    const a = (i: number) => text(args[i]);
    let m: RegExpMatchArray | null;

    if (/^BEGIN$/i.test(s)) {
      if (snapshot) throw new StatementError('cannot start a transaction within a transaction');
      snapshot = new Map(rows);
      return ok();
    }
    if (/^COMMIT$/i.test(s)) {
      if (!snapshot) throw new StatementError('cannot commit - no transaction is active');
      snapshot = null;
      return ok();
    }
    if (/^ROLLBACK$/i.test(s)) {
      if (!snapshot) throw new StatementError('cannot rollback - no transaction is active');
      rows = snapshot;
      snapshot = null;
      return ok();
    }

    if (/^SELECT 1 FROM \w+ LIMIT 1$/i.test(s)) return one(rows.size > 0);

    if (/^SELECT 1 FROM \w+ WHERE \(Path = \? AND Type = \?\) OR Parent = \? LIMIT 1$/i.test(s)) {
      return one([...rows.values()].some(r => (r.Path === a(0) && r.Type === a(1)) || r.Parent === a(2)));
    }

    m = s.match(/^SELECT (.+) FROM \w+ WHERE Path = \? AND Type = \? LIMIT 1$/i);
    if (m) {
      const found = [...rows.values()].filter(r => r.Path === a(0) && r.Type === a(1));
      return project(m[1]!, found.slice(0, 1));
    }

    if (/^SELECT 1 FROM \w+ WHERE Parent = \? LIMIT 1$/i.test(s)) {
      return one([...rows.values()].some(r => r.Parent === a(0)));
    }

    m = s.match(/^SELECT (.+) FROM \w+ WHERE Type = \? AND Parent = \? AND Name = \? LIMIT 1$/i);
    if (m) {
      const found = [...rows.values()].filter(r => r.Type === a(0) && r.Parent === a(1) && r.Name === a(2));
      return project(m[1]!, found.slice(0, 1));
    }

    m = s.match(/^SELECT (.+) FROM \w+ WHERE Parent = \?$/i);
    if (m) return project(m[1]!, [...rows.values()].filter(r => r.Parent === a(0)));

    m = s.match(
      new RegExp(
        '^INSERT INTO \\w+ \\(Path, Parent, Name, Type, Extension, Content, Revision\\) '
          + 'VALUES \\(\\?, \\?, \\?, \\?, \\?, \\?, \\?\\)'
          + '( ON CONFLICT\\(Path\\) DO UPDATE SET Content = excluded\\.Content, Extension = excluded\\.Extension, '
          + `Revision = excluded\\.Revision, UpdatedAt = ${NOW_RE})?$`,
        'i',
      ),
    );
    if (m) {
      const row: LibSqlFakeRow = {
        Path: a(0)!,
        Parent: a(1)!,
        Name: a(2)!,
        Type: a(3) as LibSqlFakeRow['Type'],
        Extension: a(4),
        Content: a(5),
        Revision: a(6),
      };
      return ok(insert(row, m[1] ? 'update' : 'fail'));
    }

    if (/^INSERT INTO \w+ \(Path, Parent, Name, Type\) VALUES \(\?, \?, \?, \?\) ON CONFLICT DO NOTHING$/i.test(s)) {
      const row: LibSqlFakeRow = { Path: a(0)!, Parent: a(1)!, Name: a(2)!, Type: a(3) as LibSqlFakeRow['Type'] };
      return ok(insert(row, 'nothing'));
    }

    m = s.match(
      new RegExp(
        `^UPDATE \\w+ SET Content = \\?, Revision = \\?, UpdatedAt = ${NOW_RE} WHERE Path = \\?( AND Revision = \\?)?$`,
        'i',
      ),
    );
    if (m) {
      const r = rows.get(a(2)!);
      if (!r || (m[1] && r.Revision !== a(3))) return ok(0);
      rows.set(r.Path, { ...r, Content: a(0), Revision: a(1), UpdatedAt: serverNow() });
      return ok(1);
    }

    if (/^DELETE FROM \w+ WHERE Path = \?$/i.test(s)) return ok(rows.delete(a(0)!) ? 1 : 0);

    if (
      /^DELETE FROM \w+ WHERE Path = \? AND Type = \? AND NOT EXISTS \(SELECT 1 FROM \w+ WHERE Parent = \?\)$/i.test(s)
    ) {
      const r = rows.get(a(0)!);
      if (!r || r.Type !== a(1) || [...rows.values()].some(c => c.Parent === a(2))) return ok(0);
      rows.delete(r.Path);
      return ok(1);
    }

    throw new StatementError(`fake: unrecognised SQL: ${s}`);
  };

  const fake: LibSqlFake = {
    get rows() {
      return rows;
    },
    pipelineBodies: [],
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (!url.startsWith(LIBSQL_FAKE_URL)) return new Response('not found', { status: 404 });
      if (new URL(url).pathname !== '/v2/pipeline' || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
        return new Response('not found', { status: 404 });
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
      if (auth !== `Bearer ${LIBSQL_FAKE_TOKEN}`) return new Response('Unauthorized', { status: 401 });

      const body = JSON.parse(init?.body as string) as { requests: PipelineRequest[] };
      fake.pipelineBodies.push(body);
      const injected = fake.respond?.(body);
      if (injected) return injected;

      const run = (stmt: { sql: string, args?: LibSqlArg[] }): LibSqlExecuteResult => {
        const args = stmt.args ?? [];
        const injectedError = fake.failStatement?.(stmt.sql.replace(/\s+/g, ' ').trim(), args.map(unwrap));
        if (typeof injectedError === 'string') throw new StatementError(injectedError);
        if (injectedError) throw new StatementError(injectedError.message, injectedError.code);
        return evalStatement(stmt.sql, args);
      };

      const results: unknown[] = [];
      for (const req of body.requests) {
        if (req.type === 'close') {
          results.push({ type: 'ok', response: { type: 'close' } });
          continue;
        }
        if (req.type === 'execute') {
          try {
            results.push({ type: 'ok', response: { type: 'execute', result: run(req.stmt) } });
          } catch (err) {
            if (!(err instanceof StatementError)) throw err;
            results.push({ type: 'error', error: { message: err.message, code: err.code } });
          }
          continue;
        }
        const stepResults: Array<LibSqlExecuteResult | null> = [];
        const stepErrors: Array<{ message: string, code?: string } | null> = [];
        const holds = (cond: LibSqlBatchStep['condition']): boolean => {
          if (!cond) return true;
          switch (cond.type) {
            case 'ok':
              return stepResults[cond.step] != null;
            case 'error':
              return stepErrors[cond.step] != null;
            case 'not':
              return !holds(cond.cond);
            case 'and':
              return cond.conds.every(holds);
            case 'or':
              return cond.conds.some(holds);
          }
        };
        for (const step of req.batch.steps) {
          if (!holds(step.condition)) {
            stepResults.push(null);
            stepErrors.push(null);
            continue;
          }
          try {
            stepResults.push(run(step.stmt));
            stepErrors.push(null);
          } catch (err) {
            if (!(err instanceof StatementError)) throw err;
            stepResults.push(null);
            stepErrors.push({ message: err.message, code: err.code });
          }
        }
        results.push({
          type: 'ok',
          response: { type: 'batch', result: { step_results: stepResults, step_errors: stepErrors } },
        });
      }

      // The request opened its own stream; a transaction it left open is
      // never committed.
      if (snapshot) {
        rows = snapshot;
        snapshot = null;
      }

      return new Response(JSON.stringify({ baton: null, base_url: null, results }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  return fake;
};

const makeSerializerRegistry = (): StorageSerializerRegistry => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

/** A repository on a fresh {@link createLibSqlFake}. */
export const makeLibSqlFakeRepository = (
  fake: LibSqlFake = createLibSqlFake(),
  options: { serializerRegistry?: StorageSerializerRegistry, defaultFileExtension?: string } = {},
): LibSqlStorageRepository =>
  new LibSqlStorageRepository({
    dataSource: new LibSqlDataSource({ url: LIBSQL_FAKE_URL, auth: { token: LIBSQL_FAKE_TOKEN }, fetch: fake.fetch }),
    serializerRegistry: options.serializerRegistry ?? makeSerializerRegistry(),
    defaultFileExtension: options.defaultFileExtension ?? 'json',
  });

export const libSqlContractCase: StorageContractCase = {
  name: 'LibSqlStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    return makeLibSqlFakeRepository();
  },
};
