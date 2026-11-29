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
import type { StorageSerializerRegistry } from 'contentia/storage';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bind, type LibSqlBatchStep, LibSqlDataSource } from './libsql-datasource.js';
import { LibSqlStorageRepository } from './libsql-storage-repository.js';
import {
  createLibSqlFake,
  LIBSQL_FAKE_TOKEN,
  LIBSQL_FAKE_URL,
  libSqlContractCase,
  type LibSqlFake,
  makeLibSqlFakeRepository,
} from './testing/index.js';

runStorageRepositoryContract(libSqlContractCase);

const serializerRegistry: StorageSerializerRegistry = {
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

let fake: LibSqlFake;
let repo: LibSqlStorageRepository;

beforeEach(() => {
  fake = createLibSqlFake();
  repo = makeLibSqlFakeRepository(fake, { serializerRegistry, defaultFileExtension: 'md' });
});

afterEach(() => {
  vi.useRealTimers();
});

const create = (key: string, body = key) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body } }));

/** The fatal error a task fails with (a defect rejects instead, failing the test). */
const failureOf = async <A>(task: ContentiaTask.ContentiaTask<A>) => {
  const result = await ContentiaTask.runPromiseResult(task);
  if (Result.isSuccess(result)) throw new Error('expected the task to fail');
  return result.failure;
};

type Request = { type: string, stmt?: { sql: string }, batch?: { steps: LibSqlBatchStep[] } };
const requests = (): Request[] => fake.pipelineBodies.flatMap(b => b.requests as Request[]);
const batches = () => requests().filter(r => r.type === 'batch').map(r => r.batch!.steps);
const statementsSent = () =>
  requests().flatMap(r => r.type === 'execute' ? [r.stmt!.sql] : (r.batch?.steps ?? []).map(s => s.stmt.sql));

/**
 * Another writer commits `write` once, just before the first request that
 * carries a statement starting with `sqlPrefix` runs: after the repository's
 * lookup, before its write. SQLite runs one write transaction at a time, so a
 * concurrent write lands before or after the repository's request, never inside it.
 */
const raceBefore = (sqlPrefix: string, write: () => void): void => {
  let done = false;
  fake.respond = body => {
    const sqls = body.requests.flatMap(r =>
      r.type === 'execute' ? [r.stmt.sql] : r.type === 'batch' ? r.batch.steps.map(s => s.stmt.sql) : []
    );
    if (!done && sqls.some(sql => sql.trim().startsWith(sqlPrefix))) {
      done = true;
      write();
    }
    return undefined;
  };
};

describe('bind helper', () => {
  it('converts JS values to libSQL typed args', () => {
    expect(bind(null)).toEqual({ type: 'null' });
    expect(bind('hello')).toEqual({ type: 'text', value: 'hello' });
    expect(bind(42)).toEqual({ type: 'integer', value: '42' });
    expect(bind(3.14)).toEqual({ type: 'float', value: 3.14 });
    expect(bind(true)).toEqual({ type: 'integer', value: '1' });
    expect(bind(false)).toEqual({ type: 'integer', value: '0' });
  });
});

describe('LibSqlStorageRepository writes', () => {
  it('createObject + getObject round-trip stores a row with Type/Parent/Name/Extension', async () => {
    const created = await create('notes/hello', 'hi');
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');

    expect(fake.rows.get('notes/hello.md')).toMatchObject({
      Type: 'file',
      Parent: 'notes',
      Name: 'hello',
      Extension: 'md',
      Content: 'hi',
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject rejects duplicates with EntryAlreadyExistsError', async () => {
    await create('notes/x', 'a');
    expect(await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })))
      .toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('createObject writes the ancestor folder rows in the same transaction as the object', async () => {
    await create('a/b/c', 'deep');
    expect(fake.rows.get('a')).toMatchObject({ Type: 'folder', Parent: '', Name: 'a' });
    expect(fake.rows.get('a/b')).toMatchObject({ Type: 'folder', Parent: 'a', Name: 'b' });
    expect(fake.rows.get('a/b/c.md')).toMatchObject({ Type: 'file', Parent: 'a/b', Name: 'c' });

    const [steps] = batches();
    expect(steps!.map(s => s.stmt.sql.split(' ')[0])).toEqual([
      'BEGIN',
      'INSERT',
      'INSERT',
      'INSERT',
      'COMMIT',
      'ROLLBACK',
    ]);
  });

  it('createFolder writes the folder and every folder above it, idempotently', async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y/z' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y/z' }));
    expect([...fake.rows.values()].map(r => [r.Path, r.Type])).toEqual([
      ['x', 'folder'],
      ['x/y', 'folder'],
      ['x/y/z', 'folder'],
    ]);
    const folder = await ContentiaTask.runPromise(repo.getFolder('x'));
    expect(folder.type).toBe('folder');
  });

  it('createOrUpdateObject upserts in one statement and changes the revision', async () => {
    const first = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const second = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
    );
    expect(fake.rows.get('notes/x.md')?.Content).toBe('b');
    expect(second.metadata?.revisionId).toBeDefined();
    expect(second.metadata?.revisionId).not.toBe(first.metadata?.revisionId);
  });

  it('arguments cross the wire as typed objects, not bare positional values', async () => {
    await create('notes/x', 'a');
    const argLists = requests().flatMap(r =>
      r.type === 'execute'
        ? [(r.stmt as { args?: unknown[] }).args ?? []]
        : (r.batch?.steps ?? []).map(s => s.stmt.args ?? [])
    );
    expect(argLists.flat().length).toBeGreaterThan(0);
    for (const arg of argLists.flat()) expect(arg).toHaveProperty('type');
  });
});

describe('LibSqlStorageRepository revisions', () => {
  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const created = await create('notes/x', 'a');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));

    const error = await failureOf(repo.updateObject({
      key: 'notes/x',
      content: { body: 'stale' },
      metadata: { revisionId: created.metadata!.revisionId! },
    }));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(fake.rows.get('notes/x.md')?.Content).toBe('b');
  });

  it('updateObject without content still checks the revisionId', async () => {
    await create('notes/x', 'a');
    expect(await failureOf(repo.updateObject({ key: 'notes/x', metadata: { revisionId: 'not-the-revision' } })))
      .toBeInstanceOf(VersionMismatchError);
  });

  it('updateObject with the current revisionId succeeds and reports a new one', async () => {
    const created = await create('notes/x', 'a');
    const updated = await ContentiaTask.runPromise(repo.updateObject({
      key: 'notes/x',
      content: { body: 'b' },
      metadata: { revisionId: created.metadata!.revisionId! },
    }));
    expect(updated.content).toEqual({ body: 'b' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });
});

describe('LibSqlStorageRepository concurrent writers', () => {
  it('ifAbsent: a create of the key with another extension, between lookup and insert, wins', async () => {
    raceBefore('BEGIN', () => {
      fake.rows.set('race/x.json', { Path: 'race/x.json', Parent: 'race', Name: 'x', Type: 'file', Content: 'theirs' });
    });
    expect(await failureOf(repo.createObject({ type: 'object', key: 'race/x', content: { body: 'mine' } })))
      .toBeInstanceOf(EntryAlreadyExistsError);
    expect(fake.rows.get('race/x.json')?.Content).toBe('theirs');
    expect(fake.rows.has('race/x.md')).toBe(false);
    // The folder rows were in the same transaction, so they are gone too.
    expect(fake.rows.has('race')).toBe(false);
  });

  it('ifVersion: an update between the read and the UPDATE makes the stale update fail', async () => {
    const created = await create('notes/x', 'a');
    raceBefore('UPDATE', () => {
      fake.rows.set('notes/x.md', { ...fake.rows.get('notes/x.md')!, Content: 'theirs', Revision: 'other' });
    });
    const error = await failureOf(repo.updateObject({
      key: 'notes/x',
      content: { body: 'mine' },
      metadata: { revisionId: created.metadata!.revisionId! },
    }));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(fake.rows.get('notes/x.md')?.Content).toBe('theirs');
  });

  it('ifEmpty: an object created in a folder between the lookup and the DELETE keeps the folder', async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'box' }));
    raceBefore('BEGIN', () => {
      fake.rows.set('box/late.md', { Path: 'box/late.md', Parent: 'box', Name: 'late', Type: 'file', Content: 'x' });
    });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['box']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(fake.rows.get('box')?.Type).toBe('folder');
    expect(fake.rows.has('box/late.md')).toBe(true);
  });
});

describe('LibSqlStorageRepository timestamps', () => {
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
  };

  it("createdAt and updatedAt are the row's, not the time of the read", async () => {
    at('2026-01-01T00:00:00.000Z');
    await create('notes/x', 'a');
    at('2026-02-01T00:00:00.000Z');
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(fetched.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('updateObject and createOrUpdateObject move updatedAt and keep createdAt', async () => {
    at('2026-01-01T00:00:00.000Z');
    await create('notes/x', 'a');
    at('2026-02-01T00:00:00.000Z');
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(updated.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(updated.updatedAt).toBe('2026-02-01T00:00:00.000Z');
    at('2026-03-01T00:00:00.000Z');
    const upserted = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'c' } }),
    );
    expect(upserted.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(upserted.updatedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it("getFolder reports a folder row's timestamps, and none for a folder without a row", async () => {
    at('2026-01-01T00:00:00.000Z');
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'dir' }));
    fake.rows.set('ext/x.md', { Path: 'ext/x.md', Parent: 'ext', Name: 'x', Type: 'file', Extension: 'md' });
    at('2026-02-01T00:00:00.000Z');
    expect(await ContentiaTask.runPromise(repo.getFolder('dir'))).toEqual({
      type: 'folder',
      key: 'dir',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await ContentiaTask.runPromise(repo.getFolder('ext'))).toEqual({ type: 'folder', key: 'ext' });
  });
});

describe('LibSqlStorageRepository removeAtoms', () => {
  it('deletes in ONE batch request: BEGIN, one DELETE per key, COMMIT, ROLLBACK', async () => {
    for (const k of ['a', 'b', 'c']) await create(`notes/${k}`);
    fake.pipelineBodies.length = 0;

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect([...fake.rows.keys()]).toEqual(['notes']);

    const all = batches();
    expect(all).toHaveLength(1);
    const steps = all[0]!;
    expect(steps.map(s => s.stmt.sql.split(' ')[0])).toEqual([
      'BEGIN',
      'DELETE',
      'DELETE',
      'DELETE',
      'COMMIT',
      'ROLLBACK',
    ]);
    expect(steps[1]!.condition).toEqual({ type: 'ok', step: 0 });
    expect(steps[3]!.condition).toEqual({ type: 'ok', step: 2 });
    expect(steps[4]!.condition).toEqual({ type: 'ok', step: 3 });
    expect(steps[5]!.condition).toEqual({ type: 'not', cond: { type: 'ok', step: 4 } });
  });

  it('is all or nothing: a failing delete rolls back the ones before it', async () => {
    for (const k of ['a', 'b', 'c']) await create(`notes/${k}`);
    fake.failStatement = (sql, args) =>
      sql.startsWith('DELETE') && args[0] === 'notes/b.md' ? 'disk I/O error' : undefined;

    const result = await ContentiaStream.runPromiseResult(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(Result.isFailure(result)).toBe(true);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InternalError);
    expect([...fake.rows.keys()].sort()).toEqual(['notes', 'notes/a.md', 'notes/b.md', 'notes/c.md']);
  });

  it('reports missing keys as skipped with a recoverable NotFoundError', async () => {
    await create('notes/a');
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removes an empty folder', async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(removed.data).toEqual(['empty']);
    expect(fake.rows.has('empty')).toBe(false);
  });

  it('skips a non-empty folder with a recoverable ForbiddenError', async () => {
    await create('notes/a');
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(fake.rows.get('notes')?.Type).toBe('folder');
    expect(fake.rows.has('notes/a.md')).toBe(true);
  });

  it('removes a folder together with everything in it when all of it is listed', async () => {
    await create('notes/sub/a');
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes', 'notes/sub', 'notes/sub/a']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect(fake.rows.size).toBe(0);
  });

  it('a failed lookup is reported for that key, not as NotFoundError, and nothing is deleted', async () => {
    await create('notes/a');
    await create('notes/b');
    fake.failStatement = (sql, args) =>
      sql.startsWith('SELECT') && args.includes('b') ? 'database is locked' : undefined;

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(InternalError);
    expect(fake.rows.has('notes/b.md')).toBe(true);
  });
});

describe('LibSqlStorageRepository errors', () => {
  it('getObject surfaces a 503 as ServiceUnavailableError, not NotFoundError', async () => {
    await create('notes/a');
    fake.respond = () => new Response('overloaded', { status: 503 });
    expect(await failureOf(repo.getObject('notes/a'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getAtom surfaces a 401 as AuthenticationError, not NotFoundError', async () => {
    fake.respond = () => new Response('Unauthorized', { status: 401 });
    expect(await failureOf(repo.getAtom('notes/a'))).toBeInstanceOf(AuthenticationError);
  });

  it('getFolder surfaces a failed probe instead of reporting the folder missing', async () => {
    fake.failStatement = sql => sql.startsWith('SELECT') ? 'database is locked' : undefined;
    expect(await failureOf(repo.getFolder('notes'))).toBeInstanceOf(InternalError);
  });

  it('createObject does not write when the existence check fails', async () => {
    fake.failStatement = sql => sql.startsWith('SELECT') ? 'database is locked' : undefined;
    expect(await failureOf(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } })))
      .toBeInstanceOf(InternalError);
    expect(statementsSent().some(sql => sql.trim().startsWith('INSERT'))).toBe(false);
    expect(fake.rows.size).toBe(0);
  });

  it('a 404 from the pipeline endpoint is a configuration error, not a missing key', async () => {
    const wrongUrl = new LibSqlStorageRepository({
      dataSource: new LibSqlDataSource({
        url: `${LIBSQL_FAKE_URL}/no-such-db`,
        auth: { token: LIBSQL_FAKE_TOKEN },
        fetch: fake.fetch,
      }),
      serializerRegistry,
      defaultFileExtension: 'md',
    });
    expect(await failureOf(wrongUrl.getObject('notes/a'))).toBeInstanceOf(InternalError);
  });

  it('an unreadable response body is an InternalError, not a crash', async () => {
    fake.respond = () => new Response('<html>gateway</html>', { status: 200 });
    expect(await failureOf(repo.getObject('notes/a'))).toBeInstanceOf(InternalError);
  });

  it('stored content the serializer cannot parse is InvalidData, not a crash', async () => {
    fake.rows.set('bad.json', {
      Path: 'bad.json',
      Parent: '',
      Name: 'bad',
      Type: 'file',
      Extension: 'json',
      Content: '{not json',
    });
    expect(await failureOf(repo.getObject('bad'))).toBeInstanceOf(InvalidData);
  });

  it('only a UNIQUE violation is EntryAlreadyExistsError; other constraint failures are not', async () => {
    fake.failStatement = sql =>
      sql.startsWith('INSERT') && sql.includes('Content')
        ? { message: 'SQLite error: NOT NULL constraint failed: contentia_storage.Parent', code: 'SQLITE_CONSTRAINT' }
        : undefined;
    expect(await failureOf(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } })))
      .toBeInstanceOf(InternalError);
  });
});

describe('LibSqlStorageRepository listing and folders', () => {
  it('listAtomSummaries returns child files and folders for a parent', async () => {
    await create('notes/a');
    await create('notes/b');
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('listAtomSummaries orders results naturally', async () => {
    for (const k of ['10', '2', '1']) await create(k);
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('getFolder recognises a folder that has no row of its own through its children', async () => {
    fake.rows.set('ext/x.md', { Path: 'ext/x.md', Parent: 'ext', Name: 'x', Type: 'file', Extension: 'md' });
    const folder = await ContentiaTask.runPromise(repo.getFolder('ext'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder fails with NotFoundError for a missing path', async () => {
    expect(await failureOf(repo.getFolder('nowhere'))).toBeInstanceOf(NotFoundError);
  });

  it('tableName option is validated against an injection-safe regex', () => {
    expect(() =>
      new LibSqlStorageRepository({
        dataSource: new LibSqlDataSource({ url: LIBSQL_FAKE_URL, fetch: fake.fetch }),
        tableName: 'evil; DROP TABLE contentia_storage --',
        serializerRegistry,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid SQL identifier/);
  });
});
