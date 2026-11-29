import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type TrelloCard, TrelloDataSource, type TrelloList } from '../trello-datasource.js';
import { TrelloStorageRepository } from '../trello-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Trello REST API, for the endpoints the data source uses:
//
//   GET    /1/boards/{id}/lists?filter=open&cards=none
//   GET    /1/lists/{id}/cards?filter=open&limit=&before=
//   GET    /1/cards/{id}
//   POST   /1/lists                (form: name, idBoard, pos)
//   POST   /1/cards                (form: idList, name, desc, pos)
//   PUT    /1/cards/{id}           (form: name?, desc?, pos?, closed?)
//   PUT    /1/lists/{id}/closed    (form: value)
//   DELETE /1/cards/{id}
//
// Authenticated by `?key=&token=`. A cards request returns at most 1000
// cards (`limit`, 1–1000), the newest by creation first, and `before` takes
// a card id and returns only cards created before it. Card ids sort by
// creation time, as Trello's do. `dateLastActivity` comes from `clock`.
// ---------------------------------------------------------------------------

export const API = 'https://api.trello.test/1';
export const BOARD_ID = 'board-contentia';
export const API_KEY = 'apikey-test';
export const TOKEN = 'token-test';

const MAX_CARDS_PER_REQUEST = 1000;

export interface MockTrelloOptions {
  /** Source of `dateLastActivity`. Default: the current time. */
  readonly clock?: () => string;
}

const parseForm = (body: BodyInit | undefined): Record<string, string> => {
  if (!body) return {};
  const text = body instanceof URLSearchParams ? body.toString() : String(body);
  return Object.fromEntries(new URLSearchParams(text).entries());
};

export const createMockTrello = (options: MockTrelloOptions = {}) => {
  const clock = options.clock ?? ((): string => new Date().toISOString());
  const lists = new Map<string, TrelloList>();
  const cards = new Map<string, TrelloCard>();
  const counts = { boardLists: 0, cardDeletes: 0 };
  const lastAuth: { key: string | null, token: string | null } = { key: null, token: null };
  let listIdCounter = 0;
  let cardIdCounter = 0;

  const nextListId = (): string => `list-${String(++listIdCounter).padStart(6, '0')}`;
  const nextCardId = (): string => `card-${String(++cardIdCounter).padStart(6, '0')}`;
  const ok = (body: unknown) => Response.json(body);
  const notFound = () => new Response('The requested resource was not found.', { status: 404 });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!url.startsWith(API)) return new Response('not found', { status: 404 });
    const method = (init?.method ?? 'GET').toUpperCase();
    const u = new URL(url);

    lastAuth.key = u.searchParams.get('key');
    lastAuth.token = u.searchParams.get('token');
    if (lastAuth.key !== API_KEY || lastAuth.token !== TOKEN) return new Response('invalid key', { status: 401 });

    const path = u.pathname.replace(/^\/1\//, '');
    const form = parseForm(init?.body as BodyInit | undefined);

    let m = path.match(/^boards\/([^/]+)\/lists$/);
    if (m && method === 'GET') {
      counts.boardLists += 1;
      const boardId = decodeURIComponent(m[1]!);
      const filter = u.searchParams.get('filter') ?? 'all';
      return ok([...lists.values()].filter(l => l.idBoard === boardId && (filter !== 'open' || !l.closed)));
    }

    m = path.match(/^lists\/([^/]+)\/cards$/);
    if (m && method === 'GET') {
      const listId = decodeURIComponent(m[1]!);
      if (!lists.has(listId)) return notFound();
      const limit = Number(u.searchParams.get('limit') ?? MAX_CARDS_PER_REQUEST);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CARDS_PER_REQUEST) {
        return new Response('invalid value for limit', { status: 400 });
      }
      const before = u.searchParams.get('before');
      const filter = u.searchParams.get('filter') ?? 'all';
      const page = [...cards.values()]
        .filter(c => c.idList === listId && (filter !== 'open' || !c.closed))
        .filter(c => before === null || c.id < before)
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .slice(0, limit)
        .sort((a, b) => a.pos - b.pos);
      return ok(page);
    }

    m = path.match(/^cards\/([^/]+)$/);
    const cardId = m ? decodeURIComponent(m[1]!) : undefined;
    if (cardId !== undefined && method === 'GET') {
      const card = cards.get(cardId);
      return card ? ok(card) : notFound();
    }

    if (path === 'lists' && method === 'POST') {
      const lastPos = Math.max(0, ...[...lists.values()].filter(l => l.idBoard === form['idBoard']).map(l => l.pos));
      const newList: TrelloList = {
        id: nextListId(),
        name: form['name'] ?? '',
        closed: false,
        pos: form['pos'] === 'bottom' ? lastPos + 1000.0 : Number(form['pos'] ?? lastPos + 1000.0),
        idBoard: form['idBoard'] ?? '',
      };
      lists.set(newList.id, newList);
      return ok(newList);
    }

    if (path === 'cards' && method === 'POST') {
      const idList = form['idList']!;
      const list = lists.get(idList);
      if (!list) return notFound();
      const lastPos = Math.max(0, ...[...cards.values()].filter(c => c.idList === idList).map(c => c.pos));
      const newCard: TrelloCard = {
        id: nextCardId(),
        name: form['name'] ?? '',
        desc: form['desc'] ?? '',
        closed: false,
        pos: form['pos'] === 'bottom' ? lastPos + 1000.0 : Number(form['pos'] ?? lastPos + 1000.0),
        idList,
        idBoard: list.idBoard,
        dateLastActivity: clock(),
      };
      cards.set(newCard.id, newCard);
      return ok(newCard);
    }

    if (cardId !== undefined && method === 'PUT') {
      const card = cards.get(cardId);
      if (!card) return notFound();
      const updated: TrelloCard = {
        ...card,
        ...(form['name'] !== undefined ? { name: form['name'] } : {}),
        ...(form['desc'] !== undefined ? { desc: form['desc'] } : {}),
        ...(form['pos'] !== undefined ? { pos: Number(form['pos']) } : {}),
        ...(form['closed'] !== undefined ? { closed: form['closed'] === 'true' } : {}),
        dateLastActivity: clock(),
      };
      cards.set(cardId, updated);
      return ok(updated);
    }

    m = path.match(/^lists\/([^/]+)\/closed$/);
    if (m && method === 'PUT') {
      const listId = decodeURIComponent(m[1]!);
      const list = lists.get(listId);
      if (!list) return notFound();
      lists.set(listId, { ...list, closed: form['value'] === 'true' });
      return ok(lists.get(listId));
    }

    if (cardId !== undefined && method === 'DELETE') {
      counts.cardDeletes += 1;
      if (!cards.has(cardId)) return notFound();
      cards.delete(cardId);
      return ok({ limits: {} });
    }

    return new Response(`mock: no route for ${method} ${path}`, { status: 404 });
  };

  return { lists, cards, counts, lastAuth, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const trelloContractCase: StorageContractCase = {
  name: 'TrelloStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const mock = createMockTrello();
    const ds = new TrelloDataSource({
      apiUrl: API,
      boardId: BOARD_ID,
      auth: { apiKey: API_KEY, token: TOKEN },
      fetch: mock.fetch,
    });
    return new TrelloStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
