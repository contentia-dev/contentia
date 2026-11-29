import {
  ContentiaStream,
  ContentiaTask,
  InternalError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import * as Result from 'effect/Result';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NotionStorageRepository } from './notion-storage-repository.js';
import { API_URL, createMockNotion, notionContractCase, ROOT_ID } from './testing/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockNotion>;

beforeEach(() => {
  mock = createMockNotion();
});
afterEach(() => {
  mock.pages.clear();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new NotionStorageRepository({
    auth: { accessToken: 'secret_test' },
    apiUrl: API_URL,
    rootPageId: ROOT_ID,
    fetch: fetchImpl,
  });

const pageTitled = (title: string) => [...mock.pages.values()].find(p => p.title === title && !p.archived);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('NotionStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'Hi there' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'Hi there' });

    const fetched = await ContentiaTask.runPromise(repo.getObject('hello'));
    expect(fetched.content).toEqual({ body: 'Hi there' });

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'Edited' } }),
    );
    expect(updated.content).toEqual({ body: 'Edited' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
  });

  it('createObject ensures the ancestor page chain for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    const all = [...mock.pages.values()].filter(p => !p.archived);
    expect(all.map(p => p.title).sort()).toEqual(['Root', 'a', 'b', 'c']);

    // The body lives on the leaf page only.
    const c = all.find(p => p.title === 'c')!;
    expect(c.paragraphs.map(p => p.richText.join('')).filter(t => t)).toEqual(['deep']);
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

describe('NotionStorageRepository body limits', () => {
  it('splits a line over 2000 characters into several rich text items and reads it back whole', async () => {
    const repo = makeRepo();
    const body = 'a'.repeat(4500);
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'long', content: { body } }));

    const paragraphs = pageTitled('long')!.paragraphs.filter(p => !p.archived);
    expect(paragraphs.map(p => p.richText.map(t => t.length))).toEqual([[2000, 2000, 500]]);
    expect((await ContentiaTask.runPromise(repo.getObject('long'))).content).toEqual({ body });
  });

  it('never splits a surrogate pair across rich text items', async () => {
    const repo = makeRepo();
    // 1999 ASCII characters, then an emoji whose two UTF-16 halves would
    // straddle the 2000-character boundary.
    const body = 'a'.repeat(1999) + '😀' + 'b'.repeat(10);
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'emoji', content: { body } }));

    const items = pageTitled('emoji')!.paragraphs[0]!.richText;
    expect(items.every(t => t.length <= 2000)).toBe(true);
    expect(items[1]!.startsWith('😀')).toBe(true);
    expect((await ContentiaTask.runPromise(repo.getObject('emoji'))).content).toEqual({ body });
  });

  it('writes a body over the per-request limits in several requests, on create and on update', async () => {
    const repo = makeRepo();
    // About 1.2M characters over 12,000 lines: more than 100 rich text
    // items per paragraph and more than 500KB per request allow.
    const line = (i: number) => `${String(i).padStart(5, '0')} ${'x'.repeat(93)}`;
    const body = Array.from({ length: 12_000 }, (_, i) => line(i)).join('\n');

    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'big', content: { body } }));
    expect((await ContentiaTask.runPromise(repo.getObject('big'))).content).toEqual({ body });
    expect(mock.requests.filter(r => r.method === 'PATCH' && r.path.endsWith('/children')).length)
      .toBeGreaterThan(0);

    const before = mock.requests.length;
    const edited = body.replace(/x/g, 'y');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'big', content: { body: edited } }));
    expect((await ContentiaTask.runPromise(repo.getObject('big'))).content).toEqual({ body: edited });
    const appends = mock.requests.slice(before).filter(r => r.method === 'PATCH' && r.path.endsWith('/children'));
    expect(appends.length).toBeGreaterThan(1);
  });

  it('rejects a single line too long for one paragraph with InvalidData, before writing any page', async () => {
    const repo = makeRepo();
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ type: 'object', key: 'notes/huge', content: { body: 'x'.repeat(250_000) } }),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
    expect(pageTitled('notes')).toBeUndefined();
    expect(pageTitled('huge')).toBeUndefined();
  });

  it('rejects such a line on update without archiving the current body', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'kept', content: { body: 'old' } }));
    const result = await ContentiaTask.runPromiseResult(
      repo.updateObject({ key: 'kept', content: { body: 'x'.repeat(250_000) } }),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
    expect((await ContentiaTask.runPromise(repo.getObject('kept'))).content).toEqual({ body: 'old' });
  });
});

describe('NotionStorageRepository revisions', () => {
  it('reports a revisionId that moves with the body, not with last_edited_time', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));
    const reverted = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'one' } }));
    expect(created.metadata?.revisionId).toMatch(/^[0-9a-f]{32}$/);
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect(reverted.metadata?.revisionId).toBe(created.metadata?.revisionId);
  });

  it('fails an update from a stale revisionId with VersionMismatchError and archives nothing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const base = created.metadata?.revisionId;
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'two' }, metadata: { revisionId: base } }),
    );

    const before = mock.requests.length;
    const result = await ContentiaTask.runPromiseResult(
      repo.updateObject({ key: 'hello', content: { body: 'three' }, metadata: { revisionId: base } }),
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(VersionMismatchError);
    expect(mock.requests.slice(before).filter(r => r.method !== 'GET')).toEqual([]);
    expect((await ContentiaTask.runPromise(repo.getObject('hello'))).content).toEqual({ body: 'two' });
  });
});

describe('NotionStorageRepository response parsing', () => {
  it('fails a lookup whose response is not JSON with InternalError, not a defect or NotFoundError', async () => {
    const repo = makeRepo(async () => new Response('<html>proxy</html>', { status: 200 }));
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'x' } }),
    );
    expect(Result.isFailure(result) && result.failure.code).toBe(InternalError.CODE);
  });
});

describe('NotionStorageRepository listing', () => {
  it('classifies leaf pages as object-summary and pages-with-children as folder-summary', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'hi' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally', async () => {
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

describe('NotionStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);

    // The folder page is still there.
    expect([...mock.pages.values()].find(p => p.title === 'notes')?.archived).toBe(false);
  });

  it('refuses to delete the configured root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});

describe('NotionStorageRepository auth', () => {
  it('calls tokenProvider before every request, picking up refreshed tokens', async () => {
    let callCount = 0;
    const repo = new NotionStorageRepository({
      auth: {
        tokenProvider: () => {
          callCount += 1;
          return `t-${callCount}`;
        },
      },
      apiUrl: API_URL,
      rootPageId: ROOT_ID,
      fetch: mock.fetch,
    });
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(callCount).toBeGreaterThan(1);
  });
});

runStorageRepositoryContract(notionContractCase);
