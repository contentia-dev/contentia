import type { StorageContractCase } from 'contentia/storage/testing';

import { type FirestoreFields, toFirestoreFields } from '../firestore-datasource.js';
import { FirestoreStorageRepository } from '../firestore-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Firestore REST API. Handles the alternating collection/document
// path scheme the repository emits, and models the parts of Firestore the
// repository relies on:
//
//   - `updateTime` "increases monotonically with each change to the
//     document", at microsecond precision;
//   - `PATCH` honours `currentDocument.exists` (ALREADY_EXISTS / NOT_FOUND)
//     and `currentDocument.updateTime` (FAILED_PRECONDITION);
//   - errors use Google's JSON error body, `{ error: { code, message, status } }`.
// ---------------------------------------------------------------------------

const DB = '(default)';

interface StoredDoc {
  fields: FirestoreFields;
  createTime: string;
  updateTime: string;
}

export interface MockFirestoreOptions {
  readonly projectId: string;
  /** Must end in `/v1`. */
  readonly apiUrl: string;
}

export interface MockFirestore {
  /** Documents by wire path under `documents/`, e.g. `contentia/a/items/b.md`. */
  readonly docs: Map<string, StoredDoc>;
  readonly fetch: typeof fetch;
}

export const createMockFirestore = ({ projectId, apiUrl }: MockFirestoreOptions): MockFirestore => {
  const docs = new Map<string, StoredDoc>();
  const prefix = `${new URL(apiUrl).pathname}/projects/${projectId}/databases/${encodeURIComponent(DB)}/documents/`;

  // Microseconds since the epoch of the last write, so every write gets a later time.
  let lastMicros = 0;
  const nextTimestamp = (): string => {
    lastMicros = Math.max(Date.now() * 1000, lastMicros + 1);
    const iso = new Date(Math.floor(lastMicros / 1000)).toISOString(); // …T12:00:00.123Z
    return `${iso.slice(0, -1)}${String(lastMicros % 1000).padStart(3, '0')}Z`;
  };

  const fullName = (path: string) => `projects/${projectId}/databases/${DB}/documents/${path}`;

  const json = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json' } });

  const error = (code: number, status: string, message: string) =>
    json({ error: { code, message, status } }, { status: code });

  const asDocument = (path: string, doc: StoredDoc) => ({
    name: fullName(path),
    fields: doc.fields,
    createTime: doc.createTime,
    updateTime: doc.updateTime,
  });

  // Document paths have an odd number of segments; collection paths an even one.
  const isCollectionPath = (path: string): boolean => path.split('/').length % 2 === 1;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (!url.pathname.startsWith(prefix)) return error(404, 'NOT_FOUND', 'bad route');
    const path = url.pathname.slice(prefix.length);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && isCollectionPath(path)) {
      const documents = [];
      for (const [docPath, doc] of docs) {
        if (!docPath.startsWith(`${path}/`)) continue;
        if (docPath.slice(path.length + 1).split('/').length !== 1) continue;
        documents.push(asDocument(docPath, doc));
      }
      return json({ documents });
    }

    if (method === 'GET') {
      const doc = docs.get(path);
      if (!doc) return error(404, 'NOT_FOUND', `Document "${fullName(path)}" not found.`);
      return json(asDocument(path, doc));
    }

    if (method === 'PATCH') {
      const existing = docs.get(path);
      const exists = url.searchParams.get('currentDocument.exists');
      const updateTime = url.searchParams.get('currentDocument.updateTime');
      if (exists === 'false' && existing) {
        return error(409, 'ALREADY_EXISTS', `Document already exists: ${fullName(path)}`);
      }
      if (exists === 'true' && !existing) return error(404, 'NOT_FOUND', `No document to update: ${fullName(path)}`);
      if (updateTime !== null && existing?.updateTime !== updateTime) {
        return error(400, 'FAILED_PRECONDITION', 'the stored version does not match the required base version');
      }
      const body = JSON.parse((init?.body as string) ?? '{}') as { fields?: FirestoreFields };
      const now = nextTimestamp();
      const doc = { fields: body.fields ?? {}, createTime: existing?.createTime ?? now, updateTime: now };
      docs.set(path, doc);
      return json(asDocument(path, doc));
    }

    if (method === 'DELETE') {
      docs.delete(path);
      return json({});
    }

    return error(501, 'UNIMPLEMENTED', `${method} ${url.pathname}`);
  };

  return { docs, fetch: fetchImpl };
};

const PROJECT = 'contract-test-project';
const API_URL = 'https://mock.firestore.contract/v1';

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
  },
});

export const firestoreContractCase: StorageContractCase = {
  name: 'FirestoreStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockFirestore({ projectId: PROJECT, apiUrl: API_URL });
    return new FirestoreStorageRepository({
      auth: { accessToken: 'ya29.fake' },
      projectId: PROJECT,
      apiUrl: API_URL,
      fetch: mock.fetch,
      rootCollection: 'contentia',
      itemsCollection: 'items',
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};

export { toFirestoreFields };
