import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { HygraphStorageRepository } from '../hygraph-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Hygraph Content API. The repository names every GraphQL
// operation, so the fake dispatches by `operationName` rather than parsing
// the query. It models what the Hygraph docs describe:
//
//   - Two stages. Every entry exists in DRAFT; create/update/delete mutations
//     change DRAFT only, and `publish…` copies an entry's DRAFT version to
//     PUBLISHED. Deleting an entry removes it from both.
//   - A list query without `first` returns at most 10 entries; `first` is
//     capped at 100. Relay connections page with `after` = `endCursor`.
//   - `updatedAt` comes from `clock`, so tests can make two writes share one.
//   - `ContentiaObject.path` is set as unique: the singular `contentiaObject`
//     query takes it as its `where`, and an entry whose path another entry in
//     the stage holds can't be saved. (Hygraph's wording of that error isn't
//     documented; the repository doesn't read it.) `uniquePath: false` stands in
//     for a schema without the validation.
// ---------------------------------------------------------------------------

export const ENDPOINT = 'https://mock.hygraph.test/graphql';

const DEFAULT_FIRST = 10;
const MAX_FIRST = 100;

export interface MockFileNode {
  id: string;
  parent: string;
  name: string;
  path: string;
  extension: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}
export interface MockFolderNode {
  id: string;
  parent: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
}

type Stage = 'DRAFT' | 'PUBLISHED';

interface StagedStore<T> {
  DRAFT: Map<string, T>;
  PUBLISHED: Map<string, T>;
}

export interface MockHygraphOptions {
  /** Source of `createdAt` / `updatedAt`. Default: the current time. */
  readonly clock?: () => string;
  /** Whether `ContentiaObject.path` is set as unique. Default `true`, as the README requires. */
  readonly uniquePath?: boolean;
}

export const createMockHygraph = (options: MockHygraphOptions = {}) => {
  const clock = options.clock ?? ((): string => new Date().toISOString());
  const uniquePath = options.uniquePath ?? true;
  const files: StagedStore<MockFileNode> = { DRAFT: new Map(), PUBLISHED: new Map() };
  const folders: StagedStore<MockFolderNode> = { DRAFT: new Map(), PUBLISHED: new Map() };
  const operations: string[] = [];
  let idCounter = 0;
  const newId = (prefix: string): string => `${prefix}-${String(++idCounter).padStart(6, '0')}`;

  const json = (body: unknown) => Response.json(body);
  const data = (value: unknown) => json({ data: value });
  const graphqlError = (message: string) => json({ errors: [{ message }] });

  type Vars = Record<string, unknown>;

  const stageOf = (vars: Vars): Stage | undefined => {
    const stage = vars['stage'];
    return stage === 'DRAFT' || stage === 'PUBLISHED' ? stage : undefined;
  };

  /** A list query's page, or an error message for a `first` Hygraph would refuse. */
  const take = <T>(nodes: T[], first: unknown): T[] | string => {
    const n = first === undefined || first === null ? DEFAULT_FIRST : Number(first);
    if (!Number.isInteger(n) || n < 0 || n > MAX_FIRST) return `first must be between 0 and ${MAX_FIRST}`;
    return nodes.slice(0, n);
  };

  const connection = <T extends { id: string }>(nodes: T[], first: unknown, after: unknown) => {
    const sorted = [...nodes].sort((a, b) => (a.id < b.id ? -1 : 1));
    const start = typeof after === 'string' ? sorted.findIndex(n => n.id === after) + 1 : 0;
    const page = take(sorted.slice(start), first);
    if (typeof page === 'string') return page;
    const last = page[page.length - 1];
    return {
      edges: page.map(node => ({ node })),
      pageInfo: { hasNextPage: start + page.length < sorted.length, endCursor: last?.id ?? null },
    };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.toString() !== ENDPOINT) return new Response('bad endpoint', { status: 404 });
    const body = JSON.parse((init?.body as string) ?? '{}') as { variables?: Vars, operationName?: string };
    const op = body.operationName ?? '';
    const vars = body.variables ?? {};
    operations.push(op);

    switch (op) {
      case 'FindContentiaObject': {
        const stage = stageOf(vars);
        if (!stage) return graphqlError('stage is required');
        if (!uniquePath) {
          return graphqlError('Field "path" is not defined by type "ContentiaObjectWhereUniqueInput".');
        }
        const hit = [...files[stage].values()].find(f => f.path === vars['path']);
        return data({ contentiaObject: hit ?? null });
      }
      case 'GetContentiaFolder':
      case 'FindContentiaFolderByParentName': {
        const stage = stageOf(vars);
        if (!stage) return graphqlError('stage is required');
        const hits = [...folders[stage].values()].filter(f =>
          op === 'GetContentiaFolder' ? f.path === vars['path'] : f.parent === vars['parent'] && f.name === vars['name']
        );
        return data({ contentiaFolders: hits.slice(0, 1) });
      }
      case 'ListContentiaChildren': {
        const stage = stageOf(vars);
        if (!stage) return graphqlError('stage is required');
        const out: Record<string, unknown> = {};
        if (vars['withObjects'] === true) {
          const page = connection(
            [...files[stage].values()].filter(f => f.parent === vars['parent']),
            vars['first'],
            vars['afterObject'],
          );
          if (typeof page === 'string') return graphqlError(page);
          out['contentiaObjectsConnection'] = page;
        }
        if (vars['withFolders'] === true) {
          const page = connection(
            [...folders[stage].values()].filter(f => f.parent === vars['parent']),
            vars['first'],
            vars['afterFolder'],
          );
          if (typeof page === 'string') return graphqlError(page);
          out['contentiaFoldersConnection'] = page;
        }
        return data(out);
      }
      case 'HasContentiaChildren': {
        const stage = stageOf(vars);
        if (!stage) return graphqlError('stage is required');
        return data({
          contentiaObjects: [...files[stage].values()].filter(f => f.parent === vars['parent']).slice(0, 1),
          contentiaFolders: [...folders[stage].values()].filter(f => f.parent === vars['parent']).slice(0, 1),
        });
      }
      case 'CreateContentiaObject': {
        const input = vars['data'] as Omit<MockFileNode, 'id' | 'createdAt' | 'updatedAt'>;
        if (uniquePath && [...files.DRAFT.values()].some(f => f.path === input.path)) {
          return graphqlError(`ContentiaObject.path must be unique: "${input.path}" is taken`);
        }
        const ts = clock();
        const node: MockFileNode = { id: newId('file'), ...input, createdAt: ts, updatedAt: ts };
        files.DRAFT.set(node.id, node);
        return data({ createContentiaObject: node });
      }
      case 'UpdateContentiaObject': {
        const id = vars['id'] as string;
        const existing = files.DRAFT.get(id);
        if (!existing) return graphqlError(`ContentiaObject ${id} not found`);
        const updated: MockFileNode = { ...existing, ...(vars['data'] as Partial<MockFileNode>), updatedAt: clock() };
        files.DRAFT.set(id, updated);
        return data({ updateContentiaObject: updated });
      }
      case 'PublishContentiaObject':
      case 'PublishContentiaFolder': {
        const id = vars['id'] as string;
        const store: StagedStore<{ id: string }> = op === 'PublishContentiaObject' ? files : folders;
        const draft = store.DRAFT.get(id);
        if (!draft) return graphqlError(`${id} not found`);
        store.PUBLISHED.set(id, { ...draft });
        return data({
          [op === 'PublishContentiaObject' ? 'publishContentiaObject' : 'publishContentiaFolder']: { id },
        });
      }
      case 'DeleteContentiaObject':
      case 'DeleteContentiaFolder': {
        const id = vars['id'] as string;
        const store: StagedStore<{ id: string }> = op === 'DeleteContentiaObject' ? files : folders;
        if (!store.DRAFT.has(id)) return graphqlError(`${id} not found`);
        store.DRAFT.delete(id);
        store.PUBLISHED.delete(id);
        return data({ [op === 'DeleteContentiaObject' ? 'deleteContentiaObject' : 'deleteContentiaFolder']: { id } });
      }
      case 'CreateContentiaFolder': {
        const input = vars['data'] as Omit<MockFolderNode, 'id' | 'createdAt' | 'updatedAt'>;
        const ts = clock();
        const node: MockFolderNode = { id: newId('folder'), ...input, createdAt: ts, updatedAt: ts };
        folders.DRAFT.set(node.id, node);
        return data({ createContentiaFolder: node });
      }
      default:
        return graphqlError(`unhandled op: ${op}`);
    }
  };

  return { files, folders, operations, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const hygraphContractCase: StorageContractCase = {
  name: 'HygraphStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockHygraph();
    return new HygraphStorageRepository({
      endpoint: ENDPOINT,
      auth: { token: 'hygraph-test' },
      fetch: mock.fetch,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};

export const hygraphPublishedContractCase: StorageContractCase = {
  name: 'HygraphStorageRepository (stage: PUBLISHED)',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockHygraph();
    return new HygraphStorageRepository({
      endpoint: ENDPOINT,
      auth: { token: 'hygraph-test' },
      fetch: mock.fetch,
      stage: 'PUBLISHED',
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
