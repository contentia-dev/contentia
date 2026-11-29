import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { OneDriveDataSource, type OneDriveItem } from '../onedrive-datasource.js';
import { OneDriveStorageRepository } from '../onedrive-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Microsoft Graph / OneDrive. Handles the path-addressed REST shape
// for one drive (`/me/drive` unless told otherwise):
//
//   GET    {drive}/root:/<path>:                  → metadata
//   GET    {drive}/root:/<path>:/children         → children, `pageSize` per
//          page with an absolute `@odata.nextLink`; 404 for a missing folder
//   PUT    {drive}/root:/<path>:/content?...      → upload; 404 when the parent
//          folder is missing (the adapter creates parents itself, so the fake
//          doesn't assume Graph would)
//   DELETE {drive}/root:/<path>:                  → delete
//   POST   {drive}/root:/<parent>:/children       → create folder; 404 when the
//          parent is missing
//   POST   /$batch  { requests: [...] }           → at most 20 sub-requests
//
// Any other drive path is a drive with nothing in it. Pre-signed downloadUrls
// (`https://cdn.test/dl/<path>`) are served from the same store without auth.
// ---------------------------------------------------------------------------

export const API = 'https://graph.test/v1.0';
export const CDN = 'https://cdn.test';
export const TOKEN = 'graph_test_token';

/** Graph's page size for `/children` when the request sets no `$top`. */
const DEFAULT_PAGE_SIZE = 200;
const MAX_BATCH_REQUESTS = 20;

export interface MockDriveItem {
  id: string;
  name: string;
  path: string;
  type: 'file' | 'folder';
  content?: string;
  mimeType?: string;
  parentPath: string;
  createdDateTime: string;
  lastModifiedDateTime: string;
  eTag: string;
}

export interface MockOneDriveOptions {
  /** The drive the fake serves, e.g. `/drives/b!abc`. Default `/me/drive`. */
  readonly drivePath?: string;
  /** `/children` page size. Default 200. */
  readonly pageSize?: number;
}

interface MockResponse {
  status: number;
  body?: unknown;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const notFound = (message = 'Item not found'): MockResponse => ({
  status: 404,
  body: { error: { code: 'itemNotFound', message } },
});

export const createMockOneDrive = (options: MockOneDriveOptions = {}) => {
  const drivePath = options.drivePath ?? '/me/drive';
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const items = new Map<string, MockDriveItem>();
  const counts = { batch: 0, put: 0, cdnGet: 0 };
  const batchBodies: Array<{ requests: Array<{ id: string, method: string, url: string }> }> = [];
  let idCounter = 0;
  let eTagCounter = 0;
  const nextId = (): string => `item${++idCounter}`;
  const nextETag = (): string => `"{etag-${++eTagCounter}}"`;

  const downloadUrlFor = (path: string): string => `${CDN}/dl/${encodeURIComponent(path)}`;
  const folderExists = (path: string): boolean => path === '' || items.get(path)?.type === 'folder';
  const splitPath = (path: string): { parentPath: string, name: string } => {
    const slash = path.lastIndexOf('/');
    return slash === -1
      ? { parentPath: '', name: path }
      : { parentPath: path.slice(0, slash), name: path.slice(slash + 1) };
  };

  const toGraph = (item: MockDriveItem): OneDriveItem => ({
    id: item.id,
    name: item.name,
    parentReference: { path: item.parentPath },
    ...(item.type === 'file'
      ? { file: { mimeType: item.mimeType }, '@microsoft.graph.downloadUrl': downloadUrlFor(item.path) }
      : { folder: { childCount: [...items.values()].filter(i => i.parentPath === item.path).length } }),
    size: item.content?.length ?? 0,
    createdDateTime: item.createdDateTime,
    lastModifiedDateTime: item.lastModifiedDateTime,
    eTag: item.eTag,
  });

  const rootItem: MockDriveItem = {
    id: 'root',
    name: 'root',
    path: '',
    type: 'folder',
    parentPath: '',
    createdDateTime: new Date(0).toISOString(),
    lastModifiedDateTime: new Date(0).toISOString(),
    eTag: '"root"',
  };

  type Parsed = { kind: 'metadata' | 'children' | 'content' | 'other-drive' | 'unknown', path: string, query: string };
  const drivePrefix = new RegExp(`^${escapeRegExp(drivePath)}/root`);

  const parse = (url: string): Parsed => {
    const relative = url.startsWith(API) ? url.slice(API.length) : url;
    const [pathOnly = '', query = ''] = relative.split('?');
    if (!drivePrefix.test(pathOnly)) {
      return /^\/(me\/drive|drives\/[^/]+|users\/[^/]+\/drive|sites\/[^/]+\/drive)\/root/.test(pathOnly)
        ? { kind: 'other-drive', path: '', query }
        : { kind: 'unknown', path: '', query };
    }
    const rest = pathOnly.replace(drivePrefix, '');
    if (rest === '') return { kind: 'metadata', path: '', query };
    if (rest === '/children') return { kind: 'children', path: '', query };
    const match = rest.match(/^:\/(.+?):(\/.*)?$/);
    if (!match) return { kind: 'unknown', path: '', query };
    const path = match[1]!.split('/').map(decodeURIComponent).join('/');
    const suffix = match[2] ?? '';
    if (suffix === '') return { kind: 'metadata', path, query };
    if (suffix === '/children') return { kind: 'children', path, query };
    if (suffix === '/content') return { kind: 'content', path, query };
    return { kind: 'unknown', path, query };
  };

  const handle = (method: string, url: string, body: unknown): MockResponse => {
    const parsed = parse(url);
    if (parsed.kind === 'other-drive') return notFound();
    if (parsed.kind === 'unknown') return { status: 400, body: { error: { code: 'invalidRequest', message: url } } };
    const { path } = parsed;

    if (parsed.kind === 'metadata' && method === 'GET') {
      if (path === '') return { status: 200, body: toGraph(rootItem) };
      const item = items.get(path);
      return item ? { status: 200, body: toGraph(item) } : notFound();
    }

    if (parsed.kind === 'metadata' && method === 'DELETE') {
      if (!items.has(path)) return notFound();
      // Graph deletes a folder with everything in it.
      for (const p of [...items.keys()]) if (p === path || p.startsWith(`${path}/`)) items.delete(p);
      return { status: 204 };
    }

    if (parsed.kind === 'content' && method === 'PUT') {
      counts.put += 1;
      const conflict = parsed.query.match(/conflictBehavior=(\w+)/)?.[1] ?? 'replace';
      const existing = items.get(path);
      if (existing && conflict === 'fail') {
        return { status: 409, body: { error: { code: 'nameAlreadyExists', message: 'File already exists' } } };
      }
      const { parentPath, name } = splitPath(path);
      if (!folderExists(parentPath)) return notFound(`Parent folder not found: ${parentPath}`);
      const now = new Date().toISOString();
      const item: MockDriveItem = {
        id: existing?.id ?? nextId(),
        name,
        path,
        type: 'file',
        content: typeof body === 'string' ? body : '',
        mimeType: 'application/octet-stream',
        parentPath,
        createdDateTime: existing?.createdDateTime ?? now,
        lastModifiedDateTime: now,
        eTag: nextETag(),
      };
      items.set(path, item);
      return { status: existing ? 200 : 201, body: toGraph(item) };
    }

    if (parsed.kind === 'children' && method === 'GET') {
      if (!folderExists(path)) return notFound();
      const children = [...items.values()].filter(it => it.parentPath === path).sort((a, b) => a.id < b.id ? -1 : 1);
      const skip = Number(parsed.query.match(/\$skiptoken=(\d+)/)?.[1] ?? 0);
      const page = children.slice(skip, skip + pageSize);
      const more = skip + pageSize < children.length;
      const base = url.startsWith(API) ? url.split('?')[0]! : `${API}${url.split('?')[0]!}`;
      return {
        status: 200,
        body: {
          value: page.map(toGraph),
          ...(more ? { '@odata.nextLink': `${base}?$skiptoken=${skip + pageSize}` } : {}),
        },
      };
    }

    if (parsed.kind === 'children' && method === 'POST') {
      const folderBody = body as { name?: string, '@microsoft.graph.conflictBehavior'?: string };
      if (!folderExists(path)) return notFound(`Parent folder not found: ${path}`);
      const name = folderBody.name!;
      const fullPath = path === '' ? name : `${path}/${name}`;
      if (items.has(fullPath) && folderBody['@microsoft.graph.conflictBehavior'] === 'fail') {
        return { status: 409, body: { error: { code: 'nameAlreadyExists', message: 'Folder already exists' } } };
      }
      const now = new Date().toISOString();
      const item: MockDriveItem = {
        id: nextId(),
        name,
        path: fullPath,
        type: 'folder',
        parentPath: path,
        createdDateTime: now,
        lastModifiedDateTime: now,
        eTag: nextETag(),
      };
      items.set(fullPath, item);
      return { status: 201, body: toGraph(item) };
    }

    return { status: 405, body: { error: { code: 'invalidRequest', message: `mock: no route for ${method} ${url}` } } };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.startsWith(`${CDN}/dl/`)) {
      counts.cdnGet += 1;
      if (method !== 'GET') return new Response('method not allowed', { status: 405 });
      const item = items.get(decodeURIComponent(url.slice(`${CDN}/dl/`.length)));
      if (!item || item.type !== 'file') return new Response('not found', { status: 404 });
      return new Response(item.content ?? '', { status: 200 });
    }

    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== `Bearer ${TOKEN}`) {
      return Response.json({ error: { code: 'InvalidAuthenticationToken', message: 'Unauthorized' } }, { status: 401 });
    }

    if (url === `${API}/$batch` && method === 'POST') {
      counts.batch += 1;
      const batchBody = JSON.parse(init?.body as string) as {
        requests: Array<{ id: string, method: string, url: string, body?: unknown }>,
      };
      batchBodies.push(batchBody);
      if (batchBody.requests.length > MAX_BATCH_REQUESTS) {
        return Response.json({ error: { code: 'BadRequest', message: 'Too many requests in batch' } }, {
          status: 400,
        });
      }
      const responses = batchBody.requests.map(req => {
        const result = handle(req.method.toUpperCase(), req.url, req.body);
        return { id: req.id, status: result.status, body: result.body };
      });
      return Response.json({ responses });
    }

    // PUT …/content carries the raw file body; everything else is JSON.
    let parsedBody: unknown = undefined;
    if (typeof init?.body === 'string') {
      if (url.includes(':/content')) parsedBody = init.body;
      else parsedBody = JSON.parse(init.body);
    }
    const result = handle(method, url, parsedBody);
    return result.body === undefined
      ? new Response(null, { status: result.status })
      : Response.json(result.body, { status: result.status });
  };

  return { items, counts, batchBodies, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const oneDriveContractCase: StorageContractCase = {
  name: 'OneDriveStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const backend = createMockOneDrive();
    const ds = new OneDriveDataSource({
      auth: { accessToken: TOKEN },
      apiUrl: API,
      fetch: backend.fetch,
    });
    return new OneDriveStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
