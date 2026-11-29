import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

// ---------------------------------------------------------------------------
// ClickHouse HTTP data source
// ---------------------------------------------------------------------------
//
// ClickHouse is a columnar OLAP database designed for high-throughput
// reads against append-mostly tables. The wire traits this data source
// deals with:
//
//   1. **NDJSON wire format.** Requesting `FORMAT JSONEachRow` returns
//      the result set as newline-delimited JSON, one row per line.
//      INSERTs accept the same format in the request body:
//      `INSERT ... FORMAT JSONEachRow\n{...}\n{...}\n`. The
//      {@link parseNdjson} / {@link serializeNdjson} helpers handle the
//      boundary.
//
//   2. **URL-as-query.** SQL travels in the request URL as
//      `?query=<urlencoded SQL>`, not the body. The body is reserved
//      for INSERT data, so one HTTP request can carry both a SQL
//      statement in the URL and inline NDJSON rows in the body.
//
//   3. **`ReplacingMergeTree(version)` upsert semantics.** Schemas
//      using this engine deduplicate rows on background merges, keeping
//      the row with the highest version per (ORDER BY) key. Writes are
//      effectively idempotent upserts: re-inserting the same path
//      with a newer version takes precedence on read with `FINAL`.
//
//   4. **`X-ClickHouse-*` auth headers.** `X-ClickHouse-User` /
//      `X-ClickHouse-Key` as an alternative to `Authorization: Basic ...`.

const DEFAULT_API_URL = 'http://localhost:8123';
const DEFAULT_DATABASE = 'default';

export interface ClickHouseAuth {
  /** HTTP Basic credentials — `Authorization: Basic …`. */
  readonly basic?: { username: string, password: string };
  /**
   * `X-ClickHouse-User` / `X-ClickHouse-Key` header pair — preferred by
   * ClickHouse Cloud / production deployments.
   */
  readonly headers?: { username: string, password: string };
  /** Async hook — overrides the static auth fields. */
  readonly headerProvider?: () => Record<string, string> | Promise<Record<string, string>>;
}

export interface ClickHouseDataSourceOptions {
  readonly auth?: ClickHouseAuth;
  /** Base URL — `http://host:8123` or `https://...clickhouse.cloud:8443`. */
  readonly url?: string;
  /** Database name; default `default`. */
  readonly database?: string;
  /**
   * ClickHouse settings sent with every statement, as URL parameters next
   * to `query`, e.g. `{ select_sequential_consistency: 1 }`.
   */
  readonly settings?: Readonly<Record<string, string | number>>;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  const detail = body ? `: ${body.slice(0, 200)}` : '';
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`ClickHouse authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`ClickHouse access denied for ${context}${detail}`));
    case 404:
      // Keys never travel in the URL. ClickHouse answers 404 for an unknown
      // endpoint, table, database or setting, none of which is a missing key.
      return Result.fail(
        new InternalError(
          `ClickHouse returned HTTP 404 for ${context}; check the URL, database and table name${detail}`,
        ),
      );
    case 429:
      return Result.fail(new TooManyRequestsError(`ClickHouse rate-limited request for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`ClickHouse returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`ClickHouse returned HTTP ${status} for ${context}${detail}`));
  }
};

// ---------------------------------------------------------------------------
// NDJSON helpers
// ---------------------------------------------------------------------------

/**
 * Parse a newline-delimited JSON response into an array of rows. Tolerates
 * trailing newlines and empty lines.
 */
export const parseNdjson = <T = unknown>(text: string): T[] => {
  const rows: T[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      const line = text.slice(start, i).trim();
      if (line.length > 0) rows.push(JSON.parse(line) as T);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) rows.push(JSON.parse(tail) as T);
  return rows;
};

/** Serialize an array of objects to newline-delimited JSON. */
export const serializeNdjson = (rows: ReadonlyArray<Record<string, unknown>>): string =>
  rows.map(r => JSON.stringify(r)).join('\n');

const PARAM_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
  '\0': '\\0',
};

/**
 * Write a value in ClickHouse's escaped text format, the format the server
 * parses `param_<name>` values from. `null` and `undefined` become `\N`.
 */
export const formatQueryParam = (value: unknown): string => {
  if (value === null || value === undefined) return '\\N';
  return String(value).replace(/[\\\t\n\r\0]/g, c => PARAM_ESCAPES[c]!);
};

// ---------------------------------------------------------------------------
// Data source
// ---------------------------------------------------------------------------

/**
 * Talks the ClickHouse HTTP API over `fetch`. Two primary methods:
 *
 *  - {@link query} — fire a SELECT (or DDL) statement; SQL goes in the
 *    `?query=` URL parameter, response comes back as NDJSON parsed
 *    into a JS array.
 *
 *  - {@link insertRows} — bulk-insert N rows in one HTTP request. SQL
 *    goes in `?query=INSERT INTO table FORMAT JSONEachRow`, body is
 *    the NDJSON payload.
 *
 * Both default to the `JSONEachRow` format. The `?database=…` query
 * parameter sets the active database for the statement.
 */
export class ClickHouseDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: ClickHouseAuth;
  private readonly apiUrl: string;
  private readonly settings: Readonly<Record<string, string | number>>;
  readonly database: string;

  constructor(options: ClickHouseDataSourceOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via ClickHouseDataSourceOptions.fetch',
      );
    }
    this.auth = options.auth ?? {};
    this.apiUrl = (options.url ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.database = options.database ?? DEFAULT_DATABASE;
    this.settings = options.settings ?? {};
    for (const name of Object.keys(this.settings)) {
      if (name === 'query' || name === 'database' || name.startsWith('param_')) {
        throw new InternalError(`ClickHouseDataSourceOptions.settings can't set "${name}"`);
      }
    }
  }

  /**
   * Fire a SELECT or DDL statement. Result format defaults to
   * `JSONEachRow` — returned rows are parsed via {@link parseNdjson}.
   *
   * Pass `params` to use ClickHouse's parameterised-query syntax
   * (`{paramName:Type}` placeholders). Each parameter is passed as a
   * `param_<name>=<value>` URL query parameter, written in the escaped
   * text format with {@link formatQueryParam}. ClickHouse coerces based
   * on the `Type` annotation in the SQL.
   */
  async query<T = Record<string, unknown>>(
    sql: string,
    params: Record<string, unknown> = {},
  ): Promise<ContentiaResult<T[]>> {
    // Default ClickHouse SELECT returns TabSeparated; we always want NDJSON.
    const sqlWithFormat = /\bFORMAT\b/i.test(sql) ? sql : `${sql} FORMAT JSONEachRow`;
    const url = this.buildUrl(sqlWithFormat, params);
    let response: Response;
    try {
      response = await this.request('POST', url, '');
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ClickHouse unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), sql.slice(0, 60));
    const body = await response.text();
    try {
      return Result.succeed(parseNdjson<T>(body));
    } catch (cause) {
      return Result.fail(
        new InternalError(
          `Failed to parse ClickHouse NDJSON response: ${(cause as Error).message}`,
          { cause },
        ),
      );
    }
  }

  /**
   * Bulk-insert N rows. The SQL `INSERT INTO table FORMAT JSONEachRow`
   * goes in the URL; the rows go in the body as NDJSON.
   */
  async insertRows(
    table: string,
    rows: ReadonlyArray<Record<string, unknown>>,
  ): Promise<ContentiaResult<void>> {
    if (rows.length === 0) return Result.succeed(undefined);
    const sql = `INSERT INTO ${table} FORMAT JSONEachRow`;
    const url = this.buildUrl(sql, {});
    const body = serializeNdjson(rows);
    let response: Response;
    try {
      response = await this.request('POST', url, body);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ClickHouse unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), table);
    return Result.succeed(undefined);
  }

  /** Fire a DELETE / ALTER / DDL statement that doesn't return rows. */
  async exec(sql: string, params: Record<string, unknown> = {}): Promise<ContentiaResult<void>> {
    const url = this.buildUrl(sql, params);
    let response: Response;
    try {
      response = await this.request('POST', url, '');
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('ClickHouse unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), sql.slice(0, 60));
    return Result.succeed(undefined);
  }

  // ───────────────────────── plumbing ─────────────────────────

  private buildUrl(sql: string, params: Record<string, unknown>): string {
    const url = new URL(this.apiUrl + '/');
    url.searchParams.set('database', this.database);
    for (const [name, value] of Object.entries(this.settings)) url.searchParams.set(name, String(value));
    url.searchParams.set('query', sql);
    // ClickHouse parameterised queries — `{name:Type}` placeholders in SQL
    // expect `param_<name>=<value>` URL params. The Type annotation lives
    // in the SQL itself, not the parameter binding.
    for (const [name, value] of Object.entries(params)) {
      url.searchParams.set(`param_${name}`, formatQueryParam(value));
    }
    return url.toString();
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.auth.headerProvider) return await this.auth.headerProvider();
    const out: Record<string, string> = {};
    if (this.auth.basic) {
      const { username, password } = this.auth.basic;
      out['Authorization'] = `Basic ${btoa(`${username}:${password}`)}`;
    }
    if (this.auth.headers) {
      out['X-ClickHouse-User'] = this.auth.headers.username;
      out['X-ClickHouse-Key'] = this.auth.headers.password;
    }
    return out;
  }

  private async request(method: string, url: string, body: string): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/x-ndjson, application/json, */*',
        'Content-Type': 'application/x-ndjson',
        ...auth,
      },
      body,
    });
  }
}
