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
  pathCombine,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { B2DataSource, B2FileVersion, B2FileVersionsPage } from './b2-datasource.js';

/** Entries per `b2_list_file_names` / `b2_list_file_versions` call: one Class C transaction each. */
const LIST_PAGE_SIZE = 1000;

/** A folder entry from a delimited listing. */
const isFolderEntry = (file: B2FileVersion): boolean => file.action === 'folder' || file.fileName.endsWith('/');

export interface B2StorageRepositoryOptions {
  readonly dataSource: B2DataSource;
  /** Optional path prefix scoping every operation under a subfolder. */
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

/**
 * A {@link StorageRepository} backed by Backblaze B2 via the native API.
 *
 * Five wire-format traits distinguish this backend:
 *
 *  - **Two-phase upload**: every `createObject` / `updateObject` first
 *    acquires an upload URL (`b2_get_upload_url`), then uploads to *that*
 *    URL with a per-upload auth token. Different endpoint, different
 *    token, different lifecycle.
 *
 *  - **File versioning**: every upload creates a new file version. The
 *    repository's read path uses the latest version (the most recent
 *    upload for that file name). `removeAtoms` lists every version with
 *    `b2_list_file_versions` and deletes each `(fileName, fileId)` tuple,
 *    so an older version never resurfaces as the current one.
 *
 *  - **Mandatory SHA-1 verification**: every upload includes a
 *    `X-Bz-Content-Sha1` header. B2 rejects mismatches at the storage
 *    layer. The data source computes the hash via Web Crypto before
 *    each PUT.
 *
 *  - **Bare `Authorization: <token>`** header — no `Bearer`, no
 *    `Token`. Pay attention if you're routing through a reverse proxy
 *    that "normalises" auth headers.
 *
 *  - **POST-for-everything** — even list and delete operations use
 *    POST with a JSON body.
 *
 * Empty folders use `.keep` placeholders (S3/R2/Vercel Blob convention).
 * B2 has no bulk-delete endpoint, so `removeAtoms` deletes version by
 * version and is not atomic.
 */
export class B2StorageRepository extends StorageRepository {
  private readonly dataSource: B2DataSource;
  private readonly basePath: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: B2StorageRepositoryOptions) {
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

  // ───────────────────────── path plumbing ─────────────────────────

  private absolutePath(key: string): string {
    const k = stripSlashes(key);
    if (this.basePath === '') return k;
    if (k === '') return this.basePath;
    return `${this.basePath}/${k}`;
  }

  private relativisePath(fileName: string): string {
    if (this.basePath === '') return fileName;
    if (fileName === this.basePath) return '';
    return fileName.startsWith(`${this.basePath}/`) ? fileName.slice(this.basePath.length + 1) : fileName;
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
   * Resolve an extension-free key to its latest B2 file version: a
   * `b2_list_file_names` with `prefix = <key>.` and `delimiter = '/'`,
   * paged until a name `<key>.<registered extension>` turns up. Folders
   * such as `<key>.v2/` come back as single entries and are skipped. A
   * failed listing fails the probe: it is not a missing key.
   */
  private resolveFile(
    key: string,
  ): Effect.Effect<{ file: B2FileVersion & { fileId: string }, extension: string } | null, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const base = this.stripExtension(stripSlashes(key));
      const absoluteBase = this.absolutePath(base);
      let startFileName: string | undefined;
      do {
        const page = yield* liftResult(this.dataSource.listFileNames({
          prefix: `${absoluteBase}.`,
          delimiter: '/',
          maxFileCount: LIST_PAGE_SIZE,
          startFileName,
        }));
        for (const file of page.files) {
          if (isFolderEntry(file) || file.fileId === null) continue;
          const tail = file.fileName.slice(absoluteBase.length + 1);
          if (this.availableExtensions.includes(tail)) {
            return { file: { ...file, fileId: file.fileId }, extension: tail };
          }
        }
        startFileName = page.nextFileName ?? undefined;
      } while (startFileName !== undefined);
      return null;
    });
  }

  /**
   * Every file name under `prefix`, following `nextFileName` to the last
   * page. With a `delimiter`, subfolders come back as folder entries.
   */
  private listAllFileNames(prefix: string, delimiter?: string): Effect.Effect<B2FileVersion[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const files: B2FileVersion[] = [];
      let startFileName: string | undefined;
      do {
        const page = yield* liftResult(this.dataSource.listFileNames({
          prefix,
          delimiter,
          maxFileCount: LIST_PAGE_SIZE,
          startFileName,
        }));
        files.push(...page.files);
        startFileName = page.nextFileName ?? undefined;
      } while (startFileName !== undefined);
      return files;
    });
  }

  /**
   * Delete every version of `fileName`, oldest first, so a failure part-way
   * leaves the current content in place rather than an older one. Versions
   * come from `b2_list_file_versions`, paged by `(nextFileName, nextFileId)`;
   * listing stops at the first page that moves past `fileName`. Unfinished
   * large files (`action: 'start'`) are left alone. A version that is
   * already gone counts as deleted; a name with no versions left fails with
   * `NotFoundError`.
   */
  private deleteAllVersions(fileName: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const versions: Array<{ fileId: string }> = [];
      let startFileName: string | undefined = fileName;
      let startFileId: string | undefined;
      do {
        const page: B2FileVersionsPage = yield* liftResult(this.dataSource.listFileVersions({
          prefix: fileName,
          startFileName,
          startFileId,
          maxFileCount: LIST_PAGE_SIZE,
        }));
        for (const version of page.files) {
          if (version.fileName !== fileName || version.fileId === null) continue;
          if (version.action === 'start' || version.action === 'folder') continue;
          versions.push({ fileId: version.fileId });
        }
        const more: boolean = page.nextFileName === fileName && page.nextFileId !== null;
        startFileName = more ? fileName : undefined;
        startFileId = more ? page.nextFileId ?? undefined : undefined;
      } while (startFileName !== undefined);
      if (versions.length === 0) {
        return yield* Effect.fail(new NotFoundError(`Backblaze B2 file not found: ${this.relativisePath(fileName)}`));
      }

      for (const version of versions.reverse()) {
        const deleted = yield* Effect.result(liftResult(this.dataSource.deleteFileVersion(fileName, version.fileId)));
        if (Result.isFailure(deleted) && !(deleted.failure instanceof NotFoundError)) {
          return yield* Effect.fail(deleted.failure);
        }
      }
    });
  }

  /**
   * Remove one key: every version of its file, or the `.keep` of an empty
   * folder. A folder holding anything besides its `.keep` is refused with
   * a `ForbiddenError`; a key that is neither fails with `NotFoundError`.
   */
  private removeKey(key: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* this.resolveFile(key);
      if (resolved) return yield* this.deleteAllVersions(resolved.file.fileName);

      const folder = this.absolutePath(key);
      const page = yield* liftResult(this.dataSource.listFileNames({ prefix: `${folder}/`, maxFileCount: 2 }));
      const placeholder = `${folder}/.keep`;
      if (page.files.some(file => file.fileName !== placeholder)) {
        return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
      }
      if (page.files.length === 0) {
        return yield* Effect.fail(new NotFoundError(`Backblaze B2 file not found: ${key}`));
      }
      yield* this.deleteAllVersions(placeholder);
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* this.resolveFile(key);
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`Backblaze B2 file not found: ${key}`));
        }
        const text = yield* liftResult(this.dataSource.downloadFile(resolved.file.fileName));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: text,
        });
        const isoTime = new Date(resolved.file.uploadTimestamp).toISOString();
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: isoTime,
          updatedAt: isoTime,
          content,
          // B2's fileId is the canonical version identifier — it changes
          // on every upload.
          metadata: { extension: resolved.extension, revisionId: resolved.file.fileId },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        const prefix = this.absolutePath(k);
        const search = prefix === '' ? '' : `${prefix}/`;
        const result = yield* liftResult(this.dataSource.listFileNames({
          prefix: search,
          maxFileCount: 1,
        }));
        if (result.files.length === 0) {
          return yield* Effect.fail(new NotFoundError(`Backblaze B2 folder not found: ${k || '<root>'}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.resolveFile(key);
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
        const existing = yield* this.resolveFile(create.key);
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
        const fileName = this.absolutePath(fullKey);
        yield* liftResult(this.dataSource.uploadFile(
          fileName,
          serialized,
          contentTypeFor(extension),
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * Uploads a new version of the file. Given a `metadata.revisionId`, the
   * update first checks it against the `fileId` of the latest version and
   * fails with `VersionMismatchError` when they differ. B2 has no conditional
   * upload, so a version uploaded between that check and this upload is
   * replaced as the latest.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.resolveFile(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Backblaze B2 file not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.file.fileId) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `Backblaze B2 file "${update.key}" changed since revision ${expected}; it is now at ${existing.file.fileId}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          // Versioning semantics: new upload creates a new version; older
          // versions remain until explicitly deleted. Listing returns the
          // latest version per fileName, so reads see the new content.
          yield* liftResult(this.dataSource.uploadFile(
            existing.file.fileName,
            serialized,
            contentTypeFor(existing.extension),
          ));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.resolveFile(create.key);
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const fullKey = `${this.stripExtension(create.key)}.${extension}`;
        const fileName = existing?.file.fileName ?? this.absolutePath(fullKey);
        yield* liftResult(this.dataSource.uploadFile(
          fileName,
          serialized,
          contentTypeFor(extension),
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        // B2 has no native folder concept — drop a `.keep` placeholder.
        const placeholderKey = pathCombine(folderCreate.key, '.keep');
        const fileName = this.absolutePath(placeholderKey);
        yield* liftResult(this.dataSource.uploadFile(fileName, '', 'text/plain'));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /**
   * Keys are removed in parallel — Backblaze B2 has no bulk-delete
   * endpoint. Each key deletes every version of its file (or the `.keep`
   * of an empty folder), so it is not atomic. A missing key, a non-empty
   * folder and a failed call are each a recoverable error and a skip.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const cleanKeys = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        const skipped0 = keys.length - cleanKeys.length;
        for (let i = 0; i < skipped0; i++) {
          yield* emit.recoverableError(new BadRequestError('Refusing to delete empty key'));
        }

        const results = yield* Effect.forEach(
          cleanKeys,
          key => Effect.result(this.removeKey(key)).pipe(Effect.map(result => ({ key, result }))),
          { concurrency: 'unbounded' },
        );

        let removed = 0;
        let skipped = skipped0;
        for (const { key, result } of results) {
          if (Result.isSuccess(result)) {
            yield* emit.data(key);
            removed += 1;
          } else {
            yield* emit.recoverableError(result.failure);
            skipped += 1;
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

  /**
   * `b2_list_file_names` with `delimiter='/'` per folder level, for
   * server-side subfolder grouping, paged through `nextFileName`. B2
   * returns subfolders as entries with `action: 'folder'` and a name
   * ending in `/`.
   */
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
      const k = stripSlashes(folderKey);
      const prefix = this.absolutePath(k);
      const search = prefix === '' ? '' : `${prefix}/`;

      const files = yield* this.listAllFileNames(search, '/');

      const seenFiles = new Set<string>();
      const seenFolders = new Set<string>();

      for (const file of files) {
        if (isFolderEntry(file)) {
          const relative = this.relativisePath(file.fileName);
          const folderName = relative.slice(search === '' ? 0 : k.length + 1).replace(/\/+$/, '');
          if (folderName !== '') seenFolders.add(folderName);
          continue;
        }
        const relative = this.relativisePath(file.fileName);
        const tail = relative.startsWith(search === '' ? '' : `${k}/`)
          ? relative.slice(search === '' ? 0 : k.length + 1)
          : relative;
        if (tail === '' || tail.includes('/')) continue;
        let name = tail;
        for (const ext of this.availableExtensions) {
          if (name.endsWith(`.${ext}`)) {
            name = name.slice(0, -(ext.length + 1));
            break;
          }
        }
        seenFiles.add(name);
      }

      const callerPrefix = k === '' ? '' : `${k}/`;
      const summaries: AtomSummary[] = [
        ...[...seenFiles].map(name => ({ type: 'object-summary' as const, key: callerPrefix + name })),
        ...[...seenFolders].map(name => ({ type: 'folder-summary' as const, key: callerPrefix + name })),
      ];
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one B2 file; the extension is preserved in the file name. File versions accumulate per fileName.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'Listings follow `nextFileName` to the last page, then slice offset/page in memory; no cursor pagination.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'The native b2_upload_file call has no conditional upload, so every precondition is checked '
          + 'with a b2_list_file_names call before the upload or delete: createObject looks for the key under '
          + 'every registered extension, updateObject compares the revisionId with the fileId of the latest '
          + 'version, and removeAtoms lists a folder before deleting its `.keep`. A write that lands in between '
          + 'goes undetected.',
        ifAbsent: 'best-effort',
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
