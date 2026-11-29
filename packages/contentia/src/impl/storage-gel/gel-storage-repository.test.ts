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

import { GelDataSource } from './gel-datasource.js';
import { GelStorageRepository } from './gel-storage-repository.js';
import { createFakeGel, type FakeGel, gelContractCase, gelErrorResponse } from './testing/index.js';

runStorageRepositoryContract(gelContractCase);

const API = 'http://gel.test:5656';
const BRANCH = 'main';
const USER = 'admin';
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

let fake: FakeGel;

const makeRepo = (fetchImpl: typeof fetch = fake.fetch): GelStorageRepository =>
  new GelStorageRepository({
    dataSource: new GelDataSource({
      url: API,
      branch: BRANCH,
      auth: { basic: { username: USER, password: PASS } },
      fetch: fetchImpl,
    }),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const files = () => fake.objects.ContentiaFile;
const folders = () => fake.objects.ContentiaFolder;
const queries = () => fake.requests.map(r => r.query);

/** The error a promise rejects with; fails the test when it resolves. */
const failureOf = async (promise: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

/** Answer every request whose EdgeQL matches `pattern` with `response()`. */
const answer = (pattern: RegExp, response: () => Response): void => {
  fake.intercept(request => (pattern.test(request.query) ? response() : undefined));
};

const FILE_LOOKUP = /^SELECT ContentiaFile \{ id, path, parent, name, extension/;

/**
 * Play a concurrent writer: run `write` once, just before the fake handles the first request whose
 * EdgeQL matches `pattern`, as if that writer committed between the repository's lookup and its write.
 */
const raceBefore = (pattern: RegExp, write: () => void): void => {
  let done = false;
  fake.intercept(request => {
    if (!done && pattern.test(request.query)) {
      done = true;
      write();
    }
    return undefined;
  });
};

const fileRow = (path: string, parent: string, name: string, extension: string, content: string) => ({
  id: `row-${path}`,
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
  fake = createFakeGel({ url: API, branch: BRANCH, authorization: `Basic ${btoa(`${USER}:${PASS}`)}` });
});

describe('GelStorageRepository', () => {
  it('createObject + getObject round-trip stores a ContentiaFile with all properties', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata).toEqual({ extension: 'md', revisionId: '1' });

    expect(files().get('notes/hello.md')).toMatchObject({
      path: 'notes/hello.md',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
      revision: 1,
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('INSERT uses EdgeQL `:=` assignment with <type>$param casts', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const insert = queries().find(q => q.startsWith('INSERT ContentiaFile'));
    expect(insert).toContain('path := <str>$path');
    expect(insert).toContain('revision := 1');
  });

  it('createObject rejects duplicates with EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('a concurrent create that hits `constraint exclusive` is EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    // The lookup misses; the INSERT then finds the path taken.
    answer(
      /^INSERT ContentiaFile/,
      () => gelErrorResponse('ConstraintViolationError', 0x05_02_00_01, 'path violates exclusivity constraint'),
    );
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('ifAbsent race: a create of the same key with another extension, committed first, fails ours', async () => {
    const repo = makeRepo();
    raceBefore(/^INSERT ContentiaFile/, () => {
      files().set('notes/x.json', fileRow('notes/x.json', 'notes', 'x', 'json', '{"theirs":true}'));
    });
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    ).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...files().keys()]).toEqual(['notes/x.json']);
    expect((await ContentiaTask.runPromise(repo.getObject('notes/x'))).content).toEqual({ theirs: true });
  });

  it('a constraint violation other than exclusivity is InternalError', async () => {
    const repo = makeRepo();
    answer(
      /^INSERT ContentiaFile/,
      () => gelErrorResponse('ConstraintViolationError', 0x05_02_00_01, 'content must be no longer than 10 characters'),
    );
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(InternalError);
  });

  it('MissingRequiredError is InternalError, not NotFoundError', async () => {
    const repo = makeRepo();
    answer(FILE_LOOKUP, () => gelErrorResponse('MissingRequiredError', 0x05_02_00_03, 'missing value'));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InternalError);
  });

  it('createObject writes a ContentiaFolder for every folder above the object', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'x' } }));
    expect([...folders().keys()].sort()).toEqual(['a', 'a/b']);
    expect(folders().get('a/b')).toMatchObject({ parent: 'a', name: 'b' });

    const before = folders().get('a/b')!.id;
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/d', content: { body: 'y' } }));
    expect(folders().get('a/b')!.id).toBe(before);
  });

  // --- lookup failures are not "not found" -----------------------------

  it('a failed lookup fails getObject and getAtom with the mapped error, not NotFoundError', async () => {
    const repo = makeRepo();
    answer(FILE_LOOKUP, () => new Response('upstream down', { status: 503 }));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(repo.getAtom('notes/x'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('a rejected credential fails getObject with AuthenticationError', async () => {
    const repo = makeRepo(createFakeGel({ url: API, branch: BRANCH, authorization: 'Basic other' }).fetch);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(AuthenticationError);
  });

  it('a wrong branch is InternalError, not NotFoundError', async () => {
    const repo = makeRepo(createFakeGel({ url: API, branch: 'other' }).fetch);
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InternalError);
  });

  it('createObject writes nothing when the existence lookup fails', async () => {
    const repo = makeRepo();
    answer(FILE_LOOKUP, () => new Response('boom', { status: 500 }));
    expect(
      await failureOf(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).toBeInstanceOf(ServiceUnavailableError);
    expect(queries().some(q => q.startsWith('INSERT'))).toBe(false);
    expect(files().size).toBe(0);
  });

  it('removeAtoms deletes nothing when a folder lookup fails', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'full/child', content: { body: 'x' } }));
    answer(/FILTER \.parent = <str>\$parent LIMIT 1$/, () => new Response('down', { status: 503 }));
    expect(await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['full'])))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(folders().has('full')).toBe(true);
  });

  // --- updates and revisions -------------------------------------------

  it('updateObject bumps the revision in the same statement', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(files().get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
    expect(created.metadata?.revisionId).toBe('1');
    expect(updated.metadata?.revisionId).toBe('2');
    expect(queries()).toContain(
      'UPDATE ContentiaFile FILTER .path = <str>$path SET { content := <str>$content, updatedAt := <str>$now, revision := .revision + 1 }',
    );
  });

  it('createOrUpdateObject inserts at revision 1 and bumps it on the ELSE branch', async () => {
    const repo = makeRepo();
    const first = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const second = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
    );
    expect(files().get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
    expect([first.metadata?.revisionId, second.metadata?.revisionId]).toEqual(['1', '2']);
  });

  it('updateObject with the current revisionId filters on it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: { revisionId: '1' } }),
    );
    expect(updated.metadata?.revisionId).toBe('2');
    const sent = fake.requests.find(r => r.query.includes('AND .revision = <int64>$revision'));
    expect(sent?.variables['revision']).toBe(1);
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(
      await failureOf(repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: { revisionId: '1' } })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(files().get('notes/x.md')).toMatchObject({ content: 'b', revision: 2 });
  });

  it('a write that lands between the read and the update fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    fake.intercept(request => {
      if (request.query.startsWith('UPDATE ContentiaFile')) {
        const row = files().get('notes/x.md')!;
        files().set('notes/x.md', { ...row, content: 'theirs', revision: 2 });
      }
      return undefined;
    });
    expect(
      await failureOf(repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: { revisionId: '1' } })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(files().get('notes/x.md')).toMatchObject({ content: 'theirs', revision: 2 });
  });

  it('ifVersion race: a transaction conflict on the conditional UPDATE is VersionMismatchError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    // The other update commits first; ours fails serialization instead of matching no row.
    let raced = false;
    fake.intercept(request => {
      if (raced || !request.query.startsWith('UPDATE ContentiaFile')) return undefined;
      raced = true;
      const row = files().get('notes/x.md')!;
      files().set('notes/x.md', { ...row, content: 'theirs', revision: 2 });
      return gelErrorResponse('TransactionSerializationError', 0x05_03_01_01, 'could not serialize access');
    });
    expect(
      await failureOf(repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: { revisionId: '1' } })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(files().get('notes/x.md')).toMatchObject({ content: 'theirs', revision: 2 });
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    files().set('notes/x.json', fileRow('notes/x.json', 'notes', 'x', 'json', '{not json'));
    expect(await failureOf(repo.getObject('notes/x'))).toBeInstanceOf(InvalidData);
  });

  // --- removeAtoms ------------------------------------------------------

  it('removeAtoms ships as ONE FOR ... UNION (...) statement with an <array<str>> parameter', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    fake.requests.length = 0;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    const deletes = fake.requests.filter(r => r.query.startsWith('FOR p IN'));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.query).toContain('array_unpack(<array<str>>$paths)');
    expect(deletes[0]!.variables['paths']).toEqual(['notes/a.md', 'notes/b.md', 'notes/c.md']);
    expect(files().size).toBe(0);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms counts an object deleted between the lookup and the DELETE as missing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    fake.intercept(request => {
      if (request.query.startsWith('FOR p IN')) files().clear();
      return undefined;
    });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty ContentiaFolder and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(folders().has('empty-folder')).toBe(false);
  });

  it('removeAtoms refuses a folder with an object in it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(folders().has('notes')).toBe(true);
  });

  it('ifEmpty race: an object written into the folder after the lookup keeps the folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    raceBefore(/^DELETE ContentiaFolder/, () => {
      files().set('notes/late.md', fileRow('notes/late.md', 'notes', 'late', 'md', 'theirs'));
    });
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(folders().has('notes')).toBe(true);
    expect(files().get('notes/late.md')).toMatchObject({ content: 'theirs' });
  });

  it('removeAtoms refuses a folder with a sub-folder in it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(folders().has('parent')).toBe(true);
  });

  it('removeAtoms refuses a folder that has children but no ContentiaFolder', async () => {
    const repo = makeRepo();
    files().set('loose/child.md', {
      id: 'loose-child',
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

  // --- folders and listings --------------------------------------------

  it('listAtomSummaries dispatches two SELECTs (file type + folder type)', async () => {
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

  it('createFolder writes the folder and the folders above it, idempotently', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'p/q' }));
    expect([...folders().keys()].sort()).toEqual(['p', 'p/q']);
  });

  it('getFolder fails with NotFoundError for a missing path', async () => {
    const repo = makeRepo();
    expect(await failureOf(repo.getFolder('nowhere'))).toBeInstanceOf(NotFoundError);
  });

  it('type/module name validation rejects EdgeQL-injection-shaped values', () => {
    const dataSource = new GelDataSource({ url: API, branch: BRANCH, fetch: fake.fetch });
    expect(() =>
      new GelStorageRepository({
        dataSource,
        fileType: 'evil; DELETE ContentiaFile',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid EdgeQL identifier/);
    expect(() =>
      new GelStorageRepository({
        dataSource,
        moduleName: 'cms',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).not.toThrow();
  });
});
