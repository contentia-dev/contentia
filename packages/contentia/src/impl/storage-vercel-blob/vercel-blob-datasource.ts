import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  VersionMismatchError,
} from 'contentia/core';

/**
 * The public Vercel Blob API surface.
 *
 * Vercel Blob is a hosted blob store that fronts the upstream object store
 * over `https://blob.vercel-storage.com`. The requests below are the ones the
 * official `@vercel/blob` SDK (2.9) sends:
 *
 *   1. **Upload options are headers.** `PUT /?pathname=<pathname>` takes
 *      `x-add-random-suffix`, `x-allow-overwrite`, `x-if-match`,
 *      `x-content-type` and `x-vercel-blob-access`. We always send
 *      `x-add-random-suffix: 0`, since Contentia owns the key, and choose
 *      `x-allow-overwrite` per call: a create must not replace an existing
 *      blob, an update must. `x-if-match` makes the overwrite conditional on
 *      the blob's ETag.
 *
 *   2. **Deletes go through `POST /delete` with URLs in the body.** Not a
 *      `DELETE /<pathname>` like every other blob store. The single endpoint
 *      accepts an array of URLs and removes them atomically (well — best
 *      effort; Vercel does not document atomicity).
 */
const DEFAULT_API_URL = 'https://blob.vercel-storage.com';

/** The Blob API version the `@vercel/blob` SDK (2.9) sends as `x-api-version`; the response shapes below are its. */
const API_VERSION = '13';

export interface VercelBlobAuth {
  /** Read/write token from the Vercel dashboard (`BLOB_READ_WRITE_TOKEN`). */
  readonly token?: string;
  /** Async token provider — overrides `token` when present. */
  readonly tokenProvider?: () => string | Promise<string>;
  /** Extra headers merged onto every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface VercelBlobDataSourceOptions {
  readonly auth: VercelBlobAuth;
  /** Override the API base. Defaults to `https://blob.vercel-storage.com`. */
  readonly apiUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Shape returned by `PUT /?pathname=<pathname>`. */
export interface VercelBlobUploadResult {
  /** Final public URL (with or without random suffix). */
  readonly url: string;
  readonly downloadUrl?: string;
  /** Path the upload was stored under (matches the request pathname). */
  readonly pathname: string;
  readonly contentType?: string;
  readonly contentDisposition?: string;
  /** The blob's ETag; changes on every write. */
  readonly etag?: string;
}

/** Shape of an entry returned by `GET /` (list). */
export interface VercelBlobListEntry {
  readonly url: string;
  readonly downloadUrl?: string;
  readonly pathname: string;
  readonly size: number;
  /** When the current content was written; an overwrite moves it. */
  readonly uploadedAt: string;
  /** The blob's ETag; changes on every write. */
  readonly etag?: string;
}

export interface VercelBlobListPage {
  readonly blobs: VercelBlobListEntry[];
  readonly cursor?: string;
  readonly hasMore: boolean;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/**
 * Map a Blob API error. The API answers `{error: {code, message}}`, and the
 * code decides the error, as in the SDK: only `not_found` (a blob that
 * doesn't exist) is a `NotFoundError`. `store_not_found` means the token
 * points at a store that doesn't exist, a configuration error. Without a
 * code, the status decides; a bare 404 means a wrong API URL.
 */
const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string, message?: string } };
    code = parsed.error?.code;
    message = parsed.error?.message;
  } catch { /* not JSON */ }
  const detail = message ? `: ${message}` : body ? `: ${body.slice(0, 200)}` : '';
  switch (code) {
    case 'not_found':
      return Result.fail(new NotFoundError(`Vercel Blob not found: ${context}`));
    case 'store_not_found':
      return Result.fail(new InternalError(`Vercel Blob store not found for ${context}; check the token${detail}`));
    case 'forbidden':
      return Result.fail(new ForbiddenError(`Vercel Blob access denied for ${context}${detail}`));
    case 'precondition_failed':
      // Only an `x-if-match` whose ETag no longer matches the blob answers this.
      return Result.fail(new VersionMismatchError(`Vercel Blob changed since it was read: ${context}${detail}`));
    case 'rate_limited':
      return Result.fail(new TooManyRequestsError(`Vercel Blob rate-limited request for ${context}`));
    case 'service_unavailable':
      return Result.fail(new ServiceUnavailableError(`Vercel Blob service unavailable for ${context}`));
    case 'bad_request':
      if (message && /already exists/i.test(message)) {
        return Result.fail(new EntryAlreadyExistsError(`Vercel Blob already exists: ${context}`));
      }
      return Result.fail(new InternalError(`Vercel Blob rejected ${context}${detail}`));
  }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Vercel Blob authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Vercel Blob access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new InternalError(`Vercel Blob endpoint not found for ${context}; check the API URL`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Vercel Blob rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Vercel Blob service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Vercel Blob returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Vercel Blob returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Talks the Vercel Blob HTTP API over `fetch`. Three endpoints carry the work:
 *
 * - `PUT /?pathname=<pathname>` with `x-add-random-suffix: 0` — upload binary
 *   content; returns the public URL and ETag. We always disable the random
 *   suffix so the key→URL mapping is deterministic.
 * - `HEAD/GET <url>` — fetch by URL (not by pathname). Vercel routes blob
 *   reads through a separate CDN host, not through `blob.vercel-storage.com`.
 * - `POST /delete` body `{urls: [...]}` — bulk delete by URL, not by
 *   pathname.
 * - `GET /?prefix=…&cursor=…&limit=…` — paginated listing with prefix filter.
 */
export class VercelBlobDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: VercelBlobAuth;
  private readonly apiUrl: string;

  constructor(options: VercelBlobDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via VercelBlobDataSourceOptions.fetch',
      );
    }
    if (!options.auth.token && !options.auth.tokenProvider) {
      throw new InternalError(
        'VercelBlobDataSource requires `auth.token` or `auth.tokenProvider`',
      );
    }
    this.auth = options.auth;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  }

  private async accessToken(): Promise<string> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.token as string;
  }

  /**
   * Upload binary content at `pathname` as a public blob. The random suffix
   * is always off — the caller (i.e. the repository) owns the key. With
   * `allowOverwrite: false` (the default) the Blob API refuses a pathname
   * that exists, and the upload fails with `EntryAlreadyExistsError`. With
   * `ifMatch`, which implies `allowOverwrite`, it replaces the blob only while
   * the blob's ETag is that value, and fails with `VersionMismatchError`
   * otherwise.
   */
  async put(
    pathname: string,
    content: Uint8Array | ArrayBuffer | string,
    options: { contentType?: string, allowOverwrite?: boolean, ifMatch?: string } = {},
  ): Promise<ContentiaResult<VercelBlobUploadResult>> {
    if (options.ifMatch !== undefined && options.allowOverwrite === false) {
      return Result.fail(
        new InternalError('`ifMatch` overwrites conditionally, so it cannot be combined with allowOverwrite: false'),
      );
    }
    const url = `${this.apiUrl}/?${new URLSearchParams({ pathname })}`;
    const overwrite = options.allowOverwrite ?? options.ifMatch !== undefined;
    const headers: Record<string, string> = {
      'x-vercel-blob-access': 'public',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': overwrite ? '1' : '0',
      // x-content-type is the Vercel-specific header — Content-Type alone
      // gets stripped by Vercel's upload proxy.
      'x-content-type': options.contentType ?? 'application/octet-stream',
    };
    if (options.ifMatch !== undefined) headers['x-if-match'] = options.ifMatch;
    let response: Response;
    try {
      response = await this.request('PUT', url, {
        body: typeof content === 'string'
          ? content
          : (content instanceof ArrayBuffer
            ? new Uint8Array(content)
            : content) as BodyInit,
        headers,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Vercel Blob unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), pathname);
    const body = await response.json() as VercelBlobUploadResult;
    return Result.succeed(body);
  }

  /**
   * Fetch the bytes at `url`. Vercel routes reads through a CDN host (the
   * `url` field returned by `put`), not through the API base — so we fetch
   * the URL directly, no auth header.
   */
  async fetchByUrl(url: string): Promise<ContentiaResult<{ body: string, contentType?: string } | null>> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET' });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Vercel Blob CDN unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), url);
    const body = await response.text();
    return Result.succeed({ body, contentType: response.headers.get('content-type') ?? undefined });
  }

  /**
   * Delete a set of URLs in one round-trip. Vercel returns `200 OK` whether
   * the URL existed or not — 404-on-missing is not raised here.
   */
  async deleteByUrls(urls: string[]): Promise<ContentiaResult<void>> {
    if (urls.length === 0) return Result.succeed(undefined);
    let response: Response;
    try {
      response = await this.request('POST', `${this.apiUrl}/delete`, {
        body: JSON.stringify({ urls }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Vercel Blob unreachable', { cause }));
    }
    if (response.ok) return Result.succeed(undefined);
    return errorForResponse(response.status, await safeText(response), `delete(${urls.length})`);
  }

  /** Paginated list with optional prefix filter. */
  async list(
    options: { prefix?: string, cursor?: string, limit?: number } = {},
  ): Promise<ContentiaResult<VercelBlobListPage>> {
    const url = new URL(this.apiUrl + '/');
    if (options.prefix !== undefined) url.searchParams.set('prefix', options.prefix);
    if (options.cursor) url.searchParams.set('cursor', options.cursor);
    if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));

    let response: Response;
    try {
      response = await this.request('GET', url.toString());
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Vercel Blob unreachable', { cause }));
    }
    if (!response.ok) {
      return errorForResponse(response.status, await safeText(response), `list(${options.prefix ?? ''})`);
    }
    const body = await response.json() as VercelBlobListPage;
    return Result.succeed(body);
  }

  private async request(
    method: string,
    url: string,
    init?: { body?: BodyInit, headers?: Record<string, string> },
  ): Promise<Response> {
    const token = await this.accessToken();
    return this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'x-api-version': API_VERSION,
        ...(this.auth.headers ?? {}),
        ...(init?.headers ?? {}),
      },
      body: init?.body,
    });
  }
}
