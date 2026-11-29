import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import * as Effect from 'effect/Effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { jsonSerializer } from '../../../../serializers/storage-serializers-json/index.js';
import { createMockWebDavServer } from '../../testing.js';
import type { WebDavConfig } from '../datasources/webdav-datasource.js';
import { WebDavStorageRepository } from './webdav-storage-repository.js';

const ROOT_PATH = '/dav';

const segmentsOf = (path: string): string[] => path.split('/').filter(s => s.length > 0);

/** The shared in-memory WebDAV server; `propfindOverrides` maps a server path to the status `PROPFIND` answers. */
const createMockServer = (propfindOverrides: ReadonlyMap<string, number> = new Map()) =>
  createMockWebDavServer({ propfindOverrides });

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let server: ReturnType<typeof createMockServer>;

beforeEach(() => {
  server = createMockServer();
});

afterEach(() => {
  server.store.clear();
});

const mdSerializer = {
  format: { mediaType: 'text/markdown' } as never,
  serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
  deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
};

const yamlSerializer = {
  format: { mediaType: 'application/yaml' } as never,
  serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
  deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
};

const makeRepo = (srv: ReturnType<typeof createMockServer> = server) => {
  const config: WebDavConfig = {
    baseUrl: `http://dav.test${ROOT_PATH}`,
    fetch: srv.fetch,
  };
  return new WebDavStorageRepository(
    config,
    { md: mdSerializer },
    'md',
  );
};

const seedFile = (relPath: string, content = ''): void => {
  const full = `${ROOT_PATH}/${relPath}`;
  const parents = segmentsOf(relPath).slice(0, -1);
  for (let i = 1; i <= parents.length; i++) {
    const parentPath = `${ROOT_PATH}/${parents.slice(0, i).join('/')}`;
    if (!server.store.has(parentPath)) {
      server.store.set(parentPath, {
        isCollection: true,
        content: '',
        ctime: new Date(0),
        mtime: new Date(0),
      });
    }
  }
  server.store.set(full, {
    isCollection: false,
    content,
    ctime: new Date(0),
    mtime: new Date(0),
  });
};

// ---------------------------------------------------------------------------
// Tests — mirror the filesystem repository's contract suite.
// ---------------------------------------------------------------------------

describe('WebDavStorageRepository natural ordering', () => {
  it('sorts numeric filenames naturally (2 before 10)', async () => {
    seedFile('1.md');
    seedFile('2.md');
    seedFile('10.md');
    seedFile('11.md');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['1', '2', '10', '11']);
  });

  it('sorts mixed numeric/alpha names naturally', async () => {
    seedFile('invoice-2.md');
    seedFile('invoice-10.md');
    seedFile('invoice-1.md');

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['invoice-1', 'invoice-2', 'invoice-10']);
  });
});

describe('WebDavStorageRepository pagination total', () => {
  it('listAtomSummaries Done.total reflects aggregate count, not page count', async () => {
    for (let i = 1; i <= 5; i++) seedFile(`item-${i}.md`);

    const repo = makeRepo();
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { page: 1, perPage: 2 } }),
    );

    expect(collected.data).toHaveLength(2);
    expect(collected.done).toEqual({ total: 5 });
  });
});

describe('WebDavStorageRepository listing a missing folder', () => {
  it('listAtomSummaries yields no data and a NotFoundError as a recoverable error', async () => {
    const repo = makeRepo();
    const stream = repo.listAtomSummaries('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } });
    const collected = await Effect.runPromise(ContentiaStream.runCollect(stream));

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('listAtoms yields no data and a NotFoundError as a recoverable error', async () => {
    const repo = makeRepo();
    const stream = repo.listAtoms('does/not/exist', { depth: 1, pagination: { offset: 0, limit: 100 } });
    const collected = await Effect.runPromise(ContentiaStream.runCollect(stream));

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });
});

describe('WebDavStorageRepository CRUD round-trip', () => {
  it('creates, reads, updates and deletes an object', async () => {
    const repo = makeRepo();

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });
    expect(server.store.has(`${ROOT_PATH}/hello.md`)).toBe(true);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'hello', content: { body: 'updated' } }),
    );
    expect(updated.content).toEqual({ body: 'updated' });
    expect(server.store.get(`${ROOT_PATH}/hello.md`)?.content).toBe('updated');

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['hello']));
    expect(removed.data).toEqual(['hello']);
    expect(removed.done).toEqual({ removed: 1, skipped: 0 });
    expect(server.store.has(`${ROOT_PATH}/hello.md`)).toBe(false);
  });

  it('createFolder creates a collection and refuses to delete it while non-empty', async () => {
    const repo = makeRepo();

    const folder = await ContentiaTask.runPromise(
      repo.createFolder({ type: 'folder', key: 'notes' }),
    );
    expect(folder).toMatchObject({ type: 'folder', key: 'notes' });
    expect(server.store.get(`${ROOT_PATH}/notes`)?.isCollection).toBe(true);

    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'x' } }),
    );

    const attempt = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(attempt.data).toEqual([]);
    expect(attempt.done.skipped).toBe(1);
    expect(attempt.recoverableErrors).toHaveLength(1);
  });
});

describe('WebDavStorageRepository — getCapabilities', () => {
  it('returns a compatibilityDate string and a pagination object', async () => {
    const repo = makeRepo();
    const caps = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(typeof caps.compatibilityDate).toBe('string');
    expect(caps.compatibilityDate.length).toBeGreaterThan(0);
    expect(caps.pagination).toBeDefined();
    expect(caps.pagination.supported).toBe(true);
  });
});

describe('WebDavStorageRepository — non-404 PROPFIND errors surface as recoverableErrors', () => {
  it('listAtomSummaries: 403 on root PROPFIND emits a ForbiddenError', async () => {
    const srv = createMockServer(new Map([[`${ROOT_PATH}`, 403]]));
    const repo = makeRepo(srv);

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } })),
    );

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('listAtoms: 403 on root PROPFIND emits a ForbiddenError', async () => {
    const srv = createMockServer(new Map([[`${ROOT_PATH}`, 403]]));
    const repo = makeRepo(srv);

    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(repo.listAtoms('', { depth: 1, pagination: { offset: 0, limit: 100 } })),
    );

    expect(collected.data).toEqual([]);
    expect(collected.done).toEqual({ total: 0 });
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('listAtomSummaries: 403 on a nested collection PROPFIND emits a ForbiddenError alongside top-level results', async () => {
    // Root contains a top-level file and a subfolder; the subfolder's PROPFIND returns 403.
    const nestedPath = `${ROOT_PATH}/docs/private`;
    const srv = createMockServer(new Map([[nestedPath, 403]]));

    // Seed: /dav/docs/ (collection), /dav/docs/private/ (collection — real, but PROPFIND blocked),
    //       /dav/docs/public.md (file).
    srv.store.set(`${ROOT_PATH}/docs`, {
      isCollection: true,
      content: '',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    srv.store.set(nestedPath, {
      isCollection: true,
      content: '',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    srv.store.set(`${ROOT_PATH}/docs/public.md`, {
      isCollection: false,
      content: 'hello',
      ctime: new Date(0),
      mtime: new Date(0),
    });

    const repo = makeRepo(srv);

    // depth: 2 so the repo recurses into the private/ subfolder.
    const collected = await Effect.runPromise(
      ContentiaStream.runCollect(
        repo.listAtomSummaries('docs', { depth: 2, pagination: { offset: 0, limit: 100 } }),
      ),
    );

    // The top-level public.md and the private/ folder-summary are returned.
    expect(collected.data.map(s => s.key)).toContain('docs/public');
    expect(collected.data.some(s => s.key === 'docs/private' && s.type === 'folder-summary')).toBe(true);
    // The 403 on docs/private/ surfaces as a ForbiddenError.
    expect(collected.recoverableErrors).toHaveLength(1);
    expect(collected.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });
});

// ---------------------------------------------------------------------------
// Custom determineExtension callback
// ---------------------------------------------------------------------------

describe('WebDavStorageRepository — custom determineExtension', () => {
  it('uses the extension returned by the callback when it is registered', async () => {
    const config: WebDavConfig = { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: server.fetch };
    const repo = new WebDavStorageRepository(
      config,
      { md: mdSerializer, yaml: yamlSerializer },
      'md',
      (_key, _ctx) => 'yaml',
    );

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'doc', content: { body: 'hello' } }),
    );

    expect(created.key).toBe('doc');
    expect(server.store.has(`${ROOT_PATH}/doc.yaml`)).toBe(true);
    expect(server.store.has(`${ROOT_PATH}/doc.md`)).toBe(false);
  });

  it('falls back to defaultFileExtension when the callback returns undefined', async () => {
    const config: WebDavConfig = { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: server.fetch };
    const repo = new WebDavStorageRepository(
      config,
      { md: mdSerializer },
      'md',
      (_key, _ctx) => undefined,
    );

    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'doc', content: { body: 'hello' } }),
    );

    expect(server.store.has(`${ROOT_PATH}/doc.md`)).toBe(true);
  });

  it('fails with BadRequestError when the callback returns an unregistered extension', async () => {
    const config: WebDavConfig = { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: server.fetch };
    const repo = new WebDavStorageRepository(
      config,
      { md: mdSerializer },
      'md',
      (_key, _ctx) => 'xlsx',
    );

    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'doc', content: { body: 'hello' } }),
      ),
    ).rejects.toBeInstanceOf(BadRequestError);

    expect(server.store.has(`${ROOT_PATH}/doc.xlsx`)).toBe(false);
    expect(server.store.has(`${ROOT_PATH}/doc.md`)).toBe(false);
  });

  it('also fails with BadRequestError in createOrUpdateObject for an unregistered extension on a new key', async () => {
    const config: WebDavConfig = { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: server.fetch };
    const repo = new WebDavStorageRepository(
      config,
      { md: mdSerializer },
      'md',
      (_key, _ctx) => 'xlsx',
    );

    await expect(
      ContentiaTask.runPromise(
        repo.createOrUpdateObject({ type: 'object', key: 'doc', content: { body: 'hello' } }),
      ),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

// ---------------------------------------------------------------------------
// basePath round-trip
// ---------------------------------------------------------------------------

describe('WebDavStorageRepository — basePath round-trip', () => {
  it('createObject writes under basePath and getObject reads back with the short key', async () => {
    const baseSrv = createMockServer();
    // Pre-seed the basePath subcollection; the repo does not MKCOL the root itself
    baseSrv.store.set(`${ROOT_PATH}/content`, {
      isCollection: true,
      content: '',
      ctime: new Date(0),
      mtime: new Date(0),
    });

    const repo = new WebDavStorageRepository(
      { baseUrl: `http://dav.test${ROOT_PATH}`, basePath: 'content', fetch: baseSrv.fetch },
      { md: mdSerializer },
      'md',
    );

    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }),
    );

    // Key returned is relative to the basePath root, not the server absolute path
    expect(created.key).toBe('hello');
    expect(created.content).toEqual({ body: 'hi' });

    // On the server the file is stored under the basePath subfolder
    expect(baseSrv.store.has(`${ROOT_PATH}/content/hello.md`)).toBe(true);
    // Not at the naive location that ignores basePath
    expect(baseSrv.store.has(`${ROOT_PATH}/hello.md`)).toBe(false);

    // getObject can retrieve it by its short key
    const fetched = await ContentiaTask.runPromise(repo.getObject('hello'));
    expect(fetched.key).toBe('hello');
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('listAtomSummaries with basePath only surfaces children of the basePath folder', async () => {
    const baseSrv = createMockServer();
    // Pre-seed the basePath subcollection and a sibling at the server root
    baseSrv.store.set(`${ROOT_PATH}/content`, {
      isCollection: true,
      content: '',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    baseSrv.store.set(`${ROOT_PATH}/content/inside.md`, {
      isCollection: false,
      content: 'yes',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    // A file at the server root (outside basePath) — must not appear
    baseSrv.store.set(`${ROOT_PATH}/outside.md`, {
      isCollection: false,
      content: 'no',
      ctime: new Date(0),
      mtime: new Date(0),
    });

    const repo = new WebDavStorageRepository(
      { baseUrl: `http://dav.test${ROOT_PATH}`, basePath: 'content', fetch: baseSrv.fetch },
      { md: mdSerializer },
      'md',
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: { offset: 0, limit: 100 } }),
    );

    expect(collected.data.map(s => s.key)).toEqual(['inside']);
    expect(collected.done).toEqual({ total: 1 });
  });
});

// ---------------------------------------------------------------------------
// Write preconditions
// ---------------------------------------------------------------------------

const makeJsonRepo = (
  srv: ReturnType<typeof createMockWebDavServer>,
  conditionalRequests: boolean,
): WebDavStorageRepository =>
  new WebDavStorageRepository(
    { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: srv.fetch, conditionalRequests },
    { json: jsonSerializer },
    'json',
  );

/** Runs `inject` once, just before the server handles the first `method` request to `path`. */
const injectBefore = (
  srv: ReturnType<typeof createMockWebDavServer>,
  method: string,
  path: string,
  inject: () => void,
): void => {
  srv.beforeRequest = request => {
    if (request.method !== method || request.path !== path) return;
    srv.beforeRequest = undefined;
    inject();
  };
};

describe('WebDavStorageRepository — writePreconditions declaration', () => {
  it('claims nothing enforced unless the caller says the server honours conditional requests', async () => {
    const caps = await ContentiaTask.runPromise(makeJsonRepo(server, false).getCapabilities());
    expect(caps.writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('claims ifAbsent and ifVersion enforced with conditionalRequests and one registered extension', async () => {
    const caps = await ContentiaTask.runPromise(makeJsonRepo(server, true).getCapabilities());
    expect(caps.writePreconditions).toMatchObject({
      ifAbsent: 'enforced',
      ifVersion: 'enforced',
      ifEmpty: 'best-effort',
    });
  });

  it('keeps ifAbsent best-effort with several extensions: If-None-Match guards one file name', async () => {
    const repo = new WebDavStorageRepository(
      { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: server.fetch, conditionalRequests: true },
      { md: mdSerializer, yaml: yamlSerializer },
      'md',
    );
    const caps = await ContentiaTask.runPromise(repo.getCapabilities());
    expect(caps.writePreconditions.ifAbsent).toBe('best-effort');
    expect(caps.writePreconditions.ifVersion).toBe('enforced');
  });
});

describe('WebDavStorageRepository — revisionId', () => {
  it('is the getetag, and createObject, updateObject and getObject agree on it', async () => {
    const repo = makeJsonRepo(server, true);
    const created = await ContentiaTask.runPromise(repo.createObject({ key: 'doc', content: { v: 1 } }));
    expect(created.metadata?.revisionId).toBe(server.store.get(`${ROOT_PATH}/doc.json`)?.etag);

    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'doc', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
    );
    expect(updated.metadata?.revisionId).toBe(server.store.get(`${ROOT_PATH}/doc.json`)?.etag);
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    const read = await ContentiaTask.runPromise(repo.getObject('doc'));
    expect(read.metadata?.revisionId).toBe(updated.metadata?.revisionId);
  });

  it('sends If-None-Match: * on create and If-Match on a revision-checked update', async () => {
    const sent: Array<{ method: string, headers: Record<string, string> }> = [];
    const spy: typeof fetch = async (input, init) => {
      sent.push({ method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } });
      return server.fetch(input, init);
    };
    const repo = new WebDavStorageRepository(
      { baseUrl: `http://dav.test${ROOT_PATH}`, fetch: spy },
      { json: jsonSerializer },
      'json',
    );
    const created = await ContentiaTask.runPromise(repo.createObject({ key: 'doc', content: { v: 1 } }));
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'doc', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'doc', content: { v: 3 } }));

    const puts = sent.filter(r => r.method === 'PUT').map(r => r.headers);
    expect(puts[0]?.['If-None-Match']).toBe('*');
    expect(puts[1]?.['If-Match']).toBe(created.metadata?.revisionId);
    expect(puts[2]?.['If-Match']).toBeUndefined();
  });

  it('without conditionalRequests, a stale revisionId still fails when nothing races the check', async () => {
    const ignoring = createMockWebDavServer({ conditionalRequests: false });
    const repo = makeJsonRepo(ignoring, false);
    const created = await ContentiaTask.runPromise(repo.createObject({ key: 'doc', content: { v: 1 } }));
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'doc', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
    );

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'doc', content: { v: 3 }, metadata: { revisionId: created.metadata?.revisionId } }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(JSON.parse(ignoring.store.get(`${ROOT_PATH}/doc.json`)!.content)).toEqual({ v: 2 });
  });

  it('refuses a revision-checked update of a resource the server reports no ETag for', async () => {
    server.store.set(`${ROOT_PATH}/doc.json`, {
      isCollection: false,
      content: '{"v":1}',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    const repo = makeJsonRepo(server, true);
    expect((await ContentiaTask.runPromise(repo.getObject('doc'))).metadata?.revisionId).toBeUndefined();

    await expect(
      ContentiaTask.runPromise(repo.updateObject({ key: 'doc', content: { v: 2 }, metadata: { revisionId: '"1"' } })),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(server.store.get(`${ROOT_PATH}/doc.json`)?.content).toBe('{"v":1}');
  });
});

describe('WebDavStorageRepository — concurrent writes', () => {
  it('ifAbsent: a file written between the existence check and the PUT makes createObject fail', async () => {
    const repo = makeJsonRepo(server, true);
    const target = `${ROOT_PATH}/race.json`;
    injectBefore(server, 'PUT', target, () => {
      server.store.set(target, {
        isCollection: false,
        content: '{"winner":"other"}',
        ctime: new Date(),
        mtime: new Date(),
        etag: server.nextEtag(),
      });
    });

    await expect(
      ContentiaTask.runPromise(repo.createObject({ key: 'race', content: { winner: 'repo' } })),
    ).rejects.toBeInstanceOf(EntryAlreadyExistsError);
    expect(server.store.get(target)?.content).toBe('{"winner":"other"}');
  });

  it('ifVersion: a write between the revision check and the PUT makes updateObject fail', async () => {
    const repo = makeJsonRepo(server, true);
    const created = await ContentiaTask.runPromise(repo.createObject({ key: 'race', content: { v: 1 } }));
    const target = `${ROOT_PATH}/race.json`;
    injectBefore(server, 'PUT', target, () => {
      const current = server.store.get(target)!;
      server.store.set(target, { ...current, content: '{"v":"other"}', etag: server.nextEtag() });
    });

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'race', content: { v: 2 }, metadata: { revisionId: created.metadata?.revisionId } }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    expect(server.store.get(target)?.content).toBe('{"v":"other"}');
  });
});

describe('WebDavStorageRepository — stored content that does not parse', () => {
  it('getObject fails with InvalidData', async () => {
    server.store.set(`${ROOT_PATH}/broken.json`, {
      isCollection: false,
      content: '{ not json',
      ctime: new Date(0),
      mtime: new Date(0),
    });
    const repo = makeJsonRepo(server, true);

    const error = await ContentiaTask.runPromise(repo.getObject('broken')).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((error as { code?: unknown }).code).toBe(InvalidData.CODE);
  });
});
