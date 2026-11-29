import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashId, TYPE_FILE, TYPE_FOLDER } from './sanity-datasource.js';
import { SanityStorageRepository } from './sanity-storage-repository.js';
import { API_URL, API_VERSION, createMockSanity, DATASET, PROJECT, sanityContractCase } from './testing/index.js';

runStorageRepositoryContract(sanityContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockSanity>;

beforeEach(() => {
  mock = createMockSanity();
});
afterEach(() => {
  mock.docs.clear();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new SanityStorageRepository({
    projectId: PROJECT,
    dataset: DATASET,
    auth: { token: 'sanity-test' },
    apiUrl: API_URL,
    apiVersion: API_VERSION,
    fetch: fetchImpl,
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

/** A fetch that runs `before` ahead of the first `/data/mutate` request: another writer landing between our read and our write. */
const beforeFirstMutate = (before: () => void): typeof fetch => {
  let fired = false;
  return async (input, init) => {
    if (!fired && String(input).includes('/data/mutate/')) {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SanityStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
  });

  it('commits deep keys + ancestor folders in a single atomic mutation transaction', async () => {
    const repo = makeRepo();
    // Watch how many mutate calls fly: with the transactional API there
    // should be exactly one for a deep create.
    let mutateCalls = 0;
    const innerFetch = mock.fetch;
    const wrapped: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.includes('/mutate/') && init?.method === 'POST') mutateCalls += 1;
      return innerFetch(input, init);
    };
    const watchingRepo = new SanityStorageRepository({
      projectId: PROJECT,
      dataset: DATASET,
      auth: { token: 'sanity-test' },
      apiUrl: API_URL,
      apiVersion: API_VERSION,
      fetch: wrapped,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

    void repo;
    await ContentiaTask.runPromise(
      watchingRepo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    expect(mutateCalls).toBe(1);

    // Confirm the doc layout we got: two folder markers + one file, all in
    // the same transaction.
    const folders = [...mock.docs.values()].filter(d => d._type === TYPE_FOLDER);
    const files = [...mock.docs.values()].filter(d => d._type === TYPE_FILE);
    expect(folders.map(d => d.path).sort()).toEqual(['a', 'a/b']);
    expect(files.map(d => d.path)).toEqual(['a/b/c']);
  });

  it('rejects a duplicate createObject for the same key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });
});

describe('SanityStorageRepository listing', () => {
  it('classifies contentiaObject as object-summary and contentiaFolder as folder-summary', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }),
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally and strips extensions', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('SanityStorageRepository optimistic concurrency', () => {
  it('rejects updateObject when the caller passes a stale `revisionId`', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );

    // Concurrent edit from a different client invalidates the rev.
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'someone else v2' } }),
    );

    await expect(
      ContentiaTask.runPromise(repo.updateObject({
        key: 'hello',
        content: { body: 'our v2' },
        metadata: { revisionId: created.metadata!.revisionId },
      })),
    ).rejects.toThrow(VersionMismatchError);
  });
});

describe('SanityStorageRepository concurrent writes', () => {
  it('createObject that loses the race for the key fails with EntryAlreadyExistsError and keeps theirs', async () => {
    const id = await hashId('notes/x');
    const repo = makeRepo(beforeFirstMutate(() => {
      mock.writeAsAnotherClient(id, {
        parent: 'notes',
        name: 'x.json',
        path: 'notes/x',
        extension: 'json',
        content: '1',
      });
    }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.docs.get(id)?.content).toBe('1');
    // The transaction is all or nothing: the folder marker it carried was not written either.
    expect([...mock.docs.values()].filter(d => d._type === TYPE_FOLDER)).toHaveLength(0);
  });

  it('updateObject that loses the race fails with VersionMismatchError and keeps theirs', async () => {
    const repo0 = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo0.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    const id = await hashId('hello');
    const repo = makeRepo(beforeFirstMutate(() => mock.writeAsAnotherClient(id, { content: 'theirs' })));
    const error = await failureOf(ContentiaTask.runPromise(repo.updateObject({
      key: 'hello',
      content: { body: 'ours' },
      metadata: { revisionId: created.metadata!.revisionId },
    })));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.docs.get(id)?.content).toBe('theirs');
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'data', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    mock.writeAsAnotherClient(await hashId('data'), { content: '{not json' });
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('data')))).toBeInstanceOf(InvalidData);
  });
});

describe('SanityStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect([...mock.docs.values()].some(d => d._type === TYPE_FOLDER && d.name === 'notes')).toBe(true);
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});
