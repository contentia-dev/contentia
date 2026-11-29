import * as fs from 'fs/promises';
import { type FSWatcher, watch } from 'node:fs';
import * as path from 'path';

import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  ContentiaError,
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
  ChangeListener,
  ChangeSummary,
  Folder,
  FolderCreate,
  ListAtomsDone,
  ListAtomsOptions,
  RemoveAtomsDone,
  StorageObject,
  StorageObjectCreate,
  StorageObjectUpdate,
  StorageSerializerRegistry,
  SubscribeChangesOptions,
  Unsubscribe,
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
} from 'contentia/storage';

import { FileSystemDataSource } from '../datasources/filesystem-datasource.js';

/**
 * Lift `Promise<ContentiaResult<A>>` into `Effect<A, ContentiaError>` — the typical
 * datasource call shape in this implementation.
 */
const liftResult = <A>(p: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => p), Effect.fromResult);

/** Quiet window before a coalesced change batch is delivered to listeners. */
const CHANGE_DEBOUNCE_MS = 50;

export class FileSystemStorageRepository extends StorageRepository {
  private readonly isIgnored: IgnoreMatcher;
  private fileSystemDataSource: FileSystemDataSource;

  /** The single shared `fs.watch` handle, started lazily on first subscriber. */
  private watcher: FSWatcher | undefined;
  /** Active subscribers, each with the scope it asked for. */
  private readonly changeSubscriptions = new Map<ChangeListener, SubscribeChangesOptions>();
  /** Coalesced changes awaiting the next flush: key → its on-disk relative path. */
  private pendingChanges = new Map<string, string>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly rootDirectory: string,
    private readonly serializerRegistry: StorageSerializerRegistry,
    private readonly defaultFileExtension: string,
    private readonly ignoreList: string[] = [
      '**/.keep',
      '**/.gitkeep',
      '**/.DS_Store',
      '**/Thumbs.db',
      '**/desktop.ini',
      '**/.catalog',
      '**/.contentia',
    ],
    /**
     * Optional callback that picks the file extension for a new object.
     */
    private readonly determineExtension: DetermineExtension = defaultDetermineExtension,
  ) {
    super();
    if (defaultFileExtension.startsWith('.')) {
      this.defaultFileExtension = defaultFileExtension.slice(1);
    }
    const availableExtensions = Object.keys(this.serializerRegistry);
    this.fileSystemDataSource = new FileSystemDataSource(availableExtensions, defaultFileExtension);
    this.isIgnored = compileIgnoreList(this.ignoreList);
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(
          this.fileSystemDataSource.getDirMeta(this.rootDirectory, key),
        );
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
        const isDir = yield* Effect.promise(() =>
          this.fileSystemDataSource.isDir(this.rootDirectory, key).catch(() => false)
        );
        if (isDir) {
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

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const [meta, contents] = yield* Effect.all(
          [
            liftResult(this.fileSystemDataSource.getFileMeta(this.rootDirectory, key)),
            liftResult(this.fileSystemDataSource.getFileContents(this.rootDirectory, key)),
          ],
          { concurrency: 2 },
        );

        const ext = contents.extension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: ext,
          raw: contents.content,
        });

        return {
          type: 'object',
          key: contents.path,
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
          content,
          metadata: { extension: ext, revisionId: contents.revision },
        } satisfies StorageObject;
      })
    );
  }

  /**
   * Overwrite an object in place. Given `metadata.revisionId`, the file's
   * current revision is compared with it right before the write and a mismatch
   * fails with `VersionMismatchError`. The filesystem has no compare-and-swap,
   * so a write landing between that check and this write goes undetected.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(
          this.fileSystemDataSource.getFileMeta(this.rootDirectory, update.key),
        );
        const ext = meta.extension;
        // Serialize before checking the revision, so the check sits right before the write.
        const raw = update.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: ext,
            content: update.content,
          })
          : undefined;

        const expected = update.metadata?.revisionId;
        if (expected !== undefined) {
          const current = yield* liftResult(
            this.fileSystemDataSource.getFileContents(this.rootDirectory, update.key),
          );
          if (current.revision !== expected) {
            return yield* Effect.fail(
              new VersionMismatchError(
                `Object "${update.key}" changed since revision ${expected}; it is now at ${current.revision}`,
              ),
            );
          }
        }

        if (raw !== undefined) {
          yield* liftResult(
            this.fileSystemDataSource.createOrUpdate(this.rootDirectory, update.key, raw, ext),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  /**
   * Create an object. Fails with `EntryAlreadyExistsError` when the key exists
   * under any registered extension; the file itself is opened with the
   * exclusive-create flag, so a racing create of the same file fails too.
   */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(
            new InvalidData('Object content is required for creation', {
              translation: { message: 'storage.fs.contentRequired' },
            }),
          );
        }
        const existingExt = yield* Effect.promise(() =>
          this.fileSystemDataSource.findExistingFileExtension(this.rootDirectory, create.key)
        );
        if (existingExt) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existingExt}`,
              { translation: { message: 'storage.fs.entryAlreadyExists' } },
            ),
          );
        }
        const ext = this.resolveExtension(create.key, create.metadata);
        const raw = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension: ext,
          content: create.content,
        });
        yield* liftResult(
          this.fileSystemDataSource.createOrUpdate(this.rootDirectory, create.key, raw, ext, { exclusive: true }),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existingExt = yield* Effect.promise(() =>
          this.fileSystemDataSource.findExistingFileExtension(this.rootDirectory, create.key)
        );
        const ext = existingExt ?? this.resolveExtension(create.key, create.metadata);
        const raw = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension: ext,
            content: create.content,
          })
          : '';
        yield* liftResult(
          this.fileSystemDataSource.createOrUpdate(this.rootDirectory, create.key, raw, ext),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(
          this.fileSystemDataSource.createOrUpdate(
            this.rootDirectory,
            pathCombine(folderCreate.key, '.keep'),
            '',
            '',
          ),
        );
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /**
   * Remove objects and empty folders. A folder with anything in it (anything
   * the ignore list does not hide) is refused with a recoverable
   * `ForbiddenError` and counted as skipped; the folder is removed with
   * `rmdir`, so a child written concurrently keeps it in place.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const batches = yield* Effect.promise(async () => {
          // Resolve each key to its actual on-disk path (with extension)
          const availableExtensions = Object.keys(this.serializerRegistry);
          const resolvedEntries: Array<{ path: string, type: 'file' | 'dir' }> = [];
          for (const key of keys) {
            try {
              const stat = await fs.stat(path.join(this.rootDirectory, key));
              if (stat.isDirectory()) {
                resolvedEntries.push({ path: key, type: 'dir' });
                continue;
              }
              resolvedEntries.push({ path: key, type: 'file' });
            } catch {
              // Not a raw path — try with each known extension. Only strip a
              // trailing dot-segment that matches a registered serializer
              // extension; a dot that is part of the key itself (e.g.
              // releases/v1.2-notes) must not be consumed (LCMS-278).
              let keyWithoutExt = key;
              for (const ext of availableExtensions) {
                if (key.endsWith(`.${ext}`)) {
                  keyWithoutExt = key.slice(0, -(ext.length + 1));
                  break;
                }
              }
              let found = false;
              for (const ext of availableExtensions) {
                const candidate = `${keyWithoutExt}.${ext}`;
                try {
                  await fs.access(path.join(this.rootDirectory, candidate));
                  resolvedEntries.push({ path: candidate, type: 'file' });
                  found = true;
                  break;
                } catch { /* try next */ }
              }
              if (!found) {
                // Not found — pass as-is so deleteEntries reports it as skipped
                resolvedEntries.push({ path: key, type: 'file' });
              }
            }
          }

          const out: ContentiaResult<{ path: string }[]>[] = [];
          for await (
            const batch of this.fileSystemDataSource.deleteEntries(
              this.rootDirectory,
              resolvedEntries,
              this.isIgnored,
            )
          ) out.push(batch);
          return out;
        });

        let removed = 0;
        let skipped = 0;
        for (const batch of batches) {
          if (Result.isFailure(batch)) {
            yield* emit.recoverableError(batch.failure);
            skipped += 1;
            continue;
          }
          for (const dirSub of batch.success) {
            yield* emit.data(dirSub.path);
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
        // Deliberately does NOT surface `missingFolder` as a recoverableError here,
        // unlike listAtoms below — see LCMS-809: the assets/media browser calls
        // listAtomSummaries, and a brand-new deployment's not-yet-created upload
        // folder isn't a warning-worthy condition. Keep in sync with the
        // "Listings on missing folders" section of this package's README.
        const { summaries, total } = yield* this.collectFilteredSummaries(folderKey, options);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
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
   * Recursively collect all file-system entries under `folderKey` up to
   * `maxRelativeDepth` levels below the starting folder (depth=1 means direct
   * children only, depth=2 means children and grandchildren, etc.).
   *
   * Returns a flat list of `{ path, type }` DirSub entries. The first call
   * that encounters a `NotFoundError` for the root folder bubbles it up as the
   * returned `missingFolder` rather than failing the whole stream.
   */
  private async collectEntriesRecursively(
    folderKey: string,
    maxRelativeDepth: number,
    currentRelativeDepth: number = 1,
  ): Promise<{ entries: Array<{ path: string, type: string }>, missingFolder?: ContentiaError }> {
    const dirResult = await this.fileSystemDataSource.listFileSystemDirectory(this.rootDirectory, folderKey);
    if (Result.isFailure(dirResult)) {
      if (currentRelativeDepth === 1 && dirResult.failure instanceof NotFoundError) {
        return { entries: [], missingFolder: dirResult.failure };
      }
      return { entries: [] };
    }
    const entries: Array<{ path: string, type: string }> = [];
    for (const entry of dirResult.success) {
      entries.push(entry);
      if (entry.type === 'dir' && currentRelativeDepth < maxRelativeDepth) {
        const child = await this.collectEntriesRecursively(
          entry.path,
          maxRelativeDepth,
          currentRelativeDepth + 1,
        );
        entries.push(...child.entries);
      }
    }
    return { entries };
  }

  /**
   * Shared filtering + pagination for listAtoms / listAtomSummaries.
   *
   * A missing folder is not a fatal error for a listing: it surfaces as
   * `missingFolder` (a recoverable {@link NotFoundError}) with an empty
   * `summaries` array, so callers can emit a warning rather than crashing the
   * stream.
   */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, total: number, missingFolder?: ContentiaError },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const { entries: dirSubs, missingFolder } = yield* Effect.promise(() =>
        this.collectEntriesRecursively(folderKey, options.depth)
      );
      if (missingFolder) {
        return { summaries: [] as ReadonlyArray<AtomSummary>, total: 0, missingFolder };
      }
      const availableExtensions = Object.keys(this.serializerRegistry);
      const filtered = dirSubs
        .filter((dirSub: { path: string, type: string }) => !this.isIgnored(dirSub.path))
        .map((dirSub: { path: string, type: string }): AtomSummary => {
          let key = dirSub.path;
          if (dirSub.type === 'file') {
            for (const ext of availableExtensions) {
              if (key.endsWith(`.${ext}`)) {
                key = key.slice(0, -(ext.length + 1));
                break;
              }
            }
          }
          return {
            type: dirSub.type === 'file' ? 'object-summary' : 'folder-summary',
            key,
          };
        });
      const sorted = [...filtered].sort((a, b) => naturalCompare(a.key, b.key));
      const total = sorted.length;
      const page = applyPagination(sorted, options.pagination);
      // Stat each page entry to populate createdAt/updatedAt; stat failures are
      // silently ignored so a single unreadable entry doesn't break the listing.
      const summaries = yield* Effect.promise(() =>
        Promise.all(
          page.map(async (summary): Promise<AtomSummary> => {
            const metaResult = summary.type === 'object-summary'
              ? await this.fileSystemDataSource.getFileMeta(this.rootDirectory, summary.key)
              : await this.fileSystemDataSource.getDirMeta(this.rootDirectory, summary.key);
            if (Result.isFailure(metaResult)) return summary;
            return {
              ...summary,
              createdAt: metaResult.success.createdAt.toISOString(),
              updatedAt: metaResult.success.updatedAt.toISOString(),
            };
          }),
        )
      );
      return { summaries, total };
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
    if (requested && this.serializerRegistry[requested]) {
      return requested;
    }
    return this.defaultFileExtension;
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-11'),
      fileExtensions: {
        supported: true,
        description: 'Supports any file extension that is supported by this filesystem',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over directory listings; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: {
        supported: true,
        description: 'Live change notifications via a recursive fs.watch on the root directory. '
          + 'No historical sync token or change feed (getSyncToken/listChanges are unsupported).',
        syncToken: false,
        changeFeed: false,
        subscription: true,
      },
      writePreconditions: this.writePreconditions(),
    });
  }

  /**
   * `createObject` opens the file with `wx`, which guards one file. A key can be
   * stored under any registered extension, so with more than one registered,
   * two creates that pick different extensions write different files and both
   * succeed: `ifAbsent` is then only best-effort.
   */
  private writePreconditions(): Capabilities['writePreconditions'] {
    const singleExtension = Object.keys(this.serializerRegistry).length === 1;
    return {
      description: (singleExtension
        ? 'createObject opens the file with the exclusive-create flag (wx), so of two racing creates one fails. '
        : 'createObject checks every registered extension, then opens the file with the exclusive-create flag '
          + '(wx); two racing creates that pick different extensions write different files and both succeed. ')
        + 'updateObject compares metadata.revisionId (a SHA-256 of the file) with the file on disk, then writes, '
        + 'in separate steps: the filesystem has no compare-and-swap. '
        + 'removeAtoms removes a folder with rmdir, which fails on a non-empty directory. '
        + 'A network file system that does not honour the exclusive flag makes ifAbsent best-effort.',
      ifAbsent: singleExtension ? 'enforced' : 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'enforced',
    };
  }

  /**
   * Subscribe to live filesystem changes under `options.folder` (or the whole
   * root when omitted). Lazily starts a single recursive `fs.watch` shared by
   * all subscribers; the returned {@link Unsubscribe} removes this listener and
   * closes the watch handle once the last subscriber leaves.
   *
   * Emissions are debounced by {@link CHANGE_DEBOUNCE_MS} and coalesced by key,
   * so a burst of writes to one file yields a single {@link ChangeSummary}. The
   * `deleted` flag is resolved by `stat`ing the path at flush time (missing →
   * `deleted: true`); a rename surfaces as a delete of the old key plus an add
   * of the new key.
   */
  override subscribeChanges(
    options: SubscribeChangesOptions,
    listener: ChangeListener,
  ): Unsubscribe {
    this.changeSubscriptions.set(listener, options);
    this.ensureWatcher();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.changeSubscriptions.delete(listener);
      if (this.changeSubscriptions.size === 0) this.stopWatcher();
    };
  }

  private ensureWatcher(): void {
    if (this.watcher) return;
    this.watcher = watch(
      this.rootDirectory,
      { recursive: true },
      (_eventType, filename) => {
        if (filename === null) return;
        this.enqueueChange(filename);
      },
    );
  }

  private stopWatcher(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.pendingChanges.clear();
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
  }

  /** Normalize a raw watch filename to a repo-relative POSIX path and queue it. */
  private enqueueChange(rawRelPath: string): void {
    const relPath = rawRelPath.split(path.sep).join('/');
    if (relPath === '') return;
    // Drop ignoreList matches, reusing the same exclude filter as listings.
    if (this.isIgnored(relPath)) return;
    const key = this.keyFromRelPath(relPath);
    this.pendingChanges.set(key, relPath);
    this.scheduleFlush();
  }

  /** Strip a trailing registered-serializer extension to recover the key. */
  private keyFromRelPath(relPath: string): string {
    for (const ext of Object.keys(this.serializerRegistry)) {
      if (relPath.endsWith(`.${ext}`)) return relPath.slice(0, -(ext.length + 1));
    }
    return relPath;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushChanges();
    }, CHANGE_DEBOUNCE_MS);
    this.flushTimer.unref();
  }

  private async flushChanges(): Promise<void> {
    if (this.pendingChanges.size === 0) return;
    const pending = this.pendingChanges;
    this.pendingChanges = new Map();

    const changes: ChangeSummary[] = [];
    for (const [key, relPath] of pending) {
      let deleted = false;
      try {
        await fs.stat(path.join(this.rootDirectory, relPath));
      } catch {
        deleted = true;
      }
      changes.push({ key, deleted });
    }
    if (changes.length === 0) return;

    for (const [listener, options] of this.changeSubscriptions) {
      const scoped = options.folder === undefined
        ? changes
        : changes.filter(change => change.key === options.folder || change.key.startsWith(`${options.folder}/`));
      if (scoped.length > 0) listener(scoped);
    }
  }
}
