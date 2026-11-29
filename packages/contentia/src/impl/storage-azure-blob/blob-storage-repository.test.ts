import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageSerializerRegistry } from 'contentia/storage';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { azureContractCase, createMockBlobOps, type MockBlobOps } from './testing/index.js';

import { type AzureContainerClientLike, azureContainerOps, type BlobOps } from './blob-datasource.js';
import { AzureBlobStorageRepository } from './blob-storage-repository.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: MockBlobOps;

beforeEach(() => {
  mock = createMockBlobOps();
});

const markdown: StorageSerializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async raw => ({ body: raw }),
  },
};

const json: StorageSerializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async content => JSON.stringify(content),
    deserializeDocumentFileContents: async raw => JSON.parse(raw),
  },
};

const makeRepo = (basePath?: string, ops: BlobOps = mock.ops, serializerRegistry = markdown) =>
  new AzureBlobStorageRepository({ ops, basePath, serializerRegistry, defaultFileExtension: 'md' });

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
      download: async () => ({
        content: '',
        properties: { contentLength: 0, lastModified: new Date(), etag: '"x"' },
      }),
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

describe('AzureBlobStorageRepository folders', () => {
  it('removeAtoms removes a folder that holds only its .keep marker', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.store.has('empty/.keep')).toBe(false);
  });

  it('removeAtoms refuses a folder with a blob in it, and keeps both', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    seed('notes/a.md', 'a');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.store.has('notes/.keep')).toBe(true);
    expect(mock.store.has('notes/a.md')).toBe(true);
  });
});

describe('AzureBlobStorageRepository under concurrent writers', () => {
  it('declares ifAbsent enforced for one extension, best-effort for several', async () => {
    const one = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(one.writePreconditions).toMatchObject({
      ifAbsent: 'enforced',
      ifVersion: 'enforced',
      ifEmpty: 'best-effort',
    });
    const two = await ContentiaTask.runPromise(
      makeRepo(undefined, mock.ops, { ...markdown, ...json }).getCapabilities(),
    );
    expect(two.writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'enforced',
      ifEmpty: 'best-effort',
    });
  });

  it('ifAbsent: a create that lands after the existence probe makes this create fail', async () => {
    mock.beforeNextUpload(async () => {
      await ContentiaTask.runPromise(
        makeRepo().createObject({ type: 'object', key: 'race', content: { body: 'rival' } }),
      );
    });

    const error = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'race', content: { body: 'mine' } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.store.get('race.md')?.content).toBe('rival');
  });

  it('ifVersion: an update that lands after the caller read the blob makes this update fail', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'race', content: { body: 'v1' } }),
    );
    const base = created.metadata?.revisionId;
    mock.beforeNextUpload(async () => {
      await ContentiaTask.runPromise(
        makeRepo().updateObject({ key: 'race', content: { body: 'rival' }, metadata: { revisionId: base } }),
      );
    });

    const error = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'race', content: { body: 'mine' }, metadata: { revisionId: base } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.store.get('race.md')?.content).toBe('rival');
  });

  it('getObject reports the ETag of the content it read, even when a write lands mid-read', async () => {
    seed('hello.md', 'v1');
    // A write between the existence probe and the download.
    const ops: BlobOps = {
      ...mock.ops,
      exists: async name => {
        const found = await mock.ops.exists(name);
        if (found) await mock.ops.upload(name, 'v2', 'text/markdown');
        return found;
      },
    };

    const object = await ContentiaTask.runPromise(makeRepo(undefined, ops).getObject('hello'));
    expect(object.content).toEqual({ body: 'v2' });
    expect(object.metadata?.revisionId).toBe(mock.store.get('hello.md')?.etag);
  });
});

describe('azureContainerOps', () => {
  const containerClient = (
    download: () => ReturnType<ReturnType<AzureContainerClientLike['getBlobClient']>['download']>,
    uploads: unknown[] = [],
  ): AzureContainerClientLike => ({
    getBlobClient: () => ({ exists: async () => true, download, deleteIfExists: async () => undefined }),
    getBlockBlobClient: () => ({
      upload: async (_body, _length, options) => {
        uploads.push(options);
        return { etag: '"uploaded"', lastModified: new Date('2026-05-02') };
      },
    }),
    listBlobsByHierarchy: async function*() {/* yields nothing */},
  });

  it('download takes the ETag and timestamps from the download response itself', async () => {
    const ops = azureContainerOps(containerClient(async () => ({
      blobBody: Promise.resolve(new Blob(['hello'])),
      etag: '"from-download"',
      lastModified: new Date('2026-05-01'),
      contentLength: 5,
      contentType: 'text/markdown',
    })));

    expect(await ops.download('hello.md')).toEqual({
      content: 'hello',
      properties: {
        etag: '"from-download"',
        lastModified: new Date('2026-05-01'),
        contentLength: 5,
        contentType: 'text/markdown',
      },
    });
  });

  it('upload passes its conditions to the SDK', async () => {
    const uploads: unknown[] = [];
    const ops = azureContainerOps(containerClient(async () => ({}), uploads));
    await ops.upload('a.md', 'x', 'text/markdown', { ifNoneMatch: '*' });
    await ops.upload('a.md', 'y', 'text/markdown');
    expect(uploads).toEqual([
      { blobHTTPHeaders: { blobContentType: 'text/markdown' }, conditions: { ifNoneMatch: '*' } },
      { blobHTTPHeaders: { blobContentType: 'text/markdown' } },
    ]);
  });
});

describe('AzureBlobStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    mock.store.set('broken.json', {
      content: '{not json',
      contentType: 'application/json',
      lastModified: new Date('2026-05-01'),
      etag: '"broken"',
    });
    const error = await ContentiaTask.runPromise(makeRepo(undefined, mock.ops, json).getObject('broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});

runStorageRepositoryContract(azureContractCase);
