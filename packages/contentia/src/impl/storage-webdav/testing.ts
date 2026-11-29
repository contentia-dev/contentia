import type { StorageContractCase } from '../../domain/storage/testing/index.js';
import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';

import type { WebDavConfig } from './infrastructure/datasources/webdav-datasource.js';
import { WebDavStorageRepository } from './infrastructure/repositories/webdav-storage-repository.js';

/** A resource held by the in-memory WebDAV server. */
export interface MockWebDavResource {
  isCollection: boolean;
  content: string;
  ctime: Date;
  mtime: Date;
  /** Strong ETag, quotes included. Absent: the server reports no `getetag` for it. */
  etag?: string;
}

/** Options for {@link createMockWebDavServer}. */
export interface MockWebDavServerOptions {
  /**
   * Evaluate `If-Match` / `If-None-Match` on `PUT` and `DELETE` per RFC 9110 §13, answering `412`
   * when they fail, like sabre/dav and Apache `mod_dav`. `false` ignores them, like Go's
   * `x/net/webdav`.
   *
   * @default true
   */
  conditionalRequests?: boolean;
  /** Decoded server path to an HTTP status that `PROPFIND` answers instead of `207`. */
  propfindOverrides?: ReadonlyMap<string, number>;
}

/** A request as the in-memory server sees it, handed to `beforeRequest`. */
export interface MockWebDavRequest {
  method: string;
  /** Decoded server path, e.g. `/dav/notes/a.json`. */
  path: string;
}

const ROOT_PATH = '/dav';

const segmentsOf = (path: string): string[] => path.split('/').filter(s => s.length > 0);

const encodeHref = (path: string): string => '/' + segmentsOf(path).map(encodeURIComponent).join('/');

const escapeXml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const buildPropfindXml = (resources: Array<{ path: string, resource: MockWebDavResource }>): string => {
  const inner = resources
    .map(({ path, resource }) => `
      <d:response>
        <d:href>${encodeHref(path)}${resource.isCollection ? '/' : ''}</d:href>
        <d:propstat>
          <d:prop>
            <d:resourcetype>${resource.isCollection ? '<d:collection/>' : ''}</d:resourcetype>
            ${resource.isCollection ? '' : `<d:getcontentlength>${resource.content.length}</d:getcontentlength>`}
            <d:getlastmodified>${resource.mtime.toUTCString()}</d:getlastmodified>
            <d:creationdate>${resource.ctime.toISOString()}</d:creationdate>
            ${resource.etag === undefined ? '' : `<d:getetag>${escapeXml(resource.etag)}</d:getetag>`}
          </d:prop>
          <d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat>
      </d:response>`)
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${inner}</d:multistatus>`;
};

/** Entity tags in an `If-Match` / `If-None-Match` value; `['*']` for the wildcard. */
const parseEntityTags = (value: string): string[] =>
  value.trim() === '*' ? ['*'] : value.split(',').map(tag => tag.trim()).filter(tag => tag.length > 0);

const opaqueTag = (tag: string): string => tag.startsWith('W/') ? tag.slice(2) : tag;

/** RFC 9110 §8.8.3.2: strong comparison; both tags must be strong and identical. */
const strongMatch = (a: string, b: string): boolean => !a.startsWith('W/') && !b.startsWith('W/') && a === b;

/** RFC 9110 §8.8.3.2: weak comparison; the opaque tags must match. */
const weakMatch = (a: string, b: string): boolean => opaqueTag(a) === opaqueTag(b);

/**
 * RFC 9110 §13.2.2 steps 1 and 3, for a state-changing method: `true` when the method may run,
 * `false` when the server answers `412`.
 */
const preconditionsHold = (headers: Record<string, string>, current: MockWebDavResource | undefined): boolean => {
  const ifMatch = headers['if-match'];
  if (ifMatch !== undefined) {
    const tags = parseEntityTags(ifMatch);
    const holds = tags[0] === '*'
      ? current !== undefined
      : current?.etag !== undefined && tags.some(tag => strongMatch(tag, current.etag!));
    if (!holds) return false;
  }
  const ifNoneMatch = headers['if-none-match'];
  if (ifNoneMatch !== undefined) {
    const tags = parseEntityTags(ifNoneMatch);
    const matches = tags[0] === '*'
      ? current !== undefined
      : current?.etag !== undefined && tags.some(tag => weakMatch(tag, current.etag!));
    if (matches) return false;
  }
  return true;
};

const lowerCaseHeaders = (headers: HeadersInit | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, name) => {
    out[name.toLowerCase()] = value;
  });
  return out;
};

/**
 * In-memory WebDAV server, just enough of RFC 4918 to drive the repository through the
 * contract suite. Every `PUT` gives the resource a new strong ETag, `PROPFIND` reports it as
 * `getetag`, and `If-Match` / `If-None-Match` are evaluated on `PUT` and `DELETE` (unless
 * `conditionalRequests` is `false`). Set `beforeRequest` to run code, such as a conflicting
 * write to `store`, before the server handles each request. Pass its `fetch` to a
 * `WebDavConfig`.
 */
export const createMockWebDavServer = (options: MockWebDavServerOptions = {}) => {
  const { conditionalRequests = true, propfindOverrides = new Map<string, number>() } = options;
  const store = new Map<string, MockWebDavResource>();
  store.set(ROOT_PATH, { isCollection: true, content: '', ctime: new Date(0), mtime: new Date(0) });
  let etagCounter = 0;

  const server = {
    store,
    rootPath: ROOT_PATH,
    /** Runs before the server handles each request. */
    beforeRequest: undefined as ((request: MockWebDavRequest) => void | Promise<void>) | undefined,
    /** A fresh strong ETag, as the server would assign on a write. */
    nextEtag: (): string => `"${++etagCounter}"`,
    fetch: undefined as unknown as typeof fetch,
  };

  const directChildrenOf = (path: string): Array<{ path: string, resource: MockWebDavResource }> => {
    const parentSegs = segmentsOf(path);
    const out: Array<{ path: string, resource: MockWebDavResource }> = [];
    for (const [otherPath, resource] of store) {
      if (otherPath === path) continue;
      const segs = segmentsOf(otherPath);
      if (segs.length !== parentSegs.length + 1) continue;
      if (parentSegs.every((seg, i) => seg === segs[i])) {
        out.push({ path: otherPath, resource });
      }
    }
    return out;
  };

  const isUnder = (path: string, ancestor: string): boolean => {
    const a = segmentsOf(ancestor);
    const p = segmentsOf(path);
    return p.length > a.length && a.every((seg, i) => seg === p[i]);
  };

  server.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const path = decodeURIComponent(url.pathname);
    const method = (init?.method ?? 'GET').toUpperCase();
    await server.beforeRequest?.({ method, path });
    const headers = lowerCaseHeaders(init?.headers);
    const resource = store.get(path);

    if (method === 'PROPFIND' && propfindOverrides.has(path)) {
      return new Response('', { status: propfindOverrides.get(path)! });
    }
    if (method === 'PROPFIND') {
      if (!resource) return new Response('', { status: 404 });
      const depth = headers['depth'] ?? '0';
      const entries: Array<{ path: string, resource: MockWebDavResource }> = [{ path, resource }];
      if (depth === '1' && resource.isCollection) entries.push(...directChildrenOf(path));
      return new Response(buildPropfindXml(entries), {
        status: 207,
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
      });
    }
    if (method === 'GET') {
      if (!resource || resource.isCollection) return new Response('', { status: 404 });
      return new Response(resource.content, { status: 200 });
    }
    if (method === 'PUT') {
      if (conditionalRequests && !preconditionsHold(headers, resource)) return new Response('', { status: 412 });
      const parent = '/' + segmentsOf(path).slice(0, -1).join('/');
      if (!store.has(parent)) return new Response('', { status: 409 });
      if (resource?.isCollection) return new Response('', { status: 405 });
      const now = new Date();
      const body = typeof init?.body === 'string' ? init.body : '';
      store.set(path, {
        isCollection: false,
        content: body,
        ctime: resource?.ctime ?? now,
        mtime: now,
        etag: server.nextEtag(),
      });
      return new Response(null, { status: resource ? 204 : 201 });
    }
    if (method === 'DELETE') {
      if (conditionalRequests && !preconditionsHold(headers, resource)) return new Response('', { status: 412 });
      if (!resource) return new Response('', { status: 404 });
      // RFC 4918 §9.6.1: DELETE on a collection acts as if `Depth: infinity`.
      for (const other of [...store.keys()]) if (isUnder(other, path)) store.delete(other);
      store.delete(path);
      return new Response(null, { status: 204 });
    }
    if (method === 'MKCOL') {
      if (store.has(path)) return new Response('', { status: 405 });
      const parent = '/' + segmentsOf(path).slice(0, -1).join('/');
      if (!store.has(parent)) return new Response('', { status: 409 });
      const now = new Date();
      store.set(path, { isCollection: true, content: '', ctime: now, mtime: now });
      return new Response('', { status: 201 });
    }
    return new Response('', { status: 405 });
  };

  return server;
};

let activeServer: ReturnType<typeof createMockWebDavServer> | null = null;

export const webDavStorageContractCase: StorageContractCase = {
  name: 'WebDavStorageRepository (in-memory WebDAV server)',
  makeRepo: async () => {
    activeServer = createMockWebDavServer();
    const config: WebDavConfig = {
      baseUrl: `http://dav.test${activeServer.rootPath}`,
      fetch: activeServer.fetch,
      // The in-memory server evaluates If-Match / If-None-Match, as sabre/dav and mod_dav do.
      conditionalRequests: true,
    };
    return new WebDavStorageRepository(config, { json: jsonSerializer }, 'json');
  },
  teardown: async () => {
    activeServer?.store.clear();
    activeServer = null;
  },
  // A missing collection PROPFINDs 404, surfaced as a recoverable warning. See LCMS-1004.
  missingFolderBehavior: 'warning',
};
