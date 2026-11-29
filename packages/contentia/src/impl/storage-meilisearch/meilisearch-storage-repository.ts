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
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import { eqFilter, type MeiliDataSource, type MeiliDocument } from './meilisearch-datasource.js';

export interface MeiliStorageRepositoryOptions {
  readonly dataSource: MeiliDataSource;
  /** Index name. Default `contentia_storage`. */
  readonly indexUid?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_INDEX = 'contentia_storage';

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

/**
 * The `parent` of documents at the root. Meilisearch's docs don't cover
 * filtering on an empty string, so the root gets a value no trimmed folder
 * path can take.
 */
const ROOT_PARENT = '/';

/** Documents per `documents/fetch` page. */
const FETCH_PAGE_SIZE = 1000;

/** Meilisearch rejects primary key values longer than this. */
const MAX_ID_BYTES = 511;

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/** The `parent` value stored for children of `folder` (`''` is the root). */
const parentValue = (folder: string): string => (folder === '' ? ROOT_PARENT : folder);

/** Every folder above `key`: `a/b/leaf` → `['a', 'a/b']`. */
const ancestorsOf = (key: string): string[] => {
  const segments = stripSlashes(key).split('/');
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'));
};

/** UTF-8 → unpadded base64url, whose alphabet (`A-Z a-z 0-9 - _`) is a valid Meilisearch id. */
const base64Url = (s: string): string => {
  let binary = '';
  for (const byte of new TextEncoder().encode(s)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** An opaque token, fresh on every write. `crypto.randomUUID` is available on Node, Workers, Bun and Deno. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const validateIndexUid = (name: string): void => {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new BadRequestError(`Invalid MeiliSearch index UID: ${name}`);
  }
};

/**
 * A {@link StorageRepository} backed by a single MeiliSearch index.
 * Documents have:
 *
 *     id: f_<base64url(path)> | d_<base64url(path)>   (the primary key)
 *     type: 'file' | 'folder'
 *     parent: <parent-path>   ("/" for the root)
 *     name: <leaf-name>
 *     path: <full path>       (files include the extension)
 *     extension?: string
 *     content?: string
 *     revision?: string       (files: a random token, new on every write)
 *     createdAt, updatedAt
 *
 * Meilisearch ids may only hold `A-Z a-z 0-9 - _`, so the path is
 * base64url-encoded into the id.
 *
 * Six MeiliSearch-specific behaviours shape the wire format:
 *
 *  - **Tasks API**. Every write returns a task uid; the data source
 *    auto-polls until success. The repository's contract methods
 *    `await` as usual, but the async-by-default model lives inside
 *    `mutateAndAwait` at the data-source layer.
 *
 *  - **Lookups by primary key**. `getObject` GETs the document for each
 *    registered extension in parallel; folders are one GET.
 *
 *  - **Bulk delete via primary-key array**. `removeAtoms(N)` ships as
 *    one POST to `/documents/delete-batch` with `[id1, id2, …, idN]`
 *    body.
 *
 *  - **Listings via documents fetch** — `POST /indexes/{name}/documents/fetch`
 *    with `{filter: 'parent = "notes"', offset, limit}`, paged to the end.
 *    Search would stop at `maxTotalHits`.
 *
 *  - **Case-insensitive filters** — `=` on strings ignores case, so a
 *    listing keeps only exact `parent` matches.
 *
 *  - **Index initialisation up front** — the repository's first call
 *    issues `POST /indexes` with the primary key + filterable attrs.
 *    Subsequent calls skip this via cached state.
 *
 * Creating an object or folder also writes a folder document for every
 * missing ancestor, so `a/b/leaf` makes `a` and `a/b` show up in listings.
 */
export class MeiliStorageRepository extends StorageRepository {
  private readonly dataSource: MeiliDataSource;
  private readonly indexUid: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;
  private indexEnsured = false;

  constructor(options: MeiliStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      indexUid = DEFAULT_INDEX,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIndexUid(indexUid);
    this.dataSource = dataSource;
    this.indexUid = indexUid;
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

  /**
   * Ensure the index exists with the expected primary key + filterable
   * attributes. Idempotent — called once per data-source lifetime then
   * cached.
   */
  private async ensureIndex(): Promise<ContentiaResult<void>> {
    if (this.indexEnsured) return Result.succeed(undefined);
    const created = await this.dataSource.ensureIndex(this.indexUid, 'id');
    if (Result.isFailure(created)) return Result.fail(created.failure);
    const filterable = await this.dataSource.updateFilterableAttributes(
      this.indexUid,
      ['type', 'parent', 'name', 'extension'],
    );
    if (Result.isFailure(filterable)) return Result.fail(filterable.failure);
    this.indexEnsured = true;
    return Result.succeed(undefined);
  }

  private documentId(type: 'file' | 'folder', path: string): ContentiaResult<string> {
    const id = `${type === TYPE_FILE ? 'f' : 'd'}_${base64Url(path)}`;
    if (new TextEncoder().encode(id).byteLength > MAX_ID_BYTES) {
      return Result.fail(new BadRequestError(`Path is too long for a MeiliSearch document id: ${path}`));
    }
    return Result.succeed(id);
  }

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /** GET one document by type and path; `null` when it doesn't exist. */
  private async getDocument(type: 'file' | 'folder', path: string): Promise<ContentiaResult<MeiliDocument | null>> {
    const id = this.documentId(type, path);
    if (Result.isFailure(id)) return Result.fail(id.failure);
    const doc = await this.dataSource.getDocument(this.indexUid, id.success);
    if (Result.isFailure(doc)) return Result.fail(doc.failure);
    return Result.succeed(doc.success?.type === type ? doc.success : null);
  }

  /**
   * Resolve an extension-free key to its file document: one GET per
   * registered extension, in parallel. `null` means the key doesn't exist;
   * a failed lookup is returned as its error.
   */
  private async findFileDoc(key: string): Promise<ContentiaResult<MeiliDocument | null>> {
    const ensured = await this.ensureIndex();
    if (Result.isFailure(ensured)) return Result.fail(ensured.failure);
    const probes = await Promise.all(
      this.availableExtensions.map(ext => this.getDocument(TYPE_FILE, this.filePath(key, ext))),
    );
    for (const probe of probes) {
      if (Result.isFailure(probe)) return Result.fail(probe.failure);
      if (probe.success) return Result.succeed(probe.success);
    }
    return Result.succeed(null);
  }

  /**
   * The direct children of `folder`, read with `documents/fetch` and paged
   * until a page comes back short. Filters on strings are case-insensitive,
   * so only exact `parent` matches are kept. Stops early once `limit`
   * matches are found.
   */
  private async listChildren(folder: string, limit = Infinity): Promise<ContentiaResult<MeiliDocument[]>> {
    const ensured = await this.ensureIndex();
    if (Result.isFailure(ensured)) return Result.fail(ensured.failure);
    const parent = parentValue(folder);
    const children: MeiliDocument[] = [];
    for (let offset = 0;; offset += FETCH_PAGE_SIZE) {
      const page = await this.dataSource.fetchDocuments(this.indexUid, {
        filter: eqFilter('parent', parent),
        offset,
        limit: FETCH_PAGE_SIZE,
      });
      if (Result.isFailure(page)) return Result.fail(page.failure);
      for (const doc of page.success.results) {
        if (doc.parent !== parent) continue;
        children.push(doc);
        if (children.length >= limit) return Result.succeed(children);
      }
      if (page.success.results.length < FETCH_PAGE_SIZE) return Result.succeed(children);
    }
  }

  private async buildFolderDoc(path: string, now: string): Promise<ContentiaResult<MeiliDocument>> {
    const id = this.documentId(TYPE_FOLDER, path);
    if (Result.isFailure(id)) return Result.fail(id.failure);
    const { parent, name } = splitPath(path);
    return Result.succeed({
      id: id.success,
      type: TYPE_FOLDER,
      parent: parentValue(parent),
      name,
      path,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** Folder documents for each of `paths` that has none yet. Idempotent. */
  private async missingFolderDocs(paths: readonly string[]): Promise<ContentiaResult<MeiliDocument[]>> {
    const existing = await Promise.all(paths.map(p => this.getDocument(TYPE_FOLDER, p)));
    const now = new Date().toISOString();
    const docs: MeiliDocument[] = [];
    for (let i = 0; i < paths.length; i++) {
      const probe = existing[i]!;
      if (Result.isFailure(probe)) return Result.fail(probe.failure);
      if (probe.success) continue;
      const doc = await this.buildFolderDoc(paths[i]!, now);
      if (Result.isFailure(doc)) return Result.fail(doc.failure);
      docs.push(doc.success);
    }
    return Result.succeed(docs);
  }

  private buildFileDoc(
    key: string,
    extension: string,
    serialized: string,
    createdAt: string,
  ): ContentiaResult<MeiliDocument> {
    const path = this.filePath(key, extension);
    const id = this.documentId(TYPE_FILE, path);
    if (Result.isFailure(id)) return Result.fail(id.failure);
    const { parent, name } = splitPath(this.stripExtension(key));
    return Result.succeed({
      id: id.success,
      type: TYPE_FILE,
      parent: parentValue(parent),
      name,
      path,
      extension,
      content: serialized,
      revision: newRevision(),
      createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const doc = yield* liftResult(this.findFileDoc(key));
        if (!doc) {
          return yield* Effect.fail(new NotFoundError(`MeiliSearch file not found: ${key}`));
        }
        const extension = doc.extension ?? this.defaultFileExtension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: doc.content ?? '',
        });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: doc.createdAt ?? new Date(0).toISOString(),
          updatedAt: doc.updatedAt ?? new Date(0).toISOString(),
          content,
          metadata: { extension, ...(doc.revision ? { revisionId: doc.revision } : {}) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.ensureIndex());
        const k = stripSlashes(key);
        if (k === '') {
          const probe = yield* liftResult(this.dataSource.fetchDocuments(this.indexUid, { limit: 1 }));
          if (probe.results.length === 0) {
            return yield* Effect.fail(new NotFoundError('MeiliSearch root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* liftResult(this.getDocument(TYPE_FOLDER, k));
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // Implicit folder — any child without a folder document above it?
        const children = yield* liftResult(this.listChildren(k, 1));
        if (children.length > 0) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`MeiliSearch folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.findFileDoc(key));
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
        const existing = yield* liftResult(this.findFileDoc(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${
                existing.extension ?? this.defaultFileExtension
              }`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const file = yield* Effect.fromResult(
          this.buildFileDoc(create.key, extension, serialized, new Date().toISOString()),
        );
        const folders = yield* liftResult(this.missingFolderDocs(ancestorsOf(this.stripExtension(create.key))));
        yield* liftResult(this.dataSource.upsertDocuments(this.indexUid, [...folders, file]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileDoc(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`MeiliSearch file not found: ${update.key}`));
        }
        if (update.content) {
          // Checked here, then written: Meilisearch has no conditional write.
          const revisionId = update.metadata?.revisionId;
          if (revisionId !== undefined && revisionId !== existing.revision) {
            return yield* Effect.fail(
              new VersionMismatchError(`MeiliSearch file ${update.key} changed since revision ${revisionId}`),
            );
          }
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension ?? this.defaultFileExtension,
            content: update.content,
          });
          // PUT documents upserts by primary key.
          yield* liftResult(this.dataSource.upsertDocuments(this.indexUid, [{
            ...existing,
            content: serialized,
            revision: newRevision(),
            updatedAt: new Date().toISOString(),
          }]));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileDoc(create.key));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const file = yield* Effect.fromResult(
          this.buildFileDoc(create.key, extension, serialized, existing?.createdAt ?? new Date().toISOString()),
        );
        const folders = existing
          ? []
          : yield* liftResult(this.missingFolderDocs(ancestorsOf(this.stripExtension(create.key))));
        yield* liftResult(this.dataSource.upsertDocuments(this.indexUid, [...folders, file]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.ensureIndex());
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        // Idempotent: only folders without a document get one, so an
        // existing folder keeps its timestamps.
        const folders = yield* liftResult(this.missingFolderDocs([...ancestorsOf(k), k]));
        yield* liftResult(this.dataSource.upsertDocuments(this.indexUid, folders));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * `removeAtoms(N)` ships as ONE POST to
   * `/indexes/{uid}/documents/delete-batch` with the full primary-key
   * array. Returns one task uid; the data source polls until the task
   * finishes. A folder is deleted only when it has no children.
   */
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

        type Resolved = { key: string, id: string } | { key: string, error: ContentiaError };

        // ── Round-trip 1: resolve every key to a document id, or to why it can't be deleted.
        const resolved = yield* Effect.promise(() =>
          Promise.all(cleanKeys.map(async (k): Promise<Resolved> => {
            const file = await this.findFileDoc(k);
            if (Result.isFailure(file)) return { key: k, error: file.failure };
            if (file.success) return { key: k, id: file.success.id };
            const [folder, children] = await Promise.all([
              this.getDocument(TYPE_FOLDER, k),
              this.listChildren(k, 1),
            ]);
            if (Result.isFailure(folder)) return { key: k, error: folder.failure };
            if (Result.isFailure(children)) return { key: k, error: children.failure };
            if (children.success.length > 0) {
              return { key: k, error: new ForbiddenError(`Refusing to delete non-empty folder "${k}"`) };
            }
            if (folder.success) return { key: k, id: folder.success.id };
            return { key: k, error: new NotFoundError(`MeiliSearch file not found: ${k}`) };
          }))
        );

        const found = resolved.filter((r): r is { key: string, id: string } => 'id' in r);
        const failed = resolved.filter((r): r is { key: string, error: ContentiaError } => 'error' in r);

        // ── Round-trip 2: ONE bulk-delete POST with the ID array.
        // The data source's `mutateAndAwait` blocks on the task uid
        // until the batch succeeds.
        if (found.length > 0) {
          yield* liftResult(this.dataSource.deleteDocumentsBatch(this.indexUid, found.map(f => f.id)));
        }

        for (const f of found) yield* emit.data(f.key);
        for (const f of failed) yield* emit.recoverableError(f.error);
        return { removed: found.length, skipped: skipped0 + failed.length };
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

  /** One paged `documents/fetch` per folder level, filtered on `parent`. */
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
      const parent = stripSlashes(folderKey);
      const children = yield* liftResult(this.listChildren(parent));
      const callerPrefix = parent === '' ? '' : `${parent}/`;
      const summaries: AtomSummary[] = children.map(doc =>
        doc.type === TYPE_FILE
          ? { type: 'object-summary', key: callerPrefix + doc.name }
          : { type: 'folder-summary', key: callerPrefix + doc.name }
      );
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one MeiliSearch document with `type=file` and the extension in a separate field.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over every document in the folder; MeiliSearch offset/limit not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Each precondition is a read, then a queued write: Meilisearch adds, replaces and deletes '
          + 'documents with no condition on their current state, so a write that lands in between goes '
          + 'undetected.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
