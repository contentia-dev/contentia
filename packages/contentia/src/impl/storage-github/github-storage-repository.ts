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
import {
  applyPagination,
  type Atom,
  type AtomSummary,
  Capabilities,
  collectAtomSummariesWithDepth,
  CompatibilityDate,
  compileIgnoreList,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  type Folder,
  type FolderCreate,
  type IgnoreMatcher,
  type ListAtomsDone,
  type ListAtomsOptions,
  pathCombine,
  type RemoveAtomsDone,
  serializeStorageContent,
  type StorageObject,
  type StorageObjectCreate,
  type StorageObjectUpdate,
  StorageRepository,
  type StorageSerializerRegistry,
  unsupportedChanges,
} from 'contentia/storage';

import { GithubDataSource, type GithubDataSourceOptions } from './github-datasource.js';

export type GithubStorageRepositoryOptions = GithubDataSourceOptions & {
  serializerRegistry: StorageSerializerRegistry,
  defaultFileExtension: string,
  ignoreList?: string[],
  commitAuthor?: { name: string, email: string },
  determineExtension?: DetermineExtension,
};

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
];

const liftResult = <A>(p: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => p), Effect.fromResult);

/**
 * StorageRepository backed by a GitHub repository.
 */
export class GithubStorageRepository extends StorageRepository {
  private readonly dataSource: GithubDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly commitAuthor?: { name: string, email: string };
  private readonly determineExtension: DetermineExtension;

  constructor(options: GithubStorageRepositoryOptions) {
    super();
    const {
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      commitAuthor,
      determineExtension = defaultDetermineExtension,
      ...dataSourceOptions
    } = options;

    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.commitAuthor = commitAuthor;
    this.determineExtension = determineExtension;
    this.dataSource = new GithubDataSource(dataSourceOptions);
    this.isIgnored = compileIgnoreList(ignoreList);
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

  private stripExtension(p: string): string {
    for (const ext of this.availableExtensions) {
      if (p.endsWith(`.${ext}`)) return p.slice(0, -(ext.length + 1));
    }
    return p;
  }

  private async resolvePathWithExtension(
    key: string,
  ): Promise<{ path: string, extension: string } | null> {
    const base = this.stripExtension(key);
    for (const ext of this.availableExtensions) {
      const candidate = `${base}.${ext}`;
      const meta = await this.dataSource.getFileMeta(candidate);
      if (Result.isSuccess(meta)) return { path: candidate, extension: ext };
    }
    return null;
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* Effect.promise(() => this.resolvePathWithExtension(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`The file at ${key} does not exist`));
        }
        const [file, meta] = yield* Effect.all(
          [
            liftResult(this.dataSource.getFileContents(resolved.path)),
            liftResult(this.dataSource.getFileMeta(resolved.path)),
          ],
          { concurrency: 2 },
        );
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: file.content,
        });
        return {
          type: 'object',
          key: this.stripExtension(resolved.path),
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
          content,
          // The sha read with the content, so the revision always describes what was returned.
          metadata: { extension: resolved.extension, revisionId: file.sha },
        } satisfies StorageObject;
      })
    );
  }

  /**
   * Checks every registered extension first, then writes without a `sha`: GitHub
   * refuses that write when a file appeared at the path in the meantime.
   */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* Effect.promise(() => this.resolvePathWithExtension(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        const ext = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension: ext,
          content: create.content,
        });
        const path = `${this.stripExtension(create.key)}.${ext}`;
        yield* liftResult(
          this.dataSource.createFile(path, serialized, {
            commitMessage: `Create ${path}`,
            author: this.commitAuthor,
          }),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * With `metadata.revisionId` (the blob sha from an earlier read), the write sends that
   * sha and GitHub refuses it when the file changed since. Without it, the last write wins.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* Effect.promise(() => this.resolvePathWithExtension(update.key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`The file at ${update.key} does not exist`));
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: resolved.extension,
            content: update.content,
          });
          const options = { commitMessage: `Update ${resolved.path}`, author: this.commitAuthor };
          const expectedSha = update.metadata?.revisionId;
          yield* liftResult(
            expectedSha
              ? this.dataSource.updateFile(resolved.path, serialized, expectedSha, options)
              : this.dataSource.createOrUpdate(resolved.path, serialized, options),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        // When metadata pins an extension, that's authoritative — don't let a stale
        // file at a different extension capture the write.
        const requested = create.metadata?.extension;
        const metadataExt = requested && this.serializerRegistry[requested] ? requested : undefined;
        const existing = metadataExt
          ? null
          : yield* Effect.promise(() => this.resolvePathWithExtension(create.key));
        const ext = metadataExt ?? existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const path = existing?.path ?? `${this.stripExtension(create.key)}.${ext}`;
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension: ext,
            content: create.content,
          })
          : '';
        yield* liftResult(
          this.dataSource.createOrUpdate(path, serialized, {
            commitMessage: `${existing ? 'Update' : 'Create'} ${path}`,
            author: this.commitAuthor,
          }),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.dataSource.listDirectory(key));
        const now = new Date(0).toISOString();
        return { type: 'folder', key, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const keepPath = pathCombine(folderCreate.key, '.keep');
        yield* liftResult(
          this.dataSource.createOrUpdate(keepPath, '', {
            commitMessage: `Create directory ${folderCreate.key}`,
            author: this.commitAuthor,
          }),
        );
        return yield* ContentiaTask.runValue(this.getFolder(folderCreate.key));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(() =>
      Effect.gen({ self: this }, function*() {
        const typeResult = yield* Effect.result(
          Effect.tryPromise({
            try: () => this.dataSource.pathType(key),
            // pathType already maps octokit failures onto domain errors (NotFoundError,
            // TooManyRequestsError, ForbiddenError, ...); preserve them as-is here.
            catch: (e): ContentiaError => (e instanceof Error ? e as ContentiaError : new BadRequestError(String(e))),
          }),
        );
        // pathType NotFound → probe as file with an extension via getObject. All other
        // failures (429, 403, 5xx) must propagate unchanged instead of falling through.
        if (typeResult._tag === 'Failure') {
          if (!(typeResult.failure instanceof NotFoundError)) {
            return yield* Effect.fail(typeResult.failure);
          }
          return yield* ContentiaTask.runValue(this.getObject(key));
        }
        if (typeResult.success === 'file') {
          return yield* ContentiaTask.runValue(this.getObject(key));
        }
        return yield* ContentiaTask.runValue(this.getFolder(key));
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

  listAtoms(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        for (const summary of summaries) {
          if (summary.type === 'object-summary') {
            const r = yield* Effect.result(ContentiaTask.runValue(this.getObject(summary.key)));
            if (Result.isFailure(r)) yield* emit.recoverableError(r.failure);
            else yield* emit.data(r.success);
          } else {
            const r = yield* Effect.result(ContentiaTask.runValue(this.getFolder(summary.key)));
            if (Result.isFailure(r)) yield* emit.recoverableError(r.failure);
            else yield* emit.data(r.success);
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
      const aggregateTotal = all.length;
      return { summaries: applyPagination(all, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const listing = yield* liftResult(this.dataSource.listDirectory(folderKey));
      const filtered = listing.filter(
        entry => !this.isIgnored(entry.path),
      );
      const summaries: AtomSummary[] = filtered.map(entry => {
        let key = entry.path;
        if (entry.type === 'file') {
          for (const ext of this.availableExtensions) {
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
      return summaries;
    });
  }

  /**
   * Removes objects, and folders that hold nothing but their `.keep` marker. A folder
   * with anything else in it is refused with a recoverable `ForbiddenError`. The check
   * and the delete are separate requests, so a file added in between is not seen; it
   * is kept, and only the marker goes.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          const target = yield* Effect.result(this.removalTarget(key));
          if (Result.isFailure(target)) {
            yield* emit.recoverableError(target.failure);
            skipped += 1;
            continue;
          }
          const deleteResult = yield* Effect.result(
            liftResult(
              this.dataSource.deleteFile(target.success.path, target.success.sha, {
                commitMessage: `Delete ${target.success.path}`,
                author: this.commitAuthor,
              }),
            ),
          );
          if (Result.isFailure(deleteResult)) {
            yield* emit.recoverableError(deleteResult.failure);
            skipped += 1;
            continue;
          }
          yield* emit.data(key);
          removed += 1;
        }
        return { removed, skipped };
      })
    );
  }

  /** The file to delete to remove `key`: the object's file, or an empty folder's `.keep`. */
  private removalTarget(key: string): Effect.Effect<{ path: string, sha: string }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* Effect.promise(() => this.resolvePathWithExtension(key));
      if (resolved) {
        const meta = yield* liftResult(this.dataSource.getFileMeta(resolved.path));
        return { path: resolved.path, sha: meta.sha };
      }
      // GitHub answers a missing folder and an empty one alike, with no entries.
      const entries = yield* liftResult(this.dataSource.listDirectory(key));
      if (entries.length === 0) {
        return yield* Effect.fail(new NotFoundError(`The file at ${key} does not exist`));
      }
      const keepPath = pathCombine(key, '.keep');
      const keep = entries.find(entry => entry.path === keepPath);
      if (!keep || entries.length > 1) {
        return yield* Effect.fail(new ForbiddenError(`Folder "${key}" is not empty`));
      }
      return { path: keep.path, sha: keep.sha };
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      changes: unsupportedChanges,
      fileExtensions: {
        supported: true,
        description: 'Supported file types depend on the serializers provided to this repository.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over the GitHub tree listing; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      compatibilityDate: CompatibilityDate.make('2024-06-01'),
      writePreconditions: this.writePreconditions(),
    });
  }

  private writePreconditions(): Capabilities['writePreconditions'] {
    const singleExtension = this.availableExtensions.length === 1;
    return {
      description: 'createObject writes without a sha, which GitHub refuses when a file is already at that path; '
        + (singleExtension
          ? 'with one registered extension that path is the only place the key can live. '
          : 'with several registered extensions, a racing create under another extension is not caught. ')
        + 'updateObject sends the revisionId (the blob sha) and GitHub refuses the write when it no longer matches. '
        + 'removeAtoms lists a folder, then deletes its .keep marker in a separate request.',
      ifAbsent: singleExtension ? 'enforced' : 'best-effort',
      ifVersion: 'enforced',
      ifEmpty: 'best-effort',
    };
  }
}
