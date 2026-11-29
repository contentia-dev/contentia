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

import { Neo4jDataSource } from './neo4j-datasource.js';
import { Neo4jStorageRepository } from './neo4j-storage-repository.js';
import { API, createMockNeo4j, DATABASE, type MockNode, neo4jContractCase, PASS, USER } from './testing/index.js';

runStorageRepositoryContract(neo4jContractCase);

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

let mock: ReturnType<typeof createMockNeo4j>;

const dataSource = (fetchImpl: typeof fetch = mock.fetch) =>
  new Neo4jDataSource({
    url: API,
    database: DATABASE,
    auth: { basic: { username: USER, password: PASS } },
    fetch: fetchImpl,
  });

const makeRepo = (fetchImpl?: typeof fetch): Neo4jStorageRepository =>
  new Neo4jStorageRepository({
    dataSource: dataSource(fetchImpl),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

/** The Cypher of a statement, whitespace collapsed. */
const cypherOf = (s: { statement: string }): string => s.statement.replace(/\s+/g, ' ').trim();

const fileNode = (path: string, parent: string, name: string, extension: string, content: string): MockNode => ({
  labels: new Set(['ContentiaFile']),
  props: { path, parent, name, extension, content, revision: 1, createdAt: 'x', updatedAt: 'x' },
});

beforeEach(() => {
  mock = createMockNeo4j();
});

describe('Neo4jStorageRepository', () => {
  it('createObject writes a ContentiaFile node and links it to a ContentiaFolder via [:CHILD_OF]', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBe('1');
    expect(mock.nodes.get('ContentiaFile:notes/hello.md')?.props).toMatchObject({
      path: 'notes/hello.md',
      parent: 'notes',
      name: 'hello',
      extension: 'md',
      content: 'hi',
      revision: 1,
    });
    expect(mock.nodes.has('ContentiaFolder:notes')).toBe(true);
    expect(mock.edges).toEqual([{ from: 'notes/hello.md', to: 'notes', type: 'CHILD_OF' }]);
  });

  it('createObject at a nested key links every folder above it, in one tx/commit', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c/leaf', content: { body: 'x' } }));
    expect(mock.nodes.get('ContentiaFolder:a/b')?.props).toMatchObject({ name: 'b', parent: 'a' });
    expect([...mock.edges].sort((x, y) => x.from.localeCompare(y.from))).toEqual([
      { from: 'a/b', to: 'a', type: 'CHILD_OF' },
      { from: 'a/b/c', to: 'a/b', type: 'CHILD_OF' },
      { from: 'a/b/c/leaf.md', to: 'a/b/c', type: 'CHILD_OF' },
    ]);
    const writes = mock.batches.filter(b => b.some(s => cypherOf(s).startsWith('CREATE')));
    expect(writes).toHaveLength(1);

    const root = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', { depth: 1, pagination: PAGE }));
    expect(root.data.map(s => s.key)).toEqual(['a']);
    const a = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('a', { depth: 1, pagination: PAGE }));
    expect(a.data.map(s => s.key)).toEqual(['a/b']);
  });

  it('root-level files are NOT linked to any parent folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }));
    expect(mock.nodes.has('ContentiaFile:hello.md')).toBe(true);
    expect(mock.edges).toHaveLength(0);
    expect(mock.nodes.has('ContentiaFolder:')).toBe(false);
  });

  it('createObject + getObject round-trip via parent/name pattern match', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }));
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject rejects duplicates with EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('ifAbsent race: a create of the same key with another extension, committed first, fails ours', async () => {
    const repo = makeRepo();
    mock.raceBeforeWrite(graph => {
      graph.nodes.set('ContentiaFile:notes/x.json', fileNode('notes/x.json', 'notes', 'x', 'json', '{"theirs":true}'));
    });
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...mock.nodes.keys()]).toEqual(['ContentiaFile:notes/x.json']);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    mock.nodes.set('ContentiaFile:notes/x.json', fileNode('notes/x.json', 'notes', 'x', 'json', '{not json'));
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('updateObject SETs the content and raises the revision', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(updated.metadata?.revisionId).toBe('2');
    expect(mock.nodes.get('ContentiaFile:notes/x.md')?.props).toMatchObject({ content: 'b', revision: 2 });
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
    expect(mock.nodes.get('ContentiaFile:notes/x.md')?.props.content).toBe('b');
  });

  it('ifVersion race: an update committed before our write fails ours with VersionMismatchError', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    mock.raceBeforeWrite(graph => {
      const node = graph.nodes.get('ContentiaFile:notes/x.md')!;
      node.props.content = 'theirs';
      node.props.revision = 2;
    });
    const error = await failureOf(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: created.metadata }),
      ),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.nodes.get('ContentiaFile:notes/x.md')?.props).toMatchObject({ content: 'theirs', revision: 2 });
  });

  it('updateObject of a node deleted since the read fails with NotFoundError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    mock.raceBeforeWrite(graph => {
      graph.nodes.delete('ContentiaFile:notes/x.md');
    });
    const error = await failureOf(
      ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'ours' } })),
    );
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it('a failing lookup propagates instead of reading as "not found"', async () => {
    const failing: typeof fetch = async () => new Response('unavailable', { status: 503 });
    const repo = makeRepo(failing);
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(await failureOf(ContentiaTask.runPromise(repo.getAtom('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(
      await failureOf(
        ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
      ),
    ).toBeInstanceOf(ServiceUnavailableError);
    expect(await failureOf(ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x'])))).toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  it('removeAtoms ships as ONE tx/commit with N DETACH DELETE statements', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(mock.batches.at(-1)!.map(cypherOf)).toEqual(
      Array(3).fill('MATCH (f:ContentiaFile {path: $path}) DETACH DELETE f'),
    );
    for (const k of ['a', 'b', 'c']) expect(mock.nodes.has(`ContentiaFile:notes/${k}.md`)).toBe(false);
    expect(mock.nodes.has('ContentiaFolder:notes')).toBe(true);
    // DETACH DELETE took the [:CHILD_OF] relationships with it.
    expect(mock.edges).toHaveLength(0);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty ContentiaFolder and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(mock.nodes.has('ContentiaFolder:empty-folder')).toBe(false);
  });

  it('ifEmpty race: a file committed into the folder after the probe keeps the folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    mock.raceBeforeWrite(graph => {
      graph.nodes.set('ContentiaFile:notes/late.md', fileNode('notes/late.md', 'notes', 'late', 'md', 'theirs'));
      graph.edges.push({ from: 'notes/late.md', to: 'notes', type: 'CHILD_OF' });
    });
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(mock.nodes.has('ContentiaFolder:notes')).toBe(true);
    expect(mock.edges).toEqual([{ from: 'notes/late.md', to: 'notes', type: 'CHILD_OF' }]);
  });

  it('removeAtoms refuses a folder with a file or a sub-folder in it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes', 'parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 2 });
    expect(result.recoverableErrors.every(e => e instanceof ForbiddenError)).toBe(true);
    expect(mock.nodes.has('ContentiaFolder:notes')).toBe(true);
    expect(mock.nodes.has('ContentiaFolder:parent')).toBe(true);
  });

  it('a node with another label is not mistaken for a child', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'docs' }));
    mock.nodes.set('Other:unrelated', {
      labels: new Set(['Other']),
      props: { path: 'unrelated', parent: 'docs', name: 'unrelated' },
    });
    mock.nodes.set('Other:elsewhere', {
      labels: new Set(['Other']),
      props: { path: 'elsewhere', parent: 'ghost', name: 'elsewhere' },
    });
    expect(await failureOf(ContentiaTask.runPromise(repo.getFolder('ghost')))).toBeInstanceOf(NotFoundError);
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['docs']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
  });

  it('removeAtoms emits NotFoundError when key is neither file nor folder', async () => {
    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['nonexistent-key']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('listAtomSummaries uses incoming-edge pattern match against the parent folder', async () => {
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

  it('listAtomSummaries at root returns nodes with no outgoing [:CHILD_OF] edge', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/nested', content: { body: 'b' } }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key).sort()).toEqual(['notes', 'top']);
  });

  it('createFolder uses MERGE for idempotency, and links a nested folder to its parents', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y' }));
    expect([...mock.nodes.keys()].sort()).toEqual(['ContentiaFolder:x', 'ContentiaFolder:x/y']);
    expect(mock.edges).toEqual([{ from: 'x/y', to: 'x', type: 'CHILD_OF' }]);
  });

  it('getFolder fails with NotFoundError for a missing path', async () => {
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getFolder('nowhere')))).toBeInstanceOf(NotFoundError);
  });

  it('label validation rejects unsafe Cypher labels (no injection)', () => {
    expect(() =>
      new Neo4jStorageRepository({
        dataSource: dataSource(),
        fileLabel: 'Evil`); DROP DATABASE neo4j; (',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid Cypher label/);
  });

  it('relationship-type validation rejects unsafe types', () => {
    expect(() =>
      new Neo4jStorageRepository({
        dataSource: dataSource(),
        relationshipType: 'lowercase_bad', // must be UPPER_SNAKE_CASE
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid Cypher relationship type/);
  });
});
