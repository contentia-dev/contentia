import {
  ConflictError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  TooManyRequestsError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { describe, expect, it } from 'vitest';

import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';
import { DdbStorageRepository } from './ddb-storage-repository.js';
import { ddbContractCase, inMemoryDynamoDBCommands, InMemoryDynamoDBDocumentClient } from './testing/index.js';

runStorageRepositoryContract(ddbContractCase);

const TABLE = 'storage-table';

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
};

const setup = (
  options: { partitionPrefix?: string, maxPageItems?: number, registry?: typeof serializerRegistry } = {},
) => {
  const client = new InMemoryDynamoDBDocumentClient({
    tables: { [TABLE]: { partitionKey: 'PK', sortKey: 'SK' } },
    maxPageItems: options.maxPageItems,
  });
  const makeRepo = (partitionPrefix = options.partitionPrefix ?? 'STORAGE#') =>
    new DdbStorageRepository({
      client,
      commands: inMemoryDynamoDBCommands,
      tableName: TABLE,
      partitionPrefix,
      serializerRegistry: options.registry ?? serializerRegistry,
      defaultFileExtension: 'md',
    });
  const rows = client.table(TABLE);

  const partition = (pk: string) => {
    let rowsInPartition = rows.get(pk);
    if (!rowsInPartition) rows.set(pk, rowsInPartition = new Map());
    return rowsInPartition;
  };
  const seedFile = (parent: string, name: string, content = '', extension = 'md'): void => {
    const pk = `STORAGE#${parent}`;
    partition(pk).set(name, {
      PK: pk,
      SK: name,
      Type: 'file',
      Content: content,
      Extension: extension,
      CreatedAt: new Date('2026-05-01').toISOString(),
      UpdatedAt: new Date('2026-05-01').toISOString(),
      ETag: `etag-seed-${parent}-${name}`,
    });
  };
  const seedFolder = (parent: string, name: string): void => {
    const pk = `STORAGE#${parent}`;
    partition(pk).set(name, {
      PK: pk,
      SK: name,
      Type: 'folder',
      CreatedAt: new Date('2026-05-01').toISOString(),
      UpdatedAt: new Date('2026-05-01').toISOString(),
      ETag: `etag-seed-folder-${parent}-${name}`,
    });
  };

  return { client, repo: makeRepo(), makeRepo, rows, seedFile, seedFolder };
};

const listAll = { depth: 1, pagination: { offset: 0, limit: 100 } };

describe('DdbStorageRepository listing', () => {
  it('sorts numeric filenames naturally and strips extensions', async () => {
    const { repo, seedFile, seedFolder } = setup();
    seedFolder('', 'root-marker'); // satisfy folderExists for root
    seedFile('', '1.md');
    seedFile('', '2.md');
    seedFile('', '10.md');
    seedFile('', '11.md');

    const collected = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', listAll));

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11', 'root-marker']);
  });

  it('classifies files as object-summary and folders as folder-summary', async () => {
    const { repo, seedFile, seedFolder } = setup();
    seedFolder('', 'notes');
    seedFile('notes', 'a.md');
    seedFile('', 'top.md');

    const collected = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', listAll));
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('reports a missing folder as a recoverable NotFoundError, not a fatal failure', async () => {
    const { repo } = setup();
    const collected = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('does/not/exist', listAll));
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('follows LastEvaluatedKey through every Query page', async () => {
    const { client, repo, seedFile } = setup({ maxPageItems: 2 });
    for (const name of ['a.md', 'b.md', 'c.md', 'd.md', 'e.md']) seedFile('', name);

    const collected = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', listAll));

    expect(collected.data.map(s => s.key)).toEqual(['a', 'b', 'c', 'd', 'e']);
    const queries = client.sent.filter(c => c instanceof inMemoryDynamoDBCommands.QueryCommand) as Array<
      InstanceType<typeof inMemoryDynamoDBCommands.QueryCommand>
    >;
    expect(queries.some(q => q.input.ExclusiveStartKey !== undefined)).toBe(true);
  });
});

describe('DdbStorageRepository reads', () => {
  it('resolves an extension-free key to its own row, not a dotted sibling', async () => {
    const { repo, seedFile } = setup();
    // `begins_with(SK, "v1.")` matches all three rows; only `v1.md` is `v1`.
    seedFile('', 'v1.2.md', 'two');
    seedFile('', 'v1.10.md', 'ten');
    seedFile('', 'v1.md', 'one');

    const object = await ContentiaTask.runPromise(repo.getObject('v1'));
    expect(object.content).toEqual({ body: 'one' });
    expect((await ContentiaTask.runPromise(repo.getObject('v1.2'))).content).toEqual({ body: 'two' });
  });

  it('finds a row that sits past the first Query page', async () => {
    const { repo, seedFile } = setup({ maxPageItems: 1 });
    seedFile('', 'a.b.md', 'b');
    seedFile('', 'a.c.md', 'c');
    seedFile('', 'a.md', 'a'); // sorts after both siblings ('b' < 'c' < 'm'): page 3

    const object = await ContentiaTask.runPromise(repo.getObject('a'));
    expect(object.content).toEqual({ body: 'a' });
  });

  it('creates an object whose key is a dotted sibling of an existing one', async () => {
    const { repo } = setup();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'v1.2', content: { body: 'two' } }));
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'v1', content: { body: 'one' } }),
    );
    expect(created.content).toEqual({ body: 'one' });
  });

  it('reads with ConsistentRead so a write is visible to the readback after it', async () => {
    const { client, repo } = setup();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b', content: { body: 'x' } }));
    await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('a', listAll));

    const { GetCommand, QueryCommand } = inMemoryDynamoDBCommands;
    const reads = client.sent.filter(c => c instanceof GetCommand || c instanceof QueryCommand) as Array<
      InstanceType<typeof GetCommand> | InstanceType<typeof QueryCommand>
    >;
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(c => c.input.ConsistentRead === true)).toBe(true);
  });
});

describe('DdbStorageRepository CRUD round-trip', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const { repo, rows } = setup();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    expect(rows.get('STORAGE#')?.get('hello.md')).toBeTruthy();

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(rows.get('STORAGE#')?.get('hello.md')).toBeUndefined();
  });

  it('createObject auto-creates ancestor folder markers for deep keys', async () => {
    const { repo, rows } = setup();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'deep' } }),
    );
    expect(rows.get('STORAGE#')?.get('a')?.Type).toBe('folder');
    expect(rows.get('STORAGE#a')?.get('b')?.Type).toBe('folder');
    expect(rows.get('STORAGE#a/b')?.get('c.md')?.Type).toBe('file');
  });

  it('rejects a second createObject for the same key', async () => {
    const { repo } = setup();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'one' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'hello', content: { body: 'two' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('createFolder writes a folder marker that subsequent listings expose', async () => {
    const { repo, rows } = setup();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(rows.get('STORAGE#')?.get('notes')?.Type).toBe('folder');

    const collected = await ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', listAll));
    expect(collected.data.map(s => s.key)).toEqual(['notes']);
    expect(collected.data[0].type).toBe('folder-summary');
  });

  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const { repo, rows } = setup();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(rows.get('STORAGE#')?.get('notes')).toBeTruthy();
  });

  it('removes an empty folder and reports a missing key as skipped with NotFoundError', async () => {
    const { repo, rows } = setup();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'nope']));
    expect(result.data).toEqual(['empty']);
    expect(result.done).toEqual({ removed: 1, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
    expect(rows.get('STORAGE#')?.get('empty')).toBeUndefined();
  });

  it('does not overwrite an object when reading its current row fails', async () => {
    const { client, rows, seedFile } = setup();
    seedFile('', 'hello.md', 'one');
    const throttled = new DdbStorageRepository({
      client: {
        send: async command => {
          if (command instanceof inMemoryDynamoDBCommands.QueryCommand) {
            throw Object.assign(new Error('Rate exceeded'), {
              name: 'ThrottlingException',
              $metadata: { httpStatusCode: 400 },
            });
          }
          return client.send(command);
        },
      },
      commands: inMemoryDynamoDBCommands,
      tableName: TABLE,
      serializerRegistry,
      defaultFileExtension: 'md',
    });

    await expect(
      ContentiaTask.runPromise(throttled.updateObject({ key: 'hello', content: { body: 'two' } })),
    ).rejects.toThrow(TooManyRequestsError);
    expect(rows.get('STORAGE#')?.get('hello.md')?.Content).toBe('one');
  });
});

describe('DdbStorageRepository with a table that does not exist', () => {
  const missingTable = () => {
    const { client } = setup();
    return new DdbStorageRepository({
      client,
      commands: inMemoryDynamoDBCommands,
      tableName: 'no-such-table',
      serializerRegistry,
      defaultFileExtension: 'md',
    });
  };

  it('fails reads with InternalError, not NotFoundError', async () => {
    const repo = missingTable();
    const error = await ContentiaTask.runPromise(repo.getObject('hello')).catch(e => e);
    expect(error).toBeInstanceOf(InternalError);
    expect(String(error.message)).toMatch(/no-such-table/);
    await expect(ContentiaTask.runPromise(repo.getAtom('hello'))).rejects.toThrow(InternalError);
    await expect(
      ContentiaStream.runPromiseCollect(repo.listAtomSummaries('', listAll)),
    ).rejects.toThrow(InternalError);
  });

  it('fails writes and deletes with InternalError instead of treating the key as free or missing', async () => {
    const repo = missingTable();
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'x' } })),
    ).rejects.toThrow(InternalError);
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(InternalError);
  });
});

describe('DdbStorageRepository multi-tenant', () => {
  it('honours partitionPrefix — tenants never see each other', async () => {
    const { makeRepo, rows } = setup();
    const tenantA = makeRepo('TENANT_A#');
    const tenantB = makeRepo('TENANT_B#');

    await ContentiaTask.runPromise(
      tenantA.createObject({ type: 'object', key: 'shared', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      tenantB.createObject({ type: 'object', key: 'shared', content: { body: 'b' } }),
    );

    const a = await ContentiaTask.runPromise(tenantA.getObject('shared'));
    const b = await ContentiaTask.runPromise(tenantB.getObject('shared'));
    expect(a.content).toEqual({ body: 'a' });
    expect(b.content).toEqual({ body: 'b' });
    expect(rows.has('TENANT_A#')).toBe(true);
    expect(rows.has('TENANT_B#')).toBe(true);
  });
});

describe('DdbStorageRepository under concurrent writers', () => {
  const markdownAndJson = {
    ...serializerRegistry,
    json: {
      format: { mediaType: 'application/json' } as never,
      serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
      deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as { body: string },
    },
  } as unknown as typeof serializerRegistry;

  it('declares ifAbsent and ifVersion enforced, ifEmpty best-effort', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(setup().repo.getCapabilities());
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'best-effort' });
  });

  it('ifAbsent: a create that lands after the existence probe makes this create fail', async () => {
    const { client, repo, makeRepo, rows } = setup();
    client.beforeNextWrite(async () => {
      await ContentiaTask.runPromise(
        makeRepo().createObject({ type: 'object', key: 'race', content: { body: 'rival' } }),
      );
    });

    const error = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'race', content: { body: 'mine' } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(rows.get('STORAGE#')?.get('race.md')?.Content).toBe('rival');
  });

  it('ifAbsent: a racing create of the same key under another extension makes this create fail', async () => {
    const { client, repo, makeRepo, rows } = setup({ registry: markdownAndJson });
    client.beforeNextWrite(async () => {
      await ContentiaTask.runPromise(
        makeRepo().createObject({
          type: 'object',
          key: 'race',
          content: { body: 'rival' },
          metadata: { extension: 'json' },
        }),
      );
    });

    const error = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'race', content: { body: 'mine' } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect(rows.get('STORAGE#')?.get('race.md')).toBeUndefined();
    expect(rows.get('STORAGE#')?.get('race.json')?.Content).toBe(JSON.stringify({ body: 'rival' }));
    expect(client.sent.some(c => c instanceof inMemoryDynamoDBCommands.TransactWriteCommand)).toBe(true);
  });

  it('ifVersion: an update that lands after this update read the row makes this update fail', async () => {
    const { client, repo, makeRepo, rows } = setup();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'race', content: { body: 'v1' } }),
    );
    const base = created.metadata?.revisionId;
    client.beforeNextWrite(async () => {
      await ContentiaTask.runPromise(
        makeRepo().updateObject({ key: 'race', content: { body: 'rival' }, metadata: { revisionId: base } }),
      );
    });

    const error = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'race', content: { body: 'mine' }, metadata: { revisionId: base } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(rows.get('STORAGE#')?.get('race.md')?.Content).toBe('rival');
  });

  it('an update without a revisionId does not write back a row removed after the read', async () => {
    const { client, repo, makeRepo, rows } = setup();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'gone', content: { body: 'v1' } }));
    client.beforeNextWrite(async () => {
      await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['gone']));
    });

    const error = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'gone', content: { body: 'mine' } }),
    ).catch(e => e);

    expect(error).toBeInstanceOf(NotFoundError);
    expect(rows.get('STORAGE#')?.get('gone.md')).toBeUndefined();
  });

  it('reports a transaction cancelled by a concurrent transaction as a ConflictError', async () => {
    const { client } = setup({ registry: markdownAndJson });
    const repo = new DdbStorageRepository({
      client: {
        send: async command => {
          if (command instanceof inMemoryDynamoDBCommands.TransactWriteCommand) {
            throw Object.assign(new Error('Transaction cancelled [TransactionConflict, None]'), {
              name: 'TransactionCanceledException',
              $metadata: { httpStatusCode: 400 },
              CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
            });
          }
          return client.send(command);
        },
      },
      commands: inMemoryDynamoDBCommands,
      tableName: TABLE,
      serializerRegistry: markdownAndJson,
      defaultFileExtension: 'md',
    });

    const error = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'busy', content: { body: 'x' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ConflictError);
  });
});

describe('DdbStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const { client, rows } = setup();
    rows.set(
      'STORAGE#',
      new Map([['broken.json', {
        PK: 'STORAGE#',
        SK: 'broken.json',
        Type: 'file',
        Content: '{not json',
        Extension: 'json',
        CreatedAt: new Date('2026-05-01').toISOString(),
        UpdatedAt: new Date('2026-05-01').toISOString(),
        ETag: 'etag-broken',
      }]]),
    );
    const repo = new DdbStorageRepository({
      client,
      commands: inMemoryDynamoDBCommands,
      tableName: TABLE,
      serializerRegistry: { json: jsonSerializer },
      defaultFileExtension: 'json',
    });

    const error = await ContentiaTask.runPromise(repo.getObject('broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});
