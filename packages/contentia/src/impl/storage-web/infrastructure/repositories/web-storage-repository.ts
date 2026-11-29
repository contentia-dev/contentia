import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  IllegalStateException,
  InvalidData,
  NotFoundError,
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
} from 'contentia/storage';

import { type WebStorageProvider } from '../datasources/web-storage-datasource.js';
import { WebStorageDataSource } from '../datasources/web-storage-datasource.js';

/**
 * Constructor options for {@link WebStorageRepository}.
 *
 * ### Security & data integrity
 *
 * The Web `Storage` API (`localStorage`/`sessionStorage`) is **world-readable to any
 * script running on the same origin** — it is not a secret store, has no access
 * control of its own, and every write it accepts is inherently unauthenticated
 * (there is no server in the loop to check who's writing). Never store credentials,
 * API keys, or other secrets in a `WebStorageRepository`. Authorization for
 * client-writable content belongs on a server proxy path (e.g.
 * `contentia/storage/jsonapi-proxy`), not in this repository.
 */
export interface WebStorageRepositoryOptions {
  /**
   * Any object implementing the Web `Storage` interface (`getItem`, `setItem`,
   * `removeItem`, `key`, `length`, `clear`) — `localStorage`, `sessionStorage`, or
   * an in-memory shim for testing/SSR.
   *
   * When omitted, `globalThis.localStorage` is resolved **lazily**, on the first
   * operation that needs it — never at construction or import time — so this
   * repository can be constructed (though not yet *used*) during SSR.
   */
  storage?: Storage;
  serializerRegistry: StorageSerializerRegistry;
  /** Extension used for newly created objects when no other extension is determined. */
  defaultExtension: string;
  /**
   * Prefix every physical Web Storage key is namespaced under
   * (`${namespace}:${key}`), so a `WebStorageRepository` never reads, lists,
   * overwrites, or deletes a key belonging to a different namespace or to
   * unrelated data already present in the same `Storage`.
   *
   * @default 'contentia'
   */
  namespace?: string;
  /** Same default-exclusions convention as the other storage repositories. */
  ignoreList?: string[];
  determineExtension?: DetermineExtension;
}

const DEFAULT_NAMESPACE = 'contentia';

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

const NO_STORAGE_MESSAGE = 'WebStorageRepository: no `storage` option was provided and '
  + '`globalThis.localStorage` is unavailable (this is expected during SSR — the module import '
  + 'itself never touches it). Pass an explicit Web Storage-compatible object such as '
  + '`localStorage`, `sessionStorage`, or an in-memory shim, or only exercise this repository '
  + 'once running on the client.';

/**
 * `WebStorageRepository` implements the `StorageRepository` contract against an
 * **injectable** Web `Storage` object (`localStorage`, `sessionStorage`, or a
 * shim), so Contentia content can be read **and written** directly in the browser
 * with no server involved.
 *
 * Web Storage is a flat key-value store, so this repository simulates a
 * hierarchical file system the same way `R2StorageRepository` does for
 * Cloudflare R2:
 * - Folders are represented by key prefixes (derived, not physically stored).
 * - Empty folders are represented by `.keep` marker entries.
 * - Every physical key is namespaced (`${namespace}:${key}`) so distinct
 *   repositories can share one `Storage` without colliding.
 *
 * The default backing store (`globalThis.localStorage`) is resolved lazily, on
 * first use — never at import or construction time — so this module and an
 * unused repository instance are safe to include in isomorphic/SSR bundles.
 *
 * `metadata.revisionId` is a hash of the stored entry. Every write precondition
 * is checked and applied in one synchronous step, so writers on the same page
 * cannot interleave; other tabs and windows of the same origin can, because
 * `localStorage` has no locking across them.
 *
 * See {@link WebStorageRepositoryOptions} for the security note on Web Storage
 * not being a secret store.
 */
export class WebStorageRepository extends StorageRepository {
  private readonly isIgnored: IgnoreMatcher;
  private readonly dataSource: WebStorageDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly determineExtension: DetermineExtension;
  private resolvedDefaultStorage: Storage | undefined;

  constructor(options: WebStorageRepositoryOptions) {
    super();
    const {
      storage,
      serializerRegistry,
      defaultExtension,
      namespace = DEFAULT_NAMESPACE,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultExtension.startsWith('.') ? defaultExtension.slice(1) : defaultExtension;
    this.determineExtension = determineExtension;

    const provider: WebStorageProvider = storage
      ? () => storage
      : () => this.resolveDefaultStorage();

    const availableExtensions = Object.keys(this.serializerRegistry);
    this.dataSource = new WebStorageDataSource(provider, namespace, availableExtensions);
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  /**
   * Resolves `globalThis.localStorage` on first use only. Throws a typed
   * {@link IllegalStateException} — never a raw `ReferenceError`/`undefined`
   * access — when no global `localStorage` exists (SSR with no `storage`
   * option supplied). Callers always reach this through a datasource method
   * that wraps its body in try/catch, so the throw becomes a typed
   * `ContentiaResult` failure rather than a defect crossing the `ContentiaTask` boundary.
   */
  private resolveDefaultStorage(): Storage {
    if (this.resolvedDefaultStorage) return this.resolvedDefaultStorage;
    const globalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    if (!globalStorage) throw new IllegalStateException(NO_STORAGE_MESSAGE);
    this.resolvedDefaultStorage = globalStorage;
    return globalStorage;
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.dataSource.getFolderMeta(key));
        return {
          type: 'folder',
          key,
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
        } satisfies Folder;
      })
    );
  }

  /**
   * Probes `getObject` first; only a `NotFoundError` triggers the folder
   * fallback. Any other failure (e.g. `IllegalStateException` from a missing
   * default `Storage` during SSR) propagates as-is rather than being masked by
   * a swallowed boolean check.
   */
  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const objectResult = yield* Effect.result(ContentiaTask.runValueForwarding(this.getObject(key), emit));
        if (Result.isSuccess(objectResult)) return objectResult.success;
        if (!(objectResult.failure instanceof NotFoundError)) {
          return yield* Effect.fail(objectResult.failure);
        }
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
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
            liftResult(this.dataSource.getObjectMeta(key)),
            liftResult(this.dataSource.getObjectContents(key)),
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
          key: contents.key,
          createdAt: meta.createdAt.toISOString(),
          updatedAt: meta.updatedAt.toISOString(),
          content,
          metadata: { extension: ext, revisionId: contents.revision },
        } satisfies StorageObject;
      })
    );
  }

  /**
   * With `metadata.revisionId`, fails with `VersionMismatchError` when the
   * stored entry's revision differs; the check and the write are one
   * synchronous step. Without one, the write is unconditional.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const meta = yield* liftResult(this.dataSource.getObjectMeta(update.key));
        const ext = meta.extension;
        const stringified = update.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: ext,
            content: update.content,
          })
          : undefined;
        yield* liftResult(this.dataSource.update(update.key, ext, stringified, update.metadata?.revisionId));
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  /** Checks every registered extension and writes in one synchronous step. */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existingExt = yield* Effect.promise(() => this.dataSource.findExistingObjectExtension(create.key));
        if (existingExt) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existingExt}`,
            ),
          );
        }
        const ext = this.resolveExtension(create.key, create.metadata);
        const stringified = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension: ext,
          content: create.content,
        });
        yield* liftResult(this.dataSource.createIfAbsent(create.key, stringified, ext));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existingExt = yield* Effect.promise(() => this.dataSource.findExistingObjectExtension(create.key));
        const ext = existingExt ?? this.resolveExtension(create.key, create.metadata);
        const stringified = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension: ext,
            content: create.content,
          })
          : '';
        yield* liftResult(this.dataSource.createOrUpdate(create.key, stringified, ext));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(
          this.dataSource.createOrUpdate(pathCombine(folderCreate.key, '.keep'), '', ''),
        );
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /** Removes objects and empty folders; a folder with anything but its `.keep` marker in it is refused. */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const results = yield* Effect.promise(async () => {
          const out: ContentiaResult<string>[] = [];
          for await (const r of this.dataSource.deleteAtoms(keys)) out.push(r);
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
   * Recursively collect Web Storage entries under `folderKey` up to
   * `maxRelativeDepth` levels below the starting folder. Mirrors the
   * `R2StorageRepository`/`FileSystemStorageRepository` contract: a `NotFoundError`
   * from the root-level listing surfaces as `missingFolder` rather than silently
   * returning an empty array.
   */
  private async collectEntriesRecursively(
    folderKey: string,
    maxRelativeDepth: number,
    currentRelativeDepth: number = 1,
  ): Promise<{ entries: Array<{ key: string, type: string }>, missingFolder?: ContentiaError }> {
    const result = await this.dataSource.listDirectory(folderKey);
    if (Result.isFailure(result)) {
      if (currentRelativeDepth === 1) return { entries: [], missingFolder: result.failure };
      return { entries: [] };
    }
    const entries: Array<{ key: string, type: string }> = [];
    for (const entry of result.success) {
      entries.push(entry);
      if (entry.type === 'dir' && currentRelativeDepth < maxRelativeDepth) {
        const child = await this.collectEntriesRecursively(entry.key, maxRelativeDepth, currentRelativeDepth + 1);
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
        this.collectEntriesRecursively(folderKey, options.depth)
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

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, { metadata, defaultExtension: this.defaultFileExtension });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-08-04'),
      fileExtensions: {
        supported: true,
        description: 'Supported file types depend on the serializers provided to this repository.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over key-prefix listings; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Each precondition is checked and its write applied in one synchronous step, so '
          + 'writers on the same page cannot interleave. Other tabs and windows of the same origin share '
          + 'localStorage with no locking, so their writes can land between the check and the write.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
