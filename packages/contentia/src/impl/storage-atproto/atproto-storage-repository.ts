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
  rkeyToPath,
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
   * is one round-trip's worth.
   */
  private async resolveFile(
    key: string,
  ): Promise<{ record: AtprotoRecord<StoredAtomValue>, extension: string } | null> {
    const base = this.stripExtension(stripSlashes(key));
    const rkeyBase = pathToRkey(base);
    const probes = await Promise.all(
      this.availableExtensions.map(async ext => {
        const rkey = `${rkeyBase}.${ext}`;
        const r = await this.dataSource.getRecord<StoredAtomValue>(this.fileCollection, rkey);
        return Result.isSuccess(r) && r.success !== null ? { record: r.success, extension: ext } : null;
      }),
    );
    return probes.find(p => p !== null) ?? null;
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* Effect.promise(() => this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`AT Protocol record not found: ${key}`));
        }
        const v = resolved.record.value;
        const content = yield* Effect.promise(() => this.deserialize(resolved.extension, v.content ?? ''));
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: v.createdAt ?? new Date(0).toISOString(),
          updatedAt: v.updatedAt ?? new Date(0).toISOString(),
          content,
          // CID — a content hash of the record, not a counter or ETag.
          metadata: { extension: resolved.extension, revisionId: resolved.record.cid },
        } satisfies StorageObject;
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
          if (probe.records.length > 0) {
            const now = new Date().toISOString();
            return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
          }
          const folderProbe = yield* liftResult(this.dataSource.listRecords(this.folderCollection, { limit: 1 }));
          if (folderProbe.records.length > 0) {
            const now = new Date().toISOString();
            return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
          }
          return yield* Effect.fail(new NotFoundError('AT Protocol root folder is empty'));
        }
        const rkey = pathToRkey(k);
        const explicit = yield* liftResult(
          this.dataSource.getRecord<StoredAtomValue>(this.folderCollection, rkey),
        );
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.value.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.value.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // Implicit folder — any descendant under `rkey:` prefix?
        const childProbe = yield* liftResult(this.dataSource.listRecords(this.fileCollection, {
          rkeyStart: `${rkey}:`,
          rkeyEnd: `${rkey};`, // `;` is the next ASCII char after `:`
          limit: 1,
        }));
        if (childProbe.records.length > 0) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`AT Protocol folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* Effect.promise(() => this.resolveFile(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const folder = yield* Effect.result(ContentiaTask.runValueForwarding(this.getFolder(key), emit));
        if (Result.isSuccess(folder)) return folder.success;
        return yield* Effect.fail(new BadRequestError(`Path not found: ${key}`));
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const existing = yield* Effect.promise(() => this.resolveFile(create.key));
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
        yield* liftResult(this.dataSource.createRecord(this.fileCollection, rkey, value));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* Effect.promise(() => this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`AT Protocol record not found: ${update.key}`));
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
          // Use swapRecord with the prior CID for CAS — if a concurrent
          // writer beat us, the PDS rejects the put with InvalidSwap.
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
        const existing = yield* Effect.promise(() => this.resolveFile(create.key));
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

        const resolved = yield* Effect.promise(async (): Promise<Resolution[]> => {
          const out: Resolution[] = [];
          for (const k of cleanKeys) {
            const fileResult = await this.resolveFile(k);
            if (fileResult) {
              const rkey = `${pathToRkey(stripSlashes(this.stripExtension(k)))}.${fileResult.extension}`;
              out.push({ kind: 'file', key: k, rkey });
              continue;
            }
            // File miss — probe folder collection.
            const folderRkey = pathToRkey(stripSlashes(k));
            const folderResult = await this.dataSource.getRecord<StoredAtomValue>(
              this.folderCollection,
              folderRkey,
            );
            if (!Result.isSuccess(folderResult) || folderResult.success === null) {
              // Neither collection has this key.
              out.push({ kind: 'missing', key: k });
              continue;
            }
            // Folder exists — check whether it has children before deleting.
            const childProbeResult = await this.dataSource.listRecords<StoredAtomValue>(this.fileCollection, {
              rkeyStart: `${folderRkey}:`,
              rkeyEnd: `${folderRkey};`,
              limit: 1,
            });
            const childPage = Result.isSuccess(childProbeResult)
              ? (childProbeResult.success as { records: AtprotoRecord<StoredAtomValue>[] })
              : null;
            if (childPage && childPage.records.length > 0) {
              out.push({ kind: 'forbidden', key: k });
              continue;
            }
            out.push({ kind: 'folder', key: k, rkey: folderRkey });
          }
          return out;
        });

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
   * Two rkey-range scans (one file collection, one folder collection)
   * bounded by `[<rkey>:, <rkey>;)`. The repository reconstructs the
   * immediate-children view from each record's `parent` field.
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
      const rkeyBase = k === '' ? '' : pathToRkey(k);

      // For root, list everything; for subfolders, range-scan `[<rkey>:, <rkey>;)`.
      const rangeOptions = rkeyBase === ''
        ? { limit: 100 }
        : { rkeyStart: `${rkeyBase}:`, rkeyEnd: `${rkeyBase};`, limit: 100 };

      const [filePage, folderPage] = yield* Effect.all(
        [
          liftResult(this.dataSource.listRecords<StoredAtomValue>(this.fileCollection, rangeOptions)),
          liftResult(this.dataSource.listRecords<StoredAtomValue>(this.folderCollection, rangeOptions)),
        ],
        { concurrency: 2 },
      );

      const seenFiles = new Set<string>();
      const seenFolders = new Set<string>();

      for (const r of filePage.records) {
        if (r.value.parent !== k) continue; // skip deeper descendants
        seenFiles.add(r.value.name);
      }
      for (const r of folderPage.records) {
        if (r.value.parent !== k) continue;
        seenFolders.add(r.value.name);
      }
      // Implicit folders: any deeper file under `<rkey>:` whose direct parent isn't `k`?
      for (const r of filePage.records) {
        if (r.value.parent === k) continue;
        const parts = r.value.parent === '' ? [] : r.value.parent.split('/');
        const myParts = k === '' ? [] : k.split('/');
        if (parts.length > myParts.length && parts.slice(0, myParts.length).join('/') === k) {
          seenFolders.add(parts[myParts.length]!);
        }
      }

      const callerPrefix = k === '' ? '' : `${k}/`;
      const files: AtomSummary[] = [...seenFiles].map(name => ({
        type: 'object-summary',
        key: callerPrefix + name,
      }));
      const folders: AtomSummary[] = [...seenFolders].map(name => ({
        type: 'folder-summary',
        key: callerPrefix + name,
      }));

      return [...files, ...folders]
        .filter(s => !this.isIgnored(s.key));
    });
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
        description: 'In-memory slicing over PDS listRecords pages; native cursor pagination not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}

// Reference rkeyToPath so unused-symbol lints don't trip — this is exported
// for app code that needs to inspect AT Protocol records directly.
void rkeyToPath;
