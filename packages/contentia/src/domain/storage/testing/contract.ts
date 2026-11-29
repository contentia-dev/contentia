import {
  ContentiaStream,
  EntryAlreadyExistsError,
  ForbiddenError,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type { Atom, AtomSummary, Folder, StorageObject } from 'contentia/storage';
import type { StorageRepository } from 'contentia/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

export type StorageContractCapability =
  | 'createObject'
  | 'createOrUpdateObject'
  | 'updateObject'
  | 'createFolder'
  | 'listAtomSummaries'
  | 'listAtoms'
  | 'getAtom'
  | 'removeAtoms';

/**
 * How a listing method behaves when `folderKey` doesn't exist:
 *
 * - `'warning'` — the stream completes with `done.total === 0` and no items,
 *   plus a recoverable `NotFoundError` the caller can inspect (surfaced via
 *   `ContentiaStream.runCollect`'s `recoverableErrors`, or `collect({ onProgress })`).
 * - `'silent'` — the stream completes with `done.total === 0` and no items,
 *   with no error at all; indistinguishable from an existing-but-empty folder.
 *
 * See LCMS-1004: this is a real, backend-specific (and in `storage-fs`'s case,
 * even method-specific — see LCMS-809) difference, not a bug to paper over —
 * so every registered case must declare which one it implements for each of
 * `listAtoms` and `listAtomSummaries` independently.
 */
export type MissingFolderBehavior = 'warning' | 'silent';

export interface MissingFolderBehaviors {
  listAtoms: MissingFolderBehavior;
  listAtomSummaries: MissingFolderBehavior;
}

export interface StorageContractCase {
  /** Human-readable name shown in test output. */
  name: string;

  /** Return a fully-constructed, ready-to-use repository instance. */
  makeRepo(): Promise<StorageRepository>;

  /** Optional cleanup hook called after all contract tests finish. */
  teardown?(): Promise<void>;

  /** Capabilities to skip (not supported by this backend). */
  skip?: StorageContractCapability[];

  /**
   * How listing a nonexistent folder behaves for this backend, per method.
   * See {@link MissingFolderBehavior}. Most backends use the same value for
   * both methods; pass a bare `MissingFolderBehavior` as shorthand for that.
   */
  missingFolderBehavior: MissingFolderBehavior | MissingFolderBehaviors;
}

const DEFAULT_PAGINATION = { offset: 0, limit: 100 };

/** The error a task fails with; fails the test when the task succeeds. */
const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

const expectCode = (error: unknown, code: string): void => {
  expect((error as { code?: unknown }).code).toBe(code);
};

const expectNotFound = (error: unknown): void => expectCode(error, NotFoundError.CODE);

export function runStorageRepositoryContract(testCase: StorageContractCase): void {
  const { name, makeRepo, teardown, skip = [] } = testCase;
  const missingFolderBehavior: MissingFolderBehaviors = typeof testCase.missingFolderBehavior === 'string'
    ? { listAtoms: testCase.missingFolderBehavior, listAtomSummaries: testCase.missingFolderBehavior }
    : testCase.missingFolderBehavior;

  describe(`StorageRepository contract: ${name}`, () => {
    let repo: StorageRepository;

    beforeAll(async () => {
      repo = await makeRepo();
    });

    if (teardown) {
      afterAll(async () => {
        await teardown();
      });
    }

    const itOrSkip = (capability: StorageContractCapability) => skip.includes(capability) ? it.skip : it;

    // --- getCapabilities ---
    it('getCapabilities: returns a Capabilities value', async () => {
      const caps = await repo.getCapabilities();
      expect(caps).toBeDefined();
      expect(typeof caps.compatibilityDate).toBe('string');
      expect(caps.fileExtensions).toBeDefined();
      expect(caps.pagination).toBeDefined();
    });

    it('getCapabilities: declares how each write precondition is enforced', async () => {
      const { writePreconditions } = await repo.getCapabilities();
      expect(writePreconditions, 'every repository declares writePreconditions').toBeDefined();
      expect(typeof writePreconditions.description).toBe('string');
      expect(['enforced', 'best-effort']).toContain(writePreconditions.ifAbsent);
      expect(['enforced', 'best-effort', 'unsupported']).toContain(writePreconditions.ifVersion);
      expect(['enforced', 'best-effort']).toContain(writePreconditions.ifEmpty);
    });

    itOrSkip('createObject')('ifAbsent: createObject on an existing key fails and keeps the object', async () => {
      const key = `contract-test/if-absent-${Date.now()}`;
      await repo.createObject({ key, type: 'object', content: { first: true } });
      expectCode(
        await failureOf(repo.createObject({ key, type: 'object', content: { second: true } })),
        EntryAlreadyExistsError.CODE,
      );
      expect((await repo.getObject(key)).content).toMatchObject({ first: true });
    });

    itOrSkip('updateObject')(
      'ifVersion: an update from a stale revisionId fails and keeps the newer content',
      async () => {
        const { writePreconditions } = await repo.getCapabilities();
        if (writePreconditions.ifVersion === 'unsupported') return;
        const key = `contract-test/if-version-${Date.now()}`;
        const created: StorageObject = await repo.createObject({ key, type: 'object', content: { v: 1 } });
        const base = created.metadata?.revisionId;
        expect(base, 'a repository that checks ifVersion reports a revisionId').toBeDefined();

        await repo.updateObject({ key, content: { v: 2 }, metadata: { revisionId: base } });
        expectCode(
          await failureOf(repo.updateObject({ key, content: { v: 3 }, metadata: { revisionId: base } })),
          VersionMismatchError.CODE,
        );
        expect((await repo.getObject(key)).content).toMatchObject({ v: 2 });
      },
    );

    itOrSkip('removeAtoms')('ifEmpty: removeAtoms refuses a folder with something in it', async () => {
      // The folder every contract test writes under: each case can write in it, and it is one
      // segment deep, so it fits backends whose keys are at most `<folder>/<entry>`.
      const folder = 'contract-test';
      const child = `${folder}/if-empty-${Date.now()}`;
      await repo.createObject({ key: child, type: 'object', content: { kept: true } });

      const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms([folder]));
      expect(collected.done.removed).toBe(0);
      expect(collected.done.skipped).toBe(1);
      expect(collected.recoverableErrors.map(e => (e as { code?: unknown }).code)).toContain(ForbiddenError.CODE);
      // Checked by key: some backends keep only part of the content.
      expect((await repo.getObject(child)).key).toBe(child);
    });

    // --- createObject then getObject ---
    itOrSkip('createObject')('createObject then getObject: returns matching metadata/content', async () => {
      const key = `contract-test/create-object-${Date.now()}`;
      const content = { hello: 'world', num: 42 };
      const created: StorageObject = await repo.createObject({ key, type: 'object', content });
      expect(created.type).toBe('object');
      expect(created.key).toBe(key);
      expect(created.content).toMatchObject(content);

      const fetched: StorageObject = await repo.getObject(key);
      expect(fetched.key).toBe(key);
      expect(fetched.content).toMatchObject(content);
    });

    // --- createOrUpdateObject idempotent ---
    itOrSkip('createOrUpdateObject')('createOrUpdateObject idempotent: update reflects new content', async () => {
      const key = `contract-test/create-or-update-${Date.now()}`;
      const initialContent = { version: 1 };
      const updatedContent = { version: 2 };

      await repo.createOrUpdateObject({ key, type: 'object', content: initialContent });
      await repo.createOrUpdateObject({ key, type: 'object', content: updatedContent });

      const fetched: StorageObject = await repo.getObject(key);
      expect(fetched.content).toMatchObject(updatedContent);
    });

    // --- updateObject ---
    itOrSkip('updateObject')('updateObject: getObject reflects new content after update', async () => {
      const key = `contract-test/update-object-${Date.now()}`;
      const initialContent = { status: 'initial' };
      const updatedContent = { status: 'updated' };

      await repo.createObject({ key, type: 'object', content: initialContent });
      const updated: StorageObject = await repo.updateObject({ key, content: updatedContent });
      expect(updated.content).toMatchObject(updatedContent);

      const fetched: StorageObject = await repo.getObject(key);
      expect(fetched.content).toMatchObject(updatedContent);
    });

    // --- createFolder then getFolder ---
    itOrSkip('updateObject')('updateObject: a revisionId changes when the content changes', async () => {
      const key = `contract-test/update-revision-${Date.now()}`;
      const created: StorageObject = await repo.createObject({ key, type: 'object', content: { rev: 1 } });
      const updated: StorageObject = await repo.updateObject({ key, content: { rev: 2 } });
      // A backend may not report revisions; one that does must report a new
      // one, or callers can't use it to detect a concurrent change.
      if (created.metadata?.revisionId !== undefined) {
        expect(updated.metadata?.revisionId).toBeDefined();
        expect(updated.metadata?.revisionId).not.toBe(created.metadata.revisionId);
      }
    });

    itOrSkip('createFolder')('createFolder then getFolder: returns the folder', async () => {
      const key = `contract-test/folder-${Date.now()}`;
      const created: Folder = await repo.createFolder({ key, type: 'folder' });
      expect(created.type).toBe('folder');
      expect(created.key).toBe(key);

      const fetched: Folder = await repo.getFolder(key);
      expect(fetched.key).toBe(key);
      expect(fetched.type).toBe('folder');
    });

    // --- listAtoms after create ---
    itOrSkip('listAtoms')('listAtoms after create: created keys are present', async () => {
      const prefix = `contract-test/list-atoms-${Date.now()}`;
      const keys = [`${prefix}/a`, `${prefix}/b`, `${prefix}/c`];

      for (const key of keys) {
        await repo.createObject({ key, type: 'object', content: { key } });
      }

      const { items } = await repo.listAtoms(prefix, { depth: 1, pagination: DEFAULT_PAGINATION }).collect();
      const returnedKeys = (items as Atom[]).map(a => a.key);
      for (const key of keys) {
        expect(returnedKeys).toContain(key);
      }
    });

    // --- listAtoms done.total reflects full count, not page count ---
    itOrSkip('listAtoms')('listAtoms done.total equals full matching count across pages', async () => {
      const prefix = `contract-test/total-count-${Date.now()}`;
      const totalItems = 7;
      const keys = Array.from({ length: totalItems }, (_, i) => `${prefix}/${String(i).padStart(2, '0')}`);

      for (const key of keys) {
        await repo.createObject({ key, type: 'object', content: { key } });
      }

      // Page 1 (limit 3): done.total must reflect full 7-item count, not 3
      const page1 = await ContentiaStream.runPromiseCollect(
        repo.listAtoms(prefix, { depth: 1, pagination: { limit: 3, offset: 0 } }),
      );
      expect(page1.data).toHaveLength(3);
      expect(page1.done.total).toBe(totalItems);

      // Page 2 (limit 3, offset 3): still full count
      const page2 = await ContentiaStream.runPromiseCollect(
        repo.listAtoms(prefix, { depth: 1, pagination: { limit: 3, offset: 3 } }),
      );
      expect(page2.data).toHaveLength(3);
      expect(page2.done.total).toBe(totalItems);

      // Last page (limit 3, offset 6): 1 item returned but full count unchanged
      const page3 = await ContentiaStream.runPromiseCollect(
        repo.listAtoms(prefix, { depth: 1, pagination: { limit: 3, offset: 6 } }),
      );
      expect(page3.data).toHaveLength(1);
      expect(page3.done.total).toBe(totalItems);
    });

    // --- listAtomSummaries after create ---
    itOrSkip('listAtomSummaries')('listAtomSummaries after create: created keys are present', async () => {
      const prefix = `contract-test/list-summaries-${Date.now()}`;
      const keys = [`${prefix}/x`, `${prefix}/y`];

      for (const key of keys) {
        await repo.createObject({ key, type: 'object', content: { label: key } });
      }

      const { items } = await repo.listAtomSummaries(prefix, { depth: 1, pagination: DEFAULT_PAGINATION }).collect();
      const returnedKeys = (items as AtomSummary[]).map(s => s.key);
      for (const key of keys) {
        expect(returnedKeys).toContain(key);
      }
    });

    // --- listAtoms depth > 1 ---
    itOrSkip('listAtoms')('listAtoms depth>1: nested objects are returned', async () => {
      const prefix = `contract-test/depth-atoms-${Date.now()}`;
      const shallowKey = `${prefix}/a`;
      const deepKey = `${prefix}/sub/b`;

      await repo.createObject({ key: shallowKey, type: 'object', content: { level: 1 } });
      await repo.createFolder({ key: `${prefix}/sub`, type: 'folder' });
      await repo.createObject({ key: deepKey, type: 'object', content: { level: 2 } });

      const collected = await ContentiaStream.runPromiseCollect(
        repo.listAtoms(prefix, { depth: 2, pagination: DEFAULT_PAGINATION }),
      );
      const returnedKeys = collected.data.map(a => a.key);
      expect(returnedKeys).toContain(shallowKey);
      expect(returnedKeys).toContain(deepKey);
      expect(collected.recoverableErrors).toHaveLength(0);
    });

    // --- listAtomSummaries depth > 1 ---
    itOrSkip('listAtomSummaries')('listAtomSummaries depth>1: nested summaries are returned', async () => {
      const prefix = `contract-test/depth-summaries-${Date.now()}`;
      const shallowKey = `${prefix}/x`;
      const deepKey = `${prefix}/nested/y`;

      await repo.createObject({ key: shallowKey, type: 'object', content: { level: 1 } });
      await repo.createFolder({ key: `${prefix}/nested`, type: 'folder' });
      await repo.createObject({ key: deepKey, type: 'object', content: { level: 2 } });

      const { items } = await repo.listAtomSummaries(prefix, { depth: 2, pagination: DEFAULT_PAGINATION }).collect();
      const returnedKeys = (items as AtomSummary[]).map(s => s.key);
      expect(returnedKeys).toContain(shallowKey);
      expect(returnedKeys).toContain(deepKey);
    });

    // --- getAtom for object ---
    itOrSkip('getAtom')('getAtom for object: returns an Atom', async () => {
      const key = `contract-test/get-atom-obj-${Date.now()}`;
      await repo.createObject({ key, type: 'object', content: { atom: true } });

      const atom: Atom = await repo.getAtom(key);
      expect(atom.key).toBe(key);
      expect(atom.type).toBe('object');
    });

    // --- getAtom for folder ---
    itOrSkip('getAtom')('getAtom for folder: returns an Atom', async () => {
      const key = `contract-test/get-atom-folder-${Date.now()}`;
      await repo.createFolder({ key, type: 'folder' });

      const atom: Atom = await repo.getAtom(key);
      expect(atom.key).toBe(key);
      expect(atom.type).toBe('folder');
    });

    // --- removeAtoms removes keys ---
    it('getObject on a missing key: fails with NotFoundError', async () => {
      expectNotFound(await failureOf(repo.getObject(`contract-test/missing-object-${Date.now()}`)));
    });

    itOrSkip('getAtom')('getAtom on a missing key: fails with NotFoundError', async () => {
      expectNotFound(await failureOf(repo.getAtom(`contract-test/missing-atom-${Date.now()}`)));
    });

    itOrSkip('listAtomSummaries')(
      'createObject at a nested key: listings show the folders above it',
      async () => {
        const prefix = `contract-test/implicit-folders-${Date.now()}`;
        await repo.createObject({ key: `${prefix}/a/b/leaf`, type: 'object', content: { deep: true } });

        const top = await repo.listAtomSummaries(prefix, { depth: 1, pagination: DEFAULT_PAGINATION }).collect();
        expect((top.items as AtomSummary[]).map(s => s.key)).toContain(`${prefix}/a`);

        const middle = await repo.listAtomSummaries(`${prefix}/a`, { depth: 1, pagination: DEFAULT_PAGINATION })
          .collect();
        expect((middle.items as AtomSummary[]).map(s => s.key)).toContain(`${prefix}/a/b`);

        const folder: Folder = await repo.getFolder(`${prefix}/a`);
        expect(folder.key).toBe(`${prefix}/a`);
      },
    );

    itOrSkip('removeAtoms')('removeAtoms: removes keys and reports removed > 0', async () => {
      const key1 = `contract-test/remove-${Date.now()}-1`;
      const key2 = `contract-test/remove-${Date.now()}-2`;
      await repo.createObject({ key: key1, type: 'object', content: {} });
      await repo.createObject({ key: key2, type: 'object', content: {} });

      const { done } = await repo.removeAtoms([key1, key2]).collect();
      expect(done.removed).toBeGreaterThan(0);
    });

    // --- removeAtoms missing key is warning not error ---
    itOrSkip('removeAtoms')('removeAtoms: missing key completes with skipped > 0', async () => {
      const missingKey = `contract-test/does-not-exist-${Date.now()}`;

      const { done } = await repo.removeAtoms([missingKey]).collect();
      expect(done.skipped).toBeGreaterThan(0);
    });

    // --- LCMS-1004: listAtoms/listAtomSummaries on a nonexistent folder ---
    itOrSkip('listAtoms')(
      `listAtoms on a missing folder: ${
        missingFolderBehavior.listAtoms === 'warning' ? 'empty + recoverable warning' : 'silently empty'
      }`,
      async () => {
        const missingFolder = `contract-test/missing-folder-atoms-${Date.now()}`;

        const collected = await ContentiaStream.runPromiseCollect(
          repo.listAtoms(missingFolder, { depth: 1, pagination: DEFAULT_PAGINATION }),
        );
        expect(collected.data).toHaveLength(0);
        expect(collected.done.total).toBe(0);
        if (missingFolderBehavior.listAtoms === 'warning') {
          expect(collected.recoverableErrors.length).toBeGreaterThan(0);
        } else {
          expect(collected.recoverableErrors).toHaveLength(0);
        }
      },
    );

    itOrSkip('listAtomSummaries')(
      `listAtomSummaries on a missing folder: ${
        missingFolderBehavior.listAtomSummaries === 'warning' ? 'empty + recoverable warning' : 'silently empty'
      }`,
      async () => {
        const missingFolder = `contract-test/missing-folder-summaries-${Date.now()}`;

        const collected = await ContentiaStream.runPromiseCollect(
          repo.listAtomSummaries(missingFolder, { depth: 1, pagination: DEFAULT_PAGINATION }),
        );
        expect(collected.data).toHaveLength(0);
        expect(collected.done.total).toBe(0);
        if (missingFolderBehavior.listAtomSummaries === 'warning') {
          expect(collected.recoverableErrors.length).toBeGreaterThan(0);
        } else {
          expect(collected.recoverableErrors).toHaveLength(0);
        }
      },
    );
  });
}
