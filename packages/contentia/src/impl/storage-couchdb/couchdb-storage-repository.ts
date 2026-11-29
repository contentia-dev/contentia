import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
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

import { CouchDbDataSource, errorForBulkEntry, type StorageDoc } from './couchdb-datasource.js';

export interface CouchDbStorageRepositoryOptions {
  readonly dataSource: CouchDbDataSource;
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

/**
 * A {@link StorageRepository} backed by [Apache CouchDB](https://docs.couchdb.org/)
 * (also speaks to IBM Cloudant and any CouchDB-protocol-compatible store).
 *
 * Each Contentia object becomes one CouchDB document; each Contentia folder becomes
 * one CouchDB document with `type: 'folder'`. The doc id encodes the key
 * (with file extension for objects), and a `parent` field stores the
 * containing folder path. Listing children is a single Mango query:
 *
 *     POST /db/_find  {selector: {parent: 'notes'}}
 *
 * The interesting traits of this backend:
 *
 *  - **First-class revisions.** Every document carries `_rev`. Updates must
 *    pass the current `_rev`; CouchDB returns **409 Conflict** when stale.
 *    The repository surfaces 409 as `EntryAlreadyExistsError` on create, as
 *    `VersionMismatchError` on update, and as a recoverable
 *    `VersionMismatchError` in `removeAtoms`. CouchDB only guarantees the
 *    409 on a single node: across shard copies or replicas, two racing
 *    writes can both be accepted, and the loser stays as a conflict revision.
 *
 *  - **Folder documents for every ancestor.** Creating an object or folder
 *    writes the missing folder documents above it in one `_bulk_docs`; a
 *    conflict there means the folder already exists.
 *
 *  - **`POST /_bulk_docs` for multi-key writes.** `removeAtoms(N)` probes
 *    keys first as file docs (one `POST /_find`), then probes any remaining
 *    keys as folder docs (one `POST /_find` per missing key, plus a children
 *    check to guard against removing non-empty folders). A single
 *    `POST /_bulk_docs` then deletes all resolved docs. The bulk endpoint
 *    reports per-doc success / conflict — `removed` and `skipped` come from
 *    inspecting the response array, not the probe maps.
 */
export class CouchDbStorageRepository extends StorageRepository {
  private readonly dataSource: CouchDbDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: CouchDbStorageRepositoryOptions) {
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

  /**
   * Find the live file doc for an extension-free key. Single Mango query —
   * CouchDB returns the full doc (with `_rev` and `content`) inline, so a
   * second `GET` is never needed. A failed query fails; only an empty
   * result means the key is free.
   */
  private findFileDoc(key: string): Effect.Effect<StorageDoc | null, ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.find<StorageDoc>({ selector: this.fileSelector(key), limit: 1 })),
      docs => docs[0] ?? null,
    );
  }

  /** Mango selector for a single file doc by extension-free key. */
  private fileSelector(key: string): Record<string, unknown> {
    const { parent, name } = splitPath(this.stripExtension(stripSlashes(key)));
    return { type: TYPE_FILE, parent, name };
  }

  /** Existence probe for a folder — either an explicit doc, or any descendant. */
  private hasFolder(key: string): Effect.Effect<boolean, ContentiaError> {
    const k = stripSlashes(key);
    // The root exists if anything exists; any other folder if it has a
    // folder doc or a child.
    const selector = k === '' ? {} : { $or: [{ _id: k, type: TYPE_FOLDER }, { parent: k }] };
    return Effect.map(
      liftResult(this.dataSource.find<StorageDoc>({ selector, limit: 1 })),
      docs => docs.length > 0,
    );
  }

  /**
   * Write a folder doc for each key that has none, in one `_bulk_docs`. A
   * `conflict` entry means the doc already exists; any other error fails.
   */
  private ensureFolders(keys: readonly string[]): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      if (keys.length === 0) return;
      const results = yield* liftResult(this.dataSource.bulkDocs(keys.map(key => {
        const { parent, name } = splitPath(key);
        return { _id: key, type: TYPE_FOLDER, parent, name };
      })));
      const failed = results.find(entry => entry.error !== undefined && entry.error !== 'conflict');
      if (failed) return yield* Effect.fail(errorForBulkEntry(failed));
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const doc = yield* this.findFileDoc(key);
        if (!doc) {
          return yield* Effect.fail(new NotFoundError(`CouchDB document not found: ${key}`));
        }
        const extension = doc.extension ?? this.defaultFileExtension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: doc.content ?? '',
        });
        const callerKey = doc.parent === '' ? doc.name : `${doc.parent}/${doc.name}`;
        const now = new Date().toISOString();
        return {
          type: 'object',
          key: callerKey,
          createdAt: now,
          updatedAt: now,
          content,
          metadata: { extension, revisionId: doc._rev },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const exists = yield* this.hasFolder(key);
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`CouchDB folder not found: ${key || '<root>'}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const doc = yield* this.findFileDoc(key);
        if (doc) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const isDir = yield* this.hasFolder(key);
        if (isDir) return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return yield* Effect.fail(new NotFoundError(`CouchDB path not found: ${key}`));
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* this.findFileDoc(create.key);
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
        const id = parent === '' ? `${name}.${extension}` : `${parent}/${name}.${extension}`;
        yield* this.ensureFolders(folderChain(parent));
        // PUT without _rev creates the doc; 409 means another writer got there first.
        yield* liftResult(this.dataSource.put({
          _id: id,
          type: TYPE_FILE,
          parent,
          name,
          extension,
          content: serialized,
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileDoc(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`CouchDB document not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing._rev) {
          return yield* Effect.fail(
            new VersionMismatchError(`CouchDB document ${update.key} is at revision ${existing._rev}, not ${expected}`),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension ?? this.defaultFileExtension,
            content: update.content,
          });
          // The revision just read, which is the caller's when it passed one:
          // CouchDB answers 409 (VersionMismatchError) if the doc moved on.
          yield* liftResult(this.dataSource.put({ ...existing, content: serialized }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileDoc(create.key);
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
        if (k === '') {
          // Root has no doc; consider it always present.
          return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        }
        yield* this.ensureFolders(folderChain(k));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        if (k.length === 0) return { removed: 0, skipped: keys.length };

        // ── Round-trip 1: resolve file keys via one Mango find ──
        const selectors = k.map(key => this.fileSelector(key));
        const finds = yield* liftResult(this.dataSource.find<StorageDoc>({
          selector: selectors.length === 1 ? selectors[0]! : { $or: selectors },
          limit: k.length + 16,
        }));

        const fileDocsByKey = new Map<string, StorageDoc>();
        for (const doc of finds) {
          const callerKey = doc.parent === '' ? doc.name : `${doc.parent}/${doc.name}`;
          fileDocsByKey.set(callerKey, doc);
        }

        // ── Round-trips 1b: for keys not found as files, probe as folder docs ──
        // The delete is a later request, so a child added in between goes unnoticed.
        const missingFromFile = k.filter(key => !fileDocsByKey.has(stripSlashes(this.stripExtension(key))));
        const folderDocsByKey = new Map<string, StorageDoc>();
        const hasChildrenSet = new Set<string>();
        for (const key of missingFromFile) {
          const stripped = stripSlashes(key);
          const folderFind = yield* liftResult(this.dataSource.find<StorageDoc>({
            selector: { _id: stripped, type: TYPE_FOLDER },
            limit: 1,
          }));
          const folderDoc = folderFind[0] ?? null;
          const childFind = yield* liftResult(this.dataSource.find<StorageDoc>({
            selector: { parent: stripped },
            limit: 1,
          }));
          if (childFind.length > 0) {
            hasChildrenSet.add(stripped);
          } else if (folderDoc) {
            folderDocsByKey.set(stripped, folderDoc);
          }
        }

        // ── Round-trip 2: one _bulk_docs DELETE for all resolved docs ──
        const toDelete = [
          ...k.flatMap(key => {
            const d = fileDocsByKey.get(stripSlashes(this.stripExtension(key)));
            return d ? [{ _id: d._id, _rev: d._rev, _deleted: true }] : [];
          }),
          ...[...folderDocsByKey.values()].map(d => ({ _id: d._id, _rev: d._rev, _deleted: true })),
        ];

        // Track which IDs were successfully deleted (no error in bulk response).
        const successfullyDeletedIds = new Set<string>();
        if (toDelete.length > 0) {
          const bulkResult = yield* liftResult(this.dataSource.bulkDocs(toDelete));
          // CouchDB returns per-doc results — conflicts are reported here, not via HTTP status.
          for (const entry of bulkResult) {
            if (entry.error) {
              yield* emit.recoverableError(errorForBulkEntry(entry));
            } else {
              successfullyDeletedIds.add(entry.id);
            }
          }
        }

        // Emit results based on bulk outcome, not on the probe maps.
        let removed = 0;
        let skipped = 0;
        for (const key of k) {
          const stripped = stripSlashes(this.stripExtension(key));
          const fileDoc = fileDocsByKey.get(stripped);
          const folderDoc = folderDocsByKey.get(stripped);
          if (hasChildrenSet.has(stripped)) {
            yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${key}`));
            skipped += 1;
          } else if (fileDoc ?? folderDoc) {
            const docId = (fileDoc ?? folderDoc)!._id;
            if (successfullyDeletedIds.has(docId)) {
              yield* emit.data(stripped);
              removed += 1;
            } else {
              // Conflict was already reported as a recoverable error above.
              skipped += 1;
            }
          } else {
            yield* emit.recoverableError(new NotFoundError(`CouchDB document not found: ${key}`));
            skipped += 1;
          }
        }
        return { removed, skipped: skipped + (keys.length - k.length) };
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

  /** Single Mango query on `parent`. */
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
      const docs = yield* liftResult(this.dataSource.find<StorageDoc>({
        selector: { parent },
        limit: 1000,
      }));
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
        description:
          'Each object is one CouchDB document with the extension stored in `extension` and encoded in `_id`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over Mango `POST /_find` responses; CouchDB bookmarks not surfaced.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'CouchDB answers 409 to a PUT with a stale `_rev`, or without one for an `_id` that exists, but '
          + 'only on a single node: across shard copies (Cloudant, or a cluster with n > 1) or replicas, two racing '
          + 'writes can both be accepted, and the loser is kept as a conflict revision. The `_id` also carries the '
          + 'extension, so a create of the key in another extension is caught only by the lookup before the PUT. '
          + 'removeAtoms checks a folder for children and deletes it in separate requests; CouchDB has no '
          + 'multi-document transactions.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
