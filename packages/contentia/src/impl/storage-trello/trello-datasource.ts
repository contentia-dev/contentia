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
// Trello REST API data source
// ---------------------------------------------------------------------------
//
// Trello is a Kanban-style work-tracking product whose data model fits a
// CMS use case surprisingly well: boards contain ordered lists, lists
// contain ordered cards, and cards carry a `desc` field that holds
// Markdown content. Five traits shape this data source:
//
//   1. **Floating-point `pos` ordering.** Every card and list carries a
//      positive-float `pos` field — Trello uses this for drag-and-drop
//      ordering. New lists and cards are created with `pos: 'bottom'`.
//
//   2. **API key + token via URL query parameters.** Trello's
//      `?key=<apikey>&token=<token>` auth model puts credentials in the
//      URL query string, not the `Authorization` header. The data source
//      URL-encodes both values on every request.
//
//   3. **Soft-delete via `closed=true`.** Lists are never physically
//      deleted via the REST API; they're "archived" by setting
//      `closed=true`. Cards CAN be physically deleted (DELETE
//      /1/cards/:id) — distinct lifecycle semantics across the two
//      resource types.
//
//   4. **2-level platform hierarchy maps to N-level Contentia paths.** The
//      repository encodes deep paths into list names (e.g.,
//      `notes/sub/deep` is a list literally named `"notes/sub/deep"`)
//      and uses card names for file leaves.
//
//   5. **`dateLastActivity` as the change timestamp.** Trello sets
//      this server-side on card activity; the repository derives the
//      revision identifier from it and the card's `desc`.

const DEFAULT_API_URL = 'https://api.trello.com/1';

/** Trello returns at most 1000 cards per request; more take `before` paging. */
const CARDS_PAGE_SIZE = 1000;

export interface TrelloAuth {
  /** Trello API key — provisioned at https://trello.com/app-key. */
  readonly apiKey: string;
  /** OAuth 1.0a-issued token — long-lived for app integrations. */
  readonly token: string;
}

export interface TrelloDataSourceOptions {
  readonly auth: TrelloAuth;
  /** Board id this data source operates against. */
  readonly boardId: string;
  /** Override the API base URL. Default `https://api.trello.com/1`. */
  readonly apiUrl?: string;
  /** Custom `fetch` — useful for tests and non-standard runtimes. */
  readonly fetch?: typeof fetch;
}

/** Subset of the Trello List object we read/write. */
export interface TrelloList {
  readonly id: string;
  readonly name: string;
  readonly closed: boolean;
  readonly pos: number;
  readonly idBoard: string;
}

/** Subset of the Trello Card object we read/write. */
export interface TrelloCard {
  readonly id: string;
  readonly name: string;
  readonly desc: string;
  readonly closed: boolean;
  readonly pos: number;
  readonly idList: string;
  readonly idBoard: string;
  readonly dateLastActivity: string;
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
      return Result.fail(new AuthenticationError(`Trello authentication failed for ${context}${detail}`));
    case 403:
      return Result.fail(new ForbiddenError(`Trello access denied for ${context}${detail}`));
    case 404:
      return Result.fail(new NotFoundError(`Trello not found: ${context}`));
    case 409:
      return Result.fail(new EntryAlreadyExistsError(`Trello conflict for ${context}${detail}`));
    case 429:
      return Result.fail(new TooManyRequestsError(`Trello rate-limited request for ${context}`));
    default:
      if (status >= 500) {
        return Result.fail(new ServiceUnavailableError(`Trello returned HTTP ${status} for ${context}`));
      }
      return Result.fail(new InternalError(`Trello returned HTTP ${status} for ${context}${detail}`));
  }
};

const readJson = async <T>(response: Response, context: string): Promise<ContentiaResult<T>> => {
  try {
    return Result.succeed(await response.json() as T);
  } catch (cause) {
    return Result.fail(new InternalError(`Trello returned a body that is not JSON for ${context}`, { cause }));
  }
};

/**
 * Talks the Trello REST API over `fetch`. Six endpoints carry the work:
 *
 *  - `GET    /1/boards/{id}/lists`       — enumerate non-archived lists
 *  - `GET    /1/lists/{id}/cards`        — enumerate cards in a list, 1000 per page
 *  - `POST   /1/lists`                   — create a list
 *  - `POST   /1/cards`                   — create a card
 *  - `PUT    /1/cards/{id}`              — update a card (desc, name, pos, …)
 *  - `PUT    /1/lists/{id}/closed`       — archive a list (soft delete)
 *  - `DELETE /1/cards/{id}`              — physically delete a card
 *
 * All requests carry the `?key=…&token=…` query parameters appended by
 * {@link request}. Form fields go in the body as
 * `application/x-www-form-urlencoded`.
 */
export class TrelloDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: TrelloAuth;
  private readonly apiUrl: string;
  readonly boardId: string;

  constructor(options: TrelloDataSourceOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new InternalError(
        'No `fetch` implementation available; pass one via TrelloDataSourceOptions.fetch',
      );
    }
    if (!options.auth?.apiKey || !options.auth?.token) {
      throw new InternalError('TrelloDataSource requires `auth.apiKey` and `auth.token`');
    }
    if (!options.boardId) throw new InternalError('TrelloDataSource requires `boardId`');
    this.auth = options.auth;
    this.boardId = options.boardId;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  }

  /**
   * Enumerate every (non-archived) list in the board. The `cards=none`
   * query param skips pulling card data — listing cards is a separate
   * call per list.
   */
  async listBoardLists(): Promise<ContentiaResult<TrelloList[]>> {
    const url = `${this.apiUrl}/boards/${encodeURIComponent(this.boardId)}/lists?filter=open&cards=none`;
    let response: Response;
    try {
      response = await this.request('GET', url);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    const context = `lists in board ${this.boardId}`;
    if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
    return readJson<TrelloList[]>(response, context);
  }

  /**
   * Every open card in a list. Trello returns at most 1000 cards per request,
   * newest first; further pages are read with `before` set to the oldest card
   * id seen so far, until a page comes back short.
   */
  async listListCards(listId: string): Promise<ContentiaResult<TrelloCard[]>> {
    const byId = new Map<string, TrelloCard>();
    let before: string | undefined;
    for (;;) {
      const url = `${this.apiUrl}/lists/${encodeURIComponent(listId)}/cards?filter=open&limit=${CARDS_PAGE_SIZE}`
        + (before ? `&before=${encodeURIComponent(before)}` : '');
      let response: Response;
      try {
        response = await this.request('GET', url);
      } catch (cause) {
        return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
      }
      const context = `cards in list ${listId}`;
      if (!response.ok) return errorForResponse(response.status, await safeText(response), context);
      const page = await readJson<TrelloCard[]>(response, context);
      if (Result.isFailure(page)) return Result.fail(page.failure);
      const fresh = page.success.filter(card => !byId.has(card.id));
      for (const card of fresh) byId.set(card.id, card);
      if (page.success.length < CARDS_PAGE_SIZE || fresh.length === 0) {
        return Result.succeed([...byId.values()].sort((a, b) => a.pos - b.pos));
      }
      // Trello ids start with their creation time, so the smallest is the oldest.
      before = fresh.reduce((oldest, card) => (card.id < oldest ? card.id : oldest), fresh[0]!.id);
    }
  }

  /** Get a single card by id. `null` on 404. */
  async getCard(cardId: string): Promise<ContentiaResult<TrelloCard | null>> {
    let response: Response;
    try {
      response = await this.request('GET', `${this.apiUrl}/cards/${encodeURIComponent(cardId)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (response.status === 404) return Result.succeed(null);
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `card ${cardId}`);
    return readJson<TrelloCard>(response, `card ${cardId}`);
  }

  /** Create a list in the board. Returns the new list object. */
  async createList(
    name: string,
    options: { pos?: number | 'top' | 'bottom' } = {},
  ): Promise<ContentiaResult<TrelloList>> {
    const form = new URLSearchParams();
    form.set('name', name);
    form.set('idBoard', this.boardId);
    if (options.pos !== undefined) form.set('pos', String(options.pos));
    let response: Response;
    try {
      response = await this.request('POST', `${this.apiUrl}/lists`, {
        body: form,
        contentType: 'application/x-www-form-urlencoded',
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `create list ${name}`);
    return readJson<TrelloList>(response, `create list ${name}`);
  }

  /** Create a card in a list. */
  async createCard(
    listId: string,
    name: string,
    options: { desc?: string, pos?: number | 'top' | 'bottom' } = {},
  ): Promise<ContentiaResult<TrelloCard>> {
    const form = new URLSearchParams();
    form.set('idList', listId);
    form.set('name', name);
    if (options.desc !== undefined) form.set('desc', options.desc);
    if (options.pos !== undefined) form.set('pos', String(options.pos));
    let response: Response;
    try {
      response = await this.request('POST', `${this.apiUrl}/cards`, {
        body: form,
        contentType: 'application/x-www-form-urlencoded',
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `create card ${name}`);
    return readJson<TrelloCard>(response, `create card ${name}`);
  }

  /** Update a card. Pass only the fields you want to change. */
  async updateCard(
    cardId: string,
    changes: { name?: string, desc?: string, pos?: number, closed?: boolean },
  ): Promise<ContentiaResult<TrelloCard>> {
    const form = new URLSearchParams();
    if (changes.name !== undefined) form.set('name', changes.name);
    if (changes.desc !== undefined) form.set('desc', changes.desc);
    if (changes.pos !== undefined) form.set('pos', String(changes.pos));
    if (changes.closed !== undefined) form.set('closed', String(changes.closed));
    let response: Response;
    try {
      response = await this.request('PUT', `${this.apiUrl}/cards/${encodeURIComponent(cardId)}`, {
        body: form,
        contentType: 'application/x-www-form-urlencoded',
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `update card ${cardId}`);
    return readJson<TrelloCard>(response, `update card ${cardId}`);
  }

  /** Archive a list — sets `closed=true`. There's no physical-delete endpoint. */
  async archiveList(listId: string): Promise<ContentiaResult<void>> {
    const form = new URLSearchParams();
    form.set('value', 'true');
    let response: Response;
    try {
      response = await this.request('PUT', `${this.apiUrl}/lists/${encodeURIComponent(listId)}/closed`, {
        body: form,
        contentType: 'application/x-www-form-urlencoded',
      });
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `archive list ${listId}`);
    return Result.succeed(undefined);
  }

  /** Delete a card. Cards can be physically deleted (unlike lists). */
  async deleteCard(cardId: string): Promise<ContentiaResult<void>> {
    let response: Response;
    try {
      response = await this.request('DELETE', `${this.apiUrl}/cards/${encodeURIComponent(cardId)}`);
    } catch (cause) {
      return Result.fail(new ServiceUnavailableError('Trello unreachable', { cause }));
    }
    if (!response.ok) return errorForResponse(response.status, await safeText(response), `delete card ${cardId}`);
    return Result.succeed(undefined);
  }

  // ───────────────────────── plumbing ─────────────────────────

  /**
   * Append `?key=…&token=…` to every URL. Trello's REST API authenticates
   * via query parameters, not headers.
   */
  private appendAuth(url: string): string {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}key=${encodeURIComponent(this.auth.apiKey)}&token=${encodeURIComponent(this.auth.token)}`;
  }

  private async request(
    method: string,
    url: string,
    init?: { body?: BodyInit, contentType?: string },
  ): Promise<Response> {
    return this.fetchImpl(this.appendAuth(url), {
      method,
      headers: {
        Accept: 'application/json',
        ...(init?.contentType ? { 'Content-Type': init.contentType } : {}),
      },
      body: init?.body,
    });
  }
}
