import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UpstreamUnAuthorizedError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';
import { bitbucketContractCase, createInMemoryBitbucket } from './testing/index.js';

import { BitbucketStorageRepository } from './bitbucket-storage-repository.js';

const WS = 'esstudio';
const REPO = 'content';
const BRANCH = 'main';
const API_URL = 'https://mock.bitbucket.test/2.0';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let bb: ReturnType<typeof createInMemoryBitbucket>;

beforeEach(() => {
  bb = createInMemoryBitbucket({ workspace: WS, repo: REPO, branch: BRANCH, apiUrl: API_URL });
});

const makeRepo = (overrides?: Partial<{ token: string }>) =>
  new BitbucketStorageRepository({
    workspace: WS,
    repo: REPO,
    branch: BRANCH,
    auth: overrides?.token
      ? { oauthToken: overrides.token }
      : { appPassword: { username: 'alice', password: 'app-pw' } },
    apiUrl: API_URL,
    fetch: bb.fetch,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
    },
    defaultFileExtension: 'md',
    commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
  });

const seedFile = (path: string, content: string) => bb.writeFile(path, content);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BitbucketStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(bb.headFiles().get('hello.md')).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(bb.headFiles().has('hello.md')).toBe(false);
  });

  it('rejects a duplicate createObject for the same key', async () => {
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

  it('createFolder writes a .keep marker so the folder shows up in listings', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(bb.headFiles().has('notes/.keep')).toBe(true);
  });
});

describe('BitbucketStorageRepository listing', () => {
  it('classifies files as object-summary (with extension stripped) and dirs as folder-summary', async () => {
    seedFile('notes/a.md', 'x');
    seedFile('notes/b.md', 'y');
    seedFile('top.md', 'z');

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
});

describe('BitbucketStorageRepository auth', () => {
  it('sends HTTP Basic when configured with an app password', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'h', content: { body: 'x' } }),
    );
    // base64("alice:app-pw") = "YWxpY2U6YXBwLXB3"
    expect(bb.lastAuth()).toBe('Basic YWxpY2U6YXBwLXB3');
  });

  it('sends Bearer when configured with an OAuth2 token', async () => {
    const repo = makeRepo({ token: 'oauth-xyz' });
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'h', content: { body: 'x' } }),
    );
    expect(bb.lastAuth()).toBe('Bearer oauth-xyz');
  });

  it('sends Bearer when tokenProvider returns a sync string', async () => {
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { tokenProvider: () => 'sync-token-abc' },
      apiUrl: API_URL,
      fetch: bb.fetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'h', content: { body: 'x' } }),
    );
    expect(bb.lastAuth()).toBe('Bearer sync-token-abc');
  });

  it('sends Bearer when tokenProvider returns a Promise<string>', async () => {
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { tokenProvider: () => Promise.resolve('async-token-xyz') },
      apiUrl: API_URL,
      fetch: bb.fetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'h', content: { body: 'x' } }),
    );
    expect(bb.lastAuth()).toBe('Bearer async-token-xyz');
  });

  it('tokenProvider takes priority over oauthToken', async () => {
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { tokenProvider: () => 'provider-token', oauthToken: 'static-token' },
      apiUrl: API_URL,
      fetch: bb.fetch,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'h', content: { body: 'x' } }),
    );
    expect(bb.lastAuth()).toBe('Bearer provider-token');
  });
});

describe('BitbucketStorageRepository.getAtom error propagation', () => {
  const makeRepoWithFetch = (fetchImpl: typeof fetch) =>
    new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { appPassword: { username: 'alice', password: 'app-pw' } },
      apiUrl: API_URL,
      fetch: fetchImpl,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });

  it('propagates TooManyRequestsError (429) instead of falling through to getFolder', async () => {
    const fetch429: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 });
    const repo = makeRepoWithFetch(fetch429);
    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('propagates ForbiddenError (403) instead of falling through to getFolder', async () => {
    const fetch403: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Access denied' } }), { status: 403 });
    const repo = makeRepoWithFetch(fetch403);
    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('falls through to getFolder on NotFoundError and returns folder when it exists', async () => {
    seedFile('notes/.keep', '');
    const repo = makeRepo();
    const atom = await ContentiaTask.runPromise(repo.getAtom('notes'));
    expect(atom.type).toBe('folder');
    expect(atom.key).toBe('notes');
  });

  it('propagates UpstreamUnAuthorizedError (401) instead of falling through to getFolder', async () => {
    const fetch401: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid credentials' } }), { status: 401 });
    const repo = makeRepoWithFetch(fetch401);
    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(UpstreamUnAuthorizedError);
  });

  it('propagates ServiceUnavailableError (503) instead of falling through to getFolder', async () => {
    const fetch503: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Under maintenance' } }), { status: 503 });
    const repo = makeRepoWithFetch(fetch503);
    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('maps an unmapped >=500 status (502) to ServiceUnavailableError', async () => {
    const fetch502: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Bad gateway' } }), { status: 502 });
    const repo = makeRepoWithFetch(fetch502);
    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('BitbucketStorageRepository.getFolder pagination safety loop', () => {
  it('fails with InternalError after 100 pages when the listing always returns a `next` link', async () => {
    const fetchAlwaysNext: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          values: [],
          next: 'https://mock.bitbucket.test/2.0/repositories/esstudio/content/src/main/notes/?pagelen=100&page=2',
        }),
        { status: 200 },
      );
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { appPassword: { username: 'alice', password: 'app-pw' } },
      apiUrl: API_URL,
      fetch: fetchAlwaysNext,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });
    await expect(
      ContentiaTask.runPromise(repo.getFolder('notes')),
    ).rejects.toBeInstanceOf(InternalError);
  });
});

runStorageRepositoryContract(bitbucketContractCase);

describe('BitbucketStorageRepository mapError', () => {
  it('maps a 429 response to TooManyRequestsError on a write operation', async () => {
    const fetch429: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 });
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { appPassword: { username: 'alice', password: 'app-pw' } },
      apiUrl: API_URL,
      fetch: fetch429,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
      commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
    });

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });
});

const makeJsonRepo = () =>
  new BitbucketStorageRepository({
    workspace: WS,
    repo: REPO,
    branch: BRANCH,
    auth: { oauthToken: 'oauth-xyz' },
    apiUrl: API_URL,
    fetch: bb.fetch,
    serializerRegistry: { json: jsonSerializer },
    defaultFileExtension: 'json',
  });

const failureOf = async (task: PromiseLike<unknown>): Promise<{ code?: unknown }> => {
  try {
    await task;
  } catch (error) {
    return error as { code?: unknown };
  }
  throw new Error('expected the task to fail, and it succeeded');
};

describe('BitbucketStorageRepository concurrent writes', () => {
  it('createObject fails when another writer creates the file between the check and the commit', async () => {
    const repo = makeJsonRepo();
    bb.interleaveAfterRead('race/a.json', () => bb.writeFile('race/a.json', '{"theirs":true}'));

    const error = await failureOf(repo.createObject({ key: 'race/a', type: 'object', content: { mine: true } }));

    expect(error.code).toBe(EntryAlreadyExistsError.CODE);
    expect(bb.headFiles().get('race/a.json')).toBe('{"theirs":true}');
  });

  it('createObject fails when another writer creates the key under another extension', async () => {
    const repo = new BitbucketStorageRepository({
      workspace: WS,
      repo: REPO,
      branch: BRANCH,
      auth: { oauthToken: 'oauth-xyz' },
      apiUrl: API_URL,
      fetch: bb.fetch,
      serializerRegistry: { json: jsonSerializer, yaml: jsonSerializer },
      defaultFileExtension: 'json',
    });
    bb.interleaveAfterRead('race/c.json', () => bb.writeFile('race/c.yaml', '{"theirs":true}'));

    const error = await failureOf(repo.createObject({ key: 'race/c', type: 'object', content: { mine: true } }));

    expect(error.code).toBe(EntryAlreadyExistsError.CODE);
    expect(bb.headFiles().has('race/c.json')).toBe(false);
    expect(bb.headFiles().get('race/c.yaml')).toBe('{"theirs":true}');
  });

  it('updateObject with a revisionId fails when another writer updates the file before the commit', async () => {
    const repo = makeJsonRepo();
    const created = await repo.createObject({ key: 'race/b', type: 'object', content: { v: 1 } });
    bb.interleaveAfterRead('race/b.json', () => bb.writeFile('race/b.json', '{"theirs":true}'));

    const error = await failureOf(
      repo.updateObject({
        key: 'race/b',
        content: { mine: true },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );

    expect(error.code).toBe(VersionMismatchError.CODE);
    expect(bb.headFiles().get('race/b.json')).toBe('{"theirs":true}');
  });

  it('removeAtoms refuses a folder that gets a file between the check and the commit', async () => {
    const repo = makeJsonRepo();
    await repo.createFolder({ key: 'race/folder', type: 'folder' });
    bb.interleaveAfterRead('race/folder', () => bb.writeFile('race/folder/child.json', '{"theirs":true}'));

    const collected = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['race/folder']));

    expect(collected.done).toEqual({ removed: 0, skipped: 1 });
    expect(collected.recoverableErrors.map(e => e.code)).toEqual([ForbiddenError.CODE]);
    expect(bb.headFiles().has('race/folder/.keep')).toBe(true);
    expect(bb.headFiles().get('race/folder/child.json')).toBe('{"theirs":true}');
  });

  it('a commit refused only because an unrelated file moved the branch is retried', async () => {
    const repo = makeJsonRepo();
    const created = await repo.createObject({ key: 'calm', type: 'object', content: { v: 1 } });
    bb.interleaveAfterRead('calm.json', () => bb.writeFile('elsewhere.json', '{}'));

    const updated = await repo.updateObject({
      key: 'calm',
      content: { v: 2 },
      metadata: { revisionId: created.metadata?.revisionId },
    });

    expect(updated.content).toEqual({ v: 2 });
    expect(bb.headFiles().get('elsewhere.json')).toBe('{}');
  });
});

describe('BitbucketStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored file does not parse', async () => {
    bb.writeFile('broken.json', '{ not json');

    expect((await failureOf(makeJsonRepo().getObject('broken'))).code).toBe(InvalidData.CODE);
  });
});
