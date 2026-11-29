import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  ConflictError,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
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
  deserializeStorageContent,
  type DetermineExtension,
  naturalCompare,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { GelDataSource } from './gel-datasource.js';

export interface GelStorageRepositoryOptions {
  readonly dataSource: GelDataSource;
  /** EdgeQL type name for file records. Default `ContentiaFile`. */
  readonly fileType?: string;
  /** EdgeQL type name for folder records. Default `ContentiaFolder`. */
  readonly folderType?: string;
  /** Optional `module::Type` qualifier; default is the unqualified type name. */
  readonly moduleName?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_TYPE = 'ContentiaFile';
const DEFAULT_FOLDER_TYPE = 'ContentiaFolder';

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

/** EdgeQL identifier guard — type names and module names. */
const validateIdentifier = (name: string): void => {
  // EdgeQL identifiers are PascalCase or snake_case; module names are
  // lowercase. We accept either to be flexible. No `::` allowed in the
  // value passed to validateIdentifier; the moduleName is interpolated
  // separately.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid EdgeQL identifier: ${name}`);
  }
};

interface StoredRow {
  id?: string;
  path: string;
  parent: string;
  name: string;
  extension?: string | null;
  content?: string | null;
  /** Write counter: 1 on insert, incremented by every update in the same statement. */
  revision?: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A {@link StorageRepository} on Gel (formerly EdgeDB), over the HTTP EdgeQL endpoint. Each atom is
 * one object of an EdgeQL type, `ContentiaFile` or `ContentiaFolder` by default.
 *
 * - Writes are shape literals with typed parameters: `INSERT ContentiaFile { path := <str>$path, … }`.
 * - Reads name the properties they load: `SELECT ContentiaFile { id, path, parent, content }`.
 * - Every write to a file sets `revision` (1, then `.revision + 1`), which is the `revisionId`.
 *   `updateObject` with a `revisionId` adds `.revision = <int64>$revision` to its filter.
 * - Writing an object, or a folder, also writes a `ContentiaFolder` for every folder above it with
 *   `UNLESS CONFLICT ON .path`, so an existing folder is left as it is.
 * - `removeAtoms` deletes objects with one `FOR p IN array_unpack(<array<str>>$paths) UNION ( DELETE … )`
 *   statement, and each empty folder with a `DELETE` that filters on the folder having no children.
 */
export class GelStorageRepository extends StorageRepository {
  private readonly dataSource: GelDataSource;
  private readonly fileType: string;
  private readonly folderType: string;
  private readonly moduleName: string | undefined;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: GelStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileType = DEFAULT_FILE_TYPE,
      folderType = DEFAULT_FOLDER_TYPE,
      moduleName,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIdentifier(fileType);
    validateIdentifier(folderType);
    if (moduleName !== undefined) validateIdentifier(moduleName);

    this.dataSource = dataSource;
    this.fileType = fileType;
    this.folderType = folderType;
    this.moduleName = moduleName;
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── helpers ─────────────────────────

  /** Qualified type name (`module::Type`) for use inside EdgeQL queries. */
  private qualifyType(type: string): string {
    return this.moduleName ? `${this.moduleName}::${type}` : type;
  }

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

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its file row via one EdgeQL query:
   *
   *     SELECT ContentiaFile { id, path, parent, name, extension, content, revision, createdAt, updatedAt }
   *     FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1
   *
   * `null` only when the query succeeds and matches nothing; a failed query
   * fails with its mapped error.
   */
  private findFileRow(key: string): Effect.Effect<StoredRow | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return liftResult(this.dataSource.one<StoredRow>(
      `SELECT ${this.qualifyType(this.fileType)} {
         id, path, parent, name, extension, content, revision, createdAt, updatedAt
       }
       FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1`,
      { parent, name },
    ));
  }

  private findFolderRow(path: string): Effect.Effect<StoredRow | null, ContentiaError> {
    return liftResult(this.dataSource.one<StoredRow>(
      `SELECT ${this.qualifyType(this.folderType)} { id, path, parent, name, createdAt, updatedAt }
       FILTER .path = <str>$path LIMIT 1`,
      { path },
    ));
  }

  /** Whether any object or folder sits directly inside `folder`. */
  private hasChildren(folder: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      for (const type of [this.fileType, this.folderType]) {
        const child = yield* liftResult(this.dataSource.one<{ id: string }>(
          `SELECT ${this.qualifyType(type)} { id } FILTER .parent = <str>$parent LIMIT 1`,
          { parent: folder },
        ));
        if (child) return true;
      }
      return false;
    });
  }

  /**
   * Insert a `ContentiaFolder` for `folder` and every folder above it, top
   * down, one statement each. `UNLESS CONFLICT ON .path` leaves existing
   * folders as they are.
   */
  private ensureFolders(folder: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const now = new Date().toISOString();
      for (const path of folderChain(folder)) {
        const { parent, name } = splitPath(path);
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.folderType)} {
             path := <str>$path,
             parent := <str>$parent,
             name := <str>$name,
             createdAt := <str>$now,
             updatedAt := <str>$now
           }
           UNLESS CONFLICT ON .path`,
          { path, parent, name, now },
        ));
      }
    });
  }

  private toObject(key: string, row: StoredRow): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const extension = row.extension ?? this.defaultFileExtension;
      const content = yield* deserializeStorageContent(this.serializerRegistry, {
        key,
        extension,
        raw: row.content ?? '',
      });
      return {
        type: 'object',
        key: stripSlashes(key),
        createdAt: row.createdAt ?? new Date(0).toISOString(),
        updatedAt: row.updatedAt ?? new Date(0).toISOString(),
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
          return yield* Effect.fail(new NotFoundError(`Gel row not found: ${key}`));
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
          for (const type of [this.fileType, this.folderType]) {
            const probe = yield* liftResult(this.dataSource.one<{ id: string }>(
              `SELECT ${this.qualifyType(type)} { id } LIMIT 1`,
            ));
            if (probe) {
              const now = new Date().toISOString();
              return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
            }
          }
          return yield* Effect.fail(new NotFoundError('Gel root folder is empty'));
        }
        const explicit = yield* this.findFolderRow(k);
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // A folder with no row of its own still exists while something sits in it.
        if (yield* this.hasChildren(k)) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`Gel folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.findFileRow(key);
        if (file) return yield* this.toObject(key, file);
        // Fails with NotFoundError when the key is neither an object nor a folder.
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
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();
        yield* this.ensureFolders(parent);
        // `:=` is the EdgeQL assignment operator (not `=`, which is comparison).
        // A concurrent create of the same key loses on the `(.parent, .name)` exclusive constraint,
        // whatever its extension, and fails with EntryAlreadyExistsError.
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.fileType)} {
             path := <str>$path,
             parent := <str>$parent,
             name := <str>$name,
             extension := <str>$extension,
             content := <str>$content,
             revision := 1,
             createdAt := <str>$now,
             updatedAt := <str>$now
           }`,
          { path: fullPath, parent, name, extension, content: serialized, now },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRow(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Gel row not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        const current = typeof existing.revision === 'number' ? String(existing.revision) : undefined;
        if (expected !== undefined && expected !== current) {
          return yield* Effect.fail(
            new VersionMismatchError(`Gel object ${update.key} is at revision ${current}, not ${expected}`),
          );
        }
        if (update.content) {
          const content = update.content;
          const extension = existing.extension ?? this.defaultFileExtension;
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content,
          });
          const variables = { path: existing.path, content: serialized, now: new Date().toISOString() };
          // With a revision, the filter itself carries it, so a write that lands
          // between the read above and this statement matches no row.
          const attempted = yield* Effect.result(liftResult(
            expected === undefined
              ? this.dataSource.query<{ id: string }>(
                `UPDATE ${this.qualifyType(this.fileType)}
                 FILTER .path = <str>$path
                 SET { content := <str>$content, updatedAt := <str>$now, revision := .revision + 1 }`,
                variables,
              )
              : this.dataSource.query<{ id: string }>(
                `UPDATE ${this.qualifyType(this.fileType)}
                 FILTER .path = <str>$path AND .revision = <int64>$revision
                 SET { content := <str>$content, updatedAt := <str>$now, revision := .revision + 1 }`,
                { ...variables, revision: Number(expected) },
              ),
          ));
          if (Result.isFailure(attempted)) {
            // Gel runs each statement serializably, so of two concurrent updates of one object the
            // loser can fail with a transaction conflict instead of matching no row.
            if (expected !== undefined && attempted.failure.code === ConflictError.CODE) {
              const now = yield* this.findFileRow(update.key);
              if (now && String(now.revision) !== expected) {
                return yield* Effect.fail(
                  new VersionMismatchError(`Gel object ${update.key} changed since revision ${expected}`),
                );
              }
            }
            return yield* Effect.fail(attempted.failure);
          }
          if (attempted.success.length === 0) {
            const stillThere = yield* this.findFileRow(update.key);
            return yield* Effect.fail(
              stillThere && expected !== undefined
                ? new VersionMismatchError(`Gel object ${update.key} changed since revision ${expected}`)
                : new NotFoundError(`Gel row not found: ${update.key}`),
            );
          }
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
          ? yield* serializeStorageContent(this.serializerRegistry, { key: create.key, extension, content })
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();
        yield* this.ensureFolders(parent);
        // `UNLESS CONFLICT ON .path ELSE ( UPDATE … )` — EdgeQL's
        // UPSERT idiom. On conflict the ELSE branch runs against the
        // existing object.
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.fileType)} {
             path := <str>$path, parent := <str>$parent, name := <str>$name,
             extension := <str>$extension, content := <str>$content, revision := 1,
             createdAt := <str>$now, updatedAt := <str>$now
           }
           UNLESS CONFLICT ON .path
           ELSE (
             UPDATE ${this.qualifyType(this.fileType)}
             SET { content := <str>$content, updatedAt := <str>$now, revision := .revision + 1 }
           )`,
          { path: fullPath, parent, name, extension, content: serialized, now },
        ));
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
   * fails the whole call. The objects are then deleted by one
   * `FOR … UNION ( DELETE … )` statement. A key that is not an object is
   * treated as a folder: one with something in it is skipped with a
   * recoverable `ForbiddenError`, an empty `ContentiaFolder` is deleted by a
   * `DELETE` whose filter requires it to still be empty, and anything else is
   * skipped with a recoverable `NotFoundError`.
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

        // ── Resolve every key: object, non-empty folder, empty folder row, or nothing.
        const files: Array<{ key: string, row: StoredRow }> = [];
        const emptyFolders: Array<{ key: string, path: string }> = [];
        const nonEmptyFolders: string[] = [];
        const missing: string[] = [];
        for (const k of cleanKeys) {
          const row = yield* this.findFileRow(k);
          if (row) {
            files.push({ key: k, row });
            continue;
          }
          if (yield* this.hasChildren(k)) {
            nonEmptyFolders.push(k);
            continue;
          }
          const folder = yield* this.findFolderRow(k);
          if (folder) emptyFolders.push({ key: k, path: folder.path });
          else missing.push(k);
        }

        // ── ONE `FOR ... UNION ( DELETE ... )` statement for every object. It
        // returns the deleted objects; one deleted in the meantime is missing.
        let removed = 0;
        if (files.length > 0) {
          const deleted = yield* liftResult(this.dataSource.query<{ id: string }>(
            `FOR p IN array_unpack(<array<str>>$paths) UNION (
               DELETE ${this.qualifyType(this.fileType)} FILTER .path = p
             )`,
            { paths: files.map(f => f.row.path) },
          ));
          const deletedIds = new Set(deleted.map(d => d.id));
          for (const f of files) {
            if (f.row.id !== undefined && deletedIds.has(f.row.id)) {
              removed += 1;
              yield* emit.data(f.key);
            } else {
              missing.push(f.key);
            }
          }
        }

        // ── Empty folder rows, one statement each. The emptiness check is part of the DELETE, so
        // something written into the folder after the lookup above keeps it.
        for (const ef of emptyFolders) {
          const deleted = yield* liftResult(this.dataSource.query<{ id: string }>(
            `DELETE ${this.qualifyType(this.folderType)}
             FILTER .path = <str>$path
               AND NOT EXISTS (SELECT ${this.qualifyType(this.fileType)} FILTER .parent = <str>$path)
               AND NOT EXISTS (SELECT DETACHED ${this.qualifyType(this.folderType)} FILTER .parent = <str>$path)`,
            { path: ef.path },
          ));
          if (deleted.length > 0) {
            removed += 1;
            yield* emit.data(ef.key);
          } else if (yield* this.hasChildren(ef.key)) {
            nonEmptyFolders.push(ef.key);
          } else {
            missing.push(ef.key);
          }
        }

        for (const k of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${k}`));
        }
        for (const k of missing) {
          yield* emit.recoverableError(new NotFoundError(`Gel row not found: ${k}`));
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

  /**
   * Two EdgeQL queries per folder level, one per type, each filtered with
   * `FILTER .parent = <str>$parent`.
   */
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
      const fileRows = yield* liftResult(this.dataSource.query<StoredRow>(
        `SELECT ${this.qualifyType(this.fileType)} { id, path, parent, name, extension }
         FILTER .parent = <str>$parent`,
        { parent },
      ));
      const folderRows = yield* liftResult(this.dataSource.query<StoredRow>(
        `SELECT ${this.qualifyType(this.folderType)} { id, path, parent, name }
         FILTER .parent = <str>$parent`,
        { parent },
      ));
      const callerPrefix = parent === '' ? '' : `${parent}/`;
      const files: AtomSummary[] = fileRows.map(r => ({
        type: 'object-summary',
        key: callerPrefix + r.name,
      }));
      const folders: AtomSummary[] = folderRows.map(r => ({
        type: 'folder-summary',
        key: callerPrefix + r.name,
      }));
      return [...files, ...folders]
        .filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one Gel row of type ContentiaFile; the extension is stored in the `extension` property.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over EdgeQL result arrays; native OFFSET/LIMIT pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Gel runs each EdgeQL statement as one serializable transaction. createObject relies on the '
          + 'exclusive constraints on `path` and `(.parent, .name)`, updateObject filters on `.revision`, and an empty '
          + 'folder is deleted by a DELETE whose filter requires it to have no children.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
