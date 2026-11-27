import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type PinataPinRow } from '../pinata-datasource.js';
import { PinataStorageRepository } from '../pinata-storage-repository.js';

export const MOCK_PINATA_API_URL = 'https://mock-api.pinata-contract-test.internal';
export const MOCK_PINATA_GATEWAY_URL = 'https://mock-gw.pinata-contract-test.internal/ipfs';
const API_URL = MOCK_PINATA_API_URL;
const GATEWAY_URL = MOCK_PINATA_GATEWAY_URL;

export interface MockPin {
  id: string;
  cid: string;
  content: string;
  size: number;
  date_pinned: string;
  metadata: PinataPinRow['metadata'];
}

/**
 * In-memory Pinata: the pinning API, `pinList` search by `metadata[name]` and
 * `metadata[keyvalues]` parent, and the gateway.
 *
 * IPFS is content-addressed: the same bytes always get the same CID. Each pin
 * call adds its own record (with its own metadata), so several records can
 * share a CID, and `unpin` takes a CID and removes every record that has it.
 * `pins` is keyed by record id; use {@link hasCid} to ask about content.
 */
export const createMockPinata = () => {
  const pins = new Map<string, MockPin>();
  let recordCounter = 0;
  const cidFor = async (content: string): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
    const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    return `bafy${hex.slice(0, 55)}`;
  };
  const hasCid = (cid: string): boolean => [...pins.values()].some(p => p.cid === cid);

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;

    if (path === '/pinning/pinFileToIPFS' && method === 'POST') {
      const form = init?.body as FormData;
      const fileBlob = form.get('file') as Blob | null;
      const metaRaw = form.get('pinataMetadata') as string | null;
      const content = fileBlob ? await fileBlob.text() : '';
      const meta = metaRaw
        ? (JSON.parse(metaRaw) as { name: string, keyvalues: PinataPinRow['metadata']['keyvalues'] })
        : { name: '', keyvalues: {} as PinataPinRow['metadata']['keyvalues'] };
      const cid = await cidFor(content);
      const isDuplicate = hasCid(cid);
      const pin: MockPin = {
        id: `id-${++recordCounter}`,
        cid,
        content,
        size: content.length,
        date_pinned: new Date().toISOString(),
        metadata: meta,
      };
      pins.set(pin.id, pin);
      return json({ IpfsHash: cid, PinSize: pin.size, Timestamp: pin.date_pinned, isDuplicate });
    }

    const unpinMatch = path.match(/^\/pinning\/unpin\/(.+)$/);
    if (unpinMatch && method === 'DELETE') {
      const cid = decodeURIComponent(unpinMatch[1]);
      if (!hasCid(cid)) return new Response('Not pinned', { status: 404 });
      for (const [id, p] of pins) if (p.cid === cid) pins.delete(id);
      return new Response('OK', { status: 200 });
    }

    if (path === '/data/pinList' && method === 'GET') {
      const nameFilter = url.searchParams.get('metadata[name]');
      const keyvaluesFilter = url.searchParams.get('metadata[keyvalues]');
      let kvParent: string | undefined;
      if (keyvaluesFilter) {
        const parsed = JSON.parse(keyvaluesFilter) as Record<string, { value: string, op: string }>;
        kvParent = parsed.parent?.value;
      }
      const rows = [...pins.values()].filter(p => {
        if (nameFilter !== null && p.metadata.name !== nameFilter) return false;
        if (kvParent !== undefined && p.metadata.keyvalues.parent !== kvParent) return false;
        return true;
      });
      return json({
        rows: rows.map(p => ({
          id: p.id,
          ipfs_pin_hash: p.cid,
          size: p.size,
          date_pinned: p.date_pinned,
          metadata: p.metadata,
        })),
        count: rows.length,
      });
    }

    if (url.toString().startsWith(GATEWAY_URL)) {
      const cid = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const pin = [...pins.values()].find(p => p.cid === cid);
      if (!pin) return new Response('Not pinned', { status: 404 });
      return new Response(pin.content, { status: 200 });
    }

    return new Response(`{"unhandled":"${method} ${url.toString()}"}`, { status: 501 });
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
