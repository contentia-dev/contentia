import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { VercelBlobDataSource } from '../vercel-blob-datasource.js';
import { VercelBlobStorageRepository } from '../vercel-blob-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Vercel Blob store behind `fetch`, following the requests the
// official `@vercel/blob` SDK (2.9) sends and the responses it parses:
//
//   PUT  <api>/?pathname=<pathname>          upload, options as x-* headers
//   GET  <api>/?prefix=…&cursor=…&limit=…    list, at most 1000 per page
//   POST <api>/delete  {urls: [...]}          bulk delete; missing URLs are fine
//   GET  <cdn>/<pathname>                     public read, no auth
//
// - An upload without `x-add-random-suffix: 0` gets a random suffix, and one
//   without `x-allow-overwrite: 1` fails if the pathname exists. One with
//   `x-if-match` fails with `precondition_failed` unless the blob exists with
//   that ETag.
// - Every upload gets a new ETag and upload time; the URL stays the same.
// - Errors are `{error: {code, message}}`, as the SDK expects.
//
// Anything else answers an error, so a datasource change that relies on more
// of the API fails loudly instead of passing against a fake that ignores it.
// ---------------------------------------------------------------------------

export const VERCEL_BLOB_FAKE = {
  apiUrl: 'https://blob.test',
  cdnUrl: 'https://store.public.blob.test',
  token: 'vercel_blob_rw_test',
} as const;

const MAX_PAGE = 1000;

export interface StoredBlob {
  readonly pathname: string;
  readonly body: string;
  readonly contentType?: string;
  readonly uploadedAt: string;
  readonly etag: string;
}

export interface VercelBlobFake {
  /** `fetch` that serves the Blob API and CDN from memory. */
  readonly fetch: typeof fetch;
  /** Blobs by pathname. */
  readonly store: Map<string, StoredBlob>;
  /** Requests per operation: `put`, `list`, `delete`, `read`. */
  readonly calls: Map<string, number>;
  /** The last upload's URL and headers, for asserting on request shape. */
  lastPut: { url: string, headers: Record<string, string> } | null;
  /** Store a blob directly, bypassing the API. */
  seed(pathname: string, body: string): StoredBlob;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const blobError = (status: number, code: string, message: string): Response =>
  json({ error: { code, message } }, status);

const urlFor = (pathname: string): string => `${VERCEL_BLOB_FAKE.cdnUrl}/${pathname}`;

export const createVercelBlobFake = (): VercelBlobFake => {
  const store = new Map<string, StoredBlob>();
  const calls = new Map<string, number>();
  let clock = Date.parse('2026-01-01T00:00:00Z');
  let etags = 0;

  const count = (op: string) => calls.set(op, (calls.get(op) ?? 0) + 1);

  const write = (pathname: string, body: string, contentType?: string): StoredBlob => {
    clock += 1000;
    const blob: StoredBlob = {
      pathname,
      body,
      contentType,
      uploadedAt: new Date(clock).toISOString(),
      etag: `"etag-${++etags}"`,
    };
    store.set(pathname, blob);
    return blob;
  };

  const entryOf = (blob: StoredBlob) => ({
    url: urlFor(blob.pathname),
    downloadUrl: `${urlFor(blob.pathname)}?download=1`,
    pathname: blob.pathname,
    size: new TextEncoder().encode(blob.body).byteLength,
    uploadedAt: blob.uploadedAt,
    etag: blob.etag,
  });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};

    if (url.origin === VERCEL_BLOB_FAKE.cdnUrl) {
      count('read');
      if (method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const blob = store.get(decodeURIComponent(url.pathname.slice(1)));
      if (!blob) return new Response('Not found', { status: 404 });
      return new Response(blob.body, {
        status: 200,
        headers: { 'content-type': blob.contentType ?? 'application/octet-stream', etag: blob.etag },
      });
    }

    if (url.origin !== VERCEL_BLOB_FAKE.apiUrl) return blobError(400, 'bad_request', `Unknown host ${url.origin}`);
    if (headers['Authorization'] !== `Bearer ${VERCEL_BLOB_FAKE.token}`) {
      return blobError(403, 'forbidden', 'Access denied, please provide a valid token for this resource.');
    }

    if (method === 'PUT' && url.pathname === '/') {
      count('put');
      fake.lastPut = { url: url.toString(), headers };
      const requested = url.searchParams.get('pathname');
      if (!requested) return blobError(400, 'bad_request', 'pathname is required');
      const access = headers['x-vercel-blob-access'];
      if (access !== 'public' && access !== 'private') {
        return blobError(400, 'bad_request', 'access must be "private" or "public"');
      }
      // Without an explicit "0", assume the suffix is added: the safe reading of an unset option.
      const pathname = headers['x-add-random-suffix'] === '0'
        ? requested
        : requested.replace(/(\.[^./]*)?$/, ext => `-${Math.random().toString(36).slice(2, 10)}${ext}`);
      if (store.has(pathname) && headers['x-allow-overwrite'] !== '1') {
        return blobError(
          400,
          'bad_request',
          'This blob already exists, use `allowOverwrite: true` if you want to overwrite it.',
        );
      }
      // A blob that is missing has no ETag, so it can't match either.
      const ifMatch = headers['x-if-match'];
      if (ifMatch !== undefined && store.get(pathname)?.etag !== ifMatch) {
        return blobError(412, 'precondition_failed', 'Precondition failed: ETag mismatch.');
      }
      const raw = init?.body;
      const body = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : '';
      const blob = write(pathname, body, headers['x-content-type']);
      const { url: blobUrl, downloadUrl, etag } = entryOf(blob);
      return json({ url: blobUrl, downloadUrl, pathname, contentType: blob.contentType, etag });
    }

    if (method === 'POST' && url.pathname === '/delete') {
      count('delete');
      const { urls } = JSON.parse(init?.body as string) as { urls: string[] };
      for (const u of urls) {
        if (u.startsWith(`${VERCEL_BLOB_FAKE.cdnUrl}/`)) store.delete(u.slice(VERCEL_BLOB_FAKE.cdnUrl.length + 1));
      }
      return json({});
    }

    if (method === 'GET' && url.pathname === '/') {
      count('list');
      const prefix = url.searchParams.get('prefix') ?? '';
      const limit = Math.min(Number(url.searchParams.get('limit') ?? MAX_PAGE), MAX_PAGE);
      const start = Number(url.searchParams.get('cursor') ?? '0');
      const matched = [...store.values()]
        .filter(b => b.pathname.startsWith(prefix))
        .sort((a, b) => (a.pathname < b.pathname ? -1 : a.pathname > b.pathname ? 1 : 0));
      const page = matched.slice(start, start + limit);
      const hasMore = start + limit < matched.length;
      return json({ blobs: page.map(entryOf), hasMore, cursor: hasMore ? String(start + limit) : undefined });
    }

    return blobError(400, 'bad_request', `Unhandled ${method} ${url.pathname}`);
  };

  const fake: VercelBlobFake = {
    fetch: fetchImpl,
    store,
    calls,
    lastPut: null,
    seed: (pathname, body) => write(pathname, body),
  };
  return fake;
};

/** A `VercelBlobDataSource` pointed at `fake`, optionally through a `fetch` wrapper. */
export const fakeVercelBlobDataSource = (
  fake: VercelBlobFake,
  fetchImpl: typeof fetch = fake.fetch,
): VercelBlobDataSource =>
  new VercelBlobDataSource({
    auth: { token: VERCEL_BLOB_FAKE.token },
    apiUrl: VERCEL_BLOB_FAKE.apiUrl,
    fetch: fetchImpl,
  });

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const vercelBlobContractCase: StorageContractCase = {
  name: 'VercelBlobStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    return new VercelBlobStorageRepository({
      dataSource: fakeVercelBlobDataSource(createVercelBlobFake()),
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
  skip: ['createFolder'],
};
