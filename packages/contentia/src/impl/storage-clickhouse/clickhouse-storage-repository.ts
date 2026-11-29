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

import type { ClickHouseDataSource } from './clickhouse-datasource.js';

export interface ClickHouseStorageRepositoryOptions {
  readonly dataSource: ClickHouseDataSource;
  /** Table name. Default `contentia_storage`. */
  readonly tableName?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_TABLE = 'contentia_storage';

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

/** Rows per listing request. Listings page until a request returns no rows. */
const LIST_PAGE_SIZE = 1000;

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/** SQL injection guard for the table identifier. */
const validateIdentifier = (name: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid SQL identifier: ${name}`);
  }
};

/** A ClickHouse string literal: backslashes and single quotes escaped. */
const sqlString = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

interface StorageRow {
  path: string;
  parent: string;
  name: string;
  type: 'file' | 'folder';
  /** Fresh per created object and kept by its updates; `''` for folders. Part of the ORDER BY key. */
  rowId?: string;
  extension?: string;
  content?: string;
  /** `UInt64`. ClickHouse writes it as a JSON number or, with `output_format_json_quote_64bit_integers = 1`, a string. */
  version?: string | number;
  createdAt?: string;
  updatedAt?: string;
}

const versionOf = (row: StorageRow): number => Number(row.version ?? 0);

const revisionOf = (row: StorageRow): string | undefined =>
  row.version === undefined ? undefined : String(versionOf(row));

/** A version newer than `previous`, so every write to a key changes its revision. */
const nextVersion = (previous?: StorageRow): number => Math.max(Date.now(), previous ? versionOf(previous) + 1 : 0);

/** A fresh random row id for a created object. */
const newRowId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${
    Math.random().toString(36).slice(2, 12)
  }`;
};

/** `(a, b, …)` of ClickHouse string literals. */
const tuple = (values: readonly string[]): string => `(${values.map(sqlString).join(', ')})`;

/**
 * A {@link StorageRepository} backed by a ClickHouse `ReplacingMergeTree`
 * table. Every write is an INSERT of a whole row with a higher `version`;
 * `ReplacingMergeTree` keeps the row with the highest version per ORDER BY
 * key, and every read uses `FINAL` to see that row.
 *
 * Recommended schema (provision once via `clickhouse-client` or the UI):
 *
 * ```sql
 * CREATE TABLE contentia_storage (
 *   path       String,
 *   parent     String,
 *   name       String,
 *   type       LowCardinality(String),
 *   rowId      String DEFAULT '',
 *   extension  String DEFAULT '',
 *   content    String DEFAULT '',
 *   version    UInt64 DEFAULT toUnixTimestamp64Milli(now64()),
 *   createdAt  String DEFAULT toString(now64()),
 *   updatedAt  String DEFAULT toString(now64())
 * ) ENGINE = ReplacingMergeTree(version)
 * PRIMARY KEY (type, parent, name)
 * ORDER BY (type, parent, name, rowId);
 * ```
 *
 * ClickHouse has no unique constraint, so `createObject` inserts, then
 * verifies: each created object gets a fresh `rowId`, which is part of the
 * ORDER BY key so neither a merge nor `FINAL` folds two creates of one key
 * into one row. After its INSERT is acknowledged, a create reads every live
 * row for the key; if any row but its own is there, it deletes its own and
 * fails with `EntryAlreadyExistsError`. Of two racing creates at most one
 * succeeds, given that a read sees every INSERT acknowledged before it began
 * (true on a single node; see the README for replicated tables). While two
 * rows for a key exist, readers pick the one with the earliest `createdAt`,
 * then the lowest `rowId`.
 *
 * Wire format:
 *
 *  - Writes are `INSERT … FORMAT JSONEachRow` with an NDJSON body. Creating
 *    an object inserts its missing ancestor folder rows in the same request.
 *  - Reads are `SELECT … FROM table FINAL`, with values passed as
 *    `{name:Type}` query parameters.
 *  - `removeAtoms` sends one lightweight `DELETE` with
 *    `lightweight_deletes_sync = 2`, so the rows are gone when it returns.
 */
export class ClickHouseStorageRepository extends StorageRepository {
  private readonly dataSource: ClickHouseDataSource;
  private readonly tableName: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: ClickHouseStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      tableName = DEFAULT_TABLE,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIdentifier(tableName);
    this.dataSource = dataSource;
    this.tableName = tableName;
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

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its object row, or `null` when there is
   * none. When two creates of the key race, both rows are live until the
   * loser removes its own; every reader then picks the same one, the earliest
   * `createdAt` and then the lowest `rowId`. A failed query fails the effect;
   * it never reads as a missing row.
   */
  private findFileRow(key: string): Effect.Effect<StorageRow | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return Effect.map(
      liftResult(this.dataSource.query<StorageRow>(
        `SELECT path, parent, name, type, rowId, extension, content, version, createdAt, updatedAt
         FROM ${this.tableName} FINAL
         WHERE type = {type:String} AND parent = {parent:String} AND name = {name:String}
         ORDER BY createdAt, rowId
         LIMIT 1`,
        { type: TYPE_FILE, parent, name },
      )),
      rows => rows[0] ?? null,
    );
  }

  /** The `rowId` of every live object row for the key at (`parent`, `name`). */
  private liveRowIds(parent: string, name: string): Effect.Effect<string[], ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.query<{ rowId: string }>(
        `SELECT rowId FROM ${this.tableName} FINAL
         WHERE type = {type:String} AND parent = {parent:String} AND name = {name:String}`,
        { type: TYPE_FILE, parent, name },
      )),
      rows => rows.map(row => String(row.rowId)),
    );
  }

  /** Delete the object row a create inserted, and nothing else. */
  private deleteOwnRow(parent: string, name: string, rowId: string): Effect.Effect<void, ContentiaError> {
    return liftResult(this.dataSource.exec(
      `DELETE FROM ${this.tableName}
       WHERE (type, parent, name, rowId) IN (${tuple([TYPE_FILE, parent, name, rowId])})
       SETTINGS lightweight_deletes_sync = 2`,
    ));
  }

  /** The folder row at `path`, or `null` when there is none. */
  private findFolderRow(path: string): Effect.Effect<StorageRow | null, ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.query<StorageRow>(
        `SELECT path, parent, name, type, createdAt, updatedAt
         FROM ${this.tableName} FINAL
         WHERE type = {type:String} AND path = {path:String}
         LIMIT 1`,
        { type: TYPE_FOLDER, path },
      )),
      rows => rows[0] ?? null,
    );
  }

  /** Whether anything sits directly inside `folder` (`''` is the root). */
  private hasChildren(folder: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.query<StorageRow>(
        `SELECT path FROM ${this.tableName} FINAL WHERE parent = {parent:String} LIMIT 1`,
        { parent: folder },
      )),
      rows => rows.length > 0,
    );
  }

  /**
   * Rows for the folders on the way to `folderKey` (inclusive) that have no
   * folder row yet. One query, whatever the depth. Existing folder rows are
   * left alone, so their `createdAt` is kept.
   */
  private missingFolderRows(
    folderKey: string,
    now: string,
  ): Effect.Effect<Array<Record<string, unknown>>, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const trimmed = stripSlashes(folderKey);
      if (trimmed === '') return [];
      const segments = trimmed.split('/');
      const chain = segments.map((_, i) => segments.slice(0, i + 1).join('/'));
      const params: Record<string, string> = { type: TYPE_FOLDER };
      chain.forEach((path, i) => {
        params[`a${i}`] = path;
      });
      const existing = yield* liftResult(this.dataSource.query<{ path: string }>(
        `SELECT path FROM ${this.tableName} FINAL
         WHERE type = {type:String} AND path IN (${chain.map((_, i) => `{a${i}:String}`).join(', ')})`,
        params,
      ));
      const present = new Set(existing.map(row => row.path));
      return chain.filter(path => !present.has(path)).map(path => {
        const { parent, name } = splitPath(path);
        return {
          path,
          parent,
          name,
          type: TYPE_FOLDER,
          // One id for every folder row, so two writers creating the same folder fold into one row.
          rowId: '',
          extension: '',
          content: '',
          version: nextVersion(),
          createdAt: now,
          updatedAt: now,
        };
      });
    });
  }

  private toObject(key: string, row: StorageRow): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const extension = row.extension || this.defaultFileExtension;
      const content = yield* deserializeStorageContent(this.serializerRegistry, {
        key,
        extension,
        raw: row.content ?? '',
      });
      return {
        type: 'object',
        key: stripSlashes(key),
        createdAt: row.createdAt ?? new Date(0).toISOString(),
        updatedAt: row.updatedAt ?? new Date(0).toISOString(),
        content,
        metadata: { extension, revisionId: revisionOf(row) },
      } satisfies StorageObject;
    });
  }

  /**
   * What `removeAtoms` deletes for `key`: every row of its object (both, while
   * two creates race), or its folder row when the folder is empty.
   */
  private resolveRemoval(
    key: string,
  ): Effect.Effect<{ type: 'file' | 'folder', parent: string, name: string }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const file = yield* this.findFileRow(key);
      if (file) return { type: TYPE_FILE, parent: file.parent, name: file.name } as const;
      if (yield* this.hasChildren(key)) {
        return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
      }
      const folder = yield* this.findFolderRow(key);
      if (folder) return { type: TYPE_FOLDER, ...splitPath(key) } as const;
      return yield* Effect.fail(new NotFoundError(`ClickHouse row not found: ${key}`));
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* this.findFileRow(key);
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`ClickHouse row not found: ${key}`));
        }
        return yield* this.toObject(key, row);
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          const any = yield* liftResult(this.dataSource.query<StorageRow>(
            `SELECT path FROM ${this.tableName} FINAL LIMIT 1`,
          ));
          if (any.length === 0) {
            return yield* Effect.fail(new NotFoundError('ClickHouse root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const row = yield* this.findFolderRow(k);
        if (row) {
          return {
            type: 'folder',
            key: k,
            createdAt: row.createdAt ?? new Date(0).toISOString(),
            updatedAt: row.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // No folder row (written by another tool): a folder with children still exists.
        if (yield* this.hasChildren(k)) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`ClickHouse folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.findFileRow(key);
        if (file) return yield* this.toObject(key, file);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
      })
    );
  }

  /**
   * Insert, then verify: the object row goes in with a fresh `rowId`, then
   * the create reads every live row for the key. If another create's row is
   * there too, it deletes its own and fails with `EntryAlreadyExistsError`.
   */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const { parent, name } = splitPath(this.stripExtension(create.key));
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const existing = yield* this.findFileRow(create.key);
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${
                existing.extension || this.defaultFileExtension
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
        const now = new Date().toISOString();
        const folders = yield* this.missingFolderRows(parent, now);
        const row = {
          path: this.filePath(create.key, extension),
          parent,
          name,
          type: TYPE_FILE,
          rowId: newRowId(),
          extension,
          content: serialized,
          version: nextVersion(),
          createdAt: now,
          updatedAt: now,
        } satisfies StorageRow;
        yield* liftResult(this.dataSource.insertRows(this.tableName, [...folders, row]));

        const live = yield* this.liveRowIds(parent, name);
        if (!live.includes(row.rowId)) {
          // Reads don't see acknowledged inserts, so the check below would prove nothing.
          yield* Effect.ignore(this.deleteOwnRow(parent, name, row.rowId));
          return yield* Effect.fail(
            new InternalError(
              `ClickHouse did not return the row just inserted for "${create.key}"; a create can't be verified. `
                + 'Replicated tables need insert_quorum and select_sequential_consistency.',
            ),
          );
        }
        if (live.some(id => id !== row.rowId)) {
          const cleanup = yield* Effect.result(this.deleteOwnRow(parent, name, row.rowId));
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              Result.isSuccess(cleanup)
                ? `A concurrent create of "${create.key}" got there first`
                : `A concurrent create of "${create.key}" got there first, and removing this create's row failed: `
                  + cleanup.failure.message,
              Result.isFailure(cleanup) ? { cause: cleanup.failure } : undefined,
            ),
          );
        }
        return yield* this.toObject(create.key, row);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRow(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`ClickHouse row not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        const current = revisionOf(existing);
        if (expected !== undefined && expected !== current) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `ClickHouse object "${update.key}" is at revision ${current}, not ${expected}`,
            ),
          );
        }
        if (!update.content) return yield* this.toObject(update.key, existing);
        const extension = existing.extension || this.defaultFileExtension;
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: update.key,
          extension,
          content: update.content,
        });
        // A newer version of the same row id replaces the row; FINAL reads see it at once.
        yield* liftResult(this.dataSource.insertRows(this.tableName, [{
          path: existing.path,
          parent: existing.parent,
          name: existing.name,
          type: TYPE_FILE,
          rowId: existing.rowId ?? '',
          extension,
          content: serialized,
          version: nextVersion(existing),
          createdAt: existing.createdAt ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRow(create.key);
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: create.key, content: create.content, metadata: create.metadata }),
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
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        const folders = yield* this.missingFolderRows(k, new Date().toISOString());
        if (folders.length > 0) yield* liftResult(this.dataSource.insertRows(this.tableName, folders));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let skipped = 0;
        const targets: Array<{ key: string, type: 'file' | 'folder', parent: string, name: string }> = [];
        for (const key of keys) {
          const k = stripSlashes(key);
          if (k === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const target = yield* Effect.result(this.resolveRemoval(k));
          if (Result.isFailure(target)) {
            yield* emit.recoverableError(target.failure);
            skipped += 1;
            continue;
          }
          targets.push({ key: k, ...target.success });
        }
        if (targets.length === 0) return { removed: 0, skipped };

        // One lightweight DELETE for every resolved key. `(type, parent, name)`
        // keeps an object from matching a folder of the same name, and takes
        // every row of the key, whatever its extension or row id.
        const tuples = targets.map(t => tuple([t.type, t.parent, t.name])).join(', ');
        const deleted = yield* Effect.result(liftResult(this.dataSource.exec(
          `DELETE FROM ${this.tableName}
           WHERE (type, parent, name) IN (${tuples})
           SETTINGS lightweight_deletes_sync = 2`,
        )));
        if (Result.isFailure(deleted)) {
          for (const _target of targets) yield* emit.recoverableError(deleted.failure);
          return { removed: 0, skipped: skipped + targets.length };
        }
        for (const t of targets) yield* emit.data(t.key);
        return { removed: targets.length, skipped };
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

  /**
   * The direct children of one folder: `SELECT … FINAL WHERE parent = …`
   * in pages of {@link LIST_PAGE_SIZE}, until a page comes back empty. A
   * short page doesn't end the listing: a server profile with
   * `max_result_rows` and `result_overflow_mode = 'break'` cuts pages short.
   * Pages are ordered by the whole ORDER BY key, so they can't overlap, and a
   * key with two racing object rows is listed once.
   */
  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const parent = stripSlashes(folderKey);
      const rows: StorageRow[] = [];
      for (;;) {
        const page = yield* liftResult(this.dataSource.query<StorageRow>(
          `SELECT path, parent, name, type, extension
           FROM ${this.tableName} FINAL
           WHERE parent = {parent:String}
           ORDER BY type, name, rowId
           LIMIT ${LIST_PAGE_SIZE} OFFSET ${rows.length}`,
          { parent },
        ));
        if (page.length === 0) break;
        rows.push(...page);
      }
      const seen = new Set<string>();
      const summaries: AtomSummary[] = [];
      for (const row of rows) {
        const callerKey = row.parent === '' ? row.name : `${row.parent}/${row.name}`;
        const summary: AtomSummary = row.type === TYPE_FILE
          ? { type: 'object-summary', key: callerKey }
          : { type: 'folder-summary', key: callerKey };
        const identity = `${summary.type}\u0000${summary.key}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        summaries.push(summary);
      }
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one row in a ClickHouse ReplacingMergeTree table; the extension is stored in the `extension` column.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over the full folder listing.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'ifAbsent: ClickHouse has no unique constraint, so a create inserts its row under a fresh '
          + "row id, then reads every live row of the key and backs out when another create's row is there. Of "
          + 'two racing creates at most one succeeds, as long as a read sees every insert acknowledged before it '
          + 'began: true on one node, and on replicated tables with insert_quorum, insert_quorum_parallel = 0 and '
          + 'select_sequential_consistency = 1. ifVersion: no compare-and-set; the version is checked, then a '
          + 'newer row is inserted, and a merge drops the replaced version, so a lost race cannot be undone. '
          + 'ifEmpty: the emptiness check and the lightweight DELETE are separate statements.',
        ifAbsent: 'enforced',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
