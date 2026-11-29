import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type PinataPinRow } from '../pinata-datasource.js';
import { PinataStorageRepository } from '../pinata-storage-repository.js';

export const MOCK_PINATA_API_URL = 'https://mock-api.pinata-contract-test.internal';
export const MOCK_PINATA_GATEWAY_URL = 'https://mock-gw.pinata-contract-test.internal/ipfs';
const API_URL = MOCK_PINATA_API_URL;
const GATEWAY_URL = MOCK_PINATA_GATEWAY_URL;

/** One pin record. Pinata keeps one per CID. */
export interface MockPin {
  id: string;
  cid: string;
  /** A pinned file's bytes, or a pinned folder's files by path below the folder. */
  content: string | Map<string, string>;
  size: number;
  date_pinned: string;
  metadata: PinataPinRow['metadata'];
}

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

// A file's CID hashes its bytes; a folder's hashes each entry's path and file
// CID, as a UnixFS directory node does. The prefixes keep them apart, as raw
// leaves (`bafkrei…`) and directories (`bafybei…`) are.
const fileCid = async (content: string): Promise<string> => `bafkrei${(await sha256Hex(content)).slice(0, 52)}`;
const folderCid = async (entries: ReadonlyMap<string, string>): Promise<string> => {
  const links = await Promise.all(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(async ([path, body]) =>
      `${path}\0${await fileCid(body)}`
    ),
  );
  return `bafybei${(await sha256Hex(links.join('\n'))).slice(0, 52)}`;
};

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

/**
 * In-memory Pinata: the legacy pinning API, `pinList` search, and the gateway.
 *
 * - **One record per CID.** `unpin` and `hashMetadata` take a CID, so a pin of
 *   a CID the account already has adds nothing: it answers `isDuplicate: true`
 *   and the existing record keeps its own name and keyvalues.
 * - **Folders.** A `pinFileToIPFS` with file parts named `<folder>/<path>`
 *   pins a folder, as Pinata documents. Its CID covers each file's path and
 *   bytes, not the top folder's own name. Every part must share the folder.
 * - **Search.** `metadata[name]` matches every name that contains the value,
 *   as Pinata's SDK documents; `metadata[keyvalues]` takes `{key: {value, op}}`
 *   with `op: 'eq'` only (any other op answers 501). Pages default to 10 rows
 *   and hold at most 1000.
 * - **Gateway.** `<gateway>/<cid>` serves a pinned file; for a pinned folder
 *   it serves a directory listing, as gateways do. `<gateway>/<cid>/<path>`
 *   serves a folder's file. Content is served only while pinned. Two folders
 *   holding equal bytes keep them apart, so unpinning one leaves the other's
 *   readable, as IPFS pinning works: blocks stay while any pin reaches them.
 *
 * Anything else answers 501, so a datasource change that relies on more of
 * the API fails loudly instead of passing against a fake that ignores it.
 */
export const createMockPinata = () => {
  /** Records by CID. */
  const pins = new Map<string, MockPin>();
  let recordCounter = 0;
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const hasCid = (cid: string): boolean => pins.has(cid);

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  const apiError = (status: number, reason: string) => json({ error: { reason } }, status);

  const pinFileToIpfs = async (form: FormData): Promise<Response> => {
    const parts = form.getAll('file').filter((part): part is File => typeof part !== 'string');
    if (parts.length === 0) return apiError(400, 'No file provided');
    const metaRaw = form.get('pinataMetadata');
    const meta = typeof metaRaw === 'string'
      ? (JSON.parse(metaRaw) as PinataPinRow['metadata'])
      : { name: '', keyvalues: {} as PinataPinRow['metadata']['keyvalues'] };

    let content: string | Map<string, string>;
    let cid: string;
    if (parts.length === 1 && !parts[0]!.name.includes('/')) {
      content = await parts[0]!.text();
      cid = await fileCid(content);
    } else {
      const root = parts[0]!.name.split('/')[0]!;
      const entries = new Map<string, string>();
      for (const part of parts) {
        const rest = part.name.startsWith(`${root}/`) ? part.name.slice(root.length + 1) : '';
        if (rest === '' || entries.has(rest)) return apiError(400, 'Every file of a folder needs one top folder');
        entries.set(rest, await part.text());
      }
      content = entries;
      cid = await folderCid(entries);
    }

    const existing = pins.get(cid);
    if (existing) {
      return json({ IpfsHash: cid, PinSize: existing.size, Timestamp: existing.date_pinned, isDuplicate: true });
    }
    clock += 1000;
    const size = typeof content === 'string'
      ? byteLength(content)
      : [...content.values()].reduce((sum, body) => sum + byteLength(body), 0);
    const pin: MockPin = {
      id: `id-${++recordCounter}`,
      cid,
      content,
      size,
      date_pinned: new Date(clock).toISOString(),
      metadata: meta,
    };
    pins.set(cid, pin);
    return json({ IpfsHash: cid, PinSize: size, Timestamp: pin.date_pinned, isDuplicate: false });
  };

  const pinList = (url: URL): Response => {
    const nameFilter = url.searchParams.get('metadata[name]');
    const keyvaluesFilter = url.searchParams.get('metadata[keyvalues]');
    const filters = keyvaluesFilter === null
      ? []
      : Object.entries(JSON.parse(keyvaluesFilter) as Record<string, { value: string, op: string }>);
    const unsupported = filters.find(([, { op }]) => op !== 'eq');
    if (unsupported) return apiError(501, `keyvalues op "${unsupported[1].op}" is not modelled`);
    const rows = [...pins.values()].filter(p => {
      if (nameFilter !== null && !p.metadata.name.includes(nameFilter)) return false;
      const kvs = p.metadata.keyvalues as Record<string, unknown>;
      return filters.every(([key, { value }]) => kvs[key] === value);
    });
    const limit = Math.min(Number(url.searchParams.get('pageLimit') ?? '10'), 1000);
    const offset = Number(url.searchParams.get('pageOffset') ?? '0');
    return json({
      rows: rows.slice(offset, offset + limit).map(p => ({
        id: p.id,
        ipfs_pin_hash: p.cid,
        size: p.size,
        date_pinned: p.date_pinned,
        metadata: p.metadata,
      })),
      count: rows.length,
    });
  };

  const gateway = (url: URL): Response => {
    const [cid = '', ...path] = url.pathname.slice(new URL(GATEWAY_URL).pathname.length + 1).split('/')
      .map(decodeURIComponent);
    const pin = pins.get(cid);
    if (!pin) return new Response('Not pinned', { status: 404 });
    if (path.length === 0) {
      if (typeof pin.content === 'string') return new Response(pin.content, { status: 200 });
      const listing = [...pin.content.keys()].map(name => `<a href="/ipfs/${cid}/${name}">${name}</a>`).join('\n');
      return new Response(`<html><body>Index of /ipfs/${cid}\n${listing}</body></html>`, { status: 200 });
    }
    const body = typeof pin.content === 'string' ? undefined : pin.content.get(path.join('/'));
    return body === undefined ? new Response('Not found', { status: 404 }) : new Response(body, { status: 200 });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;

    if (url.toString().startsWith(`${GATEWAY_URL}/`) && method === 'GET') return gateway(url);
    if (url.origin !== new URL(API_URL).origin) return apiError(501, `unhandled ${method} ${url.toString()}`);

    if (path === '/pinning/pinFileToIPFS' && method === 'POST') return pinFileToIpfs(init?.body as FormData);

    const unpinMatch = path.match(/^\/pinning\/unpin\/(.+)$/);
    if (unpinMatch && method === 'DELETE') {
      const cid = decodeURIComponent(unpinMatch[1]!);
      if (!pins.delete(cid)) return new Response('Not pinned', { status: 404 });
      return new Response('OK', { status: 200 });
    }

    if (path === '/data/pinList' && method === 'GET') return pinList(url);

    return apiError(501, `unhandled ${method} ${url.toString()}`);
  };

  return { pins, hasCid, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const pinataContractCase: StorageContractCase = {
  name: 'PinataStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const backend = createMockPinata();
    return new PinataStorageRepository({
      auth: { token: 'pinata-contract-jwt' },
      apiUrl: API_URL,
      gatewayUrl: GATEWAY_URL,
      fetch: backend.fetch,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
