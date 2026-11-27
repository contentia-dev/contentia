import { ContentiaStream, ContentiaTask, NotFoundError, ServiceUnavailableError } from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { azureContractCase, createMockBlobOps, type MockBlobOps } from './testing/index.js';

import type { BlobOps } from './blob-datasource.js';
import { AzureBlobStorageRepository } from './blob-storage-repository.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: MockBlobOps;

beforeEach(() => {
  mock = createMockBlobOps();
});

const makeRepo = (basePath?: string, ops: BlobOps = mock.ops) =>
  new AzureBlobStorageRepository({
    ops,
    basePath,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
    },
    defaultFileExtension: 'md',
  });

const seed = (name: string, content = '') => {
  mock.store.set(name, {
    content,
    contentType: 'text/markdown',
    lastModified: new Date('2026-05-01'),
    etag: `"seed-${name}"`,
  });
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AzureBlobStorageRepository listing', () => {
  it('sorts numeric filenames naturally', async () => {
    seed('1.md');
    seed('2.md');
    seed('10.md');
    seed('11.md');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('returns common-prefix children as folder-summary entries', async () => {
    seed('notes/a.md');
    seed('notes/b.md');
    seed('top.md');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('honours basePath — blobs above the configured prefix are invisible', async () => {
    seed('content/hello.md');
    seed('content/notes/a.md');
    seed('other/ignored.md');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo('content').listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    const keys = collected.data.map(s => s.key).sort();
    expect(keys).toEqual(['hello', 'notes']);
  });
});

describe('AzureBlobStorageRepository CRUD round-trip', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toMatch(/etag-/);
    expect(mock.store.has('hello.md')).toBe(true);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(mock.store.get('hello.md')?.content).toBe('updated');
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.store.has('hello.md')).toBe(false);
  });

  it('rejects a second createObject for the same key', async () => {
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

  it('createFolder writes a .keep placeholder so the folder shows up', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(mock.store.has('notes/.keep')).toBe(true);

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes']);
    expect(collected.data[0].type).toBe('folder-summary');
  });

  it('removing a non-existent key surfaces NotFoundError as a recoverable warning', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().removeAtoms(['does-not-exist']),
    );
    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('createObject auto-tolerates nested keys without folder markers', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );
    // Azure (like S3) does not need explicit folder markers for nested writes.
    expect(mock.store.has('a/b/c.md')).toBe(true);
    expect(mock.store.has('a/.keep')).toBe(false);
    expect(mock.store.has('a/b/.keep')).toBe(false);
  });
});

describe('AzureBlobStorageRepository BlobOps abstraction', () => {
  it('accepts any BlobOps implementation — no SDK required for tests', () => {
    // The simple fact this test file constructs a repo from a plain object
    // satisfying BlobOps proves the abstraction works. Make it explicit.
    const fakeOps: BlobOps = {
      exists: async () => false,
      getProperties: async () => null,
      download: async () => '',
      upload: async () => ({ contentLength: 0, lastModified: new Date(), etag: '"x"' }),
      delete: async () => undefined,
      async *listByHierarchy() {/* yields nothing */},
    };
    const repo = new AzureBlobStorageRepository({
      ops: fakeOps,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async () => '',
          deserializeDocumentFileContents: async () => ({}),
        },
      },
      defaultFileExtension: 'md',
    });
    expect(repo).toBeInstanceOf(AzureBlobStorageRepository);
  });
});

describe('AzureBlobStorageRepository lookup failures', () => {
  /** An Azure SDK `RestError`-shaped failure. */
  const serverBusy = () => Object.assign(new Error('Server busy'), { statusCode: 503, code: 'ServerBusy' });

  /** The mock, with every existence probe and hierarchy listing failing. */
  const failingOps = (): BlobOps => ({
    ...mock.ops,
    exists: async () => {
      throw serverBusy();
    },
    getProperties: async () => {
      throw serverBusy();
    },
    listByHierarchy: () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(serverBusy()) }),
    }),
  });

  it('getAtom on a key that does not exist fails with NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo().getAtom('nope')).catch(e => e);
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it('getAtom surfaces a failed probe as the mapped error, not NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo(undefined, failingOps()).getAtom('hello')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getObject surfaces a failed probe as the mapped error, not NotFoundError', async () => {
    seed('hello.md', 'hi');
    const error = await ContentiaTask.runPromise(makeRepo(undefined, failingOps()).getObject('hello')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getAtom surfaces a failed folder listing as the mapped error', async () => {
    const ops: BlobOps = { ...failingOps(), exists: mock.ops.exists };
    const error = await ContentiaTask.runPromise(makeRepo(undefined, ops).getAtom('notes')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not upload when the existence probe fails', async () => {
    const error = await ContentiaTask.runPromise(
      makeRepo(undefined, failingOps()).createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(mock.store.size).toBe(0);
  });

  it('removeAtoms reports a failed probe as that error, not as a missing key', async () => {
    const removed = await ContentiaStream.runPromiseCollect(makeRepo(undefined, failingOps()).removeAtoms(['hello']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
  });
});

runStorageRepositoryContract(azureContractCase);
