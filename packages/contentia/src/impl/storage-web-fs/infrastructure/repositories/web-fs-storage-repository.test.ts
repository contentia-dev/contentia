import {
  type ContentiaError,
  ContentiaStream,
  EntryAlreadyExistsError,
  ForbiddenError,
  IllegalStateException,
  InvalidData,
  PermissionDeniedError,
  PermissionPromptRequiredError,
  QuotaExceededError,
  StaleHandleError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageFormat, StorageObjectContent, StorageSerializer } from 'contentia/storage';

import { describe, expect, it, vi } from 'vitest';

import type { WebFsFileHandle } from '../../domain/types/web-fs-handles.js';
import { InMemoryPickedDirectoryHandle, InMemoryWebFsDirectoryHandle } from '../../testing.js';
import { WebFsStorageRepository } from './web-fs-storage-repository.js';

const jsonSerializer: StorageSerializer<StorageFormat> = {
  format: 'json' as StorageFormat,
  async serializeDocumentFileContents(content: StorageObjectContent): Promise<string> {
    return JSON.stringify(content);
  },
  async deserializeDocumentFileContents(raw: string): Promise<StorageObjectContent> {
    return JSON.parse(raw);
  },
};

const makeRepo = (root: InMemoryWebFsDirectoryHandle, namespace?: string) =>
  new WebFsStorageRepository({
    root,
    serializerRegistry: { json: jsonSerializer },
    defaultExtension: 'json',
    ...(namespace === undefined ? {} : { namespace }),
  });

describe('WebFsStorageRepository: namespace isolation', () => {
  it("two repositories sharing one root under different namespaces never see each other's entries", async () => {
    const shared = new InMemoryWebFsDirectoryHandle();
    const repoA = makeRepo(shared, 'app-a');
    const repoB = makeRepo(shared, 'app-b');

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
});

describe('WebFsStorageRepository: real directory hierarchy', () => {
  it('an explicitly created empty folder exists and lists as empty — no .keep marker, no NotFound warning', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    await repo.createFolder({ key: 'articles/drafts', type: 'folder' });

    const folder = await repo.getFolder('articles/drafts');
    expect(folder.type).toBe('folder');

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('articles/drafts', { depth: 1, pagination: { offset: 0, limit: 10 } }),
    );
    expect(collected.data).toHaveLength(0);
    expect(collected.recoverableErrors).toHaveLength(0);
    expect(collected.done.total).toBe(0);
  });

  it('removeAtoms deletes an empty folder but refuses a folder with content', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    await repo.createFolder({ key: 'empty-dir', type: 'folder' });
    await repo.createObject({ key: 'full-dir/child', type: 'object', content: { keep: true } });

    const emptyResult = await repo.removeAtoms(['empty-dir']).collect();
    expect(emptyResult.done.removed).toBe(1);
    await expect(repo.getFolder('empty-dir').run()).rejects.toThrow();

    const fullResult = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['full-dir']));
    expect(fullResult.done.skipped).toBe(1);
    expect(fullResult.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    const survivor = await repo.getObject('full-dir/child');
    expect(survivor.content).toMatchObject({ keep: true });
  });
});

describe('WebFsStorageRepository: path traversal', () => {
  it('rejects keys with ".." segments as typed InvalidData on read and write', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    await expect(repo.getObject('../escape').run()).rejects.toBeInstanceOf(InvalidData);
    await expect(
      repo.createObject({ key: 'a/../../escape', type: 'object', content: {} }).run(),
    ).rejects.toBeInstanceOf(InvalidData);
  });
});

describe('WebFsStorageRepository: quota-exceeded mapping', () => {
  it('maps a QuotaExceededError DOMException from createWritable to the typed domain error, not a raw throw', async () => {
    class QuotaExceededRoot extends InMemoryWebFsDirectoryHandle {
      override async getFileHandle(name: string, options?: { create?: boolean }): Promise<WebFsFileHandle> {
        const handle = await super.getFileHandle(name, options);
        return {
          kind: 'file',
          name,
          getFile: () => handle.getFile(),
          createWritable: async () => {
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
          },
        };
      }
    }
    // namespace '' keeps writes at the root, so the failing override is hit directly.
    const repo = makeRepo(new QuotaExceededRoot(), '');

    await expect(
      repo.createObject({ key: 'too-big', type: 'object', content: { big: 'x'.repeat(10) } }).run(),
    ).rejects.toBeInstanceOf(QuotaExceededError);
  });
});

describe('WebFsStorageRepository: permission gate', () => {
  const expectTypedRejection = async (
    promise: Promise<unknown>,
    errorClass: { new(...args: never[]): ContentiaError, CODE: string, STATUS: number },
  ) => {
    const error = await promise.then(
      () => {
        throw new Error('expected the operation to reject');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(errorClass);
    const typed = error as ContentiaError;
    expect(typed.code).toBe(errorClass.CODE);
    expect(typed.status).toBe(errorClass.STATUS);
    return typed;
  };

  it("queryPermission 'prompt' fails typed with PermissionPromptRequiredError — the app re-prompts, never the repository", async () => {
    const root = new InMemoryPickedDirectoryHandle();
    root.permissionState = 'prompt';
    await expectTypedRejection(makeRepo(root).getObject('anything').run(), PermissionPromptRequiredError);
  });

  it("queryPermission 'denied' fails typed with PermissionDeniedError", async () => {
    const root = new InMemoryPickedDirectoryHandle();
    root.permissionState = 'denied';
    await expectTypedRejection(makeRepo(root).getObject('anything').run(), PermissionDeniedError);
  });

  it('permission state is re-checked on every operation, never cached — a mid-session revocation is caught', async () => {
    const root = new InMemoryPickedDirectoryHandle();
    const repo = makeRepo(root);
    await repo.createObject({ key: 'doc', type: 'object', content: { ok: true } });

    root.permissionState = 'denied';
    await expectTypedRejection(repo.getObject('doc').run(), PermissionDeniedError);
  });

  it('a granted handle whose directory no longer exists fails with StaleHandleError, not a misleading NotFound', async () => {
    const root = new InMemoryPickedDirectoryHandle();
    const repo = makeRepo(root);
    await repo.createObject({ key: 'doc', type: 'object', content: { ok: true } });

    root.disconnect();
    await expectTypedRejection(repo.getObject('doc').run(), StaleHandleError);
  });

  it('a NotAllowedError DOMException mid-operation maps to PermissionDeniedError', async () => {
    class RevokedMidWriteRoot extends InMemoryWebFsDirectoryHandle {
      override async getFileHandle(): Promise<WebFsFileHandle> {
        throw new DOMException('User activation is required', 'NotAllowedError');
      }
    }
    // namespace '' keeps writes at the root, so the failing override is hit directly.
    const repo = makeRepo(new RevokedMidWriteRoot(), '');
    await expectTypedRejection(
      repo.createObject({ key: 'doc', type: 'object', content: {} }).run(),
      PermissionDeniedError,
    );
  });

  it('a throwing root provider surfaces as a typed IllegalStateException with the cause preserved', async () => {
    const lookupFailure = new Error('handle lookup failed');
    const repo = new WebFsStorageRepository({
      root: async () => {
        throw lookupFailure;
      },
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
    });
    const error = await repo.getObject('anything').run().then(
      () => {
        throw new Error('expected the operation to reject');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(IllegalStateException);
    expect((error as IllegalStateException).cause).toBe(lookupFailure);
  });

  it('construction never invokes the root provider; the first operation does', async () => {
    const root = new InMemoryWebFsDirectoryHandle();
    const provider = vi.fn(async () => root);
    const repo = new WebFsStorageRepository({
      root: provider,
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
    });
    expect(provider).not.toHaveBeenCalled();
    await repo.createFolder({ key: 'articles', type: 'folder' });
    expect(provider).toHaveBeenCalled();
  });

  it('a handle without queryPermission (origin-private style) is treated as granted', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    await repo.createObject({ key: 'doc', type: 'object', content: { ok: true } });
    const read = await repo.getObject('doc');
    expect(read.content).toMatchObject({ ok: true });
  });

  it("queryPermission receives the configured mode ('readwrite' by default, 'read' when set)", async () => {
    const defaultRoot = new InMemoryPickedDirectoryHandle();
    await makeRepo(defaultRoot).createFolder({ key: 'a', type: 'folder' });
    expect(defaultRoot.permissionQueries[0]).toEqual({ mode: 'readwrite' });

    const readRoot = new InMemoryPickedDirectoryHandle();
    const readRepo = new WebFsStorageRepository({
      root: readRoot,
      mode: 'read',
      serializerRegistry: { json: jsonSerializer },
      defaultExtension: 'json',
    });
    await readRepo.getFolder('').run().catch(() => undefined);
    expect(readRoot.permissionQueries[0]).toEqual({ mode: 'read' });
  });
});

describe('WebFsStorageRepository: SSR safety', () => {
  it('constructs without a `root` option, and only fails — typed — when an operation actually runs', async () => {
    // This test's environment (Node/vitest) has no navigator.storage.getDirectory,
    // the same shape SSR runs in.
    const repo = new WebFsStorageRepository({ serializerRegistry: { json: jsonSerializer }, defaultExtension: 'json' });
    expect(repo).toBeInstanceOf(WebFsStorageRepository);
    await expect(repo.getObject('anything').run()).rejects.toBeInstanceOf(IllegalStateException);
  });

  it('getCapabilities works without ever needing a file system', async () => {
    const repo = new WebFsStorageRepository({ serializerRegistry: { json: jsonSerializer }, defaultExtension: 'json' });
    const caps = await repo.getCapabilities();
    expect(caps.fileExtensions.supported).toBe(true);
  });
});

describe('WebFsStorageRepository: write preconditions', () => {
  it('declares ifEmpty enforced and the rest best-effort: the File System API has no conditional write', async () => {
    const { writePreconditions } = await makeRepo(new InMemoryWebFsDirectoryHandle()).getCapabilities();
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'enforced',
    });
  });

  it('revisionId is a content hash, and createObject, updateObject and getObject agree on it', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    const created = await repo.createObject({ key: 'doc', type: 'object', content: { v: 1 } });
    const updated = await repo.updateObject({
      key: 'doc',
      content: { v: 2 },
      metadata: { revisionId: created.metadata?.revisionId },
    });
    expect(created.metadata?.revisionId).toMatch(/^[0-9a-f]{32}$/);
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect((await repo.getObject('doc')).metadata?.revisionId).toBe(updated.metadata?.revisionId);
  });

  it('a stale revisionId fails with VersionMismatchError and keeps the newer content', async () => {
    const repo = makeRepo(new InMemoryWebFsDirectoryHandle());
    const created = await repo.createObject({ key: 'doc', type: 'object', content: { v: 1 } });
    await repo.updateObject({ key: 'doc', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } });

    await expect(
      repo.updateObject({ key: 'doc', content: { v: 3 }, metadata: { revisionId: created.metadata?.revisionId } })
        .run(),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect((await repo.getObject('doc')).content).toEqual({ v: 2 });
  });

  it('createObject on a key that exists under another extension fails and writes nothing', async () => {
    const root = new InMemoryWebFsDirectoryHandle();
    const repo = new WebFsStorageRepository({
      root,
      serializerRegistry: { json: jsonSerializer, md: jsonSerializer },
      defaultExtension: 'json',
    });
    await repo.createObject({ key: 'doc', type: 'object', content: { first: true }, metadata: { extension: 'md' } });

    await expect(repo.createObject({ key: 'doc', type: 'object', content: { second: true } }).run()).rejects
      .toBeInstanceOf(EntryAlreadyExistsError);
    const namespace = await root.getDirectoryHandle('contentia');
    await expect(namespace.getFileHandle('doc.json')).rejects.toThrow();
  });
});

describe('WebFsStorageRepository: concurrent writes', () => {
  it('ifEmpty: a child added after the folder was found stops the delete, and the child is kept', async () => {
    const root = new InMemoryWebFsDirectoryHandle();
    const repo = makeRepo(root);
    await repo.createFolder({ key: 'notes', type: 'folder' });
    const namespace = (await root.getDirectoryHandle('contentia')) as InMemoryWebFsDirectoryHandle;
    namespace.beforeRemoveEntry = async name => {
      if (name !== 'notes') return;
      namespace.beforeRemoveEntry = undefined;
      const notes = await namespace.getDirectoryHandle('notes');
      const writable = await (await notes.getFileHandle('late.json', { create: true })).createWritable();
      await writable.write('{"late":true}');
      await writable.close();
    };

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));

    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect((await repo.getObject('notes/late')).content).toEqual({ late: true });
  });
});

describe('WebFsStorageRepository: stored content that does not parse', () => {
  it('getObject fails with InvalidData', async () => {
    const root = new InMemoryWebFsDirectoryHandle();
    const namespace = await root.getDirectoryHandle('contentia', { create: true });
    const writable = await (await namespace.getFileHandle('broken.json', { create: true })).createWritable();
    await writable.write('{ not json');
    await writable.close();

    const error = await makeRepo(root).getObject('broken').run().then(() => undefined, (e: unknown) => e);
    expect((error as { code?: unknown }).code).toBe(InvalidData.CODE);
  });
});
