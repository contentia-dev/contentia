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
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';

import { unsupportedChanges } from 'contentia/storage';
import {
  PinataDataSource,
  type PinataDataSourceOptions,
  type PinataKeyValues,
  type PinataPinned,
  type PinataPinRow,
} from './pinata-datasource.js';

export interface PinataStorageRepositoryOptions extends PinataDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/** A `pinList` query on keyvalues, each one an exact (`eq`) match. */
const keyvaluesEqual = (keyvalues: Partial<PinataKeyValues>): Record<string, string> => ({
  'metadata[keyvalues]': JSON.stringify(
    Object.fromEntries(Object.entries(keyvalues).map(([k, value]) => [k, { value, op: 'eq' }])),
  ),
});

/** Newest pin first: during an update the old and the new record are both pinned. */
const newestFirst = (rows: readonly PinataPinRow[]): PinataPinRow[] =>
  [...rows].sort((a, b) => b.date_pinned.localeCompare(a.date_pinned));

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/**
 * The name of an object's file inside its folder pin: the SHA-256 of the
 * object's name, so it differs per key and is plain ASCII whatever the key
 * holds, plus the extension.
 */
const objectFileName = async (name: string, extension: string): Promise<string> =>
  `${await sha256Hex(name)}.${extension}`;

/**
 * A {@link StorageRepository} backed by IPFS via [Pinata](https://www.pinata.cloud).
 * IPFS is **content-addressed**: a file's CID is a cryptographic hash of
 * its content, so writes never mutate; they pin new content with a new CID.
 *
 * Pinata keeps one record per CID (`unpin` and `hashMetadata` take a CID),
 * so two keys must never pin the same CID. Each object is therefore pinned
 * as a folder holding one file named after the key (see
 * {@link objectFileName}): a folder's CID covers its file names, so equal
 * bytes at two keys get two CIDs, and unpinning one leaves the other.
 * Folder markers pin their own path as their bytes, for the same reason.
 *
 * The mutable storage contract gets layered on top via Pinata's pin metadata:
 *
 * - `metadata.name` is the storage path, with the extension for objects.
 * - `metadata.keyvalues.type` discriminates `'file' | 'folder'`, and
 *   `metadata.keyvalues.path` holds the key. Lookups search both with
 *   `op: 'eq'`: `pinList`'s `metadata[name]` filter matches substrings.
 * - `metadata.keyvalues.parent` indexes the parent path for folder listings.
 * - `metadata.keyvalues.extension` carries the on-server extension for files.
 *
 * **Update is copy-on-write**: pin the new content, then unpin the CID that
 * was read. Between the two both records exist; readers pick the
 * most-recently-pinned row by `date_pinned`.
 *
 * Trade-offs (laid out in the README):
 *
 * - **Eventual consistency on metadata search.** Pinata's pinList index
 *   updates within seconds but not synchronously with the pin call. If
 *   you read immediately after writing, you may see the old CID. The
 *   repository doesn't paper over this; deployments that need
 *   read-your-writes consistency should add a local cache.
 * - **Garbage-collection is on you.** Unpinning is best-effort; old
 *   pins remain on IPFS until garbage-collected. Pinata's billing meters
 *   the *pinned* size, not the historical size — so unpinning eventually
 *   stops paying for it, but the data may still be retrievable through
 *   gateways for a while.
 * - **Best-effort preconditions.** Pin calls take no precondition, so each
 *   check is a search before the write; see `getCapabilities()`.
 *
 * Runtime-agnostic — only depends on `fetch` and Web Crypto.
 */
export class PinataStorageRepository extends StorageRepository {
  private readonly dataSource: PinataDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: PinataStorageRepositoryOptions) {
    super();
    this.dataSource = new PinataDataSource(options);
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

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  /**
   * Every pinned record of the object at `key` in a registered extension,
   * newest first. More than one while an update is between its pin and its
   * unpin. The search is exact; the rows are checked again here anyway.
   */
  private async fileRows(key: string): Promise<ContentiaResult<PinataPinRow[]>> {
    const path = trimSlashes(key);
    if (path === '') return Result.succeed([]);
    const rows = await this.dataSource.searchPins(keyvaluesEqual({ type: 'file', path }));
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(newestFirst(rows.success.filter(row => {
      const kvs = row.metadata.keyvalues;
      return kvs.type === 'file' && kvs.path === path && this.availableExtensions.includes(String(kvs.extension));
    })));
  }

  /** Every pinned marker of the folder at `path`, newest first. */
  private async folderRows(path: string): Promise<ContentiaResult<PinataPinRow[]>> {
    const trimmed = trimSlashes(path);
    if (trimmed === '') return Result.succeed([]);
    const rows = await this.dataSource.searchPins(keyvaluesEqual({ type: 'folder', path: trimmed }));
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(newestFirst(rows.success.filter(row => {
      const kvs = row.metadata.keyvalues;
      return kvs.type === 'folder' && kvs.path === trimmed;
    })));
  }

  private async findExistingFile(key: string): Promise<ContentiaResult<PinataPinRow | null>> {
    const rows = await this.fileRows(key);
    return Result.isFailure(rows) ? Result.fail(rows.failure) : Result.succeed(rows.success[0] ?? null);
  }

  private async findFolder(path: string): Promise<ContentiaResult<PinataPinRow | null>> {
    const rows = await this.folderRows(path);
    return Result.isFailure(rows) ? Result.fail(rows.failure) : Result.succeed(rows.success[0] ?? null);
  }

  /** Idempotently pin a folder marker for every ancestor of `folderKey`. */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const ancestorParent = segments.slice(0, i).join('/');
      const ancestorPath = segments.slice(0, i + 1).join('/');
      const existing = await this.findFolder(ancestorPath);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success) continue;
      // The marker's bytes are its path: pinning the same bytes twice gives
      // one CID, so empty markers would all share a pin and unpinning one
      // folder would unpin every folder.
      const pinned = await this.dataSource.pinFile(ancestorPath, {
        name: ancestorPath,
        keyvalues: { type: 'folder', parent: ancestorParent, path: ancestorPath },
      });
      if (Result.isFailure(pinned)) return Result.fail(pinned.failure);
    }
    return Result.succeed(undefined);
  }

  /** Pin an object's serialized content as its own folder pin (see {@link objectFileName}). */
  private async pinObject(
    path: string,
    extension: string,
    serialized: string,
    parent: string,
  ): Promise<ContentiaResult<PinataPinned>> {
    const name = `${path}.${extension}`;
    return this.dataSource.pinFolder(await objectFileName(name, extension), serialized, {
      name,
      keyvalues: { type: 'file', parent, extension, path },
    });
  }

  /** Unpin the CID of every row, each CID once. */
  private async unpinRows(rows: readonly PinataPinRow[]): Promise<ContentiaResult<void>> {
    for (const cid of new Set(rows.map(row => row.ipfs_pin_hash))) {
      const out = await this.dataSource.unpin(cid);
      if (Result.isFailure(out)) return Result.fail(out.failure);
    }
    return Result.succeed(undefined);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const found = yield* liftResult(this.findExistingFile(key));
        if (!found) return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        const extension = String(found.metadata.keyvalues.extension);
        const fileName = yield* Effect.promise(() => objectFileName(`${trimSlashes(key)}.${extension}`, extension));
        const raw = yield* liftResult(this.dataSource.fetchContent(found.ipfs_pin_hash, fileName));
        const content = yield* deserializeStorageContent(this.serializerRegistry, { key, extension, raw });
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: found.date_pinned,
          updatedAt: found.date_pinned,
          content,
          metadata: { extension, revisionId: found.ipfs_pin_hash },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') return { type: 'folder', key: '' } satisfies Folder;
        const found = yield* liftResult(this.findFolder(trimmed));
        if (!found) return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        return {
          type: 'folder',
          key: trimmed,
          createdAt: found.date_pinned,
          updatedAt: found.date_pinned,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') {
          return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
            Atom,
            ContentiaError
          >;
        }
        const folder = yield* liftResult(this.findFolder(trimmed));
        if (folder) {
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

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          const ext = existing.metadata.keyvalues.extension;
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${ext}`,
            ),
          );
        }
        const { parent, name } = splitKey(create.key);
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        if (parent !== '') yield* liftResult(this.ensureFolderChain(parent));

        yield* liftResult(this.pinObject(trimSlashes(create.key), extension, serialized, parent));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * Copy-on-write: pin the new content, then unpin the CID that was read.
   * Given a `metadata.revisionId` (a CID), the update first checks it
   * against the newest record and fails with `VersionMismatchError` when
   * they differ. Pinning takes no precondition, so a record pinned between
   * that check and this pin goes undetected.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        const oldCid = existing.ipfs_pin_hash;
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== oldCid) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `Pinata object "${update.key}" changed since revision ${expected}; it is now ${oldCid}`,
            ),
          );
        }
        if (update.content) {
          const extension = String(existing.metadata.keyvalues.extension);
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });

          // 1. Pin the new content. The metadata search now has both old and new.
          const pinned = yield* liftResult(
            this.pinObject(trimSlashes(update.key), extension, serialized, existing.metadata.keyvalues.parent),
          );

          // 2. Unpin the old CID. Readers between (1) and (2) get whichever
          //    `date_pinned` is most recent — i.e. the new one. Unchanged
          //    content pins to the same CID, and unpinning it would delete
          //    the object.
          if (pinned.cid !== oldCid) {
            yield* liftResult(this.dataSource.unpin(oldCid));
          }
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: create.key, content: create.content }),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.ensureFolderChain(folderCreate.key));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /**
   * Unpins each key's records: an object's, or an empty folder's marker. The
   * root and a folder with anything in it are refused with a recoverable
   * `ForbiddenError`; a missing key, and a failed call, are each a
   * recoverable error and a skip.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          const trimmed = trimSlashes(key);
          if (trimmed === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const outcome = yield* Effect.result(this.removeKey(key));
          if (Result.isFailure(outcome)) {
            yield* emit.recoverableError(outcome.failure);
            skipped += 1;
          } else {
            yield* emit.data(trimmed);
            removed += 1;
          }
        }
        return { removed, skipped };
      })
    );
  }

  /** Unpin the folder marker of an empty folder at `key`, or else the records of the object at `key`. */
  private removeKey(key: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const trimmed = trimSlashes(key);
      const markers = yield* liftResult(this.folderRows(trimmed));
      if (markers.length > 0) {
        const children = yield* liftResult(this.dataSource.searchPins(keyvaluesEqual({ parent: trimmed })));
        if (children.some(row => row.metadata.keyvalues.parent === trimmed)) {
          return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
        }
        return yield* liftResult(this.unpinRows(markers));
      }
      const files = yield* liftResult(this.fileRows(key));
      if (files.length === 0) return yield* Effect.fail(new NotFoundError(`No atom found at key "${key}"`));
      yield* liftResult(this.unpinRows(files));
    });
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
    { summaries: ReadonlyArray<AtomSummary>, missingFolder?: ContentiaError, aggregateTotal: number },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const trimmed = trimSlashes(folderKey);
      if (trimmed !== '') {
        const folder = yield* liftResult(this.findFolder(trimmed));
        if (!folder) {
          return {
            summaries: [] as ReadonlyArray<AtomSummary>,
            missingFolder: new NotFoundError(`No folder found at key "${folderKey}"`),
            aggregateTotal: 0,
          };
        }
      }
      const all = yield* collectAtomSummariesWithDepth(trimmed, key => this.listFolderLevel(key), options.depth);
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const children = yield* liftResult(this.dataSource.searchPins(keyvaluesEqual({ parent: trimmed })));

      // One summary per folder and per object: the copy-on-write window can
      // return two records for the same entry.
      const byEntry = new Map<string, AtomSummary>();
      for (const row of children) {
        const kvs = row.metadata.keyvalues;
        if (kvs.parent !== trimmed) continue;
        if (kvs.type === 'folder') {
          byEntry.set(`folder:${kvs.path}`, { type: 'folder-summary', key: String(kvs.path) });
        } else if (this.availableExtensions.includes(String(kvs.extension))) {
          byEntry.set(`file:${kvs.path}`, { type: 'object-summary', key: String(kvs.path) });
        }
      }
      return [...byEntry.values()];
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a pinned IPFS folder holding one file; `metadata.name` is the path key.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `/data/pinList` results; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Pinata pins and unpins take no precondition, so every check is a pinList search before the '
          + 'write, and that index can lag behind writes: createObject searches for the key, updateObject '
          + 'compares the revisionId (a CID) with the newest record, and removeAtoms searches a folder for '
          + 'children before unpinning its marker.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
