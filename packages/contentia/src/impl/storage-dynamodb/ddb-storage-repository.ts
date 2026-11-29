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
  unsupportedChanges,
} from 'contentia/storage';

import {
  DdbStorageDataSource,
  type DdbStorageDataSourceOptions,
  splitKey,
  type StorageItem,
} from './ddb-datasource.js';

/**
 * Options for {@link DdbStorageRepository}: the table connection (`client`,
 * `commands`, `tableName` and the optional key-schema overrides, see
 * {@link DdbStorageDataSourceOptions}) plus the serializers. The repository
 * never owns AWS credentials; they live on the client you pass in.
 */
export interface DdbStorageRepositoryOptions extends Omit<DdbStorageDataSourceOptions, 'availableExtensions'> {
  /** Maps file extension → `StorageSerializer`. */
  readonly serializerRegistry: StorageSerializerRegistry;
  /** Extension used for new objects when no other extension is determined. */
  readonly defaultFileExtension: string;
  /** Overrides how the extension of a new object is chosen. */
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/**
 * A {@link StorageRepository} backed by a single DynamoDB table.
 *
 * Schema (defaults — every attribute name is overridable):
 *
 *     PK = "STORAGE#<parentKey>"   — partition per folder
 *     SK = "<basename>"            — file name with extension, or folder name
 *     Type      = "file" | "folder"
 *     Content   = string           (files only)
 *     Extension = string           (files only)
 *     CreatedAt = ISO timestamp
 *     UpdatedAt = ISO timestamp
 *     ETag      = opaque per-write tag (used as `metadata.revisionId`)
 *
 * Listing a folder is a `Query` against its partition. Finding an
 * extension-free key uses a `Query` with `begins_with(SK, "<base>.")` then a
 * client-side filter to the registered serializer extensions, so a read costs
 * the same regardless of table size.
 *
 * The repository auto-creates folder markers when writing a deeply nested
 * key, mirroring the implicit-folder semantics of `storage-r2` / `storage-s3`
 * while keeping the listing model exact (a query against a missing partition
 * is indistinguishable from an empty folder, so we record markers explicitly).
 */
export class DdbStorageRepository extends StorageRepository {
  private readonly dataSource: DdbStorageDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: DdbStorageRepositoryOptions) {
    super();
    this.serializerRegistry = options.serializerRegistry;
    this.defaultFileExtension = options.defaultFileExtension.startsWith('.')
      ? options.defaultFileExtension.slice(1)
      : options.defaultFileExtension;
    this.availableExtensions = Object.keys(options.serializerRegistry);
    this.determineExtension = options.determineExtension ?? defaultDetermineExtension;
    this.dataSource = new DdbStorageDataSource({
      client: options.client,
      commands: options.commands,
      tableName: options.tableName,
      partitionPrefix: options.partitionPrefix,
      pkAttribute: options.pkAttribute,
      skAttribute: options.skAttribute,
      availableExtensions: this.availableExtensions,
    });
  }

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  private stripExtension(name: string): string {
    for (const ext of this.availableExtensions) {
      if (name.endsWith(`.${ext}`)) return name.slice(0, -(ext.length + 1));
    }
    return name;
  }

  /** Materialise an `Atom`/`AtomSummary` key from a row that lives at (parent, name). */
  private keyFor(item: StorageItem): string {
    const name = item.type === 'file' ? this.stripExtension(item.name) : item.name;
    return item.parentKey === '' ? name : `${item.parentKey}/${name}`;
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitKey(key);
        const found = yield* liftResult(this.dataSource.findFile(parent, name));
        if (!found || !found.item.content) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: found.extension,
          raw: found.item.content,
        });
        return {
          type: 'object',
          key,
          createdAt: found.item.createdAt,
          updatedAt: found.item.updatedAt,
          content,
          metadata: { extension: found.extension, revisionId: found.item.etag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitKey(key);
        if (name === '') {
          // Root folder — synthesise minimal metadata.
          const now = new Date(0).toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const item = yield* liftResult(this.dataSource.getItem(parent, name));
        if (!item || item.type !== 'folder') {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return {
          type: 'folder',
          key,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitKey(key);
        const direct = yield* liftResult(this.dataSource.getItem(parent, name));
        if (direct?.type === 'folder') {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const { parent, name } = splitKey(create.key);
        const existing = yield* liftResult(this.dataSource.findFile(parent, name));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        // The probe above can't see a create that lands after it; the write's
        // own condition can, under every registered extension.
        const siblings = this.availableExtensions.filter(ext => ext !== extension).map(ext => `${name}.${ext}`);
        yield* liftResult(this.dataSource.putFile({
          parentKey: parent,
          name: `${name}.${extension}`,
          content: serialized,
          extension,
          createdAt: new Date().toISOString(),
          condition: { kind: 'absent', siblings },
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitKey(update.key);
        const existing = yield* liftResult(this.dataSource.findFile(parent, name));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          const revisionId = update.metadata?.revisionId;
          yield* liftResult(this.dataSource.putFile({
            parentKey: parent,
            name: existing.item.name,
            content: serialized,
            extension: existing.extension,
            createdAt: existing.item.createdAt,
            // Without a revisionId the last write wins, but a row removed
            // since the read is not written back.
            condition: revisionId === undefined ? { kind: 'exists' } : { kind: 'revision', etag: revisionId },
          }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const { parent, name } = splitKey(create.key);
        const existing = yield* liftResult(this.dataSource.findFile(parent, name));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        yield* liftResult(this.dataSource.putFile({
          parentKey: parent,
          name: `${name}.${extension}`,
          content: serialized,
          extension,
          createdAt: existing?.item.createdAt ?? new Date().toISOString(),
          condition: { kind: 'none' },
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.dataSource.ensureFolderChain(folderCreate.key));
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
          const { parent, name } = splitKey(key);
          const direct = yield* Effect.result(liftResult(this.dataSource.getItem(parent, name)));
          if (Result.isFailure(direct)) {
            yield* emit.recoverableError(direct.failure);
            skipped += 1;
            continue;
          }

          if (direct.success?.type === 'folder') {
            // Refuse to delete a non-empty folder.
            const children = yield* Effect.result(liftResult(this.dataSource.listChildren(key)));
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
            const deleted = yield* Effect.result(liftResult(this.dataSource.deleteItem(parent, name)));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(key);
              removed += 1;
            }
            continue;
          }

          // Fall through: resolve the on-table file (key + extension).
          const file = yield* Effect.result(liftResult(this.dataSource.findFile(parent, name)));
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
          const deleted = yield* Effect.result(
            liftResult(this.dataSource.deleteItem(parent, file.success.item.name)),
          );
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else {
            yield* emit.data(key);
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
      const exists = yield* liftResult(this.dataSource.folderExists(folderKey));
      const listing = yield* Effect.result(liftResult(this.dataSource.listChildren(folderKey)));
      if (Result.isFailure(listing)) return yield* Effect.fail(listing.failure);

      // A folder that doesn't exist AND has no children → recoverable NotFound,
      // matching the contract every other StorageRepository honors.
      if (!exists && listing.success.length === 0) {
        return {
          summaries: [] as ReadonlyArray<AtomSummary>,
          missingFolder: new NotFoundError(`No folder found at key "${folderKey || '<root>'}"`),
          aggregateTotal: 0,
        };
      }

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
      const children = yield* liftResult(this.dataSource.listChildren(folderKey));
      return children.map(item => {
        const key = this.keyFor(item);
        return { type: item.type === 'file' ? 'object-summary' : 'folder-summary', key } satisfies AtomSummary;
      });
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-19'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a row in DynamoDB using any registered serializer extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over a `Query` against the parent partition; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject and updateObject are conditional writes: a ConditionExpression on the row, '
          + 'and for a key that could exist under another registered extension, a TransactWriteItems that '
          + 'also checks those rows. removeAtoms lists a folder, then deletes it: no DynamoDB condition '
          + 'can require a partition to be empty.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
