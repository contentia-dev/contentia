import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { ContentfulStorageRepository } from './contentful-storage-repository.js';
import {
  ACCESS_TOKEN,
  API_URL,
  contentfulContractCase,
  createMockContentful,
  ENV_ID,
  SPACE_ID,
} from './testing/index.js';

runStorageRepositoryContract(contentfulContractCase);

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let cma: ReturnType<typeof createMockContentful>;

beforeEach(() => {
  cma = createMockContentful();
});

const makeRepo = (fetchImpl: typeof fetch = cma.fetch) =>
  new ContentfulStorageRepository({
    spaceId: SPACE_ID,
    environmentId: ENV_ID,
    auth: { accessToken: ACCESS_TOKEN },
    apiUrl: API_URL,
    fetch: fetchImpl,
  });

/** A `fetch` that runs `before` ahead of the first request `matches` accepts, as another client would. */
const racingFetch = (
  matches: (method: string, url: URL) => boolean,
  before: () => void,
): typeof fetch => {
  let raced = false;
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (!raced && matches((init?.method ?? 'GET').toUpperCase(), url)) {
      raced = true;
      before();
    }
    return cma.fetch(input, init);
  };
};

const isEntryPut = (id: string) => (method: string, url: URL) =>
  method === 'PUT' && url.pathname.endsWith(`/entries/${id}`);

const seedContentType = (id: string) => cma.seedContentType(id);
const seedEntry = (id: string, contentTypeId: string, fields: Record<string, unknown>) =>
  cma.seedEntry(id, contentTypeId, fields);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ContentfulStorageRepository listing', () => {
  it('lists every content type as a folder under the root', async () => {
    seedContentType('blog');
    seedContentType('author');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key).sort()).toEqual(['author', 'blog']);
    expect(collected.data.every(s => s.type === 'folder-summary')).toBe(true);
  });

  it('lists entries of a content type as object-summaries', async () => {
    seedContentType('blog');
    seedEntry('first', 'blog', { title: 'First' });
    seedEntry('second', 'blog', { title: 'Second' });

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('blog', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key).sort()).toEqual(['blog/first', 'blog/second']);
    expect(collected.data.every(s => s.type === 'object-summary')).toBe(true);
  });

  it('reports a missing content type as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does-not-exist', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('ContentfulStorageRepository CRUD', () => {
  it('createFolder ensures and activates a content type', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'blog' }));

    expect(cma.contentTypes.get('blog')).toBeTruthy();
    expect(cma.contentTypes.get('blog')?.publishedVersion).toBeGreaterThan(0);
  });

  it('creates, reads, updates and deletes an entry — round-tripping fields under the default locale', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'blog' }));

    const created = await ContentiaTask.runPromise(
      repo.createObject({
        type: 'object',
        key: 'blog/hello',
        content: { title: 'Hello', body: 'World' },
      }),
    );
    expect(created.key).toBe('blog/hello');
    expect(created.content).toEqual({ title: 'Hello', body: 'World' });
    expect(created.metadata?.revisionId).toBe('1');

    // Internal shape: fields are wrapped under the default locale.
    expect(cma.entries.get('hello')?.fields).toEqual({
      title: { 'en-US': 'Hello' },
      body: { 'en-US': 'World' },
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('blog/hello'));
    expect(fetched.content).toEqual({ title: 'Hello', body: 'World' });

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'blog/hello', content: { body: 'Updated' } }),
    );
    expect(updated.content).toEqual({ title: 'Hello', body: 'Updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['blog/hello']));
    expect(removed.data).toEqual(['blog/hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(cma.entries.has('hello')).toBe(false);
  });

  it('rejects creating an entry under a missing content type with a NotFoundError', async () => {
    const repo = makeRepo();
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'blog/x', content: { title: 'X' } }),
      ),
    ).rejects.toThrow(/Content type "blog"/i);
  });

  it('rejects keys deeper than two segments', async () => {
    const repo = makeRepo();
    await expect(
      ContentiaTask.runPromise(repo.getObject('blog/a/b')),
    ).rejects.toThrow(/<contentType>\/<entryId>/);
  });

  it('rejects a duplicate createObject for the same entry id', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'blog' }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'blog/x', content: { title: 'A' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'blog/x', content: { title: 'B' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });
});

describe('ContentfulStorageRepository concurrent writes', () => {
  it('declares every write precondition enforced', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({ ifAbsent: 'enforced', ifVersion: 'enforced', ifEmpty: 'enforced' });
  });

  it('fails createObject with EntryAlreadyExistsError when the entry appears between its check and its PUT', async () => {
    seedContentType('blog');
    const repo = makeRepo(racingFetch(isEntryPut('hello'), () => seedEntry('hello', 'blog', { title: 'theirs' })));
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'blog/hello', content: { title: 'ours' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(cma.entries.get('hello')?.fields).toEqual({ title: { 'en-US': 'theirs' } });
  });

  it('fails a revision-checked updateObject when another client writes between its read and its PUT', async () => {
    seedContentType('blog');
    seedEntry('hello', 'blog', { title: 'v1' });
    const base = await ContentiaTask.runPromise(makeRepo().getObject('blog/hello'));
    const theirs = () => {
      const entry = cma.entries.get('hello')!;
      cma.entries.set('hello', { ...entry, version: entry.version + 1, fields: { title: { 'en-US': 'theirs' } } });
    };
    await expect(
      ContentiaTask.runPromise(
        makeRepo(racingFetch(isEntryPut('hello'), theirs)).updateObject({
          key: 'blog/hello',
          content: { title: 'ours' },
          metadata: { revisionId: base.metadata?.revisionId },
        }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(cma.entries.get('hello')?.fields).toEqual({ title: { 'en-US': 'theirs' } });
  });

  it('fails a stale updateObject without content, which writes nothing', async () => {
    seedContentType('blog');
    seedEntry('hello', 'blog', { title: 'v1' });
    const base = await ContentiaTask.runPromise(makeRepo().getObject('blog/hello'));
    await ContentiaTask.runPromise(makeRepo().updateObject({ key: 'blog/hello', content: { title: 'v2' } }));
    await expect(
      ContentiaTask.runPromise(
        makeRepo().updateObject({ key: 'blog/hello', metadata: { revisionId: base.metadata?.revisionId } }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('refuses a content type whose first entry is created right after the emptiness check', async () => {
    seedContentType('blog');
    let listed = false;
    const racing: typeof fetch = async (input, init) => {
      const response = await cma.fetch(input, init);
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (!listed && url.pathname.endsWith('/entries') && url.searchParams.get('content_type') === 'blog') {
        listed = true;
        seedEntry('late', 'blog', { title: 'theirs' });
      }
      return response;
    };
    const result = await ContentiaStream.runPromiseCollect(makeRepo(racing).removeAtoms(['blog']));
    expect(listed).toBe(true);
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(cma.contentTypes.has('blog')).toBe(true);
    expect(cma.entries.has('late')).toBe(true);
    expect(cma.requests.filter(r => r.method === 'DELETE')).toEqual([]);
  });

  it('refuses a content type that has entries', async () => {
    seedContentType('blog');
    seedEntry('kept', 'blog', { title: 'kept' });
    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['blog']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(cma.entries.has('kept')).toBe(true);
  });
});

describe('ContentfulStorageRepository optimistic concurrency', () => {
  it('rejects updateObject when the caller passes a stale revisionId', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'blog' }));
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'blog/hello', content: { body: 'v1' } }),
    );

    // Simulate a concurrent edit by someone else.
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'blog/hello', content: { body: 'v2-from-someone-else' } }),
    );

    // Our update with the stale revisionId should be rejected.
    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'blog/hello',
          content: { body: 'v2-from-us' },
          metadata: { revisionId: created.metadata!.revisionId },
        }),
      ),
    ).rejects.toThrow(VersionMismatchError);
  });
});

describe('ContentfulStorageRepository options', () => {
  it('takes no serializerRegistry: field values map onto content directly', () => {
    const repo = new ContentfulStorageRepository({
      spaceId: SPACE_ID,
      auth: { accessToken: ACCESS_TOKEN },
      apiUrl: API_URL,
      fetch: cma.fetch,
      // @ts-expect-error -- not an option; Contentful content needs no serializer
      serializerRegistry: {},
    });
    expect(repo).toBeInstanceOf(ContentfulStorageRepository);
  });
});

describe('ContentfulStorageRepository removeAtoms key validation', () => {
  it('refuses the storage root without asking Contentful', async () => {
    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(cma.requests).toHaveLength(0);
  });

  it('refuses keys deeper than two segments without asking Contentful', async () => {
    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['blog/a/b']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(BadRequestError);
    expect(cma.requests).toHaveLength(0);
  });
});
