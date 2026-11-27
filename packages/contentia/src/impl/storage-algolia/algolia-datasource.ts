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

/** Auth for the Algolia REST API. */
export interface AlgoliaAuth {
  /** Algolia Application ID. */
  readonly applicationId: string;
  /** API key. Use an admin/write key for read+write; use a search-only key for read-only repositories. */
  readonly apiKey: string;
  /** Extra headers merged into every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Configuration for an {@link AlgoliaDataSource}. */
export interface AlgoliaDataSourceOptions {
  readonly auth: AlgoliaAuth;
  readonly indexName: string;
  /** Override the API base URL (defaults to `https://<applicationId>-dsn.algolia.net`). */
  readonly apiUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
  /** How long {@link AlgoliaDataSource.waitTask} waits for a task to publish, in ms. Default 30s. */
  readonly taskTimeoutMs?: number;
  /** Delay between task status polls, in ms. Default 200ms. */
  readonly taskPollIntervalMs?: number;
}

// --- Reserved attributes on every record this repository writes -----------
// Underscore-prefixed names keep them out of the user's content namespace.
export const TYPE_ATTR = '_type';
export const PARENT_ATTR = '_parent';
export const EXTENSION_ATTR = '_extension';
export const CONTENT_ATTR = '_content';
/** A fresh random token on every write of a file record; reported as `metadata.revisionId`. */
export const REVISION_ATTR = '_revision';

/**
 * The `_parent` value of records at the root. Algolia can't filter on an
 * empty string, so the root gets a value no trimmed folder path can take.
 */
export const ROOT_PARENT = '/';

/** Records per browse page; Algolia's maximum. */
const BROWSE_PAGE_SIZE = 1000;

/** Shape of a record as written to and read from Algolia. */
export interface AlgoliaRecord {
  readonly objectID: string;
  readonly [TYPE_ATTR]: 'file' | 'folder';
  readonly [PARENT_ATTR]: string;
  readonly [EXTENSION_ATTR]?: string;
  /**
   * Serialized object content. Stored as a top-level attribute so it lands in
   * Algolia's inverted index alongside the record metadata.
   */
  readonly [CONTENT_ATTR]?: string;
  readonly [REVISION_ATTR]?: string;
  readonly _createdAt?: string;
  readonly _updatedAt?: string;
  readonly [key: string]: unknown;
}

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** Parse a JSON response body; a body that isn't JSON comes back as an `InternalError`. */
const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed(await response.json() as T);
  } catch (cause) {
    return Result.fail(new InternalError(`Algolia returned a response that is not JSON for ${context}`, { cause }));
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  const detail = body && body.length > 0 ? `: ${body.slice(0, 200)}` : '';
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Algolia authentication failed for ${context}`));
    case 403:
      return Result.fail(new ForbiddenError(`Algolia access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`Algolia resource not found: ${context}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Algolia rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Algolia service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Algolia returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Algolia returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Talks the [Algolia REST API](https://www.algolia.com/doc/rest-api/search/) over
 * `fetch`. Stateless; the application id + API key are sent in two headers
 * on every request.
 *
 * The datasource speaks Algolia's record/index vocabulary directly — the
 * repository above maps Contentia storage keys onto it.
 */
export class AlgoliaDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly apiUrl: string;
  private readonly indexName: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly taskTimeoutMs: number;
  private readonly taskPollIntervalMs: number;

  constructor(options: AlgoliaDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via AlgoliaDataSourceOptions.fetch');
    }
    this.apiUrl = (options.apiUrl ?? `https://${options.auth.applicationId}-dsn.algolia.net`).replace(/\/+$/, '');
    this.indexName = options.indexName;
    this.headers = {
      'X-Algolia-Application-Id': options.auth.applicationId,
      'X-Algolia-API-Key': options.auth.apiKey,
      'Content-Type': 'application/json',
      ...(options.auth.headers ?? {}),
    };
    this.taskTimeoutMs = options.taskTimeoutMs ?? 30_000;
    this.taskPollIntervalMs = options.taskPollIntervalMs ?? 200;
  }

  /** Index name exposed for diagnostics. */
  get index(): string {
    return this.indexName;
  }

  private indexPath(rest: string): string {
    return `${this.apiUrl}/1/indexes/${encodeURIComponent(this.indexName)}${rest}`;
  }

  private async request(
    method: string,
    url: string,
    init?: { body?: unknown },
  ): Promise<Response> {
    return this.fetchImpl(url, {
      method,
      headers: this.headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  /** GET a record by `objectID`. `null` on 404. */
  async getRecord(objectID: string): Promise<ContentiaResult<AlgoliaRecord | null>> {
    let response: Response;
    try {
      response = await this.request('GET', this.indexPath(`/${encodeURIComponent(objectID)}`));
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), objectID);
    return readJson<AlgoliaRecord>(response, objectID);
  }

  /**
   * PUT a single record. Algolia writes are upserts — the same call creates
   * or replaces. Returns the server-assigned `objectID` and `taskID`; the
   * write is visible to reads once {@link waitTask} resolves for that task.
   */
  async putRecord(record: AlgoliaRecord): Promise<ContentiaResult<{ objectID: string, taskID: number }>> {
    let response: Response;
    try {
      response = await this.request('PUT', this.indexPath(`/${encodeURIComponent(record.objectID)}`), {
        body: record,
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), record.objectID);
    return readJson<{ objectID: string, taskID: number }>(response, record.objectID);
  }

  /**
   * Poll `GET /1/indexes/<indexName>/task/<taskID>` until Algolia reports
   * `{"status":"published"}`, confirming the write is visible to subsequent
   * reads. Fails with `ServiceUnavailableError` after `taskTimeoutMs`.
   */
  async waitTask(taskID: number): Promise<ContentiaResult<void>> {
    const url = `${this.apiUrl}/1/indexes/${encodeURIComponent(this.indexName)}/task/${taskID}`;
    const start = Date.now();
    while (Date.now() - start < this.taskTimeoutMs) {
      let response: Response;
      try {
        response = await this.request('GET', url);
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
      }
      if (!response.ok) {
        return errorForResponse(response.status, await safeText(response), `task/${taskID}`);
      }
      const data = await readJson<{ status: string }>(response, `task/${taskID}`);
      if (Result.isFailure(data)) return Result.fail(data.failure);
      if (data.success.status === 'published') return Result.succeed(undefined);
      await new Promise<void>(resolve => setTimeout(resolve, this.taskPollIntervalMs));
    }
    return Result.fail(new ServiceUnavailableError(`Algolia task ${taskID} did not publish in time`));
  }

  /**
   * DELETE a record. Returns the deletion's `taskID`, or `null` when Algolia
   * answers 404 (the record is already gone, so there is nothing to wait for).
   */
  async deleteRecord(objectID: string): Promise<ContentiaResult<number | null>> {
    let response: Response;
    try {
      response = await this.request('DELETE', this.indexPath(`/${encodeURIComponent(objectID)}`));
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), objectID);
    const body = await readJson<{ taskID: number }>(response, objectID);
    if (Result.isFailure(body)) return Result.fail(body.failure);
    return Result.succeed(body.success.taskID);
  }

  /**
   * Every record whose `_parent` is exactly `parent`, read with
   * `POST /1/indexes/<indexName>/browse` and its cursor until the last page.
   * Browse isn't capped by `paginationLimitedTo` the way search is. Facet
   * filters match case-insensitively, so the hits are narrowed to an exact
   * match here. Stops early once `limit` matches are found.
   */
  async browseByParent(parent: string, limit = Infinity): Promise<ContentiaResult<AlgoliaRecord[]>> {
    const all: AlgoliaRecord[] = [];
    const filters = `${PARENT_ATTR}:${JSON.stringify(parent)}`;
    const context = `browse ${parent === ROOT_PARENT ? '<root>' : parent}`;
    let cursor: string | undefined;
    do {
      let response: Response;
      try {
        response = await this.request('POST', this.indexPath('/browse'), {
          body: { filters, hitsPerPage: BROWSE_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) },
        });
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
      }
      if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
      const page = await readJson<{ hits?: AlgoliaRecord[], cursor?: string }>(response, context);
      if (Result.isFailure(page)) return Result.fail(page.failure);
      for (const hit of page.success.hits ?? []) {
        if (hit[PARENT_ATTR] !== parent) continue;
        all.push(hit);
        if (all.length >= limit) return Result.succeed(all);
      }
      cursor = page.success.cursor;
    } while (cursor !== undefined);
    return Result.succeed(all);
  }

  /**
   * Bulk delete by query. Useful for purging a folder subtree in one round-trip;
   * we don't currently expose this through the repository but it's a thin layer
   * away if needed.
   */
  async deleteByFilter(filter: string): Promise<ContentiaResult<void>> {
    const params = new URLSearchParams();
    params.set('filters', filter);
    let response: Response;
    try {
      response = await this.request('POST', this.indexPath('/deleteByQuery'), {
        body: { params: params.toString() },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Algolia unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), filter);
    return Result.succeed(undefined);
  }
}
