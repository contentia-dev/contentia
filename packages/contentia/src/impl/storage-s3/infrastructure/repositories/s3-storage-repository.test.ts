import { describe, expect, it } from 'vitest';

import {
  ConflictError,
  ContentiaStream,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type { StorageSerializerRegistry } from 'contentia/storage';

import { jsonSerializer } from '../../../../serializers/storage-serializers-json/index.js';
import { InMemoryS3Client, inMemoryS3Commands } from '../../testing.js';
import { CREATED_AT_METADATA_KEY } from '../datasources/s3-datasource.js';
import { S3StorageRepository } from './s3-storage-repository.js';

const BUCKET = 'content';

const setup = (
  options: { keyPrefix?: string, conditionalWrites?: boolean, serializers?: StorageSerializerRegistry } = {},
) => {
  const client = new InMemoryS3Client();
  const repo = new S3StorageRepository(
    {
      client,
      bucket: BUCKET,
      commands: inMemoryS3Commands,
      keyPrefix: options.keyPrefix,
      conditionalWrites: options.conditionalWrites,
    },
    options.serializers ?? { json: jsonSerializer },
    'json',
  );
  return { client, repo, objects: client.bucket(BUCKET) };
};

/** The error a task fails with; fails the test when the task succeeds. */
const failureOf = async (task: PromiseLike<unknown>): Promise<{ code?: unknown }> => {
  try {
    await task;
  } catch (error) {
    return error as { code?: unknown };
  }
  throw new Error('expected the task to fail, and it succeeded');
};

/** Another client's write, sent straight to the bucket. */
const otherWriter = (client: InMemoryS3Client, key: string, content: object) => () =>
  client.send(new inMemoryS3Commands.PutObjectCommand({ Bucket: BUCKET, Key: key, Body: JSON.stringify(content) }));

const commandNames = (client: InMemoryS3Client) => client.sent.map(c => c.constructor.name);

describe('S3StorageRepository — timestamps', () => {
  it('reads createdAt/updatedAt from S3 LastModified and metadata', async () => {
    const { repo } = setup();
    const created = await repo.createObject({ key: 'posts/a', type: 'object', content: { n: 1 } });
    // A missing timestamp parses as NaN, so these still fail when it is absent.
    expect(Number.isNaN(Date.parse(created.createdAt ?? ''))).toBe(false);
    expect(Number.isNaN(Date.parse(created.updatedAt ?? ''))).toBe(false);
  });

  it('reads objects written by other tools (no contentia metadata) using LastModified', async () => {
    const { repo, objects } = setup();
    const lastModified = new Date('2026-03-04T05:06:07Z');
    objects.set('external.json', { body: '{"x":1}', metadata: {}, lastModified, etag: '"e"' });

    const object = await repo.getObject('external');
    expect(object.content).toEqual({ x: 1 });
    expect(object.createdAt).toBe(lastModified.toISOString());
    expect(object.updatedAt).toBe(lastModified.toISOString());
  });

  it('keeps createdAt across updateObject', async () => {
    const { repo } = setup();
    const created = await repo.createObject({ key: 'item', type: 'object', content: { v: 1 } });
    await repo.updateObject({ key: 'item', content: { v: 2 } });

    const after = await repo.getObject('item');
    expect(after.content).toEqual({ v: 2 });
    expect(after.createdAt).toBe(created.createdAt);
    expect(after.updatedAt).not.toBe(created.createdAt);
  });

  it('keeps createdAt across createOrUpdateObject overwrites', async () => {
    const { repo } = setup();
    const created = await repo.createObject({ key: 'item', type: 'object', content: { v: 1 } });
    await repo.createOrUpdateObject({ key: 'item', type: 'object', content: { v: 2 } });

    const after = await repo.getObject('item');
    expect(after.content).toEqual({ v: 2 });
    expect(after.createdAt).toBe(created.createdAt);
  });
});

describe('S3StorageRepository — requests', () => {
  it('writes ContentType and the created-at user metadata', async () => {
    const { repo, objects } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { n: 1 } });

    const stored = objects.get('a.json')!;
    expect(stored.contentType).toBe('application/json');
    expect(Number.isNaN(Date.parse(stored.metadata[CREATED_AT_METADATA_KEY]!))).toBe(false);
  });

  it('reads an object with a single GET', async () => {
    const { repo, client } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { n: 1 } });
    client.sent.length = 0;

    await repo.getObject('a');
    expect(commandNames(client)).toEqual(['GetObjectCommand']);
  });

  it('scopes every key under keyPrefix and hides it from callers', async () => {
    const { repo, objects } = setup({ keyPrefix: '/tenant-a/' });
    await repo.createObject({ key: 'docs/a', type: 'object', content: { n: 1 } });
    await repo.createFolder({ key: 'empty', type: 'folder' });

    expect([...objects.keys()].sort()).toEqual(['tenant-a/docs/a.json', 'tenant-a/empty/.keep']);
    const listed = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 2, pagination: { offset: 0, limit: 100 } }),
    );
    expect(listed.data.map(s => s.key).sort()).toEqual(['docs', 'docs/a', 'empty']);
    expect((await repo.getObject('docs/a')).key).toBe('docs/a');
  });
});

describe('S3StorageRepository — listing', () => {
  it('follows continuation tokens past a 1000-key page', async () => {
    const { repo, objects } = setup();
    for (let i = 0; i < 1005; i++) {
      objects.set(`many/item-${i}.json`, { body: '{}', metadata: {}, lastModified: new Date(), etag: '"e"' });
    }
    const listed = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('many', { depth: 1, pagination: { offset: 0, limit: 10 } }),
    );
    expect(listed.done.total).toBe(1005);
    expect(listed.data).toHaveLength(10);
  });

  it('treats an S3-console folder placeholder as an existing, empty folder', async () => {
    const { repo, objects } = setup();
    objects.set('uploads/', { body: '', metadata: {}, lastModified: new Date(), etag: '"e"' });

    const listed = await ContentiaStream.runPromiseCollect(
      repo.listAtoms('uploads', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(listed.data).toEqual([]);
    expect(listed.recoverableErrors).toEqual([]);
    expect((await repo.getFolder('uploads')).type).toBe('folder');
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const { repo } = setup();
    const listed = await ContentiaStream.runPromiseCollect(
      repo.listAtoms('nope', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(listed.done.total).toBe(0);
    expect(listed.recoverableErrors).toHaveLength(1);
    expect(listed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('S3StorageRepository — errors', () => {
  it('does not treat a 403 as a missing object', async () => {
    const client = new InMemoryS3Client();
    client.send = async () => {
      throw Object.assign(new Error('Forbidden'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    };
    const repo = new S3StorageRepository(
      { client, bucket: BUCKET, commands: inMemoryS3Commands },
      { json: jsonSerializer },
      'json',
    );
    await expect(repo.getObject('a').run()).rejects.toMatchObject({ code: 'internal_error' });
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const { repo, objects } = setup();
    objects.set('broken.json', { body: '{ not json', metadata: {}, lastModified: new Date(), etag: '"e"' });
    expect((await failureOf(repo.getObject('broken'))).code).toBe(InvalidData.CODE);
  });

  it('maps a 409 ConditionalRequestConflict on a create to a ConflictError', async () => {
    const { repo, client } = setup();
    client.beforeNext('PutObjectCommand', () => {
      throw Object.assign(new Error('conflict'), {
        name: 'ConditionalRequestConflict',
        $metadata: { httpStatusCode: 409 },
      });
    });
    expect((await failureOf(repo.createObject({ key: 'a', type: 'object', content: { n: 1 } }))).code)
      .toBe(ConflictError.CODE);
  });

  it('points at conditionalWrites when the store rejects conditional headers with 501', async () => {
    const { repo, client } = setup();
    client.beforeNext('PutObjectCommand', () => {
      throw Object.assign(new Error('NotImplemented'), { name: 'NotImplemented', $metadata: { httpStatusCode: 501 } });
    });
    const error = await failureOf(repo.createObject({ key: 'a', type: 'object', content: { n: 1 } }));
    expect(error.code).toBe(InternalError.CODE);
    expect((error as unknown as Error).message).toContain('conditionalWrites: false');
  });

  it('removeAtoms skips keys that do not exist', async () => {
    const { repo } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { n: 1 } });
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a', 'missing']));
    expect(removed.data).toEqual(['a']);
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
  });
});

describe('S3StorageRepository — concurrent writes', () => {
  it('createObject: a create that lands between the check and the PUT wins, and this one fails', async () => {
    const { repo, client } = setup();
    client.beforeNext('PutObjectCommand', otherWriter(client, 'race.json', { by: 'other' }));

    expect((await failureOf(repo.createObject({ key: 'race', type: 'object', content: { by: 'repo' } }))).code)
      .toBe(EntryAlreadyExistsError.CODE);
    expect((await repo.getObject('race')).content).toEqual({ by: 'other' });
  });

  it('updateObject: a write that lands between the check and the PUT wins, and this one fails', async () => {
    const { repo, client } = setup();
    const created = await repo.createObject({ key: 'race', type: 'object', content: { v: 1 } });
    client.beforeNext('PutObjectCommand', otherWriter(client, 'race.json', { by: 'other' }));

    const stale = repo.updateObject({ key: 'race', content: { by: 'repo' }, metadata: created.metadata });
    expect((await failureOf(stale)).code).toBe(VersionMismatchError.CODE);
    expect((await repo.getObject('race')).content).toEqual({ by: 'other' });
  });

  it('updateObject: a delete that lands between the check and the PUT is a NotFoundError', async () => {
    const { repo, client } = setup();
    const created = await repo.createObject({ key: 'gone', type: 'object', content: { v: 1 } });
    client.beforeNext(
      'PutObjectCommand',
      () => client.send(new inMemoryS3Commands.DeleteObjectCommand({ Bucket: BUCKET, Key: 'gone.json' })),
    );

    const update = repo.updateObject({ key: 'gone', content: { v: 2 }, metadata: created.metadata });
    expect((await failureOf(update)).code).toBe(NotFoundError.CODE);
    expect((await failureOf(repo.getObject('gone'))).code).toBe(NotFoundError.CODE);
  });

  it('reports the ETag as revisionId on every read and write', async () => {
    const { repo, objects } = setup();
    const created = await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    expect(created.metadata?.revisionId).toBe(objects.get('a.json')!.etag);
    const updated = await repo.updateObject({ key: 'a', content: { v: 2 }, metadata: created.metadata });
    expect(updated.metadata?.revisionId).toBe(objects.get('a.json')!.etag);
    expect((await repo.getObject('a')).metadata?.revisionId).toBe(updated.metadata?.revisionId);
  });

  it('an update without a revisionId is unconditional', async () => {
    const { repo, client } = setup();
    await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    client.beforeNext('PutObjectCommand', otherWriter(client, 'a.json', { by: 'other' }));

    await repo.updateObject({ key: 'a', content: { by: 'repo' } });
    expect((await repo.getObject('a')).content).toEqual({ by: 'repo' });
  });

  it('declares ifAbsent and ifVersion enforced with one extension and conditional writes on', async () => {
    const { writePreconditions } = await setup().repo.getCapabilities();
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'best-effort' });
  });

  it('declares ifAbsent best-effort when several extensions are registered', async () => {
    const { repo } = setup({ serializers: { json: jsonSerializer, txt: jsonSerializer } });
    const { writePreconditions } = await repo.getCapabilities();
    expect(writePreconditions).toMatchObject({ ifAbsent: 'best-effort', ifVersion: 'enforced' });
  });

  it('with conditionalWrites off, sends no conditional headers and declares best-effort', async () => {
    const { repo, client } = setup({ conditionalWrites: false });
    const created = await repo.createObject({ key: 'a', type: 'object', content: { v: 1 } });
    await repo.updateObject({ key: 'a', content: { v: 2 }, metadata: created.metadata });

    const puts = client.sent.filter((c): c is InstanceType<typeof inMemoryS3Commands.PutObjectCommand> =>
      c instanceof inMemoryS3Commands.PutObjectCommand
    );
    expect(puts).toHaveLength(2);
    expect(puts.every(p => p.input.IfNoneMatch === undefined && p.input.IfMatch === undefined)).toBe(true);
    expect((await repo.getCapabilities()).writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
    const stale = repo.updateObject({ key: 'a', content: { v: 3 }, metadata: created.metadata });
    expect((await failureOf(stale)).code).toBe(VersionMismatchError.CODE);
  });
});

describe('S3StorageRepository — removing folders', () => {
  it('refuses a folder with an object in it and keeps the object', async () => {
    const { repo } = setup();
    await repo.createObject({ key: 'posts/a', type: 'object', content: { n: 1 } });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['posts']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect((await repo.getObject('posts/a')).content).toEqual({ n: 1 });
  });

  it('refuses a folder whose only content is a subfolder', async () => {
    const { repo, objects } = setup();
    await repo.createFolder({ key: 'posts', type: 'folder' });
    await repo.createFolder({ key: 'posts/drafts', type: 'folder' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['posts']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect([...objects.keys()].sort()).toEqual(['posts/.keep', 'posts/drafts/.keep']);
  });

  it('removes an empty folder: its .keep marker and a console placeholder', async () => {
    const { repo, objects } = setup();
    await repo.createFolder({ key: 'empty', type: 'folder' });
    objects.set('empty/', { body: '', metadata: {}, lastModified: new Date(), etag: '"e"' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(objects.size).toBe(0);
  });

  it('never deletes an object written into the folder between the check and the delete', async () => {
    const { repo, client } = setup();
    await repo.createFolder({ key: 'empty', type: 'folder' });
    client.beforeNext('DeleteObjectCommand', otherWriter(client, 'empty/late.json', { late: true }));

    await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty']));
    expect((await repo.getObject('empty/late')).content).toEqual({ late: true });
  });
});
