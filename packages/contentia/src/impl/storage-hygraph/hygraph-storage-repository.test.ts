import {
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
import { beforeEach, describe, expect, it } from 'vitest';

import type { HygraphStage } from './hygraph-datasource.js';
import { HygraphStorageRepository } from './hygraph-storage-repository.js';
import {
  createMockHygraph,
  ENDPOINT,
  hygraphContractCase,
  hygraphPublishedContractCase,
  type MockHygraphOptions,
} from './testing/index.js';

runStorageRepositoryContract(hygraphContractCase);
runStorageRepositoryContract(hygraphPublishedContractCase);

const PAGE = { offset: 0, limit: 1000 };

let mock: ReturnType<typeof createMockHygraph>;

beforeEach(() => {
  mock = createMockHygraph();
});

const useMock = (options: MockHygraphOptions): void => {
  mock = createMockHygraph(options);
};

const makeRepo = (options: { stage?: HygraphStage, fetch?: typeof fetch } = {}) =>
  new HygraphStorageRepository({
    endpoint: ENDPOINT,
    auth: { token: 'hygraph-test' },
    fetch: options.fetch ?? mock.fetch,
    stage: options.stage,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
      json: {
        format: { mediaType: 'application/json' } as never,
        serializeDocumentFileContents: async content => JSON.stringify(content),
        deserializeDocumentFileContents: async raw => JSON.parse(raw),
      },
    },
    defaultFileExtension: 'md',
  });

/** A fetch that runs `before` ahead of the first `operationName` request: another writer landing after our probe. */
const beforeFirst = (operationName: string, before: () => void): typeof fetch => {
  let fired = false;
  return async (input, init) => {
    const op = (JSON.parse((init?.body as string) ?? '{}') as { operationName?: string }).operationName;
    if (!fired && op === operationName) {
      fired = true;
      before();
    }
    return mock.fetch(input, init);
  };
};

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

const draftFiles = () => [...mock.files.DRAFT.values()];

describe('HygraphStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    expect(draftFiles().find(f => f.name === 'hello.md')?.content).toBe('hi');

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'updated' } }));
    expect(updated.content).toEqual({ body: 'updated' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(draftFiles().some(f => f.name === 'hello.md')).toBe(false);
  });

  it('auto-creates ancestor folders for deep keys via the GraphQL mutation', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }));
    expect([...mock.folders.DRAFT.values()].map(f => f.path).sort()).toEqual(['a', 'a/b']);
    expect(draftFiles().find(f => f.path === 'a/b/c')?.content).toBe('deep');
  });

  it('rejects a duplicate createObject for the same key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('revisionId changes on update even when updatedAt does not', async () => {
    // Two writes within one tick of Hygraph's clock.
    useMock({ clock: () => '2026-01-01T00:00:00.000Z' });
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }));
    const v2 = await ContentiaTask.runPromise(repo.updateObject({ key: 'x', content: { body: 'b' } }));
    expect(v2.updatedAt).toBe(v1.updatedAt);
    expect(v2.metadata?.revisionId).not.toBe(v1.metadata?.revisionId);
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.updateObject({ key: 'x', content: { body: 'b' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'x', content: { body: 'c' }, metadata: { revisionId: v1.metadata?.revisionId } }),
      ),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(draftFiles().find(f => f.path === 'x')?.content).toBe('b');

    // The current revision is accepted.
    const current = await ContentiaTask.runPromise(repo.getObject('x'));
    const v3 = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'x', content: { body: 'c' }, metadata: { revisionId: current.metadata?.revisionId } }),
    );
    expect(v3.content).toEqual({ body: 'c' });
  });

  it('getAtom propagates a failing folder lookup instead of falling through', async () => {
    const failing: typeof fetch = async (input, init) => {
      const op = (JSON.parse((init?.body as string) ?? '{}') as { operationName?: string }).operationName;
      if (op === 'GetContentiaFolder') return new Response('unavailable', { status: 503 });
      return mock.fetch(input, init);
    };
    const error = await failureOf(ContentiaTask.runPromise(makeRepo({ fetch: failing }).getAtom('notes')));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('HygraphStorageRepository concurrent writes', () => {
  it('createObject that loses the race for the path fails with EntryAlreadyExistsError and keeps theirs', async () => {
    const ts = new Date(0).toISOString();
    const repo = makeRepo({
      fetch: beforeFirst('CreateContentiaObject', () => {
        mock.files.DRAFT.set('theirs', {
          id: 'theirs',
          parent: '',
          name: 'x.json',
          path: 'x',
          extension: 'json',
          content: '{"theirs":true}',
          createdAt: ts,
          updatedAt: ts,
        });
      }),
    });
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(draftFiles().filter(f => f.path === 'x').map(f => f.content)).toEqual(['{"theirs":true}']);
  });

  it('a schema whose ContentiaObject.path is not unique fails reads instead of allowing two entries per key', async () => {
    useMock({ uniquePath: false });
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('x')))).toBeInstanceOf(InternalError);
    const error = await failureOf(
      ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'x', content: { body: 'a' } })),
    );
    expect(error).toBeInstanceOf(InternalError);
    expect(draftFiles()).toHaveLength(0);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'data', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    const node = draftFiles().find(f => f.path === 'data')!;
    mock.files.DRAFT.set(node.id, { ...node, content: '{not json' });
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('data')))).toBeInstanceOf(InvalidData);
  });
});

describe("HygraphStorageRepository with stage: 'PUBLISHED'", () => {
  it('publishes what it writes, so the read-back sees the write', async () => {
    const repo = makeRepo({ stage: 'PUBLISHED' });
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.content).toEqual({ body: 'hi' });
    expect([...mock.files.PUBLISHED.values()].map(f => f.path)).toEqual(['notes/hello']);
    expect([...mock.folders.PUBLISHED.values()].map(f => f.path)).toEqual(['notes']);

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/hello', content: { body: 'v2' } }));
    expect(updated.content).toEqual({ body: 'v2' });
    expect((await ContentiaTask.runPromise(repo.getObject('notes/hello'))).content).toEqual({ body: 'v2' });

    const listed = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', { depth: 2, pagination: PAGE }));
    expect(listed.data.map(s => s.key).sort()).toEqual(['notes', 'notes/hello']);
  });

  it('refuses to create a key that exists only as an unpublished draft', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'draft', content: { body: 'd' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(
        makeRepo({ stage: 'PUBLISHED' }).createObject({ type: 'object', key: 'draft', content: { body: 'p' } }),
      ),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(draftFiles().filter(f => f.path === 'draft')).toHaveLength(1);
  });

  it('publishes an ancestor folder that exists only as a draft instead of duplicating it', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      makeRepo({ stage: 'PUBLISHED' }).createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    expect([...mock.folders.DRAFT.values()].filter(f => f.path === 'notes')).toHaveLength(1);
    expect([...mock.folders.PUBLISHED.values()].map(f => f.path)).toEqual(['notes']);
  });
});

describe('HygraphStorageRepository listing', () => {
  it('lists files + folders in one GraphQL query', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));

    mock.operations.length = 0;
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(mock.operations.filter(op => op === 'ListContentiaChildren')).toHaveLength(1);
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type] as const))).toEqual({
      notes: 'folder-summary',
      top: 'object-summary',
    });
  });

  it('pages through folders with more children than one page holds', async () => {
    // Hygraph returns 10 entries when `first` is absent, and at most 100 per page.
    for (let i = 0; i < 150; i += 1) {
      const name = `f${String(i).padStart(3, '0')}`;
      const ts = new Date(0).toISOString();
      mock.files.DRAFT.set(`bulk-${i}`, {
        id: `bulk-${String(i).padStart(4, '0')}`,
        parent: '',
        name: `${name}.md`,
        path: name,
        extension: 'md',
        content: name,
        createdAt: ts,
        updatedAt: ts,
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const ts = new Date(0).toISOString();
      mock.folders.DRAFT.set(`dir-${i}`, {
        id: `dir-${String(i).padStart(4, '0')}`,
        parent: '',
        name: `d${String(i).padStart(2, '0')}`,
        path: `d${String(i).padStart(2, '0')}`,
        createdAt: ts,
        updatedAt: ts,
      });
    }
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.filter(s => s.type === 'object-summary')).toHaveLength(150);
    expect(collected.data.filter(s => s.type === 'folder-summary')).toHaveLength(12);
    expect(collected.done.total).toBe(162);
  });

  it('sorts numeric filenames naturally', async () => {
    const repo = makeRepo();
    for (const key of ['1', '10', '2']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body: key } }));
    }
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
});

describe('HygraphStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect([...mock.folders.DRAFT.values()].some(f => f.path === 'notes')).toBe(true);
  });

  it('counts an unpublished child when deciding a folder is empty', async () => {
    const published = makeRepo({ stage: 'PUBLISHED' });
    await ContentiaTask.runPromise(published.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/draft', content: { body: 'd' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(published.removeAtoms(['notes']));
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect([...mock.folders.DRAFT.values()].some(f => f.path === 'notes')).toBe(true);
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});
