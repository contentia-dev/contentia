import type { StorageContractCase } from 'contentia/storage/testing';

import { EtcdDataSource } from '../etcd-datasource.js';
import { EtcdStorageRepository } from '../etcd-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory etcd v3 JSON gateway. Four endpoints carry the surface:
//
//   POST /v3/kv/range         body { key, rangeEnd?, limit? }
//   POST /v3/kv/put           body { key, value }
//   POST /v3/kv/deleterange   body { key, rangeEnd? }
//   POST /v3/kv/txn           body { compare?, success?, failure? }
//
// Keys and values are base64-encoded on the wire, as on the real gateway.
// A Txn evaluates its compares and runs its branch in one step. A compare with
// a `rangeEnd` must hold for every key in the range, and an empty range
// compares a missing key (all revisions 0), as etcd's `applyCompare` does.
//
// `raceBeforeWrite(write)` plays another client whose write commits just
// before the next write request (put, deleterange or txn) is applied.
// ---------------------------------------------------------------------------

export const ETCD_TEST_URL = 'http://etcd.test:2379';

export interface MockEtcdKv {
  key: string;
  value: string;
  createRevision: string;
  modRevision: string;
  version: string;
}

export interface MockEtcd {
  readonly fetch: typeof fetch;
  /** Decoded etcd key → stored kv. */
  readonly store: Map<string, MockEtcdKv>;
  /** Requests seen per endpoint. */
  readonly calls: { range: number, put: number, deleteRange: number, txn: number };
  /**
   * Queue `write` to run once, just before the next write request is applied. It writes through
   * `put` / `remove`, which bump the cluster revision like any other write.
   */
  raceBeforeWrite(write: (etcd: { put(key: string, value: string): void, remove(key: string): void }) => void): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64encode = (s: string): string => {
  const bytes = enc.encode(s);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const b64decode = (s: string): string => {
  const binary = atob(s);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return dec.decode(bytes);
};

interface RawCompare {
  target: 'CREATE' | 'MOD';
  result: 'EQUAL' | 'NOT_EQUAL';
  key: string;
  rangeEnd?: string;
  createRevision?: string;
  modRevision?: string;
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

export const createMockEtcd = (url: string = ETCD_TEST_URL): MockEtcd => {
  const store = new Map<string, MockEtcdKv>();
  const calls = { range: 0, put: 0, deleteRange: 0, txn: 0 };
  let revisionCounter = 0;

  const nextRev = (): string => {
    revisionCounter += 1;
    return String(revisionCounter);
  };

  const doRange = (key: string, rangeEnd: string | undefined, limit?: number): MockEtcdKv[] => {
    if (rangeEnd === undefined) {
      const kv = store.get(key);
      return kv ? [kv] : [];
    }
    const out: MockEtcdKv[] = [];
    for (const [k, kv] of store) {
      if (k >= key && k < rangeEnd) out.push(kv);
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return limit !== undefined && limit > 0 ? out.slice(0, limit) : out;
  };

  const doPut = (key: string, value: string): void => {
    const existing = store.get(key);
    const rev = nextRev();
    store.set(key, {
      key,
      value,
      createRevision: existing?.createRevision ?? rev,
      modRevision: rev,
      version: String(Number(existing?.version ?? '0') + 1),
    });
  };

  const doDeleteRange = (key: string, rangeEnd: string | undefined): number => {
    if (rangeEnd === undefined) {
      if (store.delete(key)) {
        nextRev();
        return 1;
      }
      return 0;
    }
    let deleted = 0;
    for (const [k] of [...store]) {
      if (k >= key && k < rangeEnd) {
        store.delete(k);
        deleted += 1;
      }
    }
    if (deleted > 0) nextRev();
    return deleted;
  };

  const compareKv = (c: RawCompare, kv: MockEtcdKv | undefined): boolean => {
    const actual = c.target === 'CREATE' ? (kv?.createRevision ?? '0') : (kv?.modRevision ?? '0');
    const expected = c.target === 'CREATE' ? c.createRevision! : c.modRevision!;
    return c.result === 'EQUAL' ? actual === expected : actual !== expected;
  };

  const evalCompare = (c: RawCompare): boolean => {
    const key = b64decode(c.key);
    const kvs = doRange(key, c.rangeEnd ? b64decode(c.rangeEnd) : undefined);
    if (kvs.length === 0) return compareKv(c, undefined);
    return kvs.every(kv => compareKv(c, kv));
  };

  let pendingRace: Parameters<MockEtcd['raceBeforeWrite']>[0] | undefined;
  const concurrentCommit = (): void => {
    const write = pendingRace;
    if (!write) return;
    pendingRace = undefined;
    write({ put: doPut, remove: key => void doDeleteRange(key, undefined) });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input as URL).toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'POST' || !href.startsWith(url)) return new Response('not allowed', { status: 405 });
    const path = new URL(href).pathname;
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;

    if (path === '/v3/kv/range') {
      calls.range += 1;
      const key = b64decode(body['key'] as string);
      const rangeEnd = body['rangeEnd'] ? b64decode(body['rangeEnd'] as string) : undefined;
      const limit = body['limit'] ? Number(body['limit']) : undefined;
      const kvs = doRange(key, rangeEnd, limit);
      return json({
        kvs: kvs.map(kv => ({
          key: b64encode(kv.key),
          value: b64encode(kv.value),
          create_revision: kv.createRevision,
          mod_revision: kv.modRevision,
          version: kv.version,
        })),
        count: String(kvs.length),
      });
    }

    if (path === '/v3/kv/put' || path === '/v3/kv/deleterange' || path === '/v3/kv/txn') concurrentCommit();

    if (path === '/v3/kv/put') {
      calls.put += 1;
      doPut(b64decode(body['key'] as string), b64decode(body['value'] as string));
      return json({});
    }

    if (path === '/v3/kv/deleterange') {
      calls.deleteRange += 1;
      const key = b64decode(body['key'] as string);
      const rangeEnd = body['rangeEnd'] ? b64decode(body['rangeEnd'] as string) : undefined;
      return json({ deleted: String(doDeleteRange(key, rangeEnd)) });
    }

    if (path === '/v3/kv/txn') {
      calls.txn += 1;
      const compares = (body['compare'] as RawCompare[] | undefined) ?? [];
      const succeeded = compares.every(evalCompare);
      const branch = (succeeded ? body['success'] : body['failure']) as Array<Record<string, unknown>> | undefined;
      const responses: Array<Record<string, unknown>> = [];
      for (const op of branch ?? []) {
        if ('requestPut' in op) {
          const reqPut = op['requestPut'] as { key: string, value: string };
          doPut(b64decode(reqPut.key), b64decode(reqPut.value));
          responses.push({ responsePut: {} });
        } else if ('requestDeleteRange' in op) {
          const reqDel = op['requestDeleteRange'] as { key: string, rangeEnd?: string };
          const deleted = doDeleteRange(
            b64decode(reqDel.key),
            reqDel.rangeEnd ? b64decode(reqDel.rangeEnd) : undefined,
          );
          responses.push({ responseDeleteRange: { deleted: String(deleted) } });
        } else if ('requestRange' in op) {
          responses.push({ responseRange: { kvs: [] } });
        }
      }
      return json({ succeeded, responses });
    }

    return new Response('not found', { status: 404 });
  };

  return {
    fetch: fetchImpl,
    store,
    calls,
    raceBeforeWrite: write => {
      pendingRace = write;
    },
  };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
  },
});

export const etcdContractCase: StorageContractCase = {
  name: 'EtcdStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const mock = createMockEtcd();
    return new EtcdStorageRepository({
      dataSource: new EtcdDataSource({ url: ETCD_TEST_URL, fetch: mock.fetch }),
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
