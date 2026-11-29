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
  pathCombine,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import { VercelBlobDataSource, type VercelBlobListEntry } from './vercel-blob-datasource.js';

export interface VercelBlobStorageRepositoryOptions {
  /** Pre-configured data source — owns auth and the `fetch` implementation. */
  readonly dataSource: VercelBlobDataSource;
  /** Optional key prefix scoping every operation under a virtual subfolder. */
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

/** Entries per list call; the API's maximum. */
const LIST_PAGE_SIZE = 1000;

/** A resolved object: its pathname, extension, blob URL, ETag and upload time. */
interface ResolvedKey {
  readonly pathname: string;
  readonly extension: string;
  readonly url: string;
  readonly etag?: string;
  readonly uploadedAt: string;
}

/**
 * A {@link StorageRepository} backed by [Vercel Blob](https://vercel.com/docs/storage/vercel-blob).
 *
 * Vercel Blob is a hosted blob store — path-flat like S3, with two quirks
 * that shape the implementation:
 *
 *   - **No native delete-by-pathname.** Deletes go through `POST /delete`
 *     with the *URL* in the body, not the pathname. The repository therefore
 *     resolves keys → URLs via `list({prefix})`, then ships every URL in
 *     **one** `POST /delete` body, so `removeAtoms(N)` makes a single
 *     delete request regardless of N.
 *   - **No delimiter parameter on list.** Unlike S3's `ListObjectsV2`
 *     `Delimiter: '/'`, Vercel Blob's list always returns deep-nested
 *     results. Subfolder grouping is reconstructed client-side from the
 *     pathname segment after the prefix.
 *
 * `x-add-random-suffix: 0` is sent on every upload — Contentia owns the key,
 * and a random suffix would break overwrite. Creates send
 * `x-allow-overwrite: 0`, so a concurrent create can't replace a blob;
 * updates send `1`, or `x-if-match` with the ETag of the revision they were
 * given. Empty folders use `.keep` placeholders, same as the S3/R2
 * implementations.
 */
export class VercelBlobStorageRepository extends StorageRepository {
  private readonly dataSource: VercelBlobDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly basePath: string;
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: VercelBlobStorageRepositoryOptions) {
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

  // ───────────────────── path / key plumbing ─────────────────────

  private fullPath(relativeKey: string): string {
    const base = this.basePath;
    const k = stripSlashes(relativeKey);
    return base === '' ? k : k === '' ? base : `${base}/${k}`;
  }

  private relativePath(fullKey: string): string {
    const base = this.basePath;
    if (base === '') return fullKey;
    if (fullKey === base) return '';
    return fullKey.startsWith(`${base}/`) ? fullKey.slice(base.length + 1) : fullKey;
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

  // ─────────────── extension-free key resolution ───────────────

  /**
   * Find the live `pathname` (with extension), blob URL and ETag for an
   * extension-free key: `list({prefix: key.})`, paged through `cursor` until
   * a pathname `<key>.<registered extension>` turns up. Vercel returns the
   * URL inline, so no second HEAD is needed. A failed listing fails the
   * probe: it is not a missing key.
   */
  private resolveKey(key: string): Effect.Effect<ResolvedKey | null, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const base = this.stripExtension(stripSlashes(key));
      const fullPrefix = this.fullPath(base) + '.';
      let cursor: string | undefined;
      do {
        const page = yield* liftResult(this.dataSource.list({ prefix: fullPrefix, cursor, limit: LIST_PAGE_SIZE }));
        for (const entry of page.blobs) {
          const tail = entry.pathname.slice(fullPrefix.length);
          if (tail.includes('/')) continue; // entry is in a subfolder, not the key itself
          if (this.availableExtensions.includes(tail)) {
            return {
              pathname: entry.pathname,
              extension: tail,
              url: entry.url,
              etag: entry.etag,
              uploadedAt: entry.uploadedAt,
            };
          }
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return null;
    });
  }

  /** Up to `limit` entries under `<key>/`. */
  private listUnder(key: string, limit: number): Effect.Effect<VercelBlobListEntry[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const fullPrefix = this.fullPath(key);
      const search = fullPrefix === '' ? '' : `${fullPrefix}/`;
      const page = yield* liftResult(this.dataSource.list({ prefix: search, limit }));
      return page.blobs;
    });
  }

  /**
   * Resolve one `removeAtoms` key to the URL to delete: the object's blob, or
   * the `.keep` of an empty folder. A folder holding anything besides its
   * `.keep` is refused with a `ForbiddenError`; a key that is neither fails
   * with `NotFoundError`.
   */
  private urlToRemove(key: string): Effect.Effect<string, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* this.resolveKey(key);
      if (resolved) return resolved.url;
      const entries = yield* this.listUnder(key, 2);
      const placeholder = this.fullPath(pathCombine(key, '.keep'));
      if (entries.some(entry => entry.pathname !== placeholder)) {
        return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
      }
      const keep = entries[0];
      if (!keep) return yield* Effect.fail(new NotFoundError(`Vercel Blob object not found: ${key}`));
      return keep.url;
    });
  }

  // ─────────────────────── contract methods ───────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* this.resolveKey(key);
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`Vercel Blob object not found: ${key}`));
        }
        const body = yield* liftResult(this.dataSource.fetchByUrl(resolved.url));
        if (!body) {
          return yield* Effect.fail(new NotFoundError(`Vercel Blob URL gone: ${key}`));
        }
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: body.body,
        });
        const callerKey = this.stripExtension(this.relativePath(resolved.pathname));
        return {
          type: 'object',
          key: callerKey,
          // Vercel keeps one upload time per blob, and an overwrite moves it.
          createdAt: resolved.uploadedAt,
          updatedAt: resolved.uploadedAt,
          content,
          // The blob URL stays the same across overwrites; the ETag doesn't.
          metadata: { extension: resolved.extension, revisionId: resolved.etag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const exists = (yield* this.listUnder(key, 1)).length > 0;
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`Vercel Blob folder not found: ${key || '<root>'}`));
        }
        const now = new Date().toISOString();
        return {
          type: 'folder',
          key,
          createdAt: now,
          updatedAt: now,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const isFile = (yield* this.resolveKey(key)) !== null;
        if (isFile) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* this.resolveKey(create.key);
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
        const path = `${this.fullPath(this.stripExtension(create.key))}.${extension}`;
        yield* liftResult(
          this.dataSource.put(path, serialized, { contentType: contentTypeFor(extension), allowOverwrite: false }),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * Overwrites the object's blob. Given a `metadata.revisionId` (the blob's
   * ETag), the upload sends it as `x-if-match`, so the Blob API replaces the
   * blob only if it is still that version and the update fails with
   * `VersionMismatchError` otherwise. Without one the overwrite is
   * unconditional.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* this.resolveKey(update.key);
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`Vercel Blob object not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        // Spares the upload when the listing already shows a newer version; the
        // `x-if-match` below is what holds against a write after this check.
        if (expected !== undefined && resolved.etag !== undefined && expected !== resolved.etag) {
          return yield* Effect.fail(
            new VersionMismatchError(`Vercel Blob "${update.key}" changed since revision ${expected}`),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: resolved.extension,
            content: update.content,
          });
          yield* liftResult(
            this.dataSource.put(resolved.pathname, serialized, {
              contentType: contentTypeFor(resolved.extension),
              ...(expected === undefined ? { allowOverwrite: true } : { ifMatch: expected }),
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
        const existing = yield* this.resolveKey(create.key);
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const path = existing
          ? existing.pathname
          : `${this.fullPath(this.stripExtension(create.key))}.${extension}`;
        yield* liftResult(
          this.dataSource.put(path, serialized, { contentType: contentTypeFor(extension), allowOverwrite: true }),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        // Vercel Blob is path-flat; an empty folder is implied by a `.keep` placeholder.
        const path = this.fullPath(pathCombine(folderCreate.key, '.keep'));
        yield* liftResult(this.dataSource.put(path, '', { contentType: 'text/plain', allowOverwrite: true }));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /**
   * Resolve every key to a URL (an object's blob, or an empty folder's
   * `.keep`), then delete them all in one `POST /delete`. A missing key, a
   * non-empty folder and a failed lookup are each a recoverable error and a
   * skip; if the delete request fails, every key in it is.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const found: Array<{ key: string, url: string }> = [];
        let skipped = 0;
        for (const key of keys) {
          const url = yield* Effect.result(this.urlToRemove(key));
          if (Result.isSuccess(url)) {
            found.push({ key: stripSlashes(key), url: url.success });
          } else {
            yield* emit.recoverableError(url.failure);
            skipped += 1;
          }
        }

        // Single POST /delete with every URL — one round-trip regardless of N.
        if (found.length > 0) {
          const deleted = yield* Effect.result(liftResult(this.dataSource.deleteByUrls(found.map(f => f.url))));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            return { removed: 0, skipped: skipped + found.length };
          }
        }

        for (const f of found) yield* emit.data(f.key);
        return { removed: found.length, skipped };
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
   * Vercel Blob has no `delimiter` query param, so subfolder grouping is
   * reconstructed here: list every entry under `folderKey/`, then partition
   * the relative tail by whether it contains another `/` (→ folder) or not
   * (→ file).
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
      const fullPrefix = this.fullPath(folderKey);
      const search = fullPrefix === '' ? '' : `${fullPrefix}/`;

      const allEntries: VercelBlobListEntry[] = [];
      let cursor: string | undefined;
      do {
        const page = yield* liftResult(this.dataSource.list({ prefix: search, cursor, limit: LIST_PAGE_SIZE }));
        allEntries.push(...page.blobs);
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);

      const seenFiles = new Set<string>();
      const seenFolders = new Set<string>();

      for (const entry of allEntries) {
        const tail = entry.pathname.startsWith(search) ? entry.pathname.slice(search.length) : entry.pathname;
        if (tail === '') continue;
        const slash = tail.indexOf('/');
        if (slash === -1) {
          // Direct file at this level — strip any registered extension.
          let key = tail;
          for (const ext of this.availableExtensions) {
            if (key.endsWith(`.${ext}`)) {
              key = key.slice(0, -(ext.length + 1));
              break;
            }
          }
          seenFiles.add(key);
        } else {
          seenFolders.add(tail.slice(0, slash));
        }
      }

      const callerPrefix = folderKey === '' ? '' : `${folderKey}/`;
      const files: AtomSummary[] = [...seenFiles].map(k => ({
        type: 'object-summary',
        key: callerPrefix + k,
      }));
      const folders: AtomSummary[] = [...seenFolders].map(k => ({
        type: 'folder-summary',
        key: callerPrefix + k,
      }));

      const merged: AtomSummary[] = [...files, ...folders]
        .filter(s => !this.isIgnored(s.key));
      return merged;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a Vercel Blob pathname using any registered serializer extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'Listings follow the list cursor to the end, then slice offset/page in memory; no cursor pagination.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject uploads with `x-allow-overwrite: 0`, so the Blob API refuses a pathname that '
          + 'exists. With more than one registered extension a racing create can still write the same key under '
          + 'another extension, a different pathname. updateObject with a revisionId uploads with `x-if-match` '
          + 'set to that ETag. removeAtoms lists a folder, then deletes its `.keep`.',
        ifAbsent: this.availableExtensions.length === 1 ? 'enforced' : 'best-effort',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}

/** Best-effort Content-Type for the small set of text serializer formats. */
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
