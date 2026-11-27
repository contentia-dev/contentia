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

import { unsupportedChanges } from 'contentia/storage';
import {
  AlgoliaDataSource,
  type AlgoliaDataSourceOptions,
  type AlgoliaRecord,
  CONTENT_ATTR,
  EXTENSION_ATTR,
  PARENT_ATTR,
  REVISION_ATTR,
  ROOT_PARENT,
  TYPE_ATTR,
} from './algolia-datasource.js';

export interface AlgoliaStorageRepositoryOptions extends AlgoliaDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** Split a path into `(parent, name)`. The empty key has parent `''` and name `''`. */
const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/** The `_parent` value stored for children of `folder` (`''` is the root). */
const parentValue = (folder: string): string => (folder === '' ? ROOT_PARENT : folder);

/** An opaque token, fresh on every write. `crypto.randomUUID` is available on Node, Workers, Bun and Deno. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * A {@link StorageRepository} backed by a single Algolia index.
 *
 * Each record carries four reserved attributes:
 *
 *     _type     "file" | "folder"
 *     _parent   parent folder path (`""` for root)
 *     _extension  on-server file extension (files only)
 *     _content  the serialized object content (files only)
 *
 * Listing a folder browses `_parent:"<folder>"` with Algolia's cursor until
 * the last page. Finding an extension-free key issues one `GET` per
 * registered extension in parallel — bounded by the serializer registry
 * size, typically 1–4. Every write waits for its Algolia task to publish
 * before returning, so a read that follows sees it.
 *
 * The interesting consequence of using Algolia for storage rather than a
 * blob store: every record you write becomes **immediately searchable**. The
 * storage contract doesn't expose search semantics yet, but everything
 * `createObject` puts in the registered serializer's serialized form lands in
 * Algolia's inverted index alongside the reserved attributes — so a sibling
 * "search" surface can be layered on without re-indexing.
 */
export class AlgoliaStorageRepository extends StorageRepository {
  private readonly dataSource: AlgoliaDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: AlgoliaStorageRepositoryOptions) {
    super();
    this.dataSource = new AlgoliaDataSource(options);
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

  private async deserialize(extension: string, raw: unknown): Promise<StorageObjectContent> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    // `raw` is stored as a string in `_content`. When the upstream serializer
    // is the `json` serializer this is a stringified object; for `md` it's
    // the raw markdown body.
    return serializer.deserializeDocumentFileContents(String(raw ?? ''), {});
  }

  private objectIdFor(key: string, extension: string | undefined, type: 'file' | 'folder'): string {
    const k = trimSlashes(key);
    if (type === 'folder' || !extension) return k;
    return `${k}.${extension}`;
  }

  /** Pull a key + extension off an Algolia record, stripping the registered extension. */
  private keyAndExtension(record: AlgoliaRecord): { key: string, extension: string | undefined } {
    const objectID = record.objectID;
    const extension = record[EXTENSION_ATTR];
    if (typeof extension === 'string' && objectID.endsWith(`.${extension}`)) {
      return { key: objectID.slice(0, -(extension.length + 1)), extension };
    }
    return { key: objectID, extension: undefined };
  }

  /**
   * Probe each registered extension for an extension-free key with a parallel
   * batch of GETs. Returns the first hit whose `_type` is `file`.
   */
  private async findExistingFile(key: string): Promise<ContentiaResult<AlgoliaRecord | null>> {
    const trimmed = trimSlashes(key);
    const probes = await Promise.all(
      this.availableExtensions.map(ext => this.dataSource.getRecord(`${trimmed}.${ext}`)),
    );
    for (const probe of probes) {
      if (Result.isFailure(probe)) return Result.fail(probe.failure);
      const record = probe.success;
      if (record && record[TYPE_ATTR] === 'file') return Result.succeed(record);
    }
    return Result.succeed(null);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const record = yield* liftResult(this.findExistingFile(key));
        if (!record) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const extension = String(record[EXTENSION_ATTR] ?? '');
        const content = yield* Effect.promise(() => this.deserialize(extension, record[CONTENT_ATTR]));
        const { key: bareKey } = this.keyAndExtension(record);
        return {
          type: 'object',
          key: bareKey,
          createdAt: typeof record._createdAt === 'string' ? record._createdAt : undefined,
          updatedAt: typeof record._updatedAt === 'string' ? record._updatedAt : undefined,
          content,
          metadata: {
            extension,
            ...(typeof record[REVISION_ATTR] === 'string' ? { revisionId: record[REVISION_ATTR] } : {}),
          },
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
        const record = yield* liftResult(this.dataSource.getRecord(trimmed));
        if (!record || record[TYPE_ATTR] !== 'folder') {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return {
          type: 'folder',
          key: trimmed,
          createdAt: typeof record._createdAt === 'string' ? record._createdAt : undefined,
          updatedAt: typeof record._updatedAt === 'string' ? record._updatedAt : undefined,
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
        const direct = yield* liftResult(this.dataSource.getRecord(trimmed));
        if (direct?.[TYPE_ATTR] === 'folder') {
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

  /** PUT a record and wait until Algolia has published it. */
  private async putAndWait(record: AlgoliaRecord): Promise<ContentiaResult<void>> {
    const put = await this.dataSource.putRecord(record);
    if (Result.isFailure(put)) return Result.fail(put.failure);
    return this.dataSource.waitTask(put.success.taskID);
  }

  /** DELETE a record and wait until Algolia has published the deletion. */
  private async deleteAndWait(objectID: string): Promise<ContentiaResult<void>> {
    const deleted = await this.dataSource.deleteRecord(objectID);
    if (Result.isFailure(deleted)) return Result.fail(deleted.failure);
    if (deleted.success === null) return Result.succeed(undefined);
    return this.dataSource.waitTask(deleted.success);
  }

  /** Ensure folder marker records exist for every ancestor of `folderKey`. */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/');
      const objectID = segments.slice(0, i + 1).join('/');
      const existing = await this.dataSource.getRecord(objectID);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success?.[TYPE_ATTR] === 'folder') continue;
      const now = new Date().toISOString();
      const put = await this.putAndWait({
        objectID,
        [TYPE_ATTR]: 'folder',
        [PARENT_ATTR]: parentValue(parent),
        _createdAt: now,
        _updatedAt: now,
      });
      if (Result.isFailure(put)) return Result.fail(put.failure);
    }
    return Result.succeed(undefined);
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
              `An object with key "${create.key}" already exists with extension .${existing[EXTENSION_ATTR]}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* Effect.promise(() => this.serialize(extension, create.content));
        const { parent } = splitKey(create.key);
        if (parent !== '') yield* liftResult(this.ensureFolderChain(parent));
        const now = new Date().toISOString();
        const objectID = this.objectIdFor(create.key, extension, 'file');
        yield* liftResult(this.putAndWait({
          objectID,
          [TYPE_ATTR]: 'file',
          [PARENT_ATTR]: parentValue(parent),
          [EXTENSION_ATTR]: extension,
          [CONTENT_ATTR]: serialized,
          [REVISION_ATTR]: newRevision(),
          _createdAt: now,
          _updatedAt: now,
        }));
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
          const extension = String(existing[EXTENSION_ATTR] ?? this.defaultFileExtension);
          const serialized = yield* Effect.promise(() => this.serialize(extension, update.content!));
          yield* liftResult(this.putAndWait({
            ...existing,
            [CONTENT_ATTR]: serialized,
            [REVISION_ATTR]: newRevision(),
            _updatedAt: new Date().toISOString(),
          }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(create.key));
        const extension = existing
          ? String(existing[EXTENSION_ATTR] ?? this.defaultFileExtension)
          : this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* Effect.promise(() => this.serialize(extension, create.content!))
          : '';
        const { parent } = splitKey(create.key);
        if (parent !== '') yield* liftResult(this.ensureFolderChain(parent));
        const now = new Date().toISOString();
        const objectID = this.objectIdFor(create.key, extension, 'file');
        const createdAt = existing && typeof existing._createdAt === 'string'
          ? existing._createdAt
          : now;
        yield* liftResult(this.putAndWait({
          objectID,
          [TYPE_ATTR]: 'file',
          [PARENT_ATTR]: parentValue(parent),
          [EXTENSION_ATTR]: extension,
          [CONTENT_ATTR]: serialized,
          [REVISION_ATTR]: newRevision(),
          _createdAt: createdAt,
          _updatedAt: now,
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.ensureFolderChain(folderCreate.key));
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

          // Folder marker?
          const direct = yield* Effect.result(liftResult(this.dataSource.getRecord(trimmed)));
          if (Result.isFailure(direct)) {
            yield* emit.recoverableError(direct.failure);
            skipped += 1;
            continue;
          }
          if (direct.success?.[TYPE_ATTR] === 'folder') {
            const children = yield* Effect.result(liftResult(this.dataSource.browseByParent(trimmed, 1)));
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
            const deleted = yield* Effect.result(liftResult(this.deleteAndWait(trimmed)));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(trimmed);
              removed += 1;
            }
            continue;
          }

          // Otherwise resolve as a file under one of the registered extensions.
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
          const deleted = yield* Effect.result(liftResult(this.deleteAndWait(file.success.objectID)));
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
        const parentRecord = yield* liftResult(this.dataSource.getRecord(trimmed));
        if (!parentRecord || parentRecord[TYPE_ATTR] !== 'folder') {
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
      const children = yield* liftResult(this.dataSource.browseByParent(parentValue(trimmed)));
      const summaries: AtomSummary[] = children.map(record => {
        if (record[TYPE_ATTR] === 'folder') {
          return { type: 'folder-summary', key: record.objectID };
        }
        const { key } = this.keyAndExtension(record);
        return { type: 'object-summary', key };
      });
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as an Algolia record whose `objectID` is `<key>.<ext>`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over a full `_parent:"<folder>"` browse; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}
