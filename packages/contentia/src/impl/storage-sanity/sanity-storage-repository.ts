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

import { unsupportedChanges } from 'contentia/storage';
import {
  SanityDataSource,
  type SanityDataSourceOptions,
  type SanityDocument,
  type SanityMutation,
  TYPE_FILE,
  TYPE_FOLDER,
} from './sanity-datasource.js';

export interface SanityStorageRepositoryOptions extends SanityDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/**
 * A {@link StorageRepository} backed by Sanity. Documents of two types power
 * the model:
 *
 *     _type: 'contentiaFolder'        a folder marker
 *     _type: 'contentiaObject'        a stored object
 *
 * Both carry `parent` (the parent path), `name` (basename — includes the
 * extension for files), and `path` (the full storage key). Files also carry
 * `extension` and `content` (the serialized string). `_id` is the SHA-256
 * hex digest of the full path — Sanity document ids forbid `/`, so an
 * encoding is required. Override `idFor` in the data-source options if you
 * want round-trippable ids.
 *
 * Two Sanity API endpoints carry all the work:
 *
 * - **GROQ for reads.** Listing a folder is one `*[_type in [...] && parent
 *   == $parent]` query — direct children only, no client-side filtering.
 * - **Transactional `/mutate` for writes.** `createObject` ships
 *   `[createIfNotExists folderMarker, createIfNotExists folderMarker, ...,
 *   create file]` in **one atomic transaction**: deep keys + ancestor
 *   folders commit together or not at all.
 *
 * Optimistic concurrency via Sanity's `_rev` is exposed through
 * `metadata.revisionId`; `updateObject` round-trips it as `ifRevisionID` on
 * the patch, so concurrent edits surface as `VersionMismatchError`.
 *
 * Runtime-agnostic — only depends on `fetch` and Web Crypto.
 */
export class SanityStorageRepository extends StorageRepository {
  private readonly dataSource: SanityDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: SanityStorageRepositoryOptions) {
    super();
    this.dataSource = new SanityDataSource(options);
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

  private fullPath(parent: string, name: string): string {
    return parent === '' ? name : `${parent}/${name}`;
  }

  /**
   * Resolve an extension-free key to its on-Sanity document in one round-trip:
   * GROQ `name in [<key>.<ext1>, <key>.<ext2>, ...]`. Returns `null` when
   * nothing matches.
   */
  private async findExistingFile(
    key: string,
  ): Promise<ContentiaResult<{ doc: SanityDocument, extension: string } | null>> {
    const { parent, name } = splitKey(key);
    if (name === '') return Result.succeed(null);
    const candidates = this.availableExtensions.map(ext => `${name}.${ext}`);
    const queried = await this.dataSource.query<SanityDocument[]>(
      `*[_type == $type && parent == $parent && name in $names][0..1]`,
      { type: TYPE_FILE, parent, names: candidates },
    );
    if (Result.isFailure(queried)) return Result.fail(queried.failure);
    const hit = queried.success[0];
    if (!hit) return Result.succeed(null);
    const extension = typeof hit.extension === 'string' ? hit.extension : '';
    if (!this.availableExtensions.includes(extension)) return Result.succeed(null);
    return Result.succeed({ doc: hit, extension });
  }

  /** Build the mutation list that ensures every ancestor folder exists. */
  private async ancestorFolderMutations(parent: string): Promise<SanityMutation[]> {
    const trimmed = trimSlashes(parent);
    if (trimmed === '') return [];
    const segments = trimmed.split('/');
    const out: SanityMutation[] = [];
    for (let i = 0; i < segments.length; i++) {
      const ancestorParent = segments.slice(0, i).join('/');
      const ancestorName = segments[i];
      const ancestorPath = this.fullPath(ancestorParent, ancestorName);
      const ancestorId = await this.dataSource.idFor(ancestorPath);
      out.push({
        createIfNotExists: {
          _id: ancestorId,
          _type: TYPE_FOLDER,
          parent: ancestorParent,
          name: ancestorName,
          path: ancestorPath,
        },
      });
    }
    return out;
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
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: found.extension,
          raw: String(found.doc.content ?? ''),
        });
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: found.doc._createdAt,
          updatedAt: found.doc._updatedAt,
          content,
          metadata: { extension: found.extension, revisionId: found.doc._rev },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        const { parent, name } = splitKey(trimmed);
        const found = yield* liftResult(this.dataSource.query<SanityDocument[]>(
          `*[_type == $type && parent == $parent && name == $name][0..0]`,
          { type: TYPE_FOLDER, parent, name },
        ));
        const doc = found[0];
        if (!doc) return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        return {
          type: 'folder',
          key: trimmed,
          createdAt: doc._createdAt,
          updatedAt: doc._updatedAt,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        const { parent, name } = splitKey(trimmed);
        const found = yield* liftResult(this.dataSource.query<SanityDocument[]>(
          `*[(_type == $folder || _type == $file) && parent == $parent && (name == $name || name match $namePattern)][0..0]`,
          { folder: TYPE_FOLDER, file: TYPE_FILE, parent, name, namePattern: `${name}.*` },
        ));
        const doc = found[0];
        if (doc?._type === TYPE_FOLDER) {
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

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        const { parent, name } = splitKey(create.key);
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const filePath = create.key;
        // The id derives from the extension-free path, so a key is one document whatever its extension.
        const fileId = yield* Effect.promise(() => this.dataSource.idFor(trimSlashes(filePath)));

        // Ancestor folders + file in one atomic transaction. `create` fails the
        // whole transaction with 409 when a document with `fileId` exists, so a
        // writer that took the key since the probe makes this one fail.
        const mutations: SanityMutation[] = [
          ...(yield* Effect.promise(() => this.ancestorFolderMutations(parent))),
          {
            create: {
              _id: fileId,
              _type: TYPE_FILE,
              parent,
              name: `${name}.${extension}`,
              path: trimSlashes(filePath),
              extension,
              content: serialized,
            },
          },
        ];
        yield* liftResult(this.dataSource.mutate(mutations)).pipe(
          Effect.mapError(error =>
            // `create` is the only mutation in the batch that can conflict.
            error instanceof VersionMismatchError
              ? new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`, { cause: error })
              : error
          ),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          // Pass back `_rev` via `ifRevisionID` when the caller supplied one —
          // Sanity checks it inside the transaction and rejects with 409 if
          // anything else has touched the doc.
          const ifRevisionID = update.metadata?.revisionId;
          const patch: {
            id: string,
            set?: Record<string, unknown>,
            ifRevisionID?: string,
          } = { id: existing.doc._id, set: { content: serialized } };
          if (ifRevisionID) patch.ifRevisionID = ifRevisionID;
          yield* liftResult(this.dataSource.mutate([{ patch }]));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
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

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(folderCreate.key);
        if (trimmed === '') return { type: 'folder', key: '' } satisfies Folder;
        const mutations = yield* Effect.promise(() => this.ancestorFolderMutations(trimmed));
        yield* liftResult(this.dataSource.mutate(mutations));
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
          const trimmed = trimSlashes(key);
          if (trimmed === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const { parent, name } = splitKey(trimmed);

          // Folder marker?
          const folderQuery = yield* Effect.result(liftResult(this.dataSource.query<SanityDocument[]>(
            `*[_type == $type && parent == $parent && name == $name][0..0]`,
            { type: TYPE_FOLDER, parent, name },
          )));
          if (Result.isFailure(folderQuery)) {
            yield* emit.recoverableError(folderQuery.failure);
            skipped += 1;
            continue;
          }
          const folderDoc = folderQuery.success[0];
          if (folderDoc) {
            const children = yield* Effect.result(liftResult(this.dataSource.query<SanityDocument[]>(
              `*[(_type == $folder || _type == $file) && parent == $parent][0..0]`,
              { folder: TYPE_FOLDER, file: TYPE_FILE, parent: trimmed },
            )));
            if (Result.isFailure(children)) {
              yield* emit.recoverableError(children.failure);
              skipped += 1;
              continue;
            }
            if (children.success.length > 0) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
              continue;
            }
            const deleted = yield* Effect.result(liftResult(
              this.dataSource.mutate([{ delete: { id: folderDoc._id } }]),
            ));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(trimmed);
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
          const deleted = yield* Effect.result(liftResult(
            this.dataSource.mutate([{ delete: { id: file.success.doc._id } }]),
          ));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else {
            yield* emit.data(trimmed);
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
        const { summaries, missingFolder, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, missingFolder, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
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

  private collectSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, missingFolder?: ContentiaError, aggregateTotal: number },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const trimmed = trimSlashes(folderKey);
      if (trimmed !== '') {
        const folderQuery = yield* liftResult(this.dataSource.query<SanityDocument[]>(
          `*[_type == $type && path == $path][0..0]`,
          { type: TYPE_FOLDER, path: trimmed },
        ));
        if (folderQuery.length === 0) {
          return {
            summaries: [] as ReadonlyArray<AtomSummary>,
            missingFolder: new NotFoundError(`No folder found at key "${folderKey}"`),
            aggregateTotal: 0,
          };
        }
      }
      const all = yield* collectAtomSummariesWithDepth(trimmed, key => this.listFolderLevel(key), options.depth);
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const children = yield* liftResult(this.dataSource.query<SanityDocument[]>(
        `*[(_type == $folder || _type == $file) && parent == $parent]`,
        { folder: TYPE_FOLDER, file: TYPE_FILE, parent: trimmed },
      ));
      const summaries: AtomSummary[] = children.map((doc): AtomSummary => {
        const name = String(doc.name ?? '');
        const fullKey = trimmed === '' ? name : `${trimmed}/${name}`;
        if (doc._type === TYPE_FOLDER) {
          return { type: 'folder-summary', key: fullKey };
        }
        const ext = typeof doc.extension === 'string' ? doc.extension : '';
        const bareKey = ext && fullKey.endsWith(`.${ext}`)
          ? fullKey.slice(0, -(ext.length + 1))
          : fullKey;
        return { type: 'object-summary', key: bareKey };
      });
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          "Stores each object as a Sanity document of `_type: 'contentiaObject'` with a serialized `content` field.",
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over a GROQ `*[…&& parent == $parent]` query; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject uses a create mutation on an id derived from the extension-free key, which '
          + 'Sanity refuses when that document exists; updateObject sends metadata.revisionId as ifRevisionID. '
          + 'Sanity checks both inside the transaction. removeAtoms queries a folder for children, then deletes '
          + 'it in a second request: a mutation cannot be made conditional on a query.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
