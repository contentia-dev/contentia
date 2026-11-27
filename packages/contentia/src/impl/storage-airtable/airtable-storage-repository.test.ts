import { ContentiaStream, ContentiaTask, ForbiddenError, InternalError, NotFoundError } from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import * as Result from 'effect/Result';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { escapeAirtableString } from './airtable-datasource.js';
import { AirtableStorageRepository } from './airtable-storage-repository.js';
import { airtableContractCase, API_URL, BASE_ID, createMockAirtable, TABLE } from './testing/index.js';

runStorageRepositoryContract(airtableContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockAirtable>;

beforeEach(() => {
  mock = createMockAirtable();
});
afterEach(() => {
  mock.records.clear();
});

const makeRepo = () =>
  new AirtableStorageRepository({
    baseId: BASE_ID,
    tableName: TABLE,
    auth: { token: 'pat-test' },
    apiUrl: API_URL,
    fetch: mock.fetch,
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
// Tests
// ---------------------------------------------------------------------------

describe('escapeAirtableString', () => {
  it("doubles embedded double-quotes (Airtable's escape rule)", () => {
    expect(escapeAirtableString('hello')).toBe('"hello"');
    expect(escapeAirtableString('he said "hi"')).toBe('"he said ""hi"""');
    expect(escapeAirtableString('')).toBe('""');
  });
});

describe('AirtableStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect([...mock.records.values()].some(r => r.fields.Name === 'hello.md')).toBe(false);
  });

  it('reports no revisionId: Airtable records carry no version or modified time', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'two' } }));
    // `createdTime` is the only timestamp on a record and never moves, so
    // reporting it would claim the content never changed.
    expect(created.metadata?.revisionId).toBeUndefined();
    expect(updated.metadata?.revisionId).toBeUndefined();
  });

  it('fails a lookup whose response is not JSON with InternalError, not a defect or NotFoundError', async () => {
    const repo = new AirtableStorageRepository({
      baseId: BASE_ID,
      tableName: TABLE,
      auth: { token: 'pat-test' },
      apiUrl: API_URL,
      fetch: async () => new Response('<html>gateway</html>', { status: 200 }),
      serializerRegistry: {},
      defaultFileExtension: 'md',
    });
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'x' } }),
    );
    expect(Result.isFailure(result) && result.failure.code).toBe(InternalError.CODE);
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

  it('auto-creates ancestor folder records for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    const folders = [...mock.records.values()]
      .filter(r => r.fields.Type === 'folder')
      .map(r => r.fields.Path)
      .sort();
    expect(folders).toEqual(['a', 'a/b']);
    expect([...mock.records.values()].some(r => r.fields.Type === 'file' && r.fields.Path === 'a/b/c')).toBe(true);
  });
});

describe('AirtableStorageRepository batch chunking', () => {
  it('chunks `removeAtoms` over 10 keys into ⌈N/10⌉ HTTP DELETE calls', async () => {
    const repo = makeRepo();
    // Seed 25 records (single creates → 25 POST calls; that's fine, the
    // chunking we want to verify is on the DELETE side).
    const keys = Array.from({ length: 25 }, (_, i) => `item-${i}`);
    for (const key of keys) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key, content: { body: `c-${key}` } }),
      );
    }
    expect(mock.records.size).toBe(25);

    const callsBefore = mock.calls.delete;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(keys));
    const callsAfter = mock.calls.delete;

    expect(removed.data.length).toBe(25);
    expect(removed.done).toEqual({ removed: 25, skipped: 0 });
    expect(mock.records.size).toBe(0);
    // 25 keys / 10 per batch = 3 HTTP DELETE calls (10 + 10 + 5).
    expect(callsAfter - callsBefore).toBe(3);
  });
});

describe('AirtableStorageRepository removeAtoms folder probe', () => {
  it('checks a folder for children with one list call, however many children it has', async () => {
    const repo = makeRepo();
    for (const name of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${name}`, content: { body: name } }),
      );
    }

    const before = mock.calls.list;
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.done).toEqual({ removed: 0, skipped: 1 });
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // One folder lookup, one child probe.
    expect(mock.calls.list - before).toBe(2);
  });
});

describe('AirtableStorageRepository listing', () => {
  it('classifies files as object-summary (extension stripped) and folders as folder-summary', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'c' } }));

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
