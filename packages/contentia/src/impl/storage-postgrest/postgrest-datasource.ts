import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ConflictError,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

/** Auth for Supabase's PostgREST endpoint. Both `apikey` and `Authorization: Bearer` are required. */
export interface PostgrestAuth {
  /** Anon or service role key — sent in both `apikey` and `Authorization` headers. */
  readonly anonKey?: string;
  /** Async token provider — called before every request. */
  readonly tokenProvider?: () => string | Promise<string>;
  /**
   * Optional separate Bearer token (user JWT). When provided, replaces the
   * `Authorization` header while `apikey` continues to carry `anonKey`.
   * That's how RLS-respecting user-scoped reads usually work.
   */
  readonly userJwt?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Configuration for a {@link PostgrestDataSource}. */
export interface PostgrestDataSourceOptions {
  /** PostgREST endpoint — typically `https://<project-ref>.supabase.co/rest/v1`. */
  readonly url: string;
  /** Table name (case-sensitive — must match Supabase Studio exactly). */
  readonly tableName: string;
  readonly auth: PostgrestAuth;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
  /** Optional schema name. Sent via `Accept-Profile` / `Content-Profile` headers. Defaults to `public`. */
  readonly schema?: string;
}

/** A row returned by PostgREST — flat field-name to value map. */
export type PostgrestRow = Record<string, unknown>;

/** A comparison operator with a single operand. */
export type PostgrestOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike';

/**
 * One filter condition. The data source quotes values where PostgREST needs
 * it, so pass them raw.
 */
export type PostgrestFilter =
  | { readonly column: string, readonly operator: PostgrestOperator, readonly value: string }
  | { readonly column: string, readonly operator: 'in', readonly values: readonly string[] };

/** Options for {@link PostgrestDataSource.list} and {@link PostgrestDataSource.listAll}. */
export interface PostgrestListOptions {
  /** Conditions joined with `OR`, sent as one `or` parameter and combined with `filters` by `AND`. */
  readonly or?: readonly PostgrestFilter[];
  /** Columns to return, sent as `select`. Default: all columns. */
  readonly select?: readonly string[];
  /** Sent as `order`, e.g. `Path.asc`. */
  readonly order?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/** Options for {@link PostgrestDataSource.insert}. */
export interface PostgrestInsertOptions {
  /**
   * Skip rows that collide with an existing row on the unique constraint over
   * these columns (`on_conflict` with `Prefer: resolution=ignore-duplicates`,
   * Postgres' `ON CONFLICT (…) DO NOTHING`). Skipped rows are not returned.
   */
  readonly ignoreDuplicatesOn?: readonly string[];
}

/** Rows requested per page by {@link PostgrestDataSource.listAll}. Supabase's default "Max rows" is 1000. */
const PAGE_SIZE = 1000;

/**
 * Quote a value for use inside `in.(…)` or an `or=(…)` group: wrap it in
 * double quotes and backslash-escape `"` and `\`. PostgREST needs this for
 * any value containing one of its reserved characters (`,`, `.`, `:`, `*`,
 * `(`, `)`); quoting every value is always safe there.
 *
 * Don't quote the value of a top-level filter such as `Name=eq.<value>`:
 * PostgREST reads everything after the operator as the value, quotes
 * included.
 *
 * Exported for callers building their own filters.
 */
export const quotePostgrestValue = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&')}"`;

/** `column=in.(…)` / `column.eq.value` operand, quoted for a list or logic group. */
const listOperand = (values: readonly string[]): string => `(${values.map(quotePostgrestValue).join(',')})`;

/** Render a filter as a top-level query parameter value (`eq.raw`, `in.("a","b")`). */
const topLevelFilterValue = (filter: PostgrestFilter): string =>
  filter.operator === 'in' ? `in.${listOperand(filter.values)}` : `${filter.operator}.${filter.value}`;

/** Render a filter as one condition inside an `or=(…)` group (`Name.eq."raw"`). */
const logicCondition = (filter: PostgrestFilter): string =>
  filter.operator === 'in'
    ? `${filter.column}.in.${listOperand(filter.values)}`
    : `${filter.column}.${filter.operator}.${quotePostgrestValue(filter.value)}`;

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  let pgCode: string | undefined;
  try {
    const parsed = JSON.parse(body) as { message?: string, code?: string };
    if (parsed.message) detail = `: ${parsed.message}`;
    if (typeof parsed.code === 'string') pgCode = parsed.code;
  } catch { /* not JSON */ }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`PostgREST authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`PostgREST access denied for ${context}${detail}`));
    case 404:
      // The key is never in the URL: a 404 means the table or endpoint is
      // missing (42P01, PGRST125, PGRST205), not the row.
      return Result.fail(
        new InternalError(`PostgREST table or endpoint not found for ${context}; check url and tableName${detail}`),
      );
    case 409:
      // PostgREST answers 409 for exactly two Postgres errors: 23505
      // unique_violation and 23503 foreign_key_violation.
      if (pgCode === '23505') {
        return Result.fail(new EntryAlreadyExistsError(`PostgREST unique constraint failed for ${context}${detail}`));
      }
      if (pgCode === '23503') {
        return Result.fail(new ConflictError(`PostgREST foreign key violation for ${context}${detail}`));
      }
      return Result.fail(new ConflictError(`PostgREST conflict for ${context}${detail}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`PostgREST rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`PostgREST service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`PostgREST returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`PostgREST returned HTTP ${status} for ${context}${detail}`));
  }
};

const readRows = async <F>(response: Response, context: string): Promise<ContentiaResult<F[]>> => {
  const text = await safeText(response);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return Result.fail(new InternalError(`PostgREST returned a non-JSON body for ${context}`, { cause }));
  }
  if (!Array.isArray(parsed)) {
    return Result.fail(new InternalError(`PostgREST returned a non-array body for ${context}`));
  }
  return Result.succeed(parsed as F[]);
};

/** The total from a `Content-Range: 0-24/3573` header; `undefined` when absent or `*`. */
const totalFromContentRange = (header: string | null): number | undefined => {
  const match = header?.match(/\/(\d+)$/);
  return match ? Number(match[1]) : undefined;
};

/**
 * Talks the [PostgREST API](https://docs.postgrest.org/en/stable/) over
 * `fetch`. Supabase exposes PostgREST automatically on every project, so
 * this is the same data source that hits a self-hosted PostgREST instance —
 * the only Supabase-specific knob is the `apikey` header.
 *
 * Filters are `{column, operator, value}` conditions sent as PostgREST's
 * operator-suffix query parameters:
 *
 *     ?Parent=eq.notes                          column equals
 *     ?Path=in.("a","b","c")                    column IN (list)
 *     ?or=(Name.eq."a.md",Name.eq."a.json")     logical OR
 *     ?Path=eq.foo&Type=eq.folder               implicit AND
 *
 * Values inside `in.(…)` and `or=(…)` are quoted with {@link quotePostgrestValue}.
 *
 * No method rejects: every failure, including a network error or an
 * unparseable body, comes back as a failed `ContentiaResult`.
 */
export class PostgrestDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: PostgrestAuth;
  private readonly url: string;
  private readonly tableName: string;
  private readonly schema: string;

  constructor(options: PostgrestDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via PostgrestDataSourceOptions.fetch');
    }
    if (!options.auth.anonKey && !options.auth.tokenProvider) {
      throw new InternalError('PostgrestDataSource requires `auth.anonKey` or `auth.tokenProvider`');
    }
    this.auth = options.auth;
    this.url = options.url.replace(/\/+$/, '');
    this.tableName = options.tableName;
    this.schema = options.schema ?? 'public';
  }

  private tableUrl(
    filters: readonly PostgrestFilter[],
    options: PostgrestListOptions & { onConflict?: readonly string[] } = {},
  ): URL {
    const url = new URL(`${this.url}/${encodeURIComponent(this.tableName)}`);
    for (const f of filters) url.searchParams.append(f.column, topLevelFilterValue(f));
    if (options.or && options.or.length > 0) {
      url.searchParams.append('or', `(${options.or.map(logicCondition).join(',')})`);
    }
    if (options.select) url.searchParams.append('select', options.select.join(','));
    if (options.order) url.searchParams.append('order', options.order);
    if (options.limit !== undefined) url.searchParams.append('limit', String(options.limit));
    if (options.offset !== undefined) url.searchParams.append('offset', String(options.offset));
    if (options.onConflict) url.searchParams.append('on_conflict', options.onConflict.join(','));
    return url;
  }

  private async request(
    method: string,
    url: URL,
    context: string,
    init?: { body?: unknown, headers?: Record<string, string>, passStatus?: number },
  ): Promise<ContentiaResult<Response>> {
    let apikey: string;
    try {
      apikey = this.auth.tokenProvider ? await this.auth.tokenProvider() : this.auth.anonKey as string;
    } catch (cause) {
      return Result.fail(new AuthenticationError(`PostgREST token provider failed for ${context}`, { cause }));
    }
    const bearer = this.auth.userJwt ?? apikey;
    const headers: Record<string, string> = {
      apikey,
      Authorization: `Bearer ${bearer}`,
      'Accept-Profile': this.schema,
      'Content-Profile': this.schema,
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(this.auth.headers ?? {}),
      ...(init?.headers ?? {}),
    };
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('PostgREST unreachable', { cause }));
    }
    if (!response.ok && response.status !== init?.passStatus) {
      return errorForResponse(response.status, await safeText(response), context);
    }
    return Result.succeed(response);
  }

  /**
   * One `GET` against the configured table. The server's row cap
   * (`db-max-rows`, Supabase's "Max rows") can return fewer rows than asked
   * for; use {@link listAll} to read every matching row.
   */
  async list<F extends PostgrestRow = PostgrestRow>(
    filters: readonly PostgrestFilter[],
    options: PostgrestListOptions = {},
  ): Promise<ContentiaResult<F[]>> {
    const response = await this.request('GET', this.tableUrl(filters, options), 'list');
    if (Result.isFailure(response)) return Result.fail(response.failure);
    return readRows<F>(response.success, 'list');
  }

  /**
   * Every row matching `filters`, read in pages with `limit`/`offset` and
   * `Prefer: count=exact`. It keeps going until it has read the total from
   * `Content-Range`, so a server row cap smaller than the page size doesn't
   * cut the result short. `options.order` should name a unique column so
   * pages don't overlap; `limit` and `offset` are ignored.
   */
  async listAll<F extends PostgrestRow = PostgrestRow>(
    filters: readonly PostgrestFilter[],
    options: Omit<PostgrestListOptions, 'limit' | 'offset'> = {},
  ): Promise<ContentiaResult<F[]>> {
    const out: F[] = [];
    for (;;) {
      const url = this.tableUrl(filters, { ...options, limit: PAGE_SIZE, offset: out.length });
      const response = await this.request('GET', url, 'list', {
        headers: { Prefer: 'count=exact' },
        passStatus: out.length > 0 ? 416 : undefined,
      });
      if (Result.isFailure(response)) return Result.fail(response.failure);
      // 416: the offset is past the total because rows went away between pages.
      if (response.success.status === 416) return Result.succeed(out);
      const rows = await readRows<F>(response.success, 'list');
      if (Result.isFailure(rows)) return Result.fail(rows.failure);
      out.push(...rows.success);
      const total = totalFromContentRange(response.success.headers.get('Content-Range'));
      if (rows.success.length === 0 || (total !== undefined && out.length >= total)) return Result.succeed(out);
    }
  }

  /**
   * Insert rows in one `POST`, which PostgREST runs as one `INSERT`
   * statement: every row is inserted or none is. Sent with
   * `Prefer: return=representation`; returns the inserted rows. Every row
   * must have the same keys.
   */
  async insert<F extends PostgrestRow>(
    rows: ReadonlyArray<F>,
    options: PostgrestInsertOptions = {},
  ): Promise<ContentiaResult<F[]>> {
    const ignore = options.ignoreDuplicatesOn;
    const response = await this.request('POST', this.tableUrl([], { onConflict: ignore }), 'insert', {
      body: rows,
      headers: { Prefer: ignore ? 'return=representation, resolution=ignore-duplicates' : 'return=representation' },
    });
    if (Result.isFailure(response)) return Result.fail(response.failure);
    return readRows<F>(response.success, 'insert');
  }

  /**
   * Patch rows matching `filters` with `Prefer: return=representation`;
   * returns the rows that were updated. Row-level security skips rows
   * silently, so an empty result doesn't mean the rows don't exist.
   */
  async update<F extends PostgrestRow>(
    filters: readonly PostgrestFilter[],
    patch: Partial<F>,
  ): Promise<ContentiaResult<F[]>> {
    const response = await this.request('PATCH', this.tableUrl(filters), 'update', {
      body: patch,
      headers: { Prefer: 'return=representation' },
    });
    if (Result.isFailure(response)) return Result.fail(response.failure);
    return readRows<F>(response.success, 'update');
  }

  /**
   * Delete rows matching `filters` with `Prefer: return=representation`;
   * returns the rows that were deleted. Row-level security skips rows
   * silently, so a row missing from the result may still exist.
   */
  async delete<F extends PostgrestRow>(filters: readonly PostgrestFilter[]): Promise<ContentiaResult<F[]>> {
    const response = await this.request('DELETE', this.tableUrl(filters), 'delete', {
      headers: { Prefer: 'return=representation' },
    });
    if (Result.isFailure(response)) return Result.fail(response.failure);
    return readRows<F>(response.success, 'delete');
  }
}
