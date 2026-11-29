import { describe, expect, it } from 'vitest';

import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageSerializerRegistry } from 'contentia/storage';

import { jsonSerializer } from '../../../../serializers/storage-serializers-json/index.js';
import { InMemoryR2Bucket } from '../../testing.js';
import { R2StorageRepository } from './r2-storage-repository.js';

const setup = (serializers: StorageSerializerRegistry = { json: jsonSerializer }) => {
  const bucket = new InMemoryR2Bucket();
  return { bucket, repo: new R2StorageRepository(bucket as unknown as R2Bucket, serializers, 'json') };
};

/** The error a task fails with; fails the test when the task succeeds. */
const failureOf = async (task: PromiseLike<unknown>): Promise<{ code?: unknown }> => {
  try {
    await task;
  } catch (error) {
    return error as { code?: unknown };
  }
  throw new Error('expected the task to fail, and it succeeded');
};

/** Another Worker's write, sent straight to the bucket. */
const otherWriter = (bucket: InMemoryR2Bucket, key: string, content: object) => () =>
  bucket.put(key, JSON.stringify(content));

type Stored = { key: string, body: string, uploaded: Date, etag: string, customMetadata: Record<string, string> };

/**
 * Simulates an R2 region under an eventual-consistency window where reads
 * for `simulateMissKey` never resolve, but writes durably land in `store`.
 * Used to assert createObject doesn't fail fatally when its post-write
 * readback hits the consistency window.
 *
 * Each `put` advances `uploaded` to a new timestamp (matching real R2
 * behaviour) so tests can verify createdAt is preserved across writes.
 */
const makeBucket = (simulateMissKey?: string) => {
  const store = new Map<string, Stored>();
  let etagCounter = 0;
  let uploadedMs = new Date('2026-01-01T00:00:00Z').getTime();
  return {
    store,
    async head(key: string) {
      if (simulateMissKey !== undefined && key.startsWith(simulateMissKey)) return null;
      const o = store.get(key);
      if (!o) return null;
      return { size: o.body.length, uploaded: o.uploaded, etag: o.etag, customMetadata: o.customMetadata };
    },
    async get(key: string) {
      if (simulateMissKey !== undefined && key.startsWith(simulateMissKey)) return null;
      const o = store.get(key);
      if (!o) return null;
      return {
        size: o.body.length,
        uploaded: o.uploaded,
        etag: o.etag,
        customMetadata: o.customMetadata,
        text: async () => o.body,
      };
    },
    async put(
      key: string,
      body: string,
      options?: { httpMetadata?: unknown, customMetadata?: Record<string, string> },
    ) {
      uploadedMs += 1000;
      store.set(key, {
        key,
        body,
        uploaded: new Date(uploadedMs),
        etag: `etag-${++etagCounter}`,
        customMetadata: options?.customMetadata ?? {},
      });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { objects: [], delimitedPrefixes: [], truncated: false, cursor: undefined };
    },
  };
};

/**
 * Richer bucket mock that supports `list` with prefix/delimiter to exercise
 * listAtomSummaries / listAtoms pagination-total behaviour.
 */
const makeListableBucket = (keys: string[]) => {
  const store = new Map<string, { body: string, etag: string }>(
    keys.map((k, i) => [k, { body: '', etag: `etag-${i}` }]),
  );
  return {
    store,
    async head(key: string) {
      const o = store.get(key);
      if (!o) return null;
      return { size: o.body.length, uploaded: new Date('2026-01-01'), etag: o.etag };
    },
    async get(key: string) {
      const o = store.get(key);
      if (!o) return null;
      return { size: o.body.length, uploaded: new Date('2026-01-01'), etag: o.etag, text: async () => o.body };
    },
    async put(key: string, body: string) {
      store.set(key, { body, etag: 'etag-put' });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list({ prefix = '', delimiter }: { prefix?: string, delimiter?: string, cursor?: string }) {
      const allKeys = [...store.keys()];
      const matching = allKeys.filter(k => k.startsWith(prefix));
      if (!delimiter) {
        return {
          objects: matching.map(k => ({ key: k })),
          delimitedPrefixes: [] as string[],
          truncated: false,
          cursor: undefined,
        };
      }
      const objects: { key: string }[] = [];
      const prefixSet = new Set<string>();
      for (const k of matching) {
        const rest = k.slice(prefix.length);
        const idx = rest.indexOf(delimiter);
        if (idx === -1) {
          objects.push({ key: k });
        } else {
          prefixSet.add(prefix + rest.slice(0, idx + 1));
        }
      }
      return {
        objects,
        delimitedPrefixes: [...prefixSet],
        truncated: false,
        cursor: undefined,
      };
    },
  };
};

describe('R2StorageRepository pagination total', () => {
  it('listAtomSummaries Done.total reflects aggregate count, not page count', async () => {
    const keys = ['item-1.json', 'item-2.json', 'item-3.json', 'item-4.json', 'item-5.json'];
    const bucket = makeListableBucket(keys);
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { pagination: { page: 1, perPage: 2 }, depth: 1 }),
    );

    expect(collected.data).toHaveLength(2);
    expect(collected.done).toEqual({ total: 5 });
  });
});

describe('R2StorageRepository.createObject', () => {
  it('falls back to a synthesized StorageObject + recoverableError when the readback hits the eventual-consistency window', async () => {
    const bucket = makeBucket('notes/hello');
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaTask.runPromiseCollect(
      repo.createObject({ key: 'notes/hello', type: 'object', content: { body: 'hi' } }),
    );

    // The write itself succeeded — the bytes are durably in the bucket.
    expect(bucket.store.has('notes/hello.json')).toBe(true);

    // We still get a usable StorageObject back rather than a fatal failure.
    expect(collected.value.key).toBe('notes/hello');
    expect(collected.value.content).toEqual({ body: 'hi' });
    expect(collected.value.metadata?.extension).toBe('json');

    // …with a warning that the readback didn't verify.
    expect(collected.recoverableErrors.length).toBeGreaterThan(0);
  });

  it('returns the canonical readback when consistency holds (no warnings)', async () => {
    const bucket = makeBucket();
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaTask.runPromiseCollect(
      repo.createObject({ key: 'notes/clean', type: 'object', content: { body: 'ok' } }),
    );

    expect(collected.value.content).toEqual({ body: 'ok' });
    expect(collected.recoverableErrors).toEqual([]);
  });
});

describe('R2StorageRepository — missing folder recoverableError', () => {
  it('listAtomSummaries emits a NotFoundError recoverableError for a non-existent folder', async () => {
    const bucket = makeListableBucket(['other-collection/a.json', 'other-collection/b.json']);
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('nonexistent-folder', { pagination: {}, depth: 1 }),
    );

    expect(collected.data).toHaveLength(0);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('listAtoms emits a NotFoundError recoverableError for a non-existent folder', async () => {
    const bucket = makeListableBucket(['other-collection/a.json']);
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtoms('nonexistent-folder', { pagination: {}, depth: 1 }),
    );

    expect(collected.data).toHaveLength(0);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('listAtomSummaries does NOT emit a recoverableError for an existing empty folder (.keep only)', async () => {
    const bucket = makeListableBucket(['my-collection/.keep']);
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('my-collection', { pagination: {}, depth: 1 }),
    );

    expect(collected.data).toHaveLength(0);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(0);
  });
});

describe('R2StorageRepository — createdAt stability across updates', () => {
  it('createdAt is not overwritten when an object is updated (LCMS-285b)', async () => {
    const bucket = makeBucket();
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );

    const created = await ContentiaTask.runPromise(
      repo.createObject({ key: 'docs/item', type: 'object', content: { body: 'v1' } }),
    );
    const originalCreatedAt = created.createdAt;

    // Simulate a later update — R2 will advance `uploaded` on the new put
    await ContentiaTask.runPromise(repo.updateObject({ key: 'docs/item', content: { body: 'v2' } }));

    const after = await ContentiaTask.runPromise(repo.getObject('docs/item'));
    expect(after.createdAt).toBe(originalCreatedAt);
    expect(after.updatedAt).not.toBe(originalCreatedAt);
    expect(after.content).toEqual({ body: 'v2' });
  });
});

describe('R2StorageRepository — getCapabilities', () => {
  it('returns a compatibilityDate string and a pagination object', async () => {
    const bucket = makeBucket();
    const repo = new R2StorageRepository(
      bucket as unknown as R2Bucket,
      { json: jsonSerializer },
      'json',
    );
    const caps = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(typeof caps.compatibilityDate).toBe('string');
    expect(caps.compatibilityDate.length).toBeGreaterThan(0);
    expect(caps.pagination).toBeDefined();
    expect(caps.pagination.supported).toBe(true);
  });
});

describe('R2StorageRepository — concurrent writes', () => {
  it('createObject: a create that lands between the check and the put wins, and this one fails', async () => {
    const { bucket, repo } = setup();
    bucket.beforeNext('put', otherWriter(bucket, 'race.json', { by: 'other' }));

    expect((await failureOf(repo.createObject({ key: 'race', type: 'object', content: { by: 'repo' } }))).code)
      .toBe(EntryAlreadyExistsError.CODE);
    expect((await repo.getObject('race')).content).toEqual({ by: 'other' });
  });

  it('updateObject: a write that lands between the check and the put wins, and this one fails', async () => {
    const { bucket, repo } = setup();
    const created = await repo.createObject({ key: 'race', type: 'object', content: { v: 1 } });
    bucket.beforeNext('put', otherWriter(bucket, 'race.json', { by: 'other' }));

    const stale = repo.updateObject({ key: 'race', content: { by: 'repo' }, metadata: created.metadata });
    expect((await failureOf(stale)).code).toBe(VersionMismatchError.CODE);
    expect((await repo.getObject('race')).content).toEqual({ by: 'other' });
  });

  it('reports the unquoted etag as revisionId on every read and write', async () => {
    const { bucket, repo } = setup();
    const created = await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    expect(created.metadata?.revisionId).toBe(bucket.store.get('a.json')!.etag);
    const updated = await repo.updateObject({ key: 'a', content: { v: 2 }, metadata: created.metadata });
    expect(updated.metadata?.revisionId).toBe(bucket.store.get('a.json')!.etag);
    expect(updated.metadata?.revisionId).not.toMatch(/^"/);
  });

  it('an update without a revisionId is unconditional', async () => {
    const { bucket, repo } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    bucket.beforeNext('put', otherWriter(bucket, 'a.json', { by: 'other' }));

    await repo.updateObject({ key: 'a', content: { by: 'repo' } });
    expect((await repo.getObject('a')).content).toEqual({ by: 'repo' });
  });

  it('getObject takes the revisionId from the same read as the content', async () => {
    const { bucket, repo } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    // A write between two reads of one getObject must not pair old content with the new etag.
    bucket.beforeNext('get', otherWriter(bucket, 'a.json', { v: 2 }));

    const read = await repo.getObject('a');
    expect(read.content).toEqual({ v: 2 });
    expect(read.metadata?.revisionId).toBe(bucket.store.get('a.json')!.etag);
  });

  it('declares ifAbsent enforced only when one extension is registered', async () => {
    expect((await setup().repo.getCapabilities()).writePreconditions)
      .toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'best-effort' });
    expect((await setup({ json: jsonSerializer, txt: jsonSerializer }).repo.getCapabilities()).writePreconditions)
      .toMatchObject({ ifAbsent: 'best-effort', ifVersion: 'enforced', ifEmpty: 'best-effort' });
  });
});

describe('R2StorageRepository — removing folders', () => {
  it('refuses a folder with an object in it and keeps the object', async () => {
    const { repo } = setup();
    await repo.createObject({ key: 'posts/a', type: 'object', content: { n: 1 } });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['posts']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect((await repo.getObject('posts/a')).content).toEqual({ n: 1 });
  });

  it('removes an empty folder by deleting its .keep marker', async () => {
    const { bucket, repo } = setup();
    await repo.createFolder({ key: 'empty', type: 'folder' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(bucket.store.size).toBe(0);
  });

  it('never deletes an object written into the folder between the check and the delete', async () => {
    const { bucket, repo } = setup();
    await repo.createFolder({ key: 'empty', type: 'folder' });
    bucket.beforeNext('delete', otherWriter(bucket, 'empty/late.json', { late: true }));

    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect((await repo.getObject('empty/late')).content).toEqual({ late: true });
  });
});

describe('R2StorageRepository — stored content', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const { bucket, repo } = setup();
    await bucket.put('broken.json', '{ not json');
    expect((await failureOf(repo.getObject('broken'))).code).toBe(InvalidData.CODE);
  });
});
