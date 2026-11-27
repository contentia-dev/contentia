import { ContentiaStream, ContentiaTask, NotFoundError } from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PinataStorageRepository } from './pinata-storage-repository.js';
import {
  createMockPinata,
  MOCK_PINATA_API_URL as API_URL,
  MOCK_PINATA_GATEWAY_URL as GATEWAY_URL,
  pinataContractCase,
} from './testing/index.js';

runStorageRepositoryContract(pinataContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockPinata>;

beforeEach(() => {
  mock = createMockPinata();
});
afterEach(() => {
  mock.pins.clear();
});

const makeRepo = () =>
  new PinataStorageRepository({
    auth: { token: 'pinata-jwt' },
    apiUrl: API_URL,
    gatewayUrl: GATEWAY_URL,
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

describe('PinataStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toMatch(/^bafy/); // CID
    expect(mock.pins.size).toBe(1);

    const initialCid = created.metadata!.revisionId;

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    // **Critical for IPFS** — updating produces a NEW CID, not the same one.
    expect(updated.metadata?.revisionId).not.toBe(initialCid);
    // And the old CID is unpinned (the copy-on-write cleanup half).
    expect(mock.hasCid(initialCid!)).toBe(false);
    expect(mock.pins.size).toBe(1);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.pins.size).toBe(0);
  });

  it('auto-pins ancestor folder markers for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    const folderPins = [...mock.pins.values()].filter(p => p.metadata.keyvalues.type === 'folder');
    expect(folderPins.map(p => p.metadata.name).sort()).toEqual(['a', 'a/b']);

    const filePins = [...mock.pins.values()].filter(p => p.metadata.keyvalues.type === 'file');
    expect(filePins.map(p => p.metadata.name)).toEqual(['a/b/c.md']);
  });

  it('keeps the object when an update leaves the content unchanged', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'same' } }),
    );

    // Same bytes, same CID: unpinning the "old" CID would unpin the new one.
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'same' } }),
    );
    expect(updated.metadata?.revisionId).toBe(created.metadata?.revisionId);
    expect(mock.hasCid(created.metadata!.revisionId!)).toBe(true);
    await expect(ContentiaTask.runPromise(repo.getObject('hello'))).resolves.toMatchObject({
      content: { body: 'same' },
    });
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

describe('PinataStorageRepository listing', () => {
  it('classifies files as object-summary and folders as folder-summary', async () => {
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

describe('PinataStorageRepository copy-on-write window', () => {
  it('returns the newest CID when the search index shows both old and new (simulating eventual consistency)', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );

    // Manually simulate the post-update window by adding a second pin with
    // the same `metadata.name` and a later `date_pinned`. The mock's unpin
    // doesn't fire here — we're modeling what readers see between (1) and (2).
    const newCid = 'bafyNEW00000000000000000000000000000000000000000000000000';
    mock.pins.set(`id-${newCid}`, {
      id: `id-${newCid}`,
      cid: newCid,
      content: 'v2',
      size: 2,
      date_pinned: new Date(Date.now() + 5_000).toISOString(),
      metadata: {
        name: 'hello.md',
        keyvalues: { type: 'file', parent: '', extension: 'md', path: 'hello' },
      },
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('hello'));
    expect(fetched.content).toEqual({ body: 'v2' });
    expect(fetched.metadata?.revisionId).toBe(newCid);
    expect(fetched.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });
});

describe('PinataStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect([...mock.pins.values()].some(p => p.metadata.keyvalues.type === 'folder' && p.metadata.name === 'notes'))
      .toBe(true);
  });

  it('gives each folder marker its own pin, so removing one folder keeps the others', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'drafts' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    await expect(ContentiaTask.runPromise(repo.getFolder('notes'))).resolves.toMatchObject({ key: 'notes' });
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});
