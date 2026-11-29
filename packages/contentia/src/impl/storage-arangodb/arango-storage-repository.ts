import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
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

import type { ArangoDataSource, ArangoDocMeta } from './arango-datasource.js';

export interface ArangoStorageRepositoryOptions {
  readonly dataSource: ArangoDataSource;
  /** File collection. Default `contentia_files`. */
  readonly fileCollection?: string;
  /** Folder collection. Default `contentia_folders`. */
  readonly folderCollection?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_COLLECTION = 'contentia_files';
const DEFAULT_FOLDER_COLLECTION = 'contentia_folders';

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
];

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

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

const validateCollectionName = (name: string): void => {
  // ArangoDB collection names: must start with letter, then letters/numbers/-/_
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
    throw new BadRequestError(`Invalid ArangoDB collection name: ${name}`);
  }
};

/**
 * Bytes that pass through `pathToKey` unchanged: ArangoDB's allowed `_key` characters minus `%`,
 * the escape character, and `:`, which SmartGraphs and SmartJoins reserve as a separator.
 */
const KEY_SAFE_BYTE = /^[A-Za-z0-9_\-.@()+,=;$!*']$/;

/**
 * Encode a Contentia path as an ArangoDB `_key`. `/` is reserved for `_id` (`collection/key`), so
 * every byte outside the allowed key characters, `%` included, is written as `%XX` (UTF-8, upper
 * case hex). The encoding is injective: two different paths never share a `_key`.
 */
const pathToKey = (path: string): string => {
  let out = '';
  for (const byte of new TextEncoder().encode(stripSlashes(path))) {
    const char = String.fromCharCode(byte);
    out += KEY_SAFE_BYTE.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
};

/** Decode a `_key` made by {@link pathToKey}. Throws `URIError` on a malformed `%` escape. */
const keyToPath = (key: string): string => decodeURIComponent(key);

interface StoredRecord {
  _key: string;
  type: 'file' | 'folder';
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  createdAt: string;
  updatedAt: string;
}

type FileRecord = StoredRecord & ArangoDocMeta;

/**
 * A {@link StorageRepository} backed by ArangoDB via the HTTP API. Two
 * document collections — `contentia_files` and `contentia_folders` — hold the
 * data. Every operation flows through AQL except `createOrUpdateObject`,
 * which uses the direct document endpoint in replace mode, and folder reads
 * by `_key`.
 *
 *  - Reads are `FOR doc IN collection FILTER … RETURN doc`.
 *  - Writing an object also writes a folder document for every folder above
 *    it (`INSERT … OPTIONS { overwriteMode: "ignore" }`), so listings show them.
 *  - An object's `_key` is its key without the extension, so `createObject`'s
 *    `INSERT` fails on a concurrent create of the key in any extension.
 *  - `updateObject` with a `metadata.revisionId` sends it as `_rev` with
 *    `ignoreRevs: false`, so a stale revision fails with `VersionMismatchError`.
 *  - `removeAtoms` deletes every object in one `FOR … REMOVE … RETURN OLD._key`
 *    query, which runs as one transaction.
 *
 * `_key` values are percent-encoded paths (see {@link pathToKey}), since
 * Arango reserves `/` for the qualified `_id` (`collection/key`).
 */
export class ArangoStorageRepository extends StorageRepository {
  private readonly dataSource: ArangoDataSource;
  private readonly fileCollection: string;
  private readonly folderCollection: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: ArangoStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileCollection = DEFAULT_FILE_COLLECTION,
      folderCollection = DEFAULT_FOLDER_COLLECTION,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateCollectionName(fileCollection);
    validateCollectionName(folderCollection);

    this.dataSource = dataSource;
    this.fileCollection = fileCollection;
    this.folderCollection = folderCollection;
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

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /** `_key` of an object: its encoded key without the extension, so a key holds one object whatever its extension. */
  private fileDocKey(key: string): string {
    const { parent, name } = splitPath(this.stripExtension(key));
    return pathToKey(parent === '' ? name : `${parent}/${name}`);
  }

  /**
   * Resolve an extension-free key to its file record via one AQL query.
   * `null` only when the query succeeds and matches nothing; a failed query
   * fails with its mapped error. Indexed lookup on `(type, parent, name)` if
   * the recommended persistent index is declared.
   */
  private findFileRecord(key: string): Effect.Effect<FileRecord | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return Effect.map(
      liftResult(this.dataSource.aql<FileRecord>(
        `FOR doc IN ${this.fileCollection}
           FILTER doc.type == @type AND doc.parent == @parent AND doc.name == @name
           LIMIT 1
           RETURN doc`,
        { type: TYPE_FILE, parent, name },
      )),
      rows => rows[0] ?? null,
    );
  }

  /** Whether any object or folder document sits directly inside `folder`. */
  private hasChildren(folder: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      for (const collection of [this.fileCollection, this.folderCollection]) {
        const rows = yield* liftResult(this.dataSource.aql<unknown>(
          `FOR doc IN ${collection}
             FILTER doc.parent == @parent
             LIMIT 1
             RETURN doc`,
          { parent: folder },
        ));
        if (rows.length > 0) return true;
      }
      return false;
    });
  }

  /**
   * Write a folder document for `folder` and every folder above it, in one
   * AQL query. Documents that already exist are left as they are.
   */
  private ensureFolders(folder: string): Effect.Effect<void, ContentiaError> {
    const chain = folderChain(folder);
    if (chain.length === 0) return Effect.void;
    const now = new Date().toISOString();
    const folders: StoredRecord[] = chain.map(path => ({
      _key: pathToKey(path),
      type: TYPE_FOLDER,
      ...splitPath(path),
      path,
      createdAt: now,
      updatedAt: now,
    }));
    return Effect.asVoid(liftResult(this.dataSource.aql(
      `FOR f IN @folders INSERT f INTO ${this.folderCollection} OPTIONS { overwriteMode: "ignore" }`,
      { folders },
    )));
  }

  private toObject(key: string, row: FileRecord): Effect.Effect<StorageObject, ContentiaError> {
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
        // `_rev` is Arango's optimistic-concurrency token — bumped on
        // every write, server-managed.
        metadata: { extension, revisionId: row._rev },
      } satisfies StorageObject;
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* this.findFileRecord(key);
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`ArangoDB document not found: ${key}`));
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
          // Root — succeed if anything exists.
          for (const collection of [this.fileCollection, this.folderCollection]) {
            const probe = yield* liftResult(this.dataSource.aql<unknown>(
              `FOR doc IN ${collection} LIMIT 1 RETURN doc`,
            ));
            if (probe.length > 0) {
              const now = new Date().toISOString();
              return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
            }
          }
          return yield* Effect.fail(new NotFoundError('ArangoDB root folder is empty'));
        }
        const explicit = yield* liftResult(this.dataSource.getDocument<StoredRecord>(
          this.folderCollection,
          pathToKey(k),
        ));
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // A folder with no document of its own still exists while something sits in it.
        if (yield* this.hasChildren(k)) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`ArangoDB folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.findFileRecord(key);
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
        const existing = yield* this.findFileRecord(create.key);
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
        const doc: StoredRecord = {
          _key: this.fileDocKey(create.key),
          type: TYPE_FILE,
          path: fullPath,
          parent,
          name,
          extension,
          content: serialized,
          createdAt: now,
          updatedAt: now,
        };
        yield* this.ensureFolders(parent);
        // A concurrent create of the same key, in any extension, loses here with
        // errorNum 1210 → EntryAlreadyExistsError.
        yield* liftResult(this.dataSource.aql(
          `INSERT @doc INTO ${this.fileCollection} RETURN NEW`,
          { doc },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRecord(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`ArangoDB document not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing._rev) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `ArangoDB document ${update.key} is at revision ${existing._rev}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension ?? this.defaultFileExtension,
            content: update.content,
          });
          const changes = { content: serialized, updatedAt: new Date().toISOString() };
          // With a revision, ArangoDB compares `_rev` itself, so a write that lands
          // between the read above and this update still fails (errorNum 1200).
          yield* liftResult(
            expected === undefined
              ? this.dataSource.aql(
                `UPDATE @key WITH @changes IN ${this.fileCollection} RETURN NEW`,
                { key: existing._key, changes },
              )
              : this.dataSource.aql(
                `UPDATE { _key: @key, _rev: @rev } WITH @changes IN ${this.fileCollection}
                   OPTIONS { ignoreRevs: false }
                   RETURN NEW`,
                { key: existing._key, rev: expected, changes },
              ),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRecord(create.key);
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();
        const doc: StoredRecord = {
          _key: this.fileDocKey(create.key),
          type: TYPE_FILE,
          path: fullPath,
          parent,
          name,
          extension,
          content: serialized,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        yield* this.ensureFolders(parent);
        // Direct document upsert (replace mode) for idempotency.
        yield* liftResult(this.dataSource.upsertDocument(this.fileCollection, doc, { overwriteMode: 'replace' }));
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
   * fails the whole call. The objects are then removed by ONE AQL query,
   * which runs as one transaction:
   *
   * ```aql
   * FOR doc IN contentia_files
   *   FILTER doc.path IN @paths
   *   REMOVE doc IN contentia_files
   *   RETURN OLD._key
   * ```
   *
   * A key that is not an object is treated as a folder: one with something
   * in it is skipped with a recoverable `ForbiddenError`, an empty folder
   * document is removed, and anything else is skipped with a recoverable
   * `NotFoundError`.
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

        // ── Resolve every key: object, non-empty folder, empty folder document, or nothing.
        // The deletes are later queries, so a child added in between goes unnoticed.
        const files: Array<{ key: string, record: FileRecord }> = [];
        const emptyFolders: Array<{ key: string, docKey: string }> = [];
        const nonEmptyFolders: string[] = [];
        const missing: string[] = [];
        for (const k of cleanKeys) {
          const record = yield* this.findFileRecord(k);
          if (record) {
            files.push({ key: k, record });
            continue;
          }
          if (yield* this.hasChildren(k)) {
            nonEmptyFolders.push(k);
            continue;
          }
          const folder = yield* liftResult(this.dataSource.getDocument<StoredRecord>(
            this.folderCollection,
            pathToKey(k),
          ));
          if (folder) emptyFolders.push({ key: k, docKey: folder._key });
          else missing.push(k);
        }

        // ── ONE AQL `FOR ... REMOVE` query for every object. It returns the
        // `_key` of each document it removed; one deleted in the meantime is missing.
        let removed = 0;
        if (files.length > 0) {
          const removedKeys = new Set(
            yield* liftResult(this.dataSource.aql<string>(
              `FOR doc IN ${this.fileCollection}
                 FILTER doc.path IN @paths
                 REMOVE doc IN ${this.fileCollection}
                 RETURN OLD._key`,
              { paths: files.map(f => f.record.path) },
            )),
          );
          for (const f of files) {
            if (removedKeys.has(f.record._key)) {
              removed += 1;
              yield* emit.data(f.key);
            } else {
              missing.push(f.key);
            }
          }
        }

        // ── Empty folder documents, one query each.
        for (const ef of emptyFolders) {
          const result = yield* Effect.result(liftResult(this.dataSource.aql<string>(
            `REMOVE @key IN ${this.folderCollection} RETURN OLD._key`,
            { key: ef.docKey },
          )));
          if (Result.isSuccess(result)) {
            removed += 1;
            yield* emit.data(ef.key);
          } else if (result.failure instanceof NotFoundError) {
            missing.push(ef.key);
          } else {
            return yield* Effect.fail(result.failure);
          }
        }

        for (const k of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${k}`));
        }
        for (const k of missing) {
          yield* emit.recoverableError(new NotFoundError(`ArangoDB document not found: ${k}`));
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

  /** Two AQL queries — one per collection — joined client-side. */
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

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const parent = stripSlashes(folderKey);
      const fileRows = yield* liftResult(this.dataSource.aql<StoredRecord>(
        `FOR doc IN ${this.fileCollection}
           FILTER doc.parent == @parent
           RETURN doc`,
        { parent },
      ));
      const folderRows = yield* liftResult(this.dataSource.aql<StoredRecord>(
        `FOR doc IN ${this.folderCollection}
           FILTER doc.parent == @parent
           RETURN doc`,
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
        description: 'Each object is one ArangoDB document with its extension in the `extension` field; its `_key` '
          + 'is the key without the extension, so a key holds one object.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over AQL cursor results; LIMIT/OFFSET pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject is an INSERT on `_key`, the encoded key without its extension, which fails with a '
          + 'unique constraint violation when the document exists. updateObject with a revisionId sends it as `_rev` '
          + 'with ignoreRevs: false, which ArangoDB checks as part of the write. removeAtoms checks a folder for '
          + 'children and deletes it in separate queries. One query would not close that gap: ArangoDB runs queries '
          + 'at snapshot isolation and detects conflicts only on the same document or unique index entry, so a child '
          + 'inserted meanwhile goes unnoticed.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}

/** Export the key-encoding helpers in case app code needs to construct `_key` values. */
export { keyToPath, pathToKey };
