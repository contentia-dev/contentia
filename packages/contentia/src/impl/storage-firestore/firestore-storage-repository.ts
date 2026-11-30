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
  InvalidData,
  NotFoundError,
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
  CompatibilityDate,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  naturalCompare,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';

import { unsupportedChanges } from 'contentia/storage';
import {
  type FirestoreCommitResult,
  FirestoreDataSource,
  type FirestoreDataSourceOptions,
  type FirestoreDocument,
  type FirestoreWrite,
  fromFirestoreFields,
  toFirestoreFields,
  validateSegments,
} from './firestore-datasource.js';

export interface FirestoreStorageRepositoryOptions extends FirestoreDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const TYPE_FIELD = '_type';
const EXTENSION_FIELD = '_extension';
const CONTENT_FIELD = '_content';

/** How often a transaction Firestore aborts for contention is tried, as its client libraries do. */
const MAX_TRANSACTION_ATTEMPTS = 5;

/** The writes a transaction body wants committed, and the value to answer once they are. */
interface TransactionPlan<A> {
  readonly writes: readonly FirestoreWrite[];
  readonly value: A;
}

/**
 * Strip the standard Firestore resource prefix off a document name to get
 * just the path under `documents/` — used when surfacing keys back to callers.
 */
const pathFromDocumentName = (name: string): string => {
  const marker = '/documents/';
  const idx = name.indexOf(marker);
  return idx === -1 ? name : name.slice(idx + marker.length);
};

/**
 * A {@link StorageRepository} backed by Firebase Firestore via its REST API.
 *
 * Mapping decision: every path segment becomes a Firestore document, every
 * folder owns an `items` subcollection holding its direct children. For a
 * storage key `a/b/c` under the default root, the wire path is
 * `contentia/a/items/b/items/c`. **Listing a folder is one native subcollection
 * GET** — no prefix scans, no client-side filtering.
 *
 * Each document stores:
 *
 *     _type       'file' | 'folder'
 *     _extension  on-server file extension                 (files only)
 *     _content    serialized object content (string)       (files only)
 *
 * Firestore values are typed on the wire; the data source's
 * `toFirestoreValue` / `fromFirestoreValue` helpers handle the wrapping.
 *
 * Path segments must match `^[A-Za-z0-9._-]+$` and must not be `.`, `..`
 * or `__*__`, so they're safe as Firestore document IDs. Anything outside
 * that surface area is rejected upfront with `BadRequestError`.
 *
 * Concurrent writers: `createObject`, `createFolder` and the folder case of
 * `removeAtoms` read and write in one read-write transaction, which Firestore
 * isolates serializably, and `updateObject` sends the caller's `revisionId`
 * (the document's `updateTime`) as a `PATCH` precondition. Every write
 * precondition is checked by Firestore as part of the write.
 *
 * Runtime-agnostic — only depends on `fetch`. Caller owns OAuth2 refresh via
 * the optional `tokenProvider` callback.
 */
export class FirestoreStorageRepository extends StorageRepository {
  private readonly dataSource: FirestoreDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: FirestoreStorageRepositoryOptions) {
    super();
    this.dataSource = new FirestoreDataSource(options);
    this.serializerRegistry = options.serializerRegistry;
    this.defaultFileExtension = options.defaultFileExtension.startsWith('.')
      ? options.defaultFileExtension.slice(1)
      : options.defaultFileExtension;
    this.availableExtensions = Object.keys(options.serializerRegistry);
    this.determineExtension = options.determineExtension ?? defaultDetermineExtension;
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  /** The object a file document holds, its stored content deserialized. */
  private toStorageObject(
    key: string,
    doc: FirestoreDocument,
    extension: string,
  ): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.map(
      deserializeStorageContent(this.serializerRegistry, {
        key,
        extension,
        raw: String(fromFirestoreFields(doc.fields ?? {})[CONTENT_FIELD] ?? ''),
      }),
      (content): StorageObject => ({
        type: 'object',
        key: trimSlashes(key),
        createdAt: doc.createTime,
        updatedAt: doc.updateTime,
        content,
        metadata: { extension, revisionId: doc.updateTime },
      }),
    );
  }

  /**
   * Run `body` in a read-write transaction and commit the writes it plans. `body` reads with the
   * transaction id it is given; Firestore treats those reads and the commit as happening at one
   * commit time, so the commit lands only if nothing it read has changed. A body that fails, or
   * plans no writes, rolls the transaction back. A transaction Firestore aborts for contention is
   * retried from the start, with a fresh read.
   */
  private runTransaction<A>(
    body: (transaction: string) => Effect.Effect<TransactionPlan<A>, ContentiaError>,
  ): Effect.Effect<{ value: A, commit: FirestoreCommitResult | null }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      let retryOf: string | undefined;
      for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt++) {
        const transaction = yield* liftResult(this.dataSource.beginTransaction(retryOf));
        retryOf = transaction;
        const plan = yield* Effect.result(body(transaction));
        if (Result.isFailure(plan) || plan.success.writes.length === 0) {
          // Releases the locks the reads took; the transaction expires on its own if this fails.
          yield* Effect.promise(() => this.dataSource.rollback(transaction));
          if (Result.isSuccess(plan)) return { value: plan.success.value, commit: null };
          if (plan.failure instanceof ConflictError) continue;
          return yield* Effect.fail(plan.failure);
        }
        const committed = yield* Effect.promise(() => this.dataSource.commit(plan.success.writes, transaction));
        if (Result.isSuccess(committed)) return { value: plan.success.value, commit: committed.success };
        if (!(committed.failure instanceof ConflictError)) return yield* Effect.fail(committed.failure);
      }
      return yield* Effect.fail(
        new ConflictError(
          `Firestore aborted the transaction ${MAX_TRANSACTION_ATTEMPTS} times because of contention; try again`,
        ),
      );
    });
  }

  /**
   * The writes that create the missing folders among `ancestors`, given their documents as read
   * in a transaction. Fails when an ancestor holds a file.
   */
  private folderChainWrites(
    ancestors: ReadonlyArray<readonly string[]>,
    docs: ReadonlyArray<FirestoreDocument | null>,
  ): ContentiaResult<FirestoreWrite[]> {
    const writes: FirestoreWrite[] = [];
    for (let i = 0; i < ancestors.length; i++) {
      const doc = docs[i];
      if (!doc) {
        writes.push({
          kind: 'set',
          segments: ancestors[i],
          fields: toFirestoreFields({ [TYPE_FIELD]: 'folder' }),
          precondition: { exists: false },
        });
      } else if (fromFirestoreFields(doc.fields ?? {})[TYPE_FIELD] !== 'folder') {
        // A file's document id is `<name>.<ext>`, so the folder `a.md` would be the file `a`.
        return Result.fail(
          new EntryAlreadyExistsError(`Cannot create folder "${ancestors[i].join('/')}": a file is stored there`),
        );
      }
    }
    return Result.succeed(writes);
  }

  /**
   * Probe each registered extension in parallel — one Firestore GET per
   * extension, all in flight at once. Returns the first existing file's
   * document + extension.
   */
  private async findExistingFile(
    key: string,
  ): Promise<ContentiaResult<{ doc: FirestoreDocument, extension: string } | null>> {
    const baseSegmentsResult = validateSegments(key);
    if (Result.isFailure(baseSegmentsResult)) return Result.fail(baseSegmentsResult.failure);
    const baseSegments = baseSegmentsResult.success;
    if (baseSegments.length === 0) return Result.succeed(null);

    const parentSegments = baseSegments.slice(0, -1);
    const baseName = baseSegments[baseSegments.length - 1];
    const probes = await Promise.all(
      this.availableExtensions.map(ext => this.dataSource.getDocument([...parentSegments, `${baseName}.${ext}`])),
    );
    for (let i = 0; i < probes.length; i++) {
      const probe = probes[i];
      if (Result.isFailure(probe)) return Result.fail(probe.failure);
      const doc = probe.success;
      if (!doc?.fields) continue;
      const fields = fromFirestoreFields(doc.fields);
      if (fields[TYPE_FIELD] === 'file') {
        return Result.succeed({ doc, extension: this.availableExtensions[i] });
      }
    }
    return Result.succeed(null);
  }

  /** Pull the path-relative key off a Firestore document name. */
  private childKey(parent: string, doc: FirestoreDocument): string {
    const path = pathFromDocumentName(doc.name);
    const segments = path.split('/');
    const childSegment = segments[segments.length - 1];
    return parent === '' ? childSegment : `${parent}/${childSegment}`;
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const found = yield* liftResult(this.findExistingFile(key));
        if (!found) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        return yield* this.toStorageObject(key, found.doc, found.extension);
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const segmentsResult = validateSegments(key);
        if (Result.isFailure(segmentsResult)) return yield* Effect.fail(segmentsResult.failure);
        const segments = segmentsResult.success;
        if (segments.length === 0) {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        const doc = yield* liftResult(this.dataSource.getDocument(segments));
        if (!doc) return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        const fields = fromFirestoreFields(doc.fields ?? {});
        if (fields[TYPE_FIELD] !== 'folder') {
          return yield* Effect.fail(new NotFoundError(`Key "${key}" is not a folder`));
        }
        return {
          type: 'folder',
          key: trimSlashes(key),
          createdAt: doc.createTime,
          updatedAt: doc.updateTime,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const segmentsResult = validateSegments(key);
        if (Result.isFailure(segmentsResult)) return yield* Effect.fail(segmentsResult.failure);
        const segments = segmentsResult.success;
        if (segments.length === 0) {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        const doc = yield* liftResult(this.dataSource.getDocument(segments));
        const fields = doc ? fromFirestoreFields(doc.fields ?? {}) : {};
        if (fields[TYPE_FIELD] === 'folder') {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit) as Effect.Effect<
          Atom,
          ContentiaError
        >;
      })
    );
  }

  /**
   * Create an object. The key under every registered extension and each ancestor folder are read
   * in one transaction, and the commit writes the file and any missing folders only if none of
   * those documents changed since: a concurrent create of the key, under any extension, or a
   * concurrent removal of an ancestor folder, makes one of the two writes fail or retry.
   */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const segmentsResult = validateSegments(create.key);
        if (Result.isFailure(segmentsResult)) return yield* Effect.fail(segmentsResult.failure);
        const segments = segmentsResult.success;
        if (segments.length === 0) {
          return yield* Effect.fail(new BadRequestError('Cannot create the root as an object'));
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });

        const parentSegments = segments.slice(0, -1);
        const baseName = segments[segments.length - 1];
        const fileSegments = [...parentSegments, `${baseName}.${extension}`];
        const otherExtensions = this.availableExtensions.filter(ext => ext !== extension);
        const variants = otherExtensions.map(ext => [...parentSegments, `${baseName}.${ext}`]);
        const ancestors = parentSegments.map((_, i) => parentSegments.slice(0, i + 1));

        const { commit } = yield* this.runTransaction(transaction =>
          Effect.gen({ self: this }, function*() {
            const docs = yield* liftResult(
              this.dataSource.batchGet([fileSegments, ...variants, ...ancestors], transaction),
            );
            if (docs[0]) {
              const isFile = fromFirestoreFields(docs[0].fields ?? {})[TYPE_FIELD] === 'file';
              return yield* Effect.fail(
                new EntryAlreadyExistsError(
                  isFile
                    ? `An object with key "${create.key}" already exists with extension .${extension}`
                    : `Cannot create "${create.key}" as .${extension}: a folder is stored at that document id`,
                ),
              );
            }
            const clash = otherExtensions.find((_, i) => {
              const doc = docs[1 + i];
              return doc !== null && fromFirestoreFields(doc.fields ?? {})[TYPE_FIELD] === 'file';
            });
            if (clash !== undefined) {
              return yield* Effect.fail(
                new EntryAlreadyExistsError(
                  `An object with key "${create.key}" already exists with extension .${clash}`,
                ),
              );
            }
            const folderWrites = yield* Effect.fromResult(
              this.folderChainWrites(ancestors, docs.slice(1 + variants.length)),
            );
            const fileWrite: FirestoreWrite = {
              kind: 'set',
              segments: fileSegments,
              fields: toFirestoreFields({
                [TYPE_FIELD]: 'file',
                [EXTENSION_FIELD]: extension,
                [CONTENT_FIELD]: serialized,
              }),
              precondition: { exists: false },
            };
            return { writes: [...folderWrites, fileWrite], value: undefined };
          })
        );
        // The commit's own update time, rather than a read-back that could see a later write.
        const updateTime = commit?.writeResults.at(-1)?.updateTime ?? commit?.commitTime;
        return yield* this.toStorageObject(create.key, {
          name: fileSegments.join('/'),
          fields: toFirestoreFields({ [CONTENT_FIELD]: serialized }),
          createTime: updateTime,
          updateTime,
        }, extension);
      })
    );
  }

  /**
   * Replace an object's content. The `PATCH` carries the caller's `revisionId` as the
   * `currentDocument.updateTime` precondition, so Firestore refuses it when the document changed
   * since; without one, it is conditional on the document still existing.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const found = yield* liftResult(this.findExistingFile(update.key));
        if (!found) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        if (!update.content) return yield* this.toStorageObject(update.key, found.doc, found.extension);
        const expected = update.metadata?.revisionId;
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: update.key,
          extension: found.extension,
          content: update.content,
        });
        // Reuse the doc's existing segments — we know its path from `doc.name`.
        const segments = this.segmentsFromWirePath(pathFromDocumentName(found.doc.name));
        const written = yield* liftResult(this.dataSource.putDocument(
          segments,
          toFirestoreFields({
            [TYPE_FIELD]: 'file',
            [EXTENSION_FIELD]: found.extension,
            [CONTENT_FIELD]: serialized,
          }),
          expected !== undefined ? { updateTime: expected } : { exists: true },
        ));
        // The PATCH answers with the document it wrote; a read-back could see a later write.
        return yield* this.toStorageObject(update.key, written, found.extension);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: create.key, content: create.content }),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  /**
   * Reverse `documentPath` — take a wire path like `contentia/a/items/b/items/c.md`
   * and recover the segments `[a, b, c.md]`. The items-collection name is
   * dynamic, so we ask the data source for it.
   */
  private segmentsFromWirePath(path: string): string[] {
    const parts = path.split('/');
    // parts = [rootCollection, seg, items, seg, items, seg, ...]
    const out: string[] = [];
    for (let i = 1; i < parts.length; i += 2) out.push(parts[i]);
    return out;
  }

  /** Write a folder marker for the folder and each missing ancestor, in one transaction. */
  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const segmentsResult = validateSegments(folderCreate.key);
        if (Result.isFailure(segmentsResult)) return yield* Effect.fail(segmentsResult.failure);
        const segments = segmentsResult.success;
        if (segments.length > 0) {
          const chain = segments.map((_, i) => segments.slice(0, i + 1));
          yield* this.runTransaction(transaction =>
            Effect.gen({ self: this }, function*() {
              const docs = yield* liftResult(this.dataSource.batchGet(chain, transaction));
              return { writes: yield* Effect.fromResult(this.folderChainWrites(chain, docs)), value: undefined };
            })
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          const segmentsResult = validateSegments(key);
          if (Result.isFailure(segmentsResult)) {
            yield* emit.recoverableError(segmentsResult.failure);
            skipped += 1;
            continue;
          }
          const segments = segmentsResult.success;
          if (segments.length === 0) {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }

          // Folder?
          const direct = yield* Effect.result(liftResult(this.dataSource.getDocument(segments)));
          if (Result.isFailure(direct)) {
            yield* emit.recoverableError(direct.failure);
            skipped += 1;
            continue;
          }
          const fields = direct.success ? fromFirestoreFields(direct.success.fields ?? {}) : null;
          if (fields && fields[TYPE_FIELD] === 'folder') {
            // The marker read and the check for items happen in the transaction that deletes the
            // marker, so the delete commits only while the folder is still empty.
            const deleted = yield* Effect.result(
              this.runTransaction(transaction =>
                Effect.gen({ self: this }, function*() {
                  const [folder] = yield* liftResult(this.dataSource.batchGet([segments], transaction));
                  if (!folder || fromFirestoreFields(folder.fields ?? {})[TYPE_FIELD] !== 'folder') {
                    return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
                  }
                  if (yield* liftResult(this.dataSource.hasItems(segments, transaction))) {
                    return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
                  }
                  const write: FirestoreWrite = { kind: 'delete', segments };
                  return { writes: [write], value: undefined };
                })
              ),
            );
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(trimSlashes(key));
              removed += 1;
            }
            continue;
          }

          // Otherwise resolve as a file with extension.
          const file = yield* Effect.result(liftResult(this.findExistingFile(key)));
          if (Result.isFailure(file)) {
            yield* emit.recoverableError(file.failure);
            skipped += 1;
            continue;
          }
          if (!file.success) {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
            skipped += 1;
            continue;
          }
          const path = pathFromDocumentName(file.success.doc.name);
          const wireSegments = this.segmentsFromWirePath(path);
          const deleted = yield* Effect.result(liftResult(this.dataSource.deleteDocument(wireSegments)));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else {
            yield* emit.data(trimSlashes(key));
            removed += 1;
          }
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
        const { summaries, warnings, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        for (const warning of warnings) yield* emit.recoverableError(warning);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, warnings, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        for (const warning of warnings) yield* emit.recoverableError(warning);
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
   * Walk `folderKey` up to `options.depth` levels. A folder without a marker
   * document, whether the requested one or one removed mid-walk, lists as
   * empty with a recoverable `NotFoundError`. Any other failure, at any
   * depth, fails the listing.
   */
  private collectSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, warnings: ReadonlyArray<ContentiaError>, aggregateTotal: number },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const warnings: ContentiaError[] = [];
      const walk = (key: string, depth: number): Effect.Effect<AtomSummary[], ContentiaError> =>
        Effect.gen({ self: this }, function*() {
          const level = yield* Effect.result(this.listFolderLevel(key));
          if (Result.isFailure(level)) {
            if (!(level.failure instanceof NotFoundError)) return yield* Effect.fail(level.failure);
            warnings.push(level.failure);
            return [];
          }
          const summaries = [...level.success];
          if (depth > 1) {
            for (const child of level.success) {
              if (child.type === 'folder-summary') summaries.push(...(yield* walk(child.key, depth - 1)));
            }
          }
          return summaries;
        });
      const sorted = (yield* walk(folderKey, options.depth)).sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), warnings, aggregateTotal };
    });
  }

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const segmentsResult = validateSegments(folderKey);
      if (Result.isFailure(segmentsResult)) return yield* Effect.fail(segmentsResult.failure);
      const segments = segmentsResult.success;

      if (segments.length > 0) {
        const folderDoc = yield* liftResult(this.dataSource.getDocument(segments));
        const fields = folderDoc ? fromFirestoreFields(folderDoc.fields ?? {}) : null;
        if (!fields || fields[TYPE_FIELD] !== 'folder') {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${folderKey}"`));
        }
      }

      const children = yield* liftResult(this.dataSource.listCollection(segments));
      const parentKey = trimSlashes(folderKey);
      return children.map((doc): AtomSummary => {
        const childKey = this.childKey(parentKey, doc);
        const fields = fromFirestoreFields(doc.fields ?? {});
        if (fields[TYPE_FIELD] === 'folder') {
          return { type: 'folder-summary', key: childKey };
        }
        // Strip the extension from the file's last segment so callers see the
        // extension-free key they wrote.
        const ext = String(fields[EXTENSION_FIELD] ?? '');
        const bareKey = ext && childKey.endsWith(`.${ext}`)
          ? childKey.slice(0, -(ext.length + 1))
          : childKey;
        return { type: 'object-summary', key: bareKey };
      });
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a Firestore document — the on-server document id is `<basename>.<ext>`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over a native Firestore subcollection `GET`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject and createFolder read the key, under every registered extension, and its '
          + 'ancestor folders in a Firestore transaction, and commit only if none of them changed. '
          + 'updateObject sends the revisionId as the currentDocument.updateTime precondition of its PATCH. '
          + 'removeAtoms reads a folder and queries it for one item in the transaction that deletes it, so '
          + 'the delete commits only while the folder is empty.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
