import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageObjectContent } from 'contentia/storage';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { UpstashRedisDataSource } from './redis-datasource.js';
import { REMOVE_FOLDER_SCRIPT } from './redis-scripts.js';
import { UpstashRedisStorageRepository } from './redis-storage-repository.js';
import {
  createFakeUpstashRedis,
  FAKE_UPSTASH_URL,
  type FakeUpstashRedis,
  upstashRedisContractCase,
} from './testing/index.js';

runStorageRepositoryContract(upstashRedisContractCase);

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let redis: FakeUpstashRedis;

beforeEach(() => {
  redis = createFakeUpstashRedis();
});

const makeRepo = (namespace = 'contentia:storage') =>
  new UpstashRedisStorageRepository({
    url: FAKE_UPSTASH_URL,
    token: 'fake-token',
    fetch: redis.fetch,
    namespace,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
      json: {
        format: { mediaType: 'application/json' } as never,
        serializeDocumentFileContents: async content => JSON.stringify(content),
        deserializeDocumentFileContents: async raw => JSON.parse(raw) as StorageObjectContent,
      },
    },
    defaultFileExtension: 'md',
  });

/** `a/b` → `['a', 'b']`; `b` → `['', 'b']`. */
const parentAndName = (path: string): [string, string] => {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? ['', path] : [path.slice(0, slash), path.slice(slash + 1)];
};

/** Write an object as the repository's scripts do: its hash, and its entry in its folder's child index. */
const seedFile = (path: string, content: string, ext = 'md', namespace = 'contentia:storage') => {
  const [parent, name] = parentAndName(path);
  redis.run(['HSET', `${namespace}:file:${path}.${ext}`, 'content', content, 'revision', 1]);
  redis.run(['SADD', `${namespace}:children:${parent}`, `f:${name}.${ext}`]);
};

/** Write a folder as the repository's scripts do: its marker, and its entry in its parent's child index. */
const seedFolder = (path: string, namespace = 'contentia:storage') => {
  const [parent, name] = parentAndName(path);
  redis.run(['SET', `${namespace}:folder:${path}`, '']);
  redis.run(['SADD', `${namespace}:children:${parent}`, `d:${name}`]);
};

/** The `content` field of the object hash at `key`, or `undefined` when there is none. */
const contentAt = (key: string): string | undefined => {
  const value = redis.store.get(key);
  return value instanceof Map ? value.get('content') : undefined;
};

/** The error a promise rejects with; fails the test when it resolves. */
const failureOf = async (promise: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('UpstashRedisStorageRepository listing', () => {
  it('sorts numeric filenames naturally and strips extensions', async () => {
    seedFile('1', 'a');
    seedFile('2', 'b');
    seedFile('10', 'c');
    seedFile('11', 'd');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('classifies files as object-summary and explicit folders as folder-summary', async () => {
    seedFolder('notes');
    seedFile('notes/a', 'x');
    seedFile('top', 'y');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('lists a folder from its child index with one SMEMBERS and no SCAN', async () => {
    seedFolder('notes');
    seedFile('notes/a', 'x');
    seedFolder('notes/sub');
    redis.executed.length = 0;

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('notes', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type] as const))).toEqual({
      'notes/a': 'object-summary',
      'notes/sub': 'folder-summary',
    });
    expect(redis.executed.map(c => c[0])).toEqual(['EXISTS', 'SMEMBERS']);
  });
});

describe('UpstashRedisStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata).toEqual({ extension: 'md', revisionId: '1' });
    expect(redis.store.get('contentia:storage:file:hello.md')).toEqual(
      new Map([['content', 'hi'], ['revision', '1']]),
    );

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).toBe('2');
    expect(contentAt('contentia:storage:file:hello.md')).toBe('updated');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(redis.store.has('contentia:storage:file:hello.md')).toBe(false);
  });

  it('createObject writes the object and the folder markers above it in one EVAL', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );

    expect(redis.store.has('contentia:storage:folder:a')).toBe(true);
    expect(redis.store.has('contentia:storage:folder:a/b')).toBe(true);
    expect(redis.store.has('contentia:storage:file:a/b/c.md')).toBe(true);
    expect(redis.store.get('contentia:storage:children:')).toEqual(new Set(['d:a']));
    expect(redis.store.get('contentia:storage:children:a')).toEqual(new Set(['d:b']));
    expect(redis.store.get('contentia:storage:children:a/b')).toEqual(new Set(['f:c.md']));
    const writes = redis.commands.filter(c => ['SET', 'HSET', 'SADD', 'EVAL'].includes(String(c[0])));
    expect(writes.map(c => c[0])).toEqual(['EVAL']);
  });

  it('createFolder writes the markers and child index entries of the folder and the folders above it', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'p/q' }));
    expect(redis.store.get('contentia:storage:folder:p')).toBe('');
    expect(redis.store.get('contentia:storage:folder:p/q')).toBe('');
    expect(redis.store.get('contentia:storage:children:')).toEqual(new Set(['d:p']));
    expect(redis.store.get('contentia:storage:children:p')).toEqual(new Set(['d:q']));
    expect(redis.commands.map(c => c[0])).toEqual(['EVAL', 'EXISTS']);
  });

  it('removing the last object empties the child index, and the folder can then be removed', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));
    const first = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(first.done).toEqual({ removed: 1, skipped: 0 });
    expect(redis.store.has('contentia:storage:children:notes')).toBe(false);

    const second = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(second.done).toEqual({ removed: 1, skipped: 0 });
    expect(redis.store.has('contentia:storage:folder:notes')).toBe(false);
    expect(redis.store.has('contentia:storage:children:')).toBe(false);
  });

  it('rejects a second createObject for the same key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('createFolder writes a marker that subsequent listings expose', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(redis.store.get('contentia:storage:folder:notes')).toBe('');

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes']);
    expect(collected.data[0].type).toBe('folder-summary');
  });

  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(redis.store.has('contentia:storage:folder:notes')).toBe(true);
  });
});

describe('UpstashRedisStorageRepository pagination total (LCMS-186)', () => {
  it('Done.total reflects the aggregate count, not the page size', async () => {
    // Seed 5 files
    for (let i = 1; i <= 5; i++) {
      seedFile(String(i), `body-${i}`);
    }
    const repo = makeRepo();

    // Request page 1 with perPage=2 — should get 2 items but total=5
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { page: 1, perPage: 2 } }),
    );
    expect(collected.data).toHaveLength(2);
    expect(collected.done.total).toBe(5);
  });

  it('listAtoms Done.total also reflects aggregate count', async () => {
    for (let i = 1; i <= 5; i++) {
      seedFile(String(i), `body-${i}`);
    }
    const repo = makeRepo();

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtoms('', { depth: 1, pagination: { page: 1, perPage: 2 } }),
    );
    expect(collected.data).toHaveLength(2);
    expect(collected.done.total).toBe(5);
  });
});

describe('UpstashRedisStorageRepository multi-tenant', () => {
  it('honours `namespace` — tenants on the same Redis never see each other', async () => {
    const a = makeRepo('tenant-a:storage');
    const b = makeRepo('tenant-b:storage');

    await ContentiaTask.runPromise(
      a.createObject({ type: 'object', key: 'shared', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      b.createObject({ type: 'object', key: 'shared', content: { body: 'b' } }),
    );

    expect(contentAt('tenant-a:storage:file:shared.md')).toBe('a');
    expect(contentAt('tenant-b:storage:file:shared.md')).toBe('b');

    const fromA = await ContentiaTask.runPromise(a.getObject('shared'));
    const fromB = await ContentiaTask.runPromise(b.getObject('shared'));
    expect(fromA.content).toEqual({ body: 'a' });
    expect(fromB.content).toEqual({ body: 'b' });
  });
});

describe('UpstashRedisStorageRepository concurrent writes', () => {
  it('ifAbsent race: a create of the same key with another extension, committed first, fails ours', async () => {
    const repo = makeRepo();
    redis.raceBeforeWrite(other => {
      other.run(['HSET', 'contentia:storage:file:notes/x.json', 'content', '{"theirs":true}', 'revision', 1]);
    });
    expect(
      await failureOf(ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'ours' } }),
      )),
    ).toBeInstanceOf(EntryAlreadyExistsError);
    expect(redis.store.has('contentia:storage:file:notes/x.md')).toBe(false);
    expect(contentAt('contentia:storage:file:notes/x.json')).toBe('{"theirs":true}');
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
    expect(contentAt('contentia:storage:file:notes/x.md')).toBe('b');
  });

  it('ifVersion race: an update committed between the read and our EVAL fails ours', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    redis.raceBeforeWrite(other => {
      other.run(['HSET', 'contentia:storage:file:notes/x.md', 'content', 'theirs']);
      other.run(['HINCRBY', 'contentia:storage:file:notes/x.md', 'revision', 1]);
    });
    expect(
      await failureOf(ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'ours' }, metadata: created.metadata }),
      )),
    ).toBeInstanceOf(VersionMismatchError);
    expect(redis.store.get('contentia:storage:file:notes/x.md')).toEqual(
      new Map([['content', 'theirs'], ['revision', '2']]),
    );
  });

  it('updateObject of an object deleted since the read fails with NotFoundError and writes nothing', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    redis.raceBeforeWrite(other => other.run(['DEL', 'contentia:storage:file:notes/x.md']));
    expect(
      await failureOf(ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'ours' } }))),
    ).toBeInstanceOf(NotFoundError);
    expect(redis.store.has('contentia:storage:file:notes/x.md')).toBe(false);
  });

  it('ifEmpty race: a file committed into the folder after the lookup keeps the folder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    // The other client's createObject script: the object and its entry in the folder's child index.
    redis.raceBeforeWrite(other => {
      other.run(['HSET', 'contentia:storage:file:notes/late.md', 'content', 'theirs', 'revision', 1]);
      other.run(['SADD', 'contentia:storage:children:notes', 'f:late.md']);
    });
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors.map(e => e.constructor)).toEqual([ForbiddenError]);
    expect(redis.store.has('contentia:storage:folder:notes')).toBe(true);
    expect(contentAt('contentia:storage:file:notes/late.md')).toBe('theirs');
  });

  it('removeAtoms never issues SCAN: the folder check is SCARD on its child index', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'full/a', content: { body: 'x' } }));
    redis.executed.length = 0;

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full', 'full/a']));
    expect(result.done).toEqual({ removed: 2, skipped: 1 });
    const ran = redis.executed.map(c => String(c[0]));
    expect(ran).toContain('SCARD');
    expect(ran).not.toContain('SCAN');
    expect(REMOVE_FOLDER_SCRIPT).not.toMatch(/SCAN/);
  });
});

describe('UpstashRedisStorageRepository content and errors', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    seedFile('notes/x', '{not json', 'json');
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('a command Upstash rejects with HTTP 400 is InternalError carrying its message', async () => {
    redis.run(['SET', 'plain', 'string']);
    const dataSource = new UpstashRedisDataSource({ url: FAKE_UPSTASH_URL, token: 't', fetch: redis.fetch });
    const result = await dataSource.run(['HGET', 'plain', 'content']);
    expect(result._tag).toBe('Failure');
    const error = (result as { failure: unknown }).failure;
    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toContain('WRONGTYPE');
  });
});
