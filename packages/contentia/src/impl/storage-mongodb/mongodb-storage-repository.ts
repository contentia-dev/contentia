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

import { MongoDataSource, type StorageDoc } from './mongodb-datasource.js';

export interface MongoStorageRepositoryOptions {
  readonly dataSource: MongoDataSource;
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
  const segments = stripSlashes(folder).split('/').filter(s => s !== '');
  return segments.map((_, i) => segments.slice(0, i + 1).join('/'));
};

const revisionIdOf = (doc: StorageDoc): string | undefined => doc.revision;

/** A fresh opaque revision for every write. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

/** `_id` of a folder document: its key with a trailing `/`, which no object `_id` has. */
const folderId = (key: string): string => `${stripSlashes(key)}/`;

/**
 * A {@link StorageRepository} backed by a single MongoDB collection.
 *
 * Document model: one row per Contentia atom. `_id` is the key without its
 * extension for files (`notes/hello`) and the key with a trailing slash for
 * folders (`notes/`); `parent` / `name` / `type` carry the hierarchy fields.
 * The collection is expected to have a compound index on `(type, parent, name)`
 * and a single index on `parent` — neither is created by the repository.
 *
 * Implementation notes:
 *
 *  - **Aggregation pipeline as the listing DSL.** `listAtomSummaries`
 *    dispatches `aggregate([{$match: {parent}}, {$sort: {name:1}}, {$project: {content: 0}}])`
 *    — the `$project: {content: 0}` stage is the load-bearing one, it
 *    suppresses the heavy body field that listings never need.
 *
 *  - **Driver-agnostic.** The repository depends on a structural
 *    `MongoCollectionLike` shape rather than the official `mongodb` driver.
 *    Atlas Data API shims, in-memory mocks, and the native driver all
 *    satisfy it.
 *
 *  - **Folder documents for every ancestor.** Creating an object or folder
 *    inserts a folder document for each missing ancestor (a duplicate key
 *    means it is already there), so listings show the whole tree.
 *
 *  - **Write preconditions.** `createObject` is an `insertOne` on the
 *    extension-free `_id`, so a second create of a key fails with a duplicate
 *    key error whatever its extension. File documents carry a `revision`
 *    token, fresh on every content write, and every content write is a
 *    `replaceOne` filtered on the token it read; `metadata.revisionId` is that
 *    token. Folder removal checks for children first, in its own request.
 *
 *  - **Two round-trips for multi-key removal.** `removeAtoms(N)` issues N
 *    parallel `findOne` calls (one per key) to
 *    resolve each path to its `_id` and detect missing keys, then issues a
 *    single `deleteMany({_id: {$in: [...]}})` to remove the found documents.
 *    Two observable round-trips total; no aggregate is involved.
 */
export class MongoStorageRepository extends StorageRepository {
  private readonly dataSource: MongoDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: MongoStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.dataSource = dataSource;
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

  /** `_id` of an object: its key without the extension, so a key holds one object whatever its extension. */
  private fileId(key: string): string {
    const { parent, name } = splitPath(this.stripExtension(key));
    return parent === '' ? name : `${parent}/${name}`;
  }

  /**
   * Insert a folder document for each key that has none, top-down. A
   * duplicate key means the folder already exists; any other failure fails.
   */
  private ensureFolders(keys: readonly string[]): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      for (const key of keys) {
        const { parent, name } = splitPath(key);
        const now = new Date().toISOString();
        const inserted = yield* Effect.result(liftResult(this.dataSource.insertOne({
          _id: folderId(key),
          type: TYPE_FOLDER,
          parent,
          name,
          createdAt: now,
          updatedAt: now,
        })));
        if (Result.isFailure(inserted) && !(inserted.failure instanceof EntryAlreadyExistsError)) {
          return yield* Effect.fail(inserted.failure);
        }
      }
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitPath(this.stripExtension(key));
        const doc = yield* liftResult(this.dataSource.findFileDoc(parent, name));
        if (!doc) {
          return yield* Effect.fail(new NotFoundError(`MongoDB document not found: ${key}`));
        }
        const extension = doc.extension ?? this.defaultFileExtension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: doc.content ?? '',
        });
        const callerKey = doc.parent === '' ? doc.name : `${doc.parent}/${doc.name}`;
        return {
          type: 'object',
          key: callerKey,
          createdAt: doc.createdAt ?? new Date(0).toISOString(),
          updatedAt: doc.updatedAt ?? new Date(0).toISOString(),
          content,
          metadata: { extension, revisionId: revisionIdOf(doc) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          const any = yield* liftResult(this.dataSource.hasDescendants(''));
          if (!any) {
            return yield* Effect.fail(new NotFoundError('MongoDB folder not found: <root>'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* liftResult(this.dataSource.findById(folderId(k)));
        if (explicit && explicit.type === TYPE_FOLDER) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        const implicit = yield* liftResult(this.dataSource.hasDescendants(k));
        if (implicit) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`MongoDB folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitPath(this.stripExtension(key));
        const doc = yield* liftResult(this.dataSource.findFileDoc(parent, name));
        if (doc) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit).pipe(
          Effect.mapError(e => e instanceof NotFoundError ? new NotFoundError(`MongoDB path not found: ${key}`) : e),
        );
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const { parent, name } = splitPath(this.stripExtension(create.key));

        const existing = yield* liftResult(this.dataSource.findFileDoc(parent, name));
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
        const now = new Date().toISOString();

        yield* this.ensureFolders(folderChain(parent));
        // The `_id` carries no extension: a concurrent create of the same key, in
        // any extension, fails here with a duplicate key.
        yield* liftResult(this.dataSource.insertOne({
          _id: this.fileId(create.key),
          type: TYPE_FILE,
          parent,
          name,
          extension,
          content: serialized,
          revision: newRevision(),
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
        const { parent, name } = splitPath(this.stripExtension(update.key));
        const existing = yield* liftResult(this.dataSource.findFileDoc(parent, name));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`MongoDB document not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== revisionIdOf(existing)) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `MongoDB document ${update.key} is at revision ${revisionIdOf(existing)}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension ?? this.defaultFileExtension,
            content: update.content,
          });
          // Filtered on the revision read above, which is the caller's when it
          // passed one: a write that landed in between makes this match nothing.
          const replaced = yield* liftResult(this.dataSource.replaceAtRevision({
            ...existing,
            content: serialized,
            revision: newRevision(),
            updatedAt: new Date().toISOString(),
          }, existing.revision));
          if (!replaced) {
            return yield* Effect.fail(
              new VersionMismatchError(`MongoDB document ${update.key} changed while it was being updated`),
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
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const existing = yield* liftResult(this.dataSource.findFileDoc(parent, name));
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: create.key, content: create.content, metadata: create.metadata }),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        yield* this.ensureFolders(folderChain(k));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const cleanKeys = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        const skipped0 = keys.length - cleanKeys.length;
        if (cleanKeys.length === 0) {
          for (let i = 0; i < skipped0; i++) {
            yield* emit.recoverableError(new BadRequestError(`Refusing to delete empty key`));
          }
          return { removed: 0, skipped: skipped0 };
        }

        // ── Round-trip 1: resolve every key to its file document, one
        //    `findOne` per key in parallel. A failed lookup fails the whole
        //    removal before anything is deleted.
        const fileProbes = yield* Effect.forEach(cleanKeys, key => {
          const { parent, name } = splitPath(this.stripExtension(key));
          return Effect.map(liftResult(this.dataSource.findFileDoc(parent, name)), doc => ({ key, doc }));
        }, { concurrency: 'unbounded' });

        const found = fileProbes.flatMap(p => p.doc ? [p.doc] : []);
        const fileMissing = fileProbes.filter(p => p.doc === null).map(p => p.key);

        // ── Round-trip 1b: for keys with no matching file, probe for a folder
        //    document and for children. A folder with children is non-empty
        //    whether or not it has a document of its own. The delete below is a
        //    separate request, so a child added in between goes unnoticed.
        const folderProbes = yield* Effect.forEach(fileMissing, key =>
          Effect.gen({ self: this }, function*() {
            const doc = yield* liftResult(this.dataSource.findById(folderId(key)));
            const hasChildren = yield* liftResult(this.dataSource.hasDescendants(key));
            return { key, folder: doc?.type === TYPE_FOLDER ? doc : null, hasChildren };
          }), { concurrency: 'unbounded' });

        const emptyFolders = folderProbes.flatMap(p =>
          p.folder !== null && !p.hasChildren ? [{ key: p.key, folder: p.folder }] : []
        );
        const nonEmptyFolders = folderProbes.filter(p => p.hasChildren);
        const trulyMissing = folderProbes.filter(p => p.folder === null && !p.hasChildren);

        const foundIds = found.map(doc => doc._id);

        // ── Round-trip 2: one `deleteMany({_id: {$in: [...]}})` — atomic,
        //    independent of N.
        if (foundIds.length > 0) {
          yield* liftResult(this.dataSource.deleteByIds(foundIds));
        }

        // ── Round-trip 3: one more `deleteMany` for the empty folder documents.
        const folderIdsToDelete = emptyFolders.map(ef => ef.folder._id);
        if (folderIdsToDelete.length > 0) {
          yield* liftResult(this.dataSource.deleteByIds(folderIdsToDelete));
        }

        let removed = 0;
        let skipped = skipped0;
        for (const doc of found) {
          const callerKey = doc.parent === '' ? doc.name : `${doc.parent}/${doc.name}`;
          yield* emit.data(callerKey);
          removed += 1;
        }
        for (const ef of emptyFolders) {
          yield* emit.data(ef.key);
          removed += 1;
        }
        for (const nef of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${nef.key}`));
          skipped += 1;
        }
        for (const m of trulyMissing) {
          yield* emit.recoverableError(new NotFoundError(`MongoDB document not found: ${m.key}`));
          skipped += 1;
        }
        return { removed, skipped };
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
   * The aggregation pipeline does the work. `$project: {content: 0}` is
   * the load-bearing stage — it strips the heavy content field from
   * listing results, so a folder of 10k 50KB documents stays bounded.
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

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const parent = stripSlashes(folderKey);
      const docs = yield* liftResult(this.dataSource.aggregateChildren(parent));
      const summaries: AtomSummary[] = docs.map(doc => {
        const callerKey = doc.parent === '' ? doc.name : `${doc.parent}/${doc.name}`;
        return doc.type === TYPE_FILE
          ? { type: 'object-summary', key: callerKey }
          : { type: 'folder-summary', key: callerKey };
      });
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one MongoDB document with its extension in `extension`; its `_id` is the key '
          + 'without the extension, so a key holds one object.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over aggregation pipeline output; native `$skip`/`$limit` are not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject is an insertOne on `_id`, the key without its extension, so a second create of '
          + 'the key fails with a duplicate key error (on a sharded collection, only when `_id` is the shard key). '
          + "A content write is a replaceOne filtered on the revision token it read. removeAtoms counts a folder's "
          + 'children and deletes it in separate requests, because a MongoDB delete can only test the document it '
          + 'deletes.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
