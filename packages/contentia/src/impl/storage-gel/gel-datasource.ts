import * as Result from 'effect/Result';

import type { ContentiaError, ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ConflictError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

// ---------------------------------------------------------------------------
// Gel (formerly EdgeDB) HTTP EdgeQL endpoint
// ---------------------------------------------------------------------------
//
// Gel is an object-relational database: first-class object types with
// links (instead of foreign keys), schema-first migrations, and EdgeQL
// as its query language. The wire traits this data source deals with:
//
//   1. **EdgeQL object-shape literals.** Both reads and writes use a
//      shape grammar: `INSERT ContentiaFile { path := $path }` (note `:=`)
//      and `SELECT ContentiaFile { id, path, content }`. The `:=` operator
//      distinguishes "assign to property" from `=` (equality comparison).
//
//   2. **`<type>$param` typed-parameter casts.** Parameter references
//      carry their type in the query text itself: `<str>$path`,
//      `<array<str>>$paths`, rather than `?`, `$name` or `$1`.
//
//   3. **`FOR x IN ... UNION ( query x )` for batching.** Set
//      comprehensions iterate a parameter array, running the same
//      query against each element, in one statement.
//
//   4. **One query per request.** The endpoint runs exactly one
//      statement per request, outside any explicit transaction.

const DEFAULT_BASE_URL = 'http://localhost:5656';
const DEFAULT_BRANCH = 'main';

export interface GelAuth {
  /**
   * HTTP Basic credentials — typical self-hosted setup with a role's
   * password (`gel ui` → Settings → Authentication for password reset).
   */
  readonly basic?: { username: string, password: string };
  /** Bearer JWT — Gel Cloud / SSO-fronted deployments. */
  readonly bearer?: string;
  /** Async hook — overrides the static auth fields. */
  readonly headerProvider?: () => Record<string, string> | Promise<Record<string, string>>;
}

export interface GelDataSourceOptions {
  /** Base URL of the Gel HTTP server — `http://host:5656`. */
  readonly url?: string;
  /** Branch name; default `main`. (Older EdgeDB called these "databases".) */
  readonly branch?: string;
  readonly auth?: GelAuth;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Response envelope from `POST /branch/{branch}/edgeql`. */
export interface EdgeqlResult<T = unknown> {
  readonly data?: T[];
  readonly error?: { readonly code?: number, readonly type?: string, readonly message?: string };
}

type EdgeqlError = NonNullable<EdgeqlResult['error']>;

// Gel error codes (`edb/errors`). Codes are hierarchical: a subclass keeps its parent's leading bytes.
const CONSTRAINT_VIOLATION_ERROR = 0x05_02_00_01;
const ACCESS_POLICY_ERROR = 0x05_01_00_03;
const TRANSACTION_CONFLICT_ERROR = 0x05_03_01_00;
const AUTHENTICATION_ERROR = 0x07_01_00_00;

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/**
 * Map a non-2xx response. EdgeQL errors come back as HTTP 200 with an `error` field, so a non-2xx
 * status is about the request itself: credentials, routing, load. A 404 means the URL, branch or
 * `edgeql_http` extension is wrong, never that a key is missing.
 */
const errorForResponse = (status: number, body: string, context: string): ContentiaError => {
  const detail = body ? `: ${body.slice(0, 200)}` : '';
  switch (status) {
    case 401:
      return new AuthenticationError(`Gel authentication failed for ${context}${detail}`);
    case 403:
      return new ForbiddenError(`Gel access denied for ${context}${detail}`);
    case 404:
      return new InternalError(
        `Gel EdgeQL endpoint not found for ${context}; check the url, the branch and the edgeql_http extension`,
      );
    case 429:
      return new TooManyRequestsError(`Gel rate-limited request for ${context}`);
  }
  if (status >= 500) return new ServiceUnavailableError(`Gel returned HTTP ${status} for ${context}`);
  return new InternalError(`Gel returned HTTP ${status} for ${context}${detail}`);
};

/**
 * Map an EdgeQL error by its exact type name or code. Only an exclusivity violation means "already
 * exists": `ConstraintViolationError` covers every constraint, so its server-generated message
 * (`<property> violates exclusivity constraint`) decides. Anything unrecognised is `InternalError`,
 * so an error is never mistaken for a missing or existing key.
 */
const errorForEdgeql = (error: EdgeqlError, context: string): ContentiaError => {
  const type = error.type ?? '';
  const code = error.code;
  const message = error.message ?? '';
  const detail = `Gel ${type || 'EdgeQL error'} for ${context}: ${message}`;
  if (
    (type === 'ConstraintViolationError' || code === CONSTRAINT_VIOLATION_ERROR)
    && message.includes('violates exclusivity constraint')
  ) {
    return new EntryAlreadyExistsError(detail);
  }
  if (
    code === undefined
      ? /^Transaction(Conflict|Serialization|Deadlock)Error$/.test(type)
      : (code & 0xff_ff_ff_00) === TRANSACTION_CONFLICT_ERROR
  ) {
    return new ConflictError(detail);
  }
  if (type === 'AuthenticationError' || code === AUTHENTICATION_ERROR) return new AuthenticationError(detail);
  if (type === 'AccessPolicyError' || code === ACCESS_POLICY_ERROR) return new ForbiddenError(detail);
  return new InternalError(detail);
};

/**
 * Talks the Gel HTTP EdgeQL endpoint over `fetch`.
 *
 * Single endpoint:
 *
 *  - `POST /branch/{branch}/edgeql` — accepts `{query, variables}` in
 *    the JSON body; returns `{data: T[]}` on success or
 *    `{error: {message, type, code}}` on an EdgeQL-level failure, both
 *    with HTTP 200. One statement per request.
 */
export class GelDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: GelAuth;
  private readonly apiUrl: string;
  readonly branch: string;

  constructor(options: GelDataSourceOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via GelDataSourceOptions.fetch',
      );
    }
    this.auth = options.auth ?? {};
    this.apiUrl = (options.url ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.branch = options.branch ?? DEFAULT_BRANCH;
  }

  /**
   * Fire one EdgeQL statement and return its `data` array. A failure of any
   * kind (network, HTTP status, EdgeQL error, unreadable body) comes back
   * as a typed error.
   *
   * @example
   * ```ts
   * await dataSource.query<{id: string; path: string}>(
   *   'SELECT ContentiaFile { id, path } FILTER .name = <str>$name LIMIT 1',
   *   { name: 'hello' },
   * );
   * ```
   */
  async query<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T[]>> {
    const url = `${this.apiUrl}/branch/${encodeURIComponent(this.branch)}/edgeql`;
    const context = query.replace(/\s+/g, ' ').trim().slice(0, 60);
    let response: Response;
    try {
      response = await this.request('POST', url, { query, variables });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Gel unreachable', { cause }));
    }
    if (!response.ok) return Result.fail(errorForResponse(response.status, await safeText(response), context));
    let envelope: EdgeqlResult<T>;
    try {
      envelope = await response.json() as EdgeqlResult<T>;
    } catch (cause) {
      return Result.fail(new InternalError(`Gel returned an unreadable response for ${context}`, { cause }));
    }
    if (envelope.error) return Result.fail(errorForEdgeql(envelope.error, context));
    if (!Array.isArray(envelope.data)) {
      return Result.fail(new InternalError(`Gel returned a response without a data array for ${context}`));
    }
    return Result.succeed(envelope.data);
  }

  /** Convenience — return the first row of a query, or `null` when empty. */
  async one<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T | null>> {
    const r = await this.query<T>(query, variables);
    if (Result.isFailure(r)) return Result.fail(r.failure);
    return Result.succeed(r.success[0] ?? null);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.auth.headerProvider) return await this.auth.headerProvider();
    const out: Record<string, string> = {};
    if (this.auth.basic) {
      const { username, password } = this.auth.basic;
      out['Authorization'] = `Basic ${btoa(`${username}:${password}`)}`;
    } else if (this.auth.bearer) {
      out['Authorization'] = `Bearer ${this.auth.bearer}`;
    }
    return out;
  }

  private async request(method: string, url: string, body: unknown): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...auth,
      },
      body: JSON.stringify(body),
    });
  }
}
