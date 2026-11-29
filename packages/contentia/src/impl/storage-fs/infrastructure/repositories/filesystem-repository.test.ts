import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as fs from 'fs/promises';
// The datasource calls `fs/promises` through its default export; spying on that object lets a
// test inject a concurrent write between a check and the write it guards.
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rawSerializer } from 'contentia/serializers/raw';
import { jsonSerializer } from 'contentia/storage-serializers-json';
import { FileSystemStorageRepository } from './filesystem-repository.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'contentia-fs-repo-test-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const makeRepo = () =>
  new FileSystemStorageRepository(
    tmpDir,
    { md: { serialize: (x: unknown) => String(x), deserialize: (x: string) => x } as never },
    'md',
  );

describe('FileSystemStorageRepository natural ordering', () => {
  it('sorts numeric filenames naturally (2.md before 10.md)', async () => {
    await fs.writeFile(path.join(tmpDir, '1.md'), '');
    await fs.writeFile(path.join(tmpDir, '2.md'), '');
    await fs.writeFile(path.join(tmpDir, '10.md'), '');
    await fs.writeFile(path.join(tmpDir, '11.md'), '');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('sorts mixed numeric/alpha names naturally', async () => {
    await fs.writeFile(path.join(tmpDir, 'invoice-2.md'), '');
    await fs.writeFile(path.join(tmpDir, 'invoice-10.md'), '');
    await fs.writeFile(path.join(tmpDir, 'invoice-1.md'), '');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['invoice-1', 'invoice-2', 'invoice-10']);
  });
});

describe('FileSystemStorageRepository ignoreList', () => {
  it('does not surface .keep files in listAtomSummaries', async () => {
    await fs.writeFile(path.join(tmpDir, '.keep'), '');
    await fs.writeFile(path.join(tmpDir, 'real.md'), '');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['real']);
  });

  it('does not surface .gitkeep files in listAtomSummaries', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitkeep'), '');
    await fs.writeFile(path.join(tmpDir, 'real.md'), '');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['real']);
  });

  it('does not surface nested .gitkeep files in listAtomSummaries', async () => {
    await fs.mkdir(path.join(tmpDir, 'subfolder'));
    await fs.writeFile(path.join(tmpDir, 'subfolder', '.gitkeep'), '');
    await fs.writeFile(path.join(tmpDir, 'real.md'), '');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['real', 'subfolder']);

    const nestedCollected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('subfolder', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(nestedCollected.data).toEqual([]);
  });
});

describe('FileSystemStorageRepository pagination total', () => {
  it('listAtomSummaries Done.total reflects aggregate count, not page count', async () => {
    for (let i = 1; i <= 5; i++) {
      await fs.writeFile(path.join(tmpDir, `item-${i}.md`), '');
    }

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { page: 1, perPage: 2 } }),
    );

    expect(collected.data).toHaveLength(2);
    expect(collected.done).toEqual({ total: 5 });
  });
});

describe('FileSystemStorageRepository listing a missing folder', () => {
  it('listAtomSummaries treats a missing folder as an empty listing with no warnings (#809)', async () => {
    const repo = makeRepo();
    const stream = repo.listAtomSummaries('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } });
    const collected = await Effect.runPromise(ContentiaStream.runCollect(stream));

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(0);
  });

  it('listAtoms yields no data and a NotFoundError as a recoverable error', async () => {
    const repo = makeRepo();
    const stream = repo.listAtoms('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } });
    const collected = await Effect.runPromise(ContentiaStream.runCollect(stream));

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('FileSystemStorageRepository listAtomSummaries timestamps (LCMS-278)', () => {
  it('populates createdAt and updatedAt on object-summary entries', async () => {
    const before = new Date();
    await fs.writeFile(path.join(tmpDir, 'post.md'), 'hello');
    const after = new Date();

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data).toHaveLength(1);
    const summary = collected.data[0];
    expect(summary.type).toBe('object-summary');
    expect(summary.createdAt).toBeDefined();
    expect(summary.updatedAt).toBeDefined();
    const createdAt = new Date(summary.createdAt!);
    const updatedAt = new Date(summary.updatedAt!);
    expect(createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(createdAt.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);
    expect(updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(updatedAt.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);
  });

  it('populates createdAt and updatedAt on folder-summary entries', async () => {
    const before = new Date();
    await fs.mkdir(path.join(tmpDir, 'drafts'));
    await fs.writeFile(path.join(tmpDir, 'drafts', '.keep'), '');
    const after = new Date();

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    const folderSummary = collected.data.find(s => s.type === 'folder-summary');
    expect(folderSummary).toBeDefined();
    expect(folderSummary!.createdAt).toBeDefined();
    expect(folderSummary!.updatedAt).toBeDefined();
    const updatedAt = new Date(folderSummary!.updatedAt!);
    expect(updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(updatedAt.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);
  });
});

// LCMS-245: rawSerializer throws when content has extra fields beyond 'body'.
// Before the fix, Effect.promise() treated the thrown rejection as a defect
// that bypassed Effect.matchEffect, leaving the ContentiaTask Queue unsignalled
// and causing runTaskWithMetadata to hang forever.
describe('FileSystemStorageRepository rawSerializer extra-field error propagation (LCMS-245)', () => {
  const makeRawRepo = () => new FileSystemStorageRepository(tmpDir, { raw: rawSerializer }, 'raw');

  it('createObject with extra field returns a typed InvalidData failure instead of hanging', async () => {
    const repo = makeRawRepo();

    // Wrap in a race against a short timeout so the test fails fast if we regress to a hang.
    const settled = await Promise.race([
      ContentiaTask.runPromiseResult(
        repo.createObject({ key: 'notes/hello', type: 'object', content: { body: 'hi', title: 'dropped' } }),
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('createObject hung — LCMS-245 regression')), 3000)
      ),
    ]);

    // Must be a failure (not a success, not a hang)
    expect(settled).toMatchObject({ _tag: 'Failure' });
    const err = (settled as { failure: unknown }).failure;
    expect(err).toBeInstanceOf(InvalidData);
    expect((err as InvalidData).message).toContain('title');
  });

  it('createObject with only body field succeeds normally', async () => {
    const repo = makeRawRepo();
    const result = await ContentiaTask.runPromiseResult(
      repo.createObject({ key: 'notes/simple', type: 'object', content: { body: 'hello world' } }),
    );
    expect(result).toMatchObject({ _tag: 'Success' });
    if (!Result.isSuccess(result)) throw new Error('expected createObject to succeed');
    expect(result.success.content.body).toBe('hello world');
  });
});

// LCMS-278: removeAtoms must not blindly strip the last dot-segment from a key
// that happens to contain a dot (e.g. releases/v1.2-notes). Only a suffix that
// matches a registered serializer extension should be stripped when probing for
// the physical file, otherwise the delete misses the file entirely.
describe('FileSystemStorageRepository removeAtoms dotted-key (LCMS-278)', () => {
  it('removes a dotted key whose dot-segment is not a known extension', async () => {
    const repo = new FileSystemStorageRepository(tmpDir, { raw: rawSerializer }, 'raw');

    // Write two keys whose names contain dots that are NOT serializer extensions.
    await ContentiaTask.runPromise(
      repo.createObject({ key: 'releases/v1.2-notes', type: 'object', content: { body: 'v1.2' } }),
    );
    await ContentiaTask.runPromise(
      repo.createObject({ key: 'releases/v1.9-notes', type: 'object', content: { body: 'v1.9' } }),
    );

    // Confirm both files exist independently.
    const before = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('releases', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(before.data.map(s => s.key)).toContain('releases/v1.2-notes');
    expect(before.data.map(s => s.key)).toContain('releases/v1.9-notes');

    // Delete only the first one.
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['releases/v1.2-notes']),
    );
    expect(removed.done.removed).toBe(1);
    expect(removed.done.skipped).toBe(0);

    // v1.2-notes gone, v1.9-notes untouched.
    const after = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('releases', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const keys = after.data.map(s => s.key);
    expect(keys).not.toContain('releases/v1.2-notes');
    expect(keys).toContain('releases/v1.9-notes');
  });
});

// LCMS-269: Catalog keys its settings/trash/drafts/revisions under a
// top-level dot-prefixed segment (`.contentia/...`, `.contentia/...`). Those
// segments are also in the default ignoreList, but getObject must still
// settle (resolve the object or fail NotFound) for them — ignoreList only
// governs listings, not direct key reads. Guarded with a race-against-timeout
// so a regression to a hung ContentiaTask fails fast instead of hanging CI.
describe('FileSystemStorageRepository getObject on top-level dot-prefixed keys (LCMS-269)', () => {
  const withTimeout = <A>(promise: Promise<A>, label: string): Promise<A> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} hung — LCMS-269 regression`)), 3000)
      ),
    ]);

  it('resolves NotFoundError (rather than hanging) for a top-level dot-prefixed key with no file', async () => {
    const repo = new FileSystemStorageRepository(tmpDir, { json: jsonSerializer }, 'json');

    for (const key of ['.contentia/catalog', '.contentia', '.hidden/x', '.dotfile']) {
      const result = await withTimeout(ContentiaTask.runPromiseResult(repo.getObject(key)), `getObject('${key}')`);
      expect(result._tag).toBe('Failure');
      expect((result as { failure: NotFoundError }).failure).toBeInstanceOf(NotFoundError);
    }
  });

  it('reads back real content stored under a top-level dot-prefixed key', async () => {
    const repo = new FileSystemStorageRepository(tmpDir, { json: jsonSerializer }, 'json');

    await withTimeout(
      ContentiaTask.runPromise(
        repo.createObject({
          key: '.contentia/catalog',
          type: 'object',
          content: { collections: {} },
        }),
      ),
      "createObject('.contentia/catalog')",
    );

    const result = await withTimeout(
      ContentiaTask.runPromiseResult(repo.getObject('.contentia/catalog')),
      "getObject('.contentia/catalog')",
    );
    expect(result._tag).toBe('Success');
    expect((result as { success: { key: string, content: unknown } }).success.content).toEqual({ collections: {} });
  });

  it('does not mis-resolve a dot-prefixed key to the empty-key file at the storage root', async () => {
    const repo = new FileSystemStorageRepository(tmpDir, { json: jsonSerializer }, 'json');

    // Write the empty-key file directly (simulates a pre-existing root default).
    await fs.writeFile(path.join(tmpDir, '.json'), JSON.stringify({ marker: 'root-empty-key' }));

    const result = await withTimeout(
      ContentiaTask.runPromiseResult(repo.getObject('.dotfile')),
      "getObject('.dotfile')",
    );
    // Must not resolve to the unrelated root `.json` file's content.
    expect(result._tag).toBe('Failure');
    expect((result as { failure: NotFoundError }).failure).toBeInstanceOf(NotFoundError);
  });
});

describe('FileSystemStorageRepository — getCapabilities', () => {
  it('returns a compatibilityDate string and a pagination object', async () => {
    const repo = makeRepo();
    const caps = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(typeof caps.compatibilityDate).toBe('string');
    expect(caps.compatibilityDate.length).toBeGreaterThan(0);
    expect(caps.pagination).toBeDefined();
    expect(caps.pagination.supported).toBe(true);
  });
});

const failureOf = async (task: ContentiaTask.ContentiaTask<unknown>): Promise<{ code?: unknown }> => {
  const result = await ContentiaTask.runPromiseResult(task);
  if (result._tag !== 'Failure') throw new Error('expected the task to fail, and it succeeded');
  return result.failure as { code?: unknown };
};

const makeJsonRepo = () => new FileSystemStorageRepository(tmpDir, { json: jsonSerializer }, 'json');

describe('FileSystemStorageRepository stored content that does not parse', () => {
  it('getObject fails with InvalidData', async () => {
    await fs.mkdir(path.join(tmpDir, 'posts'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'posts', 'broken.json'), '{ not json');

    const failure = await failureOf(makeJsonRepo().getObject('posts/broken'));
    expect(failure.code).toBe(InvalidData.CODE);
  });
});

describe('FileSystemStorageRepository revisions', () => {
  it('reports a revisionId that changes with the content', async () => {
    const repo = makeJsonRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }),
    );
    const read = await ContentiaTask.runPromise(repo.getObject('posts/a'));
    expect(created.metadata?.revisionId).toMatch(/^[0-9a-f]{64}$/);
    expect(read.metadata?.revisionId).toBe(created.metadata?.revisionId);

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'posts/a', content: { v: 2 } }));
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('updateObject without a revisionId overwrites whatever is there', async () => {
    const repo = makeJsonRepo();
    await ContentiaTask.runPromise(repo.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }));
    await fs.writeFile(path.join(tmpDir, 'posts', 'a.json'), JSON.stringify({ v: 'edited on disk' }));

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'posts/a', content: { v: 2 } }));
    expect(updated.content).toEqual({ v: 2 });
  });

  it('updateObject from a revisionId the file has moved past fails and keeps the file', async () => {
    const repo = makeJsonRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ key: 'posts/a', type: 'object', content: { v: 1 } }),
    );
    await fs.writeFile(path.join(tmpDir, 'posts', 'a.json'), JSON.stringify({ v: 'edited on disk' }));

    const failure = await failureOf(
      repo.updateObject({ key: 'posts/a', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
    );
    expect(failure.code).toBe(VersionMismatchError.CODE);
    expect((await ContentiaTask.runPromise(repo.getObject('posts/a'))).content).toEqual({ v: 'edited on disk' });
  });
});

describe('FileSystemStorageRepository removeAtoms on folders', () => {
  const removeCodes = (collected: { recoverableErrors: ReadonlyArray<unknown> }) =>
    collected.recoverableErrors.map(e => (e as { code?: unknown }).code);

  it('removes a folder made by createFolder, .keep marker and all', async () => {
    const repo = makeJsonRepo();
    await ContentiaTask.runPromise(repo.createFolder({ key: 'drafts', type: 'folder' }));

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts']));
    expect(collected.done).toEqual({ removed: 1, skipped: 0 });
    await expect(fs.stat(path.join(tmpDir, 'drafts'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes a folder whose only contents are ignored files', async () => {
    await fs.mkdir(path.join(tmpDir, 'drafts'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'drafts', '.DS_Store'), '');

    const collected = await ContentiaStream.runPromiseCollect(makeJsonRepo().removeAtoms(['drafts']));
    expect(collected.done).toEqual({ removed: 1, skipped: 0 });
  });

  it('removes a folder and its empty subfolder in one call, whatever the order', async () => {
    const repo = makeJsonRepo();
    await ContentiaTask.runPromise(repo.createFolder({ key: 'drafts/old', type: 'folder' }));

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts', 'drafts/old']));
    expect(collected.done).toEqual({ removed: 2, skipped: 0 });
  });

  it('refuses a folder that holds a subfolder, even an empty one', async () => {
    const repo = makeJsonRepo();
    await ContentiaTask.runPromise(repo.createFolder({ key: 'drafts/old', type: 'folder' }));

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts']));
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(removeCodes(collected)).toEqual([ForbiddenError.CODE]);
    expect((await fs.stat(path.join(tmpDir, 'drafts', 'old'))).isDirectory()).toBe(true);
  });
});

describe('FileSystemStorageRepository write preconditions', () => {
  it('declares ifAbsent enforced with one registered extension', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeJsonRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'best-effort', ifEmpty: 'enforced' });
  });

  it('declares ifAbsent best-effort with several, since each extension is a different file', async () => {
    const repo = new FileSystemStorageRepository(tmpDir, { json: jsonSerializer, raw: rawSerializer }, 'json');
    const { writePreconditions } = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(writePreconditions.ifAbsent).toBe('best-effort');
  });
});

// Each race test runs the adapter's check against the real filesystem, then has
// another writer act before the adapter's own write. The write must fail and
// the other writer's data must survive.
describe('FileSystemStorageRepository concurrent writes', () => {
  it('ifAbsent: a create racing the existence check fails and keeps the other create', async () => {
    const repo = makeJsonRepo();
    const target = path.join(tmpDir, 'posts', 'a.json');
    const realAccess = fsp.access.bind(fsp);
    let injected = false;
    vi.spyOn(fsp, 'access').mockImplementation(async (file, mode) => {
      try {
        return await realAccess(file, mode);
      } finally {
        // The existence check has just missed the file; another writer creates it now.
        if (!injected && String(file) === target) {
          injected = true;
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.writeFile(target, JSON.stringify({ by: 'other writer' }));
        }
      }
    });

    const failure = await failureOf(repo.createObject({ key: 'posts/a', type: 'object', content: { by: 'us' } }));
    vi.restoreAllMocks();

    expect(injected).toBe(true);
    expect(failure.code).toBe(EntryAlreadyExistsError.CODE);
    expect((await ContentiaTask.runPromise(repo.getObject('posts/a'))).content).toEqual({ by: 'other writer' });
  });

  it('ifEmpty: a child written after the emptiness check keeps the folder and the child', async () => {
    const repo = makeJsonRepo();
    await ContentiaTask.runPromise(repo.createFolder({ key: 'drafts', type: 'folder' }));
    const realReaddir = fsp.readdir.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
    let injected = false;
    vi.spyOn(fsp, 'readdir').mockImplementation(
      (async (...args: unknown[]) => {
        const listing = await realReaddir(...args);
        // The emptiness check has just seen only `.keep`; another writer adds a child now.
        if (!injected) {
          injected = true;
          await fsp.writeFile(path.join(tmpDir, 'drafts', 'late.json'), JSON.stringify({ late: true }));
        }
        return listing;
      }) as never,
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts']));
    vi.restoreAllMocks();

    expect(injected).toBe(true);
    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors.map(e => (e as { code?: unknown }).code)).toEqual([ForbiddenError.CODE]);
    expect((await ContentiaTask.runPromise(repo.getObject('drafts/late'))).content).toEqual({ late: true });
  });
});
