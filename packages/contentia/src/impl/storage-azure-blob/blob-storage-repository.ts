import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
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
  pathCombine,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';

import { unsupportedChanges } from 'contentia/storage';
import { AzureBlobDataSource, type BlobOps } from './blob-datasource.js';

export interface AzureBlobStorageRepositoryOptions {
  /**
   * Blob-container abstraction. In production, build this via
   * `azureContainerOps(new ContainerClient(...))`. In tests, pass a plain
   * object satisfying {@link BlobOps} — no SDK mock required.
   */
  readonly ops: BlobOps;
  /** Optional key prefix — every blob is read/written under `<basePath>/...`. */
  readonly basePath?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/**
 * A {@link StorageRepository} backed by Azure Blob Storage. Mirrors the
 * shape of `contentia/storage/s3`:
 *
 * - Flat container with virtual `/`-delimited folders via the SDK's
 *   `listBlobsByHierarchy` call.
 * - `.keep` placeholder blobs so empty folders surface in listings.
 * - Keys are extension-free at the boundary; the on-blob name is
 *   `<key>.<ext>` where `<ext>` is picked from the registered serializers.
 * - `metadata.revisionId` is the blob's ETag.
 *
 * The repository depends on a small {@link BlobOps} interface fronted by
 * the official Azure SDK via `azureContainerOps()` — so tests construct a
 * plain `BlobOps` stub instead of mocking SDK internals.
 */
export class AzureBlobStorageRepository extends StorageRepository {
  private readonly dataSource: AzureBlobDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: AzureBlobStorageRepositoryOptions) {
    super();
    this.serializerRegistry = options.serializerRegistry;
    this.defaultFileExtension = options.defaultFileExtension.startsWith('.')
      ? options.defaultFileExtension.slice(1)
      : options.defaultFileExtension;
    this.availableExtensions = Object.keys(options.serializerRegistry);
    this.determineExtension = options.determineExtension ?? defaultDetermineExtension;
    this.dataSource = new AzureBlobDataSource({
      ops: options.ops,
      availableExtensions: this.availableExtensions,
      basePath: options.basePath,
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

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        // One download: the ETag and timestamps are those of the content read.
        const blob = yield* liftResult(this.dataSource.getObject(key));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: blob.extension,
          raw: blob.content,
        });
        const modified = blob.properties.lastModified.toISOString();
        return {
          type: 'object',
          key: blob.key,
          createdAt: modified,
          updatedAt: modified,
          content,
          metadata: { extension: blob.extension, revisionId: blob.properties.etag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.dataSource.getFolderMeta(key));
        return {
          type: 'folder',
          key,
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const isFile = yield* liftResult(this.dataSource.isFile(key));
        if (isFile) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const isDir = yield* liftResult(this.dataSource.isDirectory(key));
        if (isDir) return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return yield* Effect.fail(new NotFoundError(`Nothing exists at ${key}`));
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* liftResult(this.dataSource.findExistingObjectExtension(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        // The probe above can't see a create that lands after it; `If-None-Match: *` can.
        yield* liftResult(this.dataSource.createOrUpdate(create.key, serialized, extension, { ifNoneMatch: '*' }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const extension = yield* liftResult(this.dataSource.findExistingObjectExtension(update.key));
        if (!extension) {
          return yield* Effect.fail(new NotFoundError(`Azure blob not found: ${update.key}`));
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          // `If-Match` makes Azure refuse the upload if the blob changed since the caller's read.
          const revisionId = update.metadata?.revisionId;
          yield* liftResult(
            this.dataSource.createOrUpdate(
              update.key,
              serialized,
              extension,
              revisionId === undefined ? undefined : { ifMatch: revisionId },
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
        const existing = yield* liftResult(this.dataSource.findExistingObjectExtension(create.key));
        const extension = existing ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        yield* liftResult(this.dataSource.createOrUpdate(create.key, serialized, extension));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        // Blob is flat; empty folders are implied by a `.keep` placeholder.
        yield* liftResult(
          this.dataSource.createOrUpdate(pathCombine(folderCreate.key, '.keep'), '', ''),
        );
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const collected = yield* Effect.promise(async () => {
          const out: ContentiaResult<string>[] = [];
          for await (const r of this.dataSource.deleteObjects(keys)) out.push(r);
          return out;
        });

        let removed = 0;
        let skipped = 0;
        for (const result of collected) {
          if (Result.isFailure(result)) {
            yield* emit.recoverableError(result.failure);
            skipped += 1;
            continue;
          }
          yield* emit.data(result.success);
          removed += 1;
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
      const entries = yield* liftResult(this.dataSource.listDirectory(folderKey));
      return entries.map(entry => {
        if (entry.kind === 'prefix') {
          return { type: 'folder-summary', key: entry.name } satisfies AtomSummary;
        }
        let key = entry.name;
        for (const ext of this.availableExtensions) {
          if (key.endsWith(`.${ext}`)) {
            key = key.slice(0, -(ext.length + 1));
            break;
          }
        }
        return { type: 'object-summary', key } satisfies AtomSummary;
      });
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as an Azure block blob under `<basePath>/<key>.<ext>`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `listBlobsByHierarchy`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: this.availableExtensions.length === 1
          ? 'createObject uploads with If-None-Match: * and updateObject with If-Match on the revisionId, '
            + 'so Azure refuses a write that lost a race. removeAtoms lists a folder, then deletes it.'
          : 'createObject uploads with If-None-Match: *, but a racing create of the same key under another '
            + 'registered extension is a different blob, so only the probe before the upload sees it. '
            + 'updateObject uploads with If-Match on the revisionId. removeAtoms lists a folder, then deletes it.',
        ifAbsent: this.availableExtensions.length === 1 ? 'enforced' : 'best-effort',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
