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

// ---------------------------------------------------------------------------
// Backblaze B2 native API data source
// ---------------------------------------------------------------------------
//
// Backblaze B2 has an S3-compatible surface, but it also exposes a
// *native* API with significantly different wire conventions. Five
// traits shape this data source:
//
//   1. **Two-phase upload pattern.** Every upload requires a separate
//      `b2_get_upload_url` call first, which returns a fresh
//      `uploadUrl` + `uploadAuthorizationToken` pair. The subsequent
//      `b2_upload_file` POSTs to *that* URL with *that* token — a
//      different endpoint and different token from the account-level
//      API. The data source acquires upload URLs on demand and falls
//      back to re-acquisition on 503.
//
//   2. **File versioning by default.** Every upload creates a new
//      version of the file; deletes need the `(fileName, fileId)`
//      tuple, not just the name. Distinct from S3-style overwrite-
//      in-place.
//
//   3. **Mandatory SHA-1 content verification.** Uploads MUST include
//      an `X-Bz-Content-Sha1` header matching the actual content.
//      Backblaze rejects mismatches at the storage layer. The data
//      source computes SHA-1 via Web Crypto before every upload.
//
//   4. **Bare `Authorization: <token>` header.** No `Bearer`, no
//      `Token`, just the token.
//
//   5. **POST-for-everything API.** Even reads of metadata use POST
//      with a JSON body (e.g. `POST /b2_list_file_names` body
//      `{bucketId, prefix}`). Content downloads are the only GET.

const DEFAULT_AUTHORIZE_URL = 'https://api.backblazeb2.com';

export interface B2Auth {
  /** Application key ID — `keyID` in the B2 dashboard. */
  readonly keyId: string;
  /** Application key — `applicationKey` in the B2 dashboard. */
  readonly applicationKey: string;
}

export interface B2DataSourceOptions {
  readonly auth: B2Auth;
  /** Bucket ID — required for upload/list/delete operations. */
  readonly bucketId: string;
  /** Bucket name — required for downloads (URL path component). */
  readonly bucketName: string;
  /**
   * Authorize URL — default `https://api.backblazeb2.com`. Only override
   * for testing. After the first `b2_authorize_account` call, the
   * returned `apiUrl` and `downloadUrl` are used for everything else.
   */
  readonly authorizeUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
  /**
   * Custom Web Crypto-compatible `subtle` implementation. Defaults to
   * `globalThis.crypto.subtle`. Tests can pass a deterministic shim.
   */
  readonly subtle?: SubtleCrypto;
}

/**
 * Shape of an entry returned by `b2_list_file_names`, `b2_list_file_versions`
 * and `b2_upload_file`. A listing with a `delimiter` also returns folder
 * entries: their `action` is `'folder'`, their name ends with the delimiter,
 * and `fileId`, `contentSha1` and `contentType` are `null`.
 */
export interface B2FileVersion {
  readonly fileId: string | null;
  readonly fileName: string;
  /** `'upload'`, `'hide'`, `'start'` (an unfinished large file) or `'folder'`. */
  readonly action?: string;
  readonly contentLength: number;
  readonly contentSha1: string | null;
  readonly contentType: string | null;
  readonly uploadTimestamp: number;
  /** Custom file metadata; B2 supports arbitrary `X-Bz-Info-*` headers. */
  readonly fileInfo?: Record<string, string>;
}

/** One page of `b2_list_file_names`. `nextFileName` is `null` on the last page. */
export interface B2FileNamesPage {
  readonly files: B2FileVersion[];
  readonly nextFileName: string | null;
}

/**
 * One page of `b2_list_file_versions`. `nextFileName` and `nextFileId` are
 * `null` on the last page.
 */
export interface B2FileVersionsPage {
  readonly files: B2FileVersion[];
  readonly nextFileName: string | null;
  readonly nextFileId: string | null;
}

/**
 * Percent-encode a B2 file name for a download URL or the `X-Bz-File-Name`
 * header. B2 wants the UTF-8 bytes percent-encoded, and in a URL path `/`
 * must stay a literal `/`: B2 does not accept `%2F` there. See
 * https://www.backblaze.com/docs/cloud-storage-native-api-string-encoding.
 */
export const encodeB2FileName = (fileName: string): string => fileName.split('/').map(encodeURIComponent).join('/');

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/**
 * Parse a B2 error body. Backblaze returns errors as
 * `{status, code, message}` JSON; we extract `message` for the detail.
 *
 * Only `file_not_present` (a file version that doesn't exist) is a
 * `NotFoundError`. The JSON API answers a missing file with that code, not
 * with a 404, so a 404 from it means a wrong API URL: an `InternalError`.
 * Downloads, where a 404 does mean a missing file, handle it themselves.
 */
const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  let code: string | undefined;
  try {
    const parsed = JSON.parse(body) as { code?: string, message?: string };
    code = parsed.code;
    if (parsed.message) detail = `: ${parsed.code ?? ''} ${parsed.message}`.trim();
  } catch { /* not JSON */ }
  if (code === 'file_not_present') {
    return Result.fail(new NotFoundError(`Backblaze B2 file version not found: ${context}`));
  }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Backblaze B2 authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Backblaze B2 access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new InternalError(`Backblaze B2 endpoint not found for ${context}; check the API URL`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Backblaze B2 rate-limited request for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Backblaze B2 returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Backblaze B2 returned HTTP ${status} for ${context}${detail}`));
  }
};

/** Cached account-level state after `b2_authorize_account`. */
interface AccountAuth {
  apiUrl: string;
  downloadUrl: string;
  authorizationToken: string;
}

/** Cached per-bucket upload URL (a token, an endpoint, an expiry hint). */
interface UploadUrl {
  uploadUrl: string;
  authorizationToken: string;
  /** Local timestamp when acquired — refresh after 24h. */
  acquiredAt: number;
}

/**
 * Compute SHA-1 over a UTF-8 string. Returns a 40-char hex digest.
 * Used to populate the `X-Bz-Content-Sha1` header on every upload.
 */
export const computeSha1Hex = async (
  content: string,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<string> => {
  const bytes = new TextEncoder().encode(content);
  const hash = await subtle.digest('SHA-1', bytes);
  const hex = Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return hex;
};

/**
 * Talks the Backblaze B2 native API over `fetch`. Seven endpoints carry
 * the work:
 *
 *  - `POST /b2api/v3/b2_authorize_account` — Basic auth with
 *    `keyId:applicationKey`. Returns `apiUrl`, `downloadUrl`,
 *    `authorizationToken`.
 *  - `POST <apiUrl>/b2api/v3/b2_get_upload_url` — fetch a per-upload
 *    URL + token (the **two-phase upload primitive**).
 *  - `POST <uploadUrl>` — actual file upload with `X-Bz-File-Name`,
 *    `X-Bz-Content-Sha1`, `Content-Type` headers.
 *  - `POST <apiUrl>/b2api/v3/b2_list_file_names` — one page of the latest
 *    version of each name, with prefix and delimiter.
 *  - `POST <apiUrl>/b2api/v3/b2_list_file_versions` — one page of every
 *    version, newest first within a name.
 *  - `POST <apiUrl>/b2api/v3/b2_delete_file_version` — delete by
 *    `(fileName, fileId)` tuple.
 *  - `GET <downloadUrl>/file/<bucketName>/<fileName>` — download
 *    file content (using account token).
 *
 * The data source caches the account auth across calls; upload URLs
 * are acquired per-upload (they expire after ~24h).
 */
export class B2DataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: B2Auth;
  private readonly authorizeUrl: string;
  private readonly subtle: SubtleCrypto;
  readonly bucketId: string;
  readonly bucketName: string;

  private accountAuth: AccountAuth | null = null;
  private uploadUrl: UploadUrl | null = null;

  constructor(options: B2DataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via B2DataSourceOptions.fetch',
      );
    }
    if (!options.auth?.keyId || !options.auth?.applicationKey) {
      throw new InternalError('B2DataSource requires `auth.keyId` and `auth.applicationKey`');
    }
    if (!options.bucketId) throw new InternalError('B2DataSource requires `bucketId`');
    if (!options.bucketName) throw new InternalError('B2DataSource requires `bucketName`');
    this.auth = options.auth;
    this.authorizeUrl = (options.authorizeUrl ?? DEFAULT_AUTHORIZE_URL).replace(/\/+$/, '');
    this.bucketId = options.bucketId;
    this.bucketName = options.bucketName;
    this.subtle = options.subtle ?? globalThis.crypto.subtle;
  }

  /** Force re-authorization. Useful when an account token expires (~24h). */
  invalidateAccountAuth(): void {
    this.accountAuth = null;
    this.uploadUrl = null;
  }

  // ───────────────────────── public API ─────────────────────────

  /** Upload a small file. Computes SHA-1 internally. */
  async uploadFile(
    fileName: string,
    content: string,
    contentType: string,
  ): Promise<ContentiaResult<B2FileVersion>> {
    return this.uploadFileImpl(fileName, content, contentType, /* retried */ false);
  }

  /** Download file content by bucket-relative file name. */
  async downloadFile(fileName: string): Promise<ContentiaResult<string>> {
    const account = await this.ensureAccountAuth();
    if (Result.isFailure(account)) return Result.fail(account.failure);
    const url = `${account.success.downloadUrl}/file/${encodeURIComponent(this.bucketName)}/${
      encodeB2FileName(fileName)
    }`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: account.success.authorizationToken },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Backblaze B2 unreachable', { cause }));
    }
    if (response.status === 404) return Result.fail(new NotFoundError(`B2 file not found: ${fileName}`));
    if (!response.ok) return errorForResponse(response.status, await safeText(response), fileName);
    return Result.succeed(await response.text());
  }

  /**
   * One page of `b2_list_file_names`: the latest version of each file name,
   * hidden files left out. Pass `nextFileName` back as `startFileName` until
   * it is `null`; a page holds at most `maxFileCount` entries.
   */
  async listFileNames(options: {
    prefix?: string,
    maxFileCount?: number,
    startFileName?: string,
    delimiter?: string,
  } = {}): Promise<ContentiaResult<B2FileNamesPage>> {
    const body: Record<string, unknown> = { bucketId: this.bucketId };
    if (options.prefix !== undefined) body['prefix'] = options.prefix;
    if (options.maxFileCount !== undefined) body['maxFileCount'] = options.maxFileCount;
    if (options.startFileName !== undefined) body['startFileName'] = options.startFileName;
    if (options.delimiter !== undefined) body['delimiter'] = options.delimiter;
    return this.postJson<B2FileNamesPage>('b2_list_file_names', body, 'list');
  }

  /**
   * One page of `b2_list_file_versions`: every version of every file name,
   * names in order and each name's versions newest first. Pass `nextFileName`
   * and `nextFileId` back as `startFileName` and `startFileId` until they are
   * `null`.
   */
  async listFileVersions(options: {
    prefix?: string,
    maxFileCount?: number,
    startFileName?: string,
    startFileId?: string,
  } = {}): Promise<ContentiaResult<B2FileVersionsPage>> {
    const body: Record<string, unknown> = { bucketId: this.bucketId };
    if (options.prefix !== undefined) body['prefix'] = options.prefix;
    if (options.maxFileCount !== undefined) body['maxFileCount'] = options.maxFileCount;
    if (options.startFileName !== undefined) body['startFileName'] = options.startFileName;
    if (options.startFileId !== undefined) body['startFileId'] = options.startFileId;
    return this.postJson<B2FileVersionsPage>('b2_list_file_versions', body, 'list versions');
  }

  /**
   * Delete one file version by its (fileName, fileId) tuple. A version that
   * doesn't exist fails with `NotFoundError` (B2's `file_not_present`).
   */
  async deleteFileVersion(
    fileName: string,
    fileId: string,
  ): Promise<ContentiaResult<void>> {
    const result = await this.postJson<unknown>('b2_delete_file_version', { fileName, fileId }, `delete ${fileName}`);
    return Result.isFailure(result) ? Result.fail(result.failure) : Result.succeed(undefined);
  }

  /** Get file info by fileId. Used after upload to surface metadata. */
  async getFileInfo(fileId: string): Promise<ContentiaResult<B2FileVersion>> {
    return this.postJson<B2FileVersion>('b2_get_file_info', { fileId }, `getFileInfo ${fileId}`);
  }

  // ───────────────────────── plumbing ─────────────────────────

  /** POST a JSON body to `<apiUrl>/b2api/v3/<operation>` with the account token. */
  private async postJson<T>(
    operation: string,
    body: Record<string, unknown>,
    context: string,
  ): Promise<ContentiaResult<T>> {
    const account = await this.ensureAccountAuth();
    if (Result.isFailure(account)) return Result.fail(account.failure);
    let response: Response;
    try {
      response = await this.fetchImpl(`${account.success.apiUrl}/b2api/v3/${operation}`, {
        method: 'POST',
        headers: {
          Authorization: account.success.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Backblaze B2 unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    return Result.succeed(await response.json() as T);
  }

  /** Acquire and cache `b2_authorize_account` result. */
  private async ensureAccountAuth(): Promise<ContentiaResult<AccountAuth>> {
    if (this.accountAuth) return Result.succeed(this.accountAuth);
    const basic = `Basic ${btoa(`${this.auth.keyId}:${this.auth.applicationKey}`)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.authorizeUrl}/b2api/v3/b2_authorize_account`, {
        method: 'POST',
        headers: { Authorization: basic, Accept: 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Backblaze B2 authorize unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), 'authorize');
    const parsed = await response.json() as {
      apiInfo: { storageApi: { apiUrl: string, downloadUrl: string } },
      authorizationToken: string,
    };
    this.accountAuth = {
      apiUrl: parsed.apiInfo.storageApi.apiUrl.replace(/\/+$/, ''),
      downloadUrl: parsed.apiInfo.storageApi.downloadUrl.replace(/\/+$/, ''),
      authorizationToken: parsed.authorizationToken,
    };
    return Result.succeed(this.accountAuth);
  }

  /** Acquire and cache an upload URL. Cache expires after ~23h. */
  private async ensureUploadUrl(): Promise<ContentiaResult<UploadUrl>> {
    const TWENTY_THREE_HOURS_MS = 23 * 60 * 60 * 1000;
    if (this.uploadUrl && (Date.now() - this.uploadUrl.acquiredAt) < TWENTY_THREE_HOURS_MS) {
      return Result.succeed(this.uploadUrl);
    }
    const account = await this.ensureAccountAuth();
    if (Result.isFailure(account)) return Result.fail(account.failure);

    let response: Response;
    try {
      response = await this.fetchImpl(`${account.success.apiUrl}/b2api/v3/b2_get_upload_url`, {
        method: 'POST',
        headers: {
          Authorization: account.success.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bucketId: this.bucketId }),
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Backblaze B2 unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), 'get_upload_url');
    const parsed = await response.json() as { uploadUrl: string, authorizationToken: string };
    this.uploadUrl = {
      uploadUrl: parsed.uploadUrl,
      authorizationToken: parsed.authorizationToken,
      acquiredAt: Date.now(),
    };
    return Result.succeed(this.uploadUrl);
  }

  /**
   * The upload itself. Implements the SHA-1 verification step and the
   * one-shot retry on 503 (B2's signal that the upload URL is dead).
   */
  private async uploadFileImpl(
    fileName: string,
    content: string,
    contentType: string,
    retried: boolean,
  ): Promise<ContentiaResult<B2FileVersion>> {
    const upload = await this.ensureUploadUrl();
    if (Result.isFailure(upload)) return Result.fail(upload.failure);

    const sha1 = await computeSha1Hex(content, this.subtle);

    let response: Response;
    try {
      response = await this.fetchImpl(upload.success.uploadUrl, {
        method: 'POST',
        headers: {
          // **The defining auth-header quirk.** No `Bearer` or `Token` prefix.
          Authorization: upload.success.authorizationToken,
          'X-Bz-File-Name': encodeB2FileName(fileName),
          'Content-Type': contentType,
          // **Mandatory** — B2 rejects on mismatch.
          'X-Bz-Content-Sha1': sha1,
          'Content-Length': String(new TextEncoder().encode(content).byteLength),
        },
        body: content,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Backblaze B2 unreachable', { cause }));
    }
    if (response.status === 503 && !retried) {
      // B2's convention: 503 means the upload URL is stale. Discard and
      // get a fresh one, then retry once.
      this.uploadUrl = null;
      return this.uploadFileImpl(fileName, content, contentType, true);
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), fileName);
    return Result.succeed(await response.json() as B2FileVersion);
  }
}
