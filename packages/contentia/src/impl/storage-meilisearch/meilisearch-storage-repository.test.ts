import {
  ContentiaStream,
  ContentiaTask,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createMockMeili,
  MEILI_TEST_API_KEY,
  MEILI_TEST_URL,
  meilisearchContractCase,
  type MockMeili,
} from './testing/index.js';

import { andFilter, eqFilter, MeiliDataSource, type MeiliDocument } from './meilisearch-datasource.js';
import { MeiliStorageRepository } from './meilisearch-storage-repository.js';

runStorageRepositoryContract(meilisearchContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const INDEX = 'contentia_storage';

const serializerRegistry = {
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

let mock: MockMeili;

beforeEach(() => {
  mock = createMockMeili();
});

afterEach(() => {
  vi.useRealTimers();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch): MeiliStorageRepository => {
  const ds = new MeiliDataSource({
    url: MEILI_TEST_URL,
    auth: { apiKey: MEILI_TEST_API_KEY },
    fetch: fetchImpl,
    taskTimeoutMs: 2000,
    taskPollIntervalMs: 0,
  });
  return new MeiliStorageRepository({
    dataSource: ds,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });
};

const documents = (): MeiliDocument[] => [...(mock.indexes.get(INDEX)?.documents.values() ?? [])];
const docAt = (path: string) => documents().find(d => d.path === path);

/** Requests whose path ends with `suffix` are answered by `respond`; the rest reach the mock. */
const intercept = (suffix: RegExp, respond: () => Response): typeof fetch => async (input, init) => {
  const url = typeof input === 'string' ? input : (input as URL).toString();
  if (suffix.test(new URL(url).pathname)) return respond();
  return mock.fetch(input, init);
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MeiliSearch filter DSL', () => {
  it('builds SQL-like equality + AND clauses', () => {
    expect(eqFilter('parent', 'notes')).toBe('parent = "notes"');
    expect(eqFilter('name', 'with "quotes" inside')).toBe('name = "with \\"quotes\\" inside"');
    expect(andFilter(eqFilter('parent', 'notes'), eqFilter('type', 'file')))
      .toBe('parent = "notes" AND type = "file"');
  });
});

describe('MeiliStorageRepository', () => {
  it('createObject + getObject round-trip stores a document with id, type, parent, name, extension', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');

    expect(docAt('notes/hello.md')).toMatchObject({
      type: 'file',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
      revision: created.metadata?.revisionId,
    });
    // Meilisearch ids may only hold A-Z a-z 0-9 - _.
    for (const doc of documents()) expect(doc.id).toMatch(/^[A-Za-z0-9_-]+$/);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('every mutation is async-with-task-polling (GET /tasks/{uid} after each write)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // ensureIndex (index creation + filterable attributes) and the document
    // upsert are three tasks, each polled until processed.
    expect(mock.calls.getTask).toBeGreaterThanOrEqual(3);
    expect(mock.pendingTasks()).toBe(0);
  });

  it('listings use documents/fetch with a SQL-like filter in the JSON body', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    let lastFetchBody: { filter?: string, limit?: number, offset?: number } | null = null;
    const sniff: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.endsWith('/documents/fetch')) lastFetchBody = JSON.parse(init?.body as string);
      return mock.fetch(input, init);
    };
    await ContentiaStream.runPromiseCollect(makeRepo(sniff).listAtomSummaries('notes', { depth: 1, pagination: PAGE }));
    expect(lastFetchBody).toEqual({ filter: 'parent = "notes"', offset: 0, limit: 1000 });
    expect(mock.calls.search).toBe(0);
  });

  it('createObject rejects duplicates via the lookup probe', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('updateObject overwrites via PUT documents (upsert by primary key)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    expect(docAt('notes/x.md')?.content).toBe('b');
  });

  it('revisionId changes even when the update lands in the same millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-27T10:00:00.000Z'));
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(updated.metadata?.revisionId).toBeDefined();
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('removeAtoms ships as ONE bulk-delete POST with the ID array', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    const ids = ['a', 'b', 'c'].map(k => docAt(`notes/${k}.md`)!.id);
    mock.calls.bulkDelete = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // *The* distinctive behaviour: exactly ONE bulk-delete call, regardless of N.
    expect(mock.calls.bulkDelete).toBe(1);
    expect(mock.lastBulkDeleteIds()).toEqual(ids);
    // Files gone; the `notes` folder document stays.
    expect(documents().map(d => d.path)).toEqual(['notes']);
  });

  it('removeAtoms task is awaited (bulk delete is async-by-default)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    mock.calls.getTask = 0;
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x']));
    expect(mock.calls.getTask).toBeGreaterThanOrEqual(1);
    expect(mock.pendingTasks()).toBe(0);
    expect(docAt('notes/x.md')).toBeUndefined();
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty folder and refuses a non-empty one', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'full/doc', content: { body: 'x' } }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(docAt('empty')).toBeUndefined();
    expect(docAt('full')).toBeDefined();
  });

  it('listAtomSummaries lists files and folders of one parent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('lists every child of a folder past the 1000-hit search cap', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'big' }));
    const index = mock.indexes.get(INDEX)!;
    for (let i = 0; i < 1500; i++) {
      index.documents.set(`seed_${i}`, {
        id: `seed_${i}`,
        type: 'file',
        parent: 'big',
        name: `item-${i}`,
        path: `big/item-${i}.md`,
        extension: 'md',
        content: '',
      });
    }
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('big', { depth: 1, pagination: { offset: 0, limit: 5000 } }),
    );
    expect(collected.data).toHaveLength(1500);
    expect(collected.done.total).toBe(1500);
  });

  it('lists entries at the root', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key).sort()).toEqual(['notes', 'top']);
  });

  it('does not list a sibling whose folder name differs only in case (filters ignore case)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'Notes/b', content: { body: 'b' } }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes/a']);
  });

  it('createFolder upserts a folder document; getFolder finds it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect(docAt('empty')).toMatchObject({ type: 'folder', name: 'empty', parent: '/' });

    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('createFolder is idempotent (an existing folder is not rewritten)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    mock.calls.upsert = 0;
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    expect(documents().filter(d => d.path === 'twice')).toHaveLength(1);
  });

  it('getFolder fails for a missing path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found|empty/i);
  });

  it('two repositories racing to create the index both succeed', async () => {
    const [a, b] = [makeRepo(), makeRepo()];
    await Promise.all([
      ContentiaTask.runPromise(a.createObject({ type: 'object', key: 'a', content: { body: 'a' } })),
      ContentiaTask.runPromise(b.createObject({ type: 'object', key: 'b', content: { body: 'b' } })),
    ]);
    expect(documents().map(d => d.path).sort()).toEqual(['a.md', 'b.md']);
  });

  it('index uid is validated against an injection-safe regex', async () => {
    const ds = new MeiliDataSource({ url: MEILI_TEST_URL, auth: { apiKey: MEILI_TEST_API_KEY }, fetch: mock.fetch });
    expect(() =>
      new MeiliStorageRepository({
        dataSource: ds,
        indexUid: 'evil/slash', // `/` not allowed
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid MeiliSearch index UID/);
  });
});

describe('MeiliStorageRepository lookup failures', () => {
  const unavailable = intercept(/\/documents\//, () => new Response('{"message":"busy"}', { status: 503 }));

  it('getObject surfaces a failed lookup as the mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const error = await ContentiaTask.runPromise(makeRepo(unavailable).getObject('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getAtom surfaces a failed lookup as the mapped error, not NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo(unavailable).getAtom('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not write when the existence probe fails', async () => {
    const error = await ContentiaTask.runPromise(
      makeRepo(unavailable).createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(mock.calls.upsert).toBe(0);
  });

  it('removeAtoms reports a failed lookup as that error, not as a missing key', async () => {
    const removed = await ContentiaStream.runPromiseCollect(makeRepo(unavailable).removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('MeiliStorageRepository write preconditions', () => {
  it('declares every precondition best-effort: Meilisearch has no conditional write', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('updateObject with a stale revisionId fails without writing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    mock.calls.upsert = 0;

    const error = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'notes/x',
        content: { body: 'c' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.calls.upsert).toBe(0);
    expect(docAt('notes/x.md')?.content).toBe('b');
  });
});

describe('MeiliStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/broken', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    const stored = docAt('notes/broken.json')!;
    mock.indexes.get(INDEX)!.documents.set(stored.id, { ...stored, content: '{not json' });

    const error = await ContentiaTask.runPromise(repo.getObject('notes/broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});
