import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  FileTooLargeError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  NotImplementedError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { decodeGistFilename, encodeGistFilename } from './gist-datasource.js';
import { GistStorageRepository } from './gist-storage-repository.js';
import {
  API_URL,
  createMockGist,
  GIST_ID,
  GIST_TOKEN,
  gistContractCase,
  type MockGistOptions,
  RAW_HOST,
} from './testing/index.js';

runStorageRepositoryContract(gistContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockGist>;

beforeEach(() => {
  mock = createMockGist();
});

const markdown = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
};

const makeRepo = (overrides: { fetch?: typeof fetch, headers?: Record<string, string> } = {}) =>
  new GistStorageRepository({
    gistId: GIST_ID,
    auth: { token: GIST_TOKEN, ...(overrides.headers ? { headers: overrides.headers } : {}) },
    apiUrl: API_URL,
    fetch: overrides.fetch ?? mock.fetch,
    serializerRegistry: markdown,
    defaultFileExtension: 'md',
  });

const withMock = (options: MockGistOptions) => {
  mock = createMockGist(options);
  return makeRepo();
};

const PAGE = { offset: 0, limit: 100 };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Gist filename encoding', () => {
  it('round-trips slashes through `__` encoding', () => {
    expect(encodeGistFilename('notes/hello.md')).toBe('notes__hello.md');
    expect(decodeGistFilename('notes__hello.md')).toBe('notes/hello.md');
    expect(decodeGistFilename(encodeGistFilename('a/b/c.json'))).toBe('a/b/c.json');
  });
});

describe('GistStorageRepository CRUD', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(created.metadata?.extension).toBe('md');
    expect(mock.files.get('hello.md')?.content).toBe('hi');

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.files.has('hello.md')).toBe(false);
  });

  it('encodes `/` in keys as `__` on the wire', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'nested' } }),
    );
    expect(mock.files.has('notes__hello.md')).toBe(true);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.key).toBe('notes/hello');
    expect(fetched.content).toEqual({ body: 'nested' });
  });

  it("rejects keys containing literal `__` (it's reserved as the slash encoding)", async () => {
    const repo = makeRepo();
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'foo__bar', content: { body: 'x' } }),
      ),
    ).rejects.toThrow(/reserved as the slash encoding/);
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

  it('refuses content that serializes to blank, which GitHub treats as a deleted file', async () => {
    const repo = makeRepo();
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'empty', content: { body: '' } })),
    ).rejects.toBeInstanceOf(BadRequestError);

    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'kept', content: { body: 'x' } }));
    await expect(
      ContentiaTask.runPromise(repo.updateObject({ key: 'kept', content: { body: '  \n' } })),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(mock.files.get('kept.md')?.content).toBe('x');
  });

  it('createFolder writes a non-blank .keep, so the folder exists afterwards', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    expect(mock.files.get('notes__.keep')?.content.trim()).not.toBe('');
    const folder = await ContentiaTask.runPromise(repo.getFolder('notes'));
    expect(folder.key).toBe('notes');
  });

  it('fails getObject with InvalidData when the stored content does not parse', async () => {
    mock.seed('broken.json', '{not json');
    const repo = new GistStorageRepository({
      gistId: GIST_ID,
      auth: { token: GIST_TOKEN },
      apiUrl: API_URL,
      fetch: mock.fetch,
      serializerRegistry: {
        json: {
          format: { mediaType: 'application/json' } as never,
          serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
          deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
        },
      },
      defaultFileExtension: 'json',
    });
    await expect(ContentiaTask.runPromise(repo.getObject('broken'))).rejects.toBeInstanceOf(InvalidData);
  });

  it('maps an unreadable gist response to InternalError', async () => {
    const garbled: typeof fetch = async () => new Response('<html>oops</html>', { status: 200 });
    const error = await ContentiaTask.runPromise(makeRepo({ fetch: garbled }).getObject('hello')).catch(e => e);
    expect(error).toBeInstanceOf(InternalError);
  });
});

describe('GistStorageRepository revisions', () => {
  it('fails updateObject with VersionMismatchError when the revisionId is stale', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'hello', content: { body: 'v2' } }));

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'hello',
          content: { body: 'v3' },
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(mock.files.get('hello.md')?.content).toBe('v2');
  });

  it('accepts updateObject with the current revisionId', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'v1' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'hello',
        content: { body: 'v2' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'v2' });
  });
});

describe('GistStorageRepository truncated files', () => {
  it('reads a truncated file from raw_url without sending credentials to that host', async () => {
    mock = createMockGist({ maxInlineBytes: 8 });
    const repo = makeRepo({ headers: { 'X-Api-Secret': 'secret' } });
    const body = 'a body longer than eight bytes';
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'big', content: { body } }));

    const fetched = await ContentiaTask.runPromise(repo.getObject('big'));
    expect(fetched.content).toEqual({ body });

    const rawRequests = mock.requests.filter(r => r.url.startsWith(RAW_HOST));
    expect(rawRequests.length).toBeGreaterThan(0);
    for (const request of rawRequests) {
      const sentHeaders = Object.keys(request.headers).map(h => h.toLowerCase());
      expect(sentHeaders).not.toContain('authorization');
      expect(sentHeaders).not.toContain('x-api-secret');
    }
  });

  it('fails with FileTooLargeError for a file over 10 MB instead of returning part of it', async () => {
    const repo = makeRepo();
    mock.seed('huge.md', 'x'.repeat(10 * 1024 * 1024 + 1));
    await expect(ContentiaTask.runPromise(repo.getObject('huge'))).rejects.toBeInstanceOf(FileTooLargeError);
    expect(mock.requests.some(r => r.url.startsWith(RAW_HOST))).toBe(false);
  });

  it('fails instead of returning partial content when a truncated file has no raw_url', async () => {
    mock = createMockGist({ maxInlineBytes: 4 });
    mock.seed('big.md', 'more than four bytes');
    const stripRawUrl: typeof fetch = async (input, init) => {
      const response = await mock.fetch(input, init);
      const body = await response.json() as { files: Record<string, { raw_url?: string }> };
      for (const file of Object.values(body.files)) delete file.raw_url;
      return new Response(JSON.stringify(body), { status: response.status });
    };
    await expect(ContentiaTask.runPromise(makeRepo({ fetch: stripRawUrl }).getObject('big')))
      .rejects.toBeInstanceOf(InternalError);
  });
});

describe('GistStorageRepository gists with more files than GitHub lists', () => {
  const seedThree = () => {
    mock.seed('a.md', 'a');
    mock.seed('b.md', 'b');
    mock.seed('c.md', 'c');
  };

  it('does not report an unlisted file as missing', async () => {
    const repo = withMock({ maxListedFiles: 2 });
    seedThree();
    const error = await ContentiaTask.runPromise(repo.getObject('c')).catch(e => e);
    expect(error).toBeInstanceOf(NotImplementedError);
    expect(error).not.toBeInstanceOf(NotFoundError);
    await expect(ContentiaTask.runPromise(repo.getObject('a'))).resolves.toMatchObject({ content: { body: 'a' } });
  });

  it('refuses createObject, since it cannot tell whether the key is free', async () => {
    const repo = withMock({ maxListedFiles: 2 });
    seedThree();
    const patchesBefore = mock.patchCount();
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'c', content: { body: 'overwrite?' } })),
    ).rejects.toBeInstanceOf(NotImplementedError);
    expect(mock.patchCount()).toBe(patchesBefore);
    expect(mock.files.get('c.md')?.content).toBe('c');
  });

  it('lists what GitHub returned, with a recoverable warning that the list is incomplete', async () => {
    const repo = withMock({ maxListedFiles: 2 });
    seedThree();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['a', 'b']);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotImplementedError);
  });

  it('removeAtoms skips an unlisted key with a non-NotFound warning', async () => {
    const repo = withMock({ maxListedFiles: 2 });
    seedThree();
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['c']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(NotImplementedError);
    expect(mock.files.has('c.md')).toBe(true);
  });
});

describe('GistStorageRepository removeAtoms uses one atomic commit', () => {
  it('packs multiple deletes into a single PATCH /gists/{id} call', async () => {
    const repo = makeRepo();
    // Seed three files via three creates, then watch how many PATCH calls
    // fire when we delete them all at once.
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'c', content: { body: 'c' } }));

    const callsBefore = mock.patchCount();
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['a', 'b', 'c']));
    const callsAfter = mock.patchCount();

    expect([...removed.data].sort()).toEqual(['a', 'b', 'c']);
    expect(callsAfter - callsBefore).toBe(1);
    expect(mock.files.size).toBe(0);
  });
});

describe('GistStorageRepository listing', () => {
  it('classifies files as object-summary and encoded-slash prefixes as folder-summary', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'y' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    const byKey = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(byKey).toEqual({ notes: 'folder-summary', top: 'object-summary' });
  });

  it('sorts numeric filenames naturally', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '1', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '10', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: '2', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10']);
  });

  it('reports a missing folder as a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('does/not/exist', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('GistStorageRepository folder semantics', () => {
  it('refuses to delete a non-empty folder (recoverable warning, not fatal)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }));

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
    expect(mock.files.has('notes__a.md')).toBe(true);
  });

  it('refuses to delete a folder that holds only an empty subfolder', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.done).toEqual({ removed: 0, skipped: 1 });
    expect(attempt.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(mock.files.has('notes__sub__.keep')).toBe(true);
  });

  it('deletes an empty folder by removing its .keep', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.done).toEqual({ removed: 1, skipped: 0 });
    expect(mock.files.has('notes__.keep')).toBe(false);
  });

  it('refuses to delete the storage root', async () => {
    const attempt = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['']));
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});
