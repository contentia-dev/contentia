import {
  AuthenticationError,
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

import { ConvexDataSource } from './convex-datasource.js';
import { ConvexStorageRepository } from './convex-storage-repository.js';
import { convexContractCase, convexErrorResponse, createFakeConvex, type FakeConvex } from './testing/index.js';

runStorageRepositoryContract(convexContractCase);

const API = 'https://my-app.convex.test';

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

let fake: FakeConvex;

const makeRepo = (
  fetchImpl: typeof fetch = fake.fetch,
  functions?: ConstructorParameters<typeof ConvexStorageRepository>[0]['functions'],
): ConvexStorageRepository =>
  new ConvexStorageRepository({
    dataSource: new ConvexDataSource({ url: API, auth: { accessToken: 'token' }, fetch: fetchImpl }),
    ...(functions ? { functions } : {}),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

/** The error a promise rejects with; fails the test when it resolves. */
const failureOf = async (promise: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

/** Answer every call to `path` with `response()`. */
const answer = (path: string, response: () => Response): void => {
  fake.intercept(call => (call.path === path ? response() : undefined));
};

const paths = () => fake.calls.map(c => c.path);

/**
 * Play a concurrent mutation: run `write` once, just before the fake handles the first call to
 * `path`, as if that mutation committed between the repository's lookup and its own mutation.
 */
const raceBefore = (path: string, write: () => void): void => {
  let done = false;
  fake.intercept(call => {
    if (!done && call.path === path) {
      done = true;
      write();
    }
    return undefined;
  });
};

const fileRow = (path: string, parent: string, name: string, extension: string, content: string) => ({
  _id: `k-${path}`,
  _creationTime: 1,
  path,
  parent,
  name,
  extension,
  content,
  revision: 1,
  createdAt: 'x',
  updatedAt: 'x',
});

beforeEach(() => {
  fake = createFakeConvex({ url: API, authorization: 'Bearer token', production: true });
});

describe('ConvexStorageRepository', () => {
  it('createObject calls contentia:createFile via POST /api/mutation', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata).toEqual({ extension: 'md', revisionId: '1' });
    expect(fake.calls.find(c => c.path === 'contentia:createFile')).toMatchObject({
      kind: 'mutation',
      args: { path: 'notes/hello.md', parent: 'notes', name: 'hello', extension: 'md', content: 'hi' },
    });
    expect(fake.files.get('notes/hello.md')).toMatchObject({ content: 'hi', revision: 1 });
    expect((await ContentiaTask.runPromise(repo.getObject('notes/hello'))).content).toEqual({ body: 'hi' });
  });

  it('getObject calls contentia:getFile via POST /api/query', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    fake.calls.length = 0;
    await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fake.calls).toEqual([{ kind: 'query', path: 'contentia:getFile', args: { parent: 'notes', name: 'x' } }]);
  });

  it('createObject upserts a folder row for every folder above the object', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'x' } }));
    expect([...fake.folders.keys()].sort()).toEqual(['a', 'a/b']);
    expect(fake.folders.get('a/b')).toMatchObject({ parent: 'a', name: 'b' });
  });

  // --- errors -----------------------------------------------------------

  it('a duplicate create is EntryAlreadyExistsError, from the HTTP 560 function error', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    // The lookup misses, so the mutation's own check is what refuses it.
    answer('contentia:getFile', () => new Response(JSON.stringify({ status: 'success', value: null })));
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('ifAbsent race: a create of the same key with another extension, committed first, fails ours', async () => {
    const repo = makeRepo();
    raceBefore('contentia:createFile', () => {
      fake.files.set('notes/x.json', fileRow('notes/x.json', 'notes', 'x', 'json', '{"theirs":true}'));
    });
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...fake.files.keys()]).toEqual(['notes/x.json']);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    fake.files.set('notes/x.json', fileRow('notes/x.json', 'notes', 'x', 'json', '{not json'));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InvalidData);
  });

  it('a function error maps by errorData.code only, never by the words in its message', async () => {
    const repo = makeRepo();
    answer('contentia:getFile', () => convexErrorResponse('Uncaught Error: Document not found: notes/x'));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InternalError);

    fake = createFakeConvex({ url: API });
    answer('contentia:createFile', () => convexErrorResponse('Uncaught Error: duplicate key, already exists'));
    expect(
      await failureOf(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(InternalError);

    fake = createFakeConvex({ url: API });
    answer('contentia:getFile', () => convexErrorResponse('Server Error', 'not_found'));
    expect(await failureOf(makeRepo().getObject('notes/x'))).toBeInstanceOf(InternalError);

    fake = createFakeConvex({ url: API });
    answer('contentia:getFile', () => convexErrorResponse('Server Error', { code: 'something_else' }));
    expect(await failureOf(makeRepo().getObject('notes/x'))).toBeInstanceOf(InternalError);
  });

  it('a failed lookup fails getObject and getAtom with the mapped error, not NotFoundError', async () => {
    const repo = makeRepo();
    answer('contentia:getFile', () => new Response('bad gateway', { status: 502 }));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(repo.getAtom('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('a rejected token fails getObject with AuthenticationError', async () => {
    const repo = makeRepo(createFakeConvex({ url: API, authorization: 'Bearer other' }).fetch);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(AuthenticationError);
  });

  it('createObject writes nothing when the existence lookup fails', async () => {
    const repo = makeRepo();
    answer('contentia:getFile', () => new Response('down', { status: 503 }));
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(ServiceUnavailableError);
    expect(fake.calls.some(c => c.kind === 'mutation')).toBe(false);
    expect(fake.files.size).toBe(0);
  });

  it('a misnamed function is InternalError, and createObject does not go ahead', async () => {
    const repo = makeRepo(fake.fetch, { getFile: 'custom:fetch' });
    expect(await failureOf(repo.getObject('any'))).toBeInstanceOf(InternalError);
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'any', content: { body: 'a' } })),
    ).toBeInstanceOf(InternalError);
    expect(paths()).toContain('custom:fetch');
    expect(fake.files.size).toBe(0);
  });

  // --- updates and revisions -------------------------------------------

  it('updateObject calls contentia:updateFile and bumps the revision', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(fake.files.get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
    expect(updated.metadata?.revisionId).toBe('2');
    expect(fake.calls.find(c => c.path === 'contentia:updateFile')?.args).not.toHaveProperty('expectedRevision');
  });

  it('createOrUpdateObject calls contentia:upsertFile and bumps the revision', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const second = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
    );
    expect(paths().filter(p => p === 'contentia:upsertFile')).toHaveLength(2);
    expect(fake.files.get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
    expect(second.metadata?.revisionId).toBe('2');
  });

  it('updateObject with the current revisionId passes it as expectedRevision', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: { revisionId: '1' } }),
    );
    expect(fake.calls.find(c => c.path === 'contentia:updateFile')?.args['expectedRevision']).toBe(1);
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(
      await failureOf(repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: { revisionId: '1' } })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(fake.files.get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
  });

  it('a write that lands between the read and the update fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    fake.intercept(call => {
      if (call.path === 'contentia:updateFile') {
        const row = fake.files.get('notes/x.md')!;
        fake.files.set(row.path, { ...row, content: 'theirs', revision: 2 });
      }
      return undefined;
    });
    expect(
      await failureOf(repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: { revisionId: '1' } })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(fake.files.get('notes/x.md')).toMatchObject({ content: 'theirs', revision: 2 });
  });

  // --- removeAtoms ------------------------------------------------------

  it('removeAtoms ships ONE removeFiles mutation with the full path array', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    fake.calls.length = 0;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    const mutations = fake.calls.filter(c => c.kind === 'mutation');
    expect(mutations).toEqual([
      { kind: 'mutation', path: 'contentia:removeFiles', args: { paths: ['notes/a.md', 'notes/b.md', 'notes/c.md'] } },
    ]);
    expect(fake.files.size).toBe(0);
  });

  it('removeAtoms counts only the paths removeFiles reports as removed', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    // `notes/b` goes away between the lookup and the mutation.
    fake.intercept(call => {
      if (call.path === 'contentia:removeFiles') fake.files.delete('notes/b.md');
      return undefined;
    });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.data).toEqual(['notes/a']);
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms fails with InternalError when removeFiles returns no report', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    answer('contentia:removeFiles', () => new Response(JSON.stringify({ status: 'success', value: null })));
    expect(await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a'])))).toBeInstanceOf(
      InternalError,
    );
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms removes an empty folder via contentia:removeFolder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/sub']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['notes/sub']);
    expect(fake.folders.has('notes/sub')).toBe(false);
    expect(fake.folders.has('notes')).toBe(true);
  });

  it('removeAtoms refuses a non-empty folder with ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(fake.folders.has('notes')).toBe(true);
  });

  it('ifEmpty race: a file written into the folder after the lookup keeps the folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    raceBefore('contentia:removeFolder', () => {
      fake.files.set('notes/late.md', fileRow('notes/late.md', 'notes', 'late', 'md', 'theirs'));
    });
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(fake.folders.has('notes')).toBe(true);
    expect(fake.files.get('notes/late.md')).toMatchObject({ content: 'theirs' });
  });

  it('removeAtoms refuses a folder that has children but no folder row', async () => {
    const repo = makeRepo();
    fake.files.set('loose/child.md', {
      _id: 'kloose',
      _creationTime: 1,
      path: 'loose/child.md',
      parent: 'loose',
      name: 'child',
      extension: 'md',
      content: 'x',
      revision: 1,
      createdAt: 'x',
      updatedAt: 'x',
    });
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['loose']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('removeAtoms handles a mix of file and folder keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/hello', 'notes/sub']));
    expect(result.done).toEqual({ removed: 2, skipped: 0 });
    expect([...result.data].sort()).toEqual(['notes/hello', 'notes/sub']);
    expect(fake.files.size).toBe(0);
    expect([...fake.folders.keys()]).toEqual(['notes']);
  });

  it('removeAtoms deletes nothing when a folder lookup fails', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));
    answer('contentia:getFolder', () => new Response('down', { status: 503 }));
    expect(await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/sub'])))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(fake.folders.has('notes/sub')).toBe(true);
  });

  // --- folders and listings --------------------------------------------

  it('listAtomSummaries calls contentia:listChildren and reconstructs file/folder discrimination', async () => {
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

  it('createFolder upserts the folder and the folders above it, idempotently', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    expect([...fake.folders.keys()].sort()).toEqual(['p', 'p/q']);
  });

  it('getFolder fails with NotFoundError when neither a folder row nor children exist', async () => {
    const repo = makeRepo();
    expect(await failureOf(repo.getFolder('nowhere'))).toBeInstanceOf(NotFoundError);
  });
});
