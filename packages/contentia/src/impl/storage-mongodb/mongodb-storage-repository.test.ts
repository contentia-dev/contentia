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

import { InMemoryMongoCollection, mongodbContractCase } from './testing/index.js';

import { MongoDataSource, type PipelineStage, type StorageDoc } from './mongodb-datasource.js';
import { MongoStorageRepository } from './mongodb-storage-repository.js';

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

/** What the driver throws when it can't reach the server. */
const networkError = (): Error => Object.assign(new Error('connection refused'), { name: 'MongoNetworkError' });

let collection: InMemoryMongoCollection;

const makeRepo = (c: InMemoryMongoCollection = collection): MongoStorageRepository =>
  new MongoStorageRepository({
    dataSource: new MongoDataSource({ collection: c }),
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

beforeEach(() => {
  collection = new InMemoryMongoCollection();
});

describe('MongoStorageRepository', () => {
  it('createObject + getObject round-trip stores doc with type/parent/name/extension', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');

    const stored = collection.store.get('notes/hello');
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

  it('createObject rejects duplicates via 11000 → EntryAlreadyExistsError', async () => {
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

  it('createObject writes a folder document for every ancestor', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/leaf', content: { body: 'x' } }));
    expect(collection.store.get('a/')).toMatchObject({ type: 'folder', parent: '', name: 'a' });
    expect(collection.store.get('a/b/')).toMatchObject({ type: 'folder', parent: 'a', name: 'b' });

    // A second object under the same folders finds them already there.
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/other', content: { body: 'y' } }));
    expect([...collection.store.values()].filter(d => d.type === 'folder')).toHaveLength(2);
  });

  it('createFolder writes its ancestors too', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'x/y/z' }));
    expect([...collection.store.keys()].sort()).toEqual(['x/', 'x/y/', 'x/y/z/']);
  });

  it('updateObject overwrites in place; getObject reads back', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    expect(collection.store.get('notes/x')?.content).toBe('b');
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.content).toEqual({ body: 'b' });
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
    expect(collection.store.get('notes/x')?.content).toBe('b');
  });

  it('ifAbsent race: createObject fails when the key is created in another extension between its check and its insert', async () => {
    collection.onceBeforeWrite(write => write.op === 'insertOne' && write.doc.type === 'file', () => {
      collection.store.set('race', {
        _id: 'race',
        type: 'file',
        parent: '',
        name: 'race',
        extension: 'json',
        content: '{"theirs":true}',
        revision: 'theirs',
      });
    });
    const error = await failureOf(ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'race', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
    expect([...collection.store.values()].filter(d => d.type === 'file')).toHaveLength(1);
    expect((await ContentiaTask.runPromise(makeRepo().getObject('race'))).content).toEqual({ theirs: true });
  });

  it('ifVersion race: updateObject fails when a write lands between its revision check and its replace', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    collection.onceBeforeWrite(write => write.op === 'replaceOne', () => {
      const stored = collection.store.get('notes/x')!;
      collection.store.set('notes/x', { ...stored, content: 'theirs', revision: 'theirs' });
    });
    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'mine' }, metadata: created.metadata }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(collection.store.get('notes/x')?.content).toBe('theirs');
  });

  it('updateObject without a revisionId still fails when a write lands between its read and its replace', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    collection.onceBeforeWrite(write => write.op === 'replaceOne', () => {
      const stored = collection.store.get('notes/x')!;
      collection.store.set('notes/x', { ...stored, content: 'theirs', revision: 'theirs' });
    });
    const error = await failureOf(ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'mine' } }),
    ));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(collection.store.get('notes/x')?.content).toBe('theirs');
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
    expect(collection.store.get('notes/x')?.content).toBe('again');
  });

  it('updateObject updates a file document that has no revision field and gives it one', async () => {
    collection.store.set('legacy', { _id: 'legacy', type: 'file', parent: '', name: 'legacy', content: 'a' });
    const repo = makeRepo();
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'legacy', content: { body: 'b' } }));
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

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    collection.store.set('broken', {
      _id: 'broken',
      type: 'file',
      parent: '',
      name: 'broken',
      extension: 'json',
      content: '{not json',
      revision: 'r',
    });
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getObject('broken')))).toBeInstanceOf(InvalidData);
  });

  it('removeAtoms packs into a single deleteMany({_id: {$in: ...}}) call', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    collection.calls.deleteMany = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // The distinctive single-roundtrip property — irrespective of N.
    expect(collection.calls.deleteMany).toBe(1);
    // Only the `notes` folder document is left.
    expect([...collection.store.keys()]).toEqual(['notes/']);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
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

  it('removeAtoms removes an empty explicit folder key and emits it (LCMS-184)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'my-folder' }));
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['my-folder']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(removed.data).toEqual(['my-folder']);
    expect(removed.recoverableErrors.length).toBe(0);
    expect(collection.store.has('my-folder/')).toBe(false);
  });

  it('removeAtoms emits ForbiddenError for a non-empty folder key (LCMS-184)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'my-folder' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'my-folder/child', content: { body: 'x' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['my-folder']),
    );
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.data.length).toBe(0);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('removeAtoms emits ForbiddenError for a folder that has children but no document', async () => {
    collection.store.set('bare/child', { _id: 'bare/child', type: 'file', parent: 'bare', name: 'child' });
    const removed = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['bare']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('removeAtoms fails, and deletes nothing, when a child probe fails', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'my-folder' }));
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'my-folder/child', content: { body: 'x' } }),
    );
    class Unreachable extends InMemoryMongoCollection {
      override async countDocuments(): Promise<number> {
        throw networkError();
      }
    }
    const failing = new Unreachable();
    for (const [id, doc] of collection.store) failing.store.set(id, doc);

    const error = await failureOf(ContentiaStream.runPromiseCollect(makeRepo(failing).removeAtoms(['my-folder'])));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(failing.store.has('my-folder/')).toBe(true);
  });

  it('removeAtoms fails, and deletes nothing, when a file probe fails', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'a', content: { body: 'a' } }));
    class Unreachable extends InMemoryMongoCollection {
      override async findOne(): Promise<StorageDoc | null> {
        throw networkError();
      }
    }
    const failing = new Unreachable();
    for (const [id, doc] of collection.store) failing.store.set(id, doc);

    const error = await failureOf(ContentiaStream.runPromiseCollect(makeRepo(failing).removeAtoms(['a'])));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(failing.store.has('a')).toBe(true);
  });

  it('getAtom propagates a failed lookup instead of reporting the key missing', async () => {
    class Unreachable extends InMemoryMongoCollection {
      override async countDocuments(): Promise<number> {
        throw networkError();
      }
    }
    const error = await failureOf(ContentiaTask.runPromise(makeRepo(new Unreachable()).getAtom('anything')));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('listAtomSummaries dispatches an aggregation pipeline; suppresses content', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    // Sniff the pipeline used.
    collection.calls.aggregate = 0;
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(collection.calls.aggregate).toBe(1);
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

  it('aggregation pipeline includes the $project: {content: 0} stage', async () => {
    // Intercept the pipeline stages handed to the collection.
    const captured: PipelineStage[][] = [];
    class SnoopCollection extends InMemoryMongoCollection {
      override aggregate(pipeline: PipelineStage[]) {
        captured.push(pipeline);
        return super.aggregate(pipeline);
      }
    }
    const repo = makeRepo(new SnoopCollection());
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'x', content: { body: 'x' } }),
    );
    await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(captured.length).toBeGreaterThan(0);
    const pipeline = captured.at(-1)!;
    expect(pipeline.some(s => '$match' in s)).toBe(true);
    expect(pipeline.some(s => '$sort' in s)).toBe(true);
    // *The* load-bearing stage — without it, listing pulls every body.
    expect(pipeline.some(s => '$project' in s && (s as { $project: Record<string, 0 | 1> }).$project.content === 0))
      .toBe(true);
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

  it('createFolder creates an explicit folder document', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect(collection.store.get('empty/')).toMatchObject({ type: 'folder', parent: '', name: 'empty' });

    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder also recognises a folder that has children but no document', async () => {
    collection.store.set('notes/x', { _id: 'notes/x', type: 'file', parent: 'notes', name: 'x' });
    const folder = await ContentiaTask.runPromise(makeRepo().getFolder('notes'));
    expect(folder.type).toBe('folder');
  });

  it('getFolder fails for a missing path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found/i);
  });
});

runStorageRepositoryContract(mongodbContractCase);
