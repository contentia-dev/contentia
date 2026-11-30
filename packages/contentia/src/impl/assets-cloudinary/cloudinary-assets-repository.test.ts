import { createHash } from 'node:crypto';

import { runAssetsRepositoryContract } from 'contentia/assets/testing';
import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
} from 'contentia/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CloudinaryAssetsRepository, DEFAULT_VARIATIONS } from './cloudinary-assets-repository.js';
import { signParams } from './cloudinary-datasource.js';

// ---------------------------------------------------------------------------
// In-memory Cloudinary behind `fetch`, for the part of the API the repository
// uses, in the request forms Cloudinary documents (fixed folder mode):
//
//   POST   /<cloud>/image/upload                 signed upload; refuses an
//                                                 existing id with overwrite=false;
//                                                 `context` sets contextual metadata
//   POST   /<cloud>/image/context                signed; `command=add` or
//                                                 `remove_all` for `public_ids[]`,
//                                                 answering the ids it updated
//   GET    /<cloud>/resources/image/upload/<id>  one resource; 404 when missing
//   GET    /<cloud>/resources/image/upload       list; `prefix` is a plain string
//                                                 prefix, max_results default 10,
//                                                 max 500, paged by next_cursor;
//                                                 context only with `context=true`
//   DELETE /<cloud>/resources/image/upload       form body `public_ids[]`, at
//                                                 most 100; a verdict per id
//   GET    /<cloud>/folders[/<path>]             root folders, or subfolders
//                                                 (max_results default 10, max 500)
//   POST / DELETE /<cloud>/folders/<path>        create / delete an empty folder
//
// Signed requests are checked the way the SDK signs them: every parameter
// but `file`, `api_key` and `signature`, an array under its name without
// `[]` and its items joined by `,`. Contextual metadata follows Cloudinary's
// documented rules: `key=value` pairs joined by `|`, `=` and `|` in a value
// escaped by `\`, no empty key or value, values of at most 1024 characters,
// at most 1000 pairs. Whether `add` keeps keys it isn't given is not
// documented; here it merges.
//
// Public ids and folder paths go in the URL with literal `/`, as in
// Cloudinary's docs and SDKs; an encoded `%2F` is refused. Anything else
// answers 501, so a datasource change that relies on more of the API fails.
// ---------------------------------------------------------------------------

interface StoredResource {
  public_id: string;
  format: string;
  resource_type: 'image';
  type: 'upload';
  version: number;
  bytes: number;
  width: number;
  height: number;
  created_at: string;
  etag: string;
  context?: { custom: Record<string, string> };
}

const CLOUD = 'test-cloud';
const API_KEY = '123456';
const API_SECRET = 'super-secret';
const API_URL = 'https://mock.cloudinary.test/v1_1';
const DELIVERY_URL = 'https://mock-res.cloudinary.test';

const createMockCloudinary = () => {
  const resources = new Map<string, StoredResource>();
  const folders = new Set<string>(['']); // root always exists
  const requests: Array<{ method: string, url: URL, body: string }> = [];
  let versionCounter = 1000;

  const json = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });
  const apiError = (status: number, message: string) => json({ error: { message } }, { status });

  /** One page of `items` per the Admin API's `max_results` / `next_cursor` rules. */
  const paginate = <T>(items: T[], url: URL): { page: T[], next_cursor?: string } | Response => {
    const max = Number(url.searchParams.get('max_results') ?? '10');
    if (!Number.isInteger(max) || max < 1 || max > 500) return apiError(400, 'max_results must be 1-500');
    const start = Number(url.searchParams.get('next_cursor') ?? '0');
    const page = items.slice(start, start + max);
    return start + max < items.length ? { page, next_cursor: String(start + max) } : { page };
  };

  /** The parameters a signature covers, as the SDK signs them. */
  const signedParams = (form: URLSearchParams): Record<string, string | string[]> => {
    const signable: Record<string, string | string[]> = {};
    for (const [k, v] of form) {
      if (k === 'file' || k === 'api_key' || k === 'signature') continue;
      if (k.endsWith('[]')) signable[k.slice(0, -2)] = [...(signable[k.slice(0, -2)] ?? []), v];
      else signable[k] = v;
    }
    return signable;
  };

  /** Decode a `context` value; a string says why Cloudinary would refuse it. */
  const decodeContext = (encoded: string): Record<string, string> | string => {
    const pairs = encoded.split(/(?<!\\)\|/);
    if (pairs.length > 1000) return 'Too many context keys';
    const custom: Record<string, string> = {};
    for (const pair of pairs) {
      const [key, ...rest] = pair.split(/(?<!\\)=/);
      const value = rest.join('=').replace(/\\([=|])/g, '$1');
      if (!key || rest.length === 0 || value === '') return 'Context keys and values cannot be empty';
      if (value.length > 1024) return 'Context values are limited to 1024 characters';
      custom[key] = value;
    }
    return custom;
  };

  /** Decode a URL path tail with literal `/` separators; `null` for an encoded `%2F`. */
  const decodePath = (tail: string): string | null =>
    /%2f/i.test(tail) ? null : tail.split('/').map(decodeURIComponent).join('/');

  const directSubfolders = (parent: string): Array<{ name: string, path: string }> => {
    const out: Array<{ name: string, path: string }> = [];
    for (const p of [...folders].sort()) {
      if (p === '' || p === parent) continue;
      const trimmedParent = parent === '' ? '' : `${parent}/`;
      if (!p.startsWith(trimmedParent)) continue;
      const rest = p.slice(trimmedParent.length);
      if (rest === '' || rest.includes('/')) continue;
      out.push({ name: rest, path: p });
    }
    return out;
  };

  const addFolders = (path: string) => {
    const segments = path.split('/');
    for (let i = 1; i <= segments.length; i++) folders.add(segments.slice(0, i).join('/'));
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const path = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    requests.push({ method, url, body });
    const cloudPrefix = `/v1_1/${CLOUD}`;
    if (!path.startsWith(cloudPrefix)) return apiError(400, 'bad cloud');
    const rest = path.slice(cloudPrefix.length);

    // ---- Signed upload --------------------------------------------------
    if (rest === '/image/upload' && method === 'POST') {
      const form = new URLSearchParams(body);
      const expected = await signParams(signedParams(form), API_SECRET);
      if (expected !== form.get('signature')) return apiError(401, 'invalid signature');
      const publicId = form.get('public_id')!;
      const overwrite = form.get('overwrite') !== 'false';
      if (resources.has(publicId) && !overwrite) return apiError(400, 'Resource already exists');
      const contextParam = form.get('context');
      const custom = contextParam === null ? undefined : decodeContext(contextParam);
      if (typeof custom === 'string') return apiError(400, custom);
      const file = form.get('file') ?? '';
      const dataPayload = file.startsWith('data:') ? file.slice(file.indexOf(',') + 1) : file;
      versionCounter += 1;
      const resource: StoredResource = {
        public_id: publicId,
        format: 'png',
        resource_type: 'image',
        type: 'upload',
        version: versionCounter,
        bytes: dataPayload.length,
        width: 100,
        height: 100,
        created_at: new Date().toISOString(),
        etag: `etag-${versionCounter}`,
        ...(custom === undefined ? {} : { context: { custom } }),
      };
      resources.set(publicId, resource);
      // In fixed folder mode an upload whose public_id contains `/` creates the ancestor folders.
      const parent = publicId.split('/').slice(0, -1).join('/');
      if (parent !== '') addFolders(parent);
      return json(resource);
    }

    // ---- Signed: contextual metadata ----------------------------------
    if (rest === '/image/context' && method === 'POST') {
      const form = new URLSearchParams(body);
      const expected = await signParams(signedParams(form), API_SECRET);
      if (expected !== form.get('signature')) return apiError(401, 'invalid signature');
      const ids = form.getAll('public_ids[]');
      if (ids.length === 0) return apiError(400, 'Must specify public_ids');
      const command = form.get('command');
      const updated = ids.filter(id => resources.has(id));
      if (command === 'remove_all') {
        for (const id of updated) delete resources.get(id)!.context;
        return json({ public_ids: updated });
      }
      if (command !== 'add') return apiError(400, `Unknown command ${command}`);
      const custom = decodeContext(form.get('context') ?? '');
      if (typeof custom === 'string') return apiError(400, custom);
      for (const id of updated) {
        const resource = resources.get(id)!;
        const merged = { ...resource.context?.custom, ...custom };
        if (Object.keys(merged).length > 1000) return apiError(400, 'Too many context keys');
        resource.context = { custom: merged };
      }
      return json({ public_ids: updated });
    }

    // ---- Admin: list resources / bulk delete ---------------------------
    if (rest === '/resources/image/upload' && method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const withContext = url.searchParams.get('context') === 'true';
      const matched = [...resources.values()]
        .filter(r => r.public_id.startsWith(prefix))
        .sort((a, b) => (a.public_id < b.public_id ? -1 : 1))
        .map(({ context, ...r }) => (withContext && context ? { ...r, context } : r));
      const paged = paginate(matched, url);
      if (paged instanceof Response) return paged;
      return json({ resources: paged.page, next_cursor: paged.next_cursor });
    }
    if (rest === '/resources/image/upload' && method === 'DELETE') {
      const ids = new URLSearchParams(body).getAll('public_ids[]');
      if (ids.length === 0) return apiError(400, 'Must specify public_ids, prefix or all');
      if (ids.length > 100) return apiError(400, 'Too many public_ids (maximum 100)');
      const deleted: Record<string, string> = {};
      for (const id of ids) {
        deleted[id] = resources.delete(id) ? 'deleted' : 'not_found';
      }
      return json({ deleted, partial: false });
    }

    // ---- Admin: single resource ---------------------------------------
    const singleMatch = rest.match(/^\/resources\/image\/upload\/(.+)$/);
    if (singleMatch && method === 'GET') {
      const id = decodePath(singleMatch[1]);
      if (id === null) return apiError(400, 'Invalid public_id path');
      const resource = resources.get(id);
      if (!resource) return apiError(404, `Resource not found - ${id}`);
      return json(resource);
    }

    // ---- Admin: folders -----------------------------------------------
    if (rest === '/folders' && method === 'GET') {
      return json({ folders: directSubfolders('') });
    }
    const folderMatch = rest.match(/^\/folders\/(.+)$/);
    const folderPath = folderMatch ? decodePath(folderMatch[1]) : null;
    if (folderMatch && folderPath === null) return apiError(400, 'Invalid folder path');
    if (folderPath !== null && method === 'GET') {
      if (!folders.has(folderPath)) return apiError(404, `Can't find folder with path ${folderPath}`);
      const paged = paginate(directSubfolders(folderPath), url);
      if (paged instanceof Response) return paged;
      return json({ folders: paged.page, next_cursor: paged.next_cursor });
    }
    if (folderPath !== null && method === 'POST') {
      addFolders(folderPath);
      return json({ success: true, path: folderPath, name: folderPath.split('/').pop() });
    }
    if (folderPath !== null && method === 'DELETE') {
      const hasChildren = [...folders].some(p => p !== folderPath && p.startsWith(`${folderPath}/`))
        || [...resources.keys()].some(p => p.startsWith(`${folderPath}/`));
      if (hasChildren) return apiError(409, 'Folder is not empty');
      folders.delete(folderPath);
      return json({ deleted: [folderPath] });
    }

    return new Response(`{"unhandled":"${method} ${path}"}`, { status: 501 });
  };

  return { resources, folders, requests, fetch: fetchImpl };
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockCloudinary>;

beforeEach(() => {
  mock = createMockCloudinary();
});
afterEach(() => {
  mock.resources.clear();
  mock.folders.clear();
  mock.folders.add('');
});

const repoOn = (fetchImpl: typeof fetch) =>
  new CloudinaryAssetsRepository({
    auth: { cloudName: CLOUD, apiKey: API_KEY, apiSecret: API_SECRET },
    apiUrl: API_URL,
    deliveryUrl: DELIVERY_URL,
    fetch: fetchImpl,
  });

const makeRepo = () => repoOn(mock.fetch);

/** `mock.fetch`, answering `respond(...)` instead whenever it returns a response. */
const intercept = (respond: (method: string, url: URL) => Response | undefined): typeof fetch => async (input, init) =>
  respond((init?.method ?? 'GET').toUpperCase(), new URL(String(input))) ?? mock.fetch(input, init);

runAssetsRepositoryContract({
  name: 'CloudinaryAssetsRepository (in-memory Cloudinary)',
  makeRepo: () => repoOn(createMockCloudinary().fetch),
});

/** Store a resource (and its folders) directly, bypassing the API. */
const seedResource = (publicId: string) => {
  mock.resources.set(publicId, {
    public_id: publicId,
    format: 'png',
    resource_type: 'image',
    type: 'upload',
    version: 1,
    bytes: 1,
    width: 1,
    height: 1,
    created_at: '2026-01-01T00:00:00Z',
    etag: `etag-${publicId}`,
  });
  const segments = publicId.split('/').slice(0, -1);
  for (let i = 1; i <= segments.length; i++) mock.folders.add(segments.slice(0, i).join('/'));
};

const deleteRequests = () =>
  mock.requests.filter(r => r.method === 'DELETE' && r.url.pathname.endsWith('/resources/image/upload'));

const samplePng = (): Uint8Array => {
  // Tiny PNG header so the payload has a recognisable shape, but the mock
  // doesn't care about the content beyond its length.
  return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('signParams', () => {
  it('produces the SHA-1 hex digest of `sorted-kv + secret` — pinned against `shasum`', async () => {
    // Verified externally: shasum -a 1 over the exact concatenation Cloudinary's
    // signing formula produces — `public_id=sample&timestamp=1234567890abcd`.
    const expected = 'bd4cfd249b578dcb16fe1b961225159591d7aa0e';
    const actual = await signParams({ public_id: 'sample', timestamp: 1234567890 }, 'abcd');
    expect(actual).toBe(expected);
  });

  it('sorts keys deterministically — order of input does not affect the signature', async () => {
    const a = await signParams({ b: 'x', a: 'y' }, 'k');
    const b = await signParams({ a: 'y', b: 'x' }, 'k');
    expect(a).toBe(b);
  });

  it('signs `&` in a value as `%26` and an array as its items joined by `,`, as the SDK does', async () => {
    const sha1 = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex');
    expect(await signParams({ context: 'alt=a&b', public_ids: ['x', 'y'], timestamp: 1 }, 'k'))
      .toBe(sha1('context=alt=a%26b&public_ids=x,y&timestamp=1k'));
  });
});

describe('CloudinaryAssetsRepository asset operations', () => {
  it('createAsset signs the upload and round-trips public_id + format', async () => {
    const asset = await ContentiaTask.runPromise(
      makeRepo().createAsset({ key: 'photos/hero', content: samplePng(), mimeType: 'image/png' }),
    );

    expect(asset.type).toBe('asset');
    expect(asset.key).toBe('photos/hero');
    expect(asset.content).toMatchObject({
      publicId: 'photos/hero',
      format: 'png',
      resourceType: 'image',
    });
    expect(mock.resources.has('photos/hero')).toBe(true);
  });

  it('getAsset returns the stored resource; missing keys raise NotFoundError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png' }),
    );

    const fetched = await ContentiaTask.runPromise(repo.getAsset('photo'));
    expect(fetched.key).toBe('photo');

    await expect(ContentiaTask.runPromise(repo.getAsset('missing'))).rejects.toThrow(NotFoundError);
  });

  it('deleteAssets emits per-key results and surfaces missing keys as recoverable warnings', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'a', content: samplePng(), mimeType: 'image/png' }),
    );
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'b', content: samplePng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.deleteAssets(['a', 'b', 'never-existed']),
    );

    expect([...collected.data].sort()).toEqual(['a', 'b']);
    expect(collected.done.removed).toBe(2);
    expect(collected.done.skipped).toBe(1);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('CloudinaryAssetsRepository deletes', () => {
  it('deleteAssets sends at most 100 public ids per request', async () => {
    const keys = Array.from({ length: 150 }, (_, i) => `bulk/${String(i).padStart(3, '0')}`);
    for (const key of keys) seedResource(key);

    const collected = await ContentiaStream.runPromiseCollect(makeRepo().deleteAssets(keys));
    expect(collected.done).toEqual({ removed: 150, skipped: 0 });
    expect(mock.resources.size).toBe(0);
    expect(deleteRequests().map(r => new URLSearchParams(r.body).getAll('public_ids[]').length)).toEqual([100, 50]);
  });

  it('deleteAssets reports a failed request once and skips only its keys', async () => {
    const keys = Array.from({ length: 103 }, (_, i) => `bulk/${String(i).padStart(3, '0')}`);
    for (const key of keys) seedResource(key);
    let calls = 0;
    const repo = repoOn(
      intercept(method =>
        method === 'DELETE' && ++calls === 2 ? new Response('upstream down', { status: 503 }) : undefined
      ),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.deleteAssets(keys));
    expect(collected.done).toEqual({ removed: 100, skipped: 3 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect([...mock.resources.keys()].sort()).toEqual(keys.slice(100));
  });

  it('deleteAssets skips a key Cloudinary does not confirm with an InternalError', async () => {
    const repo = repoOn(intercept(method =>
      method === 'DELETE'
        ? new Response(JSON.stringify({ deleted: { a: 'queued' } }), { status: 200 })
        : undefined
    ));

    const collected = await ContentiaStream.runPromiseCollect(repo.deleteAssets(['a', 'b']));
    expect(collected.done).toEqual({ removed: 0, skipped: 2 });
    expect(collected.recoverableErrors).toHaveLength(2);
    for (const error of collected.recoverableErrors) expect(error).toBeInstanceOf(InternalError);
  });

  it('deleteAsset treats a missing asset as deleted, and an unconfirmed delete as an InternalError', async () => {
    await ContentiaTask.runPromise(makeRepo().deleteAsset('never-existed'));

    const repo = repoOn(
      intercept(method =>
        method === 'DELETE' ? new Response(JSON.stringify({ deleted: {} }), { status: 200 }) : undefined
      ),
    );
    await expect(ContentiaTask.runPromise(repo.deleteAsset('a'))).rejects.toBeInstanceOf(InternalError);
  });
});

describe('CloudinaryAssetsRepository lookups and updates', () => {
  it('sends public ids and folder paths with literal slashes', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/sub/hero', content: samplePng(), mimeType: 'image/png' }),
    );

    expect((await ContentiaTask.runPromise(repo.getAsset('photos/sub/hero'))).key).toBe('photos/sub/hero');
    expect((await ContentiaTask.runPromise(repo.getFolder('photos/sub'))).key).toBe('photos/sub');
    const paths = mock.requests.filter(r => r.method === 'GET').map(r => r.url.pathname);
    expect(paths).toContain(`/v1_1/${CLOUD}/resources/image/upload/photos/sub/hero`);
    expect(paths).toContain(`/v1_1/${CLOUD}/folders/photos/sub`);
  });

  it('getResource propagates a failed lookup instead of falling back to folders', async () => {
    seedResource('photo');
    const repo = repoOn(
      intercept((method, url) =>
        method === 'GET' && url.pathname.endsWith('/resources/image/upload/photo')
          ? new Response('upstream down', { status: 503 })
          : undefined
      ),
    );

    await expect(ContentiaTask.runPromise(repo.getResource('photo'))).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('CloudinaryAssetsRepository updateAsset', () => {
  const contextRequests = () => mock.requests.filter(r => r.url.pathname.endsWith('/image/context'));
  const customMetadataOf = (asset: { content: Record<string, unknown> }) => asset.content['customMetadata'];

  it('createAsset stores customMetadata as contextual metadata', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png', customMetadata: { alt: 'a' } }),
    );
    expect(mock.resources.get('photo')?.context).toEqual({ custom: { alt: 'a' } });
    expect(customMetadataOf(await ContentiaTask.runPromise(repo.getAsset('photo')))).toEqual({ alt: 'a' });
  });

  it('replaces the contextual metadata, and the update reads back', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({
        key: 'photo',
        content: samplePng(),
        mimeType: 'image/png',
        customMetadata: { alt: 'old', caption: 'gone' },
      }),
    );

    const updated = await ContentiaTask.runPromise(
      repo.updateAsset({ key: 'photo', customMetadata: { alt: 'new', credit: 'me' } }),
    );
    expect(customMetadataOf(updated)).toEqual({ alt: 'new', credit: 'me' });
    expect(customMetadataOf(await ContentiaTask.runPromise(repo.getAsset('photo')))).toEqual({
      alt: 'new',
      credit: 'me',
    });
    // Cleared first, so a merging `add` can't keep `caption`.
    expect(contextRequests().map(r => new URLSearchParams(r.body).get('command'))).toEqual(['remove_all', 'add']);
  });

  it('an empty customMetadata clears the contextual metadata with remove_all alone', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png', customMetadata: { alt: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateAsset({ key: 'photo', customMetadata: {} }));
    expect(customMetadataOf(updated)).toEqual({});
    expect(mock.resources.get('photo')?.context).toBeUndefined();
    expect(contextRequests()).toHaveLength(1);
  });

  it('round-trips `=` and `|` in values through the documented escaping', async () => {
    seedResource('photo');
    const updated = await ContentiaTask.runPromise(
      makeRepo().updateAsset({ key: 'photo', customMetadata: { alt: 'a=b|c', note: 'x & y' } }),
    );
    expect(customMetadataOf(updated)).toEqual({ alt: 'a=b|c', note: 'x & y' });
  });

  it('listResources returns the contextual metadata of each asset', async () => {
    seedResource('photos/hero');
    await ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photos/hero', customMetadata: { alt: 'hero' } }));
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listResources('photos', { pagination: { offset: 0, limit: 10 }, depth: 1 }),
    );
    expect(customMetadataOf(collected.data[0] as never)).toEqual({ alt: 'hero' });
  });

  it('an update without customMetadata changes nothing', async () => {
    seedResource('photo');
    const updated = await ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photo' }));
    expect(updated.key).toBe('photo');
    expect(contextRequests()).toHaveLength(0);
  });

  it('fails with BadRequestError for mimeType or cacheControl, which Cloudinary keeps no setting for, and sends nothing', async () => {
    seedResource('photo');
    const before = mock.requests.length;
    for (const update of [{ mimeType: 'image/webp' }, { cacheControl: 'no-store' }]) {
      await expect(
        ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photo', customMetadata: { alt: 'x' }, ...update })),
      ).rejects.toMatchObject({ code: BadRequestError.CODE });
    }
    expect(mock.requests.length).toBe(before);
  });

  it('fails with InvalidData for metadata Cloudinary would refuse, and sends nothing', async () => {
    seedResource('photo');
    const before = mock.requests.length;
    const invalid: Array<Record<string, string>> = [
      { alt: '' },
      { 'a|b': 'x' },
      { alt: 'x'.repeat(1025) },
      { alt: 'tab\there' },
    ];
    for (const customMetadata of invalid) {
      await expect(ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photo', customMetadata })))
        .rejects.toMatchObject({ code: InvalidData.CODE });
    }
    expect(mock.requests.length).toBe(before);
  });

  it('fails with NotFoundError for a missing asset without touching its context', async () => {
    await expect(
      ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'missing', customMetadata: { alt: 'x' } })),
    ).rejects.toMatchObject({ code: NotFoundError.CODE });
    expect(contextRequests()).toHaveLength(0);
  });

  it('fails with InternalError when the read-back differs from the update', async () => {
    seedResource('photo');
    let reads = 0;
    const repo = repoOn(intercept((method, url) => {
      if (method !== 'GET' || !url.pathname.endsWith('/resources/image/upload/photo')) return undefined;
      if (++reads < 2) return undefined;
      return new Response(JSON.stringify({ ...mock.resources.get('photo'), context: { custom: { alt: 'other' } } }));
    }));
    await expect(ContentiaTask.runPromise(repo.updateAsset({ key: 'photo', customMetadata: { alt: 'x' } })))
      .rejects.toMatchObject({ code: InternalError.CODE });
  });
});

describe('CloudinaryAssetsRepository URL / variation generation', () => {
  it('getUrls emits the deterministic delivery URL — no API call needed', async () => {
    const repo = makeRepo();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/hero', content: samplePng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getUrls([asset]));
    expect(collected.data).toHaveLength(1);
    expect(collected.data[0].url).toMatch(
      new RegExp(`^${DELIVERY_URL}/${CLOUD}/image/upload/v\\d+/photos/hero\\.png$`),
    );
  });

  it('getVariations emits the default six transforms with the correct URL shape', async () => {
    const repo = makeRepo();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getVariations([asset]));
    expect(collected.data).toHaveLength(1);
    const variations = collected.data[0].variations;

    expect(Object.keys(variations).sort()).toEqual(
      DEFAULT_VARIATIONS.map(v => v.name).sort(),
    );
    expect(variations.thumbnail.url).toMatch(
      new RegExp(`^${DELIVERY_URL}/${CLOUD}/image/upload/c_fill,w_150,h_150/v\\d+/photo\\.png$`),
    );
    expect(variations.thumbnail.width).toBe(150);
    expect(variations.webp.mimeType).toBe('image/webp');
  });

  it('honours a custom variation set when one is supplied', async () => {
    const repo = new CloudinaryAssetsRepository({
      auth: { cloudName: CLOUD, apiKey: API_KEY, apiSecret: API_SECRET },
      apiUrl: API_URL,
      deliveryUrl: DELIVERY_URL,
      fetch: mock.fetch,
      variations: [{ name: 'tiny', transform: 'w_50,h_50,c_fill', width: 50, height: 50 }],
    });
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png' }),
    );
    const collected = await ContentiaStream.runPromiseCollect(repo.getVariations([asset]));
    expect(Object.keys(collected.data[0].variations)).toEqual(['tiny']);
  });
});

describe('CloudinaryAssetsRepository folders + listing', () => {
  it('createFolder creates a real Cloudinary folder; listResources surfaces it', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'photos' }));

    expect(mock.folders.has('photos')).toBe(true);

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listResources('', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );

    const byKey = Object.fromEntries(collected.data.map(r => [r.key, r.type] as const));
    expect(byKey).toEqual({ photos: 'folder' });
  });

  it('listResources returns direct children only — nested assets do not leak in', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'photos' }));
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/hero', content: samplePng(), mimeType: 'image/png' }),
    );
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/sub/nested', content: samplePng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listResources('photos', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );

    // The "sub" folder is auto-created by uploading "photos/sub/nested".
    const types = Object.fromEntries(collected.data.map(r => [r.key, r.type] as const));
    expect(types['photos/hero']).toBe('asset');
    expect(types['photos/sub']).toBe('folder');
    expect(types['photos/sub/nested']).toBeUndefined(); // nested asset is filtered out
  });

  it("listResources keeps only the folder's own children, not ids that merely start with its name", async () => {
    seedResource('photos/hero');
    seedResource('photos-hero');
    seedResource('photosynthesis/leaf');

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listResources('photos', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );

    expect(collected.data.map(r => r.key)).toEqual(['photos/hero']);
    const list = mock.requests.find(r => r.method === 'GET' && r.url.pathname.endsWith('/resources/image/upload'));
    expect(list?.url.searchParams.get('prefix')).toBe('photos/');
  });

  it('listResources returns every subfolder and resource, across pages', async () => {
    for (let i = 0; i < 12; i++) mock.folders.add(`photos/album-${String(i).padStart(2, '0')}`);
    for (let i = 0; i < 501; i++) seedResource(`photos/${String(i).padStart(3, '0')}`);

    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listResources('photos', { pagination: { offset: 0, limit: 1000 }, depth: 1 }),
    );

    expect(collected.done.total).toBe(513);
    expect(collected.data.filter(r => r.type === 'folder')).toHaveLength(12);
    expect(collected.data.filter(r => r.type === 'asset')).toHaveLength(501);
  });

  it('listResources on a missing folder surfaces a recoverable NotFoundError', async () => {
    const collected = await ContentiaStream.runPromiseCollect(
      makeRepo().listResources('does/not/exist', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );
    expect(collected.data).toEqual([]);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('CloudinaryAssetsRepository getMetadata', () => {
  it('returns ImageMetadata with width/height/mimeType for image assets', async () => {
    const repo = makeRepo();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: samplePng(), mimeType: 'image/png' }),
    );
    const collected = await ContentiaStream.runPromiseCollect(repo.getMetadata([asset]));

    expect(collected.data).toHaveLength(1);
    const meta = collected.data[0].metadata;
    expect(meta.kind).toBe('image');
    if (meta.kind === 'image') {
      expect(meta.width).toBe(100);
      expect(meta.height).toBe(100);
      expect(meta.mimeType).toBe('image/png');
    }
  });
});
