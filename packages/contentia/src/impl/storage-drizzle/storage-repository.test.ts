import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';

import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';

import {
  type DrizzleStorageCallbacks,
  type DrizzleStorageQueryBuilders,
  DrizzleStorageRepository,
  type StorageModel,
} from './storage-repository.js';
import { drizzleStorageContractCase, makeInMemoryDrizzleStore } from './testing.js';

type Cond = { kind: 'eq', key: string };

const defaultQueryBuilders: DrizzleStorageQueryBuilders = {
  keyEquals: value => ({ kind: 'eq', key: value }) as Cond,
  revisionEquals: () => ({}),
  keyStartsWith: () => ({}),
  depthGt: () => ({}),
  depthLte: () => ({}),
  and: () => ({}),
};

const makeRepo = (
  deleteOverride: DrizzleStorageCallbacks['delete'],
  selectOverride?: DrizzleStorageCallbacks['select'],
) => {
  const callbacks: DrizzleStorageCallbacks = {
    async insert({ values }) {
      return [{ ...values }];
    },
    async update() {
      return [];
    },
    delete: deleteOverride,
    select: selectOverride ?? (async () => []),
  };

  return new DrizzleStorageRepository({ queryBuilders: defaultQueryBuilders, callbacks });
};

const makeRepoFull = (overrides: Partial<DrizzleStorageCallbacks> = {}) => {
  const callbacks: DrizzleStorageCallbacks = {
    async insert({ values }) {
      return [{ ...values }];
    },
    async update() {
      return [];
    },
    async delete() {
      return [];
    },
    async select() {
      return [];
    },
    ...overrides,
  };
  return new DrizzleStorageRepository({ queryBuilders: defaultQueryBuilders, callbacks });
};

const row = (key: string): StorageModel => ({
  key,
  type: 'object',
  content: '{}',
  depth: 1,
  revision: 'r1',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

describe('DrizzleStorageRepository.removeAtoms', () => {
  it('emits recoverableError + counts skipped when the delete callback throws mid-stream', async () => {
    const repo = makeRepo(async ({ where }) => {
      const key = (where as Cond).key;
      if (key === 'b') throw new Error('boom: connection lost');
      return [row(key)];
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.removeAtoms(['a', 'b', 'c'])),
    );

    expect(collected.data).toEqual(['a', 'c']);
    expect(collected.done).toEqual({ removed: 2, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(InternalError);
    expect(collected.recoverableErrors[0]!.message).toContain('"b"');
    expect(collected.recoverableErrors[0]!.message).toContain('boom: connection lost');
  });

  it('emits ForbiddenError and counts skipped when key has children (folder prefix) — key has no own row', async () => {
    const repo = makeRepo(
      async () => [],
      async () => [row('folder/child')],
    );

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.removeAtoms(['folder'])),
    );

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(collected.recoverableErrors[0]!.message).toContain("'folder'");
  });

  it('emits ForbiddenError and does NOT delete when key has its own DB row AND has children (bypass bug LCMS-204)', async () => {
    let deleteCalled = false;
    const repo = makeRepo(
      async () => {
        deleteCalled = true;
        return [row('posts/hello')];
      },
      async () => [row('posts/hello/world')],
    );

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.removeAtoms(['posts/hello'])),
    );

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(collected.recoverableErrors[0]!.message).toContain("'posts/hello'");
    expect(deleteCalled).toBe(false);
  });

  it('emits NotFoundError and counts skipped when delete returns 0 rows and no children exist (missing key)', async () => {
    const repo = makeRepo(
      async () => [],
      async () => [],
    );

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.removeAtoms(['missing'])),
    );

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
    expect(collected.recoverableErrors[0]!.message).toContain('"missing"');
  });
});

describe('DrizzleStorageRepository — getCapabilities', () => {
  it('returns a compatibilityDate string and a pagination object', async () => {
    const repo = makeRepo(async () => []);
    const caps = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(typeof caps.compatibilityDate).toBe('string');
    expect(caps.compatibilityDate.length).toBeGreaterThan(0);
    expect(caps.pagination).toBeDefined();
    expect(caps.pagination.supported).toBe(true);
  });
});

describe('DrizzleStorageRepository.getObject', () => {
  it('returns a StorageObject when the row exists', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('posts/hello')];
      },
    });

    const result = await ContentiaTask.runPromise(repo.getObject('posts/hello'));

    expect(result.type).toBe('object');
    expect(result.key).toBe('posts/hello');
    expect(result.content).toEqual({});
  });

  it('throws NotFoundError when no row exists', async () => {
    const repo = makeRepoFull({
      async select() {
        return [];
      },
    });

    await expect(ContentiaTask.runPromise(repo.getObject('missing'))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('throws InvalidData when row content is not valid JSON', async () => {
    const badRow: StorageModel = { ...row('bad'), content: 'not-json' };
    const repo = makeRepoFull({
      async select() {
        return [badRow];
      },
    });

    await expect(ContentiaTask.runPromise(repo.getObject('bad'))).rejects.toBeInstanceOf(InvalidData);
  });
});

describe('DrizzleStorageRepository.updateObject', () => {
  it('calls update then fetches the updated row via getObject', async () => {
    const updateCalls: Array<{ key: string }> = [];
    const updatedRow: StorageModel = { ...row('posts/a'), content: '{"title":"New"}' };

    const repo = makeRepoFull({
      async update({ values }) {
        updateCalls.push({ key: values.content ?? '' });
        return [];
      },
      async select() {
        return [updatedRow];
      },
    });

    const result = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'posts/a', content: { title: 'New' } }),
    );

    expect(updateCalls).toHaveLength(1);
    expect(result.key).toBe('posts/a');
    expect(result.content).toEqual({ title: 'New' });
  });

  it('returns existing row unchanged when no content is provided', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('posts/a')];
      },
    });

    const result = await ContentiaTask.runPromise(repo.updateObject({ key: 'posts/a' }));
    expect(result.key).toBe('posts/a');
  });
});

describe('DrizzleStorageRepository.createObject', () => {
  it('inserts and returns new StorageObject when key is free', async () => {
    let inserted: StorageModel | undefined;
    const repo = makeRepoFull({
      async select() {
        return inserted ? [inserted] : [];
      },
      async insert({ values }) {
        inserted = values;
        return [values];
      },
    });

    const result = await ContentiaTask.runPromise(
      repo.createObject({ key: 'posts/new', type: 'object', content: { title: 'Hello' } }),
    );

    expect(result.type).toBe('object');
    expect(result.key).toBe('posts/new');
    expect(result.content).toEqual({ title: 'Hello' });
  });

  it('throws EntryAlreadyExistsError when key already exists', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('posts/existing')];
      },
    });

    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ key: 'posts/existing', type: 'object', content: { x: 1 } }),
      ),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('throws InvalidData when content is falsy', async () => {
    const repo = makeRepoFull();

    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ key: 'posts/no-content', type: 'object', content: undefined as never }),
      ),
    ).rejects.toBeInstanceOf(InvalidData);
  });
});

describe('DrizzleStorageRepository.createOrUpdateObject', () => {
  it('creates a new object when the key does not exist', async () => {
    let inserted: StorageModel | undefined;
    const repo = makeRepoFull({
      async select() {
        return inserted ? [inserted] : [];
      },
      async insert({ values }) {
        inserted = values;
        return [values];
      },
    });

    const result = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ key: 'posts/brand-new', type: 'object', content: { v: 1 } }),
    );

    expect(result.key).toBe('posts/brand-new');
    expect(result.content).toEqual({ v: 1 });
  });

  it('updates an existing object when the key already exists', async () => {
    const existing = { ...row('posts/exists'), content: '{"v":1}' };
    const updateCalls: number[] = [];

    const repo = makeRepoFull({
      async select() {
        return [{ ...existing, content: '{"v":2}' }];
      },
      async update() {
        updateCalls.push(1);
        return [];
      },
    });

    const result = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ key: 'posts/exists', type: 'object', content: { v: 2 } }),
    );

    expect(updateCalls).toHaveLength(1);
    expect(result.key).toBe('posts/exists');
    expect(result.content).toEqual({ v: 2 });
  });

  it('throws InvalidData when content is falsy', async () => {
    const repo = makeRepoFull();

    await expect(
      ContentiaTask.runPromise(
        repo.createOrUpdateObject({
          key: 'posts/x',
          type: 'object',
          content: undefined as never,
        }),
      ),
    ).rejects.toBeInstanceOf(InvalidData);
  });
});

describe('DrizzleStorageRepository.createFolder', () => {
  it('inserts a .keep marker for the folder and each folder above it, then returns the Folder', async () => {
    const inserted: StorageModel[] = [];
    const repo = makeRepoFull({
      async insert({ values }) {
        inserted.push(values);
        return [values];
      },
      async select() {
        return inserted.length > 0 ? [inserted[inserted.length - 1]!] : [];
      },
    });

    const result = await ContentiaTask.runPromise(repo.createFolder({ key: 'blog/drafts' }));

    // The marker of the first lookup ('blog/drafts/.keep') comes back from the second
    // lookup in this mock, which stops the walk; the depth is the folder's own.
    expect(inserted[0]).toMatchObject({ key: 'blog/drafts/.keep', type: 'keep-file', depth: 2 });
    expect(result.type).toBe('folder');
    expect(result.key).toBe('blog/drafts');
  });
});

describe('DrizzleStorageRepository folders, against the in-memory store', () => {
  const keysIn = async (repo: Awaited<ReturnType<typeof drizzleStorageContractCase.makeRepo>>, folder: string) =>
    (await repo.listAtomSummaries(folder, { depth: 1, pagination: { offset: 0, limit: 100 } }).collect()).items
      .map(s => `${s.type}:${s.key}`);

  it('lists sub-folders, and never the listed folder itself', async () => {
    const repo = await drizzleStorageContractCase.makeRepo();
    await repo.createFolder({ type: 'folder', key: 'blog' });
    await repo.createFolder({ type: 'folder', key: 'blog/drafts' });
    await repo.createObject({ type: 'object', key: 'blog/post', content: { a: 1 } });

    expect((await keysIn(repo, 'blog')).sort()).toEqual(['folder-summary:blog/drafts', 'object-summary:blog/post']);
    expect(await keysIn(repo, '')).toEqual(['folder-summary:blog']);
  });

  it('removes an empty folder, and refuses a non-empty one', async () => {
    const repo = await drizzleStorageContractCase.makeRepo();
    await repo.createFolder({ type: 'folder', key: 'blog/drafts' });

    const refused = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['blog']));
    expect(refused.done).toEqual({ removed: 0, skipped: 1 });
    expect(refused.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['blog/drafts']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(await keysIn(repo, 'blog')).toEqual([]);
  });
});

describe('DrizzleStorageRepository.getFolder', () => {
  it('returns Folder when children exist', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('docs/intro')];
      },
    });

    const result = await ContentiaTask.runPromise(repo.getFolder('docs'));

    expect(result.type).toBe('folder');
    expect(result.key).toBe('docs');
  });

  it('throws NotFoundError when no children exist', async () => {
    const repo = makeRepoFull({
      async select() {
        return [];
      },
    });

    await expect(ContentiaTask.runPromise(repo.getFolder('empty'))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('DrizzleStorageRepository.listAtoms', () => {
  it('returns atoms with done.total = emitted count when no count callback', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('blog/a'), row('blog/b')];
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { limit: 20, offset: 0 } }),
      ),
    );

    expect(collected.data).toHaveLength(2);
    expect(collected.data[0]!.key).toBe('blog/a');
    expect(collected.done.total).toBe(2);
    expect(collected.recoverableErrors).toHaveLength(0);
  });

  it('uses done.total from count callback when provided', async () => {
    const repo = new DrizzleStorageRepository({
      queryBuilders: defaultQueryBuilders,
      callbacks: {
        async insert({ values }) {
          return [values];
        },
        async update() {
          return [];
        },
        async delete() {
          return [];
        },
        async select() {
          return [row('blog/a')];
        },
        async count() {
          return 42;
        },
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { limit: 20, offset: 0 } }),
      ),
    );

    expect(collected.done.total).toBe(42);
  });

  it('lists a sub-folder marker row as a folder', async () => {
    const keepRow: StorageModel = { ...row('blog/drafts/.keep'), type: 'keep-file', content: 'null', depth: 2 };
    const repo = makeRepoFull({
      async select() {
        return [keepRow, row('blog/post')];
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { limit: 20, offset: 0 } }),
      ),
    );

    expect(collected.data.map(a => `${a.type}:${a.key}`)).toEqual(['folder:blog/drafts', 'object:blog/post']);
  });

  it('emits recoverableError for rows with invalid JSON content', async () => {
    const badRow: StorageModel = { ...row('blog/bad'), content: 'not-json' };
    const repo = makeRepoFull({
      async select() {
        return [badRow];
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { limit: 20, offset: 0 } }),
      ),
    );

    expect(collected.data).toHaveLength(0);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(InvalidData);
  });

  it('handles page-based pagination options', async () => {
    const allRows = Array.from({ length: 3 }, (_, i) => row(`blog/p${i}`));
    const selectCalls: Array<{ limit?: number, offset?: number }> = [];

    const repo = makeRepoFull({
      async select({ limit, offset }) {
        selectCalls.push({ limit, offset });
        return allRows.slice(offset ?? 0, (offset ?? 0) + (limit ?? 20));
      },
    });

    await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { page: 2, perPage: 2 } }),
      ),
    );

    expect(selectCalls[0]).toEqual({ limit: 2, offset: 2 });
  });

  it('passes limit=undefined to select callback when pagination has no limit key — returns all rows (LCMS-369)', async () => {
    const allRows = Array.from({ length: 25 }, (_, i) => row(`blog/p${i}`));
    const selectCalls: Array<{ limit?: number, offset?: number }> = [];

    const repo = makeRepoFull({
      async select({ limit, offset }) {
        selectCalls.push({ limit, offset });
        // Simulate DB returning all rows when no LIMIT clause (limit undefined)
        const start = offset ?? 0;
        return limit !== undefined ? allRows.slice(start, start + limit) : allRows.slice(start);
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtoms('blog', { depth: 1, pagination: { offset: 0 } }),
      ),
    );

    expect(selectCalls[0]).toEqual({ limit: undefined, offset: 0 });
    expect(collected.data).toHaveLength(25);
  });
});

describe('DrizzleStorageRepository.listAtomSummaries', () => {
  it('returns object-summary items matching the atom keys', async () => {
    const repo = makeRepoFull({
      async select() {
        return [row('docs/a'), row('docs/b')];
      },
    });

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtomSummaries('docs', { depth: 1, pagination: { limit: 20, offset: 0 } }),
      ),
    );

    expect(collected.data).toHaveLength(2);
    expect(collected.data[0]).toEqual({ type: 'object-summary', key: 'docs/a' });
    expect(collected.data[1]).toEqual({ type: 'object-summary', key: 'docs/b' });
    expect(collected.done.total).toBe(2);
  });
});

describe('DrizzleStorageRepository logger', () => {
  const makeRepoWithLogger = (logger: Pick<Console, 'error' | 'warn' | 'info' | 'debug'>) => {
    return new DrizzleStorageRepository({
      queryBuilders: defaultQueryBuilders,
      logger,
      callbacks: {
        async insert({ values }) {
          return [{ ...values }];
        },
        async update() {
          return [];
        },
        async delete() {
          return [];
        },
        async select() {
          return [];
        },
      },
    });
  };

  it('calls logger.debug on getObject', async () => {
    const debug = vi.fn();
    const repo = makeRepoWithLogger({ debug, error: vi.fn(), warn: vi.fn(), info: vi.fn() });
    await Effect.runPromise(Effect.result(ContentiaTask.runValue(repo.getObject('posts/hello'))));
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('getObject'));
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('posts/hello'));
  });

  it('calls logger.debug on createObject', async () => {
    const debug = vi.fn();
    let inserted: StorageModel | undefined;
    const repo = new DrizzleStorageRepository({
      queryBuilders: defaultQueryBuilders,
      logger: { debug, error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      callbacks: {
        async insert({ values }) {
          inserted = { ...values };
          return [inserted];
        },
        async update() {
          return [];
        },
        async delete() {
          return [];
        },
        async select() {
          return inserted ? [inserted] : [];
        },
      },
    });
    // First select returns [] (key doesn't exist yet), then after insert the readback select returns the row
    // Reset inserted before calling so first select sees nothing
    inserted = undefined;
    await Effect.runPromise(
      ContentiaTask.runValue(repo.createObject({ key: 'posts/a', type: 'object', content: { data: {} } })),
    );
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('createObject'));
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('posts/a'));
  });

  it('calls logger.debug on listAtoms', async () => {
    const debug = vi.fn();
    const repo = makeRepoWithLogger({ debug, error: vi.fn(), warn: vi.fn(), info: vi.fn() });
    await Effect.runPromise(
      ContentiaStream.runCollect(repo.listAtoms('docs', { depth: 1, pagination: { offset: 0, limit: 10 } })),
    );
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('listAtoms'));
  });

  it('calls logger.error when removeAtoms delete callback throws', async () => {
    const logError = vi.fn();
    const repo = new DrizzleStorageRepository({
      queryBuilders: defaultQueryBuilders,
      logger: { debug: vi.fn(), error: logError, warn: vi.fn(), info: vi.fn() },
      callbacks: {
        async insert({ values }) {
          return [{ ...values }];
        },
        async update() {
          return [];
        },
        async delete() {
          throw new Error('db gone');
        },
        async select() {
          return [];
        },
      },
    });
    await Effect.runPromise(ContentiaStream.runCollect(repo.removeAtoms(['posts/x'])));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('removeAtoms'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('posts/x'));
  });

  it('does not throw when no logger is provided', async () => {
    const repo = makeRepoFull();
    await expect(
      Effect.runPromise(Effect.result(ContentiaTask.runValue(repo.getObject('any')))),
    ).resolves.toBeDefined();
  });
});

const failureOf = async (task: ContentiaTask.ContentiaTask<unknown>): Promise<{ code?: unknown }> => {
  const result = await ContentiaTask.runPromiseResult(task);
  if (result._tag !== 'Failure') throw new Error('expected the task to fail, and it succeeded');
  return result.failure as { code?: unknown };
};

/** A repository over the in-memory store, with some of its callbacks wrapped. */
const repoOver = (
  store: ReturnType<typeof makeInMemoryDrizzleStore>,
  wrap: (callbacks: DrizzleStorageCallbacks) => Partial<DrizzleStorageCallbacks> = () => ({}),
) =>
  new DrizzleStorageRepository({
    queryBuilders: store.queryBuilders,
    callbacks: { ...store.callbacks, ...wrap(store.callbacks) },
  });

describe('DrizzleStorageRepository write preconditions', () => {
  it('declares ifAbsent and ifVersion enforced, ifEmpty best-effort', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(
      repoOver(makeInMemoryDrizzleStore()).getCapabilities(),
    );
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'best-effort' });
  });

  it('reports a revisionId that changes on every write', async () => {
    const repo = repoOver(makeInMemoryDrizzleStore());
    const created = await ContentiaTask.runPromise(
      repo.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'posts/a', content: { v: 1 } }));
    expect(created.metadata?.revisionId).toEqual(expect.any(String));
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('updateObject from a current revisionId succeeds when the update callback returns no rows', async () => {
    const store = makeInMemoryDrizzleStore();
    // A driver without RETURNING (MySQL) may hand back no rows for an UPDATE that matched.
    const repo = repoOver(store, callbacks => ({
      async update(query) {
        await callbacks.update(query);
        return [];
      },
    }));
    const created = await ContentiaTask.runPromise(
      repo.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }),
    );

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'posts/a', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
    );
    expect(updated.content).toEqual({ v: 2 });
  });

  it('updateObject from a revisionId of a missing object fails with NotFoundError', async () => {
    const failure = await failureOf(
      repoOver(makeInMemoryDrizzleStore()).updateObject({
        key: 'posts/a',
        content: {},
        metadata: { revisionId: 'r1' },
      }),
    );
    expect(failure.code).toBe(NotFoundError.CODE);
  });

  it('createObject with content JSON cannot encode fails with InvalidData', async () => {
    const failure = await failureOf(
      repoOver(makeInMemoryDrizzleStore()).createObject({ key: 'posts/a', type: 'object', content: { n: 1n } }),
    );
    expect(failure.code).toBe(InvalidData.CODE);
  });
});

// Each race test lets another writer act right before the repository's own
// statement runs, after any check the repository made. The repository's write
// must fail and the other writer's row must survive.
describe('DrizzleStorageRepository concurrent writes', () => {
  const otherRow = (values: StorageModel): StorageModel => ({
    ...values,
    content: '{"by":"other writer"}',
    revision: 'other-writer',
  });

  it('ifAbsent: a create racing the existence check fails and keeps the other row', async () => {
    const store = makeInMemoryDrizzleStore();
    let injected = false;
    const repo = repoOver(store, callbacks => ({
      async insert(query) {
        if (!injected && query.values.key === 'posts/a') {
          injected = true;
          await callbacks.insert({ values: otherRow(query.values) });
        }
        return callbacks.insert(query);
      },
    }));

    const failure = await failureOf(repo.createObject({ key: 'posts/a', type: 'object', content: { by: 'us' } }));

    expect(injected).toBe(true);
    expect(failure.code).toBe(EntryAlreadyExistsError.CODE);
    expect((await ContentiaTask.runPromise(repo.getObject('posts/a'))).content).toEqual({ by: 'other writer' });
  });

  it('createOrUpdateObject that loses a create race updates the row instead', async () => {
    const store = makeInMemoryDrizzleStore();
    let injected = false;
    const repo = repoOver(store, callbacks => ({
      async insert(query) {
        if (!injected && query.values.key === 'posts/a') {
          injected = true;
          await callbacks.insert({ values: otherRow(query.values) });
        }
        return callbacks.insert(query);
      },
    }));

    const result = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ key: 'posts/a', type: 'object', content: { by: 'us' } }),
    );
    expect(injected).toBe(true);
    expect(result.content).toEqual({ by: 'us' });
  });

  it('ifVersion: an update racing another from the same revision fails and keeps the other update', async () => {
    const store = makeInMemoryDrizzleStore();
    const other = repoOver(store);
    const created = await ContentiaTask.runPromise(
      other.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }),
    );
    const base = created.metadata?.revisionId;
    let injected = false;
    const repo = repoOver(store, callbacks => ({
      async update(query) {
        if (!injected) {
          injected = true;
          await ContentiaTask.runPromise(
            other.updateObject({ key: 'posts/a', content: { by: 'other writer' }, metadata: { revisionId: base } }),
          );
        }
        return callbacks.update(query);
      },
    }));

    const failure = await failureOf(
      repo.updateObject({ key: 'posts/a', content: { by: 'us' }, metadata: { revisionId: base } }),
    );

    expect(injected).toBe(true);
    expect(failure.code).toBe(VersionMismatchError.CODE);
    expect((await ContentiaTask.runPromise(repo.getObject('posts/a'))).content).toEqual({ by: 'other writer' });
  });
});
