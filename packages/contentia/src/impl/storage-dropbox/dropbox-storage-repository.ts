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

import { unsupportedChanges } from 'contentia/storage';
import {
  DROPBOX_FOLDER_TAG,
  DropboxDataSource,
  type DropboxDataSourceOptions,
  type DropboxEntry,
} from './dropbox-datasource.js';

export interface DropboxStorageRepositoryOptions extends DropboxDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** Split a caller-facing key into its parent folder path and basename. */
const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/**
 * A {@link StorageRepository} backed by Dropbox via the HTTP API v2. Each
 * Contentia storage object is a Dropbox file; each Contentia folder is a Dropbox
 * folder. Paths are POSIX (`/notes/hello.md` on Dropbox's side); the
 * repository scopes operations under a configurable `rootPath` so a single
 * Dropbox account can host multiple Contentia stores side by side.
 *
 * Trade-offs versus `contentia/storage/google-drive`:
 *
 * - **Path-addressed, not id-addressed.** No path → id walk on every read,
 *   no in-memory cache to invalidate — but two files with the same name in
 *   the same folder is impossible (Dropbox enforces uniqueness), which
 *   removes Drive's "first hit wins" caveat.
 * - **Real folders, no `.keep` placeholders.** Dropbox supports empty
 *   folders natively.
 * - **Two separate hostnames.** Metadata calls hit
 *   `api.dropboxapi.com`; uploads and downloads hit `content.dropboxapi.com`
 *   with the upload metadata in the `Dropbox-API-Arg` header.
 *
 * Runtime-agnostic — only depends on `fetch`. The caller owns the OAuth2
 * flow and passes either a static `accessToken` or an async `tokenProvider`.
 */
export class DropboxStorageRepository extends StorageRepository {
  private readonly dataSource: DropboxDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: DropboxStorageRepositoryOptions) {
    super();
    const {
      serializerRegistry,
      defaultFileExtension,
      determineExtension = defaultDetermineExtension,
      ...dataSourceOptions
    } = options;
    this.dataSource = new DropboxDataSource(dataSourceOptions);
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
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

  private extensionOf(name: string): string | undefined {
    for (const ext of this.availableExtensions) {
      if (name.endsWith(`.${ext}`)) return ext;
    }
    return undefined;
  }

  /**
   * Probe each registered extension for an extension-free key. Returns the
   * matching Dropbox entry + resolved extension, or `null` when nothing matches.
   */
  private async resolveFile(
    key: string,
  ): Promise<ContentiaResult<{ entry: DropboxEntry, extension: string } | null>> {
    const trimmed = trimSlashes(key);
    for (const extension of this.availableExtensions) {
      const candidate = `${trimmed}.${extension}`;
      const meta = await this.dataSource.getMetadata(candidate);
      if (Result.isFailure(meta)) return Result.fail(meta.failure);
      if (meta.success && meta.success['.tag'] === 'file') {
        return Result.succeed({ entry: meta.success, extension });
      }
    }
    return Result.succeed(null);
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const dropboxPath = `${trimSlashes(key)}.${resolved.extension}`;
        const download = yield* liftResult(this.dataSource.downloadFile(dropboxPath));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: download.content,
        });
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: resolved.entry.client_modified ?? resolved.entry.server_modified,
          updatedAt: resolved.entry.server_modified ?? resolved.entry.client_modified,
          content,
          metadata: { extension: resolved.extension, revisionId: resolved.entry.rev },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.dataSource.getMetadata(key));
        if (!meta || meta['.tag'] !== DROPBOX_FOLDER_TAG) {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return {
          type: 'folder',
          key: trimSlashes(key),
          createdAt: meta.client_modified ?? meta.server_modified,
          updatedAt: meta.server_modified ?? meta.client_modified,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.dataSource.getMetadata(key));
        if (meta?.['.tag'] === DROPBOX_FOLDER_TAG) {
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
        const existing = yield* liftResult(this.resolveFile(create.key));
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
        const { parent } = splitKey(create.key);
        if (parent !== '') yield* liftResult(this.dataSource.ensureFolderChain(parent));
        const dropboxPath = `${trimSlashes(create.key)}.${extension}`;
        // `add` with `strict_conflict`: Dropbox refuses the upload if a file appeared since the probe.
        yield* liftResult(this.dataSource.uploadFile(dropboxPath, serialized, 'add'));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        const revisionId = update.metadata?.revisionId;
        if (!update.content) {
          // Nothing to write, so nothing for Dropbox to check: compare the rev here.
          if (revisionId && revisionId !== existing.entry.rev) {
            return yield* Effect.fail(
              new VersionMismatchError(`Dropbox file for "${update.key}" is no longer at rev ${revisionId}`),
            );
          }
          return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
        }
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: update.key,
          extension: existing.extension,
          content: update.content,
        });
        const dropboxPath = `${trimSlashes(update.key)}.${existing.extension}`;
        // With a `revisionId`, Dropbox writes only if the file is still at that rev.
        const mode = revisionId ? ({ update: revisionId } as const) : ('overwrite' as const);
        yield* liftResult(this.dataSource.uploadFile(dropboxPath, serialized, mode));
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for createOrUpdateObject'));
        }
        const existing = yield* liftResult(this.resolveFile(create.key));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const { parent } = splitKey(create.key);
        if (parent !== '') yield* liftResult(this.dataSource.ensureFolderChain(parent));
        const dropboxPath = `${trimSlashes(create.key)}.${extension}`;
        yield* liftResult(this.dataSource.uploadFile(dropboxPath, serialized, 'overwrite'));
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
          const meta = yield* Effect.result(liftResult(this.dataSource.getMetadata(key)));
          if (Result.isFailure(meta)) {
            yield* emit.recoverableError(meta.failure);
            skipped += 1;
            continue;
          }

          if (meta.success?.['.tag'] === DROPBOX_FOLDER_TAG) {
            // `delete_v2` deletes a folder with everything in it, so refuse a non-empty one here.
            // A child written between this check and the delete goes with the folder.
            const hasChildren = yield* Effect.result(liftResult(this.dataSource.hasChildren(key)));
            if (Result.isFailure(hasChildren)) {
              yield* emit.recoverableError(hasChildren.failure);
              skipped += 1;
              continue;
            }
            if (hasChildren.success) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
              continue;
            }
            const deleted = yield* Effect.result(liftResult(this.dataSource.deletePath(key)));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(trimSlashes(key));
              removed += 1;
            }
            continue;
          }

          // Otherwise resolve as an extension-free file key.
          const file = yield* Effect.result(liftResult(this.resolveFile(key)));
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
          const dropboxPath = `${trimSlashes(key)}.${file.success.extension}`;
          const deleted = yield* Effect.result(liftResult(this.dataSource.deletePath(dropboxPath)));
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
      const r = yield* Effect.result(
        collectAtomSummariesWithDepth(folderKey, key => this.listFolderLevel(key), options.depth),
      );
      if (Result.isFailure(r)) {
        if (r.failure instanceof NotFoundError) {
          return { summaries: [] as ReadonlyArray<AtomSummary>, missingFolder: r.failure, aggregateTotal: 0 };
        }
        return yield* Effect.fail(r.failure);
      }
      const sorted = [...r.success].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const listing = yield* liftResult(this.dataSource.listFolder(folderKey));
      const summaries: AtomSummary[] = [];
      const trimmed = trimSlashes(folderKey);
      for (const entry of listing) {
        const name = entry.name;
        if (entry['.tag'] === DROPBOX_FOLDER_TAG) {
          summaries.push({
            type: 'folder-summary',
            key: trimmed === '' ? name : `${trimmed}/${name}`,
          });
          continue;
        }
        if (entry['.tag'] === 'file') {
          const ext = this.extensionOf(name);
          if (!ext) continue; // Skip files we don't have a serializer for.
          const bare = this.stripExtension(name);
          summaries.push({
            type: 'object-summary',
            key: trimmed === '' ? bare : `${trimmed}/${bare}`,
          });
        }
      }
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-19'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a Dropbox file using any registered serializer extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `/files/list_folder`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject uploads with mode `add` and `strict_conflict`, so Dropbox refuses it when the '
          + 'file exists. With more than one registered extension a racing create can still write the same key '
          + 'under another extension, a different path. updateObject with a revisionId uploads with mode '
          + '`update` at that rev and `strict_conflict`. removeAtoms checks a folder for a child, then calls '
          + '`delete_v2`, which deletes a folder with everything in it.',
        ifAbsent: this.availableExtensions.length === 1 ? 'enforced' : 'best-effort',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
