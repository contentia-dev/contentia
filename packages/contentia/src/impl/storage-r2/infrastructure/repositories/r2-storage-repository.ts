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
  Capabilities,
  CompatibilityDate,
  compileIgnoreList,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  type IgnoreMatcher,
  naturalCompare,
  pathCombine,
  serializeStorageContent,
  StorageRepository,
  unsupportedChanges,
  type WritePreconditionsCapability,
} from 'contentia/storage';

import { CREATED_AT_METADATA_KEY, R2DataSource } from '../datasources/r2-datasource.js';

const liftResult = <A>(p: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => p), Effect.fromResult);

/**
 * R2StorageRepository implements the StorageRepository interface using Cloudflare R2.
 * R2 is a flat object store, so this implementation simulates a hierarchical file system:
 * - Folders are represented by key prefixes
 * - Empty folders are represented by .keep files
 * - File extensions are handled transparently
 *
 * Writes are conditional: `createObject` puts with
 * `onlyIf: { etagDoesNotMatch: '*' }` and `updateObject` with a `revisionId`
 * (the object's etag) puts with `onlyIf: { etagMatches }`, so R2 refuses a
 * conflicting write.
 */
export class R2StorageRepository extends StorageRepository {
  private readonly isIgnored: IgnoreMatcher;
  private r2DataSource: R2DataSource;

  constructor(
    bucket: R2Bucket,
    private readonly serializerRegistry: StorageSerializerRegistry,
    private readonly defaultFileExtension: string,
    private readonly ignoreList: string[] = [
      '**/.keep',
      '**/.DS_Store',
      '**/Thumbs.db',
      '**/desktop.ini',
      '**/.catalog',
      '**/.contentia',
    ],
    private readonly determineExtension: DetermineExtension = defaultDetermineExtension,
  ) {
    super();
    const availableExtensions = Object.keys(this.serializerRegistry);
    this.r2DataSource = new R2DataSource(bucket, availableExtensions, defaultFileExtension);
    this.isIgnored = compileIgnoreList(this.ignoreList);
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.r2DataSource.getFolderMeta(key));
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
        const isFile = yield* Effect.promise(() => this.r2DataSource.isFile(key));
        if (isFile) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const isDir = yield* liftResult(this.r2DataSource.isDirectory(key));
        if (isDir) return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return yield* Effect.fail(
          new NotFoundError(`Path not found: ${key}`, {
            translation: { message: 'storage.r2.fileNotFound' },
          }),
        );
      })
    );
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const object = yield* liftResult(this.r2DataSource.getObjectContents(key));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key: object.key,
          extension: object.extension,
          raw: object.content,
        });
        return {
          type: 'object',
          key: object.key,
          createdAt: object.createdAt.toISOString(),
          updatedAt: object.updatedAt.toISOString(),
          content,
          metadata: { extension: object.extension, revisionId: object.etag },
        } satisfies StorageObject;
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.r2DataSource.getObjectMeta(update.key));
        const base = update.metadata?.revisionId;
        if (base !== undefined && base !== meta.etag) {
          return yield* Effect.fail(new VersionMismatchError(`Object "${update.key}" changed since revision ${base}`));
        }
        const ext = meta.extension;
        if (update.content) {
          const stringified = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: ext,
            content: update.content,
          });
          // Carry the original createdAt forward so R2's uploaded reset doesn't clobber it.
          const customMetadata = { [CREATED_AT_METADATA_KEY]: meta.createdAt.toISOString() };
          // The check above and this put are separate requests; `onlyIf` makes R2 repeat it.
          yield* liftResult(
            this.r2DataSource.createOrUpdate(
              update.key,
              stringified,
              ext,
              customMetadata,
              base === undefined ? undefined : { kind: 'version', etag: base },
            ),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(
            new InvalidData('Object content is required for creation', {
              translation: { message: 'storage.r2.contentRequired' },
            }),
          );
        }
        const existingExt = yield* Effect.promise(() => this.r2DataSource.findExistingObjectExtension(create.key));
        if (existingExt) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existingExt}`,
              { translation: { message: 'storage.r2.entryAlreadyExists' } },
            ),
          );
        }
        const ext = this.resolveExtension(create.key, create.metadata);
        const stringified = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension: ext,
          content: create.content,
        });
        // Embed creation time in custom metadata so it survives later overwrites.
        // R2's `uploaded` field resets on every put, which would clobber createdAt.
        const createdAt = new Date().toISOString();
        const written = yield* liftResult(
          this.r2DataSource.createOrUpdate(
            create.key,
            stringified,
            ext,
            { [CREATED_AT_METADATA_KEY]: createdAt },
            { kind: 'absent' },
          ),
        );
        return yield* this.readbackOrSynthesize(create, ext, written.etag, emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existingExt = yield* Effect.promise(() => this.r2DataSource.findExistingObjectExtension(create.key));
        const ext = existingExt ?? this.resolveExtension(create.key, create.metadata);
        const stringified = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension: ext,
            content: create.content,
          })
          : '';
        const written = yield* liftResult(this.r2DataSource.createOrUpdate(create.key, stringified, ext));
        return yield* this.readbackOrSynthesize(create, ext, written.etag, emit);
      })
    );
  }

  /**
   * After a confirmed-successful write, try `getObject` to return the
   * canonical server-side view. If R2's eventual-consistency window means
   * the readback fails, emit a recoverableError and synthesize the
   * StorageObject from the write input — the data we just wrote IS what's
   * durable, so failing fatally would be misleading. Timestamps are
   * synthesized (the only field we can't recover); content + key are
   * authoritative.
   */
  private readbackOrSynthesize(
    create: StorageObjectCreate,
    ext: string,
    etag: string | undefined,
    emit: ContentiaTask.ContentiaTaskEmit,
  ): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const readback = yield* Effect.result(ContentiaTask.runValueForwarding(this.getObject(create.key), emit));
      if (readback._tag === 'Success') return readback.success;
      yield* emit.recoverableError(readback.failure);
      const now = new Date().toISOString();
      return {
        type: 'object' as const,
        key: create.key,
        createdAt: now,
        updatedAt: now,
        content: create.content ?? {},
        metadata: { extension: ext, ...(etag ? { revisionId: etag } : {}) },
      } satisfies StorageObject;
    });
  }

  private resolveExtension(
    key: string,
    metadata: StorageObject['metadata'] | undefined,
  ): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(
          this.r2DataSource.createOrUpdate(pathCombine(folderCreate.key, '.keep'), '', ''),
        );
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const results = yield* Effect.promise(async () => {
          const out: ContentiaResult<string>[] = [];
          for await (const r of this.r2DataSource.deleteObjects(keys)) out.push(r);
          return out;
        });

        let removed = 0;
        let skipped = 0;
        for (const r of results) {
          if (Result.isFailure(r)) {
            yield* emit.recoverableError(r.failure);
            skipped += 1;
            continue;
          }
          yield* emit.data(r.success);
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
        const { summaries, total, missingFolder } = yield* this.collectFilteredSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total };
      })
    );
  }

  listAtoms(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, total, missingFolder } = yield* this.collectFilteredSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        for (const summary of summaries) {
          if (summary.type === 'object-summary') {
            const r = yield* Effect.result(ContentiaTask.runValueForwarding(this.getObject(summary.key), emit));
            if (Result.isFailure(r)) yield* emit.recoverableError(r.failure);
            else yield* emit.data(r.success);
          } else {
            const r = yield* Effect.result(ContentiaTask.runValueForwarding(this.getFolder(summary.key), emit));
            if (Result.isFailure(r)) yield* emit.recoverableError(r.failure);
            else yield* emit.data(r.success);
          }
        }
        return { total };
      })
    );
  }

  /**
   * Recursively collect R2 entries under `folderKey` up to `maxRelativeDepth`
   * levels below the starting folder. Depth=1 lists direct children only.
   *
   * Mirrors the FS collectEntriesRecursively contract: a NotFoundError from
   * the root-level listing is surfaced as `missingFolder` rather than silently
   * returning an empty array, so callers can emit a recoverableError.
   */
  private async collectR2EntriesRecursively(
    folderKey: string,
    maxRelativeDepth: number,
    currentRelativeDepth: number = 1,
  ): Promise<{ entries: Array<{ key: string, type: string }>, missingFolder?: ContentiaError }> {
    const result = await this.r2DataSource.listDirectory(folderKey);
    if (Result.isFailure(result)) {
      if (currentRelativeDepth === 1) {
        return { entries: [], missingFolder: result.failure };
      }
      return { entries: [] };
    }
    const entries: Array<{ key: string, type: string }> = [];
    for (const entry of result.success) {
      entries.push(entry);
      if (entry.type === 'dir' && currentRelativeDepth < maxRelativeDepth) {
        const child = await this.collectR2EntriesRecursively(
          entry.key,
          maxRelativeDepth,
          currentRelativeDepth + 1,
        );
        entries.push(...child.entries);
      }
    }
    return { entries };
  }

  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, total: number, missingFolder?: ContentiaError },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const { entries, missingFolder } = yield* Effect.promise(() =>
        this.collectR2EntriesRecursively(folderKey, options.depth)
      );
      if (missingFolder) {
        return { summaries: [] as ReadonlyArray<AtomSummary>, total: 0, missingFolder };
      }
      const availableExtensions = Object.keys(this.serializerRegistry);
      const filtered = entries
        .filter((entry: { key: string, type: string }) => !this.isIgnored(entry.key))
        .map((entry: { key: string, type: string }): AtomSummary => {
          let key = entry.key;
          if (entry.type === 'file') {
            for (const ext of availableExtensions) {
              if (key.endsWith(`.${ext}`)) {
                key = key.slice(0, -(ext.length + 1));
                break;
              }
            }
          }
          return {
            type: entry.type === 'file' ? 'object-summary' : 'folder-summary',
            key,
          };
        });
      const sorted = [...filtered].sort((a, b) => naturalCompare(a.key, b.key));
      const total = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), total };
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2024-06-01'),
      fileExtensions: {
        supported: true,
        supportedExtensions: this.serializerRegistry,
        description: 'Supported file types depend on the serializers provided to this repository.',
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over object listings; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: this.writePreconditions(),
    });
  }

  private writePreconditions(): WritePreconditionsCapability {
    // A conditional put guards one object name, `<key>.<extension>`. With
    // several extensions registered, two creates that pick different ones
    // both succeed.
    const oneExtension = Object.keys(this.serializerRegistry).length === 1;
    return {
      description: "createObject puts with onlyIf: { etagDoesNotMatch: '*' } and updateObject with "
        + "onlyIf: { etagMatches } on the revisionId (the object's etag); R2 checks the condition as part of the "
        + 'write and stores nothing when it fails.'
        + (oneExtension ? '' : ' Several extensions are registered, so creates that pick different ones are not '
          + 'detected.')
        + ' removeAtoms lists a folder, then deletes its marker, in separate requests.',
      ifAbsent: oneExtension ? 'enforced' : 'best-effort',
      ifVersion: 'enforced',
      ifEmpty: 'best-effort',
    };
  }
}
