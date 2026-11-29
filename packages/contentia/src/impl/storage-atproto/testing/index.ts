import type { StorageContractCase } from 'contentia/storage/testing';

import { AtprotoDataSource } from '../atproto-datasource.js';
import { AtprotoStorageRepository } from '../atproto-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory AT Protocol PDS. Covers the seven XRPC endpoints the data source
// uses and answers the way the reference PDS (bluesky-social/atproto) does:
//
//   GET  /xrpc/com.atproto.repo.getRecord       missing → 400 `RecordNotFound`
//   GET  /xrpc/com.atproto.repo.listRecords     pages of `limit` (default 50,
//        max 100), rkey-descending unless `reverse`, `cursor` = last rkey of a
//        non-empty page; `rkeyStart`/`rkeyEnd` are not in the lexicon and are
//        ignored
//   GET  /xrpc/com.atproto.sync.getLatestCommit the current commit `{cid, rev}`
//   POST /xrpc/com.atproto.repo.createRecord    taken rkey → bare 500
//   POST /xrpc/com.atproto.repo.putRecord       `swapRecord`: CID must match,
//        `null` means "must not exist"; otherwise 400 `InvalidSwap`
//   POST /xrpc/com.atproto.repo.deleteRecord
//   POST /xrpc/com.atproto.repo.applyWrites     all-or-nothing; `swapCommit`
//        must be the current commit, otherwise 400 `InvalidSwap`
//
// Every change to `records` is a new commit, including one a test makes
// directly to stand in for another writer.
// ---------------------------------------------------------------------------

export const PDS_URL = 'https://pds.test';
export const REPO = 'did:plc:test123';
export const TOKEN = 'atproto_test_jwt';

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;

export interface MockPdsRecord {
  uri: string;
  cid: string;
  collection: string;
  rkey: string;
  value: Record<string, unknown>;
}

export interface MockPdsRequest {
  method: string;
  xrpc: string;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
}

/** Stable JSON with sorted keys, so equal values hash equally. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

/** FNV-1a: a content hash standing in for the real CBOR + SHA-256 CID. */
const contentCid = (value: Record<string, unknown>): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(canonical(value))) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `bafyrei${hash.toString(16).padStart(16, '0')}`;
};

/** A record map whose every `set` or effective `delete` advances the repo commit. */
class CommittingRecords extends Map<string, MockPdsRecord> {
  rev = 0;
  override set(key: string, value: MockPdsRecord): this {
    this.rev += 1;
    return super.set(key, value);
  }
  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (deleted) this.rev += 1;
    return deleted;
  }
  get commitCid(): string {
    return `bafyreicommit${String(this.rev).padStart(8, '0')}`;
  }
}

export const createMockPds = () => {
  const records = new CommittingRecords(); // keyed by `<collection>/<rkey>`
  const requests: MockPdsRequest[] = [];
  const storeKey = (collection: string, rkey: string): string => `${collection}/${rkey}`;
  const uriFor = (collection: string, rkey: string): string => `at://${REPO}/${collection}/${rkey}`;
  const put = (collection: string, rkey: string, value: Record<string, unknown>): MockPdsRecord => {
    const record = { uri: uriFor(collection, rkey), cid: contentCid(value), collection, rkey, value };
    records.set(storeKey(collection, rkey), record);
    return record;
  };

  const xrpcError = (status: number, error: string, message: string) => ({ status, body: { error, message } });
  const internalError = () => xrpcError(500, 'InternalServerError', 'Internal Server Error');

  const handle = (
    method: string,
    xrpc: string,
    query: URLSearchParams,
    body: Record<string, unknown> | null,
  ): { status: number, body: unknown } => {
    if (method === 'GET' && xrpc === 'com.atproto.repo.getRecord') {
      const collection = query.get('collection') ?? '';
      const rkey = query.get('rkey') ?? '';
      const record = records.get(storeKey(collection, rkey));
      if (!record) {
        return xrpcError(400, 'RecordNotFound', `Could not locate record: ${uriFor(collection, rkey)}`);
      }
      return { status: 200, body: { uri: record.uri, cid: record.cid, value: record.value } };
    }

    if (method === 'GET' && xrpc === 'com.atproto.repo.listRecords') {
      const collection = query.get('collection') ?? '';
      const limit = Number(query.get('limit') ?? DEFAULT_LIST_LIMIT);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        return xrpcError(400, 'InvalidRequest', `limit must be between 1 and ${MAX_LIST_LIMIT}`);
      }
      const reverse = query.get('reverse') === 'true';
      const cursor = query.get('cursor');
      const page = [...records.values()]
        .filter(r => r.collection === collection)
        .sort((a, b) => (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0) * (reverse ? 1 : -1))
        .filter(r => cursor === null || (reverse ? r.rkey > cursor : r.rkey < cursor))
        .slice(0, limit);
      return {
        status: 200,
        body: {
          records: page.map(r => ({ uri: r.uri, cid: r.cid, value: r.value })),
          ...(page.length > 0 ? { cursor: page[page.length - 1]!.rkey } : {}),
        },
      };
    }

    if (method === 'POST' && xrpc === 'com.atproto.repo.createRecord') {
      const { collection, rkey, record } = body as {
        collection: string,
        rkey: string,
        record: Record<string, unknown>,
      };
      if (records.has(storeKey(collection, rkey))) return internalError();
      const stored = put(collection, rkey, record);
      return { status: 200, body: { uri: stored.uri, cid: stored.cid } };
    }

    if (method === 'POST' && xrpc === 'com.atproto.repo.putRecord') {
      const { collection, rkey, record } = body as {
        collection: string,
        rkey: string,
        record: Record<string, unknown>,
      };
      const existing = records.get(storeKey(collection, rkey));
      if (body !== null && 'swapRecord' in body) {
        const swap = body['swapRecord'];
        const matches = swap === null ? existing === undefined : existing?.cid === swap;
        if (!matches) return xrpcError(400, 'InvalidSwap', `Record was at ${existing?.cid ?? 'null'}`);
      }
      const stored = put(collection, rkey, record);
      return { status: 200, body: { uri: stored.uri, cid: stored.cid } };
    }

    if (method === 'POST' && xrpc === 'com.atproto.repo.deleteRecord') {
      const { collection, rkey } = body as { collection: string, rkey: string };
      records.delete(storeKey(collection, rkey));
      return { status: 200, body: {} };
    }

    if (method === 'GET' && xrpc === 'com.atproto.sync.getLatestCommit') {
      if (query.get('did') !== REPO) return xrpcError(400, 'RepoNotFound', `Could not find repo: ${query.get('did')}`);
      return { status: 200, body: { cid: records.commitCid, rev: String(records.rev) } };
    }

    if (method === 'POST' && xrpc === 'com.atproto.repo.applyWrites') {
      const { writes, swapCommit } = body as {
        writes: Array<{ $type: string, collection: string, rkey: string, value?: Record<string, unknown> }>,
        swapCommit?: string,
      };
      if (swapCommit !== undefined && swapCommit !== records.commitCid) {
        return xrpcError(400, 'InvalidSwap', `Commit was at ${records.commitCid}`);
      }
      // Validate every write first: the commit applies all of them or none.
      for (const w of writes) {
        const exists = records.has(storeKey(w.collection, w.rkey));
        if (w.$type.endsWith('#create') && exists) return internalError();
        if ((w.$type.endsWith('#update') || w.$type.endsWith('#delete')) && !exists) return internalError();
      }
      const results = writes.map(w => {
        if (w.$type.endsWith('#delete')) {
          records.delete(storeKey(w.collection, w.rkey));
          return { $type: 'com.atproto.repo.applyWrites#deleteResult' };
        }
        const stored = put(w.collection, w.rkey, w.value ?? {});
        const kind = w.$type.endsWith('#create') ? 'createResult' : 'updateResult';
        return { $type: `com.atproto.repo.applyWrites#${kind}`, uri: stored.uri, cid: stored.cid };
      });
      return { status: 200, body: { results } };
    }

    return xrpcError(501, 'MethodNotImplemented', `mock: no route for ${method} ${xrpc}`);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
    if (url.origin !== PDS_URL) return new Response('not found', { status: 404 });
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== `Bearer ${TOKEN}`) {
      return Response.json({ error: 'AuthenticationRequired', message: 'Invalid token' }, { status: 401 });
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    const xrpc = url.pathname.replace('/xrpc/', '');
    const body = init?.body ? JSON.parse(init.body as string) as Record<string, unknown> : null;
    requests.push({ method, xrpc, query: url.searchParams, body });
    const result = handle(method, xrpc, url.searchParams, body);
    return Response.json(result.body, { status: result.status });
  };

  const count = (xrpc: string): number => requests.filter(r => r.xrpc === `com.atproto.repo.${xrpc}`).length;

  return { fetch: fetchImpl, records, requests, count };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const atprotoContractCase: StorageContractCase = {
  name: 'AtprotoStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const mock = createMockPds();
    const dataSource = new AtprotoDataSource({
      auth: { accessJwt: TOKEN },
      repo: REPO,
      pdsUrl: PDS_URL,
      fetch: mock.fetch,
    });
    return new AtprotoStorageRepository({
      dataSource,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
