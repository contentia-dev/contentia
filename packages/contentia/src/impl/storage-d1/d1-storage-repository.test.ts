import * as Result from 'effect/Result';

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
import type { StorageSerializerRegistry } from 'contentia/storage';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { D1StorageRepository } from './d1-storage-repository.js';
import {
  createD1Fake,
  D1_FAKE_ACCOUNT_ID,
  D1_FAKE_API_URL,
  D1_FAKE_TOKEN,
  d1ContractCase,
  type D1Fake,
  type D1FakeRow,
  d1RowKey,
  makeD1FakeRepository,
} from './testing/index.js';

runStorageRepositoryContract(d1ContractCase);

const serializerRegistry: StorageSerializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async raw => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async content => JSON.stringify(content),
    deserializeDocumentFileContents: async raw => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 100 };

let fake: D1Fake;
let repo: D1StorageRepository;

beforeEach(() => {
  fake = createD1Fake();
  repo = makeD1FakeRepository(fake, { serializerRegistry, defaultFileExtension: 'md' });
});

const row = (parentKey: string, name: string): D1FakeRow | undefined => fake.rows.get(d1RowKey(parentKey, name));

const seed = (parentKey: string, name: string, fields: Partial<D1FakeRow> = {}) => {
  const isFile = fields.type !== 'folder';
  fake.rows.set(d1RowKey(parentKey, name), {
    parent_key: parentKey,
    name,
    stem: isFile ? name.slice(0, name.lastIndexOf('.')) : null,
    type: 'file',
    extension: isFile ? name.slice(name.lastIndexOf('.') + 1) : null,
    content: isFile ? 'seeded' : null,
    created_at: '2026-05-01T00:00:00.000Z',
    updated_at: '2026-05-01T00:00:00.000Z',
    etag: `seed-${name}`,
    ...fields,
  });
};

const create = (key: string, body = key) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body } }));

type Query = { sql: string, params: unknown[] };

/**
 * Another writer commits `write` once, just before the first request that
 * carries a matching statement runs: after the repository's lookup, before
 * its write. D1 runs one write at a time, so a concurrent write lands before
 * or after the repository's request, never inside it.
 */
const raceBefore = (match: string | ((query: Query) => boolean), write: () => void): void => {
  const matches = typeof match === 'string' ? (query: Query) => query.sql.startsWith(match) : match;
  let done = false;
  fake.respond = query => {
    if (!done && matches(query)) {
      done = true;
      write();
    }
    return undefined;
  };
};

const isObjectInsert = (query: Query): boolean => query.sql.startsWith('INSERT') && query.sql.includes('stem');

/** The fatal error a task fails with (a defect rejects instead, failing the test). */
const failureOf = async <A>(task: ContentiaTask.ContentiaTask<A>) => {
  const result = await ContentiaTask.runPromiseResult(task);
  if (Result.isSuccess(result)) throw new Error('expected the task to fail');
  return result.failure;
};

describe('D1StorageRepository constructor', () => {
  it('rejects table names that could break the SQL (no parameter binding for identifiers)', () => {
    expect(() =>
      new D1StorageRepository({
        auth: { apiToken: D1_FAKE_TOKEN },
        accountId: D1_FAKE_ACCOUNT_ID,
        databaseId: 'db',
        fetch: fake.fetch,
        tableName: 'not safe; DROP TABLE x; --',
        serializerRegistry,
        defaultFileExtension: 'md',
      })
    ).toThrow(/^.*tableName.*A-Za-z/);
  });
});

describe('D1StorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const created = await create('hello', 'hi');
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    expect(row('', 'hello.md')?.content).toBe('hi');

    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'updated' } }));
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(row('', 'hello.md')).toBeUndefined();
  });

  it('handles basenames longer than a D1 LIKE pattern allows', async () => {
    const longName = 'a-very-long-basename-that-is-well-over-fifty-bytes-long';
    const multibyte = 'ü'.repeat(30); // 60 bytes in UTF-8
    for (const name of [longName, multibyte]) {
      const key = `notes/${name}`;
      await create(key, 'one');
      expect((await ContentiaTask.runPromise(repo.getObject(key))).content).toEqual({ body: 'one' });
      expect(await failureOf(repo.createObject({ type: 'object', key, content: { body: 'dup' } })))
        .toBeInstanceOf(EntryAlreadyExistsError);
      await ContentiaTask.runPromise(repo.updateObject({ key, content: { body: 'two' } }));
      expect((await ContentiaTask.runPromise(repo.getAtom(key))).type).toBe('object');
      const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms([key]));
      expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    }
  });

  it('the object lookup matches the exact basename, not a prefix of a longer one', async () => {
    seed('', 'hello.world.md');
    seed('', 'hello-there.md');
    expect(await failureOf(repo.getObject('hello'))).toBeInstanceOf(NotFoundError);
    seed('', 'hello.md', { content: 'found' });
    expect((await ContentiaTask.runPromise(repo.getObject('hello'))).content).toEqual({ body: 'found' });
  });

  it('createObject writes the folder rows and the object in one batch request', async () => {
    await create('a/b/c', 'deep');
    const writes = fake.requests.filter(r => r.statements.some(q => q.sql.startsWith('INSERT')));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.batch).toBe(true);
    expect(writes[0]!.statements).toHaveLength(2);
  });

  it('auto-creates ancestor folder rows for deep keys, keeping existing ones', async () => {
    seed('', 'a', { type: 'folder', created_at: '2020-01-01T00:00:00.000Z' });
    await create('a/b/c', 'deep');

    expect(row('', 'a')).toMatchObject({ type: 'folder', created_at: '2020-01-01T00:00:00.000Z' });
    expect(row('a', 'b')?.type).toBe('folder');
    expect(row('a/b', 'c.md')?.type).toBe('file');
  });

  it('creates the folder chain of a key deeper than one INSERT can bind', async () => {
    const key = Array.from({ length: 20 }, (_, i) => `l${i}`).join('/');
    await create(key, 'deep');
    expect([...fake.rows.values()].filter(r => r.type === 'folder')).toHaveLength(19);
  });

  it('rejects a duplicate createObject for the same key', async () => {
    await create('hello', 'one');
    expect(await failureOf(repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } })))
      .toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('rejects a createObject when the key exists with another extension', async () => {
    seed('', 'hello.json', { content: '{}' });
    expect(await failureOf(repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } })))
      .toBeInstanceOf(EntryAlreadyExistsError);
    expect(row('', 'hello.md')).toBeUndefined();
  });
});

describe('D1StorageRepository revisions', () => {
  it('updateObject with a stale revisionId fails with VersionMismatchError and writes nothing', async () => {
    const created = await create('notes/x', 'a');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(
      await failureOf(repo.updateObject({
        key: 'notes/x',
        content: { body: 'stale' },
        metadata: { revisionId: created.metadata!.revisionId! },
      })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(row('notes', 'x.md')?.content).toBe('b');
  });

  it('updateObject with the current revisionId succeeds', async () => {
    const created = await create('notes/x', 'a');
    const updated = await ContentiaTask.runPromise(repo.updateObject({
      key: 'notes/x',
      content: { body: 'b' },
      metadata: { revisionId: created.metadata!.revisionId! },
    }));
    expect(updated.content).toEqual({ body: 'b' });
  });

  it('a blind update that races another write is applied on top of it', async () => {
    await create('notes/x', 'a');
    let raced = false;
    fake.respond = query => {
      if (query.sql.startsWith('UPDATE') && !raced) {
        raced = true;
        fake.rows.set(d1RowKey('notes', 'x.md'), { ...row('notes', 'x.md')!, content: 'theirs', etag: 'other' });
      }
      return undefined;
    };
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'mine' } }));
    expect(updated.content).toEqual({ body: 'mine' });
    expect(updated.metadata?.revisionId).not.toBe('other');
  });
});

describe('D1StorageRepository concurrent writers', () => {
  it('ifAbsent: a create of the key with another extension, between lookup and insert, wins', async () => {
    raceBefore(isObjectInsert, () => seed('notes', 'race.json', { content: 'theirs' }));
    expect(await failureOf(repo.createObject({ type: 'object', key: 'notes/race', content: { body: 'mine' } })))
      .toBeInstanceOf(EntryAlreadyExistsError);
    expect(row('notes', 'race.json')?.content).toBe('theirs');
    expect(row('notes', 'race.md')).toBeUndefined();
    // The folder row was in the same batch, so it was rolled back with the object.
    expect(row('', 'notes')).toBeUndefined();
  });

  it('ifVersion: an update between the read and the UPDATE makes the stale update fail', async () => {
    const created = await create('notes/x', 'a');
    raceBefore('UPDATE', () => {
      fake.rows.set(d1RowKey('notes', 'x.md'), { ...row('notes', 'x.md')!, content: 'theirs', etag: 'other' });
    });
    expect(
      await failureOf(repo.updateObject({
        key: 'notes/x',
        content: { body: 'mine' },
        metadata: { revisionId: created.metadata!.revisionId! },
      })),
    ).toBeInstanceOf(VersionMismatchError);
    expect(row('notes', 'x.md')?.content).toBe('theirs');
  });

  it('ifEmpty: an object created in a folder between the lookup and the DELETE keeps the folder', async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'box' }));
    raceBefore('DELETE', () => seed('box', 'late.md'));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['box']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(row('', 'box')?.type).toBe('folder');
    expect(row('box', 'late.md')).toBeDefined();
  });

  it("ifEmpty: a folder removed between createObject's lookup and its write is created again", async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'box' }));
    // Lands right before the object INSERT, after the folder rows were written.
    raceBefore(isObjectInsert, () => fake.rows.delete(d1RowKey('', 'box')));
    await create('box/a', 'x');
    expect(row('', 'box')?.type).toBe('folder');
    expect(row('box', 'a.md')?.content).toBe('x');
  });
});

describe('D1StorageRepository removeAtoms', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    await create('notes/a', 'x');
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(row('', 'notes')?.type).toBe('folder');
  });

  it('removes an empty folder', async () => {
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(row('', 'empty')).toBeUndefined();
  });

  it('removes a folder together with everything in it when all of it is listed', async () => {
    await create('notes/sub/a', 'x');
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes', 'notes/sub', 'notes/sub/a']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect(fake.rows.size).toBe(0);
  });

  it('a row that disappears before its DELETE is reported as NotFoundError, not removed', async () => {
    await create('notes/a', 'x');
    fake.respond = query => {
      if (query.sql.startsWith('DELETE')) fake.rows.delete(d1RowKey('notes', 'a.md'));
      return undefined;
    };
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('reports a failing lookup for that key as its error, not NotFoundError', async () => {
    await create('notes/a', 'x');
    fake.respond = () => new Response('upstream down', { status: 502 });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('D1StorageRepository errors', () => {
  it('getObject surfaces a 503 as ServiceUnavailableError, not NotFoundError', async () => {
    await create('hello', 'x');
    fake.respond = () => new Response('overloaded', { status: 503 });
    expect(await failureOf(repo.getObject('hello'))).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not write when the existence check fails', async () => {
    fake.respond = query => query.sql.startsWith('SELECT') ? new Response('down', { status: 500 }) : undefined;
    expect(await failureOf(repo.createObject({ type: 'object', key: 'a/b', content: { body: 'x' } })))
      .toBeInstanceOf(ServiceUnavailableError);
    expect(fake.queries.some(q => q.sql.startsWith('INSERT'))).toBe(false);
  });

  it('a 404 from the API is a configuration error, not a missing key', async () => {
    const wrongDb = new D1StorageRepository({
      auth: { apiToken: D1_FAKE_TOKEN },
      accountId: D1_FAKE_ACCOUNT_ID,
      databaseId: 'no-such-db',
      apiUrl: D1_FAKE_API_URL,
      fetch: fake.fetch,
      serializerRegistry,
      defaultFileExtension: 'md',
    });
    expect(await failureOf(wrongDb.getObject('hello'))).toBeInstanceOf(InternalError);
  });

  it('an unreadable response body is an InternalError, not a crash', async () => {
    fake.respond = () => new Response('<html>gateway</html>', { status: 200 });
    expect(await failureOf(repo.getObject('hello'))).toBeInstanceOf(InternalError);
  });

  it('stored content the serializer cannot parse is InvalidData, not a crash', async () => {
    seed('', 'bad.json', { content: '{not json' });
    expect(await failureOf(repo.getObject('bad'))).toBeInstanceOf(InvalidData);
  });
});

describe('D1StorageRepository listing', () => {
  it('sorts numeric filenames naturally and strips extensions', async () => {
    for (const n of ['1', '2', '10', '11']) seed('', `${n}.md`);
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('classifies files as object-summary and folder markers as folder-summary', async () => {
    seed('', 'notes', { type: 'folder' });
    seed('notes', 'a.md');
    seed('', 'top.md');
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      notes: 'folder-summary',
      top: 'object-summary',
    });
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('does/not/exist', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});
