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
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import * as Result from 'effect/Result';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PocketBaseStorageRepository } from './pocketbase-storage-repository.js';
import { COLLECTION, createMockPb, matchFilter, pocketbaseContractCase, URL_BASE } from './testing/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockPb>;

beforeEach(() => {
  mock = createMockPb();
});
afterEach(() => {
  mock.records.clear();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new PocketBaseStorageRepository({
    url: URL_BASE,
    auth: { token: 'pb-test-jwt' },
    fetch: fetchImpl,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
    },
    defaultFileExtension: 'md',
  });

// ---------------------------------------------------------------------------
// Tests — start with a parser sanity check, then the repository behaviours.
// ---------------------------------------------------------------------------

describe('PocketBase filter parser (mock)', () => {
  it('parses and evaluates the exact filter shapes the repository emits', () => {
    const record = {
      id: '1',
      collectionName: COLLECTION,
      created: '',
      updated: '',
      parent: 'notes',
      name: 'a.md',
      type: 'file',
      path: 'notes/a',
    };
    expect(matchFilter('parent = "notes"', record)).toBe(true);
    expect(matchFilter('parent = "other"', record)).toBe(false);
    expect(matchFilter('type = "file" && parent = "notes"', record)).toBe(true);
    expect(matchFilter('type = "file" && parent = "notes" && (name = "a.md" || name = "b.md")', record)).toBe(true);
    expect(matchFilter('type = "file" && parent = "notes" && (name = "x.md" || name = "y.md")', record)).toBe(false);
    expect(matchFilter('path = "notes/a"', record)).toBe(true);
  });
});

describe('PocketBaseStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    const onWire = [...mock.records.values()].find(r => r.name === 'hello.md');
    expect(onWire?.content).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect([...mock.records.values()].some(r => r.name === 'hello.md')).toBe(false);
  });

  it('auto-creates ancestor folder records for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    const all = [...mock.records.values()];
    const folders = all.filter(r => r.type === 'folder').map(r => r.path).sort();
    const files = all.filter(r => r.type === 'file').map(r => r.path);
    expect(folders).toEqual(['a', 'a/b']);
    expect(files).toEqual(['a/b/c']);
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

describe('PocketBaseStorageRepository revisions', () => {
  it('changes revisionId on update even when PocketBase stamps the same `updated` millisecond', async () => {
    const frozen = new Date('2026-01-01T00:00:00.000Z');
    const repo = makeRepo(createMockPb({ now: () => frozen }).fetch);
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));
    expect(created.metadata?.revisionId).toBeDefined();
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('fails an update against a stale revisionId with VersionMismatchError and leaves the content', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));

    const stale = await ContentiaTask.runPromiseResult(
      repo.updateObject({ key: 'hello', content: { body: 'three' }, metadata: created.metadata }),
    );
    expect(Result.isFailure(stale) && stale.failure).toBeInstanceOf(VersionMismatchError);
    expect([...mock.records.values()].find(r => r.name === 'hello.md')?.content).toBe('two');
  });

  it('applies an update whose revisionId is current', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'two' }, metadata: created.metadata }),
    );
    expect(updated.content).toEqual({ body: 'two' });
  });
});

describe('PocketBaseStorageRepository concurrent writes', () => {
  /** A `fetch` that lets `before` act as another writer just before each request reaches PocketBase. */
  const racing = (before: (method: string, body: Record<string, unknown>) => void): typeof fetch => (input, init) => {
    before((init?.method ?? 'GET').toUpperCase(), JSON.parse((init?.body as string | undefined) ?? '{}'));
    return mock.fetch(input, init);
  };
  const otherWriter = (fields: Record<string, string>) =>
    mock.records.set(`other-${fields.path}`, {
      id: `other-${fields.path}`,
      collectionName: COLLECTION,
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-01-01T00:00:00.000Z',
      ...fields,
    });

  it('createObject that loses the race to another create fails with EntryAlreadyExistsError', async () => {
    // Another writer creates the key after the duplicate lookup, before this create's POST.
    const repo = makeRepo(racing((method, body) => {
      if (method === 'POST' && body.path === 'hello') {
        otherWriter({ parent: '', name: 'hello.md', path: 'hello', type: 'file', extension: 'md', content: 'theirs' });
      }
    }));
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'mine' } }),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...mock.records.values()].filter(r => r.path === 'hello').map(r => r.content)).toEqual(['theirs']);
  });

  it('createObject counts an ancestor folder another writer created first as created', async () => {
    const repo = makeRepo(racing((method, body) => {
      if (method === 'POST' && body.path === 'notes') {
        otherWriter({ parent: '', name: 'notes', path: 'notes', type: 'folder' });
      }
    }));
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );
    expect(created.key).toBe('notes/a');
    expect([...mock.records.values()].filter(r => r.path === 'notes')).toHaveLength(1);
  });

  it('createObject fails when an ancestor path holds a file', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'a', content: { body: 'file' } }));
    const result = await ContentiaTask.runPromiseResult(
      makeRepo().createObject({ type: 'object', key: 'a/b', content: { body: 'x' } }),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...mock.records.values()].map(r => r.path)).toEqual(['a']);
  });
});

describe('PocketBaseStorageRepository serialization', () => {
  it('fails getObject with InvalidData when the stored content does not parse', async () => {
    const repo = new PocketBaseStorageRepository({
      url: URL_BASE,
      auth: { token: 'pb-test-jwt' },
      fetch: mock.fetch,
      serializerRegistry: {
        json: {
          format: { mediaType: 'application/json' } as never,
          serializeDocumentFileContents: async content => JSON.stringify(content),
          deserializeDocumentFileContents: async raw => JSON.parse(raw) as Record<string, unknown>,
        },
      },
      defaultFileExtension: 'json',
    });
    mock.records.set('broken', {
      id: 'broken',
      collectionName: COLLECTION,
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-01-01T00:00:00.000Z',
      parent: '',
      name: 'broken.json',
      path: 'broken',
      type: 'file',
      extension: 'json',
      content: '{ not json',
    });
    const result = await ContentiaTask.runPromiseResult(repo.getObject('broken'));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
  });
});

describe('PocketBaseStorageRepository response parsing', () => {
  it('fails a lookup whose response is not JSON with InternalError, not a defect or NotFoundError', async () => {
    const repo = makeRepo(async () => new Response('<html>proxy</html>', { status: 200 }));
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'x' } }),
    );
    expect(Result.isFailure(result) && result.failure.code).toBe(InternalError.CODE);
  });
});

describe('listAtomSummaries HTTP round-trip count (LCMS-120)', () => {
  it('root folder issues exactly 1 HTTP call (list only)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a', content: { body: 'x' } }));

    let callCount = 0;
    const countingFetch: typeof fetch = (input, init) => {
      callCount += 1;
      return mock.fetch(input, init);
    };
    const countingRepo = new PocketBaseStorageRepository({
      url: URL_BASE,
      auth: { token: 'pb-test-jwt' },
      fetch: countingFetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

    await ContentiaStream.runPromiseCollect(
      countingRepo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(callCount).toBe(1);
  });

  it('non-root folder issues exactly 2 HTTP calls (findOne existence check + list)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));

    let callCount = 0;
    const countingFetch: typeof fetch = (input, init) => {
      callCount += 1;
      return mock.fetch(input, init);
    };
    const countingRepo = new PocketBaseStorageRepository({
      url: URL_BASE,
      auth: { token: 'pb-test-jwt' },
      fetch: countingFetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

    await ContentiaStream.runPromiseCollect(
      countingRepo.listAtomSummaries('notes', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(callCount).toBe(2);
  });
});

describe('PocketBaseStorageRepository listing', () => {
  it('classifies records correctly and sorts numerically', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', 'notes']);
    const types = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(types['notes']).toBe('folder-summary');
    expect(types['1']).toBe('object-summary');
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

describe('PocketBaseStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect([...mock.records.values()].some(r => r.type === 'folder' && r.path === 'notes')).toBe(true);
  });

  it('checks a folder for children with one request (perPage=1, skipTotal), however many it has', async () => {
    const repo = makeRepo();
    for (const name of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${name}`, content: { body: name } }),
      );
    }

    const before = mock.requests.length;
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.done).toEqual({ removed: 0, skipped: 1 });
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);

    const sent = mock.requests.slice(before);
    // One lookup by path, one child probe.
    expect(sent).toHaveLength(2);
    const probe = sent[1]!.url.searchParams;
    expect(probe.get('filter')).toBe('parent = "notes"');
    expect(probe.get('perPage')).toBe('1');
    expect(probe.get('skipTotal')).toBe('1');
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});

describe('PocketBaseStorageRepository removeAtoms round-trip count (LCMS-121)', () => {
  it('makes 2 findOne + 1 DELETE per file atom and 1 findOne + 1 list + 1 DELETE per folder atom', async () => {
    const repo = makeRepo();

    // Seed: one empty folder and one file at the root.
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'docs' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'readme', content: { body: 'hi' } }));

    // Count HTTP calls made by removeAtoms.
    const before = mock.requests.length;

    // Remove one file atom ('readme') + one folder atom ('docs').
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['readme', 'docs']));
    expect(result.done).toEqual({ removed: 2, skipped: 0 });

    // file 'readme': findOne(path=readme) → not a folder → findExistingFile (findOne with extension candidates) → DELETE
    //   = 2 GET + 1 DELETE
    // folder 'docs': findOne(path=docs) → folder → findOne(parent=docs) child probe → DELETE
    //   = 2 GET + 1 DELETE
    // total: 4 GET, 2 DELETE
    const sent = mock.requests.slice(before);
    expect(sent.filter(r => r.method === 'GET')).toHaveLength(4);
    expect(sent.filter(r => r.method === 'DELETE')).toHaveLength(2);
  });
});

runStorageRepositoryContract(pocketbaseContractCase);
