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
import { beforeEach, describe, expect, it } from 'vitest';

import { PARENT_ATTR, REVISION_ATTR, ROOT_PARENT, TYPE_ATTR } from './algolia-datasource.js';
import { AlgoliaStorageRepository } from './algolia-storage-repository.js';
import {
  ALGOLIA_TEST_API_KEY,
  ALGOLIA_TEST_API_URL,
  ALGOLIA_TEST_APP_ID,
  ALGOLIA_TEST_INDEX,
  algoliaContractCase,
  createMockAlgolia,
  type MockAlgolia,
} from './testing/index.js';

runStorageRepositoryContract(algoliaContractCase);

const APP_ID = ALGOLIA_TEST_APP_ID;
const API_KEY = ALGOLIA_TEST_API_KEY;
const INDEX = ALGOLIA_TEST_INDEX;
const API_URL = ALGOLIA_TEST_API_URL;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: MockAlgolia;

beforeEach(() => {
  mock = createMockAlgolia();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new AlgoliaStorageRepository({
    auth: { applicationId: APP_ID, apiKey: API_KEY },
    indexName: INDEX,
    apiUrl: API_URL,
    fetch: fetchImpl,
    taskPollIntervalMs: 0,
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

const seedFile = (parent: string, name: string, body: string, ext = 'md') => {
  const objectID = parent === '' ? `${name}.${ext}` : `${parent}/${name}.${ext}`;
  mock.records.set(objectID, {
    objectID,
    [TYPE_ATTR]: 'file',
    [PARENT_ATTR]: parent === '' ? ROOT_PARENT : parent,
    _extension: ext,
    _content: body,
    _createdAt: '2026-05-01T00:00:00.000Z',
    _updatedAt: '2026-05-01T00:00:00.000Z',
  });
};

const seedFolder = (parent: string, name: string) => {
  const objectID = parent === '' ? name : `${parent}/${name}`;
  mock.records.set(objectID, {
    objectID,
    [TYPE_ATTR]: 'folder',
    [PARENT_ATTR]: parent === '' ? ROOT_PARENT : parent,
    _createdAt: '2026-05-01T00:00:00.000Z',
    _updatedAt: '2026-05-01T00:00:00.000Z',
  });
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AlgoliaStorageRepository listing', () => {
  it('sorts numeric filenames naturally and strips extensions', async () => {
    seedFile('', '1', 'a');
    seedFile('', '2', 'b');
    seedFile('', '10', 'c');
    seedFile('', '11', 'd');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('classifies files as object-summary and folders as folder-summary', async () => {
    seedFolder('', 'notes');
    seedFile('', 'top', 'x');
    seedFile('notes', 'a', 'y');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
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

describe('AlgoliaStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(mock.records.get('hello.md')?._content).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(mock.records.get('hello.md')?._content).toBe('updated');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.records.has('hello.md')).toBe(false);
  });

  it('createObject auto-creates ancestor folder markers for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    expect(mock.records.get('a')?.[TYPE_ATTR]).toBe('folder');
    expect(mock.records.get('a/b')?.[TYPE_ATTR]).toBe('folder');
    expect(mock.records.get('a/b/c.md')?.[TYPE_ATTR]).toBe('file');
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

  it('createFolder writes a folder marker that subsequent listings expose', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));

    expect(mock.records.get('notes')?.[TYPE_ATTR]).toBe('folder');

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes']);
    expect(collected.data[0].type).toBe('folder-summary');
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
    expect(mock.records.has('notes')).toBe(true);
  });
});

describe('AlgoliaStorageRepository auth', () => {
  it('sends both headers on every request — wrong credentials surface as ForbiddenError (Algolia answers 403)', async () => {
    const repo = new AlgoliaStorageRepository({
      auth: { applicationId: APP_ID, apiKey: 'WRONG' },
      indexName: INDEX,
      apiUrl: API_URL,
      fetch: mock.fetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async () => '',
          deserializeDocumentFileContents: async () => ({}),
        },
      },
      defaultFileExtension: 'md',
    });

    const error = await ContentiaTask.runPromise(repo.getObject('whatever')).catch(e => e);
    expect(error).toBeInstanceOf(ForbiddenError);
  });
});

describe('AlgoliaStorageRepository indexing lag', () => {
  it('a write has published before the call returns, so the next read sees it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'one' } }));
    expect(mock.pendingWrites()).toBe(0);
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/a', content: { body: 'two' } }));
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/a'));
    expect(fetched.content).toEqual({ body: 'two' });

    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(mock.pendingWrites()).toBe(0);
    const error = await ContentiaTask.runPromise(repo.getObject('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it('a task that never publishes fails the write with ServiceUnavailableError', async () => {
    const neverPublished: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/task\/\d+$/.test(new URL(url).pathname)) {
        return new Response(JSON.stringify({ status: 'notPublished' }), { status: 200 });
      }
      return mock.fetch(input, init);
    };
    const repo = new AlgoliaStorageRepository({
      auth: { applicationId: APP_ID, apiKey: API_KEY },
      indexName: INDEX,
      apiUrl: API_URL,
      fetch: neverPublished,
      taskPollIntervalMs: 0,
      taskTimeoutMs: 20,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });
    const error = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('AlgoliaStorageRepository revisions', () => {
  it('writes a fresh _revision on every write and reports it as revisionId', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));
    const upserted = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'hello', content: { body: 'three' } }),
    );
    const revisions = [created, updated, upserted].map(o => o.metadata?.revisionId);
    expect(new Set(revisions).size).toBe(3);
    expect(revisions[2]).toBe(mock.records.get('hello.md')?.[REVISION_ATTR]);
  });
});

describe('AlgoliaStorageRepository listing completeness', () => {
  it('lists every child of a folder past the 1000-hit search cap', async () => {
    seedFolder('', 'big');
    for (let i = 0; i < 1500; i++) seedFile('big', `item-${i}`, 'x');
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('big', { depth: 1, pagination: { offset: 0, limit: 5000 } }),
    );
    expect(collected.data).toHaveLength(1500);
    expect(collected.done.total).toBe(1500);
  });

  it('lists objects created at the root (Algolia cannot filter on an empty _parent)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key).sort()).toEqual(['notes', 'top']);
  });

  it('does not list a sibling whose folder name differs only in case (facet matching is case-insensitive)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'Notes/b', content: { body: 'b' } }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes/a']);
  });
});

describe('AlgoliaStorageRepository lookup failures', () => {
  const failing: typeof fetch = async () => new Response('{"message":"Internal"}', { status: 500 });

  it('getAtom surfaces a failed lookup as the mapped error, not NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo(failing).getAtom('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not write when the existence probe fails', async () => {
    const error = await ContentiaTask.runPromise(
      makeRepo(failing).createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(mock.records.size).toBe(0);
    expect(mock.pendingWrites()).toBe(0);
  });
});

describe('AlgoliaStorageRepository write preconditions', () => {
  it('declares every precondition best-effort: record writes carry no condition', async () => {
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
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'b' } }));

    const error = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'hello',
        content: { body: 'c' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.pendingWrites()).toBe(0);
    expect(mock.records.get('hello.md')?._content).toBe('b');
  });
});

describe('AlgoliaStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    seedFile('', 'broken', '{not json', 'json');
    const error = await ContentiaTask.runPromise(makeRepo().getObject('broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});
