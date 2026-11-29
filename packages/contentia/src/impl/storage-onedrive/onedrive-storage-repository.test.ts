import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { OneDriveDataSource } from './onedrive-datasource.js';
import { OneDriveStorageRepository } from './onedrive-storage-repository.js';
import { API, createMockOneDrive, type MockOneDriveOptions, oneDriveContractCase, TOKEN } from './testing/index.js';

runStorageRepositoryContract(oneDriveContractCase);

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 100 };

let mock: ReturnType<typeof createMockOneDrive>;

const makeRepo = (
  options: { basePath?: string, drivePath?: string, fetch?: typeof fetch } = {},
): OneDriveStorageRepository =>
  new OneDriveStorageRepository({
    dataSource: new OneDriveDataSource({
      auth: { accessToken: TOKEN },
      apiUrl: API,
      drivePath: options.drivePath,
      fetch: options.fetch ?? mock.fetch,
    }),
    basePath: options.basePath,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const useDrive = (options: MockOneDriveOptions): void => {
  mock = createMockOneDrive(options);
};

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

beforeEach(() => {
  mock = createMockOneDrive();
});

describe('OneDriveStorageRepository', () => {
  it('createObject + getObject round-trip', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // eTag surfaces as revisionId.
    expect(created.metadata?.revisionId).toBe(mock.items.get('notes/hello.md')?.eTag);
    expect(mock.items.get('notes/hello.md')?.content).toBe('hi');

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('reads content via the pre-signed @microsoft.graph.downloadUrl, after one $batch probe', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    mock.counts.batch = 0;
    mock.counts.cdnGet = 0;
    await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(mock.counts.batch).toBe(1);
    expect(mock.counts.cdnGet).toBe(1);
  });

  it('createObject creates the folders above a nested key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c/leaf', content: { body: 'x' } }));
    for (const folder of ['a', 'a/b', 'a/b/c']) expect(mock.items.get(folder)?.type).toBe('folder');
    expect(mock.items.get('a/b/c/leaf.md')?.type).toBe('file');
  });

  it('createFolder creates the folders above it, and is idempotent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y/z' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y/z' }));
    expect([...mock.items.keys()].sort()).toEqual(['x', 'x/y', 'x/y/z']);
    // No `.keep` placeholder — OneDrive supports empty folders natively.
    expect(mock.items.has('x/y/z/.keep')).toBe(false);
  });

  it('createObject uses conflictBehavior=fail; duplicates surface as EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  /** A fetch that runs `before` ahead of the first content upload: another writer landing after our probe. */
  const beforeFirstUpload = (before: () => void): typeof fetch => {
    let fired = false;
    return async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (!fired && init?.method === 'PUT' && url.includes(':/content')) {
        fired = true;
        before();
      }
      return mock.fetch(input, init);
    };
  };

  const theirFile = (path: string, content: string): void => {
    const now = new Date().toISOString();
    const slash = path.lastIndexOf('/');
    mock.items.set(path, {
      id: 'theirs',
      name: path.slice(slash + 1),
      path,
      type: 'file',
      content,
      parentPath: path.slice(0, slash),
      createdDateTime: now,
      lastModifiedDateTime: now,
      eTag: '"{theirs}"',
    });
  };

  const jsonOnlyRepo = (fetchImpl: typeof fetch): OneDriveStorageRepository =>
    new OneDriveStorageRepository({
      dataSource: new OneDriveDataSource({ auth: { accessToken: TOKEN }, apiUrl: API, fetch: fetchImpl }),
      serializerRegistry: { json: serializerRegistry.json } as never,
      defaultFileExtension: 'json',
    });

  it('ifAbsent is enforced with one registered extension, best-effort with more', async () => {
    expect((await jsonOnlyRepo(mock.fetch).getCapabilities()).writePreconditions).toMatchObject({
      ifAbsent: 'enforced',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
    expect((await makeRepo().getCapabilities()).writePreconditions.ifAbsent).toBe('best-effort');
  });

  it('createObject that loses the race for the file name fails with EntryAlreadyExistsError and keeps theirs', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'notes' }));
    const repo = jsonOnlyRepo(beforeFirstUpload(() => theirFile('notes/x.json', '{"theirs":true}')));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { ours: true } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.items.get('notes/x.json')?.content).toBe('{"theirs":true}');
  });

  it('a racing create under another extension is not caught, which is why ifAbsent is best-effort then', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'notes' }));
    const repo = makeRepo({ fetch: beforeFirstUpload(() => theirFile('notes/x.json', '{"theirs":true}')) });
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } }));
    expect(mock.items.has('notes/x.json')).toBe(true);
    expect(mock.items.has('notes/x.md')).toBe(true);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    mock.items.get('notes/x.json')!.content = '{not json';
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const v2 = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(v2.metadata?.revisionId).not.toBe(v1.metadata?.revisionId);
    const error = await failureOf(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'notes/x',
          content: { body: 'c' },
          metadata: { revisionId: v1.metadata?.revisionId },
        }),
      ),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.items.get('notes/x.md')?.content).toBe('b');
  });

  it('a failing probe propagates instead of reading as "not found"', async () => {
    const failing: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.endsWith('/$batch')) {
        const body = JSON.parse(init!.body as string) as { requests: Array<{ id: string }> };
        return Response.json({
          responses: body.requests.map(r => ({
            id: r.id,
            status: 503,
            body: { error: { code: 'serviceNotAvailable' } },
          })),
        });
      }
      return mock.fetch(input, init);
    };
    const repo = makeRepo({ fetch: failing });
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(await failureOf(ContentiaTask.runPromise(repo.getAtom('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    const createError = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    );
    expect(createError).toBeInstanceOf(ServiceUnavailableError);
    expect(mock.counts.put).toBe(0);
    const removed = await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x'])));
    expect(removed).toBeInstanceOf(ServiceUnavailableError);
  });

  it('drivePath is used by the $batch lookups and deletes', async () => {
    useDrive({ drivePath: '/drives/drive-123' });
    const repo = makeRepo({ drivePath: '/drives/drive-123' });
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/a'));
    expect(fetched.content).toEqual({ body: 'a' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.items.has('notes/a.md')).toBe(false);
    const urls = mock.batchBodies.flatMap(b => b.requests.map(r => r.url));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every(u => u.startsWith('/drives/drive-123/root:/'))).toBe(true);
  });

  it('removeAtoms ships the DELETEs as ONE $batch request', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    mock.counts.batch = 0;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // One resolve $batch per key, then one $batch holding every DELETE.
    expect(mock.counts.batch).toBe(4);
    const deletes = mock.batchBodies.at(-1)!.requests;
    expect(deletes.map(r => [r.method, r.url])).toEqual([
      ['DELETE', '/me/drive/root:/notes/a.md:'],
      ['DELETE', '/me/drive/root:/notes/b.md:'],
      ['DELETE', '/me/drive/root:/notes/c.md:'],
    ]);
    expect([...mock.items.keys()]).toEqual(['notes']);
  });

  it('removeAtoms reports missing keys as skipped without aborting', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms DELETEs an empty OneDrive folder and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(mock.items.has('empty-folder')).toBe(false);
  });

  it('removeAtoms refuses a non-empty OneDrive folder with a recoverable ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.items.has('notes/doc.md')).toBe(true);
  });

  it('listAtomSummaries uses native server-side hierarchy', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('listings follow @odata.nextLink to the last page', async () => {
    useDrive({ pageSize: 2 });
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c', 'd', 'e']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    const summaries = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(summaries.data.map(s => s.key)).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d', 'notes/e']);
    expect(summaries.done.total).toBe(5);
  });

  it('listing a missing folder completes empty with a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtoms('nowhere', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.done.total).toBe(0);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('getFolder and getAtom fail with NotFoundError for a missing path', async () => {
    const repo = makeRepo();
    expect(await failureOf(ContentiaTask.runPromise(repo.getFolder('nowhere')))).toBeInstanceOf(NotFoundError);
    expect(await failureOf(ContentiaTask.runPromise(repo.getAtom('nowhere')))).toBeInstanceOf(NotFoundError);
  });

  it('basePath scopes every operation, and is created on first write', async () => {
    const repo = makeRepo({ basePath: 'cms' });
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    expect(mock.items.get('cms')?.type).toBe('folder');
    expect(mock.items.has('cms/notes/x.md')).toBe(true);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.key).toBe('notes/x');
    const root = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', { depth: 1, pagination: PAGE }));
    expect(root.data.map(s => s.key)).toEqual(['notes']);
  });
});
