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

// ---------------------------------------------------------------------------
// SurrealDB HTTP data source
// ---------------------------------------------------------------------------
//
// SurrealDB is a multi-model database — documents, graph relations, KV, and
// relational rows all live in the same namespace. Four traits shape the
// wire format:
//
//   1. **Record IDs are first-class composite handles.** A record id is
//      `<table>:<id>` — not a `(table, id)` tuple. The SurQL idiom for
//      safely constructing them is `type::record($table, $id)`.
//
//   2. **Namespace / database headers.** Namespace and database aren't part
//      of the query — they're the `Surreal-NS` and `Surreal-DB` request
//      headers. Multiple Contentia instances share a cluster by passing
//      distinct (namespace, database) pairs.
//
//   3. **`BEGIN TRANSACTION; …; COMMIT TRANSACTION;` as the atomic
//      primitive.** SurQL statements are semicolon-delimited; wrapping
//      N of them between an explicit BEGIN/COMMIT and sending them as one
//      query runs the lot as one transaction.
//
//   4. **Per-statement result envelopes.** A query answers with an array —
//      one `{status, time, result}` entry per statement — even for a single
//      statement.
//
// Queries go through `POST /rpc` with the `query` method rather than
// `POST /sql`: `/sql` takes variables as URL query parameters, which always
// arrive as strings, while `/rpc` takes them as a JSON object in the body.

const DEFAULT_API_URL = 'http://localhost:8000';

export interface SurrealDbAuth {
  /** Pre-acquired JWT, e.g. from `POST /signin`. */
  readonly token?: string;
  /** Async hook — overrides `token` when present. */
  readonly tokenProvider?: () => string | Promise<string>;
  /** HTTP Basic — convenience for self-hosted dev clusters with root creds. */
  readonly basic?: { username: string, password: string };
}

export interface SurrealDbDataSourceOptions {
  /** Base URL — e.g. `http://localhost:8000` or `https://surreal.example.com`. */
  readonly url?: string;
  /** SurrealDB namespace. Sent as the `Surreal-NS` header on every request. */
  readonly namespace: string;
  /** SurrealDB database. Sent as the `Surreal-DB` header on every request. */
  readonly database: string;
  readonly auth?: SurrealDbAuth;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** One per-statement entry in a query's result array. */
export interface SurqlStatementResult {
  readonly status: 'OK' | 'ERR';
  readonly time: string;
  /** The statement's records, or the error message when `status` is `ERR`. */
  readonly result: unknown;
  /** Error kind on an `ERR` entry, e.g. `AlreadyExists`. */
  readonly kind?: string;
}

/** The `POST /rpc` response body: a result, or a call-level error. */
interface RpcResponse {
  readonly result?: SurqlStatementResult[];
  readonly error?: { readonly code?: number, readonly kind?: string, readonly message?: string };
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
    const parsed = JSON.parse(body) as {
      information?: string,
      description?: string,
      details?: string,
      error?: { message?: string },
    };
    const msg = parsed.error?.message ?? parsed.information ?? parsed.description ?? parsed.details;
    if (msg) detail = `: ${msg}`;
  } catch { /* not JSON */ }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`SurrealDB authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`SurrealDB access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`SurrealDB resource not found: ${context}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`SurrealDB rate-limited request for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`SurrealDB returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`SurrealDB returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * The error for an `ERR` statement entry. A record or unique index that
 * already holds the value (`kind: 'AlreadyExists'`, or a message saying so)
 * maps to {@link EntryAlreadyExistsError}.
 */
export const errorForStatement = (
  statement: SurqlStatementResult,
  context: string,
): InternalError | EntryAlreadyExistsError => {
  const message = typeof statement.result === 'string'
    ? statement.result
    : JSON.stringify(statement.result);
  if (statement.kind === 'AlreadyExists' || /already exists|already contains|duplicate/i.test(message)) {
    return new EntryAlreadyExistsError(`SurrealDB record already exists for ${context}: ${message}`);
  }
  return new InternalError(`SurrealDB statement failed for ${context}: ${message}`);
};

/**
 * Talks the SurrealDB HTTP API. Single endpoint:
 *
 *  - `POST /rpc` with `{"method": "query", "params": [surql, vars]}` —
 *    returns `{result: [...]}`, one `{status, time, result}` entry per
 *    statement, or `{error: {...}}` when the call itself fails. Auth via
 *    `Authorization: Bearer …` or `Authorization: Basic …`; namespace and
 *    database via the `Surreal-NS` and `Surreal-DB` headers.
 *
 * Every operation flows through SurQL so that the single-statement and
 * transaction paths share the same plumbing.
 */
export class SurrealDbDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: SurrealDbAuth;
  private readonly apiUrl: string;
  readonly namespace: string;
  readonly database: string;

  constructor(options: SurrealDbDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via SurrealDbDataSourceOptions.fetch',
      );
    }
    if (!options.namespace) throw new InternalError('SurrealDbDataSource requires `namespace`');
    if (!options.database) throw new InternalError('SurrealDbDataSource requires `database`');
    this.auth = options.auth ?? {};
    this.namespace = options.namespace;
    this.database = options.database;
    this.apiUrl = (options.url ?? DEFAULT_API_URL).replace(/\/+$/, '');
  }

  /**
   * Run SurQL text (one statement, or several separated by `;` that should
   * NOT be wrapped in a transaction). Returns one entry per statement; an
   * `ERR` entry is returned as-is, for the caller to inspect.
   *
   * `vars` are bound as SurQL parameters (`$name`) with their JSON types.
   */
  async query(
    surql: string,
    vars: Record<string, unknown> = {},
  ): Promise<ContentiaResult<SurqlStatementResult[]>> {
    const context = surql.slice(0, 60);
    let response: Response;
    try {
      response = await this.request(JSON.stringify({ id: 1, method: 'query', params: [surql, vars] }));
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('SurrealDB unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    let body: RpcResponse;
    try {
      body = await response.json() as RpcResponse;
    } catch (cause) {
      return Result.fail(new InternalError(`SurrealDB returned a body that isn't JSON for ${context}`, { cause }));
    }
    if (body.error) {
      return Result.fail(new InternalError(`SurrealDB query failed for ${context}: ${body.error.message ?? ''}`));
    }
    if (!Array.isArray(body.result)) {
      return Result.fail(new InternalError(`SurrealDB returned no statement results for ${context}`));
    }
    return Result.succeed(body.result);
  }

  /**
   * Run N statements in one request, each in its own implicit transaction:
   * one failing doesn't stop the others. Returns one entry per statement,
   * `ERR` entries included. Variables are renamed per statement (`$path`
   * becomes `$path_0`, `$path_1`, …) so they can't collide.
   */
  async batch(
    statements: ReadonlyArray<{ surql: string, vars?: Record<string, unknown> }>,
  ): Promise<ContentiaResult<SurqlStatementResult[]>> {
    if (statements.length === 0) return Result.succeed([]);
    const { texts, vars } = namespaceVars(statements);
    return this.query(texts.join(';\n'), vars);
  }

  /**
   * Wrap N SurQL statements in `BEGIN TRANSACTION; … COMMIT TRANSACTION;`
   * and run them as one atomic transaction, in one request. Variables are
   * renamed per statement, as in {@link batch}.
   *
   * Returns the per-statement results for the statements INSIDE the
   * transaction — the BEGIN/COMMIT envelopes are stripped.
   */
  async transaction(
    statements: ReadonlyArray<{ surql: string, vars?: Record<string, unknown> }>,
  ): Promise<ContentiaResult<SurqlStatementResult[]>> {
    if (statements.length === 0) return Result.succeed([]);
    const { texts, vars } = namespaceVars(statements);
    const surql = `BEGIN TRANSACTION;\n${texts.join(';\n')};\nCOMMIT TRANSACTION;`;
    const result = await this.query(surql, vars);
    if (Result.isFailure(result)) return Result.fail(result.failure);
    // Strip the BEGIN and COMMIT envelopes (first and last entries).
    const inner = result.success.slice(1, -1);
    // Surface the first failing statement, if any.
    for (let i = 0; i < inner.length; i += 1) {
      const s = inner[i];
      if (s && s.status === 'ERR') {
        return Result.fail(errorForStatement(s, `transaction step ${i}`));
      }
    }
    return Result.succeed(inner);
  }

  /** Convenience — run a single statement and unwrap to its `result`. */
  async one<T>(surql: string, vars: Record<string, unknown> = {}): Promise<ContentiaResult<T>> {
    const r = await this.query(surql, vars);
    if (Result.isFailure(r)) return Result.fail(r.failure);
    const first = r.success[0];
    if (!first) return Result.fail(new InternalError(`SurrealDB query returned no result: ${surql.slice(0, 60)}`));
    if (first.status === 'ERR') return Result.fail(errorForStatement(first, surql.slice(0, 60)));
    return Result.succeed(first.result as T);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private async authHeader(): Promise<string | null> {
    if (this.auth.tokenProvider) return `Bearer ${await this.auth.tokenProvider()}`;
    if (this.auth.token) return `Bearer ${this.auth.token}`;
    if (this.auth.basic) {
      const { username, password } = this.auth.basic;
      // btoa works for ASCII basic-auth pairs; SurrealDB usernames are ASCII.
      return `Basic ${btoa(`${username}:${password}`)}`;
    }
    return null;
  }

  private async request(body: string): Promise<Response> {
    const auth = await this.authHeader();
    return this.fetchImpl(`${this.apiUrl}/rpc`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Surreal-NS': this.namespace,
        'Surreal-DB': this.database,
        ...(auth ? { Authorization: auth } : {}),
      },
      body,
    });
  }
}

/** Rename each statement's `$var` to `$var_<i>` and merge the variables. */
const namespaceVars = (
  statements: ReadonlyArray<{ surql: string, vars?: Record<string, unknown> }>,
): { texts: string[], vars: Record<string, unknown> } => {
  const vars: Record<string, unknown> = {};
  const texts = statements.map((s, i) => {
    let rewritten = s.surql;
    for (const [k, v] of Object.entries(s.vars ?? {})) {
      const newName = `${k}_${i}`;
      // Replace `$k` with `$k_i` (only when it stands alone — a regex on
      // `\$k\b` is good enough for our internal SurQL).
      rewritten = rewritten.replace(new RegExp(`\\$${k}\\b`, 'g'), `$${newName}`);
      vars[newName] = v;
    }
    return rewritten;
  });
  return { texts, vars };
};
