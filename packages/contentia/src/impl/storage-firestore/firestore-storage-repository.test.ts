import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toFirestoreFields } from './firestore-datasource.js';
import { FirestoreStorageRepository } from './firestore-storage-repository.js';
import { createMockFirestore, firestoreContractCase, type MockFirestore } from './testing/index.js';

runStorageRepositoryContract(firestoreContractCase);

const PROJECT = 'demo-project';
const API_URL = 'https://mock.firestore.test/v1';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: MockFirestore;

beforeEach(() => {
  mock = createMockFirestore({ projectId: PROJECT, apiUrl: API_URL });
  requests = [];
});
afterEach(() => {
  mock.docs.clear();
});

type Intercept = (url: URL, method: string) => Response | Promise<Response> | undefined;

/** Requests the repository sent, as `METHOD path?query`. */
let requests: string[];

const makeRepo = (intercept?: Intercept) =>
  new FirestoreStorageRepository({
    auth: { accessToken: 'ya29.fake' },
    projectId: PROJECT,
    apiUrl: API_URL,
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      requests.push(`${method} ${url.pathname}${url.search}`);
      return (await intercept?.(url, method)) ?? mock.fetch(input, init);
    },
    rootCollection: 'contentia',
    itemsCollection: 'items',
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
    },
    defaultFileExtension: 'md',
  });

const seed = (path: string, fields: Record<string, unknown>) => {
  const now = new Date('2026-05-01').toISOString();
  mock.docs.set(path, { fields: toFirestoreFields(fields), createTime: now, updateTime: now });
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FirestoreStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(mock.docs.has('contentia/hello.md')).toBe(true);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.docs.has('contentia/hello.md')).toBe(false);
  });

  it('uses alternating collection/document paths for nested keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    // Folder markers for a and a/b
    expect(mock.docs.has('contentia/a')).toBe(true);
    expect(mock.docs.has('contentia/a/items/b')).toBe(true);
    // The leaf file under the alternating subcollection scheme
    expect(mock.docs.has('contentia/a/items/b/items/c.md')).toBe(true);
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

  it('rejects keys with characters outside `^[A-Za-z0-9._-]+$`', async () => {
    const repo = makeRepo();
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'has spaces', content: { body: 'x' } }),
      ),
    ).rejects.toThrow(/letters, digits, hyphens, underscores/i);
  });
});

describe('FirestoreStorageRepository listing', () => {
  it('classifies file documents as object-summary and folder markers as folder-summary', async () => {
    seed('contentia/notes', { _type: 'folder' });
    seed('contentia/notes/items/a.md', { _type: 'file', _extension: 'md', _content: 'a' });
    seed('contentia/top.md', { _type: 'file', _extension: 'md', _content: 't' });

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally', async () => {
    seed('contentia/1.md', { _type: 'file', _extension: 'md', _content: 'a' });
    seed('contentia/2.md', { _type: 'file', _extension: 'md', _content: 'b' });
    seed('contentia/10.md', { _type: 'file', _extension: 'md', _content: 'c' });
    seed('contentia/11.md', { _type: 'file', _extension: 'md', _content: 'd' });

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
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

describe('FirestoreStorageRepository folder semantics', () => {
  it('createFolder writes a folder marker document at the requested path', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));

    expect(mock.docs.has('contentia/notes')).toBe(true);
    const fields = mock.docs.get('contentia/notes')?.fields;
    expect(fields?.['_type']).toEqual({ stringValue: 'folder' });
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
    expect(mock.docs.has('contentia/notes')).toBe(true);
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});

describe('FirestoreStorageRepository key validation', () => {
  it.each(['notes/..', '../escape', 'a/./b', '.'])(
    'rejects the dot segment in "%s" before sending a request',
    async key => {
      const repo = makeRepo();
      await expect(
        ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body: 'x' } })),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(ContentiaTask.runPromise(repo.getObject(key))).rejects.toBeInstanceOf(BadRequestError);
      await expect(ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key }))).rejects.toBeInstanceOf(
        BadRequestError,
      );
      expect(requests).toEqual([]);
    },
  );
});

describe('FirestoreStorageRepository revisions', () => {
  const docUpdateTime = (path: string) => mock.docs.get(path)?.updateTime;

  it('reports a new revisionId for every write, even within one millisecond', async () => {
    // Firestore's updateTime has microsecond precision and increases with every change.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const repo = makeRepo();
      const created = await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
      );
      const first = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));
      const second = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'three' } }));
      expect(new Set([created, first, second].map(o => o.metadata?.revisionId)).size).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and leaves the document alone', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'hello', content: { body: 'three' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(mock.docs.get('contentia/hello.md')?.fields['_content']).toEqual({ stringValue: 'two' });
  });

  it('updateObject with the current revisionId makes the write conditional on it', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    requests = [];
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'two' }, metadata: created.metadata }),
    );
    const patch = requests.find(r => r.startsWith('PATCH '));
    expect(new URL(`https://x${patch!.slice('PATCH '.length)}`).searchParams.get('currentDocument.updateTime')).toBe(
      created.metadata?.revisionId,
    );
    expect(updated.content).toEqual({ body: 'two' });
    expect(updated.metadata?.revisionId).toBe(docUpdateTime('contentia/hello.md'));
  });

  it('a write that loses the race to another writer fails with VersionMismatchError', async () => {
    const created = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    // Another writer commits between the repository's read and its PATCH.
    const repo = makeRepo((url, method) => {
      const doc = mock.docs.get('contentia/hello.md');
      if (method === 'PATCH' && doc) doc.updateTime = '2099-01-01T00:00:00.000001Z';
      return undefined;
    });
    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'hello', content: { body: 'two' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(mock.docs.get('contentia/hello.md')?.fields['_content']).toEqual({ stringValue: 'one' });
  });

  it('updateObject does not recreate a document deleted after it was read', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'hello', content: { body: 'one' } }));
    const repo = makeRepo((url, method) => {
      if (method === 'PATCH') mock.docs.delete('contentia/hello.md');
      return undefined;
    });
    await expect(
      ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } })),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(mock.docs.has('contentia/hello.md')).toBe(false);
  });

  it('createObject that loses the race to another create fails with EntryAlreadyExistsError', async () => {
    const repo = makeRepo((url, method) => {
      if (method === 'PATCH' && url.pathname.endsWith('/hello.md')) {
        seed('contentia/hello.md', { _type: 'file', _extension: 'md', _content: 'theirs' });
      }
      return undefined;
    });
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'mine' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.docs.get('contentia/hello.md')?.fields['_content']).toEqual({ stringValue: 'theirs' });
  });
});

describe('FirestoreStorageRepository folder chain', () => {
  it('refuses to turn an existing file document into a folder', async () => {
    seed('contentia/a.md', { _type: 'file', _extension: 'md', _content: 'keep me' });
    await expect(
      ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'a.md/b', content: { body: 'x' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.docs.get('contentia/a.md')?.fields['_type']).toEqual({ stringValue: 'file' });
    expect(mock.docs.has('contentia/a.md/items/b.md')).toBe(false);
  });
});

describe('FirestoreStorageRepository depth listings', () => {
  const PAGE = { offset: 0, limit: 100 };

  it('skips a nested folder whose marker is gone mid-walk, with a recoverable NotFoundError', async () => {
    seed('contentia/a', { _type: 'folder' });
    seed('contentia/a/items/b', { _type: 'folder' });
    seed('contentia/a/items/d', { _type: 'folder' });
    seed('contentia/a/items/d/items/e.md', { _type: 'file', _extension: 'md', _content: 'e' });

    const repo = makeRepo((url, method) => {
      if (method === 'GET' && url.pathname.endsWith('/contentia/a/items/b')) {
        return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'gone' } }), {
          status: 404,
        });
      }
      return undefined;
    });
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('a', { depth: 3, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['a/b', 'a/d', 'a/d/e']);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('fails the listing when a nested folder fails for any other reason', async () => {
    seed('contentia/a', { _type: 'folder' });
    seed('contentia/a/items/b', { _type: 'folder' });

    const repo = makeRepo((url, method) =>
      method === 'GET' && url.pathname.endsWith('/contentia/a/items/b/items')
        ? new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'down' } }), {
          status: 503,
        })
        : undefined
    );
    await expect(
      ContentiaStream.runPromiseCollect(repo.listAtomSummaries('a', { depth: 3, pagination: PAGE })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
