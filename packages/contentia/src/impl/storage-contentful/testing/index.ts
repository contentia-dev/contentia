import type { StorageContractCase } from 'contentia/storage/testing';

import { ContentfulStorageRepository } from '../contentful-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Contentful Management API. Handles content types (create,
// activate, get, list) and entries (create, update, get, list, delete), and
// models what the CMA enforces:
//
// - an unknown content type or entry is a 404;
// - an entry can only be created under an existing, activated content type;
// - updating or deleting an entry needs `X-Contentful-Version` to match the
//   entry's `sys.version`, or it fails with 409; each write bumps the version;
// - a `PUT` to an existing entry id without `X-Contentful-Version` is an
//   update without the version, so it fails with 409 too: create-with-id
//   never overwrites;
// - there is no way to delete a content type that still has entries
//   (Contentful refuses to deactivate it); the mock exposes no content-type
//   delete at all, as the repository never sends one;
// - collection endpoints page with `skip` / `limit` (at most 1000);
// - every request needs the bearer token.
// ---------------------------------------------------------------------------

export const SPACE_ID = 'test-space';
export const ENV_ID = 'master';
export const DEFAULT_LOCALE = 'en-US';
export const API_URL = 'https://contentful-mock.test';
export const ACCESS_TOKEN = 'test-token';

export interface MockContentType {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly publishedVersion?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MockEntry {
  readonly id: string;
  readonly contentTypeId: string;
  readonly version: number;
  readonly fields: Record<string, Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const headerOf = (init: RequestInit | undefined, name: string): string | undefined => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
  return undefined;
};

const cmaError = (status: number, id: string, message: string) =>
  new Response(JSON.stringify({ sys: { type: 'Error', id }, message }), {
    status,
    headers: { 'Content-Type': 'application/vnd.contentful.management.v1+json' },
  });

export const createMockContentful = () => {
  const contentTypes = new Map<string, MockContentType>();
  const entries = new Map<string, MockEntry>();
  const requests: Array<{ method: string, url: string }> = [];
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const now = () => new Date(clock += 1000).toISOString();

  const ctEnvelope = (ct: MockContentType) => ({
    sys: {
      id: ct.id,
      type: 'ContentType',
      version: ct.version,
      publishedVersion: ct.publishedVersion,
      createdAt: ct.createdAt,
      updatedAt: ct.updatedAt,
    },
    name: ct.name,
    fields: [],
  });

  const entryEnvelope = (entry: MockEntry) => ({
    sys: {
      id: entry.id,
      type: 'Entry',
      version: entry.version,
      contentType: { sys: { id: entry.contentTypeId } },
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    },
    fields: entry.fields,
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/vnd.contentful.management.v1+json' },
    });

  const page = <T>(items: T[], url: URL) => {
    const skip = Number(url.searchParams.get('skip') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 100);
    if (limit > 1000) return cmaError(400, 'BadRequest', 'limit must be at most 1000');
    return json({ items: items.slice(skip, skip + limit), total: items.length, skip, limit });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, url: url.toString() });
    if (headerOf(init, 'Authorization') !== `Bearer ${ACCESS_TOKEN}`) {
      return cmaError(401, 'AccessTokenInvalid', 'The access token you sent could not be found or is invalid.');
    }
    const envPrefix = `/spaces/${SPACE_ID}/environments/${ENV_ID}`;
    if (!url.pathname.startsWith(envPrefix)) return cmaError(404, 'NotFound', 'The resource could not be found.');
    const path = url.pathname.slice(envPrefix.length);

    // ---- Content types -------------------------------------------------
    if (path === '/content_types' && method === 'GET') {
      return page([...contentTypes.values()].map(ctEnvelope), url);
    }
    const ctMatch = path.match(/^\/content_types\/([^/]+)$/);
    const ctPublishedMatch = path.match(/^\/content_types\/([^/]+)\/published$/);

    if (ctMatch && method === 'GET') {
      const ct = contentTypes.get(decodeURIComponent(ctMatch[1]!));
      return ct ? json(ctEnvelope(ct)) : cmaError(404, 'NotFound', 'The resource could not be found.');
    }
    if (ctMatch && method === 'PUT') {
      const id = decodeURIComponent(ctMatch[1]!);
      const body = JSON.parse((init?.body as string) ?? '{}') as { name: string };
      const existing = contentTypes.get(id);
      if (existing && Number(headerOf(init, 'X-Contentful-Version')) !== existing.version) {
        return cmaError(409, 'VersionMismatch', 'Version mismatch');
      }
      const ts = now();
      const ct: MockContentType = existing
        ? { ...existing, name: body.name, version: existing.version + 1, updatedAt: ts }
        : { id, name: body.name, version: 1, createdAt: ts, updatedAt: ts };
      contentTypes.set(id, ct);
      return json(ctEnvelope(ct), existing ? 200 : 201);
    }
    if (ctPublishedMatch && method === 'PUT') {
      const id = decodeURIComponent(ctPublishedMatch[1]!);
      const ct = contentTypes.get(id);
      if (!ct) return cmaError(404, 'NotFound', 'The resource could not be found.');
      if (Number(headerOf(init, 'X-Contentful-Version')) !== ct.version) {
        return cmaError(409, 'VersionMismatch', 'Version mismatch');
      }
      const next: MockContentType = { ...ct, publishedVersion: ct.version, version: ct.version + 1, updatedAt: now() };
      contentTypes.set(id, next);
      return json(ctEnvelope(next));
    }

    // ---- Entries -------------------------------------------------------
    if (path === '/entries' && method === 'GET') {
      const contentTypeId = url.searchParams.get('content_type');
      const matched = [...entries.values()].filter(e => !contentTypeId || e.contentTypeId === contentTypeId);
      return page(matched.map(entryEnvelope), url);
    }
    const entryMatch = path.match(/^\/entries\/([^/]+)$/);
    if (entryMatch && method === 'GET') {
      const entry = entries.get(decodeURIComponent(entryMatch[1]!));
      return entry ? json(entryEnvelope(entry)) : cmaError(404, 'NotFound', 'The resource could not be found.');
    }
    if (entryMatch && method === 'PUT') {
      const id = decodeURIComponent(entryMatch[1]!);
      const body = JSON.parse((init?.body as string) ?? '{}') as { fields: Record<string, Record<string, unknown>> };
      const existing = entries.get(id);
      const ts = now();

      if (!existing) {
        const ctId = headerOf(init, 'X-Contentful-Content-Type');
        const ct = ctId ? contentTypes.get(ctId) : undefined;
        if (!ct || ct.publishedVersion === undefined) {
          return cmaError(422, 'ValidationFailed', 'Validation error: unknown or inactive content type');
        }
        const entry: MockEntry = {
          id,
          contentTypeId: ct.id,
          version: 1,
          fields: body.fields ?? {},
          createdAt: ts,
          updatedAt: ts,
        };
        entries.set(id, entry);
        return json(entryEnvelope(entry), 201);
      }
      if (Number(headerOf(init, 'X-Contentful-Version')) !== existing.version) {
        return cmaError(409, 'VersionMismatch', 'Version mismatch');
      }
      const updated: MockEntry = {
        ...existing,
        fields: body.fields ?? {},
        version: existing.version + 1,
        updatedAt: ts,
      };
      entries.set(id, updated);
      return json(entryEnvelope(updated));
    }
    if (entryMatch && method === 'DELETE') {
      const id = decodeURIComponent(entryMatch[1]!);
      const entry = entries.get(id);
      if (!entry) return cmaError(404, 'NotFound', 'The resource could not be found.');
      if (Number(headerOf(init, 'X-Contentful-Version')) !== entry.version) {
        return cmaError(409, 'VersionMismatch', 'Version mismatch');
      }
      entries.delete(id);
      return new Response(null, { status: 204 });
    }

    return cmaError(404, 'NotFound', 'The resource could not be found.');
  };

  return {
    fetch: fetchImpl,
    contentTypes,
    entries,
    requests,
    /** An activated content type, as one made in the Contentful web app. */
    seedContentType: (id: string) => {
      const ts = now();
      contentTypes.set(id, { id, name: id, version: 2, publishedVersion: 1, createdAt: ts, updatedAt: ts });
    },
    seedEntry: (id: string, contentTypeId: string, fields: Record<string, unknown>) => {
      const ts = now();
      entries.set(id, {
        id,
        contentTypeId,
        version: 1,
        fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { [DEFAULT_LOCALE]: v }])),
        createdAt: ts,
        updatedAt: ts,
      });
    },
  };
};

export const contentfulContractCase: StorageContractCase = {
  name: 'ContentfulStorageRepository',
  missingFolderBehavior: 'warning',
  // Contentful's two-level key model (contentTypeId/entryId) is
  // incompatible with the contract test's nested key patterns
  // ("prefix/a", "prefix/b/c"). Skip the capabilities that require
  // nested keys or single-segment folder keys.
  skip: ['createFolder', 'listAtoms', 'listAtomSummaries', 'getAtom'],
  async makeRepo() {
    const mock = createMockContentful();
    // The contract writes under "contract-test/<id>"; that content type has
    // to exist before entries can be created in it.
    mock.seedContentType('contract-test');
    return new ContentfulStorageRepository({
      spaceId: SPACE_ID,
      environmentId: ENV_ID,
      defaultLocale: DEFAULT_LOCALE,
      auth: { accessToken: ACCESS_TOKEN },
      apiUrl: API_URL,
      fetch: mock.fetch,
    });
  },
};
