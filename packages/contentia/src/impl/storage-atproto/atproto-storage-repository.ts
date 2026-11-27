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
  StorageObjectContent,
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
  type DetermineExtension,
  naturalCompare,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import {
  type ApplyWritesAction,
  type AtprotoDataSource,
  type AtprotoRecord,
  pathToRkey,
} from './atproto-datasource.js';

export interface AtprotoStorageRepositoryOptions {
  readonly dataSource: AtprotoDataSource;
  /**
   * Lexicon name for file records. Default `dev.contentia.file`.
   * Self-hosted PDSes accept any NSID; Bluesky's PDS warns on unknown
   * lexicons but still stores them.
   */
  readonly fileCollection?: string;
  /** Lexicon name for folder records. Default `dev.contentia.folder`. */
  readonly folderCollection?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_COLLECTION = 'dev.contentia.file';
const DEFAULT_FOLDER_COLLECTION = 'dev.contentia.folder';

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

/** Shape we write into the record `value` field. */
interface StoredAtomValue extends Record<string, unknown> {
  $type: string;
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  createdAt: string;
  updatedAt: string;
}

type StoredRecord = AtprotoRecord<StoredAtomValue>;

/** Every Contentia record in both collections, read in one pass for a listing. */
interface RepoSnapshot {
  readonly files: readonly StoredRecord[];
  readonly folders: readonly StoredRecord[];
}

/** Records written by other tools may not carry the fields this repository relies on. */
const isStoredAtom = (record: AtprotoRecord<Record<string, unknown>>): record is StoredRecord =>
  typeof record.value['path'] === 'string'
  && typeof record.value['parent'] === 'string'
  && typeof record.value['name'] === 'string';

const isUnder = (path: string, folderKey: string): boolean => folderKey === '' || path.startsWith(`${folderKey}/`);

/**
 * A {@link StorageRepository} backed by an AT Protocol repo on a PDS
 * (Personal Data Server). Records live in two custom collections:
 *
 *   - `dev.contentia.file`   — one record per Contentia file, rkey = `path:with:colons.ext`
 *   - `dev.contentia.folder` — one record per Contentia folder, rkey = `path:with:colons`
 *
 * Both collection names are configurable.
 *
 * Three traits shape it:
 *
 *  - **Content-addressable.** Every record has a CID — a SHA-256-based
 *    hash of the canonicalised CBOR encoding. The CID changes on every
 *    update, surfacing as `metadata.revisionId`.
 *
 *  - **DID-based repo identity.** No "database name", no "bucket id" —
 *    the entire repo *is* a DID like `did:plc:abc...`. Multi-tenancy
 *    falls out for free: every tenant has their own DID.
 *
 *  - **`applyWrites` with discriminated-union actions.** `removeAtoms(N)`
 *    ships as one `applyWrites` call with N
 *    `com.atproto.repo.applyWrites#delete` actions. Atomic at the repo
 *    level — partial failures roll back.
 *
 * `listRecords` has no key-range filter, so a listing reads both collections
 * in full (following `cursor` to the last page) and builds the folder tree
 * from each record's `path`.
 */
export class AtprotoStorageRepository extends StorageRepository {
  private readonly dataSource: AtprotoDataSource;
  private readonly fileCollection: string;
  private readonly folderCollection: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: AtprotoStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileCollection = DEFAULT_FILE_COLLECTION,
      folderCollection = DEFAULT_FOLDER_COLLECTION,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.dataSource = dataSource;
    this.fileCollection = fileCollection;
    this.folderCollection = folderCollection;
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── helpers ─────────────────────────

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

  private async serialize(extension: string, content: StorageObjectContent): Promise<string> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.serializeDocumentFileContents(content, {});
  }

  private async deserialize(extension: string, raw: string): Promise<StorageObjectContent> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.deserializeDocumentFileContents(raw, {});
  }

  /**
   * Resolve an extension-free key to its `(record, extension)` pair by
   * trying each known serializer extension in parallel. Each is a single
   * `getRecord` round-trip; we resolve in parallel so wall-clock latency
   * is one round-trip's worth. Any failure other than "record not found"
   * is returned, never read as a miss.
   */
  private async resolveFile(
    key: string,
  ): Promise<ContentiaResult<{ record: StoredRecord, extension: string } | null>> {
    const rkeyBase = pathToRkey(this.stripExtension(stripSlashes(key)));
    const probes = await Promise.all(
      this.availableExtensions.map(async extension => ({
        extension,
        result: await this.dataSource.getRecord<StoredAtomValue>(this.fileCollection, `${rkeyBase}.${extension}`),
      })),
    );
    for (const { result } of probes) {
      if (Result.isFailure(result)) return Result.fail(result.failure);
    }
    for (const { extension, result } of probes) {
      if (Result.isSuccess(result) && result.success !== null) {
        return Result.succeed({ record: result.success, extension });
      }
    }
    return Result.succeed(null);
  }

  /** Both collections in full. Records without the Contentia fields are skipped. */
  private loadSnapshot(): Effect.Effect<RepoSnapshot, ContentiaError> {
    return Effect.all(
      [
        liftResult(this.dataSource.listAllRecords(this.fileCollection)),
        liftResult(this.dataSource.listAllRecords(this.folderCollection)),
      ],
      { concurrency: 2 },
    ).pipe(Effect.map(([files, folders]) => ({
      files: files.filter(isStoredAtom),
      folders: folders.filter(isStoredAtom),
    })));
  }

  private hasDescendants(snapshot: RepoSnapshot, folderKey: string): boolean {
    return [...snapshot.files, ...snapshot.folders].some(r => isUnder(r.value.path, folderKey));
  }

  /** The extension a file record was written with: the `extension` field, else the rkey tail. */
  private extensionOf(record: StoredRecord): string | undefined {
    const candidates = [record.value.extension, record.uri.slice(record.uri.lastIndexOf('.') + 1)];
    return candidates.find((ext): ext is string => typeof ext === 'string' && this.availableExtensions.includes(ext));
  }

  private toStorageObject(
    key: string,
    record: StoredRecord,
    extension: string,
  ): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const v = record.value;
      const content = yield* Effect.promise(() => this.deserialize(extension, v.content ?? ''));
      return {
        type: 'object',
        key,
        createdAt: v.createdAt ?? new Date(0).toISOString(),
        updatedAt: v.updatedAt ?? new Date(0).toISOString(),
        content,
        // CID — a content hash of the record, not a counter or ETag.
        metadata: { extension, revisionId: record.cid },
      } satisfies StorageObject;
    });
  }

  private toFolder(key: string, record: StoredRecord | undefined): Folder {
    if (!record) {
      // A folder with no record of its own exists because something lives under it.
      const now = new Date().toISOString();
      return { type: 'folder', key, createdAt: now, updatedAt: now };
    }
    return {
      type: 'folder',
      key,
      createdAt: record.value.createdAt ?? new Date(0).toISOString(),
      updatedAt: record.value.updatedAt ?? new Date(0).toISOString(),
    };
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`AT Protocol record not found: ${key}`));
        }
        return yield* this.toStorageObject(stripSlashes(key), resolved.record, resolved.extension);
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          // Root: any record in either collection means root exists.
          const probe = yield* liftResult(this.dataSource.listRecords(this.fileCollection, { limit: 1 }));
          if (probe.records.length > 0) return this.toFolder('', undefined);
          const folderProbe = yield* liftResult(this.dataSource.listRecords(this.folderCollection, { limit: 1 }));
          if (folderProbe.records.length > 0) return this.toFolder('', undefined);
          return yield* Effect.fail(new NotFoundError('AT Protocol root folder is empty'));
        }
        const explicit = yield* liftResult(
          this.dataSource.getRecord<StoredAtomValue>(this.folderCollection, pathToRkey(k)),
        );
        if (explicit) return this.toFolder(k, explicit);
        // Implicit folder: anything stored under `k/`.
        const snapshot = yield* this.loadSnapshot();
        if (this.hasDescendants(snapshot, k)) return this.toFolder(k, undefined);
        return yield* Effect.fail(new NotFoundError(`AT Protocol folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.resolveFile(key));
        if (file) return yield* this.toStorageObject(stripSlashes(key), file.record, file.extension);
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
        const serialized = yield* Effect.promise(() => this.serialize(extension, create.content));
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const k = stripSlashes(this.stripExtension(create.key));
        const rkey = `${pathToRkey(k)}.${extension}`;
        const now = new Date().toISOString();
        const value: StoredAtomValue = {
          $type: this.fileCollection,
          path: k,
          parent,
          name,
          extension,
          content: serialized,
          createdAt: now,
          updatedAt: now,
        };
        // `swapRecord: null` makes the put create-only: if another writer took
        // the rkey since the probe, the PDS rejects it with InvalidSwap.
        yield* liftResult(this.dataSource.putRecord(this.fileCollection, rkey, value, { swapRecord: null })).pipe(
          Effect.mapError(error =>
            error instanceof VersionMismatchError
              ? new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`)
              : error
          ),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`AT Protocol record not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.record.cid) {
          return yield* Effect.fail(
            new VersionMismatchError(`AT Protocol record ${update.key} is at ${existing.record.cid}, not ${expected}`),
          );
        }
        if (update.content) {
          const serialized = yield* Effect.promise(() => this.serialize(existing.extension, update.content!));
          const k = stripSlashes(this.stripExtension(update.key));
          const rkey = `${pathToRkey(k)}.${existing.extension}`;
          const newValue: StoredAtomValue = {
            ...existing.record.value,
            content: serialized,
            updatedAt: new Date().toISOString(),
          };
          // swapRecord makes the put a compare-and-swap on the CID we read: a
          // concurrent writer makes the PDS reject it with InvalidSwap, which
          // the data source maps to VersionMismatchError.
          yield* liftResult(this.dataSource.putRecord(
            this.fileCollection,
            rkey,
            newValue,
            { swapRecord: existing.record.cid },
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
          ? yield* Effect.promise(() => this.serialize(extension, create.content!))
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const k = stripSlashes(this.stripExtension(create.key));
        const rkey = `${pathToRkey(k)}.${extension}`;
        const now = new Date().toISOString();
        const value: StoredAtomValue = {
          $type: this.fileCollection,
          path: k,
          parent,
          name,
          extension,
          content: serialized,
          createdAt: existing?.record.value.createdAt ?? now,
          updatedAt: now,
        };
        yield* liftResult(this.dataSource.putRecord(this.fileCollection, rkey, value));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        const { parent, name } = splitPath(k);
        const rkey = pathToRkey(k);
        const existing = yield* liftResult(this.dataSource.getRecord(this.folderCollection, rkey));
        const now = new Date().toISOString();
        if (!existing) {
          const value: StoredAtomValue = {
            $type: this.folderCollection,
            path: k,
            parent,
            name,
            createdAt: now,
            updatedAt: now,
          };
          // Use putRecord (not createRecord) for idempotency — if a race
          // creates the same folder twice, both succeed with the same path.
          yield* liftResult(this.dataSource.putRecord(this.folderCollection, rkey, value));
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

        // ── Round-trip 1: resolve every key to its (collection, rkey) pair.
        // For keys that don't resolve as files, probe the folder collection.
        type ResolvedFile = { kind: 'file', key: string, rkey: string };
        type ResolvedFolder = { kind: 'folder', key: string, rkey: string };
        type MissingKey = { kind: 'missing', key: string };
        type ForbiddenFolder = { kind: 'forbidden', key: string };
        type Resolution = ResolvedFile | ResolvedFolder | MissingKey | ForbiddenFolder;

        // Read lazily, and only once, the first time a key turns out not to be a file.
        let snapshot: RepoSnapshot | undefined;
        const resolved: Resolution[] = [];
        for (const k of cleanKeys) {
          const fileResult = yield* liftResult(this.resolveFile(k));
          if (fileResult) {
            const rkey = `${pathToRkey(stripSlashes(this.stripExtension(k)))}.${fileResult.extension}`;
            resolved.push({ kind: 'file', key: k, rkey });
            continue;
          }
          const folderRkey = pathToRkey(k);
          const folderRecord = yield* liftResult(this.dataSource.getRecord(this.folderCollection, folderRkey));
          snapshot ??= yield* this.loadSnapshot();
          // Files and sub-folders both count: a folder with either is not empty.
          if (this.hasDescendants(snapshot, k)) {
            resolved.push({ kind: 'forbidden', key: k });
          } else if (folderRecord) {
            resolved.push({ kind: 'folder', key: k, rkey: folderRkey });
          } else {
            resolved.push({ kind: 'missing', key: k });
          }
        }

        const foundFiles = resolved.filter((r): r is ResolvedFile => r.kind === 'file');
        const foundFolders = resolved.filter((r): r is ResolvedFolder => r.kind === 'folder');
        const missing = resolved.filter((r): r is MissingKey => r.kind === 'missing');
        const forbidden = resolved.filter((r): r is ForbiddenFolder => r.kind === 'forbidden');

        // ── Round-trip 2: ONE applyWrites call with all #delete actions.
        // Combine file and empty-folder deletes into a single atomic write.
        const allDeletes: Array<ResolvedFile | ResolvedFolder> = [...foundFiles, ...foundFolders];
        if (allDeletes.length > 0) {
          const writes: ApplyWritesAction[] = allDeletes.map(f => ({
            $type: 'com.atproto.repo.applyWrites#delete',
            collection: f.kind === 'file' ? this.fileCollection : this.folderCollection,
            rkey: f.rkey,
          }));
          const results = yield* liftResult(this.dataSource.applyWrites(writes));
          // applyWrites returns one result per write — surface per-write
          // validation failures as recoverable errors.
          for (let i = 0; i < results.length; i += 1) {
            const r = results[i];
            if (r && r.validationStatus && r.validationStatus !== 'valid') {
              yield* emit.recoverableError(
                new InternalError(
                  `AT Protocol applyWrites validation failed for ${allDeletes[i]!.key}: ${r.validationStatus}`,
                ),
              );
            }
          }
        }

        for (const f of allDeletes) yield* emit.data(f.key);
        for (const fb of forbidden) {
          yield* emit.recoverableError(
            new ForbiddenError(`Cannot remove non-empty folder: ${fb.key}`),
          );
        }
        for (const m of missing) {
          yield* emit.recoverableError(new NotFoundError(`AT Protocol record not found: ${m.key}`));
        }
        return { removed: allDeletes.length, skipped: skipped0 + missing.length + forbidden.length };
      })
    );
  }

  listAtomSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<AtomSummary, ListAtomsDone> {
    return ContentiaStream.make<AtomSummary, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const snapshot = yield* this.loadSnapshot();
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(snapshot, folderKey, options);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const snapshot = yield* this.loadSnapshot();
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(snapshot, folderKey, options);
        // The snapshot already holds every record's value, so atoms are built
        // from it rather than read again one by one.
        const filesByPath = new Map(snapshot.files.map(r => [r.value.path, r] as const));
        const foldersByPath = new Map(snapshot.folders.map(r => [r.value.path, r] as const));
        for (const summary of summaries) {
          if (summary.type === 'folder-summary') {
            yield* emit.data(this.toFolder(summary.key, foldersByPath.get(summary.key)));
            continue;
          }
          const record = filesByPath.get(summary.key);
          const extension = record ? this.extensionOf(record) : undefined;
          if (!record || !extension) {
            yield* emit.recoverableError(new NotFoundError(`AT Protocol record not readable: ${summary.key}`));
            continue;
          }
          yield* emit.data(yield* this.toStorageObject(summary.key, record, extension));
        }
        return { total: aggregateTotal };
      })
    );
  }

  private collectFilteredSummaries(
    snapshot: RepoSnapshot,
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<{ summaries: ReadonlyArray<AtomSummary>, aggregateTotal: number }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const all = yield* collectAtomSummariesWithDepth(
        stripSlashes(folderKey),
        key => Effect.succeed(this.listFolderLevel(snapshot, key)),
        options.depth,
      );
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  /**
   * The direct children of `folderKey` in the snapshot. A deeper record makes
   * the folder on its path show up even when that folder has no record.
   */
  private listFolderLevel(snapshot: RepoSnapshot, folderKey: string): AtomSummary[] {
    const k = stripSlashes(folderKey);
    const files = new Set<string>();
    const folders = new Set<string>();
    const visit = (record: StoredRecord, isFile: boolean): void => {
      const path = record.value.path;
      if (path === k || !isUnder(path, k)) return;
      const rest = k === '' ? path : path.slice(k.length + 1);
      const slash = rest.indexOf('/');
      if (slash !== -1) folders.add(rest.slice(0, slash));
      else if (isFile) files.add(rest);
      else folders.add(rest);
    };
    for (const r of snapshot.files) visit(r, true);
    for (const r of snapshot.folders) visit(r, false);

    const callerPrefix = k === '' ? '' : `${k}/`;
    return [
      ...[...files].map((name): AtomSummary => ({ type: 'object-summary', key: callerPrefix + name })),
      ...[...folders].map((name): AtomSummary => ({ type: 'folder-summary', key: callerPrefix + name })),
    ].filter(s => !this.isIgnored(s.key));
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one AT Protocol record in the file collection; the extension is encoded into the rkey tail and stored in the record value.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over every record of both collections, read with listRecords to the last cursor.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}
