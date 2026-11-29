import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

const DEFAULT_API_URL = 'https://api.cloudflare.com/client/v4';

/** Auth for the Cloudflare D1 REST API. */
export interface D1Auth {
  /** Bearer API token. Sent as `Authorization: Bearer …`. */
  readonly apiToken?: string;
  /** Async token provider — called before every request so refreshes are transparent. */
  readonly tokenProvider?: () => string | Promise<string>;
  /** Extra headers merged into every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Configuration for a {@link D1DataSource}. */
export interface D1DataSourceOptions {
  readonly auth: D1Auth;
  /** Cloudflare account id (visible in the dashboard URL). */
  readonly accountId: string;
  /** D1 database id (UUID). */
  readonly databaseId: string;
  /** Override the API base URL. Defaults to `https://api.cloudflare.com/client/v4`. */
  readonly apiUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** A single row from a D1 query — flat shape, column → value. */
export type D1Row = Record<string, unknown>;

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** SQLite reports a duplicate key as `UNIQUE constraint failed: …`; D1 passes that text on. */
const isUniqueViolation = (message: string): boolean => /UNIQUE constraint failed/i.test(message);

const messagesOf = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { errors?: Array<{ message?: string }> };
    return parsed.errors?.map(e => e.message).filter(Boolean).join('; ') ?? '';
  } catch {
    return '';
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  const messages = messagesOf(body);
  const detail = messages ? `: ${messages}` : '';
  if (isUniqueViolation(messages)) {
    return Result.fail(new EntryAlreadyExistsError(`Cloudflare D1 unique constraint failed for ${context}${detail}`));
  }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Cloudflare D1 authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Cloudflare D1 access denied for ${context}${detail}`));
    case 404:
      // Keys never travel in the URL, so a 404 means the account, database or
      // endpoint doesn't exist, not that a row is missing.
      return Result.fail(
        new InternalError(`Cloudflare D1 database or endpoint not found for ${context}${detail}; check the ids`),
      );
    case 429:
      return Result.fail(new TooManyRequestsError(`Cloudflare D1 rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Cloudflare D1 service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Cloudflare D1 returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Cloudflare D1 returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Talks the [Cloudflare D1 REST API](https://developers.cloudflare.com/d1/platform/client-api/)
 * over `fetch`. The API endpoint accepts a SQL string + positional parameter
 * array and returns a JSON envelope:
 * `{success, result: [{results, success, meta}]}`. This datasource
 * normalizes that surface into two methods:
 *
 * - `query(sql, params)` — returns the rows.
 * - `execute(sql, params)` — returns `{rowsAffected}`. Use for `INSERT` /
 *   `UPDATE` / `DELETE` / `CREATE TABLE`.
 * - `batch(statements)` — runs statements as one transaction, sent as the
 *   `{ batch: [{ sql, params }] }` body.
 *
 * Errors are mapped onto the Contentia error hierarchy. Cloudflare reports
 * SQL-level problems in `errors[]` (with `success: false`): a unique
 * constraint violation lands as `EntryAlreadyExistsError`, anything else as
 * `InternalError` carrying the upstream message.
 */
export class D1DataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: D1Auth;
  private readonly apiUrl: string;
  private readonly accountId: string;
  private readonly databaseId: string;

  constructor(options: D1DataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via D1DataSourceOptions.fetch');
    }
    if (!options.auth.apiToken && !options.auth.tokenProvider) {
      throw new InternalError('D1DataSource requires `auth.apiToken` or `auth.tokenProvider`');
    }
    this.auth = options.auth;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.accountId = options.accountId;
    this.databaseId = options.databaseId;
  }

  private async accessToken(): Promise<string> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.apiToken as string;
  }

  private endpointUrl(): string {
    return `${this.apiUrl}/accounts/${encodeURIComponent(this.accountId)}/d1/database/${
      encodeURIComponent(this.databaseId)
    }/query`;
  }

  /** POST one `/query` body; returns one entry per statement. */
  private async post(body: unknown, context: string): Promise<
    ContentiaResult<
      Array<{
        results: D1Row[],
        rowsAffected: number,
      }>
    >
  > {
    const token = await this.accessToken();
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(this.auth.headers ?? {}),
        },
        body: JSON.stringify(body),
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Cloudflare D1 unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);

    let data: {
      success: boolean,
      errors?: Array<{ message?: string }>,
      result?: Array<{
        success?: boolean,
        results?: D1Row[],
        meta?: { rows_written?: number, changes?: number },
      }>,
    };
    try {
      data = (await response.json()) as typeof data;
    } catch (cause) {
      return Result.fail(new InternalError('Cloudflare D1 returned an unreadable response', { cause }));
    }
    if (!data.success) {
      const message = data.errors?.map(e => e.message).filter(Boolean).join('; ') || 'unknown D1 error';
      if (isUniqueViolation(message)) {
        return Result.fail(new EntryAlreadyExistsError(`Cloudflare D1 unique constraint failed: ${message}`));
      }
      return Result.fail(new InternalError(`Cloudflare D1 query failed: ${message}`));
    }
    return Result.succeed((data.result ?? []).map(entry => ({
      results: entry.results ?? [],
      rowsAffected: entry.meta?.changes ?? entry.meta?.rows_written ?? 0,
    })));
  }

  private async request(sql: string, params: ReadonlyArray<unknown>): Promise<
    ContentiaResult<{
      results: D1Row[],
      rowsAffected: number,
    }>
  > {
    const out = await this.post({ sql, params }, sql.slice(0, 80));
    if (Result.isFailure(out)) return Result.fail(out.failure);
    return Result.succeed(out.success[0] ?? { results: [], rowsAffected: 0 });
  }

  /**
   * Run statements as one D1 batch: one request, one SQL transaction. When a
   * statement fails, D1 rolls back the whole batch and this fails with that
   * statement's error. Returns each statement's rows, in order.
   */
  async batch<T extends D1Row = D1Row>(
    statements: ReadonlyArray<{ sql: string, params?: ReadonlyArray<unknown> }>,
  ): Promise<ContentiaResult<T[][]>> {
    if (statements.length === 0) return Result.succeed([]);
    const out = await this.post(
      { batch: statements.map(s => ({ sql: s.sql, params: s.params ?? [] })) },
      `batch of ${statements.length}: ${statements[0]!.sql.slice(0, 60)}`,
    );
    if (Result.isFailure(out)) return Result.fail(out.failure);
    if (out.success.length !== statements.length) {
      return Result.fail(
        new InternalError(
          `Cloudflare D1 returned ${out.success.length} results for a batch of ${statements.length} statements`,
        ),
      );
    }
    return Result.succeed(out.success.map(entry => entry.results as T[]));
  }

  /** Run a query and return the rows. */
  async query<T extends D1Row = D1Row>(
    sql: string,
    params: ReadonlyArray<unknown> = [],
  ): Promise<ContentiaResult<T[]>> {
    const out = await this.request(sql, params);
    if (Result.isFailure(out)) return Result.fail(out.failure);
    return Result.succeed(out.success.results as T[]);
  }

  /** Run a statement and return the number of rows changed. */
  async execute(sql: string, params: ReadonlyArray<unknown> = []): Promise<ContentiaResult<{ rowsAffected: number }>> {
    const out = await this.request(sql, params);
    if (Result.isFailure(out)) return Result.fail(out.failure);
    return Result.succeed({ rowsAffected: out.success.rowsAffected });
  }
}
