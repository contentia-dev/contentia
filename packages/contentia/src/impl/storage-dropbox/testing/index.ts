import type { StorageContractCase } from 'contentia/storage/testing';

import { DropboxStorageRepository } from '../dropbox-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Dropbox HTTP API v2.
//
// Two URL bases:
//   API_URL     — metadata calls (get_metadata, list_folder, create_folder_v2, delete_v2)
//   CONTENT_URL — content calls (upload, download)
//
// Models what the API spec (github.com/dropbox/dropbox-api-spec, files.stone)
// documents and the service enforces:
//
// - paths are case-insensitive, `/`-rooted; `get_metadata` refuses the root;
// - missing paths answer 409 `path/not_found`, wrong kinds `not_folder` /
//   `not_file`;
// - `files/upload` takes only `Content-Type: application/octet-stream` (or
//   the browser CORS workaround) and follows the WriteMode rules: a folder in
//   the way is always a conflict, identical content writes nothing and is no
//   conflict unless `strict_conflict`, `add` conflicts with any other file,
//   `update` conflicts when the rev doesn't match, and an `update` whose file
//   is gone conflicts only under `strict_conflict`;
// - `list_folder` returns at most `limit` entries per page (1 to 2000; the
//   service calls it approximate and may return slightly more), and the
//   cursor keeps that page size for `list_folder/continue`;
// - uploads and folder creation create missing parent folders;
// - `delete_v2` deletes a folder with everything in it;
// - every request needs the bearer token.
// ---------------------------------------------------------------------------

export const API_URL = 'https://dbx-api-mock.test/2';
export const CONTENT_URL = 'https://dbx-content-mock.test/2';
export const ACCESS_TOKEN = 'test-token';

const ACCEPTED_UPLOAD_CONTENT_TYPES = ['application/octet-stream', 'text/plain; charset=dropbox-cors-hack'];

export interface MockFileEntry {
  readonly '.tag': 'file';
  readonly name: string;
  readonly path_display: string;
  readonly path_lower: string;
  readonly id: string;
  readonly client_modified: string;
  readonly server_modified: string;
  readonly rev: string;
  readonly size: number;
}

export interface MockFolderEntry {
  readonly '.tag': 'folder';
  readonly name: string;
  readonly path_display: string;
  readonly path_lower: string;
  readonly id: string;
}

export type MockEntry = MockFileEntry | MockFolderEntry;

export interface MockDropboxOptions {
  /** Entries per `list_folder` page before `has_more`, when the request sets no smaller `limit`. */
  readonly pageSize?: number;
}

/** A metadata-API call the mock received: its endpoint and JSON body. */
export interface MockRpcCall {
  readonly endpoint: string;
  readonly body: Record<string, unknown>;
}

const norm = (p: string): string => {
  const cleaned = p.replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '/') return '';
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
};

const basename = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

const parentOf = (p: string): string => {
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '' : p.slice(0, idx);
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const endpointError = (summary: string) => json({ error_summary: `${summary}/..`, error: { '.tag': summary } }, 409);

const headerOf = (init: RequestInit | undefined, name: string): string | undefined => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
};

export const createMockDropbox = (options: MockDropboxOptions = {}) => {
  const pageSize = options.pageSize ?? 2000;
  const entries = new Map<string, MockEntry>(); // path_lower → entry
  const contents = new Map<string, string>(); // path_lower → file content
  let idCounter = 0;
  let revCounter = 0;
  let clock = Date.parse('2026-05-01T00:00:00Z');

  const newId = () => `id:${(++idCounter).toString().padStart(16, '0')}`;
  const newRev = () => `0${(++revCounter).toString(16).padStart(8, '0')}`;
  const tick = () => new Date(clock += 1000).toISOString();

  const ensureFolder = (path: string): void => {
    const p = norm(path);
    if (p === '' || entries.has(p.toLowerCase())) return;
    ensureFolder(parentOf(p));
    entries.set(p.toLowerCase(), {
      '.tag': 'folder',
      name: basename(p),
      path_display: p,
      path_lower: p.toLowerCase(),
      id: newId(),
    });
  };

  const fileAncestor = (path: string): boolean => {
    for (let p = parentOf(path); p !== ''; p = parentOf(p)) {
      if (entries.get(p.toLowerCase())?.['.tag'] === 'file') return true;
    }
    return false;
  };

  const writeFile = (path: string, content: string): MockFileEntry => {
    const p = norm(path);
    ensureFolder(parentOf(p));
    const key = p.toLowerCase();
    const existing = entries.get(key);
    const ts = tick();
    const entry: MockFileEntry = {
      '.tag': 'file',
      name: basename(p),
      path_display: existing?.path_display ?? p,
      path_lower: key,
      id: existing?.id ?? newId(),
      client_modified: ts,
      server_modified: ts,
      rev: newRev(),
      size: new TextEncoder().encode(content).length,
    };
    entries.set(key, entry);
    contents.set(key, content);
    return entry;
  };

  const childrenOf = (folderLower: string): MockEntry[] =>
    [...entries.entries()]
      .filter(([key]) => parentOf(key) === folderLower)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, entry]) => entry);

  const rpcCalls: MockRpcCall[] = [];

  const listPage = (folderLower: string, offset: number, size: number) => {
    const all = childrenOf(folderLower);
    const page = all.slice(offset, offset + size);
    const next = offset + page.length;
    return {
      entries: page,
      cursor: JSON.stringify({ folderLower, offset: next, size }),
      has_more: next < all.length,
    };
  };

  const upload = (init: RequestInit | undefined): Response => {
    const contentType = headerOf(init, 'Content-Type');
    if (!contentType || !ACCEPTED_UPLOAD_CONTENT_TYPES.includes(contentType)) {
      return new Response(
        `Error in call to API function "files/upload": Bad HTTP "Content-Type" header: "${contentType ?? ''}".`
          + ' Expecting one of "application/octet-stream", "text/plain; charset=dropbox-cors-hack".',
        { status: 400 },
      );
    }
    const arg = JSON.parse(headerOf(init, 'Dropbox-API-Arg') ?? '{}') as {
      path: string,
      mode?: 'add' | 'overwrite' | { '.tag': 'update', update: string },
      strict_conflict?: boolean,
    };
    const body = typeof init?.body === 'string' ? init.body : '';
    const p = norm(arg.path);
    const key = p.toLowerCase();
    const mode = arg.mode ?? 'add';
    const strict = arg.strict_conflict === true;
    const existing = entries.get(key);
    const conflict = (kind: string) => endpointError(`path/conflict/${kind}`);

    if (existing?.['.tag'] === 'folder') return conflict('folder');
    if (fileAncestor(p)) return conflict('file_ancestor');
    if (existing?.['.tag'] === 'file') {
      const identical = contents.get(key) === body;
      if (identical && !strict) return json(existing);
      if (mode === 'add') return conflict('file');
      if (typeof mode === 'object' && mode.update !== existing.rev) return conflict('file');
    } else if (typeof mode === 'object' && strict) {
      // The file this rev belonged to is gone.
      return conflict('file');
    }
    return json(writeFile(p, body));
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'POST') return new Response('Only POST is supported', { status: 405 });
    if (headerOf(init, 'Authorization') !== `Bearer ${ACCESS_TOKEN}`) {
      return json({ error_summary: 'invalid_access_token/..', error: { '.tag': 'invalid_access_token' } }, 401);
    }

    if (url.startsWith(CONTENT_URL)) {
      const endpoint = url.slice(CONTENT_URL.length);
      if (endpoint === '/files/upload') return upload(init);
      if (endpoint === '/files/download') {
        const arg = JSON.parse(headerOf(init, 'Dropbox-API-Arg') ?? '{}') as { path: string };
        const key = norm(arg.path).toLowerCase();
        const entry = entries.get(key);
        if (!entry) return endpointError('path/not_found');
        if (entry['.tag'] !== 'file') return endpointError('path/not_file');
        return new Response(contents.get(key) ?? '', {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'dropbox-api-result': JSON.stringify(entry) },
        });
      }
      return new Response(`Unknown API function: "${endpoint}"`, { status: 400 });
    }

    if (!url.startsWith(API_URL)) return new Response('not found', { status: 404 });
    const endpoint = url.slice(API_URL.length);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    } catch {
      return new Response('Error in call to API function: request body could not be decoded as JSON', {
        status: 400,
      });
    }
    rpcCalls.push({ endpoint, body });
    const path = norm(String(body['path'] ?? ''));
    const key = path.toLowerCase();

    switch (endpoint) {
      case '/files/get_metadata': {
        if (path === '') {
          return new Response(
            'Error in call to API function "files/get_metadata": request body: path: The root folder is unsupported.',
            { status: 400 },
          );
        }
        const entry = entries.get(key);
        return entry ? json(entry) : endpointError('path/not_found');
      }
      case '/files/list_folder': {
        const limit = body['limit'];
        if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 2000)) {
          return new Response(
            'Error in call to API function "files/list_folder": request body: limit: must be between 1 and 2000',
            { status: 400 },
          );
        }
        if (path !== '') {
          const entry = entries.get(key);
          if (!entry) return endpointError('path/not_found');
          if (entry['.tag'] !== 'folder') return endpointError('path/not_folder');
        }
        return json(listPage(key, 0, Math.min(pageSize, (limit as number | undefined) ?? pageSize)));
      }
      case '/files/list_folder/continue': {
        const cursor = JSON.parse(String(body['cursor'] ?? '{}')) as {
          folderLower: string,
          offset: number,
          size: number,
        };
        return json(listPage(cursor.folderLower, cursor.offset, cursor.size));
      }
      case '/files/create_folder_v2': {
        const existing = entries.get(key);
        if (existing) return endpointError(`path/conflict/${existing['.tag']}`);
        if (fileAncestor(path)) return endpointError('path/conflict/file_ancestor');
        ensureFolder(path);
        return json({ metadata: entries.get(key) });
      }
      case '/files/delete_v2': {
        const existing = entries.get(key);
        if (!existing) return endpointError('path_lookup/not_found');
        for (const k of [...entries.keys()]) {
          if (k === key || k.startsWith(`${key}/`)) {
            entries.delete(k);
            contents.delete(k);
          }
        }
        return json({ metadata: existing });
      }
      default:
        return new Response(`Unknown API function: "${endpoint}"`, { status: 400 });
    }
  };

  return {
    fetch: fetchImpl,
    /** The entry at `path`, case-insensitively. */
    entry: (path: string): MockEntry | undefined => entries.get(norm(path).toLowerCase()),
    /** The content of the file at `path`. */
    content: (path: string): string | undefined => contents.get(norm(path).toLowerCase()),
    paths: (): string[] => [...entries.values()].map(e => e.path_display),
    /** Every metadata-API call received, in order. */
    rpcCalls,
    /** Write a file directly, as another client would. */
    seedFile: (path: string, content: string): MockFileEntry => writeFile(path, content),
    seedFolder: (path: string): void => ensureFolder(path),
  };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const dropboxContractCase: StorageContractCase = {
  name: 'DropboxStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockDropbox();
    return new DropboxStorageRepository({
      auth: { accessToken: ACCESS_TOKEN },
      apiUrl: API_URL,
      contentUrl: CONTENT_URL,
      fetch: mock.fetch,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
