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

import { PostgrestStorageRepository } from './postgrest-storage-repository.js';
import {
  createMockPostgrest,
  MOCK_POSTGREST_ANON_KEY,
  MOCK_POSTGREST_TABLE,
  MOCK_POSTGREST_URL,
  type MockPostgrest,
  type MockPostgrestOptions,
  postgrestContractCase,
} from './testing/index.js';

runStorageRepositoryContract(postgrestContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: MockPostgrest;

const useMock = (options?: MockPostgrestOptions): MockPostgrest => {
  mock = createMockPostgrest(options);
  return mock;
};

beforeEach(() => {
  useMock();
});
afterEach(() => {
  vi.useRealTimers();
});

const makeRepo = (overrides: { tableName?: string, json?: boolean } = {}) =>
  new PostgrestStorageRepository({
    url: MOCK_POSTGREST_URL,
    tableName: overrides.tableName ?? MOCK_POSTGREST_TABLE,
    auth: { anonKey: MOCK_POSTGREST_ANON_KEY },
    fetch: mock.fetch,
    serializerRegistry: overrides.json
      ? {
        json: {
          format: { mediaType: 'application/json' } as never,
          serializeDocumentFileContents: async content => JSON.stringify(content),
          deserializeDocumentFileContents: async raw => JSON.parse(raw),
        },
      }
      : {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
    defaultFileExtension: overrides.json ? 'json' : 'md',
  });

const PAGE = { offset: 0, limit: 100 };

/** The error a task fails with; fails the test when the task succeeds. */
const failureOf = async (task: PromiseLike<unknown>): Promise<{ code?: unknown }> => {
  try {
    await task;
  } catch (error) {
    return error as { code?: unknown };
  }
  throw new Error('expected the task to fail, and it succeeded');
};

const create = (repo: PostgrestStorageRepository, key: string, body: string) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body } }));

const requestsOf = (method: string) => mock.requests.filter(r => r.method === method);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PostgrestStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await create(repo, 'hello', 'hi');
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(mock.rows.get('hello')?.Content).toBe('hi');

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'updated' } }));
    expect(updated.content).toEqual({ body: 'updated' });
    expect(mock.rows.get('hello')?.Content).toBe('updated');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.rows.has('hello')).toBe(false);
  });

  it('rejects a duplicate createObject for the same key', async () => {
    const repo = makeRepo();
    await create(repo, 'hello', 'one');
    await expect(create(repo, 'hello', 'two')).rejects.toThrow(/already exists/i);
  });

  it('auto-creates ancestor folder rows for deep keys', async () => {
    const repo = makeRepo();
    await create(repo, 'a/b/c', 'deep');

    const folders = [...mock.rows.values()].filter(r => r.Type === 'folder').map(r => r.Path).sort();
    expect(folders).toEqual(['a', 'a/b']);
    expect(mock.rows.get('a/b/c')?.Content).toBe('deep');
  });
});

describe('PostgrestStorageRepository keys with PostgREST reserved characters', () => {
  // `,` `.` `:` `*` `(` `)` are reserved in `in.(…)` and `or=(…)`; `"` and
  // `\` need escaping once a value is quoted.
  const keys = ['odd/a,b', 'odd/c(d)', 'odd/e)f', 'odd/g"h', 'odd/i\\j', 'odd/k.l:m*n', 'we,ird(dir)/x'];

  it('creates, reads, updates, lists and removes them', async () => {
    const repo = makeRepo();
    for (const key of keys) {
      await create(repo, key, `v1 ${key}`);
      const fetched = await ContentiaTask.runPromise(repo.getObject(key));
      expect(fetched.content).toEqual({ body: `v1 ${key}` });
      const updated = await ContentiaTask.runPromise(repo.updateObject({ key, content: { body: `v2 ${key}` } }));
      expect(updated.content).toEqual({ body: `v2 ${key}` });
    }

    const listed = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('odd', { depth: 1, pagination: PAGE }),
    );
    expect(listed.data.map(s => s.key).sort()).toEqual(keys.filter(k => k.startsWith('odd/')).sort());

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(keys));
    expect(removed.recoverableErrors).toEqual([]);
    expect(removed.done).toEqual({ removed: keys.length, skipped: 0 });
    expect([...mock.rows.values()].filter(r => r.Type === 'file')).toEqual([]);
  });
});

describe('PostgrestStorageRepository removeAtoms uses one IN-list DELETE', () => {
  it('packs multiple deletes into a single Path=in.(…) request', async () => {
    const repo = makeRepo();
    for (const key of ['a', 'b', 'c']) await create(repo, key, key);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a', 'b', 'c']));

    expect([...removed.data].sort()).toEqual(['a', 'b', 'c']);
    expect(requestsOf('DELETE')).toHaveLength(1);
    expect(mock.rows.size).toBe(0);
  });

  it('reports a row that disappeared before the DELETE as skipped with NotFoundError', async () => {
    const repo = makeRepo();
    await create(repo, 'gone', 'x');
    mock.setBefore(request => {
      if (request.method === 'DELETE') mock.rows.delete('gone');
      return undefined;
    });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['gone']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.data).toEqual([]);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('PostgrestStorageRepository row-level security', () => {
  const locked = new Set<string>();
  beforeEach(() => {
    locked.clear();
    useMock({ canWrite: row => !locked.has(row.Path) });
  });

  it('updateObject fails with ForbiddenError when RLS filters the PATCH out', async () => {
    const repo = makeRepo();
    await create(repo, 'locked', 'original');
    locked.add('locked');

    const error = await failureOf(repo.updateObject({ key: 'locked', content: { body: 'changed' } }));
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(mock.rows.get('locked')?.Content).toBe('original');
  });

  it('removeAtoms reports a row RLS kept as skipped with ForbiddenError', async () => {
    const repo = makeRepo();
    await create(repo, 'locked', 'x');
    await create(repo, 'free', 'y');
    locked.add('locked');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['locked', 'free']));
    expect(removed.data).toEqual(['free']);
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.rows.has('locked')).toBe(true);
  });

  it('createObject fails with ForbiddenError when RLS rejects the INSERT', async () => {
    locked.add('locked');
    expect(await failureOf(makeRepo().createObject({ key: 'locked', content: { body: 'x' } }))).toBeInstanceOf(
      ForbiddenError,
    );
  });
});

describe('PostgrestStorageRepository revisions', () => {
  it('rejects an update against a stale revisionId with VersionMismatchError', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'doc', 'v1');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'doc', content: { body: 'v2' } }));

    const error = await failureOf(
      repo.updateObject({
        key: 'doc',
        content: { body: 'v3' },
        metadata: { revisionId: created.metadata!.revisionId },
      }),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.rows.get('doc')?.Content).toBe('v2');
  });

  it('accepts an update against the current revisionId and reports a new one', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'doc', 'v1');
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'doc',
        content: { body: 'v2' },
        metadata: { revisionId: created.metadata!.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'v2' });
    expect(updated.metadata?.revisionId).toBeDefined();
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('changes the revisionId on every write, even when the clock has not moved', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    const repo = makeRepo();
    const revisions = [(await create(repo, 'doc', 'v1')).metadata?.revisionId];
    for (const body of ['v2', 'v3']) {
      revisions.push(
        (await ContentiaTask.runPromise(repo.updateObject({ key: 'doc', content: { body } }))).metadata
          ?.revisionId,
      );
    }
    expect(new Set(revisions).size).toBe(3);
  });

  it('fails with VersionMismatchError when another writer changes the row between the read and the PATCH', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'doc', 'v1');
    let interfered = false;
    mock.setBefore(request => {
      if (request.method === 'PATCH' && !interfered) {
        interfered = true;
        const row = mock.rows.get('doc')!;
        mock.rows.set('doc', { ...row, Content: 'theirs', updated_at: '2030-01-01T00:00:00+00:00' });
      }
      return undefined;
    });

    const error = await failureOf(
      repo.updateObject({
        key: 'doc',
        content: { body: 'mine' },
        metadata: { revisionId: created.metadata!.revisionId },
      }),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.rows.get('doc')?.Content).toBe('theirs');
  });

  it('retries a blind update when another writer changes the row between the read and the PATCH', async () => {
    const repo = makeRepo();
    await create(repo, 'doc', 'v1');
    let interfered = false;
    mock.setBefore(request => {
      if (request.method === 'PATCH' && !interfered) {
        interfered = true;
        const row = mock.rows.get('doc')!;
        mock.rows.set('doc', { ...row, Content: 'theirs', updated_at: '2030-01-01T00:00:00+00:00' });
      }
      return undefined;
    });

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'doc', content: { body: 'mine' } }));
    expect(updated.content).toEqual({ body: 'mine' });
    expect(updated.metadata?.revisionId).not.toBe('2030-01-01T00:00:00+00:00');
    expect(mock.rows.get('doc')?.Content).toBe('mine');
  });
});

describe('PostgrestStorageRepository concurrent creates', () => {
  const raceOnInsert = (path: string) => {
    let raced = false;
    mock.setBefore(request => {
      if (request.method === 'POST' && !raced) {
        raced = true;
        mock.rows.set(path, {
          id: 'other',
          Parent: '',
          Name: `${path}.md`,
          Path: path,
          Type: 'file',
          Extension: 'md',
          Content: 'theirs',
          created_at: '2026-01-01T00:00:00+00:00',
          updated_at: '2026-01-01T00:00:00+00:00',
        });
      }
      return undefined;
    });
  };

  it('createObject fails with EntryAlreadyExistsError when the INSERT hits the unique Path', async () => {
    raceOnInsert('race');
    const error = await failureOf(makeRepo().createObject({ key: 'race', content: { body: 'mine' } }));
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.rows.get('race')?.Content).toBe('theirs');
  });

  it('createOrUpdateObject updates instead when it loses the race', async () => {
    raceOnInsert('race');
    const written = await ContentiaTask.runPromise(
      makeRepo().createOrUpdateObject({ key: 'race', content: { body: 'mine' } }),
    );
    expect(written.content).toEqual({ body: 'mine' });
    expect(mock.rows.get('race')?.Content).toBe('mine');
  });
});

describe('PostgrestStorageRepository listing', () => {
  it('classifies files as object-summary and folders as folder-summary', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await create(repo, 'top', 'x');

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally', async () => {
    const repo = makeRepo();
    for (const key of ['1', '10', '2']) await create(repo, key, key);

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('lists a folder completely when it holds more rows than the server returns at once', async () => {
    useMock({ maxRows: 3 });
    const repo = makeRepo();
    const keys = Array.from({ length: 8 }, (_, i) => `many/${i}`);
    for (const key of keys) await create(repo, key, key);

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('many', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(keys);
    expect(collected.done.total).toBe(8);
    // Pages are ordered by the unique Path so they can't overlap.
    const pages = requestsOf('GET').filter(r =>
      r.url.searchParams.get('Parent') === 'eq.many' && r.url.searchParams.has('offset')
    );
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every(r => r.url.searchParams.get('order') === 'Path.asc')).toBe(true);
  });
});

describe('PostgrestStorageRepository errors', () => {
  it('a failing lookup surfaces its own error, not NotFoundError', async () => {
    const repo = makeRepo();
    await create(repo, 'doc', 'x');
    mock.setBefore(() => new Response('upstream down', { status: 502 }));

    expect(await failureOf(repo.getObject('doc'))).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(repo.getAtom('doc'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject stops when its existence check fails', async () => {
    const repo = makeRepo();
    mock.setBefore(request => request.method === 'GET' ? new Response('nope', { status: 401 }) : undefined);

    expect(await failureOf(repo.createObject({ key: 'doc', content: { body: 'x' } }))).toBeInstanceOf(
      AuthenticationError,
    );
    expect(requestsOf('POST')).toHaveLength(0);
  });

  it('an unparseable response body is an InternalError', async () => {
    const repo = makeRepo();
    mock.setBefore(() => new Response('<html>proxy error</html>', { status: 200 }));
    expect(await failureOf(repo.getObject('doc'))).toBeInstanceOf(InternalError);
  });

  it('a missing table (404) is an InternalError, not NotFoundError', async () => {
    const error = await failureOf(makeRepo({ tableName: 'no_such_table' }).getObject('doc'));
    expect(error).toBeInstanceOf(InternalError);
  });

  it('stored content the serializer cannot parse is an InvalidData error', async () => {
    const repo = makeRepo({ json: true });
    await ContentiaTask.runPromise(repo.createObject({ key: 'doc', content: { ok: true } }));
    mock.rows.set('doc', { ...mock.rows.get('doc')!, Content: '{not json' });
    expect(await failureOf(repo.getObject('doc'))).toBeInstanceOf(InvalidData);
  });
});

describe('PostgrestStorageRepository auth headers', () => {
  it('sends `apikey` on every request', async () => {
    await create(makeRepo(), 'h', 'x');
    expect(mock.requests.every(r => r.headers['apikey'] === MOCK_POSTGREST_ANON_KEY)).toBe(true);
    expect(mock.lastApikey()).toBe(MOCK_POSTGREST_ANON_KEY);
  });
});

describe('PostgrestStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/a', 'x');

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.rows.get('notes')?.Type).toBe('folder');
  });

  it('removes an empty folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.rows.has('empty')).toBe(false);
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});
