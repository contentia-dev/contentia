import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  ConflictError,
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

import { BitbucketDataSource, type BitbucketDataSourceOptions } from './bitbucket-datasource.js';

export interface BitbucketStorageRepositoryOptions extends BitbucketDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly commitAuthor?: { readonly name: string, readonly email: string };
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

/** How often a guarded write reruns when Bitbucket reports that the branch moved under it. */
const MAX_COMMIT_ATTEMPTS = 5;

/**
 * A {@link StorageRepository} backed by a Bitbucket Cloud repository.
 * Closes the git-platform triumvirate alongside `contentia/storage-github` and
 * `contentia/storage-gitlab`.
 *
 * The Bitbucket-shaped quirk: all writes go through one endpoint. Creates,
 * updates, and deletes are folded into multipart `POST /src` payloads,
 * which means a future "transactional commit" (multiple files in one
 * commit) is a thin layer above `dataSource.commit({...})`. The current
 * repository surface stays one-file-at-a-time for API parity with the
 * other git platforms.
 *
 * `createObject`, `updateObject` and `removeAtoms` check their precondition
 * against a fixed head commit and commit with that commit as the parent;
 * Bitbucket refuses the commit when the branch moved in between, and the
 * write reruns on the new head.
 */
export class BitbucketStorageRepository extends StorageRepository {
  private readonly dataSource: BitbucketDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly commitAuthor?: { readonly name: string, readonly email: string };
  private readonly determineExtension: DetermineExtension;

  constructor(options: BitbucketStorageRepositoryOptions) {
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
    this.dataSource = new BitbucketDataSource(dataSourceOptions);
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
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

  /** Try each registered extension and return the first that exists at `ref` (default: the branch). */
  private async resolvePathWithExtension(
    key: string,
    ref?: string,
  ): Promise<ContentiaResult<{ path: string, extension: string } | null>> {
    const base = this.stripExtension(key);
    const probes = await Promise.all(
      this.availableExtensions.map(async ext => {
        const meta = await this.dataSource.getFileMeta(`${base}.${ext}`, ref);
        return { ext, meta };
      }),
    );
    for (const probe of probes) {
      if (Result.isFailure(probe.meta)) return Result.fail(probe.meta.failure);
      if (probe.meta.success) {
        return Result.succeed({ path: `${base}.${probe.ext}`, extension: probe.ext });
      }
    }
    return Result.succeed(null);
  }

  /**
   * Run `attempt` against the current head commit; `attempt` commits with that head
   * as its parent. When Bitbucket refuses the commit because the branch moved, rerun
   * on the new head, so the precondition is always checked on the tree the commit
   * replaces.
   */
  private atHead<A>(attempt: (head: string) => Effect.Effect<A, ContentiaError>): Effect.Effect<A, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      for (let attempts = 1;; attempts += 1) {
        const head = yield* liftResult(this.dataSource.getBranchHead());
        const result = yield* Effect.result(attempt(head));
        if (Result.isSuccess(result)) return result.success;
        if (!(result.failure instanceof ConflictError) || attempts >= MAX_COMMIT_ATTEMPTS) {
          return yield* Effect.fail(result.failure);
        }
      }
    });
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolvePathWithExtension(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const [meta, file] = yield* Effect.all(
          [
            liftResult(this.dataSource.getFileMeta(resolved.path)),
            liftResult(this.dataSource.getFileContents(resolved.path)),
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
          createdAt: meta?.createdAt?.toISOString(),
          updatedAt: meta?.updatedAt?.toISOString(),
          content,
          // The git blob sha of the bytes returned, so the revision changes exactly when the content does.
          metadata: { extension: resolved.extension, revisionId: file.sha },
        } satisfies StorageObject;
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const ext = this.resolveExtension(create.key, create.metadata);
        const path = `${this.stripExtension(create.key)}.${ext}`;
        yield* this.atHead(head =>
          Effect.gen({ self: this }, function*() {
            const existing = yield* liftResult(this.resolvePathWithExtension(create.key, head));
            if (existing) {
              return yield* Effect.fail(
                new EntryAlreadyExistsError(
                  `An object with key "${create.key}" already exists with extension .${existing.extension}`,
                ),
              );
            }
            const serialized = yield* serializeStorageContent(this.serializerRegistry, {
              key: create.key,
              extension: ext,
              content: create.content,
            });
            yield* liftResult(
              this.dataSource.createOrUpdate(path, serialized, {
                commitMessage: `Create ${path}`,
                author: this.commitAuthor,
                parent: head,
              }),
            );
          })
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * With `metadata.revisionId` (the git blob sha from an earlier read), the file at the
   * head is compared with it before the guarded commit; a mismatch fails with
   * `VersionMismatchError`. Without it, the last write wins.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* this.atHead(head =>
          Effect.gen({ self: this }, function*() {
            const resolved = yield* liftResult(this.resolvePathWithExtension(update.key, head));
            if (!resolved) {
              return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
            }
            if (!update.content) return;
            const expected = update.metadata?.revisionId;
            if (expected) {
              const current = yield* liftResult(this.dataSource.getFileContents(resolved.path, head));
              if (current.sha !== expected) {
                return yield* Effect.fail(
                  new VersionMismatchError(
                    `Conflict writing ${resolved.path}: someone else modified the file since you last viewed it.`,
                  ),
                );
              }
            }
            const serialized = yield* serializeStorageContent(this.serializerRegistry, {
              key: update.key,
              extension: resolved.extension,
              content: update.content,
            });
            yield* liftResult(
              this.dataSource.createOrUpdate(resolved.path, serialized, {
                commitMessage: `Update ${resolved.path}`,
                author: this.commitAuthor,
                parent: head,
              }),
            );
          })
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolvePathWithExtension(create.key));
        const ext = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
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
        // Probing the listing is the cheapest way to confirm the directory exists.
        yield* liftResult(this.dataSource.listDirectory(key));
        const now = new Date(0).toISOString();
        return { type: 'folder', key, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        // Git tracks files, not folders — `.keep` is the convention this suite uses.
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
        // Bitbucket doesn't expose a cheap "is it a file or a directory" probe
        // other than fetching meta on the file vs listing the dir. Try the file
        // surface first; fall through to folder only on NotFoundError — all other
        // errors (429, 403, 5xx) must propagate unchanged.
        const probe = yield* Effect.result(ContentiaTask.runValue(this.getObject(key)));
        if (Result.isSuccess(probe)) return probe.success as Atom;
        if (!(probe.failure instanceof NotFoundError)) return yield* Effect.fail(probe.failure);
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

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const listing = yield* liftResult(this.dataSource.listDirectory(folderKey));
      const filtered = listing.filter(entry => !this.isIgnored(entry.path));
      return filtered.map(entry => {
        let key = entry.path;
        if (entry.type === 'file') {
          for (const ext of this.availableExtensions) {
            if (key.endsWith(`.${ext}`)) {
              key = key.slice(0, -(ext.length + 1));
              break;
            }
          }
        }
        return { type: entry.type === 'file' ? 'object-summary' : 'folder-summary', key } satisfies AtomSummary;
      });
    });
  }

  /**
   * Removes objects, and folders that hold nothing but their `.keep` marker. A folder
   * with anything else in it is refused with a recoverable `ForbiddenError`. The
   * folder is listed at the head the delete commits on, so a file added in between
   * makes Bitbucket refuse the delete and the check runs again.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          const deleted = yield* Effect.result(this.atHead(head => this.removeAt(key, head)));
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

  /** Delete the object at `key`, or the empty folder's `.keep`, as they are at `head`. */
  private removeAt(key: string, head: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* liftResult(this.resolvePathWithExtension(key, head));
      let target = resolved?.path;
      if (!target) {
        const listing = yield* Effect.result(liftResult(this.dataSource.listDirectory(key, head)));
        if (Result.isFailure(listing)) {
          return yield* Effect.fail(
            listing.failure instanceof NotFoundError
              ? new NotFoundError(`No object found at key "${key}"`)
              : listing.failure,
          );
        }
        const keepPath = pathCombine(key, '.keep');
        if (listing.success.length !== 1 || listing.success[0].path !== keepPath) {
          return yield* Effect.fail(new ForbiddenError(`Folder "${key}" is not empty`));
        }
        target = keepPath;
      }
      yield* liftResult(
        this.dataSource.deleteFile(target, {
          commitMessage: `Delete ${target}`,
          author: this.commitAuthor,
          parent: head,
        }),
      );
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      changes: unsupportedChanges,
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Stores each object as a file in the Bitbucket repository using any registered serializer extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over the Bitbucket tree listing; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      writePreconditions: {
        description: 'createObject, updateObject and removeAtoms check the key, revisionId or folder at a head commit, '
          + 'then commit with that head as the parent. Bitbucket refuses the commit with a 409 when the branch moved, '
          + 'and the write reruns on the new head. The revisionId is the git blob sha of the content.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
