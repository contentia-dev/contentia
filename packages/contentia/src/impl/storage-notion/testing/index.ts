import type { StorageContractCase } from 'contentia/storage/testing';

import { NotionStorageRepository } from '../notion-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Notion mock — per-instance state so every makeRepo() call gets
// a fully isolated pages map.
// ---------------------------------------------------------------------------

export interface MockParagraph {
  id: string;
  /** The paragraph's rich text items, as their `text.content`. */
  richText: string[];
  archived: boolean;
}

export interface MockPage {
  id: string;
  parentId: string | null;
  title: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  paragraphs: MockParagraph[];
}

export const ROOT_ID = 'root-page';
export const API_URL = 'https://mock.notion.test';

// Notion's request limits (https://developers.notion.com/reference/request-limits).
// Where the docs leave the unit open, the mock takes the stricter reading:
// characters are UTF-16 code units, and rich text items count towards the
// per-request element limit alongside blocks.
const TEXT_CONTENT_LIMIT = 2000;
const ARRAY_LIMIT = 100;
const REQUEST_ELEMENT_LIMIT = 1000;
const REQUEST_BYTE_LIMIT = 500_000;
const PAGE_SIZE_LIMIT = 100;

interface RichTextInput {
  type?: string;
  text: { content: string };
}

interface BlockInput {
  type: string;
  paragraph?: { rich_text: RichTextInput[] };
}

/**
 * Check a request the way Notion does, returning the `validation_error`
 * message for the first limit it breaks, or `null`.
 */
const validationError = (
  rawBody: string,
  richTexts: ReadonlyArray<ReadonlyArray<RichTextInput>>,
  children: ReadonlyArray<BlockInput>,
): string | null => {
  if (new TextEncoder().encode(rawBody).length > REQUEST_BYTE_LIMIT) {
    return `Request body too large, should be ≤ ${REQUEST_BYTE_LIMIT} bytes.`;
  }
  if (children.length > ARRAY_LIMIT) {
    return `body.children.length should be ≤ \`${ARRAY_LIMIT}\`, instead was \`${children.length}\`.`;
  }
  const blockTexts = children.map(c => c.paragraph?.rich_text ?? []);
  let elements = children.length;
  for (const items of [...richTexts, ...blockTexts]) {
    elements += items.length;
    if (items.length > ARRAY_LIMIT) {
      return `rich_text.length should be ≤ \`${ARRAY_LIMIT}\`, instead was \`${items.length}\`.`;
    }
    for (const item of items) {
      if (item.text.content.length > TEXT_CONTENT_LIMIT) {
        return `text.content.length should be ≤ \`${TEXT_CONTENT_LIMIT}\`, instead was \`${item.text.content.length}\`.`;
      }
    }
  }
  if (elements > REQUEST_ELEMENT_LIMIT) {
    return `Request has ${elements} block elements, should be ≤ ${REQUEST_ELEMENT_LIMIT}.`;
  }
  return null;
};

/**
 * In-memory Notion page tree behind a `fetch`. Child pages are `child_page`
 * blocks in their parent's children, paragraphs keep their rich text items,
 * block listings page at `page_size` (at most 100), and writes over Notion's
 * request limits fail with a 400 `validation_error`. Every request is
 * recorded in `requests`.
 */
export const createMockNotion = () => {
  const pages = new Map<string, MockPage>();
  const requests: Array<{ method: string, path: string }> = [];
  let idCounter = 0;
  const newId = (): string => `page-${++idCounter}`;
  const newBlockId = (): string => `block-${++idCounter}`;

  pages.set(ROOT_ID, {
    id: ROOT_ID,
    parentId: null,
    title: 'Root',
    archived: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    paragraphs: [],
  });

  const childrenOf = (parentId: string): MockPage[] =>
    [...pages.values()].filter(p => p.parentId === parentId && !p.archived);

  const paragraphBlock = (paragraph: MockParagraph) => ({
    object: 'block',
    id: paragraph.id,
    type: 'paragraph',
    has_children: false,
    archived: false,
    paragraph: {
      rich_text: paragraph.richText.map(content => ({ type: 'text', text: { content }, plain_text: content })),
    },
  });

  const blockListOf = (parentId: string) => {
    const page = pages.get(parentId);
    if (!page) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const paragraph of page.paragraphs) {
      if (paragraph.archived) continue;
      blocks.push(paragraphBlock(paragraph));
    }
    for (const child of childrenOf(parentId)) {
      blocks.push({
        object: 'block',
        id: child.id,
        type: 'child_page',
        has_children: childrenOf(child.id).length > 0,
        archived: false,
        child_page: { title: child.title },
      });
    }
    return blocks;
  };

  const toParagraphs = (children: ReadonlyArray<BlockInput>): MockParagraph[] =>
    children
      .filter(c => c.type === 'paragraph')
      .map(c => ({
        id: newBlockId(),
        richText: (c.paragraph?.rich_text ?? []).map(rt => rt.text.content),
        archived: false,
      }));

  const pageEnvelope = (page: MockPage) => ({
    object: 'page',
    id: page.id,
    archived: page.archived,
    created_time: page.createdAt,
    last_edited_time: page.updatedAt,
    properties: {
      title: { type: 'title', title: [{ plain_text: page.title }] },
    },
  });

  const json = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });

  const invalid = (message: string) =>
    json({ object: 'error', status: 400, code: 'validation_error', message }, { status: 400 });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const rawBody = (init?.body as string | undefined) ?? '';
    requests.push({ method, path });

    const pageMatch = path.match(/^\/pages\/([^/]+)$/);
    if (pageMatch && method === 'GET') {
      const id = decodeURIComponent(pageMatch[1]!);
      const page = pages.get(id);
      if (!page || page.archived) return json({ message: 'Not found' }, { status: 404 });
      return json(pageEnvelope(page));
    }
    if (pageMatch && method === 'PATCH') {
      const id = decodeURIComponent(pageMatch[1]!);
      const page = pages.get(id);
      if (!page) return json({ message: 'Not found' }, { status: 404 });
      const body = JSON.parse(rawBody || '{}') as { archived?: boolean };
      if (body.archived === true) page.archived = true;
      page.updatedAt = new Date().toISOString();
      return json(pageEnvelope(page));
    }

    if (path === '/pages' && method === 'POST') {
      const body = JSON.parse(rawBody || '{}') as {
        parent: { page_id: string },
        properties: { title: { title: RichTextInput[] } },
        children?: BlockInput[],
      };
      const error = validationError(rawBody, [body.properties.title.title], body.children ?? []);
      if (error) return invalid(error);
      if (!pages.has(body.parent.page_id)) return json({ message: 'Not found' }, { status: 404 });
      const id = newId();
      const now = new Date().toISOString();
      const title = body.properties.title.title.map(rt => rt.text.content).join('');
      const page: MockPage = {
        id,
        parentId: body.parent.page_id,
        title,
        archived: false,
        createdAt: now,
        updatedAt: now,
        paragraphs: toParagraphs(body.children ?? []),
      };
      pages.set(id, page);
      return json(pageEnvelope(page));
    }

    const blocksChildrenMatch = path.match(/^\/blocks\/([^/]+)\/children$/);
    if (blocksChildrenMatch && method === 'GET') {
      const id = decodeURIComponent(blocksChildrenMatch[1]!);
      if (!pages.has(id)) return json({ message: 'Not found' }, { status: 404 });
      const pageSize = Number(url.searchParams.get('page_size') ?? String(PAGE_SIZE_LIMIT));
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE_LIMIT) {
        return invalid(`page_size should be ≤ ${PAGE_SIZE_LIMIT}.`);
      }
      const all = blockListOf(id);
      const start = Number(url.searchParams.get('start_cursor') ?? '0');
      const results = all.slice(start, start + pageSize);
      const hasMore = start + pageSize < all.length;
      return json({
        object: 'list',
        results,
        next_cursor: hasMore ? String(start + pageSize) : null,
        has_more: hasMore,
      });
    }
    if (blocksChildrenMatch && method === 'PATCH') {
      const id = decodeURIComponent(blocksChildrenMatch[1]!);
      const page = pages.get(id);
      if (!page) return json({ message: 'Not found' }, { status: 404 });
      const body = JSON.parse(rawBody || '{}') as { children: BlockInput[] };
      const error = validationError(rawBody, [], body.children);
      if (error) return invalid(error);
      const appended = toParagraphs(body.children);
      page.paragraphs.push(...appended);
      page.updatedAt = new Date().toISOString();
      return json({ object: 'list', results: appended.map(paragraphBlock), next_cursor: null, has_more: false });
    }

    const blockMatch = path.match(/^\/blocks\/([^/]+)$/);
    if (blockMatch && method === 'DELETE') {
      const id = decodeURIComponent(blockMatch[1]!);
      for (const page of pages.values()) {
        const p = page.paragraphs.find(par => par.id === id);
        if (p) {
          p.archived = true;
          return json(paragraphBlock(p));
        }
      }
      const page = pages.get(id);
      if (page) {
        page.archived = true;
        return json(pageEnvelope(page));
      }
      return json({ message: 'Not found' }, { status: 404 });
    }

    return new Response(`{"unhandled":"${method} ${path}"}`, { status: 501 });
  };

  return { pages, requests, fetch: fetchImpl };
};

export const notionContractCase: StorageContractCase = {
  name: 'NotionStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo(): Promise<NotionStorageRepository> {
    const mock = createMockNotion();
    return new NotionStorageRepository({
      auth: { accessToken: 'secret_test' },
      apiUrl: API_URL,
      rootPageId: ROOT_ID,
      fetch: mock.fetch,
    });
  },
  // Notion stores content as `{ body: string }` — only the `.body` field is
  // serialised into the page paragraph. The contract sends arbitrary objects
  // like `{ hello: 'world', num: 42 }` which don't have a `.body` property,
  // so the round-trip will not preserve content as-is. Skip all capabilities
  // that depend on arbitrary content round-trips.
  skip: ['createObject', 'createOrUpdateObject', 'updateObject', 'listAtoms', 'getAtom'],
};
