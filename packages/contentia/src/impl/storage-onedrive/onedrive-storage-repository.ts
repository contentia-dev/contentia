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
  InternalError,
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
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import { errorForBatchResponse, type OneDriveDataSource, type OneDriveItem } from './onedrive-datasource.js';

export interface OneDriveStorageRepositoryOptions {
  readonly dataSource: OneDriveDataSource;
  /**
   * Optional path prefix scoping every operation under a subfolder of the
   * drive. Default `''` — operates at the drive root.
   */
  readonly basePath?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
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

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/**
 * A {@link StorageRepository} backed by a OneDrive / SharePoint document
 * library via the Microsoft Graph API.
 *
 * Three traits of Microsoft Graph shape it:
 *
 *  - **Native path addressing.** Drive items live at REST URLs like
 *    `{drive}/root:/notes/hello.md:` — no separate lookup step needed
 *    to map a key to an opaque object id. Folder hierarchy is the
 *    real, server-side folder structure of the drive.
 *
 *  - **`POST /$batch` as the bulk endpoint.** `removeAtoms(N)` ships as
 *    a single `$batch` request with N `DELETE` sub-requests. Microsoft
 *    Graph executes them in parallel by default — atomic-ish at the
 *    HTTP layer, not transactional, but per-sub-request success/failure
 *    is reported in a `responses[]` array.
 *
 *  - **Pre-signed download URLs in metadata.** Every file metadata
 *    response carries `@microsoft.graph.downloadUrl` — a short-lived
 *    (1h) public URL. The repository fetches content from there, with
 *    no auth header, saving a second authenticated round-trip.
 *
 * Empty folders are first-class — Microsoft Graph supports them natively
 * (unlike S3/R2/Vercel Blob), so no `.keep` placeholders are needed. Writes
 * create the folders above a key before uploading to it.
 */
export class OneDriveStorageRepository extends StorageRepository {
  private readonly dataSource: OneDriveDataSource;
  private readonly basePath: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: OneDriveStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      basePath = '',
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.dataSource = dataSource;
    this.basePath = stripSlashes(basePath);
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── path helpers ─────────────────────────

  private absolutePath(key: string): string {
    const k = stripSlashes(key);
    if (this.basePath === '') return k;
    if (k === '') return this.basePath;
    return `${this.basePath}/${k}`;
  }

  private stripExtension(key: string): string {
    for (const ext of this.availableExtensions) {
      if (key.endsWith(`.${ext}`)) return key.slice(0, -(ext.length + 1));
    }
    return key;
  }

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  /**
   * Resolve an extension-free key to its (item, extension) pair by
   * probing each known serializer extension in parallel. Single
   * `$batch` round-trip with one GET per extension — better than N
   * sequential GETs. Only a 404 counts as a miss; any other failure,
   * of the batch or of one probe, is returned.
   */
  private async resolveFile(key: string): Promise<ContentiaResult<{ item: OneDriveItem, extension: string } | null>> {
    const base = this.stripExtension(stripSlashes(key));
    const requests = this.availableExtensions.slice(0, 20).map((ext, i) => ({
      id: String(i),
      method: 'GET' as const,
      url: this.driveRootPathUrl(`${base}.${ext}`),
    }));
    const batchResult = await this.dataSource.batch(requests);
    if (Result.isFailure(batchResult)) return Result.fail(batchResult.failure);
    const responses = batchResult.success;
    for (const r of responses) {
      if (r.status === 404 || (r.status >= 200 && r.status < 300)) continue;
      return Result.fail(errorForBatchResponse(r, `${base}.${this.availableExtensions[Number(r.id)] ?? '?'}`));
    }
    for (const r of responses) {
      if (r.status >= 200 && r.status < 300) {
        const ext = this.availableExtensions[Number(r.id)];
        if (ext) return Result.succeed({ item: r.body as OneDriveItem, extension: ext });
      }
    }
    return Result.succeed(null);
  }

  /** Path-addressed URL used inside a `$batch` sub-request, in the data source's drive. */
  private driveRootPathUrl(relativePath: string): string {
    return this.dataSource.itemUrl(this.absolutePath(relativePath));
  }

  /**
   * Make sure the folder at the absolute drive path exists, creating any
   * missing folder above it first. Costs one GET when it already exists.
   */
  private ensureFolder(absolute: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      if (absolute === '') return;
      const item = yield* liftResult(this.dataSource.getItem(absolute));
      if (item) {
        if (!item.folder) {
          return yield* Effect.fail(new BadRequestError(`OneDrive item is a file, not a folder: ${absolute}`));
        }
        return;
      }
      const { parent, name } = splitPath(absolute);
      yield* this.ensureFolder(parent);
      const created = yield* Effect.result(liftResult(this.dataSource.createFolder(parent, name)));
      // Another writer creating it first is fine: folder creation is idempotent here.
      if (Result.isFailure(created) && !(created.failure instanceof EntryAlreadyExistsError)) {
        return yield* Effect.fail(created.failure);
      }
    });
  }

  private ensureParentFolder(key: string): Effect.Effect<void, ContentiaError> {
    return this.ensureFolder(splitPath(this.absolutePath(this.stripExtension(key))).parent);
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`OneDrive item not found: ${key}`));
        }
        const downloadUrl = resolved.item['@microsoft.graph.downloadUrl'];
        if (!downloadUrl) {
          return yield* Effect.fail(new InternalError(`OneDrive item is missing @microsoft.graph.downloadUrl: ${key}`));
        }
        const text = yield* liftResult(this.dataSource.getContent(downloadUrl));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: text,
        });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: resolved.item.createdDateTime ?? new Date(0).toISOString(),
          updatedAt: resolved.item.lastModifiedDateTime ?? new Date(0).toISOString(),
          content,
          metadata: { extension: resolved.extension, revisionId: resolved.item.eTag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const path = this.absolutePath(key);
        const item = yield* liftResult(this.dataSource.getItem(path));
        if (!item || !item.folder) {
          return yield* Effect.fail(new NotFoundError(`OneDrive folder not found: ${key || '<root>'}`));
        }
        return {
          type: 'folder',
          key: stripSlashes(key),
          createdAt: item.createdDateTime ?? new Date(0).toISOString(),
          updatedAt: item.lastModifiedDateTime ?? new Date(0).toISOString(),
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.resolveFile(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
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
        const fullKey = `${this.stripExtension(create.key)}.${extension}`;
        yield* this.ensureParentFolder(create.key);
        // `conflictBehavior=fail` makes Graph refuse the PUT with 409 when a
        // file of this name exists, so a writer that took the name since the
        // probe makes this one fail. The name carries the extension, so a
        // racing create under another extension is only caught by the probe.
        yield* liftResult(this.dataSource.putContent(
          this.absolutePath(fullKey),
          serialized,
          { contentType: contentTypeFor(extension), conflictBehavior: 'fail' },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`OneDrive item not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.item.eTag) {
          return yield* Effect.fail(
            new VersionMismatchError(`OneDrive item ${update.key} is at ${existing.item.eTag ?? '?'}, not ${expected}`),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          const fullKey = `${this.stripExtension(update.key)}.${existing.extension}`;
          // Graph documents no precondition on this PUT (If-Match is documented for
          // createUploadSession, where it is checked when the session opens), so a
          // write landing between the check above and this PUT goes unseen.
          yield* liftResult(this.dataSource.putContent(
            this.absolutePath(fullKey),
            serialized,
            { contentType: contentTypeFor(existing.extension), conflictBehavior: 'replace' },
          ));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(create.key));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const fullKey = `${this.stripExtension(create.key)}.${extension}`;
        if (!existing) yield* this.ensureParentFolder(create.key);
        yield* liftResult(this.dataSource.putContent(
          this.absolutePath(fullKey),
          serialized,
          { contentType: contentTypeFor(extension), conflictBehavior: 'replace' },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        // Creates any missing folder above `k` too; an existing one is fine.
        yield* this.ensureFolder(this.absolutePath(k));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const cleanKeys = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        const skipped0 = keys.length - cleanKeys.length;
        if (cleanKeys.length === 0) {
          for (let i = 0; i < skipped0; i++) {
            yield* emit.recoverableError(new BadRequestError('Refusing to delete empty key'));
          }
          return { removed: 0, skipped: skipped0 };
        }

        // ── Round-trip 1: resolve every key to its (item, extension), or probe
        // for a folder facet when resolveFile returns null. A failed probe
        // fails the call rather than reading as "missing".
        const resolved: Array<
          | { key: string, kind: 'file', item: OneDriveItem, extension: string }
          | { key: string, kind: 'folder', item: OneDriveItem }
          | { key: string, kind: 'non-empty-folder' }
          | { key: string, kind: 'missing' }
        > = [];
        for (const k of cleanKeys) {
          const r = yield* liftResult(this.resolveFile(k));
          if (r) {
            resolved.push({ key: k, kind: 'file', item: r.item, extension: r.extension });
            continue;
          }
          // Probe for a folder item (no extension).
          const item = yield* liftResult(this.dataSource.getItem(this.absolutePath(k)));
          if (!item?.folder) {
            resolved.push({ key: k, kind: 'missing' });
          } else if ((item.folder.childCount ?? 0) > 0) {
            resolved.push({ key: k, kind: 'non-empty-folder' });
          } else {
            resolved.push({ key: k, kind: 'folder', item });
          }
        }

        const fileFound = resolved.filter(r => r.kind === 'file') as Array<
          { key: string, kind: 'file', item: OneDriveItem, extension: string }
        >;
        const folderFound = resolved.filter(r => r.kind === 'folder') as Array<
          { key: string, kind: 'folder', item: OneDriveItem }
        >;
        const nonEmptyFolders = resolved.filter(r => r.kind === 'non-empty-folder');
        const missing = resolved.filter(r => r.kind === 'missing');

        // ── Round-trip 2: ONE $batch with N DELETE sub-requests for files,
        // each with its own status/body in the responses[] array.
        let removed = 0;
        let extraSkipped = 0;
        if (fileFound.length > 0) {
          // Graph caps $batch at 20; chunk if needed.
          for (let i = 0; i < fileFound.length; i += 20) {
            const chunk = fileFound.slice(i, i + 20);
            const requests = chunk.map((f, j) => ({
              id: String(j),
              method: 'DELETE' as const,
              url: this.driveRootPathUrl(`${this.stripExtension(f.key)}.${f.extension}`),
            }));
            const batchResult = yield* liftResult(this.dataSource.batch(requests));
            for (let j = 0; j < chunk.length; j += 1) {
              const sub = batchResult.find(r => r.id === String(j));
              const f = chunk[j]!;
              if (sub && (sub.status === 204 || sub.status === 200 || sub.status === 404)) {
                // 404 is treated as success — already gone.
                yield* emit.data(f.key);
                removed += 1;
              } else {
                yield* emit.recoverableError(
                  sub
                    ? errorForBatchResponse(sub, f.key)
                    : new InternalError(`Graph $batch returned no response for DELETE ${f.key}`),
                );
                extraSkipped += 1;
              }
            }
          }
        }

        // ── Folder deletes via $batch (empty folders only).
        if (folderFound.length > 0) {
          for (let i = 0; i < folderFound.length; i += 20) {
            const chunk = folderFound.slice(i, i + 20);
            const requests = chunk.map((f, j) => ({
              id: String(j),
              method: 'DELETE' as const,
              url: this.driveRootPathUrl(f.key),
            }));
            const batchResult = yield* liftResult(this.dataSource.batch(requests));
            for (let j = 0; j < chunk.length; j += 1) {
              const sub = batchResult.find(r => r.id === String(j));
              const f = chunk[j]!;
              if (sub && (sub.status === 204 || sub.status === 200 || sub.status === 404)) {
                yield* emit.data(f.key);
                removed += 1;
              } else {
                yield* emit.recoverableError(
                  sub
                    ? errorForBatchResponse(sub, f.key)
                    : new InternalError(`Graph $batch returned no response for DELETE ${f.key}`),
                );
                extraSkipped += 1;
              }
            }
          }
        }

        for (const f of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${f.key}"`));
        }
        for (const m of missing) {
          yield* emit.recoverableError(new NotFoundError(`OneDrive item not found: ${m.key}`));
        }
        return {
          removed,
          skipped: skipped0 + missing.length + nonEmptyFolders.length + extraSkipped,
        };
      })
    );
  }

  listAtomSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<AtomSummary, ListAtomsDone> {
    return ContentiaStream.make<AtomSummary, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, missingFolder, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, missingFolder, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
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

  /**
   * One `/children` listing per folder level — OneDrive's listing is
   * server-side hierarchical. Graph answers 404 for a missing folder; that
   * comes back as `missingFolder` with an empty listing.
   */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, missingFolder?: NotFoundError, aggregateTotal: number },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const k = stripSlashes(folderKey);
      const top = yield* Effect.result(this.listFolderLevel(k));
      if (Result.isFailure(top)) {
        if (top.failure instanceof NotFoundError) {
          return { summaries: [], missingFolder: top.failure, aggregateTotal: 0 };
        }
        return yield* Effect.fail(top.failure);
      }
      const all = yield* collectAtomSummariesWithDepth(
        k,
        key => (key === k ? Effect.succeed([...top.success]) : this.listFolderLevel(key)),
        options.depth,
      );
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const path = this.absolutePath(folderKey);
      const items = yield* liftResult(this.dataSource.listChildren(path));

      const callerPrefix = stripSlashes(folderKey) === '' ? '' : `${stripSlashes(folderKey)}/`;
      const summaries: AtomSummary[] = items.map(item => {
        if (item.folder) {
          return { type: 'folder-summary', key: callerPrefix + item.name };
        }
        // Strip a known serializer extension from the filename.
        let name = item.name;
        for (const ext of this.availableExtensions) {
          if (name.endsWith(`.${ext}`)) {
            name = name.slice(0, -(ext.length + 1));
            break;
          }
        }
        return { type: 'object-summary', key: callerPrefix + name };
      });

      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one OneDrive file; the extension is preserved as the file extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over Graph /children listings, read to the last @odata.nextLink.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject uploads with conflictBehavior=fail, which Graph refuses when a file of that '
          + 'name exists; the name carries the extension, so with more than one registered extension a racing '
          + 'create under another one is only caught by the probe before it. updateObject compares '
          + 'metadata.revisionId with the eTag it reads, then uploads: Graph documents no precondition on the '
          + "upload. removeAtoms reads a folder's childCount, then deletes it, and Graph deletes a folder with "
          + 'its contents.',
        ifAbsent: this.availableExtensions.length === 1 ? 'enforced' : 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}

/** Best-effort Content-Type for the few text serializer formats. */
const contentTypeFor = (extension: string): string => {
  const map: Record<string, string> = {
    json: 'application/json',
    md: 'text/markdown',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    txt: 'text/plain',
    html: 'text/html',
    xml: 'application/xml',
  };
  return map[extension] ?? 'application/octet-stream';
};
