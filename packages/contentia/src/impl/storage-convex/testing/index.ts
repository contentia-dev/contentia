import type { StorageContractCase } from 'contentia/storage/testing';

import { ConvexDataSource } from '../convex-datasource.js';
import { ConvexStorageRepository } from '../convex-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Convex fake. It runs the reference `convex/contentia.ts` module
// from the README against two in-memory tables, behind Convex's HTTP API:
//
//   POST /api/query    { path, args, format: 'json' }
//   POST /api/mutation { path, args, format: 'json' }
//
//   success → HTTP 200 { status: 'success', value }
//   throw   → HTTP 560 { status: 'error', errorMessage, errorData? }
//
// Like Convex it validates arguments against each function's validator
// (missing, mistyped and unexpected arguments all fail), calls a function
// only through its own kind, and sends `errorData` only for a thrown
// `ConvexError`. With `production: true` every `errorMessage` is redacted,
// as a production deployment does.
//
// Each call runs to completion before the next starts, as Convex's
// serializable mutations do. An intercept hook that changes `files` or
// `folders` plays a mutation that committed just before the call.
// ---------------------------------------------------------------------------

export const FAKE_CONVEX_URL = 'https://convex-fake.test';

export interface FakeConvexFile {
  _id: string;
  _creationTime: number;
  path: string;
  parent: string;
  name: string;
  extension: string;
  content: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface FakeConvexFolder {
  _id: string;
  _creationTime: number;
  path: string;
  parent: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** One function call the fake received. */
export interface FakeConvexCall {
  readonly kind: 'query' | 'mutation';
  readonly path: string;
  readonly args: Record<string, unknown>;
}

export interface FakeConvexOptions {
  readonly url?: string;
  /** The exact `Authorization` header every request must carry; others get 401. Unset: no check. */
  readonly authorization?: string;
  /** Redact every `errorMessage` the way a production deployment does. Default `false`. */
  readonly production?: boolean;
}

export interface FakeConvex {
  readonly url: string;
  readonly fetch: typeof fetch;
  /** `contentia_files`, by `path`. */
  readonly files: Map<string, FakeConvexFile>;
  /** `contentia_folders`, by `path`. */
  readonly folders: Map<string, FakeConvexFolder>;
  /** Every call received, in order, including intercepted ones. */
  readonly calls: FakeConvexCall[];
  /**
   * Run `hook` before the fake handles each call. Return a `Response` to answer it yourself,
   * or `undefined` to let the fake handle it (after any state changes the hook made).
   */
  intercept(hook: (call: FakeConvexCall) => Response | undefined): void;
}

/** A Convex function-failure response (HTTP 560), for intercept hooks. */
export const convexErrorResponse = (errorMessage: string, errorData?: unknown): Response =>
  new Response(
    JSON.stringify({ status: 'error', errorMessage, ...(errorData === undefined ? {} : { errorData }), logLines: [] }),
    { status: 560, headers: { 'content-type': 'application/json' } },
  );

/** `throw new ConvexError(data)` inside a function. */
class ConvexError extends Error {
  constructor(readonly data: unknown) {
    super(JSON.stringify(data));
  }
}

type Validator = 'string' | 'number' | 'string[]' | 'number?';
type Handler = (args: Record<string, unknown>) => unknown;

const fileArgs: Record<string, Validator> = {
  path: 'string',
  parent: 'string',
  name: 'string',
  extension: 'string',
  content: 'string',
  createdAt: 'string',
  updatedAt: 'string',
};
const folderArgs: Record<string, Validator> = {
  path: 'string',
  parent: 'string',
  name: 'string',
  createdAt: 'string',
  updatedAt: 'string',
};

const checkArgs = (validators: Record<string, Validator>, args: Record<string, unknown>): string | undefined => {
  for (const key of Object.keys(args)) {
    if (!(key in validators)) return `Object contains extra field \`${key}\` that is not in the validator.`;
  }
  for (const [key, validator] of Object.entries(validators)) {
    const value = args[key];
    const ok = validator === 'string'
      ? typeof value === 'string'
      : validator === 'number'
      ? typeof value === 'number'
      : validator === 'number?'
      ? value === undefined || typeof value === 'number'
      : Array.isArray(value) && value.every(v => typeof v === 'string');
    if (!ok) return `Value does not match validator for \`${key}\`.`;
  }
  return undefined;
};

export const createFakeConvex = (options: FakeConvexOptions = {}): FakeConvex => {
  const url = options.url ?? FAKE_CONVEX_URL;
  const files = new Map<string, FakeConvexFile>();
  const folders = new Map<string, FakeConvexFolder>();
  const calls: FakeConvexCall[] = [];
  const hooks: Array<(call: FakeConvexCall) => Response | undefined> = [];
  let idCounter = 0;
  const newId = () => `k${(++idCounter).toString(36).padStart(8, '0')}`;
  let clock = 1_700_000_000_000;

  const filesIn = (parent: string) => [...files.values()].filter(f => f.parent === parent);
  const foldersIn = (parent: string) => [...folders.values()].filter(f => f.parent === parent);

  const functions: Record<string, { kind: 'query' | 'mutation', args: Record<string, Validator>, handler: Handler }> = {
    'contentia:getFile': {
      kind: 'query',
      args: { parent: 'string', name: 'string' },
      handler: ({ parent, name }) => filesIn(parent as string).find(f => f.name === name) ?? null,
    },
    'contentia:getFolder': {
      kind: 'query',
      args: { path: 'string' },
      handler: ({ path }) => folders.get(path as string) ?? null,
    },
    'contentia:listChildren': {
      kind: 'query',
      args: { parent: 'string' },
      handler: ({ parent }) => [
        ...filesIn(parent as string).map(f => ({
          _id: f._id,
          type: 'file',
          path: f.path,
          parent: f.parent,
          name: f.name,
          extension: f.extension,
        })),
        ...foldersIn(parent as string).map(f => ({
          _id: f._id,
          type: 'folder',
          path: f.path,
          parent: f.parent,
          name: f.name,
        })),
      ],
    },
    'contentia:hasDescendants': {
      kind: 'query',
      args: { parent: 'string' },
      handler: ({ parent }) => filesIn(parent as string).length > 0 || foldersIn(parent as string).length > 0,
    },
    'contentia:createFile': {
      kind: 'mutation',
      args: fileArgs,
      handler: args => {
        if (filesIn(args['parent'] as string).some(f => f.name === args['name'])) {
          throw new ConvexError({ code: 'entry_already_exists' });
        }
        const row = { ...args, revision: 1, _id: newId(), _creationTime: ++clock } as FakeConvexFile;
        files.set(row.path, row);
        return row._id;
      },
    },
    'contentia:updateFile': {
      kind: 'mutation',
      args: { path: 'string', content: 'string', updatedAt: 'string', expectedRevision: 'number?' },
      handler: ({ path, content, updatedAt, expectedRevision }) => {
        const existing = files.get(path as string);
        if (!existing) throw new ConvexError({ code: 'not_found' });
        if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
          throw new ConvexError({ code: 'version_mismatch' });
        }
        const row: FakeConvexFile = {
          ...existing,
          content: content as string,
          updatedAt: updatedAt as string,
          revision: existing.revision + 1,
        };
        files.set(row.path, row);
        return row;
      },
    },
    'contentia:upsertFile': {
      kind: 'mutation',
      args: fileArgs,
      handler: args => {
        const existing = files.get(args['path'] as string);
        if (existing) {
          const row: FakeConvexFile = {
            ...existing,
            content: args['content'] as string,
            updatedAt: args['updatedAt'] as string,
            revision: existing.revision + 1,
          };
          files.set(row.path, row);
          return row;
        }
        const row = { ...args, revision: 1, _id: newId(), _creationTime: ++clock } as FakeConvexFile;
        files.set(row.path, row);
        return row._id;
      },
    },
    'contentia:upsertFolder': {
      kind: 'mutation',
      args: folderArgs,
      handler: args => {
        const existing = folders.get(args['path'] as string);
        if (existing) return existing;
        const row = { ...args, _id: newId(), _creationTime: ++clock } as FakeConvexFolder;
        folders.set(row.path, row);
        return row._id;
      },
    },
    'contentia:removeFiles': {
      kind: 'mutation',
      args: { paths: 'string[]' },
      handler: ({ paths }) => {
        const removed: string[] = [];
        const missing: string[] = [];
        for (const path of paths as string[]) {
          if (files.delete(path)) removed.push(path);
          else missing.push(path);
        }
        return { removed, missing };
      },
    },
    'contentia:removeFolder': {
      kind: 'mutation',
      args: { path: 'string' },
      handler: ({ path }) => {
        if (!folders.has(path as string)) return 'missing';
        if (filesIn(path as string).length > 0 || foldersIn(path as string).length > 0) return 'not_empty';
        folders.delete(path as string);
        return 'removed';
      },
    },
  };

  const fail = (call: FakeConvexCall, thrown: string, errorData?: unknown): Response => {
    const header = `[CONVEX ${
      call.kind === 'query' ? 'Q' : 'M'
    }(${call.path})] [Request ID: 0000000000000000] Server Error`;
    return convexErrorResponse(options.production ? header : `${header}\n${thrown}`, errorData);
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input as URL).toString();
    if (!href.startsWith(url)) return new Response('unknown host', { status: 404 });
    const pathname = new URL(href).pathname;
    const kind = pathname === '/api/query' ? 'query' : pathname === '/api/mutation' ? 'mutation' : undefined;
    if (!kind || (init?.method ?? 'GET').toUpperCase() !== 'POST') return new Response('not found', { status: 404 });
    const body = JSON.parse(init?.body as string) as { path: string, args?: Record<string, unknown> };
    const call: FakeConvexCall = { kind, path: body.path, args: body.args ?? {} };
    calls.push(call);
    for (const hook of hooks) {
      const answer = hook(call);
      if (answer) return answer;
    }
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    if (options.authorization !== undefined && headers['Authorization'] !== options.authorization) {
      return new Response('Unauthenticated', { status: 401 });
    }
    const fn = functions[call.path];
    if (!fn || fn.kind !== kind) {
      return fail(call, `Uncaught Error: Could not find public ${kind} function for '${call.path}'`);
    }
    const invalid = checkArgs(fn.args, call.args);
    if (invalid) return fail(call, `ArgumentValidationError: ${invalid}`);
    try {
      const value = fn.handler(call.args);
      return new Response(JSON.stringify({ status: 'success', value, logLines: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } catch (err) {
      if (err instanceof ConvexError) return fail(call, `Uncaught ConvexError: ${err.message}`, err.data);
      return fail(call, `Uncaught Error: ${(err as Error).message}`);
    }
  };

  return {
    url,
    fetch: fakeFetch,
    files,
    folders,
    calls,
    intercept: hook => {
      hooks.push(hook);
    },
  };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const convexContractCase: StorageContractCase = {
  name: 'ConvexStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const fake = createFakeConvex();
    const dataSource = new ConvexDataSource({
      url: fake.url,
      fetch: fake.fetch,
    });
    return new ConvexStorageRepository({
      dataSource,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
