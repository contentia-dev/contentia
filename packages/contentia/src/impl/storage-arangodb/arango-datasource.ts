import * as Result from 'effect/Result';

import type { ContentiaError, ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ConflictError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  VersionMismatchError,
} from 'contentia/core';

// ---------------------------------------------------------------------------
// ArangoDB HTTP data source
// ---------------------------------------------------------------------------
//
// ArangoDB is a multi-model database: the same engine stores documents,
// graph edges, key-value pairs and full-text indexes. The wire traits this
// data source deals with:
//
//   1. **AQL.** `FOR doc IN collection FILTER doc.x == @y RETURN doc`, a
//      list-comprehension shape rather than SQL's `SELECT … FROM … WHERE`.
//      Bind variables use the `@name` sigil.
//
//   2. **Database in the URL path**: `/_db/{database}/_api/cursor`, rather
//      than in the auth context or a header.
//
//   3. **`_key` / `_id` / `_rev`** reserved fields. `_key` is the primary
//      key, `_id` the qualified `<collection>/<key>` reference and `_rev`
//      the server-managed revision token.
//
//   4. **Cursor envelopes.** Every AQL response is
//      `{result: [...], hasMore, id?, cached, extra, error, code}`. When
//      `hasMore` is `true`, the next batch comes from
//      `POST /_api/cursor/{id}`.

const DEFAULT_API_URL = 'http://localhost:8529';
const DEFAULT_DATABASE = '_system';

export interface ArangoAuth {
  /** HTTP Basic — typical for self-hosted clusters. */
  readonly basic?: { username: string, password: string };
  /** Bearer JWT — for ArangoDB Cloud / SSO. Note: lowercase 'bearer' is also accepted. */
  readonly bearer?: string;
  /** Async hook — overrides static auth fields. */
  readonly headerProvider?: () => Record<string, string> | Promise<Record<string, string>>;
}

export interface ArangoDataSourceOptions {
  readonly auth?: ArangoAuth;
  /** Base URL — default `http://localhost:8529`. */
  readonly url?: string;
  /** Database name — appears in the URL path. Default `_system`. */
  readonly database?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Every AQL response wraps results in this cursor envelope. */
export interface ArangoCursorResponse<T = unknown> {
  readonly result: T[];
  readonly hasMore: boolean;
  readonly id?: string;
  readonly cached?: boolean;
  readonly extra?: { stats?: Record<string, number> };
  readonly error: boolean;
  readonly code: number;
}

/** Common metadata fields on every Arango document. */
export interface ArangoDocMeta {
  readonly _key: string;
  readonly _id: string;
  readonly _rev: string;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** `ERROR_ARANGO_CONFLICT`: a `_rev` precondition failed, or a write-write conflict. */
const ERROR_ARANGO_CONFLICT = 1200;
/** `ERROR_ARANGO_DOCUMENT_NOT_FOUND`: the document does not exist (its collection does). */
const ERROR_ARANGO_DOCUMENT_NOT_FOUND = 1202;
/** `ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED`: a `_key` or unique index already holds the value. */
const ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED = 1210;

interface ArangoErrorBody {
  readonly errorNum: number | undefined;
  readonly detail: string;
}

const parseErrorBody = (body: string): ArangoErrorBody => {
  try {
    const parsed = JSON.parse(body) as { errorMessage?: unknown, errorNum?: unknown };
    return {
      errorNum: typeof parsed.errorNum === 'number' ? parsed.errorNum : undefined,
      detail: typeof parsed.errorMessage === 'string' ? `: ${parsed.errorMessage}` : '',
    };
  } catch {
    return { errorNum: undefined, detail: '' };
  }
};

/**
 * Map a failed response to a typed error. The ArangoDB `errorNum` decides first, because one HTTP
 * status covers several cases (409 is both a duplicate key and a revision conflict). Only
 * `ERROR_ARANGO_DOCUMENT_NOT_FOUND` becomes `NotFoundError`: any other 404 means the collection or
 * database is missing, which is a setup problem, not a missing key.
 */
const errorForResponse = (status: number, body: string, context: string): ContentiaError => {
  const { errorNum, detail } = parseErrorBody(body);
  switch (errorNum) {
    case ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED:
      return new EntryAlreadyExistsError(`ArangoDB unique constraint violated for ${context}${detail}`);
    case ERROR_ARANGO_CONFLICT:
      return new VersionMismatchError(`ArangoDB revision conflict for ${context}${detail}`);
    case ERROR_ARANGO_DOCUMENT_NOT_FOUND:
      return new NotFoundError(`ArangoDB document not found for ${context}${detail}`);
  }
  switch (status) {
    case 401:
      return new AuthenticationError(`ArangoDB authentication failed for ${context}${detail}`);
    case 403:
      return new ForbiddenError(`ArangoDB access denied for ${context}${detail}`);
    case 404:
      return new InternalError(`ArangoDB collection or database not found for ${context}${detail}`);
    case 409:
      return new ConflictError(`ArangoDB conflict (errorNum=${errorNum}) for ${context}${detail}`);
    case 429:
      return new TooManyRequestsError(`ArangoDB rate-limited request for ${context}`);
  }
  // 410 Gone: a server or shard leader the query needed stopped responding.
  if (status === 410 || status >= 500) {
    return new ServiceUnavailableError(`ArangoDB returned HTTP ${status} for ${context}${detail}`);
  }
  return new InternalError(`ArangoDB returned HTTP ${status} for ${context}${detail}`);
};

const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed(await response.json() as T);
  } catch (cause) {
    return Result.fail(new InternalError(`ArangoDB returned an unreadable response for ${context}`, { cause }));
  }
};

/** One cursor response: a typed error for a failed request, or the envelope with its `result` array. */
const readCursorPage = async <T>(
  response: Response,
  context: string,
): Promise<ContentiaResult<ArangoCursorResponse<T>>> => {
  if (!response.ok) return Result.fail(errorForResponse(response.status, await safeText(response), context));
  const envelope = await readJson<ArangoCursorResponse<T>>(response, context);
  if (Result.isSuccess(envelope) && !Array.isArray(envelope.success.result)) {
    return Result.fail(new InternalError(`ArangoDB returned a cursor without a result array for ${context}`));
  }
  return envelope;
};

/**
 * Talks the ArangoDB HTTP API over `fetch`. Two primary methods:
 *
 *  - {@link aql} — fire one AQL query at `POST /_db/{db}/_api/cursor`.
 *    Returns the unwrapped `result` array; cursors with `hasMore=true`
 *    are handled internally (the data source pages through).
 *
 *  - {@link upsertDocument} / {@link getDocument} — direct document
 *    access at `/_db/{db}/_api/document/{collection}[/{key}]`.
 *
 * The database name is in the URL path of every request. Failures come
 * back as typed errors keyed on ArangoDB's `errorNum`; see the README.
 */
export class ArangoDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: ArangoAuth;
  private readonly apiUrl: string;
  readonly database: string;

  constructor(options: ArangoDataSourceOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via ArangoDataSourceOptions.fetch',
      );
    }
    this.auth = options.auth ?? {};
    this.apiUrl = (options.url ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.database = options.database ?? DEFAULT_DATABASE;
  }

  /**
   * Fire an AQL query. Bind variables travel under `bindVars` in the
   * JSON body. Returns the flattened `result` array — cursor
   * continuation is handled internally for queries with `hasMore: true`.
   */
  async aql<T = unknown>(
    query: string,
    bindVars: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T[]>> {
    const url = `${this.apiUrl}/_db/${encodeURIComponent(this.database)}/_api/cursor`;
    let response: Response;
    try {
      response = await this.request('POST', url, { query, bindVars, count: false });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ArangoDB unreachable', { cause }));
    }
    const first = await readCursorPage<T>(response, query.slice(0, 60));
    if (Result.isFailure(first)) return Result.fail(first.failure);
    let page: ArangoCursorResponse<T> = first.success;
    const collected: T[] = [...page.result];

    // Paginate through cursor continuations if the result set was large.
    while (page.hasMore && page.id !== undefined) {
      let cont: Response;
      try {
        cont = await this.request(
          'POST',
          `${this.apiUrl}/_db/${encodeURIComponent(this.database)}/_api/cursor/${encodeURIComponent(page.id)}`,
        );
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('ArangoDB unreachable', { cause }));
      }
      const next = await readCursorPage<T>(cont, `cursor continuation ${page.id}`);
      if (Result.isFailure(next)) return Result.fail(next.failure);
      page = next.success;
      collected.push(...page.result);
    }
    return Result.succeed(collected);
  }

  /**
   * Direct document insert via `POST /_api/document/{collection}` with
   * `?overwriteMode=` set to `options.overwriteMode` (default `replace`).
   */
  async upsertDocument<T extends { _key: string }>(
    collection: string,
    doc: T,
    options: { overwriteMode?: 'update' | 'replace' | 'conflict' | 'ignore' } = {},
  ): Promise<ContentiaResult<T & ArangoDocMeta>> {
    const overwrite = options.overwriteMode ?? 'replace';
    const url = `${this.apiUrl}/_db/${encodeURIComponent(this.database)}/_api/document/${
      encodeURIComponent(collection)
    }?overwriteMode=${overwrite}&returnNew=true`;
    let response: Response;
    try {
      response = await this.request('POST', url, doc);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ArangoDB unreachable', { cause }));
    }
    const context = `${collection}/${doc._key}`;
    if (!response.ok) return Result.fail(errorForResponse(response.status, await safeText(response), context));
    const body = await readJson<ArangoDocMeta & { new?: T & ArangoDocMeta }>(response, context);
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed(body.success.new ?? { ...doc, ...body.success } as T & ArangoDocMeta);
  }

  /**
   * Get a document by `_key`. `null` when the document does not exist. A missing collection,
   * like any other failure, is an error.
   */
  async getDocument<T = Record<string, unknown>>(
    collection: string,
    key: string,
  ): Promise<ContentiaResult<(T & ArangoDocMeta) | null>> {
    const url = `${this.apiUrl}/_db/${encodeURIComponent(this.database)}/_api/document/${
      encodeURIComponent(collection)
    }/${encodeURIComponent(key)}`;
    let response: Response;
    try {
      response = await this.request('GET', url);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ArangoDB unreachable', { cause }));
    }
    const context = `${collection}/${key}`;
    if (!response.ok) {
      const body = await safeText(response);
      if (response.status === 404 && parseErrorBody(body).errorNum === ERROR_ARANGO_DOCUMENT_NOT_FOUND) {
        return Result.succeed(null);
      }
      return Result.fail(errorForResponse(response.status, body, context));
    }
    return readJson<T & ArangoDocMeta>(response, context);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.auth.headerProvider) return await this.auth.headerProvider();
    const out: Record<string, string> = {};
    if (this.auth.basic) {
      out['Authorization'] = `Basic ${btoa(`${this.auth.basic.username}:${this.auth.basic.password}`)}`;
    } else if (this.auth.bearer) {
      // ArangoDB accepts both `Bearer` and `bearer` (case-insensitive per HTTP),
      // but their docs and JS driver use lowercase. We use the standard form.
      out['Authorization'] = `Bearer ${this.auth.bearer}`;
    }
    return out;
  }

  private async request(method: string, url: string, body?: unknown): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...auth,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}
