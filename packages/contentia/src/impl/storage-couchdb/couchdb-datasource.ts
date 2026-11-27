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

/**
 * Authentication shapes CouchDB / Cloudant accept. The vast majority of
 * deployments use HTTP Basic over TLS (admin party is increasingly rare);
 * Cloudant also accepts an IAM API key.
 */
export interface CouchDbAuth {
  /** HTTP Basic `username` / `password`. */
  readonly basic?: { username: string, password: string };
  /** Cookie produced by `POST /_session`. Refresh externally; this layer does not. */
  readonly cookie?: string;
  /** Generic `Authorization` header — useful for Cloudant IAM (`Bearer <token>`). */
  readonly authorizationHeader?: string;
  /** Async hook — overrides every above field when present. */
  readonly headerProvider?: () => Record<string, string> | Promise<Record<string, string>>;
}

export interface CouchDbDataSourceOptions {
  readonly auth: CouchDbAuth;
  /** Base URL with the database name, e.g. `https://example.com/cms`. */
  readonly url: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Subset of the CouchDB document shape we read. */
export interface CouchDbDoc {
  readonly _id: string;
  readonly _rev: string;
  readonly _deleted?: boolean;
}

/** Storage row shape — what we *write* into CouchDB. */
export interface StorageDoc extends CouchDbDoc {
  readonly type: 'file' | 'folder';
  readonly parent: string;
  readonly name: string;
  readonly extension?: string;
  readonly content?: string;
}

/** A document to write: `_rev` is the revision being replaced, absent for a new document. */
export type StorageDocWrite = Omit<StorageDoc, '_rev'> & { readonly _rev?: string };

/** One entry in a `POST /_bulk_docs` response — per-doc success or conflict. */
export interface BulkDocsResultEntry {
  readonly id: string;
  readonly rev?: string;
  readonly ok?: boolean;
  readonly error?: string;
  readonly reason?: string;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** The parsed JSON body, or an `InternalError` when it isn't JSON. */
const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed(await response.json() as T);
  } catch (cause) {
    return Result.fail(new InternalError(`CouchDB returned a body that isn't JSON for ${context}`, { cause }));
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  try {
    const parsed = JSON.parse(body) as { error?: string, reason?: string };
    if (parsed.reason) detail = `: ${parsed.error ?? ''} ${parsed.reason}`.trim();
  } catch { /* not JSON */ }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`CouchDB authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`CouchDB access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`CouchDB resource not found: ${context}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`CouchDB rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`CouchDB service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`CouchDB returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`CouchDB returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Error for a database-level request (`_find`, `_bulk_docs`). A 404 there
 * means the database itself is missing, which is a configuration problem,
 * not a missing key.
 */
const errorForDatabaseResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> =>
  status === 404
    ? Result.fail(new InternalError(`CouchDB database not found for ${context}; check the data source \`url\``))
    : errorForResponse(status, body, context);

/**
 * The error for a failed `_bulk_docs` entry. `conflict` means the document
 * isn't at the `_rev` the entry carried (or exists, for an entry without one).
 */
export const errorForBulkEntry = (entry: BulkDocsResultEntry): ContentiaError => {
  const detail = `${entry.id}: ${entry.reason ?? entry.error}`;
  switch (entry.error) {
    case 'conflict':
      return new VersionMismatchError(`CouchDB document conflict for ${detail}`);
    case 'forbidden':
      return new ForbiddenError(`CouchDB refused the write for ${detail}`);
    case 'unauthorized':
      return new AuthenticationError(`CouchDB refused the write for ${detail}`);
    default:
      return new InternalError(`CouchDB write failed for ${detail}`);
  }
};

/**
 * Talks the [Apache CouchDB](https://docs.couchdb.org/) HTTP API over `fetch`.
 *
 * Five endpoints carry the work:
 *
 * - `HEAD /db/{id}` — existence probe; the document's `_rev` is returned as
 *   the `ETag` header (with quotes).
 * - `GET /db/{id}` — full document fetch.
 * - `PUT /db/{id}` (body must include `_rev` on updates) — write one document.
 *   CouchDB returns **409 Conflict** when the id already exists (no `_rev`)
 *   or the `_rev` is not the current one; `put` maps those to
 *   `EntryAlreadyExistsError` and `VersionMismatchError`.
 * - `POST /db/_find` body `{selector: {...}}` — Mango query, the JSON-based
 *   query DSL CouchDB ships since 2.0. Used for child listings and
 *   extension-free key resolution.
 * - `POST /db/_bulk_docs` body `{docs: [...]}` — multi-document
 *   write/delete. Returns one result entry per submitted doc; conflicts
 *   are reported per-doc rather than failing the whole batch.
 *
 * When every key is a file, `removeAtoms(N)` is two round-trips: one
 * `POST /_find` to resolve every key's `_rev`, then one `POST /_bulk_docs`
 * with all `_deleted: true` markers.
 */
export class CouchDbDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: CouchDbAuth;
  private readonly baseUrl: string;

  constructor(options: CouchDbDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via CouchDbDataSourceOptions.fetch',
      );
    }
    if (
      !options.auth.basic
      && !options.auth.cookie
      && !options.auth.authorizationHeader
      && !options.auth.headerProvider
    ) {
      throw new InternalError(
        'CouchDbDataSource requires at least one of `auth.basic`, `auth.cookie`, `auth.authorizationHeader`, or `auth.headerProvider`',
      );
    }
    this.auth = options.auth;
    this.baseUrl = options.url.replace(/\/+$/, '');
  }

  // ───────────────────────── public ops ─────────────────────────

  /** `HEAD /db/{id}` → revision or `null` on 404. */
  async head(id: string): Promise<ContentiaResult<string | null>> {
    let response: Response;
    try {
      response = await this.request('HEAD', this.docUrl(id));
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('CouchDB unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, '', id);
    const etag = response.headers.get('etag');
    if (!etag) return Result.fail(new InternalError(`CouchDB answered HEAD ${id} without an ETag`));
    return Result.succeed(etag.replace(/^"|"$/g, ''));
  }

  /** `GET /db/{id}` → the document. */
  async get<T extends CouchDbDoc>(id: string): Promise<ContentiaResult<T | null>> {
    let response: Response;
    try {
      response = await this.request('GET', this.docUrl(id));
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('CouchDB unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), id);
    return readJson<T>(response, id);
  }

  /**
   * `PUT /db/{id}`. Without `_rev` it creates the document, and a 409 means
   * the id is taken (`EntryAlreadyExistsError`). With `_rev` it replaces that
   * revision, and a 409 means the document has moved on (`VersionMismatchError`).
   */
  async put(doc: StorageDocWrite): Promise<ContentiaResult<{ id: string, rev: string }>> {
    let response: Response;
    try {
      response = await this.request('PUT', this.docUrl(doc._id), {
        body: JSON.stringify(doc),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('CouchDB unreachable', { cause }));
    }
    if (response.status === 409) {
      return Result.fail(
        doc._rev === undefined
          ? new EntryAlreadyExistsError(`CouchDB document already exists: ${doc._id}`)
          : new VersionMismatchError(`CouchDB document ${doc._id} is no longer at revision ${doc._rev}`),
      );
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), doc._id);
    const body = await readJson<{ id: string, rev: string }>(response, doc._id);
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed({ id: body.success.id, rev: body.success.rev });
  }

  /**
   * `POST /db/_find` — Mango query. The selector and any sort / limit
   * fields are passed through verbatim. CouchDB supports a rich subset of
   * MongoDB-style operators (`$eq`, `$gt`, `$regex`, `$and`, `$or`, etc.);
   * the repository only uses the simple equality forms.
   */
  async find<T extends CouchDbDoc>(
    query: {
      selector: Record<string, unknown>,
      limit?: number,
      fields?: string[],
      sort?: Array<Record<string, 'asc' | 'desc'>>,
    },
  ): Promise<ContentiaResult<T[]>> {
    let response: Response;
    try {
      response = await this.request('POST', `${this.baseUrl}/_find`, {
        body: JSON.stringify(query),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('CouchDB unreachable', { cause }));
    }
    if (!response.ok) return errorForDatabaseResponse(response.status, await safeText(response), '_find');
    const body = await readJson<{ docs: T[] }>(response, '_find');
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed(body.success.docs);
  }

  /**
   * `POST /db/_bulk_docs` — multi-document write. Pass `_deleted: true`
   * on a doc (with its current `_rev`) to delete it.
   *
   * The response is per-doc — one entry can succeed while
   * another reports `error: 'conflict'`. Callers must inspect the result
   * array (see {@link errorForBulkEntry}), not just the HTTP status.
   */
  async bulkDocs(
    docs: Array<Partial<StorageDoc> & { _id: string, _rev?: string, _deleted?: boolean }>,
  ): Promise<ContentiaResult<BulkDocsResultEntry[]>> {
    let response: Response;
    try {
      response = await this.request('POST', `${this.baseUrl}/_bulk_docs`, {
        body: JSON.stringify({ docs }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('CouchDB unreachable', { cause }));
    }
    if (!response.ok) return errorForDatabaseResponse(response.status, await safeText(response), '_bulk_docs');
    return readJson<BulkDocsResultEntry[]>(response, '_bulk_docs');
  }

  // ───────────────────────── plumbing ─────────────────────────

  private docUrl(id: string): string {
    // Encode the whole id. CouchDB reads a raw `/` as `/{doc}/{attachment}`,
    // so the key `notes/hello.md` has to travel as `notes%2Fhello.md`.
    return `${this.baseUrl}/${encodeURIComponent(id)}`;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.auth.headerProvider) return await this.auth.headerProvider();
    const out: Record<string, string> = {};
    if (this.auth.basic) {
      const { username, password } = this.auth.basic;
      // Use a manual base64 — `btoa` is available in all target runtimes but
      // chokes on non-ASCII; usernames in CouchDB are ASCII in practice.
      const encoded = btoa(`${username}:${password}`);
      out['Authorization'] = `Basic ${encoded}`;
    }
    if (this.auth.cookie) out['Cookie'] = this.auth.cookie;
    if (this.auth.authorizationHeader) out['Authorization'] = this.auth.authorizationHeader;
    return out;
  }

  private async request(
    method: string,
    url: string,
    init?: { body?: BodyInit, headers?: Record<string, string> },
  ): Promise<Response> {
    const auth = await this.authHeaders();
    return this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...auth,
        ...(init?.headers ?? {}),
      },
      body: init?.body,
    });
  }
}
