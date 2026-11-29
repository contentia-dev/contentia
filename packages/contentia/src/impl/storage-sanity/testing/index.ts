import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type SanityDocument, type SanityMutation } from '../sanity-datasource.js';
import { SanityStorageRepository } from '../sanity-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Sanity Content Lake. Handles the exact GROQ queries the repository
// emits (matched as literal strings; parsing GROQ in general is out of scope)
// and the mutations it sends to `/data/mutate`:
//
//   create             409 when a document with the `_id` exists
//   createIfNotExists  no-op when it exists
//   createOrReplace
//   patch              404 when missing; 409 when `ifRevisionID` isn't `_rev`
//   delete
//
// A request's mutations are one transaction: they all apply or, on the first
// failure, none do. Every document a transaction changes gets a new `_rev`.
// ---------------------------------------------------------------------------

export const PROJECT = 'proj';
export const DATASET = 'production';
export const API_URL = `https://mock.sanity.test`;
export const API_VERSION = 'v2024-09-01';

export interface StoredDoc extends SanityDocument {
  _rev: string;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * Sanity's transaction failure envelope: `type: 'mutationError'` with one
 * `items` entry per failed mutation. The repository reads only `description`;
 * the per-item `type` is filled in only where Sanity's docs name it.
 */
const mutationError = (
  status: number,
  index: number,
  id: string,
  description: string,
  type?: string,
): Response =>
  json(status, {
    error: {
      type: 'mutationError',
      description: `The mutation(s) failed: ${description}`,
      items: [{ index, error: { ...(type ? { type } : {}), id, description } }],
    },
  });

export const createMockSanity = () => {
  const docs = new Map<string, StoredDoc>();
  let revCounter = 0;
  const newRev = (): string => `rev-${++revCounter}`;

  const matchDocs = (predicate: (doc: StoredDoc) => boolean): StoredDoc[] => [...docs.values()].filter(predicate);

  const runQuery = (query: string, params: Record<string, unknown>): StoredDoc[] => {
    const q = query.trim();
    if (q === `*[_type == $type && parent == $parent && name in $names][0..1]`) {
      const names = params['names'] as string[];
      return matchDocs(
        d => d._type === params['type'] && d.parent === params['parent'] && names.includes(String(d.name)),
      ).slice(0, 2);
    }
    if (q === `*[_type == $type && parent == $parent && name == $name][0..0]`) {
      return matchDocs(
        d => d._type === params['type'] && d.parent === params['parent'] && d.name === params['name'],
      ).slice(0, 1);
    }
    if (
      q
        === `*[(_type == $folder || _type == $file) && parent == $parent && (name == $name || name match $namePattern)][0..0]`
    ) {
      const pattern = params['namePattern'] as string;
      const re = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
      return matchDocs(d =>
        (d._type === params['folder'] || d._type === params['file'])
        && d.parent === params['parent']
        && (d.name === params['name'] || re.test(String(d.name)))
      ).slice(0, 1);
    }
    if (q === `*[(_type == $folder || _type == $file) && parent == $parent][0..0]`) {
      return matchDocs(d =>
        (d._type === params['folder'] || d._type === params['file'])
        && d.parent === params['parent']
      ).slice(0, 1);
    }
    if (q === `*[(_type == $folder || _type == $file) && parent == $parent]`) {
      return matchDocs(d =>
        (d._type === params['folder'] || d._type === params['file'])
        && d.parent === params['parent']
      );
    }
    if (q === `*[_type == $type && path == $path][0..0]`) {
      return matchDocs(d => d._type === params['type'] && d.path === params['path']).slice(0, 1);
    }
    throw new Error(`unhandled GROQ query in mock: ${q}`);
  };

  /** Apply one transaction to a copy of the store; commit the copy only if every mutation succeeds. */
  const transact = (mutations: readonly SanityMutation[]): Response => {
    const next = new Map(docs);
    const rev = newRev();
    const now = new Date().toISOString();
    const results: Array<{ id: string, operation: string }> = [];
    for (const [index, mutation] of mutations.entries()) {
      if ('create' in mutation) {
        const doc = mutation.create;
        if (next.has(doc._id)) {
          return mutationError(
            409,
            index,
            doc._id,
            `Document "${doc._id}" already exists`,
            'documentAlreadyExistsError',
          );
        }
        next.set(doc._id, { ...doc, _createdAt: now, _updatedAt: now, _rev: rev });
        results.push({ id: doc._id, operation: 'create' });
      } else if ('createIfNotExists' in mutation) {
        const doc = mutation.createIfNotExists;
        if (!next.has(doc._id)) next.set(doc._id, { ...doc, _createdAt: now, _updatedAt: now, _rev: rev });
        results.push({ id: doc._id, operation: 'create' });
      } else if ('createOrReplace' in mutation) {
        const doc = mutation.createOrReplace;
        const existing = next.get(doc._id);
        next.set(doc._id, { ...doc, _createdAt: existing?._createdAt ?? now, _updatedAt: now, _rev: rev });
        results.push({ id: doc._id, operation: 'createOrReplace' });
      } else if ('patch' in mutation) {
        const { id, set, ifRevisionID } = mutation.patch;
        const existing = next.get(id);
        if (!existing) return mutationError(404, index, id, `Document "${id}" not found`);
        if (ifRevisionID !== undefined && existing._rev !== ifRevisionID) {
          return mutationError(
            409,
            index,
            id,
            `Document "${id}" has unexpected revision ID ("${existing._rev}"), expected "${ifRevisionID}"`,
          );
        }
        next.set(id, { ...existing, ...(set ?? {}), _updatedAt: now, _rev: rev });
        results.push({ id, operation: 'update' });
      } else if ('delete' in mutation) {
        next.delete(mutation.delete.id);
        results.push({ id: mutation.delete.id, operation: 'delete' });
      }
    }
    docs.clear();
    for (const [id, doc] of next) docs.set(id, doc);
    return json(200, { transactionId: `tx-${revCounter}`, results });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();

    const queryPath = `/${API_VERSION}/data/query/${DATASET}`;
    const mutatePath = `/${API_VERSION}/data/mutate/${DATASET}`;

    if (url.pathname === queryPath && method === 'POST') {
      const body = JSON.parse((init?.body as string) ?? '{}') as {
        query: string,
        params?: Record<string, unknown>,
      };
      try {
        const result = runQuery(body.query, body.params ?? {});
        return json(200, { result, ms: 0, query: body.query });
      } catch (error) {
        return json(400, { error: { description: (error as Error).message } });
      }
    }

    if (url.pathname === mutatePath && method === 'POST') {
      const body = JSON.parse((init?.body as string) ?? '{}') as { mutations: SanityMutation[] };
      return transact(body.mutations);
    }

    return new Response(`{"unhandled":"${method} ${url.pathname}"}`, { status: 501 });
  };

  /** Another client's write, outside any repository: a new `_rev` on the document. */
  const writeAsAnotherClient = (id: string, fields: Record<string, unknown>): void => {
    const existing = docs.get(id);
    const now = new Date().toISOString();
    docs.set(id, {
      _id: id,
      _type: 'contentiaObject',
      _createdAt: existing?._createdAt ?? now,
      ...existing,
      ...fields,
      _updatedAt: now,
      _rev: newRev(),
    });
  };

  return { docs, fetch: fetchImpl, writeAsAnotherClient };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const sanityContractCase: StorageContractCase = {
  name: 'SanityStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockSanity();
    return new SanityStorageRepository({
      projectId: PROJECT,
      dataset: DATASET,
      auth: { token: 'sanity-test' },
      apiUrl: API_URL,
      apiVersion: API_VERSION,
      fetch: mock.fetch,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
