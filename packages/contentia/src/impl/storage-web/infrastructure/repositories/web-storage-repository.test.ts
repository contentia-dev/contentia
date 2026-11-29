import {
  ContentiaStream,
  EntryAlreadyExistsError,
  ForbiddenError,
  IllegalStateException,
  InvalidData,
  QuotaExceededError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageFormat, StorageObjectContent, StorageSerializer } from 'contentia/storage';
import { describe, expect, it } from 'vitest';

import { InMemoryWebStorage } from '../../testing.js';
import { WebStorageRepository } from './web-storage-repository.js';

const jsonSerializer: StorageSerializer<StorageFormat> = {
  format: 'json' as StorageFormat,
  async serializeDocumentFileContents(content: StorageObjectContent): Promise<string> {
    return JSON.stringify(content);
  },
  async deserializeDocumentFileContents(raw: string): Promise<StorageObjectContent> {
    return JSON.parse(raw);
  },
};

describe('WebStorageRepository: namespace isolation', () => {
  it("two repositories sharing one Storage under different namespaces never see each other's keys", async () => {
    const shared = new InMemoryWebStorage();
    const repoA = new WebStorageRepository({
      storage: shared,
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
      namespace: 'app-a',
    });
    const repoB = new WebStorageRepository({
      storage: shared,
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
      namespace: 'app-b',
    });

    await repoA.createObject({ key: 'shared-key', type: 'object', content: { owner: 'a' } });
    await repoB.createObject({ key: 'shared-key', type: 'object', content: { owner: 'b' } });

    const fromA = await repoA.getObject('shared-key');
    const fromB = await repoB.getObject('shared-key');
    expect(fromA.content).toMatchObject({ owner: 'a' });
    expect(fromB.content).toMatchObject({ owner: 'b' });

    // Deleting from one namespace must not remove the other namespace's object.
    await repoA.removeAtoms(['shared-key']).collect();
    await expect(repoA.getObject('shared-key').run()).rejects.toThrow();
    const stillThere = await repoB.getObject('shared-key');
    expect(stillThere.content).toMatchObject({ owner: 'b' });
  });

  it('a repository never touches unrelated, non-namespaced data already in the same Storage', async () => {
    const shared = new InMemoryWebStorage();
    shared.setItem('some-other-app-setting', 'do-not-touch');

    const repo = new WebStorageRepository({
      storage: shared,
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
      namespace: 'contentia',
    });
    await repo.createObject({ key: 'a', type: 'object', content: {} });
    await repo.removeAtoms(['a']).collect();

    expect(shared.getItem('some-other-app-setting')).toBe('do-not-touch');
  });
});

describe('WebStorageRepository: quota-exceeded mapping', () => {
  it('maps a QuotaExceededError-like setItem failure to the typed domain error, not a raw throw', async () => {
    const shared = new InMemoryWebStorage();
    shared.setItem = () => {
      const err = new Error('The quota has been exceeded.');
      err.name = 'QuotaExceededError';
      throw err;
    };

    const repo = new WebStorageRepository({
      storage: shared,
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
    });

    await expect(
      repo.createObject({ key: 'too-big', type: 'object', content: { big: 'x'.repeat(10) } }).run(),
    ).rejects.toBeInstanceOf(QuotaExceededError);
  });
});

describe('WebStorageRepository: SSR safety', () => {
  it('constructing without a `storage` option never touches globalThis.localStorage', () => {
    let touched = false;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        touched = true;
        return undefined;
      },
    });
    try {
      const repo = new WebStorageRepository({ serializerRegistry: { json: jsonSerializer }, defaultExtension: 'json' });
      expect(repo).toBeInstanceOf(WebStorageRepository);
      expect(touched).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('using an unconfigured repository with no global localStorage fails with a typed error, not a raw exception', async () => {
    // This test's environment (Node/vitest, no jsdom) has no globalThis.localStorage by
    // default — the same shape SSR runs in.
    expect((globalThis as { localStorage?: Storage }).localStorage).toBeUndefined();

    const repo = new WebStorageRepository({ serializerRegistry: { json: jsonSerializer }, defaultExtension: 'json' });
    await expect(repo.getObject('anything').run()).rejects.toBeInstanceOf(IllegalStateException);
  });

  it('getCapabilities works without ever needing a Storage', async () => {
    const repo = new WebStorageRepository({ serializerRegistry: { json: jsonSerializer }, defaultExtension: 'json' });
    const caps = await repo.getCapabilities();
    expect(caps.fileExtensions.supported).toBe(true);
  });
});

const makeRepo = (
  storage: Storage = new InMemoryWebStorage(),
  serializer: StorageSerializer<StorageFormat> = jsonSerializer,
) => new WebStorageRepository({ storage, serializerRegistry: { json: serializer }, defaultExtension: 'json' });

/**
 * A JSON serializer that holds every caller until `parties` of them are serializing, so racing
 * writers are all past their earlier steps before any of them writes.
 */
const barrierSerializer = (parties: number): StorageSerializer<StorageFormat> => {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  return {
    ...jsonSerializer,
    async serializeDocumentFileContents(content: StorageObjectContent): Promise<string> {
      arrived += 1;
      if (arrived >= parties) release();
      await gate;
      return JSON.stringify(content);
    },
  };
};

describe('WebStorageRepository: write preconditions', () => {
  it('declares every precondition best-effort: other tabs share localStorage with no locking', async () => {
    const { writePreconditions } = await makeRepo().getCapabilities();
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('two createObject calls racing on the same page: one fails, the other is kept', async () => {
    const repo = makeRepo(new InMemoryWebStorage(), barrierSerializer(2));
    const results = await Promise.allSettled([
      repo.createObject({ key: 'race', type: 'object', content: { by: 'a' } }).run(),
      repo.createObject({ key: 'race', type: 'object', content: { by: 'b' } }).run(),
    ]);

    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(EntryAlreadyExistsError);
    const kept = results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<{ content: unknown }>;
    expect((await repo.getObject('race')).content).toEqual(kept.value.content);
  });

  it('two updateObject calls from the same revision racing on the same page: one fails', async () => {
    const storage = new InMemoryWebStorage();
    const created = await makeRepo(storage).createObject({ key: 'doc', type: 'object', content: { v: 1 } });
    const repo = makeRepo(storage, barrierSerializer(2));
    const base = created.metadata?.revisionId;
    const results = await Promise.allSettled([
      repo.updateObject({ key: 'doc', content: { v: 'a' }, metadata: { revisionId: base } }).run(),
      repo.updateObject({ key: 'doc', content: { v: 'b' }, metadata: { revisionId: base } }).run(),
    ]);

    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(VersionMismatchError);
    const kept = results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<{ content: unknown }>;
    expect((await repo.getObject('doc')).content).toEqual(kept.value.content);
  });

  it('revisionId changes on every write and createObject, updateObject and getObject agree on it', async () => {
    const repo = makeRepo();
    const created = await repo.createObject({ key: 'doc', type: 'object', content: { v: 1 } });
    const updated = await repo.updateObject({
      key: 'doc',
      content: { v: 2 },
      metadata: { revisionId: created.metadata?.revisionId },
    });
    expect(updated.metadata?.revisionId).toBeDefined();
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect((await repo.getObject('doc')).metadata?.revisionId).toBe(updated.metadata?.revisionId);
  });

  it('removeAtoms removes an empty folder and refuses one with content', async () => {
    const repo = makeRepo();
    await repo.createFolder({ key: 'empty', type: 'folder' });
    await repo.createFolder({ key: 'full', type: 'folder' });
    await repo.createObject({ key: 'full/a', type: 'object', content: {} });

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full']));

    expect(collected.data).toEqual(['empty']);
    expect(collected.done).toEqual({ removed: 1, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect((await repo.getObject('full/a')).content).toEqual({});
  });
});

describe('WebStorageRepository: stored content that does not parse', () => {
  it('getObject fails with InvalidData', async () => {
    const storage = new InMemoryWebStorage();
    const now = new Date().toISOString();
    storage.setItem('contentia:broken.json', JSON.stringify({ body: '{ not json', createdAt: now, updatedAt: now }));

    const error = await makeRepo(storage).getObject('broken').run().then(() => undefined, (e: unknown) => e);
    expect((error as { code?: unknown }).code).toBe(InvalidData.CODE);
  });
});
