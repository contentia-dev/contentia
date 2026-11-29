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

import { EtcdDataSource, type EtcdKv, prefixRangeEnd, type TxnCompare, type TxnOp } from './etcd-datasource.js';

export interface EtcdStorageRepositoryOptions {
  readonly dataSource: EtcdDataSource;
  /**
   * Optional key prefix scoping every operation. Default `''`. Multiple
   * Contentia instances can share an etcd cluster by passing distinct prefixes
   * (`/contentia/site-a`, `/contentia/site-b`).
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

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const parseStored = (kv: EtcdKv): Effect.Effect<StoredAtom, ContentiaError> =>
  Effect.try({
    try: () => JSON.parse(kv.value) as StoredAtom,
    catch: () => new InternalError(`etcd value at ${kv.key} is not valid JSON`),
  });

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/**
 * The on-wire value stored at each etcd key. JSON-encoded, then base64'd
 * by the data source on its way to the gateway.
 */
interface StoredAtom {
  readonly type: 'file' | 'folder';
  readonly extension?: string;
  readonly content?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * A {@link StorageRepository} backed by an etcd v3 cluster, talking the
 * JSON gRPC gateway over `fetch`. Key layout encodes the type so a folder
 * named `notes` and a file named `notes/anything` never collide:
 *
 *     /<basePath>/d/<full-path>            ← folder marker
 *     /<basePath>/f/<full-path>.<ext>      ← file
 *
 * Three traits shape it:
 *
 *  - **Prefix-scan via `[key, range_end)` pair.** etcd has no `?prefix=`
 *    parameter; instead you compute the smallest key strictly greater
 *    than every key beginning with `prefix` (increment the last byte of
 *    `prefix` — `/` → `0`). The helper {@link prefixRangeEnd} encapsulates
 *    that idiom.
 *
 *  - **Conditional writes via `Txn`.** A create commits only while no file
 *    has the key under any extension, an update with a `revisionId` only
 *    while `mod_revision` still matches it, and a folder delete only while
 *    no key sits under the folder. `removeAtoms(N)` packs the N object
 *    deletes into one `Txn.success` array. etcd transactions are
 *    linearisable.
 *
 *  - **Real MVCC revisions surface as `revisionId`.** Every etcd key
 *    carries `mod_revision` — a monotonic cluster-global revision
 *    incremented on each mutation. The repository plumbs this into
 *    `metadata.revisionId`.
 */
export class EtcdStorageRepository extends StorageRepository {
  private readonly dataSource: EtcdDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly basePath: string;
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: EtcdStorageRepositoryOptions) {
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

  // ───────────────────────── key shaping ─────────────────────────

  private rootPrefix(): string {
    return this.basePath === '' ? '/' : `/${this.basePath}/`;
  }

  private folderKey(key: string): string {
    const k = stripSlashes(key);
    return `${this.rootPrefix()}d/${k}`;
  }

  private filePrefix(key: string): string {
    const k = stripSlashes(this.stripExtension(key));
    return `${this.rootPrefix()}f/${k}`;
  }

  private fileKey(key: string, extension: string): string {
    return `${this.filePrefix(key)}.${extension}`;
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

  /** Compares that hold while no key sits under the folder `k`, as a file or as a folder. */
  private emptyFolderCompares(k: string): TxnCompare[] {
    const filesBelow = `${this.filePrefix(k)}/`;
    const foldersBelow = `${this.folderKey(k)}/`;
    return [
      { target: 'CREATE', key: filesBelow, rangeEnd: prefixRangeEnd(filesBelow), result: 'EQUAL', createRevision: '0' },
      {
        target: 'CREATE',
        key: foldersBelow,
        rangeEnd: prefixRangeEnd(foldersBelow),
        result: 'EQUAL',
        createRevision: '0',
      },
    ];
  }

  /**
   * Resolve an extension-free key to its `(etcd-key, EtcdKv)` pair via a
   * single prefix scan of `/<base>/f/<key>.` — the dot suffix prevents
   * matching `notes/foo` against `notes/foo/bar.md`. `null` means the key
   * doesn't exist; a failed scan is returned as its error.
   */
  private async resolveFile(
    key: string,
  ): Promise<ContentiaResult<{ etcdKey: string, kv: EtcdKv, extension: string } | null>> {
    const prefix = `${this.filePrefix(key)}.`;
    const scanned = await this.dataSource.listPrefix(prefix);
    if (Result.isFailure(scanned)) return Result.fail(scanned.failure);
    for (const kv of scanned.success) {
      // Tail after the prefix must be exactly `<ext>` — no slashes (would
      // mean a deeper subkey, not this key).
      const tail = kv.key.slice(prefix.length);
      if (tail.includes('/')) continue;
      if (this.availableExtensions.includes(tail)) {
        return Result.succeed({ etcdKey: kv.key, kv, extension: tail });
      }
    }
    return Result.succeed(null);
  }

  /**
   * Whether a folder exists: an explicit `/d/<k>` marker, or any file or
   * folder marker below it.
   */
  private async folderExists(k: string): Promise<ContentiaResult<boolean>> {
    const [explicit, files, folders] = await Promise.all([
      this.dataSource.get(this.folderKey(k)),
      this.dataSource.listPrefix(`${this.filePrefix(k)}/`, { limit: 1 }),
      this.dataSource.listPrefix(`${this.folderKey(k)}/`, { limit: 1 }),
    ]);
    if (Result.isFailure(explicit)) return Result.fail(explicit.failure);
    if (Result.isFailure(files)) return Result.fail(files.failure);
    if (Result.isFailure(folders)) return Result.fail(folders.failure);
    return Result.succeed(explicit.success !== null || files.success.length > 0 || folders.success.length > 0);
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`etcd key not found: ${key}`));
        }
        const stored = yield* parseStored(resolved.kv);
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: stored.content ?? '',
        });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: stored.createdAt,
          updatedAt: stored.updatedAt,
          content,
          metadata: { extension: resolved.extension, revisionId: resolved.kv.modRevision },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          // Root: succeed if anything exists under either /f/ or /d/.
          const probe = yield* liftResult(this.dataSource.listPrefix(this.rootPrefix(), { limit: 1 }));
          if (probe.length === 0) {
            return yield* Effect.fail(new NotFoundError('etcd folder not found: <root>'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* liftResult(this.dataSource.get(this.folderKey(k)));
        if (explicit) {
          const stored = yield* parseStored(explicit);
          return {
            type: 'folder',
            key: k,
            createdAt: stored.createdAt,
            updatedAt: stored.updatedAt,
          } satisfies Folder;
        }
        // Implicit folder — anything below it under `/f/<k>/` or `/d/<k>/`?
        if (yield* liftResult(this.folderExists(k))) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`etcd folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.resolveFile(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        // getFolder fails with NotFoundError when nothing is there, and with
        // the mapped error when a lookup fails.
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
        const now = new Date().toISOString();
        const etcdKey = this.fileKey(create.key, extension);
        const value: StoredAtom = {
          type: TYPE_FILE,
          extension,
          content: serialized,
          createdAt: now,
          updatedAt: now,
        };
        // The Txn commits only while the key is free under every registered
        // extension, so a concurrent create of the same key that raced past
        // `resolveFile` makes it fail, whatever its extension.
        const txn = yield* liftResult(this.dataSource.txn({
          compare: this.availableExtensions.map(ext => ({
            target: 'CREATE',
            key: this.fileKey(create.key, ext),
            result: 'EQUAL',
            createRevision: '0',
          })),
          success: [{ requestPut: { key: etcdKey, value: JSON.stringify(value) } }],
        }));
        if (!txn.succeeded) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(`etcd CAS lost: ${create.key} was created concurrently`),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`etcd key not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.kv.modRevision) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `etcd object ${update.key} is at revision ${existing.kv.modRevision}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const stored = yield* parseStored(existing.kv);
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          const newValue: StoredAtom = {
            ...stored,
            content: serialized,
            updatedAt: new Date().toISOString(),
          };
          // With a revisionId the put commits only while `mod_revision` is still that revision;
          // without one, only while the key exists, so a deleted object is never written back.
          const txn = yield* liftResult(this.dataSource.txn({
            compare: [
              expected === undefined
                ? { target: 'CREATE', key: existing.etcdKey, result: 'NOT_EQUAL', createRevision: '0' }
                : { target: 'MOD', key: existing.etcdKey, result: 'EQUAL', modRevision: expected },
            ],
            success: [{ requestPut: { key: existing.etcdKey, value: JSON.stringify(newValue) } }],
          }));
          if (!txn.succeeded) {
            const now = yield* liftResult(this.resolveFile(update.key));
            return yield* Effect.fail(
              now
                ? new VersionMismatchError(`etcd object ${update.key} changed since revision ${expected}`)
                : new NotFoundError(`etcd key not found: ${update.key}`),
            );
          }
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
        const now = new Date().toISOString();
        const etcdKey = existing?.etcdKey ?? this.fileKey(create.key, extension);
        const existingStored = existing ? yield* parseStored(existing.kv) : null;
        const newValue: StoredAtom = {
          type: TYPE_FILE,
          extension,
          content: serialized,
          createdAt: existingStored?.createdAt ?? now,
          updatedAt: now,
        };
        yield* liftResult(this.dataSource.put(etcdKey, JSON.stringify(newValue)));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        const etcdKey = this.folderKey(k);
        const existing = yield* liftResult(this.dataSource.get(etcdKey));
        const now = new Date().toISOString();
        if (!existing) {
          const value: StoredAtom = { type: TYPE_FOLDER, createdAt: now, updatedAt: now };
          yield* liftResult(this.dataSource.put(etcdKey, JSON.stringify(value)));
        }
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

        // ── Round-trip 1: resolve every key to its etcd key, or classify as
        //    empty/non-empty folder, or truly missing.
        type ResolvedEntry =
          | { kind: 'file', key: string, etcdKey: string }
          | { kind: 'empty-folder', key: string, etcdKey: string }
          | { kind: 'non-empty-folder', key: string }
          | { kind: 'missing', key: string }
          | { kind: 'failed', key: string, error: ContentiaError };

        const resolved = yield* Effect.promise(async (): Promise<ResolvedEntry[]> => {
          return await Promise.all(cleanKeys.map(async (k): Promise<ResolvedEntry> => {
            const r = await this.resolveFile(k);
            if (Result.isFailure(r)) return { kind: 'failed', key: k, error: r.failure };
            if (r.success) return { kind: 'file', key: k, etcdKey: r.success.etcdKey };
            // Not a file — check for folder (explicit marker or implicit from children).
            const folderEtcdKey = this.folderKey(k);
            const [explicitKv, fileChildren, folderChildren] = await Promise.all([
              this.dataSource.get(folderEtcdKey),
              this.dataSource.listPrefix(`${this.filePrefix(k)}/`, { limit: 1 }),
              this.dataSource.listPrefix(`${folderEtcdKey}/`, { limit: 1 }),
            ]);
            if (Result.isFailure(explicitKv)) return { kind: 'failed', key: k, error: explicitKv.failure };
            if (Result.isFailure(fileChildren)) return { kind: 'failed', key: k, error: fileChildren.failure };
            if (Result.isFailure(folderChildren)) return { kind: 'failed', key: k, error: folderChildren.failure };
            const hasChildren = fileChildren.success.length > 0 || folderChildren.success.length > 0;
            if (hasChildren) return { kind: 'non-empty-folder', key: k };
            if (explicitKv.success !== null) return { kind: 'empty-folder', key: k, etcdKey: folderEtcdKey };
            return { kind: 'missing', key: k };
          }));
        });

        const fileEntries = resolved.filter((r): r is Extract<ResolvedEntry, { kind: 'file' }> => r.kind === 'file');
        const emptyFolders = resolved.filter(
          (r): r is Extract<ResolvedEntry, { kind: 'empty-folder' }> => r.kind === 'empty-folder',
        );
        const nonEmptyFolders = resolved.filter(r => r.kind === 'non-empty-folder');
        const missingEntries = resolved.filter(r => r.kind === 'missing');
        const failedEntries = resolved.filter(
          (r): r is Extract<ResolvedEntry, { kind: 'failed' }> => r.kind === 'failed',
        );

        // ── Round-trip 2: ONE etcd Txn with N `requestDeleteRange` ops for
        //    the files. etcd transactions are linearisable.
        if (fileEntries.length > 0) {
          const ops: TxnOp[] = fileEntries.map(f => ({
            requestDeleteRange: { key: f.etcdKey },
          }));
          yield* liftResult(this.dataSource.txn({ success: ops }));
        }

        // ── Round-trip 3: one Txn per empty folder, which deletes its marker
        //    only while the marker exists and no key sits under the folder.
        const removedFolders: string[] = [];
        for (const f of emptyFolders) {
          const txn = yield* Effect.result(liftResult(this.dataSource.txn({
            compare: [
              { target: 'CREATE', key: f.etcdKey, result: 'NOT_EQUAL', createRevision: '0' },
              ...this.emptyFolderCompares(f.key),
            ],
            success: [{ requestDeleteRange: { key: f.etcdKey } }],
          })));
          if (Result.isFailure(txn)) {
            failedEntries.push({ kind: 'failed', key: f.key, error: txn.failure });
          } else if (txn.success.succeeded) {
            removedFolders.push(f.key);
          } else {
            const stillThere = yield* Effect.result(liftResult(this.folderExists(f.key)));
            if (Result.isFailure(stillThere)) {
              failedEntries.push({ kind: 'failed', key: f.key, error: stillThere.failure });
            } else if (stillThere.success) {
              nonEmptyFolders.push({ kind: 'non-empty-folder', key: f.key });
            } else missingEntries.push({ kind: 'missing', key: f.key });
          }
        }

        const deletable = [
          ...fileEntries.map(f => f.key),
          ...removedFolders,
        ];
        for (const key of deletable) yield* emit.data(key);
        for (const f of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${f.key}"`));
        }
        for (const m of missingEntries) {
          yield* emit.recoverableError(new NotFoundError(`etcd key not found: ${m.key}`));
        }
        for (const f of failedEntries) yield* emit.recoverableError(f.error);
        return {
          removed: deletable.length,
          skipped: skipped0 + nonEmptyFolders.length + missingEntries.length + failedEntries.length,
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
   * Two prefix scans — one over `/d/<folder>/` for explicit folder
   * children, one over `/f/<folder>/` for files. etcd has no client-side
   * delimiter parameter, so we reconstruct subfolder hierarchy from the
   * key tail.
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

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const k = stripSlashes(folderKey);
      const dPrefix = k === '' ? `${this.rootPrefix()}d/` : `${this.folderKey(k)}/`;
      const fPrefix = k === '' ? `${this.rootPrefix()}f/` : `${this.filePrefix(k)}/`;

      const [folders, files] = yield* Effect.all(
        [
          liftResult(this.dataSource.listPrefix(dPrefix)),
          liftResult(this.dataSource.listPrefix(fPrefix)),
        ],
        { concurrency: 2 },
      );

      const seenFiles = new Set<string>();
      const seenFolders = new Set<string>();

      for (const kv of files) {
        const tail = kv.key.slice(fPrefix.length);
        if (tail === '') continue;
        const slash = tail.indexOf('/');
        if (slash === -1) {
          let leaf = tail;
          for (const ext of this.availableExtensions) {
            if (leaf.endsWith(`.${ext}`)) {
              leaf = leaf.slice(0, -(ext.length + 1));
              break;
            }
          }
          seenFiles.add(leaf);
        } else {
          // Deeper file — implies an implicit subfolder at this level.
          seenFolders.add(tail.slice(0, slash));
        }
      }
      for (const kv of folders) {
        const tail = kv.key.slice(dPrefix.length);
        if (tail === '') continue;
        const slash = tail.indexOf('/');
        if (slash === -1) seenFolders.add(tail);
        else seenFolders.add(tail.slice(0, slash));
      }

      const callerPrefix = k === '' ? '' : `${k}/`;
      const fileSummaries: AtomSummary[] = [...seenFiles].map(name => ({
        type: 'object-summary',
        key: callerPrefix + name,
      }));
      const folderSummaries: AtomSummary[] = [...seenFolders].map(name => ({
        type: 'folder-summary',
        key: callerPrefix + name,
      }));

      return [...fileSummaries, ...folderSummaries]
        .filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one etcd key under /f/, with the extension encoded in the key tail.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over etcd range responses; native `limit` is the only pushdown.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Every conditional write is one etcd Txn, whose compares and writes run as one linearisable '
          + 'step: createObject compares create_revision 0 on the key under every registered extension, updateObject '
          + 'compares mod_revision with the revisionId, and a folder delete compares create_revision 0 over the key '
          + 'ranges below the folder.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
