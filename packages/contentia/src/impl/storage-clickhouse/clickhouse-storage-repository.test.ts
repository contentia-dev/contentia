import * as Result from 'effect/Result';

import {
  AuthenticationError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClickHouseDataSource, formatQueryParam, parseNdjson, serializeNdjson } from './clickhouse-datasource.js';
import { ClickHouseStorageRepository } from './clickhouse-storage-repository.js';
import {
  clickhouseContractCase,
  type ClickHouseFake,
  type ClickHouseFakeOptions,
  type ClickHouseFakeRequest,
  createClickHouseFake,
} from './testing/index.js';

runStorageRepositoryContract(clickhouseContractCase);

const API = 'http://clickhouse.test:8123';
const DATABASE = 'cms';
const USER = 'cms_user';
const PASS = 'cms_pass';

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 100 };

let fake: ClickHouseFake;

const newFake = (options: ClickHouseFakeOptions = {}): ClickHouseFake =>
  createClickHouseFake({ url: API, database: DATABASE, authorization: `Basic ${btoa(`${USER}:${PASS}`)}`, ...options });

const makeRepo = (fetchImpl: typeof fetch = fake.fetch, tableName?: string): ClickHouseStorageRepository => {
  const ds = new ClickHouseDataSource({
    url: API,
    database: DATABASE,
    auth: { basic: { username: USER, password: PASS } },
    fetch: fetchImpl,
  });
  return new ClickHouseStorageRepository({
    dataSource: ds,
    tableName,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });
};

const failure = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail');
};

const sqlOf = (kind: 'SELECT' | 'INSERT' | 'DELETE') => fake.requests.filter(r => r.sql.trimStart().startsWith(kind));
const lastSql = () => fake.requests.at(-1)?.sql ?? '';

beforeEach(() => {
  fake = newFake();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

describe('parseNdjson / serializeNdjson', () => {
  it('round-trips a list of objects through newline-delimited JSON', () => {
    const input = [{ a: 1 }, { b: 'two' }, { c: null }];
    const text = serializeNdjson(input as Record<string, unknown>[]);
    expect(text).toBe('{"a":1}\n{"b":"two"}\n{"c":null}');
    expect(parseNdjson(text)).toEqual(input);
  });

  it('tolerates empty lines and trailing newlines', () => {
    expect(parseNdjson('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('returns an empty array for empty input', () => {
    expect(parseNdjson('')).toEqual([]);
    expect(parseNdjson('\n\n')).toEqual([]);
  });
});

describe('formatQueryParam', () => {
  it('writes values in the escaped text format the server parses params from', () => {
    expect(formatQueryParam('a\\b\tc\nd')).toBe('a\\\\b\\tc\\nd');
    expect(formatQueryParam(null)).toBe('\\N');
    expect(formatQueryParam(42)).toBe('42');
  });

  it('round-trips keys with backslashes, tabs and newlines', async () => {
    const repo = makeRepo();
    for (const key of ['notes/back\\slash', 'notes/tab\there', 'notes/new\nline']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body: key } }));
      const fetched = await ContentiaTask.runPromise(repo.getObject(key));
      expect(fetched.content).toEqual({ body: key });
    }
  });
});

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

describe('ClickHouseStorageRepository', () => {
  it('createObject + getObject round-trip uses NDJSON-streaming INSERT', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // revisionId surfaces the row's monotonic version (a Unix-ms timestamp).
    expect(created.metadata?.revisionId).toMatch(/^\d+$/);

    expect(fake.physicalRows('notes/hello.md')[0]).toMatchObject({
      path: 'notes/hello.md',
      parent: 'notes',
      name: 'hello',
      type: 'file',
      extension: 'md',
      content: 'hi',
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('INSERT body is NDJSON (one JSON object per line)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }));
    const body = sqlOf('INSERT').at(-1)!.body;
    expect(body[0]).toBe('{');
    expect(body.endsWith('}')).toBe(true);
    expect(() => JSON.parse(body)).not.toThrow();
    expect(parseNdjson(body)).toHaveLength(1);
  });

  it('SQL travels in the ?query= URL parameter, not the body', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.getObject('notes/x'));
    const select = sqlOf('SELECT').at(-1)!;
    expect(select.url).toMatch(/\?database=cms&query=/);
    expect(select.body).toBe('');
  });

  it('SELECTs use the FINAL modifier (ReplacingMergeTree consistency)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(lastSql()).toContain('FINAL');
  });

  it('updateObject re-inserts with a new version (ReplacingMergeTree dedup)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    expect(fake.physicalRows('notes/x.md')).toHaveLength(1);

    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    // Two physical rows until a merge; FINAL reads see only the newer one.
    expect(fake.physicalRows('notes/x.md')).toHaveLength(2);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.content).toEqual({ body: 'b' });
  });

  it('createObject rejects duplicates via the lookup (ClickHouse has no unique constraint)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    ).rejects.toThrow(/already exists/i);
  });

  it('listAtomSummaries lists files and folders with a SELECT FINAL WHERE parent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
    expect(lastSql()).toMatch(/FROM \w+ FINAL\s+WHERE parent = \{parent:String\}/);
  });

  it('listAtomSummaries orders results naturally', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('listAtomSummaries pages past a server-side max_result_rows cap', async () => {
    fake = newFake({ maxResultRows: 2 });
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c', 'd', 'e']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d', 'notes/e']);
    expect(collected.done.total).toBe(5);
  });

  it('getFolder fails for a missing folder path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found|empty/i);
  });

  it('getFolder on an empty table fails with NotFoundError, with UInt64 counts quoted or not', async () => {
    for (const quote64BitIntegers of [true, false]) {
      fake = newFake({ quote64BitIntegers });
      const error = await failure(ContentiaTask.runPromise(makeRepo().getFolder('')));
      expect(error).toBeInstanceOf(NotFoundError);
    }
  });

  it('table name is validated against SQL-injection patterns', () => {
    expect(() => makeRepo(fake.fetch, 'evil; DROP TABLE contentia_storage --')).toThrow(/Invalid SQL identifier/);
  });
});

describe('ClickHouseStorageRepository folders', () => {
  it('createObject inserts the missing ancestor folder rows in the same INSERT, once', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'c' } }));
    expect(sqlOf('INSERT')).toHaveLength(1);
    expect(parseNdjson(sqlOf('INSERT')[0]!.body)).toHaveLength(3);

    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/d', content: { body: 'd' } }));
    expect(parseNdjson(sqlOf('INSERT')[1]!.body)).toHaveLength(1);
    expect(fake.physicalRows('a')).toHaveLength(1);
    expect(fake.physicalRows('a/b')).toHaveLength(1);

    const top = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', { depth: 1, pagination: PAGE }));
    expect(top.data).toEqual([{ type: 'folder-summary', key: 'a' }]);
  });

  it('createFolder writes the folder chain and does not re-insert an existing folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    expect(fake.physicalRows().map(r => r.path).sort()).toEqual(['x', 'x/y']);
    const first = await ContentiaTask.runPromise(repo.getFolder('x/y'));

    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    expect(fake.physicalRows('x/y')).toHaveLength(1);
    const again = await ContentiaTask.runPromise(repo.getFolder('x/y'));
    expect(again.createdAt).toBe(first.createdAt);
  });
});

describe('ClickHouseStorageRepository concurrent creates', () => {
  const isInsert = (r: ClickHouseFakeRequest) => r.sql.startsWith('INSERT');
  const isVerify = (r: ClickHouseFakeRequest) => r.sql.trimStart().startsWith('SELECT rowId');
  const isLookup = (r: ClickHouseFakeRequest) => r.sql.includes('ORDER BY createdAt, rowId');

  /** A promise and the function that resolves it. */
  const signal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    return { promise, resolve };
  };

  const createTask = (repo: ClickHouseStorageRepository, body: string) =>
    ContentiaTask.runPromiseResult(repo.createObject({ type: 'object', key: 'notes/race', content: { body } }));

  it('ifAbsent: two creates that both insert before either verifies both fail, and leave nothing', async () => {
    // Hold each INSERT until both creates have sent theirs: both lookups found nothing.
    const bothInserting = signal();
    let inserts = 0;
    fake.beforeRequest = async request => {
      if (!isInsert(request)) return undefined;
      inserts += 1;
      if (inserts === 2) bothInserting.resolve();
      await bothInserting.promise;
      return undefined;
    };
    const [a, b] = await Promise.all([createTask(makeRepo(), 'a'), createTask(makeRepo(), 'b')]);
    expect(sqlOf('INSERT')).toHaveLength(2);
    for (const result of [a, b]) {
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(EntryAlreadyExistsError);
    }
    expect(fake.physicalRows('notes/race.md')).toHaveLength(0);
    expect(await failure(ContentiaTask.runPromise(makeRepo().getObject('notes/race')))).toBeInstanceOf(NotFoundError);
  });

  it('ifAbsent: a create that verifies before the other inserts wins; the other removes its row', async () => {
    const bothLookedUp = signal();
    const firstDone = signal();
    let lookups = 0;
    fake.beforeRequest = async request => {
      if (isLookup(request) && ++lookups === 2) bothLookedUp.resolve();
      if (isInsert(request) && request.body.includes('"content":"first"')) await bothLookedUp.promise;
      if (isInsert(request) && request.body.includes('"content":"second"')) await firstDone.promise;
      return undefined;
    };
    const first = createTask(makeRepo(), 'first').finally(firstDone.resolve);
    const [a, b] = await Promise.all([first, createTask(makeRepo(), 'second')]);
    expect(Result.isSuccess(a) && a.success.content).toEqual({ body: 'first' });
    expect(Result.isFailure(b) && b.failure).toBeInstanceOf(EntryAlreadyExistsError);
    expect(fake.physicalRows('notes/race.md').map(r => r.content)).toEqual(['first']);
    const fetched = await ContentiaTask.runPromise(makeRepo().getObject('notes/race'));
    expect(fetched.content).toEqual({ body: 'first' });
  });

  it('readers that find two live rows for a key all pick the same one, and list the key once', async () => {
    const rows = [
      { rowId: 'b', createdAt: '2026-01-01T00:00:02.000Z', content: 'later' },
      { rowId: 'a', createdAt: '2026-01-01T00:00:01.000Z', content: 'earlier' },
    ].map(r => ({ path: 'race.md', parent: '', name: 'race', type: 'file', extension: 'md', version: 1, ...r }));
    for (const order of [rows, [...rows].reverse()]) {
      fake = newFake();
      const ds = new ClickHouseDataSource({
        url: API,
        database: DATABASE,
        auth: { basic: { username: USER, password: PASS } },
        fetch: fake.fetch,
      });
      for (const row of order) await ds.insertRows('contentia_storage', [row]);
      const repo = makeRepo();
      expect((await ContentiaTask.runPromise(repo.getObject('race'))).content).toEqual({ body: 'earlier' });
      const listed = await ContentiaStream.runPromiseCollect(
        repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
      );
      expect(listed.data).toEqual([{ type: 'object-summary', key: 'race' }]);
    }
  });

  it('a create that cannot read back its own row fails instead of guessing, and removes it', async () => {
    fake.beforeRequest = request => isVerify(request) ? new Response('', { status: 200 }) : undefined;
    const error = await failure(
      ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'x', content: { body: 'a' } })),
    );
    expect(error).toBeInstanceOf(InternalError);
    expect(sqlOf('DELETE')).toHaveLength(1);
    expect(fake.physicalRows('x.md')).toHaveLength(0);
  });
});

describe('ClickHouseDataSource settings', () => {
  it('sends settings as URL parameters on every statement', async () => {
    const ds = new ClickHouseDataSource({
      url: API,
      database: DATABASE,
      auth: { basic: { username: USER, password: PASS } },
      settings: { insert_quorum: 'auto', select_sequential_consistency: 1 },
      fetch: fake.fetch,
    });
    const repo = new ClickHouseStorageRepository({
      dataSource: ds,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'md',
    });
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }));
    for (const request of fake.requests) {
      const url = new URL(request.url);
      expect(url.searchParams.get('insert_quorum')).toBe('auto');
      expect(url.searchParams.get('select_sequential_consistency')).toBe('1');
    }
  });

  it('refuses a setting that would replace the query, the database or a parameter', () => {
    for (const name of ['query', 'database', 'param_x']) {
      expect(() => new ClickHouseDataSource({ url: API, settings: { [name]: 'x' } })).toThrow(InternalError);
    }
  });
});

describe('ClickHouseStorageRepository revisions', () => {
  it('updateObject in the same millisecond still reports a new revisionId', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect(updated.content).toEqual({ body: 'b' });
  });

  it('reads the version whether the server quotes UInt64 values or not', async () => {
    for (const quote64BitIntegers of [true, false]) {
      fake = newFake({ quote64BitIntegers });
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const repo = makeRepo();
      const created = await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'v', content: { body: 'a' } }),
      );
      const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'v', content: { body: 'b' } }));
      expect(created.metadata?.revisionId).toBe('1700000000000');
      expect(updated.metadata?.revisionId).toBe('1700000000001');
      vi.restoreAllMocks();
    }
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: created.metadata }),
    );
    const error = await failure(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.content).toEqual({ body: 'b' });
  });
});

describe('ClickHouseStorageRepository lookup failures', () => {
  const isObjectLookup = (sql: string) => sql.includes('AND name = {name:String}');

  it('a failing object lookup fails createObject instead of inserting', async () => {
    fake.failWhen(isObjectLookup, 500, 'Code: 999. DB::Exception: boom');
    const error = await failure(ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    ));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(sqlOf('INSERT')).toHaveLength(0);
  });

  it('getObject, getAtom and updateObject surface an auth failure, not NotFoundError', async () => {
    fake.failWhen(isObjectLookup, 401, 'Code: 516. DB::Exception: Authentication failed');
    const repo = makeRepo();
    expect(await failure(ContentiaTask.runPromise(repo.getObject('x')))).toBeInstanceOf(AuthenticationError);
    expect(await failure(ContentiaTask.runPromise(repo.getAtom('x')))).toBeInstanceOf(AuthenticationError);
    expect(await failure(ContentiaTask.runPromise(repo.updateObject({ key: 'x', content: { body: 'b' } }))))
      .toBeInstanceOf(AuthenticationError);
  });

  it('getAtom surfaces a failing folder lookup instead of reporting a missing key', async () => {
    fake.failWhen(sql => sql.includes('AND path = {path:String}'), 503);
    const error = await failure(ContentiaTask.runPromise(makeRepo().getAtom('notes')));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('an unknown table (HTTP 404) is an InternalError, not a missing key', async () => {
    const error = await failure(ContentiaTask.runPromise(makeRepo(fake.fetch, 'missing_table').getObject('x')));
    expect(error).toBeInstanceOf(InternalError);
  });

  it('stored content that does not parse fails with InvalidData', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'doc', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    fake.physicalRows('doc.json')[0]!.content = '{not json';
    expect(await failure(ContentiaTask.runPromise(repo.getObject('doc')))).toBeInstanceOf(InvalidData);
  });
});

describe('ClickHouseStorageRepository removeAtoms', () => {
  it('uses one lightweight DELETE with a (type, parent, name) IN-list and lightweight_deletes_sync', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(sqlOf('DELETE')).toHaveLength(1);
    expect(lastSql()).toContain('SETTINGS lightweight_deletes_sync = 2');
    expect(lastSql()).toMatch(/\(type, parent, name\) IN \(/);
    expect(fake.physicalRows().filter(r => r.type === 'file')).toHaveLength(0);
  });

  it('reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removes an empty folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(removed.data).toEqual(['empty']);
    expect(await failure(ContentiaTask.runPromise(repo.getFolder('empty')))).toBeInstanceOf(NotFoundError);
  });

  it('refuses a non-empty folder with a recoverable ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done).toEqual({ removed: 0, skipped: 1 });
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(sqlOf('DELETE')).toHaveLength(0);
    expect(fake.physicalRows('notes')).toHaveLength(1);
  });

  it('refuses the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['', '/']));
    expect(attempt.done).toEqual({ removed: 0, skipped: 2 });
    expect(attempt.recoverableErrors.every(e => e instanceof ForbiddenError)).toBe(true);
  });

  it('reports a failing lookup per key as that error, without deleting', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    fake.failWhen(sql => sql.includes('AND name = {name:String}'), 500);
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(attempt.done).toEqual({ removed: 0, skipped: 1 });
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect(sqlOf('DELETE')).toHaveLength(0);
  });

  it('reports every key as skipped when the DELETE fails', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'b', content: { body: 'b' } }));
    fake.failWhen(sql => sql.trimStart().startsWith('DELETE'), 500);
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a', 'b']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done).toEqual({ removed: 0, skipped: 2 });
    expect(attempt.recoverableErrors).toHaveLength(2);
  });
});
