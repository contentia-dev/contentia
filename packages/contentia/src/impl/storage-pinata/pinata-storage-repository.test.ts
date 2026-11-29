import { ContentiaStream, ContentiaTask, InvalidData, NotFoundError, VersionMismatchError } from 'contentia/core';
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

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new PinataStorageRepository({
    auth: { token: 'pinata-jwt' },
    apiUrl: API_URL,
    gatewayUrl: GATEWAY_URL,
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

const create = (repo: PinataStorageRepository, key: string, body: string) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body } }));

const read = (repo: PinataStorageRepository, key: string) => ContentiaTask.runPromise(repo.getObject(key));

const filePinOf = (name: string) =>
  [...mock.pins.values()].find(p => p.metadata.keyvalues.type === 'file' && p.metadata.name === name);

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
  it('returns the newest CID while the old record is still pinned', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'hello', 'v1');

    // An update whose unpin never lands leaves both records pinned: what
    // readers see between the update's pin and its unpin.
    const keepOld: typeof fetch = async (input, init) =>
      (init?.method ?? 'GET').toUpperCase() === 'DELETE' ? new Response('OK') : mock.fetch(input, init);
    const updated = await ContentiaTask.runPromise(
      makeRepo(keepOld).updateObject({ key: 'hello', content: { body: 'v2' } }),
    );
    expect(mock.hasCid(created.metadata!.revisionId!)).toBe(true);

    const fetched = await read(repo, 'hello');
    expect(fetched.content).toEqual({ body: 'v2' });
    expect(fetched.metadata?.revisionId).toBe(updated.metadata?.revisionId);
    expect(fetched.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    // Removing the key unpins both.
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(mock.pins.size).toBe(0);
  });
});

describe('PinataStorageRepository shared content', () => {
  it('pins each object as a folder of its own, so equal bytes at two keys get two CIDs', async () => {
    const repo = makeRepo();
    const a = await create(repo, 'a', 'same');
    const b = await create(repo, 'notes/b', 'same');
    expect(a.metadata?.revisionId).not.toBe(b.metadata?.revisionId);
    expect(filePinOf('a.md')?.content).toBeInstanceOf(Map);
    expect(filePinOf('notes/b.md')?.cid).toBe(b.metadata?.revisionId);
  });

  it('names upload parts so only objects make folders: markers by their last segment, objects `contentia/<hash>.<ext>`', async () => {
    const parts: string[] = [];
    const sniff: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/pinning/pinFileToIPFS')) {
        for (const part of (init?.body as FormData).getAll('file')) parts.push((part as File).name);
      }
      return mock.fetch(input, init);
    };
    await create(makeRepo(sniff), 'notes/sub/hello', 'hi');

    expect(parts.slice(0, 2)).toEqual(['notes', 'sub']);
    expect(parts[2]).toMatch(/^contentia\/[0-9a-f]{64}\.md$/);
    const marker = [...mock.pins.values()].find(p => p.metadata.name === 'notes/sub');
    expect(typeof marker?.content).toBe('string');
  });

  it('two keys with identical content: deleting one leaves the other readable', async () => {
    const repo = makeRepo();
    await create(repo, 'a', 'same');
    await create(repo, 'b', 'same');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    await expect(read(repo, 'a')).rejects.toMatchObject({ code: NotFoundError.CODE });
    await expect(read(repo, 'b')).resolves.toMatchObject({ content: { body: 'same' } });
  });

  it('two keys with identical content: updating one leaves the other readable', async () => {
    const repo = makeRepo();
    await create(repo, 'a', 'same');
    await create(repo, 'b', 'same');

    await ContentiaTask.runPromise(repo.updateObject({ key: 'a', content: { body: 'changed' } }));
    await expect(read(repo, 'a')).resolves.toMatchObject({ content: { body: 'changed' } });
    await expect(read(repo, 'b')).resolves.toMatchObject({ content: { body: 'same' } });
  });

  it('a key whose name contains another key keeps to its own records', async () => {
    // pinList's `metadata[name]` matches substrings: `a.md` also finds `ba.md` and `notes/a.md`.
    const repo = makeRepo();
    await create(repo, 'ba', 'ba');
    await create(repo, 'notes/a', 'nested');
    await expect(read(repo, 'a')).rejects.toMatchObject({ code: NotFoundError.CODE });

    await create(repo, 'a', 'top');
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a']));
    await expect(read(repo, 'ba')).resolves.toMatchObject({ content: { body: 'ba' } });
    await expect(read(repo, 'notes/a')).resolves.toMatchObject({ content: { body: 'nested' } });
  });
});

describe('PinataStorageRepository write preconditions', () => {
  it('declares every precondition best-effort: pins take no precondition', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('updateObject with a stale revisionId fails before pinning', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'hello', 'v1');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'v2' } }));
    const pinned = mock.pins.size;

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'hello',
          content: { body: 'v3' },
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toMatchObject({ code: VersionMismatchError.CODE });
    expect(mock.pins.size).toBe(pinned);
    await expect(read(repo, 'hello')).resolves.toMatchObject({ content: { body: 'v2' } });
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = new PinataStorageRepository({
      auth: { token: 'pinata-jwt' },
      apiUrl: API_URL,
      gatewayUrl: GATEWAY_URL,
      fetch: mock.fetch,
      serializerRegistry: {
        json: {
          format: { mediaType: 'application/json' } as never,
          serializeDocumentFileContents: async content => JSON.stringify(content),
          deserializeDocumentFileContents: async raw => JSON.parse(raw),
        },
      },
      defaultFileExtension: 'json',
    });
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'broken', content: { ok: true } }));
    const files = filePinOf('broken.json')!.content as Map<string, string>;
    for (const name of files.keys()) files.set(name, '{not json');

    await expect(read(repo, 'broken')).rejects.toMatchObject({ code: InvalidData.CODE });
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
