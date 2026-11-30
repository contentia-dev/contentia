import { runAssetsRepositoryContract } from 'contentia/assets/testing';
import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
} from 'contentia/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CloudflareImagesAssetsRepository, defaultDeliveryUrl } from './cf-images-assets-repository.js';
import { type CloudflareImageResource } from './cf-images-datasource.js';

// ---------------------------------------------------------------------------
// In-memory Cloudflare Images mock. Cloudflare's API wraps every response
// in `{result, success, errors, messages}` — the mock honours that envelope.
// An upload with an id that is already taken is refused with 409 (code
// 5409), and GET / PATCH / DELETE of a missing id answer 404. Metadata over
// 1024 bytes (measured as JSON) is refused with 400, per Cloudflare's schema.
//
// Cloudflare's schema doesn't say whether `PATCH` `metadata` replaces the
// stored metadata or merges into it, so the mock does either: `merge` by
// default, the reading under which an update can leave old keys behind.
// ---------------------------------------------------------------------------

const ACCOUNT_ID = 'acct';
const ACCOUNT_HASH = 'hash-XXXXXX';
const API_URL = 'https://mock.cloudflare.test/client/v4';

interface StoredImage {
  id: string;
  filename?: string;
  uploaded: string;
  size: number;
  body: string;
  metadata: Record<string, string>;
}

const createMockCfImages = (options: { patchMetadata?: 'merge' | 'replace' } = {}) => {
  const patchMetadata = options.patchMetadata ?? 'merge';
  const images = new Map<string, StoredImage>();
  const requests: Array<{ method: string, url: URL, body?: string }> = [];
  const tooLarge = (metadata: Record<string, string>) =>
    new TextEncoder().encode(JSON.stringify(metadata)).byteLength > 1024;

  const okEnvelope = (result: unknown) => ({
    success: true,
    errors: [],
    messages: [],
    result,
  });

  const errEnvelope = (message: string) => ({
    success: false,
    errors: [{ message }],
    messages: [],
    result: null,
  });

  const json = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });

  const resourceFor = (img: StoredImage): CloudflareImageResource => ({
    id: img.id,
    filename: img.filename,
    uploaded: img.uploaded,
    requireSignedURLs: false,
    variants: [
      `https://imagedelivery.net/${ACCOUNT_HASH}/${img.id}/public`,
      `https://imagedelivery.net/${ACCOUNT_HASH}/${img.id}/thumbnail`,
    ],
    meta: img.metadata,
  });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
    const prefix = `/client/v4/accounts/${ACCOUNT_ID}/images/v1`;
    if (!url.pathname.startsWith(prefix)) return new Response('not found', { status: 404 });
    const tail = url.pathname.slice(prefix.length);

    // POST / — multipart upload
    if (tail === '' && method === 'POST') {
      const form = init?.body as FormData;
      const id = String(form.get('id') ?? `auto-${Date.now()}`);
      if (images.has(id)) {
        return json(
          { success: false, errors: [{ code: 5409, message: 'Resource already exists' }], messages: [] },
          { status: 409 },
        );
      }
      const fileBlob = form.get('file') as Blob | null;
      const body = fileBlob ? await fileBlob.text() : '';
      const filename = (form.get('file') as File | null)?.name;
      const metaStr = form.get('metadata');
      const metadata = typeof metaStr === 'string' ? JSON.parse(metaStr) as Record<string, string> : {};
      if (tooLarge(metadata)) return json(errEnvelope('Metadata must not exceed 1024 bytes'), { status: 400 });
      const image: StoredImage = {
        id,
        filename,
        uploaded: new Date().toISOString(),
        size: body.length,
        body,
        metadata,
      };
      images.set(id, image);
      return json(okEnvelope(resourceFor(image)));
    }

    // GET / — list
    if (tail === '' && method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '100');
      const start = (page - 1) * perPage;
      const all = [...images.values()];
      const slice = all.slice(start, start + perPage);
      return json(okEnvelope({ images: slice.map(resourceFor) }));
    }

    // GET / DELETE /{id}
    const idMatch = tail.match(/^\/(.+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      const image = images.get(id);
      if (method === 'GET') {
        if (!image) return json(errEnvelope('Resource not found'), { status: 404 });
        return json(okEnvelope(resourceFor(image)));
      }
      if (method === 'DELETE') {
        if (!image) return json(errEnvelope('Resource not found'), { status: 404 });
        images.delete(id);
        return json(okEnvelope({}));
      }
      if (method === 'PATCH') {
        if (!image) return json(errEnvelope('Resource not found'), { status: 404 });
        const patch = JSON.parse(init?.body as string) as { metadata?: Record<string, string> };
        if (patch.metadata !== undefined) {
          const metadata = patchMetadata === 'merge' ? { ...image.metadata, ...patch.metadata } : patch.metadata;
          if (tooLarge(metadata)) return json(errEnvelope('Metadata must not exceed 1024 bytes'), { status: 400 });
          image.metadata = metadata;
        }
        return json(okEnvelope(resourceFor(image)));
      }
    }

    return new Response(`{"unhandled":"${method} ${url.pathname}"}`, { status: 501 });
  };

  return { images, requests, fetch: fetchImpl };
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let mock: ReturnType<typeof createMockCfImages>;

beforeEach(() => {
  mock = createMockCfImages();
});
afterEach(() => {
  mock.images.clear();
});

const makeRepo = (fetchImpl: typeof fetch = mock.fetch) =>
  new CloudflareImagesAssetsRepository({
    auth: { apiToken: 'cf-test' },
    accountId: ACCOUNT_ID,
    accountHash: ACCOUNT_HASH,
    apiUrl: API_URL,
    fetch: fetchImpl,
    variants: [
      { name: 'public', mimeType: 'image/jpeg' },
      { name: 'thumbnail', width: 150, height: 150, mimeType: 'image/jpeg' },
      { name: 'medium', width: 800, mimeType: 'image/jpeg' },
    ],
  });

const tinyPng = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

runAssetsRepositoryContract({
  name: 'CloudflareImagesAssetsRepository (in-memory Cloudflare Images)',
  makeRepo: () =>
    new CloudflareImagesAssetsRepository({
      auth: { apiToken: 'cf-test' },
      accountId: ACCOUNT_ID,
      accountHash: ACCOUNT_HASH,
      apiUrl: API_URL,
      fetch: createMockCfImages().fetch,
    }),
  // Folders are id prefixes, so a folder with no images in it doesn't exist to getFolder.
  skip: ['createFolder'],
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CloudflareImagesAssetsRepository CRUD', () => {
  it('creates, reads, and deletes an asset', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createAsset({
        key: 'photos/hero',
        content: tinyPng(),
        mimeType: 'image/png',
        filename: 'hero.png',
        customMetadata: { width: '1200', height: '630' },
      }),
    );
    expect(created.type).toBe('asset');
    expect(created.key).toBe('photos/hero');
    expect((created.content as Record<string, unknown>).cloudflareId).toBe('photos/hero');
    expect(mock.images.has('photos/hero')).toBe(true);

    const fetched = await ContentiaTask.runPromise(repo.getAsset('photos/hero'));
    expect(fetched.key).toBe('photos/hero');

    await ContentiaTask.runPromise(repo.deleteAsset('photos/hero'));
    expect(mock.images.has('photos/hero')).toBe(false);
  });

  it('rejects MIME types outside the allow-list', async () => {
    const repo = new CloudflareImagesAssetsRepository({
      auth: { apiToken: 'cf-test' },
      accountId: ACCOUNT_ID,
      accountHash: ACCOUNT_HASH,
      apiUrl: API_URL,
      fetch: mock.fetch,
      allowedMimeTypes: ['image/png', 'image/jpeg'],
    });
    await expect(
      ContentiaTask.runPromise(
        repo.createAsset({ key: 'bad', content: tinyPng(), mimeType: 'application/pdf' }),
      ),
    ).rejects.toThrow(/Disallowed MIME type/);
  });

  it('deleteAssets skips a missing key with NotFoundError instead of counting it as removed', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createAsset({ key: 'a', content: tinyPng(), mimeType: 'image/png' }));
    await ContentiaTask.runPromise(repo.createAsset({ key: 'b', content: tinyPng(), mimeType: 'image/png' }));

    const collected = await ContentiaStream.runPromiseCollect(repo.deleteAssets(['a', 'b', 'never-existed']));
    expect([...collected.data].sort()).toEqual(['a', 'b']);
    expect(collected.done).toEqual({ removed: 2, skipped: 1 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('deleteAsset treats a missing image as deleted', async () => {
    await ContentiaTask.runPromise(makeRepo().deleteAsset('never-existed'));
  });

  it('createAsset on a taken id fails with EntryAlreadyExistsError and keeps the existing image', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }));
    const before = mock.images.get('photo');

    await expect(
      ContentiaTask.runPromise(repo.createAsset({ key: 'photo', content: new Uint8Array([1]), mimeType: 'image/png' })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(mock.images.get('photo')).toBe(before);
  });

  it('getResource propagates a failed lookup instead of falling back to folders', async () => {
    const repo = new CloudflareImagesAssetsRepository({
      auth: { apiToken: 'cf-test' },
      accountId: ACCOUNT_ID,
      accountHash: ACCOUNT_HASH,
      apiUrl: API_URL,
      fetch: async (input, init) =>
        (init?.method ?? 'GET') === 'GET' && String(input).endsWith('/images/v1/photo')
          ? new Response('upstream down', { status: 503 })
          : mock.fetch(input, init),
    });

    await expect(ContentiaTask.runPromise(repo.getResource('photo'))).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('CloudflareImagesAssetsRepository URLs and variations', () => {
  it('builds the default `public` delivery URL via the imagedelivery.net pattern', async () => {
    const repo = makeRepo();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getUrls([asset]));
    expect(collected.data[0].url).toBe(`https://imagedelivery.net/${ACCOUNT_HASH}/photo/public`);
  });

  it('emits one URL per configured variant (account-level, not per-URL like Cloudinary)', async () => {
    const repo = makeRepo();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getVariations([asset]));
    expect(collected.data).toHaveLength(1);
    const variations = collected.data[0].variations;

    expect(Object.keys(variations).sort()).toEqual(['medium', 'public', 'thumbnail']);
    expect(variations.thumbnail.url).toBe(`https://imagedelivery.net/${ACCOUNT_HASH}/photo/thumbnail`);
    expect(variations.thumbnail.width).toBe(150);
    expect(variations.medium.url).toBe(`https://imagedelivery.net/${ACCOUNT_HASH}/photo/medium`);
  });

  it('percent-encodes each id segment in the default delivery URL, `%` as `%25`', () => {
    expect(defaultDeliveryUrl({ accountHash: ACCOUNT_HASH, imageId: 'photos/100% real #1.png', variant: 'public' }))
      .toBe(`https://imagedelivery.net/${ACCOUNT_HASH}/photos/100%25%20real%20%231.png/public`);
  });

  it('honours `deliveryUrl` override (custom Worker-fronted domain)', async () => {
    const repo = new CloudflareImagesAssetsRepository({
      auth: { apiToken: 'cf-test' },
      accountId: ACCOUNT_ID,
      accountHash: ACCOUNT_HASH,
      apiUrl: API_URL,
      fetch: mock.fetch,
      deliveryUrl: ({ imageId, variant }) => `https://cdn.example.com/${variant}/${imageId}.webp`,
      variants: [{ name: 'public' }],
    });
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }),
    );
    const collected = await ContentiaStream.runPromiseCollect(repo.getUrls([asset]));
    expect(collected.data[0].url).toBe('https://cdn.example.com/public/photo.webp');
  });
});

describe('CloudflareImagesAssetsRepository virtual folders', () => {
  it('synthesises folders from id prefixes', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createAsset({ key: 'photos/hero', content: tinyPng(), mimeType: 'image/png' }));
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/sub/nested', content: tinyPng(), mimeType: 'image/png' }),
    );
    await ContentiaTask.runPromise(repo.createAsset({ key: 'standalone', content: tinyPng(), mimeType: 'image/png' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listResources('photos', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );
    const byKey = Object.fromEntries(collected.data.map(r => [r.key, r.type] as const));
    expect(byKey['photos/hero']).toBe('asset');
    expect(byKey['photos/sub']).toBe('folder');
    expect(byKey['photos/sub/nested']).toBeUndefined(); // direct children only
    expect(byKey['standalone']).toBeUndefined(); // outside the listed folder
  });

  it('reports a missing folder as NotFoundError on direct getFolder', async () => {
    await expect(
      ContentiaTask.runPromise(makeRepo().getFolder('does/not/exist')),
    ).rejects.toThrow(NotFoundError);
  });
});

describe('CloudflareImagesAssetsRepository updateAsset', () => {
  const patches = () => mock.requests.filter(r => r.method === 'PATCH');
  const metaOf = (asset: { content: Record<string, unknown> }) => asset.content['meta'];
  const seed = (customMetadata: Record<string, string>) =>
    ContentiaTask.runPromise(
      makeRepo().createAsset({ key: 'photos/hero', content: tinyPng(), mimeType: 'image/png', customMetadata }),
    );

  for (const patchMetadata of ['merge', 'replace'] as const) {
    it(`sets metadata with PATCH, and the update reads back (Cloudflare reading: ${patchMetadata})`, async () => {
      mock = createMockCfImages({ patchMetadata });
      await seed({ alt: 'old' });

      const updated = await ContentiaTask.runPromise(
        makeRepo().updateAsset({ key: 'photos/hero', customMetadata: { alt: 'new', credit: 'me' } }),
      );
      expect(metaOf(updated)).toEqual({ alt: 'new', credit: 'me' });
      expect(metaOf(await ContentiaTask.runPromise(makeRepo().getAsset('photos/hero')))).toEqual({
        alt: 'new',
        credit: 'me',
      });
      expect(patches().map(r => JSON.parse(r.body!))).toEqual([{ metadata: { alt: 'new', credit: 'me' } }]);
    });
  }

  it('drops keys the update leaves out when Cloudflare replaces the metadata', async () => {
    mock = createMockCfImages({ patchMetadata: 'replace' });
    await seed({ alt: 'a', caption: 'gone' });
    const updated = await ContentiaTask.runPromise(
      makeRepo().updateAsset({ key: 'photos/hero', customMetadata: { alt: 'b' } }),
    );
    expect(metaOf(updated)).toEqual({ alt: 'b' });
  });

  it('fails with InternalError naming the kept keys when Cloudflare merges instead', async () => {
    mock = createMockCfImages({ patchMetadata: 'merge' });
    await seed({ alt: 'a', caption: 'kept' });
    const failure = await ContentiaTask.runPromise(
      makeRepo().updateAsset({ key: 'photos/hero', customMetadata: { alt: 'b' } }),
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: InternalError.CODE });
    expect((failure as Error).message).toContain('"caption"');
  });

  it('fails with BadRequestError for mimeType or cacheControl, which Cloudflare keeps no setting for, and sends nothing', async () => {
    await seed({});
    const before = mock.requests.length;
    for (const update of [{ mimeType: 'image/webp' }, { cacheControl: 'no-store' }]) {
      await expect(
        ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photos/hero', customMetadata: { a: 'b' }, ...update })),
      ).rejects.toMatchObject({ code: BadRequestError.CODE });
    }
    expect(mock.requests.length).toBe(before);
  });

  it('fails with NotFoundError for a missing image without sending a PATCH', async () => {
    await expect(
      ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'missing', customMetadata: { a: 'b' } })),
    ).rejects.toMatchObject({ code: NotFoundError.CODE });
    expect(patches()).toHaveLength(0);
  });

  it('an update without customMetadata changes nothing', async () => {
    await seed({ alt: 'a' });
    const updated = await ContentiaTask.runPromise(makeRepo().updateAsset({ key: 'photos/hero' }));
    expect(metaOf(updated)).toEqual({ alt: 'a' });
    expect(patches()).toHaveLength(0);
  });
});
