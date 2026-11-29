import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SolidDataSource } from './solid-datasource.js';
import { SolidStorageRepository } from './solid-storage-repository.js';
import {
  createMockSolid,
  type MockSolid,
  type MockSolidResource,
  POD_ROOT,
  solidContractCase,
  TOKEN,
} from './testing/index.js';
import { parseTurtle, resolveIri, serializeTurtle, type TurtleTriple } from './turtle.js';

runStorageRepositoryContract(solidContractCase);

// ---------------------------------------------------------------------------
// The shared in-memory Pod from `./testing`, wrapped to count requests and
// capture the last container listing.
// ---------------------------------------------------------------------------

let mock: MockSolid;
let resources: Map<string, MockSolidResource>;
let containers: Set<string>; // every URL of a container; always ends in `/`
let putCount: number;
let deleteCount: number;
let containerGetCount: number;
let lastListingTurtle: string | null = null;

const mockFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input as URL).toString();
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'PUT') putCount += 1;
  if (method === 'DELETE') deleteCount += 1;
  const response = await mock.fetch(input, init);
  if (method === 'GET' && url.endsWith('/') && response.ok) {
    containerGetCount += 1;
    lastListingTurtle = await response.clone().text();
  }
  return response;
};

// ---------------------------------------------------------------------------
// Serializer registry.
// ---------------------------------------------------------------------------

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 100 };

const makeRepo = (fetchImpl: typeof fetch = mockFetch): SolidStorageRepository => {
  const ds = new SolidDataSource({
    podRoot: POD_ROOT,
    auth: { accessToken: TOKEN },
    fetch: fetchImpl,
  });
  return new SolidStorageRepository({
    dataSource: ds,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });
};

/** A repository with one registered extension, so every key maps to exactly one URL. */
const makeJsonRepo = (fetchImpl: typeof fetch = mockFetch): SolidStorageRepository =>
  new SolidStorageRepository({
    dataSource: new SolidDataSource({ podRoot: POD_ROOT, auth: { accessToken: TOKEN }, fetch: fetchImpl }),
    serializerRegistry: { json: serializerRegistry.json } as never,
    defaultFileExtension: 'json',
  });

/** Another client's write, straight into the Pod. */
const writeElsewhere = (url: string, content: string): void => {
  resources.set(url, { url, content, contentType: 'application/octet-stream', etag: '"elsewhere"' });
};

beforeEach(() => {
  mock = createMockSolid();
  resources = mock.resources;
  containers = mock.containers;
  putCount = 0;
  deleteCount = 0;
  containerGetCount = 0;
  lastListingTurtle = null;
});

afterEach(() => {
  resources.clear();
  containers.clear();
});

// ---------------------------------------------------------------------------
// Turtle parser/helpers — unit tests
// ---------------------------------------------------------------------------

describe('Turtle parser', () => {
  it('extracts ldp:contains triples and rdf:type discriminators', () => {
    const ttl = `
      @prefix ldp: <http://www.w3.org/ns/ldp#>.
      @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>.

      <> a ldp:BasicContainer, ldp:Container;
         ldp:contains <hello.md>, <notes/>.

      <hello.md> a ldp:Resource.
      <notes/>   a ldp:BasicContainer.
    `;
    const triples = parseTurtle(ttl, 'https://alice.pod.test/contentia/');
    const contains = triples
      .filter(t => t.predicate === 'http://www.w3.org/ns/ldp#contains')
      .map(t => t.object);
    expect(contains).toContain('https://alice.pod.test/contentia/hello.md');
    expect(contains).toContain('https://alice.pod.test/contentia/notes/');
  });

  it('uses the `a` keyword as shorthand for rdf:type', () => {
    const ttl = `<x> a <Type>.`;
    const triples = parseTurtle(ttl, 'https://example.com/');
    expect(triples).toHaveLength(1);
    expect(triples[0]?.predicate).toBe('http://www.w3.org/1999/02/22-rdf-syntax-ns#type');
    expect(triples[0]?.object).toBe('https://example.com/Type');
  });

  it('resolves relative IRIs against a base', () => {
    expect(resolveIri('https://a.test/contentia/', 'foo.md'))
      .toBe('https://a.test/contentia/foo.md');
    expect(resolveIri('https://a.test/contentia/x/', '../y/z'))
      .toBe('https://a.test/contentia/x/../y/z'); // unresolved `..` is fine for LDP needs
    expect(resolveIri('https://a.test/contentia/', '/abs/path'))
      .toBe('https://a.test/abs/path');
    expect(resolveIri('https://a.test/contentia/', 'https://other/x'))
      .toBe('https://other/x');
  });

  it('round-trips through serializeTurtle + parseTurtle', () => {
    const triples: TurtleTriple[] = [
      { subject: 'https://x.test/a/', predicate: 'http://www.w3.org/ns/ldp#contains', object: 'https://x.test/a/foo' },
      {
        subject: 'https://x.test/a/foo',
        predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
        object: 'http://www.w3.org/ns/ldp#Resource',
      },
    ];
    const ttl = serializeTurtle(triples, { baseIri: 'https://x.test/a/' });
    const reparsed = parseTurtle(ttl, 'https://x.test/a/');
    expect(reparsed).toHaveLength(2);
    const contains = reparsed.find(t => t.predicate === 'http://www.w3.org/ns/ldp#contains');
    expect(contains?.object).toBe('https://x.test/a/foo');
  });
});

// ---------------------------------------------------------------------------
// Repository tests
// ---------------------------------------------------------------------------

describe('SolidStorageRepository', () => {
  it('createObject + getObject round-trip stores resource at URL with the right Content-Type', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');

    const stored = resources.get(`${POD_ROOT}notes/hello.md`);
    expect(stored).toBeDefined();
    expect(stored?.content).toBe('hi');
    expect(stored?.contentType).toBe('text/markdown');

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject auto-creates ancestor containers (LDP requires parent containers)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c/deep', content: { body: 'x' } }),
    );
    expect(containers.has(`${POD_ROOT}a/`)).toBe(true);
    expect(containers.has(`${POD_ROOT}a/b/`)).toBe(true);
    expect(containers.has(`${POD_ROOT}a/b/c/`)).toBe(true);
    expect(resources.has(`${POD_ROOT}a/b/c/deep.md`)).toBe(true);
  });

  it('createObject uses If-None-Match: * for create-only semantics', async () => {
    // Sniff the PUT headers.
    let lastPutHeaders: Record<string, string> | null = null;
    const sniff: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'PUT') {
        lastPutHeaders = (init?.headers as Record<string, string>) ?? null;
      }
      return mockFetch(input, init);
    };
    const repo = makeRepo(sniff);
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // The PUT for the FILE itself uses If-None-Match: * (container PUTs may or may not).
    // Find the most recent PUT to a resource URL (no trailing /).
    expect(lastPutHeaders?.['If-None-Match']).toBe('*');
  });

  it('createObject rejects duplicates via HTTP 412 → EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('updateObject overwrites in place (no If-None-Match)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    expect(resources.get(`${POD_ROOT}notes/x.md`)?.content).toBe('b');
  });

  it('listAtomSummaries GETs Turtle from the container and parses ldp:contains', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    containerGetCount = 0;
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(containerGetCount).toBe(1);

    // The Turtle response was parsed — assert the relevant predicate appears.
    expect(lastListingTurtle).toContain('ldp:contains');

    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('removeAtoms does N parallel DELETEs (no LDP bulk primitive — documented)', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    deleteCount = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // Honest: 3 separate DELETEs — LDP has no native bulk endpoint.
    expect(deleteCount).toBe(3);
    expect(resources.size).toBe(0);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms DELETEs an empty LDP container (folder) and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    expect(containers.has(`${POD_ROOT}empty-folder/`)).toBe(true);

    deleteCount = 0;
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(deleteCount).toBe(1);
    expect(containers.has(`${POD_ROOT}empty-folder/`)).toBe(false);
  });

  it('removeAtoms emits ForbiddenError for a non-empty LDP container (folder with children)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));
    // notes/ container has a child resource — should be refused.
    expect(containers.has(`${POD_ROOT}notes/`)).toBe(true);

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // Container must still exist.
    expect(containers.has(`${POD_ROOT}notes/`)).toBe(true);
  });

  it('createFolder creates an LDP basic container at <url/>', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect(containers.has(`${POD_ROOT}empty/`)).toBe(true);
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('createFolder is idempotent (412 swallowed via existence probe)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    putCount = 0;
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    // The second call HEAD-probes and finds the container exists, so no PUT.
    expect(putCount).toBe(0);
  });

  it('getFolder fails for a missing container', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found/i);
  });

  it('container URLs end in `/`; resource URLs do not (LDP convention)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    // Resource: no trailing slash, stored in `resources`.
    expect(resources.has(`${POD_ROOT}notes/hello.md`)).toBe(true);
    expect(containers.has(`${POD_ROOT}notes/hello.md`)).toBe(false);
    // Container: trailing slash, stored in `containers`.
    expect(containers.has(`${POD_ROOT}notes/`)).toBe(true);
    expect(resources.has(`${POD_ROOT}notes/`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------

type Intercept = (url: string, method: string, init?: RequestInit) => Response | Promise<Response> | undefined;

/** A fetch that answers from `intercept` when it returns a response, otherwise from the Pod. */
const intercepting = (intercept: Intercept): typeof fetch => async (input, init) => {
  const url = typeof input === 'string' ? input : (input as URL).toString();
  const answer = await intercept(url, (init?.method ?? 'GET').toUpperCase(), init);
  return answer ?? mockFetch(input, init);
};

const unavailable = () => new Response('upstream down', { status: 503 });

describe('SolidStorageRepository lookups', () => {
  it('a failed existence probe fails getObject with the mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const repo = makeRepo(
      intercepting((url, method) => method === 'HEAD' && url.endsWith('x.md') ? unavailable() : undefined),
    );
    await expect(ContentiaTask.runPromise(repo.getObject('notes/x'))).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('a failed existence probe stops createObject before it writes anything', async () => {
    const repo = makeRepo(
      intercepting(url => url.endsWith('x.md') || url.endsWith('x.json') ? unavailable() : undefined),
    );
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(putCount).toBe(0);
    expect(resources.size).toBe(0);
  });

  it('treats 410 Gone like 404: the key is free', async () => {
    const repo = makeRepo(
      intercepting((url, method) =>
        method === 'HEAD' && url.endsWith('x.json') ? new Response(null, { status: 410 }) : undefined
      ),
    );
    await expect(ContentiaTask.runPromise(repo.getObject('notes/x'))).rejects.toBeInstanceOf(NotFoundError);
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    expect(created.content).toEqual({ body: 'a' });
  });
});

describe('SolidStorageRepository revisions', () => {
  it('reports the ETag as revisionId, and leaves it undefined when the server sends none', async () => {
    const created = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    expect(created.metadata?.revisionId).toBe(resources.get(`${POD_ROOT}notes/x.md`)?.etag);

    const withoutEtags = makeRepo(async (input, init) => {
      const response = await mockFetch(input, init);
      const headers = new Headers(response.headers);
      headers.delete('etag');
      return new Response(response.body, { status: response.status, headers });
    });
    const fetched = await ContentiaTask.runPromise(withoutEtags.getObject('notes/x'));
    expect(fetched.metadata?.revisionId).toBeUndefined();
  });

  it('updateObject with a stale revisionId fails with VersionMismatchError and leaves the resource alone', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(resources.get(`${POD_ROOT}notes/x.md`)?.content).toBe('b');
  });

  it('rejects a stale revisionId even when the server ignores If-Match', async () => {
    const created = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(makeRepo().updateObject({ key: 'notes/x', content: { body: 'b' } }));
    // A server that doesn't conform to RFC 9110: drop If-Match before it reaches the Pod.
    const ignoresIfMatch = makeRepo(async (input, init) => {
      const { 'If-Match': _ignored, ...headers } = (init?.headers as Record<string, string> | undefined) ?? {};
      return mockFetch(input, { ...init, headers });
    });
    await expect(
      ContentiaTask.runPromise(
        ignoresIfMatch.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(resources.get(`${POD_ROOT}notes/x.md`)?.content).toBe('b');
  });

  it('updateObject with the current revisionId sends it as If-Match and succeeds', async () => {
    let ifMatch: string | undefined;
    const repo = makeRepo(intercepting((url, method, init) => {
      if (method === 'PUT' && url.endsWith('x.md')) ifMatch = (init?.headers as Record<string, string>)['If-Match'];
      return undefined;
    }));
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: created.metadata }),
    );
    expect(ifMatch).toBe(created.metadata?.revisionId);
    expect(updated.content).toEqual({ body: 'b' });
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('a write that loses the If-Match race fails with VersionMismatchError', async () => {
    const created = await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // Another writer updates the resource after the repository's probe, just before its PUT.
    const repo = makeRepo(intercepting((url, method) => {
      if (method === 'PUT' && url === `${POD_ROOT}notes/x.md`) writeElsewhere(url, 'other');
      return undefined;
    }));
    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(resources.get(`${POD_ROOT}notes/x.md`)?.content).toBe('other');
  });
});

describe('SolidStorageRepository concurrent writes', () => {
  it('declares create enforced only when each key maps to one URL', async () => {
    const single = await ContentiaTask.runPromise(makeJsonRepo().getCapabilities());
    expect(single.writePreconditions).toMatchObject({
      ifAbsent: 'enforced',
      ifVersion: 'enforced',
      ifEmpty: 'enforced',
    });
    // `md` and `json` registered: a racing create under the other extension goes to another URL.
    const multi = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(multi.writePreconditions.ifAbsent).toBe('best-effort');
  });

  it('a create that loses the If-None-Match race fails with EntryAlreadyExistsError', async () => {
    // Another writer creates the resource after the repository's probe, just before its PUT.
    const repo = makeJsonRepo(intercepting((url, method) => {
      if (method === 'PUT' && url === `${POD_ROOT}notes/x.json`) writeElsewhere(url, '{"by":"other"}');
      return undefined;
    }));
    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { by: 'repo' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(resources.get(`${POD_ROOT}notes/x.json`)?.content).toBe('{"by":"other"}');
  });
});

describe('SolidStorageRepository stored content', () => {
  it('fails getObject with InvalidData when the stored content does not parse', async () => {
    writeElsewhere(`${POD_ROOT}notes/broken.json`, '{not json');
    await expect(ContentiaTask.runPromise(makeRepo().getObject('notes/broken'))).rejects.toBeInstanceOf(InvalidData);
  });

  it('fails createOrUpdateObject without content and leaves the existing object alone', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/kept', content: { body: 'kept' } }));
    const puts = putCount;

    await expect(
      ContentiaTask.runPromise(repo.createOrUpdateObject({ type: 'object', key: 'notes/kept' } as never)),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(putCount).toBe(puts);
    expect((await ContentiaTask.runPromise(repo.getObject('notes/kept'))).content).toEqual({ body: 'kept' });
  });
});

describe('SolidStorageRepository depth listings', () => {
  it('skips a nested container that 404s mid-walk, with a recoverable NotFoundError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'c' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/d/e', content: { body: 'e' } }));

    const walking = makeRepo(
      intercepting((url, method) =>
        method === 'GET' && url === `${POD_ROOT}a/b/` ? new Response('gone', { status: 404 }) : undefined
      ),
    );
    const collected = await ContentiaStream.runPromiseCollect(
      walking.listAtomSummaries('a', { depth: 3, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key).sort()).toEqual(['a/b', 'a/d', 'a/d/e']);
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('fails the listing when a nested container fails for any other reason', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c', content: { body: 'c' } }));

    const walking = makeRepo(
      intercepting((url, method) => method === 'GET' && url === `${POD_ROOT}a/b/` ? unavailable() : undefined),
    );
    await expect(
      ContentiaStream.runPromiseCollect(walking.listAtomSummaries('a', { depth: 3, pagination: PAGE })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('SolidStorageRepository removeAtoms failures', () => {
  it('reports a failed probe with its mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'notes' }));
    const repo = makeRepo(
      intercepting((url, method) => method === 'HEAD' && url.includes('notes') ? unavailable() : undefined),
    );
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect(containers.has(`${POD_ROOT}notes/`)).toBe(true);
  });

  it('does not delete a container whose listing failed', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }),
    );
    const repo = makeRepo(
      intercepting((url, method) => method === 'GET' && url === `${POD_ROOT}notes/` ? unavailable() : undefined),
    );
    deleteCount = 0;
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
    expect(deleteCount).toBe(0);
  });

  it('reports a container that gained a child before its DELETE (409) as ForbiddenError', async () => {
    await ContentiaTask.runPromise(makeRepo().createFolder({ type: 'folder', key: 'notes' }));
    const repo = makeRepo(intercepting((url, method) => {
      if (method === 'DELETE' && url === `${POD_ROOT}notes/`) {
        resources.set(`${POD_ROOT}notes/late.md`, {
          url: `${POD_ROOT}notes/late.md`,
          content: '',
          contentType: 'text/markdown',
          etag: '"late"',
        });
      }
      return undefined;
    }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(containers.has(`${POD_ROOT}notes/`)).toBe(true);
    expect(resources.has(`${POD_ROOT}notes/late.md`)).toBe(true);
  });
});
