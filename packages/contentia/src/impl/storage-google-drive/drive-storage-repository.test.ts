import { ContentiaStream, ContentiaTask, InvalidData, NotFoundError, VersionMismatchError } from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FOLDER_MIME_TYPE } from './drive-datasource.js';
import { GoogleDriveStorageRepository } from './drive-storage-repository.js';
import { createMockDrive, googleDriveContractCase, ROOT_ID } from './testing/index.js';

runStorageRepositoryContract(googleDriveContractCase);

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let drive: ReturnType<typeof createMockDrive>;

beforeEach(() => {
  drive = createMockDrive();
});
afterEach(() => {
  drive.files.clear();
});

const makeRepo = () =>
  new GoogleDriveStorageRepository({
    auth: { accessToken: 'ya29.fake' },
    fetch: drive.fetch,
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

const seedFolder = (name: string, parentId = ROOT_ID): string => {
  const id = drive.newId();
  drive.files.set(id, {
    id,
    name,
    mimeType: FOLDER_MIME_TYPE,
    parents: [parentId],
    content: '',
    createdTime: new Date('2026-05-01').toISOString(),
    modifiedTime: new Date('2026-05-01').toISOString(),
    version: '1',
  });
  return id;
};

const seedFile = (name: string, content: string, parentId = ROOT_ID, mimeType = 'text/markdown'): string => {
  const id = drive.newId();
  drive.files.set(id, {
    id,
    name,
    mimeType,
    parents: [parentId],
    content,
    createdTime: new Date('2026-05-01').toISOString(),
    modifiedTime: new Date('2026-05-01').toISOString(),
    version: '1',
  });
  return id;
};

// ---------------------------------------------------------------------------
// Tests — mirror the contract assertions from the other StorageRepositories.
// ---------------------------------------------------------------------------

describe('GoogleDriveStorageRepository listing', () => {
  it('lists files at the root with extensions stripped', async () => {
    seedFile('1.md', 'a');
    seedFile('2.md', 'b');
    seedFile('10.md', 'c');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('returns folders as folder-summary entries', async () => {
    seedFolder('notes');
    seedFile('top.md', 'x');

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

describe('GoogleDriveStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    const stored = [...drive.files.values()].find(f => f.name === 'hello.md');
    expect(stored?.content).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect([...drive.files.values()].find(f => f.name === 'hello.md')).toBeUndefined();
  });

  it('createObject auto-creates real Drive folders for deep keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    const stored = [...drive.files.values()];
    const folderA = stored.find(f => f.name === 'a' && f.mimeType === FOLDER_MIME_TYPE);
    const folderB = stored.find(f => f.name === 'b' && f.mimeType === FOLDER_MIME_TYPE);
    const fileC = stored.find(f => f.name === 'c.md');

    expect(folderA).toBeTruthy();
    expect(folderB?.parents).toContain(folderA!.id);
    expect(fileC?.parents).toContain(folderB!.id);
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

  it('createFolder creates a real Drive folder (no .keep placeholders)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));

    const folder = [...drive.files.values()].find(f => f.name === 'notes' && f.mimeType === FOLDER_MIME_TYPE);
    expect(folder).toBeTruthy();
    // No `.keep` placeholder should have been written.
    expect([...drive.files.values()].some(f => f.name === '.keep')).toBe(false);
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
    expect([...drive.files.values()].some(f => f.name === 'notes')).toBe(true);
  });
});

describe('GoogleDriveStorageRepository concurrent writes', () => {
  it('declares every write precondition best-effort', async () => {
    expect((await makeRepo().getCapabilities()).writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'b' } }));
    const error = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'c' }, metadata: { revisionId: v1.metadata?.revisionId } }),
    ).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect([...drive.files.values()].find(f => f.name === 'hello.md')?.content).toBe('b');
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    seedFile('data.json', '{not json', ROOT_ID, 'application/json');
    const error = await ContentiaTask.runPromise(makeRepo().getObject('data')).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});

describe('GoogleDriveStorageRepository token refresh', () => {
  it('calls tokenProvider before every request, picking up refreshed tokens', async () => {
    let callCount = 0;
    const tokenProvider = () => {
      callCount += 1;
      return `token-${callCount}`;
    };
    const repo = new GoogleDriveStorageRepository({
      auth: { tokenProvider },
      fetch: drive.fetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );

    // The repository made multiple Drive calls — tokenProvider should have been called for each.
    expect(callCount).toBeGreaterThan(1);
  });
});
