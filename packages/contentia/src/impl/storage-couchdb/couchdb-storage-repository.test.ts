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

import {
  COUCH_BASE,
  COUCH_PASS,
  COUCH_USER,
  couchdbContractCase,
  createInMemoryCouchDb,
  type InMemoryCouchDb,
} from './testing/index.js';

import { CouchDbDataSource } from './couchdb-datasource.js';
import { CouchDbStorageRepository } from './couchdb-storage-repository.js';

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

let couch: InMemoryCouchDb;

const makeDataSource = (fetchImpl: typeof fetch = couch.fetch): CouchDbDataSource =>
  new CouchDbDataSource({
    auth: { basic: { username: COUCH_USER, password: COUCH_PASS } },
    url: COUCH_BASE,
    fetch: fetchImpl,
  });

const makeRepo = (fetchImpl: typeof fetch = couch.fetch): CouchDbStorageRepository =>
  new CouchDbStorageRepository({
    dataSource: makeDataSource(fetchImpl),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const requestOf = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
  return { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname.replace(/^\/cms\/?/, '') };
};

/** The fake, except that requests matching `when` get `response` instead. */
const answering =
  (
    when: (request: { method: string, path: string }) => boolean,
    response: () => Response,
  ): typeof fetch =>
  async (input, init) => (when(requestOf(input, init)) ? response() : couch.fetch(input, init));

const isFind = (r: { method: string, path: string }) => r.method === 'POST' && r.path === '_find';

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

beforeEach(() => {
  couch = createInMemoryCouchDb();
});

describe('CouchDbStorageRepository', () => {
  it('createObject + getObject round-trip stores doc with type/parent/name/extension', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toMatch(/^1-/);

    const stored = couch.docs.get('notes/hello.md');
    expect(stored).toMatchObject({
      type: 'file',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject rejects duplicates', async () => {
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

  it('createObject fails with EntryAlreadyExistsError when the doc appears between its probe and its PUT', async () => {
    // A concurrent writer creates the doc right after createObject's probe.
    const racing: typeof fetch = async (input, init) => {
      const response = await couch.fetch(input, init);
      if (isFind(requestOf(input, init)) && !couch.docs.has('notes/x.md')) {
        couch.docs.set('notes/x.md', {
          _id: 'notes/x.md',
          _rev: '1-theirs',
          type: 'file',
          parent: 'notes',
          name: 'x',
          content: 'theirs',
        });
      }
      return response;
    };
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo(racing).createObject({ type: 'object', key: 'notes/x', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(couch.docs.get('notes/x.md')?.content).toBe('theirs');
  });

  it('createObject writes the missing ancestor folder docs in one _bulk_docs', async () => {
    const repo = makeRepo();
    couch.calls.bulkDocs = 0;
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/leaf', content: { body: 'x' } }));
    expect(couch.calls.bulkDocs).toBe(1);
    expect(couch.docs.get('a')).toMatchObject({ type: 'folder', parent: '', name: 'a' });
    expect(couch.docs.get('a/b')).toMatchObject({ type: 'folder', parent: 'a', name: 'b' });

    // A second object under the same folders finds them already there.
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/other', content: { body: 'y' } }));
    expect(couch.docs.get('a')?._rev).toMatch(/^1-/);
    expect([...couch.docs.values()].filter(d => d.type === 'folder')).toHaveLength(2);
  });

  it('createObject fails, and writes no file, when CouchDB refuses an ancestor folder doc', async () => {
    const refusing = answering(
      r => r.method === 'POST' && r.path === '_bulk_docs',
      () =>
        new Response(JSON.stringify([{ id: 'locked', error: 'forbidden', reason: 'read-only folder' }]), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo(refusing).createObject({ type: 'object', key: 'locked/x', content: { body: 'x' } }),
    ));
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(couch.docs.has('locked/x.md')).toBe(false);
  });

  it('createFolder writes its ancestors too', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'x/y/z' }));
    expect([...couch.docs.keys()].sort()).toEqual(['x', 'x/y', 'x/y/z']);
  });

  it('updateObject reads the current _rev and passes it on PUT', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const originalRev = created.metadata?.revisionId;
    expect(originalRev).toMatch(/^1-/);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    // _rev moved forward to generation 2 — proving the update went through
    // the OCC path, not a blind PUT.
    expect(updated.metadata?.revisionId).toMatch(/^2-/);
    expect(couch.docs.get('notes/x.md')?.content).toBe('b');
  });

  it('updateObject writes on top of the _rev it reads, whoever wrote it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // Another writer moved the doc on before updateObject was called.
    const current = couch.docs.get('notes/x.md')!;
    couch.docs.set('notes/x.md', { ...current, _rev: '99-another-writer' });

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    expect(updated.metadata?.revisionId).toMatch(/^100-/);
  });

  it('updateObject fails with VersionMismatchError when a write lands between its read and its PUT', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const racing: typeof fetch = async (input, init) => {
      const response = await couch.fetch(input, init);
      if (isFind(requestOf(input, init))) {
        const current = couch.docs.get('notes/x.md')!;
        couch.docs.set('notes/x.md', { ...current, _rev: '9-theirs', content: 'theirs' });
      }
      return response;
    };
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo(racing).updateObject({ key: 'notes/x', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(couch.docs.get('notes/x.md')?.content).toBe('theirs');
  });

  it('updateObject fails with VersionMismatchError, and does not bring the doc back, when it is deleted mid-update', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const racing: typeof fetch = async (input, init) => {
      const response = await couch.fetch(input, init);
      if (isFind(requestOf(input, init))) couch.docs.delete('notes/x.md');
      return response;
    };
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo(racing).updateObject({ key: 'notes/x', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(couch.docs.has('notes/x.md')).toBe(false);
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));

    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(couch.docs.get('notes/x.md')?.content).toBe('b');
  });

  it('updateObject with a stale metadata.revisionId and no content fails too', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(await failureOf(ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', metadata: created.metadata }))))
      .toBeInstanceOf(VersionMismatchError);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    couch.docs.set('broken.json', {
      _id: 'broken.json',
      _rev: '1-a',
      type: 'file',
      parent: '',
      name: 'broken',
      extension: 'json',
      content: '{not json',
    });
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('broken')))).toBeInstanceOf(InvalidData);
  });

  it('a failed _find is never reported as a missing key', async () => {
    const unauthorized = makeRepo(answering(isFind, () => new Response('Unauthorized', { status: 401 })));
    expect(await failureOf(ContentiaTask.runPromise(unauthorized.getObject('notes/x'))))
      .toBeInstanceOf(AuthenticationError);
    expect(await failureOf(ContentiaTask.runPromise(unauthorized.getAtom('notes/x'))))
      .toBeInstanceOf(AuthenticationError);
    expect(await failureOf(ContentiaTask.runPromise(unauthorized.getFolder('notes'))))
      .toBeInstanceOf(AuthenticationError);
  });

  it('createObject fails, and writes nothing, when its existence probe fails', async () => {
    const down = makeRepo(answering(isFind, () => new Response('oops', { status: 500 })));
    const error = await failureOf(ContentiaTask.runPromise(
      down.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    ));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(couch.docs.size).toBe(0);
  });

  it('a 404 from _find means the database is missing, not the key', async () => {
    const noDatabase = makeRepo(answering(
      isFind,
      () =>
        new Response(JSON.stringify({ error: 'not_found', reason: 'Database does not exist.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    ));
    expect(await failureOf(ContentiaTask.runPromise(noDatabase.getObject('notes/x')))).toBeInstanceOf(InternalError);
  });

  it('a _find body that is not JSON fails with InternalError', async () => {
    const garbled = makeRepo(answering(isFind, () => new Response('<html>proxy error</html>', { status: 200 })));
    expect(await failureOf(ContentiaTask.runPromise(garbled.getObject('notes/x')))).toBeInstanceOf(InternalError);
  });

  it('head fails instead of reporting a missing doc when a 200 carries no ETag', async () => {
    const ds = makeDataSource(answering(r => r.method === 'HEAD', () => new Response(null, { status: 200 })));
    const result = await ds.head('notes');
    expect(result._tag).toBe('Failure');
  });

  it('removeAtoms ships as exactly TWO round-trips (one _find, one _bulk_docs)', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    couch.calls.find = 0;
    couch.calls.bulkDocs = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // *The* distinctive behaviour of this backend — same big-O as
    // Supabase's IN-list DELETE, but expressed via Mango + _bulk_docs.
    expect(couch.calls.find).toBe(1);
    expect(couch.calls.bulkDocs).toBe(1);
    // Only the `notes` folder doc is left.
    expect([...couch.docs.keys()]).toEqual(['notes']);
  });

  it('removeAtoms reports missing keys as skipped without failing the rest', async () => {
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

  it('createFolder creates a folder document; getFolder finds it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const stored = couch.docs.get('empty');
    expect(stored).toMatchObject({ type: 'folder', parent: '', name: 'empty' });

    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder also recognises a folder that has children but no document', async () => {
    couch.docs.set('notes/x.md', { _id: 'notes/x.md', _rev: '1-a', type: 'file', parent: 'notes', name: 'x' });
    const folder = await ContentiaTask.runPromise(makeRepo().getFolder('notes'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder fails for a missing path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found/i);
  });

  it('listAtomSummaries dispatches a single _find on parent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    couch.calls.find = 0;
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(couch.calls.find).toBe(1);
    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('listAtomSummaries orders results naturally', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('removeAtoms removes an empty folder by key (LCMS-138)', async () => {
    const repo = makeRepo();
    // Create an explicit folder doc with no children.
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'emptyfolder' }));
    expect(couch.docs.has('emptyfolder')).toBe(true);

    const result = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['emptyfolder']),
    );
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['emptyfolder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(couch.docs.has('emptyfolder')).toBe(false);
  });

  it('removeAtoms rejects non-empty folder with ForbiddenError (LCMS-138)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'populated/child', content: { body: 'x' } }),
    );

    const result = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['populated']),
    );
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors).toHaveLength(1);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // Child file must still be present.
    expect(couch.docs.has('populated/child.md')).toBe(true);
  });

  it('removeAtoms does not count a bulk-conflict doc as removed (LCMS-139)', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );

    // After the _find probe inside removeAtoms, bump the stored _rev to
    // simulate a concurrent writer — so _bulk_docs gets a stale revision.
    let findCallCount = 0;
    const racing: typeof fetch = async (input, init) => {
      const response = await couch.fetch(input, init);
      if (isFind(requestOf(input, init))) {
        findCallCount += 1;
        const current = couch.docs.get('notes/x.md');
        if (findCallCount === 1 && current) {
          couch.docs.set('notes/x.md', { ...current, _rev: '99-concurrent-writer' });
        }
      }
      return response;
    };

    const result = await ContentiaStream.runPromiseCollect(makeRepo(racing).removeAtoms(['notes/x']));
    // The doc was NOT deleted (stale rev), so it must be skipped, not removed.
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors).toHaveLength(1);
    expect(result.recoverableErrors[0]).toBeInstanceOf(VersionMismatchError);
    expect(couch.docs.has('notes/x.md')).toBe(true);
  });
});

runStorageRepositoryContract(couchdbContractCase);
