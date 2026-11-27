import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type {
  Atom,
  AtomSummary,
  Folder,
  FolderCreate,
  ListAtomsDone,
  ListAtomsOptions,
  RemoveAtomsDone,
  StorageObject,
  StorageObjectContent,
  StorageObjectCreate,
  StorageObjectUpdate,
  StorageSerializerRegistry,
} from 'contentia/storage';
import {
  applyPagination,
  type Capabilities,
  collectAtomSummariesWithDepth,
  CompatibilityDate,
  defaultDetermineExtension,
  type DetermineExtension,
  naturalCompare,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { ConvexDataSource } from './convex-datasource.js';

/**
 * Names of the Convex functions the repository invokes. Users override
 * these to use their own module/function names. Defaults assume the
 * reference `convex/contentia.ts` module from the README, which also fixes
 * each function's arguments and return value.
 */
export interface ConvexFunctionPaths {
  /** `query` — returns the file row (with its `revision`) or `null`. */
  readonly getFile?: string;
  /** `query` — returns the files and folders directly inside `parent`. */
  readonly listChildren?: string;
  /** `query` — returns the folder row or `null`. */
  readonly getFolder?: string;
  /** `query` — returns whether anything sits directly inside `parent`. */
  readonly hasDescendants?: string;
  /** `mutation` — inserts a file at revision 1; `entry_already_exists` when the path is taken. */
  readonly createFile?: string;
  /** `mutation` — updates a file and bumps its revision; `not_found` or `version_mismatch` when it can't. */
  readonly updateFile?: string;
  /** `mutation` — inserts a file at revision 1, or updates it and bumps its revision. */
  readonly upsertFile?: string;
  /** `mutation` — deletes files by path; returns `{ removed: string[], missing: string[] }`. */
  readonly removeFiles?: string;
  /** `mutation` — inserts a folder row unless one exists for the path. */
  readonly upsertFolder?: string;
  /** `mutation` — deletes an empty folder row; returns `'removed'`, `'missing'` or `'not_empty'`. */
  readonly removeFolder?: string;
}

const DEFAULT_FUNCTION_PATHS: Required<ConvexFunctionPaths> = {
  getFile: 'contentia:getFile',
  listChildren: 'contentia:listChildren',
  getFolder: 'contentia:getFolder',
  hasDescendants: 'contentia:hasDescendants',
  createFile: 'contentia:createFile',
  updateFile: 'contentia:updateFile',
  upsertFile: 'contentia:upsertFile',
  removeFiles: 'contentia:removeFiles',
  upsertFolder: 'contentia:upsertFolder',
  removeFolder: 'contentia:removeFolder',
};

export interface ConvexStorageRepositoryOptions {
  readonly dataSource: ConvexDataSource;
  readonly functions?: ConvexFunctionPaths;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
];

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/** Run a serializer call. A `ContentiaError` it throws is kept; anything else becomes `InternalError`. */
const attempt = <A>(thunk: () => Promise<A>, message: string): Effect.Effect<A, ContentiaError> =>
  Effect.tryPromise({
    try: thunk,
    catch: cause => (cause instanceof ContentiaError ? cause : new InternalError(message, { cause })),
  });

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/** `'a/b/c'` → `['a', 'a/b', 'a/b/c']`; `''` → `[]`. */
const folderChain = (folder: string): string[] => {
  const k = stripSlashes(folder);
  if (k === '') return [];
  const parts = k.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(v => typeof v === 'string');

interface ConvexFileRow {
  _id: string;
  _creationTime?: number;
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  /** Write counter kept by the reference mutations: 1 on insert, +1 on every update. */
  revision?: number;
  createdAt?: string;
  updatedAt?: string;
}

interface ConvexFolderRow {
  _id: string;
  _creationTime?: number;
  path: string;
  parent: string;
  name: string;
  createdAt?: string;
  updatedAt?: string;
}

interface ConvexChildRow {
  _id: string;
  type: 'file' | 'folder';
  path: string;
  parent: string;
  name: string;
  extension?: string;
}

/**
 * A {@link StorageRepository} backed by Convex via the HTTP RPC endpoint.
 * The "query language" is server-side TypeScript functions defined in the
 * user's Convex project; this class adapts the storage contract to a fixed
 * set of those functions.
 *
 *  - **Named-function RPC.** Each contract method maps to named Convex
 *    functions. `getObject(key)` invokes `contentia:getFile`;
 *    `removeAtoms(N)` invokes `contentia:removeFiles` with the full path
 *    array.
 *
 *  - **Transactional mutations.** Each mutation runs as one transaction,
 *    so the reference functions check and write in one step: `createFile`
 *    refuses a taken path, `updateFile` refuses a stale revision, and
 *    `removeFolder` refuses a folder with something in it.
 *
 *  - **Typed failures.** The reference functions throw `ConvexError({ code })`
 *    with a Contentia error code; the data source maps that code, never the
 *    message, which production deployments redact.
 *
 * Writing an object, or a folder, also upserts a folder row for every
 * folder above it, so listings show them.
 */
export class ConvexStorageRepository extends StorageRepository {
  private readonly dataSource: ConvexDataSource;
  private readonly functions: Required<ConvexFunctionPaths>;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: ConvexStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      functions = {},
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.dataSource = dataSource;
    this.functions = { ...DEFAULT_FUNCTION_PATHS, ...functions };
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── helpers ─────────────────────────

  private stripExtension(key: string): string {
    for (const ext of this.availableExtensions) {
      if (key.endsWith(`.${ext}`)) return key.slice(0, -(ext.length + 1));
    }
    return key;
  }

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  private async serialize(extension: string, content: StorageObjectContent): Promise<string> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.serializeDocumentFileContents(content, {});
  }

  private async deserialize(extension: string, raw: string): Promise<StorageObjectContent> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.deserializeDocumentFileContents(raw, {});
  }

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its row via one `getFile` query, which
   * looks the row up by `(parent, name)`. `null` only when the query answers
   * `null`; a failed query fails with its mapped error.
   */
  private findFileRow(key: string): Effect.Effect<ConvexFileRow | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return liftResult(this.dataSource.query<ConvexFileRow | null>(this.functions.getFile, { parent, name }));
  }

  private findFolderRow(path: string): Effect.Effect<ConvexFolderRow | null, ContentiaError> {
    return liftResult(this.dataSource.query<ConvexFolderRow | null>(this.functions.getFolder, { path }));
  }

  private hasDescendants(parent: string): Effect.Effect<boolean, ContentiaError> {
    return liftResult(this.dataSource.query<boolean>(this.functions.hasDescendants, { parent }));
  }

  /** Upsert a folder row for `folder` and every folder above it, top down, one mutation each. */
  private ensureFolders(folder: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const now = new Date().toISOString();
      for (const path of folderChain(folder)) {
        yield* liftResult(this.dataSource.mutation(this.functions.upsertFolder, {
          path,
          ...splitPath(path),
          createdAt: now,
          updatedAt: now,
        }));
      }
    });
  }

  private toObject(key: string, row: ConvexFileRow): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const extension = row.extension ?? this.defaultFileExtension;
      const content = yield* attempt(
        () => this.deserialize(extension, row.content ?? ''),
        `Could not deserialize Convex file ${key}`,
      );
      return {
        type: 'object',
        key: stripSlashes(key),
        createdAt: row.createdAt ?? new Date(row._creationTime ?? 0).toISOString(),
        updatedAt: row.updatedAt ?? row.createdAt ?? new Date(row._creationTime ?? 0).toISOString(),
        content,
        metadata: {
          extension,
          ...(typeof row.revision === 'number' ? { revisionId: String(row.revision) } : {}),
        },
      } satisfies StorageObject;
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* this.findFileRow(key);
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`Convex file not found: ${key}`));
        }
        return yield* this.toObject(key, row);
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          // Root — succeed if anything exists in the deployment.
          if (!(yield* this.hasDescendants(''))) {
            return yield* Effect.fail(new NotFoundError('Convex root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* this.findFolderRow(k);
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(explicit._creationTime ?? 0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(explicit._creationTime ?? 0).toISOString(),
          } satisfies Folder;
        }
        // A folder with no row of its own still exists while something sits in it.
        if (yield* this.hasDescendants(k)) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`Convex folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.findFileRow(key);
        if (file) return yield* this.toObject(key, file);
        // Fails with NotFoundError when the key is neither a file nor a folder.
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const existing = yield* this.findFileRow(create.key);
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${
                existing.extension ?? this.defaultFileExtension
              }`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* attempt(
          () => this.serialize(extension, create.content),
          `Could not serialize Convex file ${create.key}`,
        );
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const now = new Date().toISOString();
        yield* this.ensureFolders(parent);
        // `createFile` checks the path again inside its transaction, so a concurrent
        // create of the same key fails with `entry_already_exists`.
        yield* liftResult(this.dataSource.mutation(this.functions.createFile, {
          path: this.filePath(create.key, extension),
          parent,
          name,
          extension,
          content: serialized,
          createdAt: now,
          updatedAt: now,
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRow(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Convex file not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        const current = typeof existing.revision === 'number' ? String(existing.revision) : undefined;
        if (expected !== undefined && expected !== current) {
          return yield* Effect.fail(
            new VersionMismatchError(`Convex file ${update.key} is at revision ${current}, not ${expected}`),
          );
        }
        if (update.content) {
          const content = update.content;
          const extension = existing.extension ?? this.defaultFileExtension;
          const serialized = yield* attempt(
            () => this.serialize(extension, content),
            `Could not serialize Convex file ${update.key}`,
          );
          // `updateFile` compares `expectedRevision` inside its transaction, so a write
          // that lands between the read above and this call fails with `version_mismatch`.
          yield* liftResult(this.dataSource.mutation(this.functions.updateFile, {
            path: existing.path,
            content: serialized,
            updatedAt: new Date().toISOString(),
            ...(expected === undefined ? {} : { expectedRevision: Number(expected) }),
          }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRow(create.key);
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const content = create.content;
        const serialized = content
          ? yield* attempt(() => this.serialize(extension, content), `Could not serialize Convex file ${create.key}`)
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const now = new Date().toISOString();
        yield* this.ensureFolders(parent);
        yield* liftResult(this.dataSource.mutation(this.functions.upsertFile, {
          path: this.filePath(create.key, extension),
          parent,
          name,
          extension,
          content: serialized,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        yield* this.ensureFolders(k);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * Every key is resolved before anything is deleted, and a failed lookup
   * fails the whole call. All files then go to ONE `removeFiles` mutation,
   * and its `{ removed, missing }` report decides what was removed. Each
   * folder goes to `removeFolder`, which deletes it only when it is empty,
   * in the same transaction as the check.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const cleanKeys = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        const skipped0 = keys.length - cleanKeys.length;
        for (let i = 0; i < skipped0; i++) {
          yield* emit.recoverableError(new BadRequestError('Refusing to delete empty key'));
        }
        if (cleanKeys.length === 0) return { removed: 0, skipped: skipped0 };

        // ── Resolve every key: file, folder row, folder with no row but children, or nothing.
        const files: Array<{ key: string, path: string }> = [];
        const folders: Array<{ key: string, path: string }> = [];
        const nonEmptyFolders: string[] = [];
        const missing: string[] = [];
        for (const k of cleanKeys) {
          const fileRow = yield* this.findFileRow(k);
          if (fileRow) {
            files.push({ key: k, path: fileRow.path });
            continue;
          }
          const folderRow = yield* this.findFolderRow(k);
          if (folderRow) folders.push({ key: k, path: folderRow.path });
          else if (yield* this.hasDescendants(k)) nonEmptyFolders.push(k);
          else missing.push(k);
        }

        let removed = 0;

        // ── ONE mutation for every file path. Only paths it reports as removed count.
        if (files.length > 0) {
          const report = yield* liftResult(this.dataSource.mutation<unknown>(
            this.functions.removeFiles,
            { paths: files.map(f => f.path) },
          ));
          const { removed: removedPaths, missing: missingPaths } = (report ?? {}) as Record<string, unknown>;
          if (!isStringArray(removedPaths) || !isStringArray(missingPaths)) {
            return yield* Effect.fail(
              new InternalError(
                `${this.functions.removeFiles} did not return { removed: string[], missing: string[] }`,
              ),
            );
          }
          const removedSet = new Set(removedPaths);
          for (const f of files) {
            if (removedSet.has(f.path)) {
              removed += 1;
              yield* emit.data(f.key);
            } else {
              missing.push(f.key);
            }
          }
        }

        // ── One mutation per folder; it refuses a folder that is not empty.
        for (const folder of folders) {
          const outcome = yield* liftResult(this.dataSource.mutation<unknown>(
            this.functions.removeFolder,
            { path: folder.path },
          ));
          if (outcome === 'removed') {
            removed += 1;
            yield* emit.data(folder.key);
          } else if (outcome === 'not_empty') {
            nonEmptyFolders.push(folder.key);
          } else if (outcome === 'missing') {
            missing.push(folder.key);
          } else {
            return yield* Effect.fail(
              new InternalError(`${this.functions.removeFolder} did not return 'removed', 'missing' or 'not_empty'`),
            );
          }
        }

        for (const k of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${k}`));
        }
        for (const k of missing) {
          yield* emit.recoverableError(new NotFoundError(`Convex atom not found: ${k}`));
        }
        return { removed, skipped: skipped0 + nonEmptyFolders.length + missing.length };
      })
    );
  }

  listAtomSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<AtomSummary, ListAtomsDone> {
    return ContentiaStream.make<AtomSummary, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        for (const summary of summaries) {
          if (summary.type === 'object-summary') {
            const result = yield* Effect.result(ContentiaTask.runValueForwarding(this.getObject(summary.key), emit));
            if (Result.isFailure(result)) yield* emit.recoverableError(result.failure);
            else yield* emit.data(result.success);
          } else {
            const result = yield* Effect.result(ContentiaTask.runValueForwarding(this.getFolder(summary.key), emit));
            if (Result.isFailure(result)) yield* emit.recoverableError(result.failure);
            else yield* emit.data(result.success);
          }
        }
        return { total: aggregateTotal };
      })
    );
  }

  /** One `query` call to `contentia:listChildren` per folder level — returns mixed files + folders. */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<{ summaries: ReadonlyArray<AtomSummary>, aggregateTotal: number }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const all = yield* collectAtomSummariesWithDepth(folderKey, key => this.listFolderLevel(key), options.depth);
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const parent = stripSlashes(folderKey);
      const rows = yield* liftResult(this.dataSource.query<ConvexChildRow[]>(
        this.functions.listChildren,
        { parent },
      ));
      const callerPrefix = parent === '' ? '' : `${parent}/`;
      const summaries: AtomSummary[] = rows.map(row => {
        return row.type === 'file'
          ? { type: 'object-summary', key: callerPrefix + row.name }
          : { type: 'folder-summary', key: callerPrefix + row.name };
      });
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one row in the Convex `contentia_files` table; the extension is stored in the `extension` field.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over Convex query result arrays; native cursor pagination not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}
