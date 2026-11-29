import * as Result from 'effect/Result';

import type { ContentiaError, ContentiaResult } from 'contentia/core';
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
// Convex HTTP RPC data source
// ---------------------------------------------------------------------------
//
// Convex is a reactive database where queries and mutations are written as
// server-side TypeScript functions, not query strings. Clients invoke
// these functions by *name* over HTTP:
//
//   - **Named-function RPC.** `POST /api/query` (or `/api/mutation`) with
//     body `{path: "contentia:getFile", args: {...}, format: "json"}`. The
//     function name travels in the body under `path`, not the URL.
//
//   - **`{status, value | errorMessage}` envelope.** A successful call
//     answers HTTP 200 with `{status: "success", value: …}`. A function
//     that throws answers HTTP 560 with
//     `{status: "error", errorMessage, errorData?}`; `errorData` carries
//     the data of a thrown `ConvexError`.
//     Production deployments redact `errorMessage`, so only `errorData`
//     is reliable.
//
//   - **Queries and mutations.** Queries are pure reads; each mutation
//     runs as one transaction. Convex also has actions (side-effecting
//     calls); the repository does not use them.
//
//   - **Per-deployment URL.** Each Convex deployment has its own
//     hostname like `https://<deployment-slug>.convex.cloud`; the
//     deployment is the database.

const DEFAULT_FORMAT = 'json' as const;

/** Convex's status for "the function ran and threw" (`STATUS_CODE_UDF_FAILED` in `convex/browser`). */
const STATUS_CODE_UDF_FAILED = 560;

export interface ConvexAuth {
  /** JWT for an authenticated Convex deployment. */
  readonly accessToken?: string;
  /** Async hook — overrides `accessToken` when present. */
  readonly tokenProvider?: () => string | Promise<string>;
}

export interface ConvexDataSourceOptions {
  /**
   * Convex deployment URL — e.g. `https://my-app-name-123.convex.cloud`.
   * Trailing slash is stripped automatically.
   */
  readonly url: string;
  readonly auth?: ConvexAuth;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Convex response envelope — always one of these two shapes. */
export type ConvexResponse<T> =
  | { readonly status: 'success', readonly value: T, readonly logLines?: string[] }
  | {
    readonly status: 'error',
    readonly errorMessage: string,
    readonly errorData?: unknown,
    readonly logLines?: string[],
  };

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/**
 * Map a failed request that never reached a function. Missing keys come back as a `null` value, so
 * a 404 here means the deployment URL is wrong, never that a key is missing.
 */
const errorForResponse = (status: number, body: string, context: string): ContentiaError => {
  const detail = body ? `: ${body.slice(0, 200)}` : '';
  switch (status) {
    case 401:
      return new AuthenticationError(`Convex authentication failed for ${context}${detail}`);
    case 403:
      return new ForbiddenError(`Convex access denied for ${context}${detail}`);
    case 404:
      return new InternalError(`Convex endpoint not found for ${context}; check the deployment url`);
    case 429:
      return new TooManyRequestsError(`Convex rate-limited request for ${context}`);
  }
  if (status >= 500) return new ServiceUnavailableError(`Convex returned HTTP ${status} for ${context}`);
  return new InternalError(`Convex returned HTTP ${status} for ${context}${detail}`);
};

/**
 * Map a function error by the `code` of the `ConvexError` it threw: `{ code: 'entry_already_exists' }`,
 * `{ code: 'not_found' }` or `{ code: 'version_mismatch' }` (the Contentia error codes). The message is
 * never inspected: production redacts it, and words in it can't be trusted to mean anything. Any other
 * error, including one with no `errorData`, is `InternalError`.
 */
const errorForFunctionError = (errorData: unknown, message: string, context: string): ContentiaError => {
  const code = typeof errorData === 'object' && errorData !== null
    ? (errorData as { readonly code?: unknown }).code
    : undefined;
  const detail = `Convex function ${context} failed: ${message}`;
  switch (code) {
    case EntryAlreadyExistsError.CODE:
      return new EntryAlreadyExistsError(detail);
    case NotFoundError.CODE:
      return new NotFoundError(detail);
    case VersionMismatchError.CODE:
      return new VersionMismatchError(detail);
    default:
      return new InternalError(detail);
  }
};

/**
 * Talks the Convex HTTP RPC endpoint over `fetch`. Two methods:
 *
 *  - {@link query} — POST `/api/query` for pure reads. The function path
 *    (e.g. `contentia:getFile`) and args go in the JSON body.
 *
 *  - {@link mutation} — POST `/api/mutation` for transactional writes.
 *    Each mutation runs as one transaction.
 *
 * Both unwrap the `{status, value | errorMessage}` envelope automatically.
 * The "context" passed for error messages is the function path.
 */
export class ConvexDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: ConvexAuth;
  readonly url: string;

  constructor(options: ConvexDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via ConvexDataSourceOptions.fetch',
      );
    }
    if (!options.url) throw new InternalError('ConvexDataSource requires `url`');
    this.auth = options.auth ?? {};
    this.url = options.url.replace(/\/+$/, '');
  }

  /**
   * Invoke a Convex query by path — e.g. `query('contentia:getFile', {parent, name})`.
   * Returns the unwrapped `value` on success; maps Convex error envelopes to
   * typed Contentia errors.
   */
  async query<T = unknown>(
    path: string,
    args: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T>> {
    return this.invoke<T>('query', path, args);
  }

  /** Invoke a Convex mutation by path. Runs as one transaction. */
  async mutation<T = unknown>(
    path: string,
    args: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T>> {
    return this.invoke<T>('mutation', path, args);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private async invoke<T>(
    kind: 'query' | 'mutation',
    path: string,
    args: Record<string, unknown>,
  ): Promise<ContentiaResult<T>> {
    const endpoint = `${this.url}/api/${kind}`;
    let response: Response;
    try {
      response = await this.request('POST', endpoint, {
        path,
        args,
        format: DEFAULT_FORMAT,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Convex unreachable', { cause }));
    }
    if (!response.ok && response.status !== STATUS_CODE_UDF_FAILED) {
      return Result.fail(errorForResponse(response.status, await safeText(response), path));
    }
    let envelope: Partial<ConvexResponse<T>>;
    try {
      envelope = await response.json() as Partial<ConvexResponse<T>>;
    } catch (cause) {
      return Result.fail(new InternalError(`Convex returned an unreadable response for ${path}`, { cause }));
    }
    if (envelope.status === 'error') {
      return Result.fail(errorForFunctionError(envelope.errorData, String(envelope.errorMessage ?? ''), path));
    }
    if (envelope.status === 'success' && response.ok) return Result.succeed(envelope.value as T);
    return Result.fail(new InternalError(`Convex returned an unexpected response for ${path}`));
  }

  private async accessToken(): Promise<string | null> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.accessToken ?? null;
  }

  private async request(method: string, url: string, body: unknown): Promise<Response> {
    const token = await this.accessToken();
    return this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  }
}
