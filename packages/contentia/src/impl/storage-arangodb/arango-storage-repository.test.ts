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

import { arangoContractCase, arangoErrorResponse, createFakeArango, type FakeArango } from './testing/index.js';

import { ArangoDataSource } from './arango-datasource.js';
import { ArangoStorageRepository, keyToPath, pathToKey } from './arango-storage-repository.js';

const API = 'https://arangodb.test:8529';
const DATABASE = 'cms';
const USER = 'root';
const PASS = 'password';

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

let fake: FakeArango;

const makeRepo = (fetchImpl: typeof fetch = fake.fetch): ArangoStorageRepository =>
  new ArangoStorageRepository({
    dataSource: new ArangoDataSource({
      url: API,
      database: DATABASE,
      auth: { basic: { username: USER, password: PASS } },
      fetch: fetchImpl,
    }),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const files = () => fake.collections.get('contentia_files')!;
const folders = () => fake.collections.get('contentia_folders')!;

/** The error a promise rejects with; fails the test when it resolves. */
const failureOf = async (promise: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

/** Answer every request whose AQL matches `pattern` with an ArangoDB error. */
const failAql = (pattern: RegExp, status: number, errorNum = 0): void => {
  fake.intercept(request =>
    request.query !== undefined && pattern.test(request.query)
      ? arangoErrorResponse(status, errorNum, 'injected failure')
      : undefined
  );
};

const FILE_LOOKUP = /FILTER doc\.type == @type/;

beforeEach(() => {
  fake = createFakeArango({
    url: API,
    database: DATABASE,
    authorization: `Basic ${btoa(`${USER}:${PASS}`)}`,
  });
});

// ---------------------------------------------------------------------------
// Key encoding
// ---------------------------------------------------------------------------

describe('pathToKey / keyToPath', () => {
  it('percent-encodes `/` and `%`, keeping the other allowed key characters', () => {
    expect(pathToKey('notes/hello.md')).toBe('notes%2Fhello.md');
    expect(pathToKey('a/b/c/deep.md')).toBe('a%2Fb%2Fc%2Fdeep.md');
    expect(pathToKey('/leading/slash/')).toBe('leading%2Fslash');
    expect(pathToKey('100%')).toBe('100%25');
    expect(pathToKey("a-b_c.d@(e)+f,g=h;i$j!k*l'm")).toBe("a-b_c.d@(e)+f,g=h;i$j!k*l'm");
  });

  it('encodes characters ArangoDB does not allow in a key, `:` included', () => {
    const key = pathToKey('my notes/ünïcode~:x');
    expect(key).toMatch(/^[A-Za-z0-9_\-.@()+,=;$!*'%]+$/);
    expect(key).not.toContain(':');
  });

  it('gives `a--b` and `a/b` different keys', () => {
    expect(pathToKey('a--b')).not.toBe(pathToKey('a/b'));
    expect(pathToKey('a%2Fb')).not.toBe(pathToKey('a/b'));
  });

  it('round-trips through keyToPath', () => {
    for (const path of ['notes/hello.md', 'a--b/c', '100%/x', 'my notes/ünïcode~:x']) {
      expect(keyToPath(pathToKey(path))).toBe(path);
    }
  });
});

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

describe('ArangoStorageRepository', () => {
  it('createObject + getObject round-trip stores a doc with _key, type, parent, name', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // `_rev` surfaces as revisionId — server-managed token.
    expect(created.metadata?.revisionId).toMatch(/^_/);

    // The `_key` is the key without its extension; `path` keeps the extension.
    const stored = files().get('notes%2Fhello');
    expect(stored).toMatchObject({
      _key: 'notes%2Fhello',
      _id: 'contentia_files/notes%2Fhello',
      type: 'file',
      path: 'notes/hello.md',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('keeps `a--b` and `a/b` apart', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x/a--b', content: { body: 'dashes' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'x/a/b', content: { body: 'slash' } }));
    expect((await ContentiaTask.runPromise(repo.getObject('x/a--b'))).content).toEqual({ body: 'dashes' });
    expect((await ContentiaTask.runPromise(repo.getObject('x/a/b'))).content).toEqual({ body: 'slash' });

    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'y/c--d' }));
    expect(await failureOf(repo.getFolder('y/c/d'))).toBeInstanceOf(NotFoundError);
  });

  it('reads use AQL FOR/FILTER/RETURN with `@name` bind variables', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    fake.requests.length = 0;
    await ContentiaTask.runPromise(repo.getObject('notes/x'));
    const [read] = fake.requests;
    expect(read!.query).toBe(
      'FOR doc IN contentia_files FILTER doc.type == @type AND doc.parent == @parent AND doc.name == @name LIMIT 1 RETURN doc',
    );
    expect(read!.bindVars).toMatchObject({ type: 'file', parent: 'notes', name: 'x' });
    expect(read!.path).toBe('/_db/cms/_api/cursor');
  });

  it('createObject rejects duplicates via the lookup', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('createObject writes a folder document for every folder above the object', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'x' } }));
    expect([...folders().keys()].sort()).toEqual(['a', 'a%2Fb']);
    expect(folders().get('a%2Fb')).toMatchObject({ type: 'folder', path: 'a/b', parent: 'a', name: 'b' });

    // A second object under the same folders leaves them as they are.
    const before = folders().get('a%2Fb')!._rev;
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/d', content: { body: 'y' } }));
    expect(folders().get('a%2Fb')!._rev).toBe(before);
  });

  // --- lookup failures are not "not found" -----------------------------

  it('a failed lookup fails getObject and getAtom with the mapped error, not NotFoundError', async () => {
    const repo = makeRepo();
    failAql(FILE_LOOKUP, 503);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(repo.getAtom('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('a rejected credential fails getObject with AuthenticationError', async () => {
    const repo = makeRepo(createFakeArango({ url: API, database: DATABASE, authorization: 'Basic other' }).fetch);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(AuthenticationError);
  });

  it('createObject writes nothing when the existence lookup fails', async () => {
    const repo = makeRepo();
    failAql(FILE_LOOKUP, 500);
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(ServiceUnavailableError);
    expect(fake.aql().some(q => q.startsWith('INSERT'))).toBe(false);
    expect(files().size).toBe(0);
  });

  it('a missing collection is InternalError, not NotFoundError', async () => {
    const unprovisioned = createFakeArango({ url: API, database: DATABASE, collections: [] });
    const repo = makeRepo(unprovisioned.fetch);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InternalError);
    expect(await failureOf(repo.getFolder('notes'))).toBeInstanceOf(InternalError);
  });

  it('removeAtoms deletes nothing when a folder lookup fails', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'full/child', content: { body: 'x' } }));
    failAql(/FILTER doc\.parent == @parent LIMIT 1/, 503);
    expect(await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['full'])))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(folders().has('full')).toBe(true);
  });

  // --- updates and revisions -------------------------------------------

  it('updateObject uses AQL `UPDATE @key WITH @changes` and advances _rev', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(fake.aql()).toContain('UPDATE @key WITH @changes IN contentia_files RETURN NEW');
    expect(files().get('notes%2Fx')?.content).toBe('b');
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('updateObject with the current revisionId succeeds and sends it as `_rev`', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'notes/x',
        content: { body: 'b' },
        metadata: { revisionId: created.metadata!.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'b' });
    const sent = fake.requests.find(r => r.query?.startsWith('UPDATE {'));
    expect(sent?.query).toContain('OPTIONS { ignoreRevs: false }');
    expect(sent?.bindVars?.['rev']).toBe(created.metadata!.revisionId);
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(
      await failureOf(
        repo.updateObject({
          key: 'notes/x',
          content: { body: 'c' },
          metadata: { revisionId: created.metadata!.revisionId },
        }),
      ),
    ).toBeInstanceOf(VersionMismatchError);
    expect(files().get('notes%2Fx')?.content).toBe('b');
  });

  it('ifAbsent race: createObject fails when the key is created in another extension between its check and its INSERT', async () => {
    const repo = makeRepo();
    fake.intercept(request => {
      if (request.query?.startsWith('INSERT @doc') && !files().has('race')) {
        files().set('race', {
          _key: 'race',
          _id: 'contentia_files/race',
          _rev: '_theirs',
          type: 'file',
          path: 'race.json',
          parent: '',
          name: 'race',
          extension: 'json',
          content: '{"theirs":true}',
        });
      }
      return undefined;
    });
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'race', content: { body: 'mine' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...files().keys()]).toEqual(['race']);
    expect((await ContentiaTask.runPromise(repo.getObject('race'))).content).toEqual({ theirs: true });
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    files().set('broken', {
      _key: 'broken',
      _id: 'contentia_files/broken',
      _rev: '_x',
      type: 'file',
      path: 'broken.json',
      parent: '',
      name: 'broken',
      extension: 'json',
      content: '{not json',
    });
    expect(await failureOf(makeRepo().getObject('broken'))).toBeInstanceOf(InvalidData);
  });

  it('ifVersion race: a write that lands between the read and the update fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // Another writer bumps the document right before our UPDATE reaches the server.
    fake.intercept(request => {
      if (request.query?.startsWith('UPDATE {')) {
        const doc = files().get('notes%2Fx')!;
        files().set(doc._key, { ...doc, content: 'theirs', _rev: '_concurrent' });
      }
      return undefined;
    });
    expect(
      await failureOf(
        repo.updateObject({
          key: 'notes/x',
          content: { body: 'ours' },
          metadata: { revisionId: created.metadata!.revisionId },
        }),
      ),
    ).toBeInstanceOf(VersionMismatchError);
    expect(files().get('notes%2Fx')?.content).toBe('theirs');
  });

  // --- removeAtoms ------------------------------------------------------

  it('removeAtoms ships as ONE AQL `FOR ... REMOVE` query with @paths bound', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    fake.requests.length = 0;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    const removes = fake.requests.filter(r => r.query?.includes('REMOVE doc IN'));
    expect(removes).toHaveLength(1);
    expect(removes[0]!.query).toBe(
      'FOR doc IN contentia_files FILTER doc.path IN @paths REMOVE doc IN contentia_files RETURN OLD._key',
    );
    expect(removes[0]!.bindVars?.['paths']).toEqual(['notes/a.md', 'notes/b.md', 'notes/c.md']);
    expect(files().size).toBe(0);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms counts an object deleted between the lookup and the REMOVE as missing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    fake.intercept(request => {
      if (request.query?.includes('REMOVE doc IN')) files().clear();
      return undefined;
    });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.data).toEqual([]);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms removes an empty folder document and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'my-folder' }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['my-folder']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(removed.data).toEqual(['my-folder']);
    expect(removed.recoverableErrors).toHaveLength(0);
    expect(folders().has('my-folder')).toBe(false);
  });

  it('removeAtoms refuses a non-empty folder with ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'my-folder/child', content: { body: 'x' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['my-folder']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.data).toHaveLength(0);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(folders().has('my-folder')).toBe(true);
  });

  it('removeAtoms refuses a folder that has children but no folder document', async () => {
    const repo = makeRepo();
    files().set('loose%2Fchild', {
      _key: 'loose%2Fchild',
      _id: 'contentia_files/loose%2Fchild',
      _rev: '_x',
      type: 'file',
      path: 'loose/child.md',
      parent: 'loose',
      name: 'child',
      extension: 'md',
      content: 'x',
    });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['loose']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  // --- folders and listings --------------------------------------------

  it('listAtomSummaries dispatches two AQL queries (files + folders)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = Object.fromEntries(collected.data.map(s => [s.key, s.type]));
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('createFolder writes the folder and the folders above it, idempotently', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    expect([...folders().keys()].sort()).toEqual(['p', 'p%2Fq']);
    expect((await ContentiaTask.runPromise(repo.getFolder('p/q'))).type).toBe('folder');
  });

  it('getFolder fails with NotFoundError for a missing path', async () => {
    const repo = makeRepo();
    expect(await failureOf(repo.getFolder('nowhere'))).toBeInstanceOf(NotFoundError);
  });

  it('collection-name validation rejects injection patterns', () => {
    expect(() =>
      new ArangoStorageRepository({
        dataSource: new ArangoDataSource({ url: API, database: DATABASE, fetch: fake.fetch }),
        fileCollection: 'evil; DROP COLLECTION',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid ArangoDB collection name/);
  });
});

runStorageRepositoryContract(arangoContractCase);
