import * as Result from 'effect/Result';

import type { ContentiaResult } from 'contentia/core';
import {
  AuthenticationError,
  ConflictError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';

/** Notion API version pin. Notion requires every request to carry this header. */
export const NOTION_API_VERSION = '2022-06-28';

const NOTION_API_URL = 'https://api.notion.com/v1';

/** Auth for the Notion API. */
export interface NotionAuth {
  /** Integration token (`secret_...`) or OAuth2 access token. */
  readonly accessToken?: string;
  /** Async token provider — called before every request so refreshes are transparent. */
  readonly tokenProvider?: () => string | Promise<string>;
  /** Extra headers merged into every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Configuration for a {@link NotionDataSource}. */
export interface NotionDataSourceOptions {
  readonly auth: NotionAuth;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
  /** Override the API base URL (defaults to `https://api.notion.com/v1`). */
  readonly apiUrl?: string;
  /** Override the API-version header pin. Default: `2022-06-28`. */
  readonly notionVersion?: string;
}

/** Minimal Notion block shape — covers the fields the storage layer touches. */
export interface NotionBlock {
  readonly id: string;
  readonly type: string;
  readonly has_children?: boolean;
  readonly archived?: boolean;
  readonly child_page?: { readonly title: string };
  readonly paragraph?: { readonly rich_text: Array<{ readonly plain_text: string }> };
}

/**
 * Page-summary shape — what {@link NotionDataSource.findChildByTitle} and
 * {@link NotionDataSource.listChildPages} return. Wraps the parts of a
 * Notion page we care about for storage operations.
 */
export interface NotionPageSummary {
  readonly id: string;
  readonly title: string;
  readonly hasChildren: boolean;
  readonly archived: boolean;
  readonly createdTime?: string;
  readonly lastEditedTime?: string;
}

// ---------------------------------------------------------------------------
// Request limits (https://developers.notion.com/reference/request-limits)
// ---------------------------------------------------------------------------
//
// Where the docs leave the unit open, these take the stricter reading:
// characters are UTF-16 code units, and rich text items count towards the
// per-request element limit alongside blocks.

/** Characters per rich text `text.content`. */
const TEXT_CONTENT_LIMIT = 2000;
/** Elements per array: rich text items in a block, blocks in `children`. */
const ARRAY_LIMIT = 100;
/** Block elements per request. */
const REQUEST_ELEMENT_LIMIT = 1000;
/** Bytes of `children` per request. Notion caps the whole payload at 500KB; the rest is headroom. */
const REQUEST_CHILDREN_BYTES = 450_000;
/**
 * Longest paragraph text in code units. 100 items of at least 1999 each (an
 * item ends one early rather than split a surrogate pair) always fit.
 */
const PARAGRAPH_LENGTH_LIMIT = ARRAY_LIMIT * (TEXT_CONTENT_LIMIT - 1);
/** Longest paragraph text as escaped JSON, leaving room for the item and block wrappers. */
const PARAGRAPH_BYTE_LIMIT = REQUEST_CHILDREN_BYTES - 10_000;

interface ParagraphInput {
  readonly object: 'block';
  readonly type: 'paragraph';
  readonly paragraph: {
    readonly rich_text: ReadonlyArray<{ readonly type: 'text', readonly text: { readonly content: string } }>,
  };
}

const encoder = new TextEncoder();

/** UTF-8 size of a value as JSON. */
const jsonBytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** Cut text into contents of at most 2000 code units, never between the halves of a surrogate pair. */
const splitTextContent = (text: string): string[] => {
  const pieces: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + TEXT_CONTENT_LIMIT, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
};

const paragraphOf = (text: string): ParagraphInput => ({
  object: 'block',
  type: 'paragraph',
  paragraph: { rich_text: splitTextContent(text).map(content => ({ type: 'text', text: { content } })) },
});

/**
 * Lay a body out as paragraph blocks within Notion's limits. Reads join
 * paragraphs with `\n`, so a paragraph only ends at a `\n` in the body, and
 * lines share a paragraph while they fit. A single line too long for one
 * paragraph fails with `InvalidData`: splitting it would add a newline on
 * read. An empty body is no blocks.
 */
export const paragraphsForBody = (body: string): ContentiaResult<ParagraphInput[]> => {
  if (body === '') return Result.succeed([]);
  const paragraphs: ParagraphInput[] = [];
  let lines: string[] = [];
  let length = 0;
  let bytes = 0;
  for (const line of body.split('\n')) {
    // The line's escaped size inside a JSON string, without the quotes.
    const lineBytes = jsonBytes(line) - 2;
    if (line.length > PARAGRAPH_LENGTH_LIMIT || lineBytes > PARAGRAPH_BYTE_LIMIT) {
      return Result.fail(
        new InvalidData(
          `Notion can't store a line of ${line.length} characters: one paragraph holds at most `
            + `${PARAGRAPH_LENGTH_LIMIT} characters and ${PARAGRAPH_BYTE_LIMIT} bytes`,
        ),
      );
    }
    // A joining `\n` is one code unit, and two bytes escaped.
    if (
      lines.length > 0 && length + 1 + line.length <= PARAGRAPH_LENGTH_LIMIT
      && bytes + 2 + lineBytes <= PARAGRAPH_BYTE_LIMIT
    ) {
      lines.push(line);
      length += 1 + line.length;
      bytes += 2 + lineBytes;
      continue;
    }
    if (lines.length > 0) paragraphs.push(paragraphOf(lines.join('\n')));
    lines = [line];
    length = line.length;
    bytes = lineBytes;
  }
  paragraphs.push(paragraphOf(lines.join('\n')));
  return Result.succeed(paragraphs);
};

/** Group blocks into `children` arrays that each fit one request. */
const requestBatches = (blocks: ReadonlyArray<ParagraphInput>): ParagraphInput[][] => {
  const batches: ParagraphInput[][] = [];
  let batch: ParagraphInput[] = [];
  let elements = 0;
  let bytes = 0;
  for (const block of blocks) {
    const blockElements = 1 + block.paragraph.rich_text.length;
    const blockBytes = jsonBytes(block) + 1; // and its comma
    const full = batch.length === ARRAY_LIMIT
      || elements + blockElements > REQUEST_ELEMENT_LIMIT
      || bytes + blockBytes > REQUEST_CHILDREN_BYTES;
    if (batch.length > 0 && full) {
      batches.push(batch);
      batch = [];
      elements = 0;
      bytes = 0;
    }
    batch.push(block);
    elements += blockElements;
    bytes += blockBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
};

const safeText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

/** Parse a 2xx body; a body that isn't JSON is an `InternalError`, never a thrown defect. */
const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed((await response.json()) as T);
  } catch (cause) {
    return Result.fail(new InternalError(`Notion returned a body that is not JSON for ${context}`, { cause }));
  }
};

const errorForResponse = <T>(status: number, body: string, context: string): ContentiaResult<T> => {
  let detail = '';
  try {
    const parsed = JSON.parse(body) as { message?: string };
    if (parsed.message) detail = `: ${parsed.message}`;
  } catch { /* not JSON */ }
  switch (status) {
    case 401:
      return Result.fail(new AuthenticationError(`Notion authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Notion access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`Notion resource not found: ${context}`));
    case 409:
      return Result.fail(new ConflictError(`Notion conflict for ${context}${detail}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Notion rate-limited request for ${context}`));
    case 503:
      return Result.fail(new ServiceUnavailableError(`Notion service unavailable for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Notion returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Notion returned HTTP ${status} for ${context}${detail}`));
  }
};

/**
 * Pull the displayed title out of a Notion page object. Notion's title is a
 * `title`-typed property whose name is conventionally `Name` or `title`, but
 * can be anything — so we scan properties for the first `title`-typed one.
 */
const titleOfPage = (page: { properties?: Record<string, unknown> }): string => {
  const props = page.properties ?? {};
  for (const value of Object.values(props)) {
    const v = value as { type?: string, title?: Array<{ plain_text: string }> };
    if (v.type === 'title' && Array.isArray(v.title)) {
      return v.title.map(rt => rt.plain_text).join('');
    }
  }
  return '';
};

/**
 * Talks the [Notion API](https://developers.notion.com) over `fetch`. Three
 * concerns this datasource handles for the repository:
 *
 * 1. **Pagination.** Notion's `start_cursor`/`next_cursor` cursor model is
 *    drained internally, so callers see a complete list per call.
 * 2. **Block-vs-page polymorphism.** Notion stores nested pages as a special
 *    `child_page` block in the parent's children. This data source returns
 *    them as `NotionPageSummary` objects so the repository can pretend pages
 *    and folders are first-class.
 * 3. **Request limits.** A body is written as paragraph blocks of at most 100
 *    rich text items of 2000 characters, sent at most 100 blocks and about
 *    450KB per request, so a long body takes several requests.
 */
export class NotionDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: NotionAuth;
  private readonly apiUrl: string;
  private readonly notionVersion: string;

  constructor(options: NotionDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError('No `fetch` implementation available; pass one via NotionDataSourceOptions.fetch');
    }
    if (!options.auth.accessToken && !options.auth.tokenProvider) {
      throw new InternalError('NotionDataSource requires `auth.accessToken` or `auth.tokenProvider`');
    }
    this.auth = options.auth;
    this.apiUrl = (options.apiUrl ?? NOTION_API_URL).replace(/\/+$/, '');
    this.notionVersion = options.notionVersion ?? NOTION_API_VERSION;
  }

  private async accessToken(): Promise<string> {
    if (this.auth.tokenProvider) return await this.auth.tokenProvider();
    return this.auth.accessToken as string;
  }

  private async request(
    method: string,
    path: string,
    init?: { body?: unknown, query?: Record<string, string> },
  ): Promise<Response> {
    const token = await this.accessToken();
    const url = new URL(`${this.apiUrl}${path}`);
    if (init?.query) { for (const [k, v] of Object.entries(init.query)) url.searchParams.set(k, v); }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Notion-Version': this.notionVersion,
      'Content-Type': 'application/json',
      ...(this.auth.headers ?? {}),
    };
    return this.fetchImpl(url.toString(), {
      method,
      headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  /** GET a single page object. `null` on 404. */
  async getPage(pageId: string): Promise<ContentiaResult<NotionPageSummary | null>> {
    let response: Response;
    try {
      response = await this.request('GET', `/pages/${encodeURIComponent(pageId)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), pageId);
    const parsed = await readJson<{
      id: string,
      archived?: boolean,
      created_time?: string,
      last_edited_time?: string,
      properties?: Record<string, unknown>,
    }>(response, pageId);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    const page = parsed.success;
    return Result.succeed({
      id: page.id,
      title: titleOfPage(page),
      // We don't actually know `hasChildren` from the page object alone — it's
      // exposed on blocks. The repository derives this from a separate
      // `listBlockChildren` call when it matters.
      hasChildren: false,
      archived: page.archived ?? false,
      createdTime: page.created_time,
      lastEditedTime: page.last_edited_time,
    });
  }

  /** List a page's children — both block content and child pages. Pages through `next_cursor`. */
  async listBlockChildren(pageId: string): Promise<ContentiaResult<NotionBlock[]>> {
    const out: NotionBlock[] = [];
    let cursor: string | undefined;
    do {
      let response: Response;
      try {
        const query: Record<string, string> = { page_size: '100' };
        if (cursor) query.start_cursor = cursor;
        response = await this.request('GET', `/blocks/${encodeURIComponent(pageId)}/children`, { query });
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
      }
      if (response.status === 404) {
        return Result.fail(new NotFoundError(`Notion page not found: ${pageId}`));
      }
      if (!response.ok) return errorForResponse(response.status, await safeText(response), pageId);
      const data = await readJson<{ results: NotionBlock[], next_cursor?: string | null }>(response, pageId);
      if (Result.isFailure(data)) return Result.fail(data.failure);
      out.push(...data.success.results);
      cursor = data.success.next_cursor ?? undefined;
    } while (cursor);
    return Result.succeed(out);
  }

  /**
   * List child *pages* of a page. Pages are stored as `child_page` blocks in
   * Notion's data model — this filters and projects them into a stable
   * page-summary shape so the repository doesn't need to think about blocks.
   */
  async listChildPages(parentPageId: string): Promise<ContentiaResult<NotionPageSummary[]>> {
    const blocks = await this.listBlockChildren(parentPageId);
    if (Result.isFailure(blocks)) return Result.fail(blocks.failure);
    const summaries: NotionPageSummary[] = [];
    for (const block of blocks.success) {
      if (block.type !== 'child_page' || block.archived) continue;
      summaries.push({
        id: block.id,
        title: block.child_page?.title ?? '',
        hasChildren: block.has_children === true,
        archived: false,
      });
    }
    return Result.succeed(summaries);
  }

  /** Find a direct child page of `parentPageId` whose title matches exactly. */
  async findChildByTitle(
    parentPageId: string,
    title: string,
  ): Promise<ContentiaResult<NotionPageSummary | null>> {
    const children = await this.listChildPages(parentPageId);
    if (Result.isFailure(children)) return Result.fail(children.failure);
    const hit = children.success.find(c => c.title === title);
    return Result.succeed(hit ?? null);
  }

  /**
   * Create a child page under `parentPageId` with the given title and,
   * optionally, `body` as its paragraphs. The page is created with as many
   * blocks as fit one request and the rest are appended; if an append fails
   * the half-written page is archived again. A body that can't be laid out
   * fails with `InvalidData` before any request.
   */
  async createChildPage(
    parentPageId: string,
    title: string,
    body = '',
  ): Promise<ContentiaResult<NotionPageSummary>> {
    const paragraphs = paragraphsForBody(body);
    if (Result.isFailure(paragraphs)) return Result.fail(paragraphs.failure);
    const [first = [], ...rest] = requestBatches(paragraphs.success);

    const payload: Record<string, unknown> = {
      parent: { page_id: parentPageId },
      properties: {
        title: { title: [{ type: 'text', text: { content: title } }] },
      },
    };
    if (first.length > 0) payload.children = first;
    let response: Response;
    try {
      response = await this.request('POST', '/pages', { body: payload });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), title);
    const created = await readJson<{ id: string, created_time?: string, last_edited_time?: string }>(
      response,
      title,
    );
    if (Result.isFailure(created)) return Result.fail(created.failure);

    for (const batch of rest) {
      const appended = await this.appendBlocks(created.success.id, batch);
      if (Result.isFailure(appended)) {
        await this.archivePage(created.success.id);
        return Result.fail(appended.failure);
      }
    }
    return Result.succeed({
      id: created.success.id,
      title,
      hasChildren: paragraphs.success.length > 0,
      archived: false,
      createdTime: created.success.created_time,
      lastEditedTime: created.success.last_edited_time,
    });
  }

  /**
   * Replace a page's body. Notion doesn't expose a "replace blocks" call, so
   * this archives every existing block child except child pages, then
   * appends `body` as fresh paragraphs. It is not atomic: a failure part-way
   * leaves the page with part of its old or new body. A body that can't be
   * laid out fails with `InvalidData` before anything is archived.
   */
  async replacePageBody(pageId: string, body: string): Promise<ContentiaResult<void>> {
    const paragraphs = paragraphsForBody(body);
    if (Result.isFailure(paragraphs)) return Result.fail(paragraphs.failure);
    const blocks = await this.listBlockChildren(pageId);
    if (Result.isFailure(blocks)) return Result.fail(blocks.failure);
    for (const block of blocks.success) {
      if (block.type === 'child_page') continue; // never delete nested pages
      const deleted = await this.archiveBlock(block.id);
      if (Result.isFailure(deleted)) return Result.fail(deleted.failure);
    }
    return this.appendBatches(pageId, paragraphs.success);
  }

  /** Append `body` to a page as paragraph blocks, in as many requests as the limits need. */
  async appendBody(pageId: string, body: string): Promise<ContentiaResult<void>> {
    const paragraphs = paragraphsForBody(body);
    if (Result.isFailure(paragraphs)) return Result.fail(paragraphs.failure);
    return this.appendBatches(pageId, paragraphs.success);
  }

  private async appendBatches(
    pageId: string,
    paragraphs: ReadonlyArray<ParagraphInput>,
  ): Promise<ContentiaResult<void>> {
    for (const batch of requestBatches(paragraphs)) {
      const appended = await this.appendBlocks(pageId, batch);
      if (Result.isFailure(appended)) return appended;
    }
    return Result.succeed(undefined);
  }

  /** One `PATCH /blocks/{id}/children` with blocks that fit one request. */
  private async appendBlocks(pageId: string, children: ReadonlyArray<ParagraphInput>): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('PATCH', `/blocks/${encodeURIComponent(pageId)}/children`, {
        body: { children },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), pageId);
    return Result.succeed(undefined);
  }

  /** Archive (Notion's soft-delete) a block. */
  async archiveBlock(blockId: string): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('DELETE', `/blocks/${encodeURIComponent(blockId)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(undefined);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), blockId);
    return Result.succeed(undefined);
  }

  /** Archive a page (Notion treats pages as blocks for soft-delete). */
  async archivePage(pageId: string): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('PATCH', `/pages/${encodeURIComponent(pageId)}`, {
        body: { archived: true },
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Notion unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(undefined);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), pageId);
    return Result.succeed(undefined);
  }
}
