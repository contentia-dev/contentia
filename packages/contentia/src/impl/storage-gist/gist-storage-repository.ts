import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  FileTooLargeError,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  NotImplementedError,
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
  pathCombine,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';

import { unsupportedChanges } from 'contentia/storage';
import {
  decodeGistFilename,
  encodeGistFilename,
  GistDataSource,
  type GistDataSourceOptions,
  type GistFile,
  type GistResponse,
} from './gist-datasource.js';

export interface GistStorageRepositoryOptions extends GistDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** GitHub documents that a file over 10 MB can only be read by cloning the gist. */
const MAX_RAW_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Content of a folder's `.keep` file. GitHub treats a blank gist file as
 * missing, so the placeholder can't be empty.
 */
const KEEP_FILE_CONTENT = 'Contentia folder placeholder\n';

/**
 * A {@link StorageRepository} backed by a single GitHub Gist. Each Contentia
 * storage object becomes one file inside the gist; deletes, updates, and
 * creates all go through the same `PATCH /gists/{id}` endpoint with the
 * full file delta — so the underlying data source exposes an atomic
 * multi-file commit primitive (`commit({files: {a: {...}, b: null}})`),
 * the same shape as `contentia/storage/bitbucket`'s `POST /src` and
 * `contentia/storage/sanity`'s `/mutate`.
 *
 * Filename quirk: GitHub forbids `/` in gist filenames, so the data
 * source encodes `notes/hello.md` → `notes__hello.md` on the wire.
 * Caller-facing keys keep the slash; the on-gist filename is the encoded
 * form. Keys that literally contain the two-character `__` sequence are
 * rejected upfront with `BadRequestError` so the round-trip stays
 * unambiguous.
 *
 * Other constraints:
 *
 * - **One gist per repository instance.** Add multiple gists by
 *   instantiating multiple repositories; the API lists at most 300 files
 *   per gist, so this is the right unit of separation.
 * - **No real folders.** Folders are simulated via `.keep` placeholders
 *   under encoded prefixes, matching the storage-s3 / storage-r2 pattern.
 * - **Checks before writes.** GitHub supports conditional requests only on
 *   reads, and the PATCH endpoint takes no version, so every precondition
 *   (key free, revision current, folder empty) is checked on the `GET` just
 *   before the PATCH.
 *
 * Runtime-agnostic — only depends on `fetch`.
 */
export class GistStorageRepository extends StorageRepository {
  private readonly dataSource: GistDataSource;
  private readonly gistId: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: GistStorageRepositoryOptions) {
    super();
    this.dataSource = new GistDataSource(options);
    this.gistId = options.gistId;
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

  /** Refuse keys with `__` — that token is reserved as the slash encoding. */
  private validateKey(key: string): ContentiaResult<string> {
    const trimmed = trimSlashes(key);
    if (trimmed.includes('__')) {
      return Result.fail(
        new BadRequestError(
          `Gist storage keys cannot contain the literal "__" sequence (it's reserved as the slash encoding); got "${key}"`,
        ),
      );
    }
    return Result.succeed(trimmed);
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

  /** Probe the gist's file map for a `<key>.<ext>` match in any registered extension. */
  private findFileFor(key: string, files: Record<string, GistFile>): { file: GistFile, extension: string } | null {
    const encoded = encodeGistFilename(key);
    for (const ext of this.availableExtensions) {
      const want = `${encoded}.${ext}`;
      const hit = files[want];
      if (hit) return { file: hit, extension: ext };
    }
    return null;
  }

  /**
   * Fetch the file's actual content. GitHub returns at most 1 MB of each file
   * in the gist response and flags the rest as `truncated`; for those the
   * data source fetches the `raw_url`. Files over 10 MB can only be read by
   * cloning the gist, which this repository doesn't do.
   */
  private async resolveContent(file: GistFile): Promise<ContentiaResult<string>> {
    if (!file.truncated) return Result.succeed(file.content ?? '');
    if (file.size !== undefined && file.size > MAX_RAW_FILE_BYTES) {
      return Result.fail(
        new FileTooLargeError(
          `Gist file "${file.filename}" is ${file.size} bytes; files over 10 MB can only be read by cloning the gist`,
        ),
      );
    }
    if (!file.raw_url) {
      return Result.fail(
        new InternalError(`GitHub truncated gist file "${file.filename}" and returned no raw_url for the rest`),
      );
    }
    return await this.dataSource.fetchRaw(file.raw_url);
  }

  /**
   * The error for a lookup that missed in a gist whose file list GitHub
   * truncated (more than 300 files): the key may be among the files it left
   * out, so the miss doesn't mean the key is absent.
   */
  private incompleteFileList(key: string): NotImplementedError {
    return new NotImplementedError(
      `Gist ${this.gistId} has more than 300 files and GitHub lists only the first 300, so "${key}" can't be resolved`,
    );
  }

  /** Refuse content GitHub would treat as a missing file (empty or whitespace only). */
  private rejectBlank(key: string, serialized: string): ContentiaResult<string> {
    if (serialized.trim() === '') {
      return Result.fail(
        new BadRequestError(`GitHub Gist can't store an empty file; "${key}" serializes to blank content`),
      );
    }
    return Result.succeed(serialized);
  }

  /** Lookup helper: a miss in a truncated file list fails instead of reporting not found. */
  private missFor(gist: GistResponse, key: string, notFound: string): ContentiaError {
    return gist.truncated ? this.incompleteFileList(key) : new NotFoundError(notFound);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(key));
        const gist = yield* liftResult(this.dataSource.getGist());
        const hit = this.findFileFor(validated, gist.files);
        if (!hit) return yield* Effect.fail(this.missFor(gist, key, `No object found at key "${key}"`));
        const raw = yield* liftResult(this.resolveContent(hit.file));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key: validated,
          extension: hit.extension,
          raw,
        });
        return {
          type: 'object',
          key: validated,
          createdAt: gist.created_at,
          updatedAt: gist.updated_at,
          content,
          metadata: { extension: hit.extension, revisionId: gist.history?.[0]?.version },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(key));
        if (validated === '') {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        const gist = yield* liftResult(this.dataSource.getGist());
        const encodedPrefix = encodeGistFilename(validated) + '__';
        // A folder "exists" if there's at least one file under its encoded prefix.
        const hasAny = Object.keys(gist.files).some(name => name.startsWith(encodedPrefix));
        if (!hasAny) return yield* Effect.fail(this.missFor(gist, key, `No folder found at key "${key}"`));
        return {
          type: 'folder',
          key: validated,
          createdAt: gist.created_at,
          updatedAt: gist.updated_at,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(key));
        if (validated === '') {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        const gist = yield* liftResult(this.dataSource.getGist());
        if (this.findFileFor(validated, gist.files)) {
          return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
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
        const validated = yield* Effect.fromResult(this.validateKey(create.key));
        if (validated === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const gist = yield* liftResult(this.dataSource.getGist());
        const existing = this.findFileFor(validated, gist.files);
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        // A truncated file list can't prove the key is free.
        if (gist.truncated) return yield* Effect.fail(this.incompleteFileList(create.key));
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* Effect.fromResult(
          this.rejectBlank(
            create.key,
            yield* serializeStorageContent(this.serializerRegistry, {
              key: create.key,
              extension,
              content: create.content,
            }),
          ),
        );
        const filename = `${encodeGistFilename(validated)}.${extension}`;
        yield* liftResult(this.dataSource.commit({ [filename]: { content: serialized } }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(update.key));
        const gist = yield* liftResult(this.dataSource.getGist());
        const existing = this.findFileFor(validated, gist.files);
        if (!existing) {
          return yield* Effect.fail(this.missFor(gist, update.key, `No object found at key "${update.key}"`));
        }
        // The PATCH endpoint takes no precondition, so check the caller's
        // revision against the one just read. The revision is gist-wide: a
        // change to any file in the gist makes it stale.
        const expected = update.metadata?.revisionId;
        const current = gist.history?.[0]?.version;
        if (expected !== undefined && expected !== current) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `Gist ${this.gistId} is at revision ${
                current ?? '<unknown>'
              }, not ${expected}; "${update.key}" was not updated`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* Effect.fromResult(
            this.rejectBlank(
              update.key,
              yield* serializeStorageContent(this.serializerRegistry, {
                key: update.key,
                extension: existing.extension,
                content: update.content,
              }),
            ),
          );
          const filename = `${encodeGistFilename(validated)}.${existing.extension}`;
          yield* liftResult(this.dataSource.commit({ [filename]: { content: serialized } }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(create.key));
        const gist = yield* liftResult(this.dataSource.getGist());
        const existing = this.findFileFor(validated, gist.files);
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: validated, content: create.content }),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const validated = yield* Effect.fromResult(this.validateKey(folderCreate.key));
        if (validated === '') {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        // Drop a `.keep` placeholder so the folder is visible in listings.
        const keepFilename = encodeGistFilename(pathCombine(validated, '.keep'));
        yield* liftResult(this.dataSource.commit({ [keepFilename]: { content: KEEP_FILE_CONTENT } }));
        return { type: 'folder', key: validated } satisfies Folder;
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        if (keys.length === 0) return { removed, skipped };

        const gistResult = yield* Effect.result(liftResult(this.dataSource.getGist()));
        if (Result.isFailure(gistResult)) {
          for (const _ of keys) {
            yield* emit.recoverableError(gistResult.failure);
            skipped += 1;
          }
          return { removed, skipped };
        }
        const gist = gistResult.success;

        // Build the file-delta map for one atomic PATCH. Tracks per-key
        // resolution so we can emit per-key results after the commit lands.
        const deletions: Record<string, null> = {};
        const queuedKeys: string[] = [];
        for (const key of keys) {
          const validated = this.validateKey(key);
          if (Result.isFailure(validated)) {
            yield* emit.recoverableError(validated.failure);
            skipped += 1;
            continue;
          }
          if (validated.success === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const fileHit = this.findFileFor(validated.success, gist.files);
          if (fileHit) {
            const filename = `${encodeGistFilename(validated.success)}.${fileHit.extension}`;
            deletions[filename] = null;
            queuedKeys.push(validated.success);
            continue;
          }
          // A truncated file list can neither prove the key absent nor a folder empty.
          if (gist.truncated) {
            yield* emit.recoverableError(this.incompleteFileList(key));
            skipped += 1;
            continue;
          }
          // Folder delete? Refuse non-empty.
          const encodedPrefix = encodeGistFilename(validated.success) + '__';
          const childKeys = Object.keys(gist.files).filter(n => n.startsWith(encodedPrefix));
          if (childKeys.length === 0) {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
            skipped += 1;
            continue;
          }
          // Only the folder's own `.keep` is a placeholder; a subfolder's
          // `.keep` means the folder holds a subfolder.
          const ownKeep = `${encodedPrefix}.keep`;
          if (childKeys.some(n => n !== ownKeep)) {
            yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
            skipped += 1;
            continue;
          }
          // Empty folder — drop its keep placeholder.
          deletions[ownKeep] = null;
          queuedKeys.push(validated.success);
        }

        if (Object.keys(deletions).length === 0) {
          return { removed, skipped };
        }

        const committed = yield* Effect.result(liftResult(this.dataSource.commit(deletions)));
        if (Result.isFailure(committed)) {
          for (const _ of queuedKeys) {
            yield* emit.recoverableError(committed.failure);
            skipped += 1;
          }
          return { removed, skipped };
        }
        for (const key of queuedKeys) {
          yield* emit.data(key);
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
        const { summaries, warning, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        if (warning) yield* emit.recoverableError(warning);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, warning, aggregateTotal } = yield* this.collectSummaries(folderKey, options);
        if (warning) yield* emit.recoverableError(warning);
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
    { summaries: ReadonlyArray<AtomSummary>, warning?: ContentiaError, aggregateTotal: number },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const validated = yield* Effect.fromResult(this.validateKey(folderKey));
      const gist = yield* liftResult(this.dataSource.getGist());
      const all = yield* collectAtomSummariesWithDepth(
        validated,
        key => this.listFolderLevel(gist, key),
        options.depth,
      );
      if (validated !== '' && all.length === 0) {
        return {
          summaries: [] as ReadonlyArray<AtomSummary>,
          warning: this.missFor(gist, folderKey, `No folder found at key "${folderKey}"`),
          aggregateTotal: 0,
        };
      }
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      // GitHub listed only the first 300 files: return what it listed, and say so.
      const warning = gist.truncated ? this.incompleteFileList(folderKey) : undefined;
      return { summaries: applyPagination(sorted, options.pagination), warning, aggregateTotal };
    });
  }

  private listFolderLevel(
    gist: { files: Record<string, unknown> },
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    // Build the listing client-side from the single getGist response.
    const prefix = folderKey === '' ? '' : `${encodeGistFilename(folderKey)}__`;
    const folderSet = new Set<string>();
    const objectSet = new Set<string>();

    for (const encodedFilename of Object.keys(gist.files)) {
      if (folderKey !== '' && !encodedFilename.startsWith(prefix)) continue;
      const relativeEncoded = folderKey === '' ? encodedFilename : encodedFilename.slice(prefix.length);
      const decoded = decodeGistFilename(relativeEncoded);
      const slash = decoded.indexOf('/');
      if (slash === -1) {
        // Direct file child — strip extension.
        if (decoded === '.keep') continue;
        const bareName = this.stripExtension(decoded);
        objectSet.add(bareName);
      } else {
        // Nested — surface the immediate subfolder.
        folderSet.add(decoded.slice(0, slash));
      }
    }

    return Effect.succeed([
      ...[...folderSet].map(name => ({
        type: 'folder-summary' as const,
        key: folderKey === '' ? name : `${folderKey}/${name}`,
      })),
      ...[...objectSet].map(name => ({
        type: 'object-summary' as const,
        key: folderKey === '' ? name : `${folderKey}/${name}`,
      })),
    ]);
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a file inside a single GitHub Gist; slashes in keys are encoded as `__`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: "In-memory slicing over the gist's flat file map; cursor pagination is not exposed.",
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'GitHub supports conditional requests only on reads, and PATCH /gists/{id} takes no version, '
          + 'so every precondition is checked on a GET just before the PATCH. A PATCH creates or overwrites a '
          + 'file whether or not it exists. revisionId is the gist-wide revision, so a change to any file '
          + 'makes it stale. Removing an empty folder deletes only its .keep, so a file added to it in the '
          + 'meantime is kept.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
