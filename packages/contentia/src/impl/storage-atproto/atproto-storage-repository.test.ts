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

import { atprotoContractCase, createMockPds, PDS_URL, REPO, TOKEN } from './testing/index.js';

import { type ApplyWritesAction, AtprotoDataSource, pathToRkey, rkeyToPath } from './atproto-datasource.js';
import { AtprotoStorageRepository } from './atproto-storage-repository.js';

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

const PAGE = { offset: 0, limit: 1000 };

let mock: ReturnType<typeof createMockPds>;

const makeRepo = (fetchImpl: typeof fetch = mock.fetch): AtprotoStorageRepository =>
  new AtprotoStorageRepository({
    dataSource: new AtprotoDataSource({ auth: { accessJwt: TOKEN }, repo: REPO, pdsUrl: PDS_URL, fetch: fetchImpl }),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

/** A fetch that runs `before` ahead of the first request matching `xrpc`. */
const interceptOnce = (xrpc: string, before: () => void): typeof fetch => {
  let fired = false;
  return async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!fired && url.includes(`/xrpc/com.atproto.repo.${xrpc}`)) {
      fired = true;
      before();
    }
    return mock.fetch(input, init);
  };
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
  mock = createMockPds();
});

describe('pathToRkey / rkeyToPath', () => {
  it('round-trips slashes through `:` and back', () => {
    expect(pathToRkey('notes/hello')).toBe('notes:hello');
    expect(pathToRkey('a/b/c')).toBe('a:b:c');
    expect(pathToRkey('/with-leading')).toBe('with-leading');
    expect(rkeyToPath('notes:hello')).toBe('notes/hello');
    expect(rkeyToPath('a:b:c')).toBe('a/b/c');
  });
});

describe('AtprotoStorageRepository', () => {
  it('createObject writes a record with $type, path, parent, name, extension', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // CID surfaces as revisionId.
    expect(created.metadata?.revisionId).toMatch(/^bafyrei/);

    const stored = mock.records.get('dev.contentia.file/notes:hello');
    expect(stored?.value).toMatchObject({
      $type: 'dev.contentia.file',
      path: 'notes/hello',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
    });
    expect(stored?.uri).toBe(`at://${REPO}/dev.contentia.file/notes:hello`);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('CID changes on every update (content-addressable revisionId)', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const v2 = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(v1.metadata?.revisionId).not.toBe(v2.metadata?.revisionId);
  });

  it('createObject rejects a key that already exists', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  /** Another writer's file record at `notes/x`, as it would land between our probe and our write. */
  const theirFile = (extension: string): void => {
    mock.records.set('dev.contentia.file/notes:x', {
      uri: `at://${REPO}/dev.contentia.file/notes:x`,
      cid: 'bafyreitheirs',
      collection: 'dev.contentia.file',
      rkey: 'notes:x',
      value: { $type: 'dev.contentia.file', path: 'notes/x', parent: 'notes', name: 'x', extension, content: 'theirs' },
    });
  };

  it('createObject that loses the race for the rkey fails with EntryAlreadyExistsError', async () => {
    const repo = makeRepo(interceptOnce('putRecord', () => theirFile('md')));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.records.get('dev.contentia.file/notes:x')?.value['content']).toBe('theirs');
  });

  it('createObject loses the race to a create under another extension too: the rkey has none', async () => {
    const repo = makeRepo(interceptOnce('putRecord', () => theirFile('json')));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...mock.records.keys()].filter(k => k.startsWith('dev.contentia.file/'))).toEqual([
      'dev.contentia.file/notes:x',
    ]);
    expect(mock.records.get('dev.contentia.file/notes:x')?.value['extension']).toBe('json');
  });

  it('updateObject sends the CID it read as swapRecord', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    const put = mock.requests.filter(r => r.xrpc === 'com.atproto.repo.putRecord').at(-1);
    expect(put?.body?.['swapRecord']).toBe(created.metadata?.revisionId);
  });

  it('updateObject that loses the swapRecord race fails with VersionMismatchError and keeps theirs', async () => {
    const created = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // A concurrent writer changes the record after our read, before our put.
    const repo = makeRepo(interceptOnce('putRecord', () => theirFile('md')));
    const error = await failureOf(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: created.metadata }),
      ),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.records.get('dev.contentia.file/notes:x')?.value['content']).toBe('theirs');
  });

  it('removeAtoms that loses the race to a new child keeps the folder and reports it non-empty', async () => {
    const repo0 = makeRepo();
    await ContentiaTask.runPromise(repo0.createFolder({ type: 'folder', key: 'drafts' }));
    // Another writer adds a file under the folder after the emptiness check.
    const repo = makeRepo(interceptOnce('applyWrites', () => {
      mock.records.set('dev.contentia.file/drafts:late', {
        uri: `at://${REPO}/dev.contentia.file/drafts:late`,
        cid: 'bafyreilate',
        collection: 'dev.contentia.file',
        rkey: 'drafts:late',
        value: { $type: 'dev.contentia.file', path: 'drafts/late', parent: 'drafts', name: 'late', extension: 'md' },
      });
    }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['drafts']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(mock.records.has('dev.contentia.folder/drafts')).toBe(true);
    expect(mock.records.has('dev.contentia.file/drafts:late')).toBe(true);
    // The first batch carried swapCommit and was refused; the retry saw the child.
    expect(mock.count('applyWrites')).toBe(1);
  });

  it('removeAtoms gives up with VersionMismatchError when the repo changes before every attempt', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'drafts' }));
    const busy: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/xrpc/com.atproto.repo.applyWrites')) {
        mock.records.set('dev.contentia.folder/elsewhere', {
          uri: `at://${REPO}/dev.contentia.folder/elsewhere`,
          cid: `bafyrei${mock.records.rev}`,
          collection: 'dev.contentia.folder',
          rkey: 'elsewhere',
          value: { $type: 'dev.contentia.folder', path: 'elsewhere', parent: '', name: 'elsewhere' },
        });
      }
      return mock.fetch(input, init);
    };
    const error = await failureOf(ContentiaStream.runPromiseCollect(makeRepo(busy).removeAtoms(['drafts'])));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.count('applyWrites')).toBe(3);
    expect(mock.records.has('dev.contentia.folder/drafts')).toBe(true);
  });

  it('removeAtoms of files only sends no swapCommit', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    const batch = mock.requests.find(r => r.xrpc === 'com.atproto.repo.applyWrites')!;
    expect(batch.body).not.toHaveProperty('swapCommit');
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    const record = mock.records.get('dev.contentia.file/notes:x')!;
    mock.records.set('dev.contentia.file/notes:x', { ...record, value: { ...record.value, content: '{not json' } });
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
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
    expect(mock.records.get('dev.contentia.file/notes:x')?.value['content']).toBe('b');
  });

  it('a failing getRecord probe propagates instead of reading as "not found"', async () => {
    const failing: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/xrpc/com.atproto.repo.getRecord')) return new Response('bad gateway', { status: 502 });
      return mock.fetch(input, init);
    };
    const repo = makeRepo(failing);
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
    // createObject never wrote anything.
    expect(mock.count('putRecord') + mock.count('createRecord')).toBe(0);
  });

  it('removeAtoms ships as ONE applyWrites call with N #delete actions', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(mock.count('applyWrites')).toBe(1);
    const writes = mock.requests.find(r => r.xrpc === 'com.atproto.repo.applyWrites')!
      .body!['writes'] as ApplyWritesAction[];
    expect(writes.every(w => w.$type === 'com.atproto.repo.applyWrites#delete' && !('value' in w))).toBe(true);
    expect([...mock.records.values()].filter(r => r.collection === 'dev.contentia.file')).toHaveLength(0);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty folder record', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    expect(mock.records.has('dev.contentia.folder/empty-folder')).toBe(true);

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(mock.records.has('dev.contentia.folder/empty-folder')).toBe(false);
  });

  it('removeAtoms refuses a folder that holds a file', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'non-empty' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'non-empty/child', content: { body: 'data' } }),
    );
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['non-empty']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors).toHaveLength(1);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.records.has('dev.contentia.folder/non-empty')).toBe(true);
  });

  it('removeAtoms refuses a folder that holds only a sub-folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.records.has('dev.contentia.folder/parent')).toBe(true);
  });

  it('removeAtoms handles mixed file/empty-folder/non-empty-folder/missing in one call', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'file-to-delete', content: { body: 'x' } }),
    );
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-dir' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'busy-dir' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'busy-dir/child', content: { body: 'y' } }),
    );

    const result = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['file-to-delete', 'empty-dir', 'busy-dir', 'ghost']),
    );
    expect(result.done).toEqual({ removed: 2, skipped: 2 });
    expect([...result.data].sort()).toEqual(['empty-dir', 'file-to-delete']);
    expect(result.recoverableErrors.some(e => e instanceof ForbiddenError)).toBe(true);
    expect(result.recoverableErrors.some(e => e instanceof NotFoundError)).toBe(true);
  });

  it('listAtomSummaries reconstructs the hierarchy from record paths', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/sub/c', content: { body: 'c' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/empty' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/only/deep' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
      'notes/empty': 'folder-summary',
      'notes/only': 'folder-summary',
    });
  });

  it('listings follow the listRecords cursor past the 100-record page', async () => {
    for (let i = 0; i < 130; i += 1) {
      const key = `bulk/${String(i).padStart(3, '0')}`;
      mock.records.set(`dev.contentia.file/${pathToRkey(key)}`, {
        uri: `at://${REPO}/dev.contentia.file/${pathToRkey(key)}`,
        cid: `bafyreibulk${i}`,
        collection: 'dev.contentia.file',
        rkey: pathToRkey(key),
        value: {
          $type: 'dev.contentia.file',
          path: key,
          parent: 'bulk',
          name: key.slice('bulk/'.length),
          extension: 'md',
          content: `body ${i}`,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
      });
    }
    const repo = makeRepo();

    const summaries = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('bulk', { depth: 1, pagination: PAGE }),
    );
    expect(summaries.data).toHaveLength(130);
    expect(summaries.done.total).toBe(130);

    const atoms = await ContentiaStream.runPromiseCollect(repo.listAtoms('bulk', { depth: 1, pagination: PAGE }));
    expect(atoms.data).toHaveLength(130);
    expect(atoms.data.find(a => a.key === 'bulk/129')).toMatchObject({ content: { body: 'body 129' } });
  });

  it('listings send no rkeyStart/rkeyEnd (not in the listRecords lexicon)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }));
    await ContentiaTask.runPromise(repo.getFolder('notes'));
    const lists = mock.requests.filter(r => r.xrpc === 'com.atproto.repo.listRecords');
    expect(lists.length).toBeGreaterThan(0);
    for (const r of lists) {
      expect(r.query.has('rkeyStart')).toBe(false);
      expect(r.query.has('rkeyEnd')).toBe(false);
    }
  });

  it('createFolder creates a record in the folder collection', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect(mock.records.get('dev.contentia.folder/empty')?.value).toMatchObject({
      $type: 'dev.contentia.folder',
      path: 'empty',
      name: 'empty',
    });
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder recognises a folder via descendants (implicit)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/deep/x', content: { body: 'x' } }));
    expect((await ContentiaTask.runPromise(repo.getFolder('notes'))).type).toBe('folder');
    expect((await ContentiaTask.runPromise(repo.getAtom('notes/deep'))).type).toBe('folder');
  });

  it('getFolder fails with NotFoundError for a missing path', async () => {
    const error = await failureOf(ContentiaTask.runPromise(makeRepo().getFolder('nowhere')));
    expect(error).toBeInstanceOf(NotFoundError);
  });
});

runStorageRepositoryContract(atprotoContractCase);
