import { createHash } from 'node:crypto';

import {
  ContentiaStream,
  ContentiaTask,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { B2_FAKE, type B2Fake, backblazeContractCase, createB2Fake, fakeB2DataSource } from './testing/index.js';

import { computeSha1Hex, encodeB2FileName } from './b2-datasource.js';
import { B2StorageRepository } from './b2-storage-repository.js';

// SHA-1 in Node — what upload bodies are compared against.
const sha1 = (s: string): string => createHash('sha1').update(s, 'utf8').digest('hex');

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

const PAGE = { offset: 0, limit: 2000 };

let fake: B2Fake;

const makeRepo = (basePath?: string, fetchImpl: typeof fetch = fake.fetch): B2StorageRepository =>
  new B2StorageRepository({
    dataSource: fakeB2DataSource(fake, fetchImpl),
    basePath,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const urlOf = (input: RequestInfo | URL): string => typeof input === 'string' ? input : (input as URL).toString();

/** A `fetch` that answers `status` for one B2 API call and passes everything else to the fake. */
const failing = (endpoint: string, status: number): typeof fetch => async (input, init) =>
  urlOf(input).endsWith(`/b2api/v3/${endpoint}`)
    ? new Response(JSON.stringify({ status, code: 'service_unavailable', message: 'down' }), { status })
    : fake.fetch(input, init);

const create = (repo: B2StorageRepository, key: string, body: string) =>
  ContentiaTask.runPromise(repo.createObject({ type: 'object', key, content: { body } }));

beforeEach(() => {
  fake = createB2Fake();
});

// ---------------------------------------------------------------------------
// Helper unit tests
// ---------------------------------------------------------------------------

describe('computeSha1Hex', () => {
  it("matches Node's sha1 implementation", async () => {
    const hex = await computeSha1Hex('hello world');
    expect(hex).toBe('2aae6c35c94fcfb415dbe95f408b9ce91ee846ed');
  });

  it('handles empty strings', async () => {
    const hex = await computeSha1Hex('');
    expect(hex).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
  });
});

describe('encodeB2FileName', () => {
  it('percent-encodes UTF-8 but keeps `/` literal, as B2 requires in a URL path', () => {
    expect(encodeB2FileName('notes/sub/hello world+1.md')).toBe('notes/sub/hello%20world%2B1.md');
    expect(encodeB2FileName('日本/語')).toBe('%E6%97%A5%E6%9C%AC/%E8%AA%9E');
  });
});

// ---------------------------------------------------------------------------
// Repository tests
// ---------------------------------------------------------------------------

describe('B2StorageRepository', () => {
  it('createObject + getObject round-trip uses two-phase upload + SHA-1 verification', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/hello', 'hi');
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // fileId surfaces as revisionId.
    expect(created.metadata?.revisionId).toBe(fake.versions.get('notes/hello.md')?.[0]?.fileId);

    // The two-phase upload pattern fired: one authorize + one get_upload_url + one upload.
    expect(fake.calls.get('b2_authorize_account')).toBe(1);
    expect(fake.calls.get('b2_get_upload_url')).toBe(1);
    expect(fake.calls.get('upload')).toBe(1);

    const versions = fake.versions.get('notes/hello.md');
    expect(versions).toHaveLength(1);
    expect(versions![0]?.content).toBe('hi');

    // Round-trip — uses the download URL.
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('upload includes X-Bz-Content-Sha1 header that matches the body', async () => {
    await create(makeRepo(), 'notes/x', 'a');
    expect(fake.lastUploadHeaders?.['X-Bz-Content-Sha1']).toBe(sha1('a'));
    expect(fake.versions.size).toBe(1);
  });

  it('upload uses bare `Authorization: <upload-token>` header (no Bearer/Token prefix)', async () => {
    await create(makeRepo(), 'notes/x', 'a');
    const auth = fake.lastUploadHeaders?.['Authorization'];
    expect(auth).toBeTruthy();
    expect(auth).not.toMatch(/^(Bearer|Token|Basic) /);
    // The token is one we previously issued via b2_get_upload_url.
    expect(fake.uploadTokens.has(auth!)).toBe(true);
  });

  it('upload URL is distinct from the API URL (two-phase upload)', async () => {
    let uploadHostname = '';
    const sniff: typeof fetch = async (input, init) => {
      const u = urlOf(input);
      if (u.startsWith(B2_FAKE.uploadUrlPrefix)) uploadHostname = new URL(u).hostname;
      return fake.fetch(input, init);
    };
    await create(makeRepo(undefined, sniff), 'notes/x', 'a');
    expect(uploadHostname).toBe(new URL(B2_FAKE.uploadUrlPrefix).hostname);
    expect(uploadHostname).not.toBe(new URL(B2_FAKE.apiUrl).hostname);
  });

  it('createObject rejects duplicates via the resolveFile probe', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', 'a');
    await expect(create(repo, 'notes/x', 'b')).rejects.toThrow(/already exists/i);
  });

  it('updateObject creates a new file version with a new revisionId', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', 'a');
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    // Two physical versions, newest first; the latest is what reads see.
    expect(fake.versions.get('notes/x.md')?.map(v => v.content)).toEqual(['b', 'a']);
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.content).toEqual({ body: 'b' });
  });

  it('reads and writes file names with `/`, spaces and non-ASCII through the documented encoding', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/sub dir/日本 1', 'deep');
    expect(fake.versions.has('notes/sub dir/日本 1.md')).toBe(true);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/sub dir/日本 1'));
    expect(fetched.content).toEqual({ body: 'deep' });
  });

  it('createFolder lays down a `.keep` placeholder file', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'empty' }));
    expect(fake.versions.has('empty/.keep')).toBe(true);
  });

  it('getFolder fails for a missing path', async () => {
    await expect(ContentiaTask.runPromise(makeRepo().getFolder('nowhere'))).rejects.toThrow(NotFoundError);
  });

  it('basePath scopes the file names under that prefix', async () => {
    const repo = makeRepo('tenant-a');
    await create(repo, 'notes/x', 'a');
    expect(fake.versions.has('tenant-a/notes/x.md')).toBe(true);
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/x'));
    expect(fetched.key).toBe('notes/x');
  });

  it('account auth is cached across operations (single b2_authorize_account call)', async () => {
    const repo = makeRepo();
    await create(repo, 'a', 'a');
    await create(repo, 'b', 'b');
    await create(repo, 'c', 'c');
    expect(fake.calls.get('b2_authorize_account')).toBe(1);
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    fake.seed('notes/broken.json', '{not json');
    await expect(ContentiaTask.runPromise(makeRepo().getObject('notes/broken'))).rejects.toMatchObject({
      code: InvalidData.CODE,
    });
  });
});

describe('B2StorageRepository write preconditions', () => {
  it('declares every precondition best-effort: b2_upload_file has no conditional upload', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('updateObject with a stale revisionId fails before uploading', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', 'v1');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'v2' } }));
    const uploads = fake.calls.get('upload');

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'notes/x',
          content: { body: 'v3' },
          metadata: { revisionId: created.metadata?.revisionId },
        }),
      ),
    ).rejects.toMatchObject({ code: VersionMismatchError.CODE });
    expect(fake.calls.get('upload')).toBe(uploads);
    expect(fake.versions.get('notes/x.md')?.[0]?.content).toBe('v2');
  });

  it('updateObject with the current revisionId uploads a new version', async () => {
    const repo = makeRepo();
    const created = await create(repo, 'notes/x', 'v1');
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({
        key: 'notes/x',
        content: { body: 'v2' },
        metadata: { revisionId: created.metadata?.revisionId },
      }),
    );
    expect(updated.content).toEqual({ body: 'v2' });
  });
});

describe('B2StorageRepository failed probes', () => {
  it('getObject reports a failed listing as that error, not as a missing key', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', 'a');
    const broken = makeRepo(undefined, failing('b2_list_file_names', 503));
    await expect(ContentiaTask.runPromise(broken.getObject('notes/x'))).rejects.toThrow(ServiceUnavailableError);
    await expect(ContentiaTask.runPromise(broken.getAtom('notes/x'))).rejects.toThrow(ServiceUnavailableError);
  });

  it('createObject does not upload when the existence probe fails', async () => {
    const broken = makeRepo(undefined, failing('b2_list_file_names', 503));
    await expect(create(broken, 'notes/x', 'a')).rejects.toThrow(ServiceUnavailableError);
    expect(fake.versions.size).toBe(0);
    expect(fake.calls.get('upload')).toBeUndefined();
  });

  it('removeAtoms reports a failed probe as that error, not as a missing key', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', 'a');
    const broken = makeRepo(undefined, failing('b2_list_file_names', 503));
    const result = await ContentiaStream.runPromiseCollect(broken.removeAtoms(['notes/x']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect(fake.versions.has('notes/x.md')).toBe(true);
  });
});

describe('B2StorageRepository removeAtoms', () => {
  it('deletes every version, so an older one never becomes current', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', 'v1');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'v2' } }));
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'v3' } }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(fake.versions.has('notes/x.md')).toBe(false);
    await expect(ContentiaTask.runPromise(repo.getObject('notes/x'))).rejects.toThrow(NotFoundError);
  });

  it('follows nextFileName/nextFileId through more than one page of versions', async () => {
    const repo = makeRepo();
    // 1001 versions of one name, plus a neighbour that must survive.
    for (let i = 0; i <= 1000; i++) fake.seed('notes/x.md', `v${i}`);
    fake.seed('notes/x.md.bak', 'keep me');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x']));
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(fake.versions.has('notes/x.md')).toBe(false);
    expect(fake.versions.get('notes/x.md.bak')).toHaveLength(1);
  });

  it('deletes with the (fileName, fileId) tuple of each version', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/x', 'a');
    const fileId = fake.versions.get('notes/x.md')![0]!.fileId;
    const deleteBodies: Array<{ fileName: string, fileId: string }> = [];
    const sniff: typeof fetch = async (input, init) => {
      if (urlOf(input).endsWith('/b2_delete_file_version')) deleteBodies.push(JSON.parse(init?.body as string));
      return fake.fetch(input, init);
    };
    await ContentiaStream.runPromiseCollect(makeRepo(undefined, sniff).removeAtoms(['notes/x']));
    expect(deleteBodies).toEqual([{ fileName: 'notes/x.md', fileId }]);
  });

  it('removes several keys and reports missing ones as skipped', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) await create(repo, `notes/${k}`, k);
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 1 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(removed.recoverableErrors).toHaveLength(1);
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
    expect(fake.versions.size).toBe(0);
  });

  it('removes an empty folder (its `.keep`) and refuses a non-empty one with ForbiddenError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'full' }));
    await create(repo, 'full/a', 'a');

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full']));
    expect(result.data).toEqual(['empty']);
    expect(result.done).toEqual({ removed: 1, skipped: 1 });
    expect(result.recoverableErrors).toHaveLength(1);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(fake.versions.has('empty/.keep')).toBe(false);
    expect(fake.versions.has('full/a.md')).toBe(true);
  });
});

describe('B2StorageRepository listings', () => {
  it('listAtomSummaries uses b2_list_file_names with delimiter for subfolder grouping', async () => {
    const repo = makeRepo();
    await create(repo, 'notes/a', 'a');
    await create(repo, 'notes/b', 'b');
    await create(repo, 'notes/sub/c', 'c');

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = Object.fromEntries(collected.data.map(s => [s.key, s.type] as const));
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('follows nextFileName past the first 1000 entries of a folder', async () => {
    // Seeded directly: 1001 uploads through the repository would be slow for no extra coverage.
    for (let i = 0; i <= 1000; i++) fake.seed(`notes/${String(i).padStart(4, '0')}.md`, `${i}`);

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(collected.done.total).toBe(1001);
    expect(collected.data.at(-1)?.key).toBe('notes/1000');
  });

  it('finds a key whose file sorts after 1000 dotted siblings', async () => {
    // `notes/a.<n>/…` folders all sort before `notes/a.md`; each collapses to one entry.
    for (let i = 0; i < 1001; i++) fake.seed(`notes/a.${String(i).padStart(4, '0')}x/inner.md`, 'x');
    fake.seed('notes/a.md', 'mine');

    const fetched = await ContentiaTask.runPromise(makeRepo().getObject('notes/a'));
    expect(fetched.content).toEqual({ body: 'mine' });
  });
});

runStorageRepositoryContract(backblazeContractCase);
