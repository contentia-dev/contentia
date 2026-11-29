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

import { EtcdDataSource, prefixRangeEnd } from './etcd-datasource.js';
import { EtcdStorageRepository } from './etcd-storage-repository.js';
import { b64decode, createMockEtcd, ETCD_TEST_URL, etcdContractCase, type MockEtcd } from './testing/index.js';

runStorageRepositoryContract(etcdContractCase);

const API = ETCD_TEST_URL;

let mock: MockEtcd;
let store: MockEtcd['store'];

const mockFetch: typeof fetch = (input, init) => mock.fetch(input, init);

// ---------------------------------------------------------------------------
// Minimal test serializer registry.
// ---------------------------------------------------------------------------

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

/** The error a promise rejects with; fails the test when it resolves. */
const failureOf = async (promise: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

/** A stored file value, as the repository writes it. */
const fileValue = (extension: string, content: string): string =>
  JSON.stringify({ type: 'file', extension, content, createdAt: 'x', updatedAt: 'x' });

const makeRepo = (basePath?: string, fetchImpl: typeof fetch = mockFetch): EtcdStorageRepository => {
  const ds = new EtcdDataSource({ url: API, fetch: fetchImpl });
  return new EtcdStorageRepository({
    dataSource: ds,
    basePath,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });
};

beforeEach(() => {
  mock = createMockEtcd();
  store = mock.store;
});

describe('prefixRangeEnd helper', () => {
  it('computes the next-prefix half of an etcd range', () => {
    // The canonical etcd prefix-scan idiom: increment last byte.
    expect(prefixRangeEnd('/notes/')).toBe('/notes0');
    expect(prefixRangeEnd('/abc')).toBe('/abd');
    expect(prefixRangeEnd('a')).toBe('b');
    // Empty prefix → null terminator means "scan everything".
    expect(prefixRangeEnd('')).toBe('\0');
  });
});

describe('EtcdStorageRepository', () => {
  it('createObject + getObject round-trip writes under /f/ with JSON value', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // mod_revision surfaces as revisionId.
    expect(created.metadata?.revisionId).toMatch(/^\d+$/);

    // The etcd key is the namespaced file path with extension.
    expect([...store.keys()]).toEqual(['/f/notes/hello.md']);
    const stored = JSON.parse(store.get('/f/notes/hello.md')!.value);
    expect(stored).toMatchObject({ type: 'file', extension: 'md', content: 'hi' });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject uses a CAS Txn — duplicate creates lose the compare', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('ifAbsent race: a create of the same key with another extension, committed first, fails ours', async () => {
    const repo = makeRepo();
    mock.raceBeforeWrite(etcd => etcd.put('/f/notes/x.json', fileValue('json', '{"theirs":true}')));
    expect(
      await failureOf(ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } }),
      )),
    ).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...store.keys()]).toEqual(['/f/notes/x.json']);
  });

  it('updateObject with the current revisionId puts through a Txn that compares mod_revision', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'notes/x',
        content: { body: 'b' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'b' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
    expect(mock.calls.put).toBe(0);
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(
      await failureOf(ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
      )),
    ).toBeInstanceOf(VersionMismatchError);
    expect(JSON.parse(store.get('/f/notes/x.md')!.value)).toMatchObject({ content: 'b' });
  });

  it('ifVersion race: an update committed between the read and our Txn fails ours', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    mock.raceBeforeWrite(etcd => etcd.put('/f/notes/x.md', fileValue('md', 'theirs')));
    expect(
      await failureOf(ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: created.metadata }),
      )),
    ).toBeInstanceOf(VersionMismatchError);
    expect(JSON.parse(store.get('/f/notes/x.md')!.value)).toMatchObject({ content: 'theirs' });
  });

  it('updateObject of an object deleted since the read fails with NotFoundError and writes nothing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    mock.raceBeforeWrite(etcd => etcd.remove('/f/notes/x.md'));
    expect(
      await failureOf(ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'ours' } }))),
    ).toBeInstanceOf(NotFoundError);
    expect(store.size).toBe(0);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    store.set('/f/notes/x.json', {
      key: '/f/notes/x.json',
      value: fileValue('json', '{not json'),
      createRevision: '1',
      modRevision: '1',
      version: '1',
    });
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('values cross the wire base64-encoded', async () => {
    // Sniff the put body to confirm both key and value are base64.
    let sniffedPutKey = '';
    let sniffedPutValue = '';
    const sniff: typeof fetch = async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : (input as URL).toString()).pathname;
      if (path === '/v3/kv/txn') {
        // CreateObject uses txn — peek at the success.requestPut.
        const body = JSON.parse(init?.body as string);
        if (body.success?.[0]?.requestPut) {
          sniffedPutKey = body.success[0].requestPut.key;
          sniffedPutValue = body.success[0].requestPut.value;
        }
      }
      return mockFetch(input, init);
    };
    const repo = makeRepo(undefined, sniff);
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    // Key is base64('/f/notes/hello.md'); value is base64 of the JSON-encoded stored atom.
    expect(b64decode(sniffedPutKey)).toBe('/f/notes/hello.md');
    expect(b64decode(sniffedPutValue)).toContain('"type":"file"');
  });

  it('removeAtoms ships as ONE Txn with N requestDeleteRange ops', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }

    // Capture the Txn body.
    let lastTxnBody: { compare?: unknown[], success?: unknown[] } | null = null;
    const sniff: typeof fetch = async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : (input as URL).toString()).pathname;
      if (path === '/v3/kv/txn') {
        lastTxnBody = JSON.parse(init?.body as string);
      }
      return mockFetch(input, init);
    };
    const sniffRepo = makeRepo(undefined, sniff);

    mock.calls.txn = 0;
    mock.calls.deleteRange = 0;

    const removed = await ContentiaStream.runPromiseCollect(
      sniffRepo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });

    // Exactly one Txn — and its success array contains 3 delete ops.
    // (No /v3/kv/deleterange calls fired; everything went through Txn.)
    expect(mock.calls.txn).toBe(1);
    expect(mock.calls.deleteRange).toBe(0);
    expect(lastTxnBody!.success).toHaveLength(3);
    expect(
      (lastTxnBody!.success as Array<Record<string, unknown>>).every(op => 'requestDeleteRange' in op),
    ).toBe(true);
    expect(store.size).toBe(0);
  });

  it('removeAtoms reports missing keys as skipped without aborting the Txn', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors.length).toBe(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty etcd folder (/d/ key) and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    // /d/empty-folder must be in the store.
    const folderEtcdKey = [...store.keys()].find(k => k.includes('/d/empty-folder'));
    expect(folderEtcdKey).toBeDefined();

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(store.has(folderEtcdKey!)).toBe(false);
  });

  it('removeAtoms emits ForbiddenError for a non-empty etcd folder (has file children)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // /d/notes key must still exist.
    const folderEtcdKey = [...store.keys()].find(k => k.includes('/d/notes'));
    expect(folderEtcdKey).toBeDefined();
    expect(store.has(folderEtcdKey!)).toBe(true);
  });

  it('ifEmpty race: a file committed into the folder after the lookup keeps the folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    mock.raceBeforeWrite(etcd => etcd.put('/f/notes/late.md', fileValue('md', 'theirs')));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(store.has('/d/notes')).toBe(true);
    expect(store.has('/f/notes/late.md')).toBe(true);
  });

  it('removeAtoms emits ForbiddenError for a non-empty etcd folder (has sub-folder children)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('listAtomSummaries reconstructs subfolder grouping from etcd range tails', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/sub/c', content: { body: 'c' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/empty' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
      'notes/empty': 'folder-summary',
    });
  });

  it('listing uses the prefix-range idiom (range_end = increment last byte)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));

    // Capture range bodies.
    const rangeBodies: Array<{ key: string, rangeEnd?: string }> = [];
    const sniff: typeof fetch = async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : (input as URL).toString()).pathname;
      if (path === '/v3/kv/range') {
        const body = JSON.parse(init?.body as string);
        rangeBodies.push({
          key: b64decode(body.key),
          rangeEnd: body.rangeEnd ? b64decode(body.rangeEnd) : undefined,
        });
      }
      return mockFetch(input, init);
    };
    const sniffRepo = makeRepo(undefined, sniff);

    await ContentiaStream.runPromiseCollect(
      sniffRepo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );

    // listAtomSummaries fires two prefix scans (one /d/, one /f/) — both
    // must use `range_end = key + 1` (i.e. `/` → `0`).
    const fileScan = rangeBodies.find(b => b.key === '/f/notes/');
    expect(fileScan).toBeDefined();
    expect(fileScan!.rangeEnd).toBe('/f/notes0');
    const folderScan = rangeBodies.find(b => b.key === '/d/notes/');
    expect(folderScan).toBeDefined();
    expect(folderScan!.rangeEnd).toBe('/d/notes0');
  });

  it('createFolder creates an explicit /d/ entry; getFolder finds it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect([...store.keys()]).toContain('/d/empty');
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder recognises a folder via descendants (implicit)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    );
    const folder = await ContentiaTask.runPromise(repo.getFolder('notes'));
    expect(folder.type).toBe('folder');
  });

  it('basePath scopes every etcd key', async () => {
    const repo = makeRepo('site-a');
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    );
    expect([...store.keys()]).toEqual(['/site-a/f/notes/x.md']);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.key).toBe('notes/x');
  });
});

describe('EtcdStorageRepository lookup failures', () => {
  /** Fail every range request with `status`; other endpoints pass through. */
  const failingRanges = (status: number): typeof fetch => async (input, init) => {
    const path = new URL(typeof input === 'string' ? input : (input as URL).toString()).pathname;
    if (path === '/v3/kv/range') return new Response('{"error":"boom"}', { status });
    return mockFetch(input, init);
  };

  it('getObject surfaces a failed lookup as the mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const error = await ContentiaTask.runPromise(makeRepo(undefined, failingRanges(503)).getObject('notes/a'))
      .catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getAtom surfaces a failed lookup as the mapped error, not NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo(undefined, failingRanges(503)).getAtom('notes/a'))
      .catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not write when the existence probe fails', async () => {
    const error = await ContentiaTask.runPromise(
      makeRepo(undefined, failingRanges(503)).createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(store.size).toBe(0);
  });

  it('removeAtoms reports a failed lookup as that error, not as a missing key', async () => {
    const removed = await ContentiaStream.runPromiseCollect(
      makeRepo(undefined, failingRanges(503)).removeAtoms(['notes/a']),
    );
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
  });

  it('a gateway body that is not JSON fails the call instead of throwing', async () => {
    const notJson: typeof fetch = async () => new Response('<html>proxy</html>', { status: 200 });
    const error = await ContentiaTask.runPromise(makeRepo(undefined, notJson).getObject('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(InternalError);
  });
});

describe('EtcdStorageRepository implicit folders', () => {
  it('getFolder finds a folder that only holds folder markers', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));
    const folder = await ContentiaTask.runPromise(repo.getFolder('parent'));
    expect(folder.key).toBe('parent');
  });
});
