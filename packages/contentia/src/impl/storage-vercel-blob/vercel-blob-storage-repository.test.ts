import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  createVercelBlobFake,
  fakeVercelBlobDataSource,
  vercelBlobContractCase,
  type VercelBlobFake,
} from './testing/index.js';
import { VercelBlobStorageRepository } from './vercel-blob-storage-repository.js';

runStorageRepositoryContract(vercelBlobContractCase);

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 2000 };

let fake: VercelBlobFake;

const makeRepo = (basePath?: string, fetchImpl: typeof fetch = fake.fetch): VercelBlobStorageRepository =>
  new VercelBlobStorageRepository({
    dataSource: fakeVercelBlobDataSource(fake, fetchImpl),
    basePath,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'json',
  });

const create = (repo: VercelBlobStorageRepository, key: string, content: Record<string, unknown>) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: content as never }));

/** A `fetch` whose list requests answer `status` with `body`; everything else reaches the fake. */
const failingList = (status: number, body: unknown): typeof fetch => async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
  const isList = (init?.method ?? 'GET').toUpperCase() === 'GET' && url.searchParams.has('prefix');
  return isList ? new Response(JSON.stringify(body), { status }) : fake.fetch(input, init);
};

beforeEach(() => {
  fake = createVercelBlobFake();
});

describe('VercelBlobStorageRepository', () => {
  it('createObject + getObject round-trip', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/hello', { title: 'hi' });
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('json');

    // Stored at pathname `notes/hello.json` — extension flattened into pathname.
    expect([...fake.store.keys()]).toEqual(['notes/hello.json']);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ title: 'hi' });
  });

  it('createObject refuses to overwrite an existing key', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', { a: 1 });
    await expect(create(repo, 'notes/x', { a: 2 })).rejects.toThrow(/already exists/i);
  });

  it('createOrUpdateObject overwrites in place with a single PUT', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { a: 1 } as never }),
    );
    fake.calls.set('put', 0);
    await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { a: 2 } as never }),
    );
    expect(fake.calls.get('put')).toBe(1);
    expect([...fake.store.keys()]).toEqual(['notes/x.json']);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.content).toEqual({ a: 2 });
  });

  it('listAtomSummaries reconstructs subfolder grouping client-side', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/a', { v: 1 });
    await create(repo, 'notes/b', { v: 2 });
    await create(repo, 'notes/sub/c', { v: 3 });
    await create(repo, 'notes/sub/d', { v: 4 });

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('createFolder lays down a .keep marker; getFolder finds it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    expect([...fake.store.keys()]).toContain('empty-folder/.keep');
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty-folder'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder fails for a non-existent folder', async () => {
    await expect(ContentiaTask.runPromise(makeRepo().getFolder('nowhere'))).rejects.toThrow(NotFoundError);
  });

  it('resolveKey ignores subfolder entries under the same prefix', async () => {
    // The key `notes/foo` should NOT match an entry like `notes/foo/bar.json`.
    const repo = makeRepo();
    await create(repo, 'notes/foo/bar', { v: 1 });
    await expect(ContentiaTask.runPromise(repo.getObject('notes/foo'))).rejects.toThrow(NotFoundError);
  });

  it('basePath scopes every operation', async () => {
    const repo = makeRepo('tenant-a');
    await create(repo, 'notes/x', { v: 1 });
    expect([...fake.store.keys()]).toEqual(['tenant-a/notes/x.json']);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.key).toBe('notes/x');
  });
});

describe('VercelBlobStorageRepository uploads', () => {
  it('sends upload options as the SDK does: pathname in the query, options in x-* headers', async () => {
    await create(makeRepo(), 'notes/check', { v: 1 });
    const put = fake.lastPut!;
    expect(new URL(put.url).pathname).toBe('/');
    expect(new URL(put.url).searchParams.get('pathname')).toBe('notes/check.json');
    expect(new URL(put.url).searchParams.has('addRandomSuffix')).toBe(false);
    expect(put.headers).toMatchObject({
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '0',
      'x-vercel-blob-access': 'public',
      'x-content-type': 'application/json',
    });
    // No suffix was added: the blob sits at the key's own pathname.
    expect([...fake.store.keys()]).toEqual(['notes/check.json']);
  });

  it('updates allow the overwrite; creates do not', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', { v: 1 });
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { v: 2 } as never }));
    expect(fake.lastPut?.headers['x-allow-overwrite']).toBe('1');
    expect(updated.content).toEqual({ v: 2 });
  });

  it('a create that races another create fails with EntryAlreadyExistsError instead of overwriting', async () => {
    // The blob appears between the probe and the upload; the upload must not replace it.
    const racing: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') fake.seed('notes/x.json', '{"winner":true}');
      return fake.fetch(input, init);
    };
    await expect(create(makeRepo(undefined, racing), 'notes/x', { v: 1 })).rejects.toMatchObject({
      code: EntryAlreadyExistsError.CODE,
    });
    expect(fake.store.get('notes/x.json')?.body).toBe('{"winner":true}');
  });

  it('an update from a revisionId sends it as x-if-match', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', { v: 1 });
    await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'notes/x',
        content: { v: 2 } as never,
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );
    expect(fake.lastPut?.headers).toMatchObject({
      'x-if-match': created.metadata?.revisionId,
      'x-allow-overwrite': '1',
    });
  });

  it('an update that races another write fails with VersionMismatchError instead of overwriting', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', { v: 1 });
    // The other write lands after the update's listing saw the old ETag, just before its upload.
    const racing: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') fake.seed('notes/x.json', '{"winner":true}');
      return fake.fetch(input, init);
    };
    await expect(
      ContentiaTask.runPromise(
        makeRepo(undefined, racing).updateObject({
          key: 'notes/x',
          content: { v: 2 } as never,
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toMatchObject({ code: VersionMismatchError.CODE });
    expect(fake.store.get('notes/x.json')?.body).toBe('{"winner":true}');
  });

  it('an update without a revisionId overwrites unconditionally', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', { v: 1 });
    fake.seed('notes/x.json', '{"v":"other"}');
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { v: 2 } as never }));
    expect(fake.lastPut?.headers['x-if-match']).toBeUndefined();
    expect(updated.content).toEqual({ v: 2 });
  });
});

describe('VercelBlobStorageRepository write preconditions', () => {
  it('declares ifAbsent and ifVersion enforced and ifEmpty best-effort', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'best-effort' });
  });

  it('declares ifAbsent best-effort with more than one extension, since a key then has several pathnames', async () => {
    const repo = new VercelBlobStorageRepository({
      dataSource: fakeVercelBlobDataSource(fake),
      serializerRegistry: { ...serializerRegistry, txt: serializerRegistry.json } as never,
      defaultFileExtension: 'json',
    });
    const { writePreconditions } = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(writePreconditions.ifAbsent).toBe('best-effort');
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    fake.seed('notes/broken.json', '{not json');
    await expect(ContentiaTask.runPromise(makeRepo().getObject('notes/broken'))).rejects.toMatchObject({
      code: InvalidData.CODE,
    });
  });
});

describe('VercelBlobStorageRepository metadata', () => {
  it('revisionId is the blob ETag, which changes on overwrite while the URL does not', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', { v: 1 });
    expect(created.metadata?.revisionId).toBe(fake.store.get('notes/x.json')?.etag);
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { v: 2 } as never }));
    expect(updated.metadata?.revisionId).toBe(fake.store.get('notes/x.json')?.etag);
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect(updated.updatedAt).toBe(fake.store.get('notes/x.json')?.uploadedAt);
  });
});

describe('VercelBlobStorageRepository failed probes', () => {
  it('reports a failed listing as that error, not as a missing key', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', { v: 1 });
    const broken = makeRepo(undefined, failingList(503, { error: { code: 'service_unavailable', message: 'down' } }));
    await expect(ContentiaTask.runPromise(broken.getObject('notes/x'))).rejects.toThrow(ServiceUnavailableError);
    await expect(ContentiaTask.runPromise(broken.getAtom('notes/x'))).rejects.toThrow(ServiceUnavailableError);
    const removed = await ContentiaStream.runPromiseCollect(broken.removeAtoms(['notes/x']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect(fake.store.has('notes/x.json')).toBe(true);
  });

  it('createObject does not upload when the existence probe fails', async () => {
    const broken = makeRepo(undefined, failingList(503, { error: { code: 'service_unavailable', message: 'down' } }));
    await expect(create(broken, 'notes/x', { v: 1 })).rejects.toThrow(ServiceUnavailableError);
    expect(fake.calls.get('put')).toBeUndefined();
  });

  it('a store that does not exist is a configuration error, not a missing object', async () => {
    const broken = makeRepo(undefined, failingList(404, { error: { code: 'store_not_found', message: 'gone' } }));
    await expect(ContentiaTask.runPromise(broken.getObject('notes/x'))).rejects.toThrow(InternalError);
  });
});

describe('VercelBlobStorageRepository removeAtoms', () => {
  it('ships a single POST /delete for N keys', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) await create(repo, `notes/${k}`, { v: k });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(fake.calls.get('delete')).toBe(1);
    expect(fake.store.size).toBe(0);
  });

  it('reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/a', { v: 'a' });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removes an empty folder (its `.keep`) and refuses a non-empty one with ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await create(repo, 'full/a', { v: 1 });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(fake.store.has('empty/.keep')).toBe(false);
    expect(fake.store.has('full/a.json')).toBe(true);
  });
});

describe('VercelBlobStorageRepository listings', () => {
  it('pages through more than 1000 blobs in a folder', async () => {
    for (let i = 0; i <= 1000; i++) fake.seed(`notes/${String(i).padStart(4, '0')}.json`, '{}');
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(collected.done.total).toBe(1001);
  });

  it('finds a key whose blob sorts after 1000 dotted siblings', async () => {
    // Every `notes/a.<n>x/…` pathname sorts before `notes/a.json`.
    for (let i = 0; i < 1001; i++) fake.seed(`notes/a.${String(i).padStart(4, '0')}x/inner.json`, '{}');
    fake.seed('notes/a.json', '{"mine":true}');
    const fetched = await ContentiaTask.runPromise(makeRepo().getObject('notes/a'));
    expect(fetched.content).toEqual({ mine: true });
  });
});
