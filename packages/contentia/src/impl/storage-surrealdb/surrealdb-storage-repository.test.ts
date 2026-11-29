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

import { errorForStatement, SurrealDbDataSource } from './surrealdb-datasource.js';
import { SurrealDbStorageRepository } from './surrealdb-storage-repository.js';
import {
  createInMemorySurrealDb,
  type InMemorySurrealDb,
  SURREAL_API,
  SURREAL_DB,
  SURREAL_NS,
  SURREAL_TOKEN,
  surrealdbContractCase,
} from './testing/index.js';

runStorageRepositoryContract(surrealdbContractCase);

// ---------------------------------------------------------------------------
// Serializer registry.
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

let surreal: InMemorySurrealDb;

const makeRepo = (fetchImpl: typeof fetch = surreal.fetch): SurrealDbStorageRepository => {
  const ds = new SurrealDbDataSource({
    url: SURREAL_API,
    namespace: SURREAL_NS,
    database: SURREAL_DB,
    auth: { token: SURREAL_TOKEN },
    fetch: fetchImpl,
  });
  return new SurrealDbStorageRepository({
    dataSource: ds,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });
};

const surqlOf = (init?: RequestInit): string => (JSON.parse(init?.body as string) as { params: [string] }).params[0];

/** The fake, except that queries matching `when` get `response` instead. */
const answering = (when: (surql: string) => boolean, response: () => Response): typeof fetch => async (input, init) =>
  when(surqlOf(init)) ? response() : surreal.fetch(input, init);

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

beforeEach(() => {
  surreal = createInMemorySurrealDb();
});

describe('SurrealDbStorageRepository', () => {
  it('createObject + getObject round-trip stores a record with type:id', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toEqual(expect.any(String));

    // Verify the on-wire record id and stored value: the id carries no extension.
    const stored = surreal.store.get('contentia_file:notes/hello');
    expect(stored).toMatchObject({
      path: 'notes/hello.md',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
      type: 'file',
      revision: created.metadata?.revisionId,
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('every request goes to /rpc with the Surreal-NS and Surreal-DB headers and Bearer auth', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    expect(surreal.requests.length).toBeGreaterThan(0);
    for (const request of surreal.requests) {
      expect(request.headers['surreal-ns']).toBe(SURREAL_NS);
      expect(request.headers['surreal-db']).toBe(SURREAL_DB);
      expect(request.headers['authorization']).toBe(`Bearer ${SURREAL_TOKEN}`);
    }
  });

  it('variables travel as typed JSON, so a record value arrives as an object', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'x', content: { body: 'x' } }));
    const create = surreal.requests.find(r => r.surql.startsWith('CREATE') && r.vars['table'] === 'contentia_file');
    expect(create?.vars['id']).toBe('x');
    expect(create?.vars['value']).toMatchObject({ path: 'x.md', revision: expect.any(String) });
  });

  it('the data source requires a namespace and a database', () => {
    const options = { url: SURREAL_API, auth: { token: SURREAL_TOKEN }, fetch: surreal.fetch };
    expect(() => new SurrealDbDataSource({ ...options, namespace: '', database: SURREAL_DB })).toThrow(/namespace/);
    expect(() => new SurrealDbDataSource({ ...options, namespace: SURREAL_NS, database: '' })).toThrow(/database/);
  });

  it('an ERR statement of kind AlreadyExists maps to EntryAlreadyExistsError, whatever its message', () => {
    const error = errorForStatement({ status: 'ERR', time: '1ms', kind: 'AlreadyExists', result: 'Record taken' }, 'x');
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('createObject rejects duplicates via AlreadyExists → EntryAlreadyExistsError', async () => {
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

  it('createObject writes the missing ancestor folder records in one request', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/leaf', content: { body: 'x' } }));
    expect(surreal.store.get('contentia_folder:a')).toMatchObject({ type: 'folder', parent: '', name: 'a' });
    expect(surreal.store.get('contentia_folder:a/b')).toMatchObject({ type: 'folder', parent: 'a', name: 'b' });
    expect(surreal.requests.filter(r => r.surql.includes('CREATE') && r.vars['table_0'] === 'contentia_folder'))
      .toHaveLength(1);

    // A second object under the same folders finds them already there.
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/other', content: { body: 'y' } }));
    expect([...surreal.store.values()].filter(r => r.type === 'folder')).toHaveLength(2);
  });

  it('createObject fails, and writes no file, when a folder record cannot be written', async () => {
    const refusing = answering(
      surql => surql.includes('CREATE') && surql.includes('$table_0'),
      () =>
        new Response(
          JSON.stringify({
            id: 1,
            result: [{ status: 'ERR', time: '1ms', kind: 'NotAllowed', result: 'Not enough permissions' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo(refusing).createObject({ type: 'object', key: 'locked/x', content: { body: 'x' } }),
    ));
    expect(error).toBeInstanceOf(InternalError);
    expect(surreal.store.has('contentia_file:locked/x')).toBe(false);
  });

  it('updateObject uses UPDATE MERGE — partial patch keeps unchanged fields', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const original = surreal.store.get('contentia_file:notes/x')!;
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    const stored = surreal.store.get('contentia_file:notes/x');
    expect(stored?.content).toBe('b');
    // createdAt preserved across the MERGE.
    expect(stored?.createdAt).toBe(original.createdAt);
    expect(stored?.revision).not.toBe(original.revision);
    expect(updated.metadata?.revisionId).toBe(stored?.revision);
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
    expect(surreal.store.get('contentia_file:notes/x')?.content).toBe('b');
  });

  it('ifAbsent race: createObject fails when the key is created in another extension between its check and its CREATE', async () => {
    surreal.onceBeforeStatement(
      (statement, vars) => statement.startsWith('CREATE') && vars['table'] === 'contentia_file',
      () => {
        surreal.store.set('contentia_file:race', {
          id: 'contentia_file:race',
          path: 'race.json',
          parent: '',
          name: 'race',
          extension: 'json',
          content: '{"theirs":true}',
          type: 'file',
          revision: 'theirs',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      },
    );
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'race', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...surreal.store.keys()].filter(id => id.startsWith('contentia_file:'))).toEqual(['contentia_file:race']);
    expect((await ContentiaTask.runPromise(makeRepo().getObject('race'))).content).toEqual({ theirs: true });
  });

  it('ifVersion race: updateObject fails when a write lands between its revision check and its UPDATE', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    surreal.onceBeforeStatement(statement => statement.startsWith('UPDATE'), () => {
      const current = surreal.store.get('contentia_file:notes/x')!;
      surreal.store.set('contentia_file:notes/x', { ...current, content: 'theirs', revision: 'theirs' });
    });
    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'mine' }, metadata: created.metadata }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(surreal.store.get('contentia_file:notes/x')?.content).toBe('theirs');
  });

  it('updateObject without a revisionId still fails when a write lands between its read and its UPDATE', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    surreal.onceBeforeStatement(statement => statement.startsWith('UPDATE'), () => {
      const current = surreal.store.get('contentia_file:notes/x')!;
      surreal.store.set('contentia_file:notes/x', { ...current, content: 'theirs', revision: 'theirs' });
    });
    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(surreal.store.get('contentia_file:notes/x')?.content).toBe('theirs');
  });

  it('a revisionId from before a delete and re-create does not match the re-created object', async () => {
    const repo = makeRepo();
    const first = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x']));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'again' } }));

    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'stale' }, metadata: first.metadata }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(surreal.store.get('contentia_file:notes/x')?.content).toBe('again');
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    surreal.store.set('contentia_file:broken', {
      id: 'contentia_file:broken',
      path: 'broken.json',
      parent: '',
      name: 'broken',
      extension: 'json',
      content: '{not json',
      type: 'file',
      revision: 'r',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('broken')))).toBeInstanceOf(InvalidData);
  });

  it('updateObject updates a file record that has no revision field and gives it one', async () => {
    surreal.store.set('contentia_file:legacy', {
      id: 'contentia_file:legacy',
      path: 'legacy.md',
      parent: '',
      name: 'legacy',
      extension: 'md',
      content: 'a',
      type: 'file',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const updated = await ContentiaTask.runPromise(makeRepo().updateObject({ key: 'legacy', content: { body: 'b' } }));
    expect(updated.content).toEqual({ body: 'b' });
    expect(updated.metadata?.revisionId).toEqual(expect.any(String));
  });

  it('createOrUpdateObject gives an existing object a new revision', async () => {
    const repo = makeRepo();
    const first = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const second = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
    );
    expect(first.metadata?.revisionId).toEqual(expect.any(String));
    expect(second.metadata?.revisionId).not.toBe(first.metadata?.revisionId);
    expect(second.content).toEqual({ body: 'b' });
  });

  it('a failed lookup is never reported as a missing key', async () => {
    const down = makeRepo(answering(surql => surql.startsWith('SELECT'), () => new Response('oops', { status: 502 })));
    expect(await failureOf(ContentiaTask.runPromise(down.getObject('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(await failureOf(ContentiaTask.runPromise(down.getAtom('notes/x')))).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(ContentiaTask.runPromise(down.getFolder('notes')))).toBeInstanceOf(ServiceUnavailableError);

    const unauthorized = makeRepo(async () => new Response('Unauthorized', { status: 401 }));
    expect(await failureOf(ContentiaTask.runPromise(unauthorized.getAtom('notes/x'))))
      .toBeInstanceOf(AuthenticationError);
  });

  it('createObject fails, and writes nothing, when its existence probe fails', async () => {
    const down = makeRepo(answering(surql => surql.startsWith('SELECT'), () => new Response('oops', { status: 500 })));
    const error = await failureOf(ContentiaTask.runPromise(
      down.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    ));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(surreal.store.size).toBe(0);
  });

  it('a response body that is not JSON fails with InternalError', async () => {
    const garbled = makeRepo(async () => new Response('<html>proxy error</html>', { status: 200 }));
    expect(await failureOf(ContentiaTask.runPromise(garbled.getObject('notes/x')))).toBeInstanceOf(InternalError);
  });

  it('removeAtoms ships as ONE BEGIN/COMMIT transaction with N DELETE statements', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    surreal.stats.transactionWrites = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);

    // The last request is the transaction itself — it wraps the 3 DELETEs
    // in BEGIN/COMMIT.
    const last = surreal.requests.at(-1)!.surql;
    expect(last).toMatch(/BEGIN TRANSACTION/);
    expect(last).toMatch(/COMMIT TRANSACTION/);
    expect(surreal.stats.transactionWrites).toBe(3);
    // Only the `notes` folder record is left.
    expect([...surreal.store.keys()]).toEqual(['contentia_folder:notes']);
  });

  it('removeAtoms fails, and the transaction deletes nothing, when one of its DELETEs fails', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: k, content: { body: k } }));
    }
    // Break the second DELETE so the server rejects that statement.
    const breaking: typeof fetch = async (input, init) => {
      const body = JSON.parse(init?.body as string) as { params: [string, Record<string, unknown>] };
      if (body.params[0].startsWith('BEGIN')) {
        body.params[0] = body.params[0].replace('DELETE type::record($table_1', 'DELETE type::nothing($table_1');
      }
      return surreal.fetch(input, { ...init, body: JSON.stringify(body) });
    };
    const error = await failureOf(ContentiaStream.runPromiseCollect(makeRepo(breaking).removeAtoms(['a', 'b'])));
    expect(error).toBeInstanceOf(InternalError);
    expect(surreal.store.has('contentia_file:a')).toBe(true);
    expect(surreal.store.has('contentia_file:b')).toBe(true);
  });

  it('transaction renames vars to avoid collision between statements', async () => {
    // When two statements use $table and $path, the data source must
    // namespace them ($table_0, $path_0, $table_1, $path_1, …) so the
    // single set of variables doesn't get clobbered.
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'b', content: { body: 'b' } }),
    );
    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a', 'b']));
    const last = surreal.requests.at(-1)!.surql;
    expect(last).toContain('$table_0');
    expect(last).toContain('$id_0');
    expect(last).toContain('$table_1');
    expect(last).toContain('$id_1');
    expect(surreal.store.size).toBe(0);
  });

  it('removeAtoms reports missing keys as skipped without aborting', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an explicit empty folder and emits the key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    expect(surreal.store.has('contentia_folder:empty-folder')).toBe(true);

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(surreal.store.has('contentia_folder:empty-folder')).toBe(false);
  });

  it('removeAtoms returns ForbiddenError for a non-empty folder (has file children)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'docs' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'docs/readme', content: { body: 'hi' } }),
    );

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['docs']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // Folder record must still exist — we must not delete a non-empty folder.
    expect(surreal.store.has('contentia_folder:docs')).toBe(true);
  });

  it('removeAtoms returns ForbiddenError for a non-empty folder (has sub-folder children)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(surreal.store.has('contentia_folder:parent')).toBe(true);
  });

  it('removeAtoms returns ForbiddenError for a folder that has children but no record', async () => {
    surreal.store.set('contentia_file:bare/child', {
      id: 'contentia_file:bare/child',
      path: 'bare/child.md',
      parent: 'bare',
      name: 'child',
      type: 'file',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['bare']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('removeAtoms fails, and deletes nothing, when a child probe fails', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'docs/readme', content: { body: 'x' } }),
    );
    const down = makeRepo(
      answering(surql => surql.includes('WHERE parent'), () => new Response('oops', { status: 503 })),
    );
    const error = await failureOf(ContentiaStream.runPromiseCollect(down.removeAtoms(['docs'])));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(surreal.store.has('contentia_folder:docs')).toBe(true);
  });

  it('removeAtoms returns NotFoundError for a key that is neither a file nor a folder', async () => {
    const repo = makeRepo();
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['ghost/path']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms handles a mix of file, empty folder, non-empty folder, and missing keys', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/file', content: { body: 'x' } }),
    );
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'full' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'full/child', content: { body: 'y' } }),
    );

    const result = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['a/file', 'empty', 'full', 'nowhere']),
    );
    expect(result.done).toEqual({ removed: 2, skipped: 2 });
    expect([...result.data].sort()).toEqual(['a/file', 'empty']);
    const errorTypes = result.recoverableErrors.map(e => e.constructor.name).sort();
    expect(errorTypes).toEqual(['ForbiddenError', 'NotFoundError']);
  });

  it('listAtomSummaries dispatches two SELECTs and reconstructs children', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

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
    });
  });

  it('createFolder writes a record to the folder table; getFolder finds it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const stored = surreal.store.get('contentia_folder:empty');
    expect(stored).toMatchObject({
      type: 'folder',
      path: 'empty',
      name: 'empty',
    });
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('createFolder writes its ancestors too, and is idempotent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    expect([...surreal.store.keys()].sort()).toEqual(['contentia_folder:x', 'contentia_folder:x/y']);
  });

  it('getFolder recognises a folder that has children but no record', async () => {
    surreal.store.set('contentia_file:notes/x', {
      id: 'contentia_file:notes/x',
      path: 'notes/x.md',
      parent: 'notes',
      name: 'x',
      type: 'file',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const folder = await ContentiaTask.runPromise(makeRepo().getFolder('notes'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder fails for a missing path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found/i);
  });

  it('record references are built with type::record()', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    const writes = surreal.requests.filter(r => /^(CREATE|UPDATE|DELETE)/.test(r.surql));
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.surql).toContain('type::record(');
    expect(surreal.store.has('contentia_file:notes/hello')).toBe(true);
  });

  it('table name option is validated against an injection-safe regex', async () => {
    const ds = new SurrealDbDataSource({
      url: SURREAL_API,
      namespace: SURREAL_NS,
      database: SURREAL_DB,
      auth: { token: SURREAL_TOKEN },
      fetch: surreal.fetch,
    });
    expect(() =>
      new SurrealDbStorageRepository({
        dataSource: ds,
        fileTable: 'evil; DROP TABLE contentia_file --',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid SQL identifier/);
  });
});
