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
  type Capabilities,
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

import { GitlabDataSource, type GitlabDataSourceOptions } from './gitlab-datasource.js';

export interface GitlabStorageRepositoryOptions extends GitlabDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  /** Glob patterns to omit from directory listings. */
  readonly ignoreList?: readonly string[];
  /** Optional `author_name`/`author_email` attached to every commit. */
  readonly commitAuthor?: { readonly name: string, readonly email: string };
  /** Strategy for picking the on-server extension when creating an object. */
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

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/**
 * A {@link StorageRepository} backed by a GitLab project, talking the REST v4
 * API. Stores each object as a file in the project's repository on a fixed
 * branch; reads and writes are commits attributed to the authenticated user
 * (or to {@link GitlabStorageRepositoryOptions.commitAuthor} when supplied).
 *
 * Parallels `contentia/storage-github`'s `GithubStorageRepository`. The
 * difference is auth: GitLab PATs/OAuth tokens are long-lived so there is no
 * App installation flow — bring a token, point at a project, and write.
 *
 * Runtime-agnostic: only depends on `fetch`. Works on Node, Bun, Deno,
 * Cloudflare Workers, and the browser.
 */
export class GitlabStorageRepository extends StorageRepository {
  private readonly dataSource: GitlabDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly commitAuthor?: { readonly name: string, readonly email: string };
  private readonly determineExtension: DetermineExtension;

  constructor(options: GitlabStorageRepositoryOptions) {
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
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.commitAuthor = commitAuthor;
    this.determineExtension = determineExtension;
    this.dataSource = new GitlabDataSource(dataSourceOptions);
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

  private stripExtension(path: string): string {
    for (const ext of this.availableExtensions) {
      if (path.endsWith(`.${ext}`)) return path.slice(0, -(ext.length + 1));
    }
    return path;
  }

  /** Probe each registered extension to find the on-server file for an extension-free key. */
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
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const [contents, meta] = yield* Effect.all(
          [
            liftResult(this.dataSource.getFileContents(resolved.path)),
            liftResult(this.dataSource.getFileMeta(resolved.path)),
          ],
          { concurrency: 2 },
        );
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: contents.content,
        });
        return {
          type: 'object',
          key: this.stripExtension(resolved.path),
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
          content,
          // The last_commit_id read with the content, so the revision always describes what was returned.
          metadata: { extension: resolved.extension, revisionId: contents.lastCommitId },
        } satisfies StorageObject;
      })
    );
  }

  /**
   * Checks every registered extension first, then creates the file with a `POST`,
   * which GitLab refuses when a file appeared at the path in the meantime.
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
   * With `metadata.revisionId` (the file's `last_commit_id` from an earlier read), the
   * `PUT` carries it and GitLab refuses the write when a later commit changed the file.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* Effect.promise(() => this.resolvePathWithExtension(update.key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: resolved.extension,
            content: update.content,
          });
          yield* liftResult(
            this.dataSource.updateFile(resolved.path, serialized, {
              expectedLastCommitId: update.metadata?.revisionId,
              commitMessage: `Update ${resolved.path}`,
              author: this.commitAuthor,
            }),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        // When metadata pins an extension, honour it — don't let a stale file
        // at a different extension capture the write.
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
        // Probing the listing is the cheapest way to confirm the directory
        // exists — GitLab has no first-class "stat directory" call.
        yield* liftResult(this.dataSource.listDirectory(key));
        const now = new Date(0).toISOString();
        return { type: 'folder', key, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        // Git tracks files, not directories — write a `.keep` so the folder
        // exists at all. Mirrors the github/storage-fs convention.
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
        const typed = yield* Effect.result(
          Effect.tryPromise({
            try: () => this.dataSource.pathType(key),
            catch: e =>
              e instanceof NotFoundError
                ? e
                : e instanceof Error
                ? new BadRequestError(e.message)
                : new BadRequestError(String(e)),
          }),
        );
        // pathType NotFound → fall back to a getObject probe (the path may
        // be a key without its on-server extension).
        if (typed._tag === 'Failure') {
          return yield* ContentiaTask.runValue(this.getObject(key));
        }
        if (typed.success === 'file') {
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
            const result = yield* Effect.result(ContentiaTask.runValue(this.getObject(summary.key)));
            if (Result.isFailure(result)) yield* emit.recoverableError(result.failure);
            else yield* emit.data(result.success);
          } else {
            const result = yield* Effect.result(ContentiaTask.runValue(this.getFolder(summary.key)));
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
      const aggregateTotal = r.success.length;
      return { summaries: applyPagination(r.success, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const listing = yield* liftResult(this.dataSource.listDirectory(folderKey));
      const filtered = listing.filter(entry => !this.isIgnored(entry.path));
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
        return { type: entry.type === 'file' ? 'object-summary' : 'folder-summary', key };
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
          const deleted = yield* Effect.result(
            liftResult(
              this.dataSource.deleteFile(target.success, {
                commitMessage: `Delete ${target.success}`,
                author: this.commitAuthor,
              }),
            ),
          );
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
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
  private removalTarget(key: string): Effect.Effect<string, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* Effect.promise(() => this.resolvePathWithExtension(key));
      if (resolved) return resolved.path;
      const listing = yield* Effect.result(liftResult(this.dataSource.listDirectory(key)));
      if (Result.isFailure(listing)) {
        return yield* Effect.fail(
          listing.failure instanceof NotFoundError
            ? new NotFoundError(`No object found at key "${key}"`)
            : listing.failure,
        );
      }
      const keepPath = pathCombine(key, '.keep');
      const entries = listing.success;
      if (entries.length !== 1 || entries[0].path !== keepPath) {
        return yield* Effect.fail(new ForbiddenError(`Folder "${key}" is not empty`));
      }
      return keepPath;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      changes: unsupportedChanges,
      compatibilityDate: CompatibilityDate.make('2026-05-19'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a file in the GitLab project using any registered serializer extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over the GitLab tree listing; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      writePreconditions: this.writePreconditions(),
    });
  }

  private writePreconditions(): Capabilities['writePreconditions'] {
    const singleExtension = this.availableExtensions.length === 1;
    return {
      description: 'createObject uses a POST, which GitLab refuses when a file is already at that path; '
        + (singleExtension
          ? 'with one registered extension that path is the only place the key can live. '
          : 'with several registered extensions, a racing create under another extension is not caught. ')
        + 'updateObject sends the revisionId as last_commit_id, which GitLab compares before it reads the branch '
        + 'head it commits on, so two updates that reach GitLab at nearly the same moment can both land. '
        + 'removeAtoms lists a folder, then deletes its .keep marker in a separate request.',
      ifAbsent: singleExtension ? 'enforced' : 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    };
  }
}
