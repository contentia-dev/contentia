import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type AlgoliaRecord, PARENT_ATTR } from '../algolia-datasource.js';
import { AlgoliaStorageRepository } from '../algolia-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Algolia index. It models the behaviour the repository has to
// cope with on the real service:
//
//  - Writes are asynchronous. PUT and DELETE answer with a `taskID` and are
//    applied only when that task publishes. A task reports `notPublished` on
//    its first status poll and publishes on the next, applying every pending
//    write up to it in order. A read that doesn't wait misses the write.
//  - `POST /query` (search) is capped by `paginationLimitedTo` (1000 hits).
//  - `POST /browse` returns up to `hitsPerPage` (max 1000) hits per page plus
//    a `cursor`, absent on the last page, and isn't capped.
//  - Facet filters (`_parent:"x"`) match values case-insensitively and never
//    match an empty string.
// ---------------------------------------------------------------------------

export const ALGOLIA_TEST_APP_ID = 'app';
export const ALGOLIA_TEST_API_KEY = 'admin-key';
export const ALGOLIA_TEST_INDEX = 'contentia-storage';
export const ALGOLIA_TEST_API_URL = 'https://mock.algolia.test';

const PAGINATION_LIMITED_TO = 1000;
const MAX_HITS_PER_PAGE = 1000;

export interface MockAlgolia {
  readonly fetch: typeof fetch;
  /** Records visible to reads (published). Seed fixtures here directly. */
  readonly records: Map<string, AlgoliaRecord>;
  /** Writes accepted but not yet published. */
  readonly pendingWrites: () => number;
}

interface PendingWrite {
  readonly taskID: number;
  readonly apply: () => void;
}

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });

/** Parse the only filter shape the repository sends: `_parent:"<value>"`. */
const parseParentFilter = (filters: string): string | null => {
  const match = filters.match(/^_parent:("(?:\\.|[^"\\])*")$/);
  return match ? (JSON.parse(match[1]!) as string) : null;
};

/** Facet matching: case-insensitive, and an empty string is never indexed as a facet value. */
const facetMatches = (stored: unknown, wanted: string): boolean =>
  typeof stored === 'string' && stored !== '' && wanted !== '' && stored.toLowerCase() === wanted.toLowerCase();

export const createMockAlgolia = (): MockAlgolia => {
  const records = new Map<string, AlgoliaRecord>();
  const pending: PendingWrite[] = [];
  const published = new Set<number>();
  const polled = new Set<number>();
  let nextTaskID = 1;

  const enqueue = (apply: () => void): number => {
    const taskID = nextTaskID++;
    pending.push({ taskID, apply });
    return taskID;
  };

  const publishUpTo = (taskID: number): void => {
    while (pending.length > 0 && pending[0]!.taskID <= taskID) {
      const write = pending.shift()!;
      write.apply();
      published.add(write.taskID);
    }
  };

  const matching = (parent: string): AlgoliaRecord[] =>
    [...records.values()].filter(r => facetMatches(r[PARENT_ATTR], parent));

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const prefix = `/1/indexes/${ALGOLIA_TEST_INDEX}`;
    if (!url.pathname.startsWith(prefix)) return json({ message: 'Index does not exist' }, { status: 404 });
    const rest = url.pathname.slice(prefix.length);

    const hdrs = (init?.headers as Record<string, string> | undefined) ?? {};
    if (
      hdrs['X-Algolia-Application-Id'] !== ALGOLIA_TEST_APP_ID || hdrs['X-Algolia-API-Key'] !== ALGOLIA_TEST_API_KEY
    ) {
      return json({ message: 'Invalid Application-ID or API key' }, { status: 403 });
    }

    const taskMatch = rest.match(/^\/task\/(\d+)$/);
    if (taskMatch && method === 'GET') {
      const taskID = Number(taskMatch[1]);
      if (taskID >= nextTaskID) return json({ message: 'Task does not exist' }, { status: 404 });
      if (published.has(taskID)) return json({ status: 'published' });
      if (!polled.has(taskID)) {
        polled.add(taskID);
        return json({ status: 'notPublished' });
      }
      publishUpTo(taskID);
      return json({ status: 'published' });
    }

    if (rest === '/query' && method === 'POST') {
      const body = JSON.parse((init?.body as string) ?? '{}') as { params?: string };
      const params = new URLSearchParams(body.params ?? '');
      const parent = parseParentFilter(params.get('filters') ?? '');
      if (parent === null) return json({ message: 'unsupported filter' }, { status: 400 });
      const hitsPerPage = Math.min(Number(params.get('hitsPerPage') ?? 20), MAX_HITS_PER_PAGE);
      const page = Number(params.get('page') ?? 0);
      const all = matching(parent);
      const reachable = all.slice(0, PAGINATION_LIMITED_TO);
      const hits = reachable.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
      return json({ hits, nbHits: all.length, page, nbPages: Math.ceil(reachable.length / hitsPerPage), hitsPerPage });
    }

    if (rest === '/browse' && method === 'POST') {
      const body = JSON.parse((init?.body as string) ?? '{}') as {
        filters?: string,
        hitsPerPage?: number,
        cursor?: string,
      };
      const parent = parseParentFilter(body.filters ?? '');
      if (parent === null) return json({ message: 'unsupported filter' }, { status: 400 });
      const hitsPerPage = Math.min(body.hitsPerPage ?? MAX_HITS_PER_PAGE, MAX_HITS_PER_PAGE);
      const offset = body.cursor === undefined ? 0 : Number(atob(body.cursor));
      const all = matching(parent);
      const hits = all.slice(offset, offset + hitsPerPage);
      const next = offset + hits.length;
      return json({
        hits,
        nbHits: all.length,
        hitsPerPage,
        ...(next < all.length ? { cursor: btoa(String(next)) } : {}),
      });
    }

    const recordMatch = rest.match(/^\/(.+)$/);
    if (recordMatch) {
      const objectID = decodeURIComponent(recordMatch[1]!);
      if (method === 'GET') {
        const record = records.get(objectID);
        if (!record) return json({ message: 'ObjectID does not exist' }, { status: 404 });
        return json(record);
      }
      if (method === 'PUT') {
        const body = JSON.parse((init?.body as string) ?? '{}') as AlgoliaRecord;
        const taskID = enqueue(() => records.set(objectID, { ...body, objectID }));
        return json({ objectID, taskID, updatedAt: new Date().toISOString() });
      }
      if (method === 'DELETE') {
        const taskID = enqueue(() => records.delete(objectID));
        return json({ taskID, deletedAt: new Date().toISOString() });
      }
    }

    return new Response(`{"unhandled":"${method} ${url.pathname}"}`, { status: 501 });
  };

  return { records, fetch: fetchImpl, pendingWrites: () => pending.length };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const algoliaContractCase: StorageContractCase = {
  name: 'AlgoliaStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockAlgolia();
    return new AlgoliaStorageRepository({
      auth: { applicationId: ALGOLIA_TEST_APP_ID, apiKey: ALGOLIA_TEST_API_KEY },
      indexName: ALGOLIA_TEST_INDEX,
      apiUrl: ALGOLIA_TEST_API_URL,
      fetch: mock.fetch,
      taskPollIntervalMs: 0,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
