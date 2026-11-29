import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UpstreamUnAuthorizedError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';
import { GitlabStorageRepository } from './gitlab-storage-repository.js';
import { createInMemoryGitlab, gitlabContractCase } from './testing/index.js';

runStorageRepositoryContract(gitlabContractCase);

const PROJECT_ID = '42';
const BRANCH = 'main';
const API_URL = 'https://gl.test/api/v4';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let server: ReturnType<typeof createInMemoryGitlab>;

beforeEach(() => {
  server = createInMemoryGitlab({ projectId: PROJECT_ID });
});
afterEach(() => {
  server.files.clear();
});

const makeRepo = () =>
  new GitlabStorageRepository({
    projectId: PROJECT_ID,
    branch: BRANCH,
    apiUrl: API_URL,
    auth: { token: 'glpat-test' },
    fetch: server.fetch,
    serializerRegistry: {
      md: {
        format: { mediaType: 'text/markdown' } as never,
        serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
        deserializeDocumentFileContents: async raw => ({ body: raw }),
      },
    },
    defaultFileExtension: 'md',
  });

const seedFile = (path: string, content = ''): void => server.writeFile(path, content);

// ---------------------------------------------------------------------------
// Tests — mirror the contract assertions from storage-fs / github / webdav.
// ---------------------------------------------------------------------------

describe('GitlabStorageRepository listing', () => {
  it('lists files at the root (with extensions stripped)', async () => {
    seedFile('hello.md', 'hi');
    seedFile('world.md', 'hello');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key).sort()).toEqual(['hello', 'world']);
    expect(collected.data.every(s => s.type === 'object-summary')).toBe(true);
  });

  it('lists nested files as folders + objects under the parent', async () => {
    seedFile('notes/a.md', 'a');
    seedFile('notes/b.md', 'b');
    seedFile('other.md', 'x');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', other: 'object-summary' });
  });

  it('reports a missing folder as a recoverable NotFoundError, not a fatal failure', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('GitlabStorageRepository CRUD round-trip', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toBeTruthy();
    expect(server.files.has('hello.md')).toBe(true);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(server.files.has('hello.md')).toBe(false);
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

  it('createFolder writes a .keep file so the folder shows up in listings', async () => {
    const repo = makeRepo();

    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(server.files.has('notes/.keep')).toBe(true);

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['notes']);
    expect(collected.data[0].type).toBe('folder-summary');
  });
});

describe('GitlabStorageRepository mapError', () => {
  it('maps a 429 response to TooManyRequestsError', async () => {
    const fetch429: typeof fetch = async () => new Response('{"message":"429 Too Many Requests"}', { status: 429 });
    const repo = new GitlabStorageRepository({
      projectId: PROJECT_ID,
      branch: BRANCH,
      apiUrl: API_URL,
      auth: { token: 'glpat-test' },
      fetch: fetch429,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  const makeRepoWithFetch = (fetchImpl: typeof fetch) =>
    new GitlabStorageRepository({
      projectId: PROJECT_ID,
      branch: BRANCH,
      apiUrl: API_URL,
      auth: { token: 'glpat-test' },
      fetch: fetchImpl,
      serializerRegistry: {
        md: {
          format: { mediaType: 'text/markdown' } as never,
          serializeDocumentFileContents: async content => String((content as { body?: string }).body ?? ''),
          deserializeDocumentFileContents: async raw => ({ body: raw }),
        },
      },
      defaultFileExtension: 'md',
    });

  it('maps a 409 response on write to VersionMismatchError', async () => {
    const fetch409: typeof fetch = async () => new Response('{"message":"409 Conflict"}', { status: 409 });
    const repo = makeRepoWithFetch(fetch409);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('maps a 412 response on write to VersionMismatchError', async () => {
    const fetch412: typeof fetch = async () => new Response('{"message":"412 Precondition Failed"}', { status: 412 });
    const repo = makeRepoWithFetch(fetch412);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('maps a 422 response on write to VersionMismatchError (stale last_commit_id)', async () => {
    const fetch422: typeof fetch = async () => new Response('{"message":"422 Unprocessable Entity"}', { status: 422 });
    const repo = makeRepoWithFetch(fetch422);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('maps a 405 response to ForbiddenError', async () => {
    const fetch405: typeof fetch = async () => new Response('{"message":"405 Method Not Allowed"}', { status: 405 });
    const repo = makeRepoWithFetch(fetch405);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('maps a 503 response to ServiceUnavailableError', async () => {
    const fetch503: typeof fetch = async () => new Response('{"message":"503 Service Unavailable"}', { status: 503 });
    const repo = makeRepoWithFetch(fetch503);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('maps a 401 response to UpstreamUnAuthorizedError', async () => {
    const fetch401: typeof fetch = async () => new Response('{"message":"401 Unauthorized"}', { status: 401 });
    const repo = makeRepoWithFetch(fetch401);

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(UpstreamUnAuthorizedError);
  });
});

const makeJsonRepo = (serializerRegistry: Record<string, typeof jsonSerializer> = { json: jsonSerializer }) =>
  new GitlabStorageRepository({
    projectId: PROJECT_ID,
    branch: BRANCH,
    apiUrl: API_URL,
    auth: { token: 'glpat-test' },
    fetch: server.fetch,
    serializerRegistry,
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

describe('GitlabStorageRepository concurrent writes', () => {
  it('createObject fails when another writer creates the file between the check and the write', async () => {
    const repo = makeJsonRepo();
    server.interleaveAfterRead('race/a.json', () => server.writeFile('race/a.json', '{"theirs":true}'));

    const error = await failureOf(repo.createObject({ key: 'race/a', type: 'object', content: { mine: true } }));

    expect(error.code).toBe(EntryAlreadyExistsError.CODE);
    expect(server.readText('race/a.json')).toBe('{"theirs":true}');
  });

  it('updateObject from a stale revisionId fails with VersionMismatchError', async () => {
    const repo = makeJsonRepo();
    const created = await repo.createObject({ key: 'stale', type: 'object', content: { v: 1 } });
    server.writeFile('stale.json', '{"theirs":true}');

    const error = await failureOf(
      repo.updateObject({
        key: 'stale',
        content: { mine: true },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );

    expect(error.code).toBe(VersionMismatchError.CODE);
    expect(server.readText('stale.json')).toBe('{"theirs":true}');
  });

  it('declares ifAbsent best-effort when several extensions are registered', async () => {
    const { writePreconditions } = await makeJsonRepo({ json: jsonSerializer, yaml: jsonSerializer }).getCapabilities();
    expect(writePreconditions.ifAbsent).toBe('best-effort');
  });
});

describe('GitlabStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored file does not parse', async () => {
    server.writeFile('broken.json', '{ not json');

    expect((await failureOf(makeJsonRepo().getObject('broken'))).code).toBe(InvalidData.CODE);
  });
});
