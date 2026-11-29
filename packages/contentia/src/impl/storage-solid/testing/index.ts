import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { SolidDataSource } from '../solid-datasource.js';
import { SolidStorageRepository } from '../solid-storage-repository.js';
import { serializeTurtle, type TurtleTriple } from '../turtle.js';

export const POD_ROOT = 'https://alice.pod.test/contentia/';
export const TOKEN = 'solid_test_token';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const LDP = 'http://www.w3.org/ns/ldp#';

export interface MockSolidResource {
  url: string;
  content: string;
  contentType: string;
  etag: string;
}

export interface MockSolid {
  /** Files, by absolute URL. */
  readonly resources: Map<string, MockSolidResource>;
  /** Container URLs, each ending in `/`. Starts with the pod root. */
  readonly containers: Set<string>;
  readonly fetch: typeof fetch;
}

/**
 * In-memory Solid Pod. It models the parts of the Solid Protocol the adapter relies on:
 *
 * - every request needs `Authorization: Bearer <TOKEN>`, otherwise 401;
 * - `HEAD` and `GET` on a resource send its strong `ETag`; a `GET` on a container returns Turtle
 *   with an `ldp:contains` triple per child;
 * - `PUT` honours `If-None-Match: *` and `If-Match` (RFC 9110, which the protocol requires servers to
 *   conform to), answering 412 when they fail;
 * - `DELETE` on a container that still contains resources is 409, which the protocol requires.
 *
 * Every check and the write it guards run in one turn of the event loop, as on a server that
 * evaluates preconditions just before it writes.
 */
export const createMockSolid = (): MockSolid => {
  const resources = new Map<string, MockSolidResource>();
  const containers = new Set<string>([POD_ROOT]);

  let etagCounter = 0;
  const nextEtag = (): string => `"${(++etagCounter).toString(16).padStart(8, '0')}"`;

  const hasChildren = (containerUrl: string): boolean =>
    [...resources.keys(), ...containers].some(url => url !== containerUrl && url.startsWith(containerUrl));

  const listing = (url: string): string => {
    const triples: TurtleTriple[] = [
      { subject: url, predicate: RDF_TYPE, object: `${LDP}BasicContainer` },
      { subject: url, predicate: RDF_TYPE, object: `${LDP}Container` },
    ];
    for (const r of resources.values()) {
      const tail = r.url.slice(url.length);
      if (!r.url.startsWith(url) || tail === '' || tail.includes('/')) continue;
      triples.push({ subject: url, predicate: `${LDP}contains`, object: r.url });
      triples.push({ subject: r.url, predicate: RDF_TYPE, object: `${LDP}Resource` });
    }
    for (const c of containers) {
      const tail = c.slice(url.length);
      if (c === url || !c.startsWith(url) || tail.slice(0, -1).includes('/')) continue;
      triples.push({ subject: url, predicate: `${LDP}contains`, object: c });
      triples.push({ subject: c, predicate: RDF_TYPE, object: `${LDP}BasicContainer` });
    }
    return serializeTurtle(triples, { baseIri: url });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    if (headers['Authorization'] !== `Bearer ${TOKEN}`) return new Response('Unauthorized', { status: 401 });

    if (method === 'HEAD') {
      const resource = resources.get(url);
      if (resource) return new Response(null, { status: 200, headers: { etag: resource.etag } });
      if (containers.has(url)) return new Response(null, { status: 200 });
      return new Response(null, { status: 404 });
    }

    if (method === 'DELETE') {
      if (resources.delete(url)) return new Response(null, { status: 204 });
      if (containers.has(url)) {
        if (hasChildren(url)) return new Response('container is not empty', { status: 409 });
        containers.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }

    if (method === 'PUT') {
      const contentType = headers['Content-Type'] ?? '';
      const ifNoneMatch = headers['If-None-Match'];
      const ifMatch = headers['If-Match'];
      const body = init?.body as string ?? '';

      if (url.endsWith('/') && contentType.startsWith('text/turtle')) {
        if (containers.has(url) && ifNoneMatch === '*') return new Response('exists', { status: 412 });
        containers.add(url);
        return new Response(null, { status: 201 });
      }
      const existing = resources.get(url);
      if (existing && ifNoneMatch === '*') return new Response('exists', { status: 412 });
      if (ifMatch !== undefined) {
        const matches = existing !== undefined
          && (ifMatch.trim() === '*' || ifMatch.split(',').map(tag => tag.trim()).includes(existing.etag));
        if (!matches) return new Response('precondition failed', { status: 412 });
      }
      const etag = nextEtag();
      resources.set(url, { url, content: body, contentType, etag });
      return new Response(null, { status: existing ? 204 : 201, headers: { etag } });
    }

    if (method === 'GET') {
      if (url.endsWith('/') && containers.has(url)) {
        return new Response(listing(url), { status: 200, headers: { 'content-type': 'text/turtle' } });
      }
      const resource = resources.get(url);
      if (!resource) return new Response('not found', { status: 404 });
      return new Response(resource.content, {
        status: 200,
        headers: { 'content-type': resource.contentType, etag: resource.etag },
      });
    }

    return new Response('method not allowed', { status: 405 });
  };

  return { resources, containers, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const solidContractCase: StorageContractCase = {
  name: 'SolidStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockSolid();
    const ds = new SolidDataSource({
      podRoot: POD_ROOT,
      auth: { accessToken: TOKEN },
      fetch: mock.fetch,
    });
    return new SolidStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
