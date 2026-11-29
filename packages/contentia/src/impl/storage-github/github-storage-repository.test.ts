import type { Octokit } from '@octokit/rest';
import {
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  InvalidData,
  TooManyRequestsError,
  UpstreamUnAuthorizedError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { describe, expect, it } from 'vitest';

import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';
import { GithubStorageRepository } from './github-storage-repository.js';
import { createMockOctokit, githubContractCase } from './testing/index.js';

const APP_AUTH_OPTIONS = {
  appId: '1',
  privateKey:
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xHn/ygWep4bzVoHpIgVHqKsYbkqNdkW0zKMC\n-----END RSA PRIVATE KEY-----',
  installationId: '1',
} as const;

const makeRepoWithGetContent = (getContent: () => Promise<never>) =>
  new GithubStorageRepository({
    ...APP_AUTH_OPTIONS,
    owner: 'test-owner',
    repo: 'test-repo',
    branch: 'main',
    octokit: {
      repos: { getContent },
      rest: { repos: { listCommits: async () => ({ data: [], headers: {} }) } },
    } as never,
    serializerRegistry: {
      json: {
        format: { mediaType: 'application/json' } as never,
        serializeDocumentFileContents: async (c: unknown) => JSON.stringify(c),
        deserializeDocumentFileContents: async (r: string) => JSON.parse(r) as Record<string, unknown>,
      },
    },
    defaultFileExtension: 'json',
  });

runStorageRepositoryContract(githubContractCase);

describe('GithubStorageRepository mapError', () => {
  it('maps a 429 response to TooManyRequestsError', async () => {
    const notFoundError = Object.assign(new Error('Not Found'), { status: 404 });
    const rateLimitError = Object.assign(new Error('secondary rate limit exceeded'), { status: 429 });
    const mockOctokit = {
      repos: {
        // resolvePathWithExtension probes via getContent (getFileMeta) → 404 → null (no existing file)
        getContent: async () => {
          throw notFoundError;
        },
        // createObject calls createOrUpdate → 429 → TooManyRequestsError propagates via liftResult
        createOrUpdateFileContents: async () => {
          throw rateLimitError;
        },
        deleteFile: async () => {
          throw notFoundError;
        },
      },
      rest: { repos: { listCommits: async () => ({ data: [], headers: {} }) } },
    };

    const repo = new GithubStorageRepository({
      ...APP_AUTH_OPTIONS,
      owner: 'test-owner',
      repo: 'test-repo',
      branch: 'main',
      octokit: mockOctokit as never,
      serializerRegistry: {
        json: {
          format: { mediaType: 'application/json' } as never,
          serializeDocumentFileContents: async (c: unknown) => JSON.stringify(c),
          deserializeDocumentFileContents: async (r: string) => JSON.parse(r) as Record<string, unknown>,
        },
      },
      defaultFileExtension: 'json',
    });

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'some-key', content: { body: 'hi' } })),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });
});

describe('GithubStorageRepository.getAtom error propagation', () => {
  it('propagates TooManyRequestsError (429) instead of falling through to getObject', async () => {
    const rateLimitError = Object.assign(new Error('secondary rate limit exceeded'), { status: 429 });
    const repo = makeRepoWithGetContent(async () => {
      throw rateLimitError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('propagates ForbiddenError (403) instead of falling through to getObject', async () => {
    const forbiddenError = Object.assign(new Error('Resource not accessible by integration'), {
      status: 403,
      response: { headers: {} },
    });
    const repo = makeRepoWithGetContent(async () => {
      throw forbiddenError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('propagates UpstreamUnAuthorizedError (401) instead of falling through to getObject', async () => {
    const unauthorizedError = Object.assign(new Error('Bad credentials'), { status: 401 });
    const repo = makeRepoWithGetContent(async () => {
      throw unauthorizedError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(UpstreamUnAuthorizedError);
  });

  it('propagates TooManyRequestsError for a 403 with x-ratelimit-remaining: 0', async () => {
    const rateLimitedForbidden = Object.assign(new Error('API rate limit exceeded'), {
      status: 403,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    const repo = makeRepoWithGetContent(async () => {
      throw rateLimitedForbidden;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('propagates ForbiddenError for a generic 403 (no rate-limit header, no "Resource not accessible" message)', async () => {
    const genericForbidden = Object.assign(new Error('Forbidden'), {
      status: 403,
      response: { headers: {} },
    });
    const repo = makeRepoWithGetContent(async () => {
      throw genericForbidden;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('propagates VersionMismatchError for a 409 conflict', async () => {
    const conflictError = Object.assign(new Error('Conflict'), { status: 409 });
    const repo = makeRepoWithGetContent(async () => {
      throw conflictError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('propagates VersionMismatchError for a 422 unprocessable entity', async () => {
    const unprocessableError = Object.assign(new Error('Unprocessable Entity'), { status: 422 });
    const repo = makeRepoWithGetContent(async () => {
      throw unprocessableError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });

  it('propagates InternalError for an unmapped status (500)', async () => {
    const serverError = Object.assign(new Error('Internal Server Error'), { status: 500 });
    const repo = makeRepoWithGetContent(async () => {
      throw serverError;
    });

    await expect(
      ContentiaTask.runPromise(repo.getAtom('notes/article')),
    ).rejects.toBeInstanceOf(InternalError);
  });
});

const makeMockRepo = (serializerRegistry: Record<string, typeof jsonSerializer> = { json: jsonSerializer }) => {
  const mock = createMockOctokit();
  const repo = new GithubStorageRepository({
    owner: 'test-owner',
    repo: 'test-repo',
    branch: 'main',
    octokit: mock.octokit as unknown as Octokit,
    serializerRegistry,
    defaultFileExtension: 'json',
  });
  return { mock, repo };
};

const failureOf = async (task: PromiseLike<unknown>): Promise<{ code?: unknown }> => {
  try {
    await task;
  } catch (error) {
    return error as { code?: unknown };
  }
  throw new Error('expected the task to fail, and it succeeded');
};

describe('GithubStorageRepository concurrent writes', () => {
  it('createObject fails when another writer creates the file between the check and the write', async () => {
    const { mock, repo } = makeMockRepo();
    mock.interleaveAfterRead('race/a.json', () => mock.writeFile('race/a.json', '{"theirs":true}'));

    const error = await failureOf(repo.createObject({ key: 'race/a', type: 'object', content: { mine: true } }));

    expect(error.code).toBe(EntryAlreadyExistsError.CODE);
    expect(mock.files.get('race/a.json')?.content).toBe('{"theirs":true}');
  });

  it('updateObject with a revisionId fails when another writer updates the file before the write', async () => {
    const { mock, repo } = makeMockRepo();
    const created = await repo.createObject({ key: 'race/b', type: 'object', content: { v: 1 } });
    mock.interleaveAfterRead('race/b.json', () => mock.writeFile('race/b.json', '{"theirs":true}'));

    const error = await failureOf(
      repo.updateObject({
        key: 'race/b',
        content: { mine: true },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );

    expect(error.code).toBe(VersionMismatchError.CODE);
    expect(mock.files.get('race/b.json')?.content).toBe('{"theirs":true}');
  });

  it('declares ifAbsent best-effort when several extensions are registered', async () => {
    const { repo } = makeMockRepo({ json: jsonSerializer, yaml: jsonSerializer });
    const { writePreconditions } = await repo.getCapabilities();
    expect(writePreconditions.ifAbsent).toBe('best-effort');
  });
});

describe('GithubStorageRepository stored content', () => {
  it('getObject fails with InvalidData when the stored file does not parse', async () => {
    const { mock, repo } = makeMockRepo();
    mock.writeFile('broken.json', '{ not json');

    expect((await failureOf(repo.getObject('broken'))).code).toBe(InvalidData.CODE);
  });
});
