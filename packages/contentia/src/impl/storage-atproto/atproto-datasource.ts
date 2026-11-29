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

// ---------------------------------------------------------------------------
// AT Protocol (Bluesky) — XRPC repo endpoints
// ---------------------------------------------------------------------------
//
// AT Protocol is the federation protocol underlying Bluesky. Three traits
// shape this data source:
//
//   1. **DID-based repo identity.** Every record lives in a repo identified
//      by a DID (Decentralised Identifier — `did:plc:abc...` or `did:web:...`).
//      No "database name", no "bucket id" — the repo *is* the identity.
//
//   2. **Content addressable.** Every record carries a CID (Content
//      Identifier) — a SHA-256-based hash of the canonicalised CBOR
//      encoding. The CID changes on every update, surfacing as `revisionId`
//      in the storage repository.
//
//   3. **`applyWrites` with discriminated-union actions.** The atomic
//      multi-record write primitive takes an array of action objects, each
//      tagged with a `$type` URI:
//
//          {"$type": "com.atproto.repo.applyWrites#create", collection, rkey, value}
//          {"$type": "com.atproto.repo.applyWrites#update", collection, rkey, value}
//          {"$type": "com.atproto.repo.applyWrites#delete", collection, rkey}
//
//      The PDS commits the whole array atomically, with mixed
//      create/update/delete actions in one batch.

const DEFAULT_PDS_URL = 'https://bsky.social';

/** `com.atproto.repo.listRecords` accepts at most 100 records per page. */
const LIST_RECORDS_PAGE_SIZE = 100;

export interface AtprotoAuth {
  /** JWT from `POST /xrpc/com.atproto.server.createSession` (`accessJwt` field). */
  readonly accessJwt?: string;
  /** Async hook — overrides `accessJwt` when present. Refresh handling is the caller's. */
  readonly tokenProvider?: () => string | Promise<string>;
}

export interface AtprotoDataSourceOptions {
  readonly auth: AtprotoAuth;
  /** DID of the repo this data source writes to. */
  readonly repo: string;
  /** PDS base URL. Default `https://bsky.social`. */
  readonly pdsUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** A record record-pair as returned by `getRecord` / `listRecords`. */
export interface AtprotoRecord<T = Record<string, unknown>> {
  readonly uri: string; // `at://<did>/<collection>/<rkey>`
  readonly cid: string;
  readonly value: T;
}

/** One write within an `applyWrites` body. */
export type ApplyWritesAction =
  | {
    readonly $type: 'com.atproto.repo.applyWrites#create',
    readonly collection: string,
    readonly rkey: string,
    readonly value: Record<string, unknown>,
  }
  | {
    readonly $type: 'com.atproto.repo.applyWrites#update',
    readonly collection: string,
    readonly rkey: string,
    readonly value: Record<string, unknown>,
  }
  | {
    readonly $type: 'com.atproto.repo.applyWrites#delete',
    readonly collection: string,
    readonly rkey: string,
  };

/** One per-write result in the `applyWrites` response array. */
export interface ApplyWritesResult {
  readonly $type:
    | 'com.atproto.repo.applyWrites#createResult'
    | 'com.atproto.repo.applyWrites#updateResult'
    | 'com.atproto.repo.applyWrites#deleteResult';
  readonly uri?: string;
  readonly cid?: string;
  /** Only present when validation failed. */
  readonly validationStatus?: string;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** The XRPC error body: `{ error, message }`, `error` being a lexicon error name. */
const parseXrpcError = (body: string): { code: string, detail: string } => {
  try {
    const parsed = JSON.parse(body) as { error?: unknown, message?: unknown };
    return {
      code: typeof parsed.error === 'string' ? parsed.error : '',
      detail: typeof parsed.message === 'string' ? `: ${parsed.message}` : '',
    };
  } catch {
    return { code: '', detail: '' };
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  const { code, detail } = parseXrpcError(body);
  // Lexicon error names are more specific than the status: the reference PDS
  // answers both of these with HTTP 400.
  if (code === 'RecordNotFound') {
    return Result.fail(new NotFoundError(`AT Protocol record not found: ${context}`));
  }
  if (code === 'InvalidSwap') {
    return Result.fail(new VersionMismatchError(`AT Protocol record changed since it was read: ${context}${detail}`));
  }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`AT Protocol authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`AT Protocol access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`AT Protocol returned HTTP 404 for ${context}${detail}`));
    case 409:
      return Result.fail(new EntryAlreadyExistsError(`AT Protocol conflict (${code}): ${context}${detail}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`AT Protocol rate-limited request for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`AT Protocol returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`AT Protocol returned HTTP ${status} for ${context}${detail}`));
  }
};

const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed(await response.json() as T);
  } catch (cause) {
    return Result.fail(new InternalError(`AT Protocol returned a body that is not JSON for ${context}`, { cause }));
  }
};

/**
 * Talks the AT Protocol XRPC repo endpoints over `fetch`. Seven endpoints
 * carry the work:
 *
 *  - `GET  /xrpc/com.atproto.repo.getRecord`       — fetch by `(repo, collection, rkey)`
 *  - `GET  /xrpc/com.atproto.repo.listRecords`     — one collection, in pages of up to 100 records, by `cursor`
 *  - `GET  /xrpc/com.atproto.sync.getLatestCommit` — the repo's current commit CID
 *  - `POST /xrpc/com.atproto.repo.createRecord`    — create
 *  - `POST /xrpc/com.atproto.repo.putRecord`       — upsert; `swapRecord` makes it a compare-and-swap
 *  - `POST /xrpc/com.atproto.repo.deleteRecord`    — delete by triple; supports `swapRecord` CAS
 *  - `POST /xrpc/com.atproto.repo.applyWrites`     — atomic batch of create/update/delete actions; `swapCommit` CAS
 */
export class AtprotoDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: AtprotoAuth;
  private readonly pdsUrl: string;
  readonly repo: string;

  constructor(options: AtprotoDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via AtprotoDataSourceOptions.fetch',
      );
    }
    if (!options.auth.accessJwt && !options.auth.tokenProvider) {
      throw new InternalError(
        'AtprotoDataSource requires `auth.accessJwt` or `auth.tokenProvider`',
      );
    }
    if (!options.repo) {
      throw new InternalError('AtprotoDataSource requires a `repo` DID');
    }
    this.auth = options.auth;
    this.repo = options.repo;
    this.pdsUrl = (options.pdsUrl ?? DEFAULT_PDS_URL).replace(/\/+$/, '');
  }

  /**
   * Fetch a single record. `null` when the PDS answers `RecordNotFound`; every
   * other failure is returned as its mapped error.
   */
  async getRecord<T = Record<string, unknown>>(
    collection: string,
    rkey: string,
  ): Promise<ContentiaResult<AtprotoRecord<T> | null>> {
    const url = new URL(`${this.pdsUrl}/xrpc/com.atproto.repo.getRecord`);
    url.searchParams.set('repo', this.repo);
    url.searchParams.set('collection', collection);
    url.searchParams.set('rkey', rkey);
    let response: Response;
    try {
      response = await this.request('GET', url.toString());
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    const context = `${collection}/${rkey}`;
    if (!response.ok) {
      const body = await safeText(response);
      if (parseXrpcError(body).code === 'RecordNotFound') return Result.succeed(null);
      return errorForResponse(response.status, body, context);
    }
    return readJson<AtprotoRecord<T>>(response, context);
  }

  /**
   * One page of a collection's records. The PDS returns at most 100 per call
   * and a `cursor` for the next page; use {@link listAllRecords} to read the
   * whole collection.
   */
  async listRecords<T = Record<string, unknown>>(
    collection: string,
    options: { limit?: number, cursor?: string, reverse?: boolean } = {},
  ): Promise<ContentiaResult<{ records: AtprotoRecord<T>[], cursor?: string }>> {
    const url = new URL(`${this.pdsUrl}/xrpc/com.atproto.repo.listRecords`);
    url.searchParams.set('repo', this.repo);
    url.searchParams.set('collection', collection);
    if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));
    if (options.cursor) url.searchParams.set('cursor', options.cursor);
    if (options.reverse) url.searchParams.set('reverse', 'true');

    let response: Response;
    try {
      response = await this.request('GET', url.toString());
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    const context = `listRecords(${collection})`;
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    const body = await readJson<{ records?: AtprotoRecord<T>[], cursor?: string }>(response, context);
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed({ records: body.success.records ?? [], cursor: body.success.cursor });
  }

  /**
   * Every record in a collection, following `cursor` until the PDS returns an
   * empty page or no cursor.
   */
  async listAllRecords<T = Record<string, unknown>>(
    collection: string,
  ): Promise<ContentiaResult<AtprotoRecord<T>[]>> {
    const all: AtprotoRecord<T>[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listRecords<T>(collection, { limit: LIST_RECORDS_PAGE_SIZE, cursor });
      if (Result.isFailure(page)) return Result.fail(page.failure);
      all.push(...page.success.records);
      if (page.success.records.length === 0 || !page.success.cursor) return Result.succeed(all);
      if (page.success.cursor === cursor) {
        return Result.fail(new InternalError(`AT Protocol listRecords(${collection}) returned the same cursor twice`));
      }
      cursor = page.success.cursor;
    }
  }

  /**
   * Create a record at `rkey`. The reference PDS answers a taken `rkey` with a
   * bare HTTP 500; to create only when the key is free, use {@link putRecord}
   * with `swapRecord: null`, which fails with `InvalidSwap` instead.
   */
  async createRecord(
    collection: string,
    rkey: string,
    value: Record<string, unknown>,
  ): Promise<ContentiaResult<{ uri: string, cid: string }>> {
    return this.writeRecord('createRecord', { repo: this.repo, collection, rkey, record: value });
  }

  /**
   * Upsert a record by `(collection, rkey)`. `swapRecord` is a compare-and-swap
   * precondition: a CID means "the record is currently this version", `null`
   * means "the record does not exist yet". A failed precondition comes back as
   * `InvalidSwap`, mapped to `VersionMismatchError`.
   */
  async putRecord(
    collection: string,
    rkey: string,
    value: Record<string, unknown>,
    options: { swapRecord?: string | null } = {},
  ): Promise<ContentiaResult<{ uri: string, cid: string }>> {
    return this.writeRecord('putRecord', {
      repo: this.repo,
      collection,
      rkey,
      record: value,
      ...(options.swapRecord !== undefined ? { swapRecord: options.swapRecord } : {}),
    });
  }

  /** Delete by triple. Optional `swapRecord` CAS by prior CID. */
  async deleteRecord(
    collection: string,
    rkey: string,
    options: { swapRecord?: string } = {},
  ): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('POST', `${this.pdsUrl}/xrpc/com.atproto.repo.deleteRecord`, {
        body: JSON.stringify({
          repo: this.repo,
          collection,
          rkey,
          ...(options.swapRecord ? { swapRecord: options.swapRecord } : {}),
        }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `${collection}/${rkey}`);
    return Result.succeed(undefined);
  }

  /**
   * The repo's current commit, from `com.atproto.sync.getLatestCommit`. Its
   * `cid` is what `swapCommit` compares against: every write to the repo makes
   * a new commit.
   */
  async getLatestCommit(): Promise<ContentiaResult<{ cid: string, rev: string }>> {
    const url = new URL(`${this.pdsUrl}/xrpc/com.atproto.sync.getLatestCommit`);
    url.searchParams.set('did', this.repo);
    let response: Response;
    try {
      response = await this.request('GET', url.toString());
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    const context = `getLatestCommit(${this.repo})`;
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    const body = await readJson<{ cid?: unknown, rev?: unknown }>(response, context);
    if (Result.isFailure(body)) return Result.fail(body.failure);
    const { cid, rev } = body.success;
    if (typeof cid !== 'string' || typeof rev !== 'string') {
      return Result.fail(new InternalError(`AT Protocol ${context} returned no commit cid and rev`));
    }
    return Result.succeed({ cid, rev });
  }

  /**
   * Atomic batch of writes. Each action is a discriminated-union object
   * tagged with `$type: 'com.atproto.repo.applyWrites#{create|update|delete}'`.
   * The PDS commits the whole array atomically — partial failures roll
   * back. `swapCommit` makes the batch a compare-and-swap on the whole repo:
   * it fails with `InvalidSwap` (mapped to `VersionMismatchError`) when the
   * repo's current commit is not that CID.
   */
  async applyWrites(
    writes: readonly ApplyWritesAction[],
    options: { validate?: boolean, swapCommit?: string } = {},
  ): Promise<ContentiaResult<ApplyWritesResult[]>> {
    if (writes.length === 0) return Result.succeed([]);
    let response: Response;
    try {
      response = await this.request('POST', `${this.pdsUrl}/xrpc/com.atproto.repo.applyWrites`, {
        body: JSON.stringify({
          repo: this.repo,
          writes,
          ...(options.validate !== undefined ? { validate: options.validate } : {}),
          ...(options.swapCommit !== undefined ? { swapCommit: options.swapCommit } : {}),
        }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), 'applyWrites');
    const body = await readJson<{ results?: ApplyWritesResult[] }>(response, 'applyWrites');
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed(body.success.results ?? []);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private async writeRecord(
    method: 'createRecord' | 'putRecord',
    body: Record<string, unknown>,
  ): Promise<ContentiaResult<{ uri: string, cid: string }>> {
    let response: Response;
    try {
      response = await this.request('POST', `${this.pdsUrl}/xrpc/com.atproto.repo.${method}`, {
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('AT Protocol PDS unreachable', { cause }));
    }
    const context = `${String(body['collection'] ?? '')}/${String(body['rkey'] ?? '')}`;
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    const out = await readJson<{ uri: string, cid: string }>(response, context);
    if (Result.isFailure(out)) return Result.fail(out.failure);
    return Result.succeed({ uri: out.success.uri, cid: out.success.cid });
  }

  private async accessToken(): Promise<string> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.accessJwt as string;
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
        ...(init?.headers ?? {}),
      },
      body: init?.body,
    });
  }
}

// ---------------------------------------------------------------------------
// Path ↔ rkey conversion
// ---------------------------------------------------------------------------
//
// AT Protocol rkeys must match `^[a-zA-Z0-9_~.:-]{1,512}$`. `/` is not
// allowed — and that's the only character we strictly need to encode for
// Contentia paths. We pick `:` (already in the allowed set) as the path
// delimiter.

/** Convert a Contentia path to an AT Protocol rkey. `notes/hello` → `notes:hello`. */
export const pathToRkey = (path: string): string => {
  const stripped = path.replace(/^\/+|\/+$/g, '');
  return stripped.replace(/\//g, ':');
};

/** Inverse of {@link pathToRkey}. */
export const rkeyToPath = (rkey: string): string => rkey.replace(/:/g, '/');
