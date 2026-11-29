import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

const DEFAULT_API_URL = 'https://api.pinata.cloud';
const DEFAULT_GATEWAY_URL = 'https://gateway.pinata.cloud/ipfs';

/** Auth for the Pinata API. Currently only JWT Bearer tokens are supported. */
export interface PinataAuth {
  /** Pinata JWT token (Bearer). */
  readonly token?: string;
  /** Async token provider — called before every request. */
  readonly tokenProvider?: () => string | Promise<string>;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Configuration for a {@link PinataDataSource}. */
export interface PinataDataSourceOptions {
  readonly auth: PinataAuth;
  /** Override the API base URL. Defaults to `https://api.pinata.cloud`. */
  readonly apiUrl?: string;
  /**
   * Override the gateway base URL — typically your dedicated Pinata gateway
   * for higher throughput and SLA. Defaults to the public
   * `https://gateway.pinata.cloud/ipfs`.
   */
  readonly gatewayUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Per-pin metadata `keyvalues` shape used by this repository. */
export interface PinataKeyValues {
  readonly type: 'file' | 'folder';
  readonly parent: string;
  readonly extension?: string;
  readonly path: string;
}

/** A single row from `GET /data/pinList`. */
export interface PinataPinRow {
  readonly id: string;
  readonly ipfs_pin_hash: string;
  readonly size: number;
  readonly date_pinned: string;
  readonly metadata: {
    readonly name: string,
    readonly keyvalues: PinataKeyValues & Record<string, unknown>,
  };
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  try {
    const parsed = JSON.parse(body) as { error?: string | { reason?: string } };
    const msg = typeof parsed.error === 'string'
      ? parsed.error
      : parsed.error?.reason;
    if (msg) detail = `: ${msg}`;
  } catch { /* not JSON */ }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Pinata authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Pinata access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`Pinata resource not found: ${context}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Pinata rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Pinata service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Pinata returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Pinata returned HTTP ${status} for ${context}${detail}`));
  }
};

/** What a pin call returns. */
export interface PinataPinned {
  readonly cid: string;
  readonly size: number;
  readonly pinnedAt: string;
  /**
   * The account already had this CID pinned. Pinata keeps one record per CID
   * (`unpin` and `hashMetadata` take a CID), so the existing record, with its
   * own name and keyvalues, stands for this pin as well.
   */
  readonly isDuplicate: boolean;
}

/** The folder name a {@link PinataDataSource.pinFolder} upload sends; Pinata leaves it out of the CID. */
const FOLDER_NAME = 'contentia';

/**
 * Talks the [Pinata API](https://docs.pinata.cloud/api-reference/) over
 * `fetch`. Two surfaces are exercised:
 *
 * 1. **Pinning API** (`api.pinata.cloud`) — `POST /pinning/pinFileToIPFS`
 *    uploads a file or a folder and returns its CID;
 *    `DELETE /pinning/unpin/<CID>` removes a pin; `GET /data/pinList`
 *    searches pinned entries by metadata.
 * 2. **Gateway** (`gateway.pinata.cloud/ipfs/<CID>[/<path>]`) — fetches
 *    content for retrieval.
 *
 * Mutability story: **CIDs are content hashes**, so every write produces a
 * new CID. The repository layer above keeps the mutable path → latest-CID
 * mapping in Pinata's `metadata.name` and `metadata.keyvalues` fields and
 * searches over them at read time. Old CIDs get unpinned after the new pin
 * lands — effectively a copy-on-write with a brief window of overlap.
 */
export class PinataDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: PinataAuth;
  private readonly apiUrl: string;
  /** Gateway base URL — exposed so the repository can build retrieval URLs. */
  readonly gatewayUrl: string;

  constructor(options: PinataDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via PinataDataSourceOptions.fetch');
    }
    if (!options.auth.token && !options.auth.tokenProvider) {
      throw new InternalError('PinataDataSource requires `auth.token` or `auth.tokenProvider`');
    }
    this.auth = options.auth;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.gatewayUrl = (options.gatewayUrl ?? DEFAULT_GATEWAY_URL).replace(/\/+$/, '');
  }

  private async accessToken(): Promise<string> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.token as string;
  }

  private async request(
    method: string,
    url: string,
    init?: { body?: BodyInit, headers?: Record<string, string> },
  ): Promise<Response> {
    const token = await this.accessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(this.auth.headers ?? {}),
      ...(init?.headers ?? {}),
    };
    return this.fetchImpl(url, { method, headers, body: init?.body });
  }

  /**
   * Pin a UTF-8 string as a file. Returns the assigned CID, which depends on
   * the bytes alone. The `metadata.name` becomes the searchable path key;
   * `metadata.keyvalues` carry the structural data (`type`, `parent`,
   * `extension`).
   */
  async pinFile(
    content: string,
    metadata: { name: string, keyvalues: PinataKeyValues },
  ): Promise<ContentiaResult<PinataPinned>> {
    // Pinata reads a `/` in a part's file name as a folder path, so the part
    // is named after the last segment only; `metadata.name` keeps the path.
    return this.pin(metadata.name.split('/').pop() || 'file', content, metadata);
  }

  /**
   * Pin a UTF-8 string as the only file of a folder, named `fileName`, and
   * return the folder's CID. A folder's CID covers its entries' names as well
   * as their bytes, so the same content pinned under two file names gets two
   * CIDs. Read it back with `fetchContent(cid, fileName)`. `fileName` must
   * not contain `/`.
   */
  async pinFolder(
    fileName: string,
    content: string,
    metadata: { name: string, keyvalues: PinataKeyValues },
  ): Promise<ContentiaResult<PinataPinned>> {
    if (fileName === '' || fileName.includes('/')) {
      return Result.fail(new InternalError(`A folder pin takes one file name without "/", got "${fileName}"`));
    }
    // Pinata's documented folder upload: every file part is named `<folder>/<path>`.
    return this.pin(`${FOLDER_NAME}/${fileName}`, content, metadata);
  }

  private async pin(
    partName: string,
    content: string,
    metadata: { name: string, keyvalues: PinataKeyValues },
  ): Promise<ContentiaResult<PinataPinned>> {
    const form = new FormData();
    form.set('file', new Blob([content]), partName);
    form.set(
      'pinataMetadata',
      JSON.stringify({
        name: metadata.name,
        keyvalues: metadata.keyvalues,
      }),
    );

    let response: Response;
    try {
      response = await this.request('POST', `${this.apiUrl}/pinning/pinFileToIPFS`, { body: form });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Pinata unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), metadata.name);
    const data = (await response.json()) as {
      IpfsHash: string,
      PinSize: number,
      Timestamp: string,
      isDuplicate?: boolean,
    };
    return Result.succeed({
      cid: data.IpfsHash,
      size: data.PinSize,
      pinnedAt: data.Timestamp,
      isDuplicate: data.isDuplicate === true,
    });
  }

  /** Unpin a CID. A 404 is treated as success — the caller wanted it gone. */
  async unpin(cid: string): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('DELETE', `${this.apiUrl}/pinning/unpin/${encodeURIComponent(cid)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Pinata unreachable', { cause }));
    }
    if (response.ok || response.status === 404) return Result.succeed(undefined);
    return errorForResponse(response.status, await safeText(response), cid);
  }

  /**
   * Search pinned entries. The `query` parameters mirror Pinata's
   * `pinList` filter shape — `metadata[name]`, `metadata[keyvalues]`, etc.
   * `metadata[name]` matches every name that contains the value, not just
   * an equal one; a keyvalue with `op: 'eq'` matches exactly. Drains every
   * page via the standard `pageOffset` / `pageLimit` cursor.
   */
  async searchPins(query: Record<string, string>): Promise<ContentiaResult<PinataPinRow[]>> {
    const all: PinataPinRow[] = [];
    let pageOffset = 0;
    const pageLimit = 1000;
    while (true) {
      const url = new URL(`${this.apiUrl}/data/pinList`);
      url.searchParams.set('status', 'pinned');
      url.searchParams.set('pageLimit', String(pageLimit));
      url.searchParams.set('pageOffset', String(pageOffset));
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

      let response: Response;
      try {
        response = await this.request('GET', url.toString());
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Pinata unreachable', { cause }));
      }
      if (!response.ok) return errorForResponse(response.status, await safeText(response), 'pinList');
      const data = (await response.json()) as { rows?: PinataPinRow[], count?: number };
      const rows = data.rows ?? [];
      all.push(...rows);
      if (rows.length < pageLimit) break;
      pageOffset += rows.length;
    }
    return Result.succeed(all);
  }

  /**
   * Fetch pinned content via the configured gateway: the file at `cid`, or
   * with `path`, the file at that path inside the folder at `cid`.
   */
  async fetchContent(cid: string, path?: string): Promise<ContentiaResult<string>> {
    const suffix = path === undefined ? '' : `/${path.split('/').map(encodeURIComponent).join('/')}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.gatewayUrl}/${encodeURIComponent(cid)}${suffix}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Pinata gateway unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), cid);
    return Result.succeed(await response.text());
  }
}
