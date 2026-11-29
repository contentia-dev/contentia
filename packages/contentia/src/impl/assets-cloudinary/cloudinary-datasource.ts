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
} from 'contentia/core';

/** Cloudinary API credentials. */
export interface CloudinaryAuth {
  readonly cloudName: string;
  readonly apiKey: string;
  /** API secret — used only locally for signing, never sent on the wire. */
  readonly apiSecret: string;
}

/** Configuration for a {@link CloudinaryDataSource}. */
export interface CloudinaryDataSourceOptions {
  readonly auth: CloudinaryAuth;
  /** Custom `fetch` — handy for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
  /** Override the API base URL. Defaults to `https://api.cloudinary.com/v1_1`. */
  readonly apiUrl?: string;
  /** Override the delivery base URL. Defaults to `https://res.cloudinary.com`. */
  readonly deliveryUrl?: string;
  /**
   * SubtleCrypto-compatible source for SHA-1 signing. Defaults to
   * `globalThis.crypto.subtle`. Override only when running in environments
   * without Web Crypto (Cloudflare Workers and modern Node both have it).
   */
  readonly subtle?: SubtleCrypto;
}

/** A single Cloudinary resource as returned by the Admin API. */
export interface CloudinaryResource {
  readonly asset_id?: string;
  readonly public_id: string;
  readonly format: string;
  readonly resource_type: 'image' | 'video' | 'raw';
  readonly type: string;
  readonly version: number;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly created_at?: string;
  readonly url?: string;
  readonly secure_url?: string;
  readonly folder?: string;
  readonly etag?: string;
  /**
   * Contextual metadata. A single-resource lookup always includes it when
   * the asset has any; a listing only when asked for (`context=true`).
   */
  readonly context?: { readonly custom?: Readonly<Record<string, string>> };
}

const DEFAULT_API_URL = 'https://api.cloudinary.com/v1_1';
const DEFAULT_DELIVERY_URL = 'https://res.cloudinary.com';

/** The most public ids one Admin API delete request takes. */
export const CLOUDINARY_DELETE_LIMIT = 100;

/** The largest page the Admin API returns for resource and subfolder listings. */
const MAX_RESULTS = '500';

/**
 * Percent-encodes each segment of a public id or folder path for a URL path,
 * keeping the `/` separators literal as Cloudinary's own SDKs and docs do.
 */
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** Base64-encode a UTF-8 string without depending on `Buffer`. */
const base64Utf8 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** Convert binary asset content into a data URL Cloudinary's upload endpoint accepts. */
const toDataUrl = async (
  content: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
  mimeType: string,
): Promise<string> => {
  const bytes = await collectBytes(content);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${mimeType};base64,${btoa(binary)}`;
};

const collectBytes = async (
  content: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
): Promise<Uint8Array> => {
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  // ReadableStream<Uint8Array>
  const reader = content.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

/**
 * Compute the Cloudinary signature for `params` — sort by key, concatenate as
 * `k1=v1&k2=v2…` with each `&` inside a pair sent as `%26` (signature version
 * 2, the official SDKs' default, so a value can't smuggle in a parameter),
 * append the API secret, SHA-1 hex digest. An array is signed as its items
 * joined by `,`, under its name without `[]`. Exported so the shape can be
 * unit-tested directly.
 */
export const signParams = async (
  params: Record<string, string | number | readonly string[]>,
  apiSecret: string,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<string> => {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  const payload = sorted
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`.replace(/&/g, '%26'))
    .join('&') + apiSecret;
  const digest = await subtle.digest('SHA-1', new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/**
 * Encode contextual metadata for the REST API: `key=value` pairs joined by
 * `|`, with `=` and `|` in a value escaped by a backslash, as the official
 * SDKs do. Keys are sent as they are; see `contextProblem` in the
 * repository for what Cloudinary accepts.
 */
export const encodeContext = (context: Readonly<Record<string, string>>): string =>
  Object.entries(context).map(([k, v]) => `${k}=${v.replace(/([=|])/g, '\\$1')}`).join('|');

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** Map a Cloudinary HTTP status onto a Contentia error, preserving the message when possible. */
const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    if (parsed.error?.message) detail = `: ${parsed.error.message}`;
  } catch { /* swallow */ }
  switch (status) {
    case 400:
      // Cloudinary returns 400 for "resource already exists" on signed uploads with
      // overwrite=false. The message contains "already exists".
      if (/already exists/i.test(body)) {
        return Result.fail(new EntryAlreadyExistsError(`Cloudinary resource already exists: ${context}`));
      }
      return Result.fail(new InternalError(`Cloudinary rejected ${context}${detail}`));
    case 401:
      return Result.fail(new AuthenticationError(`Cloudinary authentication failed for ${context}`));
    case 403:
      return Result.fail(new ForbiddenError(`Cloudinary access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`Cloudinary resource not found: ${context}`));
    case 420:
    case 429:
      return Result.fail(new TooManyRequestsError(`Cloudinary rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Cloudinary service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Cloudinary returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Cloudinary returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Talks the [Cloudinary Upload API](https://cloudinary.com/documentation/upload_images) and
 * [Admin API](https://cloudinary.com/documentation/admin_api) over `fetch`.
 *
 * Auth split:
 * - Upload API → **signed params** (SHA-1 digest of sorted `k=v` pairs + API secret).
 *   The API secret stays on the server — only the signature crosses the wire.
 * - Admin API → HTTP Basic with `api_key:api_secret`.
 *
 * Runtime-agnostic: depends only on `fetch` and `crypto.subtle` (Web Crypto), both
 * present on Node 22+, Bun, Deno, Cloudflare Workers, and modern browsers.
 */
export class CloudinaryDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: CloudinaryAuth;
  private readonly apiUrl: string;
  private readonly deliveryUrl: string;
  private readonly subtle: SubtleCrypto;

  constructor(options: CloudinaryDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via CloudinaryDataSourceOptions.fetch');
    }
    this.subtle = options.subtle ?? globalThis.crypto?.subtle;
    if (!this.subtle) {
      throw new InternalError('No SubtleCrypto available; pass one via CloudinaryDataSourceOptions.subtle');
    }
    this.auth = options.auth;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.deliveryUrl = (options.deliveryUrl ?? DEFAULT_DELIVERY_URL).replace(/\/+$/, '');
  }

  /** The configured cloud name — exposed for delivery-URL construction in the repository. */
  get cloudName(): string {
    return this.auth.cloudName;
  }

  /** The configured delivery URL — exposed for delivery-URL construction in the repository. */
  get deliveryBase(): string {
    return this.deliveryUrl;
  }

  // -----------------------------------------------------------------------
  // Upload API — signed
  // -----------------------------------------------------------------------

  /**
   * Upload an asset by public_id. `overwrite=true` replaces any existing
   * resource; `overwrite=false` returns an `EntryAlreadyExistsError`.
   * `context` is stored as the asset's contextual metadata.
   */
  async upload(
    publicId: string,
    content: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
    mimeType: string,
    options: {
      overwrite?: boolean,
      folder?: string,
      resourceType?: 'image' | 'video' | 'raw',
      context?: Readonly<Record<string, string>>,
    } = {},
  ): Promise<ContentiaResult<CloudinaryResource>> {
    const resourceType = options.resourceType ?? 'image';
    const timestamp = Math.floor(Date.now() / 1000);

    // Parameters that get signed. Order does not matter — `signParams` sorts.
    const signable: Record<string, string | number> = {
      public_id: publicId,
      timestamp,
      overwrite: options.overwrite === false ? 'false' : 'true',
    };
    if (options.folder !== undefined) signable.folder = options.folder;
    if (options.context !== undefined && Object.keys(options.context).length > 0) {
      signable.context = encodeContext(options.context);
    }

    const signature = await signParams(signable, this.auth.apiSecret, this.subtle);

    const dataUrl = await toDataUrl(content, mimeType);
    const form = new URLSearchParams();
    form.set('file', dataUrl);
    form.set('api_key', this.auth.apiKey);
    for (const [k, v] of Object.entries(signable)) form.set(k, String(v));
    form.set('signature', signature);

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.apiUrl}/${encodeURIComponent(this.auth.cloudName)}/${resourceType}/upload`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        },
      );
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), publicId);
    return Result.succeed((await response.json()) as CloudinaryResource);
  }

  /**
   * Add contextual metadata to an asset, through the Upload API's signed
   * `context` method (`command=add`). Cloudinary doesn't document whether
   * `add` keeps keys it isn't given. Returns the public ids Cloudinary
   * reports as updated.
   */
  async addContext(
    publicId: string,
    context: Readonly<Record<string, string>>,
    resourceType: 'image' | 'video' | 'raw' = 'image',
  ): Promise<ContentiaResult<string[]>> {
    return this.contextCommand(publicId, resourceType, { command: 'add', context: encodeContext(context) });
  }

  /** Remove all contextual metadata from an asset (`command=remove_all`). Returns the public ids updated. */
  async removeAllContext(
    publicId: string,
    resourceType: 'image' | 'video' | 'raw' = 'image',
  ): Promise<ContentiaResult<string[]>> {
    return this.contextCommand(publicId, resourceType, { command: 'remove_all' });
  }

  private async contextCommand(
    publicId: string,
    resourceType: 'image' | 'video' | 'raw',
    params: { command: 'add' | 'remove_all', context?: string },
  ): Promise<ContentiaResult<string[]>> {
    const signable: Record<string, string | number | readonly string[]> = {
      ...params,
      public_ids: [publicId],
      timestamp: Math.floor(Date.now() / 1000),
    };
    const signature = await signParams(signable, this.auth.apiSecret, this.subtle);
    const form = new URLSearchParams();
    form.set('command', params.command);
    if (params.context !== undefined) form.set('context', params.context);
    form.append('public_ids[]', publicId);
    form.set('timestamp', String(signable.timestamp));
    form.set('api_key', this.auth.apiKey);
    form.set('signature', signature);

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.apiUrl}/${encodeURIComponent(this.auth.cloudName)}/${resourceType}/context`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        },
      );
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), publicId);
    const result = (await response.json()) as { public_ids?: string[] };
    return Result.succeed(result.public_ids ?? []);
  }

  // -----------------------------------------------------------------------
  // Admin API — HTTP Basic
  // -----------------------------------------------------------------------

  private adminUrl(path: string): string {
    return `${this.apiUrl}/${encodeURIComponent(this.auth.cloudName)}${path}`;
  }

  private async adminRequest(
    method: string,
    path: string,
    init?: { form?: URLSearchParams, queryString?: string },
  ): Promise<Response> {
    const url = `${this.adminUrl(path)}${init?.queryString ? `?${init.queryString}` : ''}`;
    const headers: Record<string, string> = {
      Authorization: `Basic ${base64Utf8(`${this.auth.apiKey}:${this.auth.apiSecret}`)}`,
    };
    let body: string | undefined;
    if (init?.form !== undefined) {
      body = init.form.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    return this.fetchImpl(url, { method, headers, body });
  }

  /** GET a single resource. Returns `null` on 404. */
  async getResource(
    publicId: string,
    resourceType: 'image' | 'video' | 'raw' = 'image',
  ): Promise<ContentiaResult<CloudinaryResource | null>> {
    let response: Response;
    try {
      response = await this.adminRequest('GET', `/resources/${resourceType}/upload/${encodePath(publicId)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), publicId);
    return Result.succeed((await response.json()) as CloudinaryResource);
  }

  /**
   * List uploaded resources whose public id starts with `prefix`, paging
   * through `next_cursor` until exhausted. The match is a plain string prefix:
   * `photos` also matches `photos-hero`, so pass `photos/` for a folder. Use
   * the empty prefix to list every resource in the account.
   */
  async listResources(
    prefix: string,
    resourceType: 'image' | 'video' | 'raw' = 'image',
  ): Promise<ContentiaResult<CloudinaryResource[]>> {
    const out: CloudinaryResource[] = [];
    let nextCursor: string | undefined;
    do {
      const params = new URLSearchParams();
      params.set('max_results', MAX_RESULTS);
      // Listings leave contextual metadata out unless asked.
      params.set('context', 'true');
      if (prefix !== '') params.set('prefix', prefix);
      if (nextCursor) params.set('next_cursor', nextCursor);
      let response: Response;
      try {
        response = await this.adminRequest('GET', `/resources/${resourceType}/upload`, {
          queryString: params.toString(),
        });
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
      }
      if (!response.ok) return errorForResponse(response.status, await safeText(response), prefix || '<root>');
      const page = (await response.json()) as { resources: CloudinaryResource[], next_cursor?: string };
      out.push(...page.resources);
      nextCursor = page.next_cursor;
    } while (nextCursor);
    return Result.succeed(out);
  }

  /**
   * Delete up to {@link CLOUDINARY_DELETE_LIMIT} resources by public_id in one
   * request. Cloudinary answers a verdict per id (`deleted`, or `not_found`
   * for an id it doesn't have); an id missing from the answer was not
   * confirmed.
   */
  async deleteResources(
    publicIds: readonly string[],
    resourceType: 'image' | 'video' | 'raw' = 'image',
  ): Promise<ContentiaResult<Record<string, string>>> {
    if (publicIds.length === 0) return Result.succeed({});
    if (publicIds.length > CLOUDINARY_DELETE_LIMIT) {
      return Result.fail(
        new InternalError(`Cloudinary deletes at most ${CLOUDINARY_DELETE_LIMIT} public ids per request`),
      );
    }
    const form = new URLSearchParams();
    for (const id of publicIds) form.append('public_ids[]', id);
    let response: Response;
    try {
      response = await this.adminRequest('DELETE', `/resources/${resourceType}/upload`, {
        form,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), publicIds.join(','));
    const result = (await response.json()) as { deleted: Record<string, string> };
    return Result.succeed(result.deleted ?? {});
  }

  /**
   * List subfolders, paging through `next_cursor`. Pass an empty string for
   * the root folders, which Cloudinary returns in one response of at most
   * 2000. A missing folder fails with `NotFoundError`.
   */
  async listFolders(path: string): Promise<ContentiaResult<Array<{ name: string, path: string }>>> {
    const target = path === '' ? '/folders' : `/folders/${encodePath(path)}`;
    const out: Array<{ name: string, path: string }> = [];
    let nextCursor: string | undefined;
    do {
      const params = new URLSearchParams();
      // Subfolder listings default to 10 per page; the root listing takes no page size.
      if (path !== '') params.set('max_results', MAX_RESULTS);
      if (nextCursor) params.set('next_cursor', nextCursor);
      let response: Response;
      try {
        response = await this.adminRequest('GET', target, { queryString: params.toString() });
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
      }
      if (response.status === 404) {
        return Result.fail(new NotFoundError(`Cloudinary folder not found: ${path || '<root>'}`));
      }
      if (!response.ok) return errorForResponse(response.status, await safeText(response), path || '<root>');
      const page = (await response.json()) as { folders: Array<{ name: string, path: string }>, next_cursor?: string };
      out.push(...page.folders);
      nextCursor = page.next_cursor;
    } while (nextCursor);
    return Result.succeed(out);
  }

  /** Create a folder. Idempotent — a 409 / already-exists is treated as success. */
  async createFolder(path: string): Promise<ContentiaResult<{ path: string }>> {
    let response: Response;
    try {
      response = await this.adminRequest('POST', `/folders/${encodePath(path)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (response.ok || response.status === 409) return Result.succeed({ path });
    return errorForResponse(response.status, await safeText(response), path);
  }

  /** Delete a folder. Cloudinary refuses non-empty folders with a 409. */
  async deleteFolder(path: string): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.adminRequest('DELETE', `/folders/${encodePath(path)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudinary unreachable', { cause }));
    }
    if (response.ok || response.status === 404) return Result.succeed(undefined);
    return errorForResponse(response.status, await safeText(response), path);
  }
}
