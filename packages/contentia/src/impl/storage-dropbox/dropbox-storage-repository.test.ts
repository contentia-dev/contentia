import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { DropboxStorageRepository } from './dropbox-storage-repository.js';
import { ACCESS_TOKEN, API_URL, CONTENT_URL, createMockDropbox, dropboxContractCase } from './testing/index.js';

runStorageRepositoryContract(dropboxContractCase);

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let drop: ReturnType<typeof createMockDropbox>;

beforeEach(() => {
  drop = createMockDropbox();
});

const markdown = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
};

const makeRepo = (rootPath = '', fetchImpl: typeof fetch = drop.fetch) =>
  new DropboxStorageRepository({
    auth: { accessToken: ACCESS_TOKEN },
    apiUrl: API_URL,
    contentUrl: CONTENT_URL,
    rootPath,
    fetch: fetchImpl,
    serializerRegistry: markdown,
    defaultFileExtension: 'md',
  });

const PAGE = { offset: 0, limit: 100 };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DropboxStorageRepository listing', () => {
  it('sorts numeric filenames naturally and strips extensions', async () => {
    drop.seedFile('/1.md', 'a');
    drop.seedFile('/2.md', 'b');
    drop.seedFile('/10.md', 'c');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('classifies files as object-summary and folders as folder-summary', async () => {
    drop.seedFolder('/notes');
    drop.seedFile('/top.md', 'x');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('respects rootPath — paths above the configured root are invisible', async () => {
    drop.seedFolder('/site-a');
    drop.seedFile('/site-a/hello.md', 'hi');
    drop.seedFile('/outside.md', 'leak');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo('/site-a').listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['hello']);
  });
});

describe('DropboxStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    expect(drop.content('/hello.md')).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect(drop.content('/hello.md')).toBe('updated');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(drop.entry('/hello.md')).toBeUndefined();
  });

  it('createObject ensures the ancestor folder chain for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    expect(drop.entry('/a')?.['.tag']).toBe('folder');
    expect(drop.entry('/a/b')?.['.tag']).toBe('folder');
    expect(drop.entry('/a/b/c.md')?.['.tag']).toBe('file');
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

  it('createFolder writes a real Dropbox folder (no .keep placeholder)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));

    expect(drop.entry('/notes')?.['.tag']).toBe('folder');
    expect(drop.paths().some(p => p.endsWith('.keep'))).toBe(false);
  });

  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(drop.entry('/notes')).toBeDefined();
  });
});

describe('DropboxStorageRepository token refresh', () => {
  it('calls tokenProvider before every request, picking up refreshed tokens', async () => {
    let callCount = 0;
    const repo = new DropboxStorageRepository({
      auth: {
        tokenProvider: () => {
          callCount += 1;
          return ACCESS_TOKEN;
        },
      },
      apiUrl: API_URL,
      contentUrl: CONTENT_URL,
      fetch: drop.fetch,
      serializerRegistry: markdown,
      defaultFileExtension: 'md',
    });

    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(callCount).toBeGreaterThan(1);
  });

  it('maps a throwing tokenProvider to a typed error', async () => {
    const repo = new DropboxStorageRepository({
      auth: {
        tokenProvider: () => {
          throw new Error('refresh endpoint down');
        },
      },
      apiUrl: API_URL,
      contentUrl: CONTENT_URL,
      fetch: drop.fetch,
      serializerRegistry: markdown,
      defaultFileExtension: 'md',
    });
    const error = await ContentiaTask.runPromise(repo.getObject('hello')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('DropboxStorageRepository write conflicts', () => {
  it('fails updateObject with VersionMismatchError when the revisionId is stale', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'v2' } }));

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'hello',
          content: { body: 'v3' },
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(drop.content('/hello.md')).toBe('v2');
  });

  it('fails a stale update even when the file already holds the same content', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'v2' } }));

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'hello',
          content: { body: 'v2' },
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('accepts updateObject with the current revisionId', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'hello',
        content: { body: 'v2' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'v2' });
  });

  // Another client writes the file between createObject's existence probe and its upload.
  const racingUpload = (content: string): typeof fetch => async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === `${CONTENT_URL}/files/upload` && !drop.entry('/hello.md')) drop.seedFile('/hello.md', content);
    return drop.fetch(input, init);
  };

  it('fails createObject with EntryAlreadyExistsError when the file appears before the upload', async () => {
    const repo = makeRepo('', racingUpload('theirs'));
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'ours' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(drop.content('/hello.md')).toBe('theirs');
  });

  it('fails createObject with EntryAlreadyExistsError even when the racing file has the same content', async () => {
    const repo = makeRepo('', racingUpload('same'));
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'same' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('maps an unreadable response to InternalError', async () => {
    const garbled: typeof fetch = async () => new Response('<html>oops</html>', { status: 200 });
    const error = await ContentiaTask.runPromise(makeRepo('', garbled).getObject('hello')).catch(e => e);
    expect(error).toBeInstanceOf(InternalError);
  });
});
