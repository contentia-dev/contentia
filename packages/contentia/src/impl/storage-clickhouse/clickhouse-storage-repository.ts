import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  ContentiaError,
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
 *   extension  String DEFAULT '',
 *   content    String DEFAULT '',
 *   version    UInt64 DEFAULT toUnixTimestamp64Milli(now64()),
 *   createdAt  String DEFAULT toString(now64()),
 *   updatedAt  String DEFAULT toString(now64())
 * ) ENGINE = ReplacingMergeTree(version)
 * PRIMARY KEY (type, parent, name)
 * ORDER BY (type, parent, name);
 * ```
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

  private serializerFor(
    extension: string,
  ): Effect.Effect<NonNullable<StorageSerializerRegistry[string]>, ContentiaError> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      return Effect.fail(
        new BadRequestError(
          `No serializer found for file extension: .${ext}. `
            + `Available formats: ${this.availableExtensions.join(', ')}`,
        ),
      );
    }
    return Effect.succeed(serializer);
  }

  private serialize(extension: string, content: StorageObjectContent): Effect.Effect<string, ContentiaError> {
    return Effect.flatMap(this.serializerFor(extension), serializer =>
      Effect.tryPromise({
        try: () => serializer.serializeDocumentFileContents(content, {}),
        catch: cause =>
          cause instanceof ContentiaError
            ? cause
            : new InvalidData(`Could not serialize content as .${extension}`, { cause }),
      }));
  }

  private deserialize(extension: string, raw: string): Effect.Effect<StorageObjectContent, ContentiaError> {
    return Effect.flatMap(this.serializerFor(extension), serializer =>
      Effect.tryPromise({
        try: () => serializer.deserializeDocumentFileContents(raw, {}),
        catch: cause =>
          cause instanceof ContentiaError
            ? cause
            : new InvalidData(`Could not parse stored .${extension} content`, { cause }),
      }));
  }

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its object row, or `null` when there is
   * none. A failed query fails the effect; it never reads as a missing row.
   */
  private findFileRow(key: string): Effect.Effect<StorageRow | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return Effect.map(
      liftResult(this.dataSource.query<StorageRow>(
        `SELECT path, parent, name, type, extension, content, version, createdAt, updatedAt
         FROM ${this.tableName} FINAL
         WHERE type = {type:String} AND parent = {parent:String} AND name = {name:String}
         LIMIT 1`,
        { type: TYPE_FILE, parent, name },
      )),
      rows => rows[0] ?? null,
    );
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
      const content = yield* this.deserialize(extension, row.content ?? '');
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

  /** What `removeAtoms` deletes for `key`: its object row, or its folder row when the folder is empty. */
  private resolveRemoval(key: string): Effect.Effect<{ type: 'file' | 'folder', path: string }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const file = yield* this.findFileRow(key);
      if (file) return { type: TYPE_FILE, path: file.path } as const;
      if (yield* this.hasChildren(key)) {
        return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
      }
      const folder = yield* this.findFolderRow(key);
      if (folder) return { type: TYPE_FOLDER, path: key } as const;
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

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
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
        const serialized = yield* this.serialize(extension, create.content);
        const now = new Date().toISOString();
        const folders = yield* this.missingFolderRows(parent, now);
        yield* liftResult(this.dataSource.insertRows(this.tableName, [...folders, {
          path: this.filePath(create.key, extension),
          parent,
          name,
          type: TYPE_FILE,
          extension,
          content: serialized,
          version: nextVersion(),
          createdAt: now,
          updatedAt: now,
        }]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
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
        const serialized = yield* this.serialize(extension, update.content);
        // A newer version replaces the row; FINAL reads see it at once.
        yield* liftResult(this.dataSource.insertRows(this.tableName, [{
          path: existing.path,
          parent: existing.parent,
          name: existing.name,
          type: TYPE_FILE,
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
        const targets: Array<{ key: string, type: 'file' | 'folder', path: string }> = [];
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

        // One lightweight DELETE for every resolved row. `(type, path)`
        // keeps an object path from matching a folder of the same name.
        const tuples = targets.map(t => `(${sqlString(t.type)}, ${sqlString(t.path)})`).join(', ');
        const deleted = yield* Effect.result(liftResult(this.dataSource.exec(
          `DELETE FROM ${this.tableName}
           WHERE (type, path) IN (${tuples})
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
           ORDER BY type, name
           LIMIT ${LIST_PAGE_SIZE} OFFSET ${rows.length}`,
          { parent },
        ));
        if (page.length === 0) break;
        rows.push(...page);
      }
      const summaries: AtomSummary[] = rows.map(row => {
        const callerKey = row.parent === '' ? row.name : `${row.parent}/${row.name}`;
        return row.type === TYPE_FILE
          ? { type: 'object-summary', key: callerKey }
          : { type: 'folder-summary', key: callerKey };
      });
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
    });
  }
}
