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

import { type LibSqlArg, LibSqlDataSource, rowToObject } from './libsql-datasource.js';

export interface LibSqlStorageRepositoryOptions {
  readonly dataSource: LibSqlDataSource;
  /**
   * The table holding storage rows. Default `contentia_storage`. The
   * name is validated against the SQL-injection regex below before
   * being interpolated.
   */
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

/** The server's clock as an ISO 8601 UTC timestamp with milliseconds, the format of the timestamp columns. */
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/** SQL-injection guard: only allow plain identifiers. */
const validateIdentifier = (name: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid SQL identifier: ${name}`);
  }
};

/** A fresh opaque revision for every write. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

interface StorageRow {
  Path: string;
  Parent: string;
  Name: string;
  Type: 'file' | 'folder';
  Extension?: string | null;
  Content?: string | null;
  Revision?: string | null;
  CreatedAt?: string | null;
  UpdatedAt?: string | null;
}

const optionalText = (value: unknown): string | null => value === null || value === undefined ? null : String(value);

const decodeRow = (cols: Array<{ name: string }>, row: LibSqlArg[]): StorageRow => {
  const obj = rowToObject(cols, row);
  return {
    Path: String(obj['Path'] ?? ''),
    Parent: String(obj['Parent'] ?? ''),
    Name: String(obj['Name'] ?? ''),
    Type: obj['Type'] === TYPE_FILE ? TYPE_FILE : TYPE_FOLDER,
    Extension: optionalText(obj['Extension']),
    Content: optionalText(obj['Content']),
    Revision: optionalText(obj['Revision']),
    CreatedAt: optionalText(obj['CreatedAt']),
    UpdatedAt: optionalText(obj['UpdatedAt']),
  };
};

/** The row's timestamps, leaving out any that are missing. */
const timestampsOf = (row: StorageRow): { createdAt?: string, updatedAt?: string } => ({
  ...(row.CreatedAt ? { createdAt: row.CreatedAt } : {}),
  ...(row.UpdatedAt ? { updatedAt: row.UpdatedAt } : {}),
});

/** What `removeAtoms` resolved one key to. */
type RemovalPlan = { key: string, kind: 'file' | 'folder', path: string };

/**
 * A {@link StorageRepository} backed by a libSQL database (Turso Cloud,
 * sqld self-hosted, Fly libSQL, anything that speaks hrana). The wire
 * shape — `POST /v2/pipeline` with typed argument objects and conditional
 * `batch` requests — is structurally distinct from Cloudflare D1's
 * `/query` endpoint, even though both back stores are SQLite.
 *
 * Schema (call this once via the SQL console or migration tool — the
 * repository never runs DDL):
 *
 * ```sql
 * CREATE TABLE contentia_storage (
 *   Path      TEXT PRIMARY KEY,
 *   Parent    TEXT NOT NULL,
 *   Name      TEXT NOT NULL,
 *   Type      TEXT NOT NULL CHECK (Type IN ('file', 'folder')),
 *   Extension TEXT,
 *   Content   TEXT,
 *   Revision  TEXT,
 *   CreatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 *   UpdatedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 *   UNIQUE (Type, Parent, Name)
 * );
 * CREATE INDEX contentia_storage_parent_idx ON contentia_storage (Parent);
 * ```
 *
 * Every multi-statement write (an object plus its ancestor folder rows, or
 * the deletes of `removeAtoms`) is one `batch` request wrapped in
 * `BEGIN` / `COMMIT`, so it is applied completely or not at all.
 *
 * `CreatedAt` and `UpdatedAt` are set by the server's clock: a new row
 * takes both from the column defaults, and every write to an object sets
 * `UpdatedAt` and leaves `CreatedAt` alone.
 */
export class LibSqlStorageRepository extends StorageRepository {
  private readonly dataSource: LibSqlDataSource;
  private readonly tableName: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: LibSqlStorageRepositoryOptions) {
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
    this.tableName = tableName;
    this.dataSource = dataSource;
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
   * Resolve an extension-free key to its file row. One `execute` round-trip.
   * Succeeds with `null` only when the query ran and found no row; a failed
   * query is returned as its error.
   */
  private async findFileRow(key: string): Promise<ContentiaResult<StorageRow | null>> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const result = await this.dataSource.execute(
      `SELECT Path, Parent, Name, Type, Extension, Content, Revision, CreatedAt, UpdatedAt
       FROM ${this.tableName}
       WHERE Type = ? AND Parent = ? AND Name = ?
       LIMIT 1`,
      [TYPE_FILE, parent, name],
    );
    if (Result.isFailure(result)) return Result.fail(result.failure);
    const row = result.success.rows[0];
    return Result.succeed(row ? decodeRow(result.success.cols, row) : null);
  }

  /** A folder exists if it has a folder row or any row has it as `Parent`. */
  private async hasFolder(key: string): Promise<ContentiaResult<boolean>> {
    const k = stripSlashes(key);
    const r = k === ''
      ? await this.dataSource.execute(`SELECT 1 FROM ${this.tableName} LIMIT 1`, [])
      : await this.dataSource.execute(
        `SELECT 1 FROM ${this.tableName}
         WHERE (Path = ? AND Type = ?)
            OR Parent = ?
         LIMIT 1`,
        [k, TYPE_FOLDER, k],
      );
    if (Result.isFailure(r)) return Result.fail(r.failure);
    return Result.succeed(r.success.rows.length > 0);
  }

  /** The folder row at `key`, or `null` when the folder has no row of its own. */
  private async findFolderRow(key: string): Promise<ContentiaResult<StorageRow | null>> {
    const r = await this.dataSource.execute(
      `SELECT Path, Parent, Name, Type, CreatedAt, UpdatedAt
       FROM ${this.tableName}
       WHERE Path = ? AND Type = ?
       LIMIT 1`,
      [key, TYPE_FOLDER],
    );
    if (Result.isFailure(r)) return Result.fail(r.failure);
    const row = r.success.rows[0];
    return Result.succeed(row ? decodeRow(r.success.cols, row) : null);
  }

  private async hasChildren(key: string): Promise<ContentiaResult<boolean>> {
    const r = await this.dataSource.execute(
      `SELECT 1 FROM ${this.tableName} WHERE Parent = ? LIMIT 1`,
      [key],
    );
    if (Result.isFailure(r)) return Result.fail(r.failure);
    return Result.succeed(r.success.rows.length > 0);
  }

  /**
   * Idempotent `INSERT`s for `folderKey` and every folder above it, so a
   * nested key shows up in its ancestors' listings.
   */
  private folderChainStatements(folderKey: string): Array<{ sql: string, args: unknown[] }> {
    const k = stripSlashes(folderKey);
    if (k === '') return [];
    const segments = k.split('/');
    return segments.map((name, i) => ({
      sql: `INSERT INTO ${this.tableName} (Path, Parent, Name, Type)
            VALUES (?, ?, ?, ?)
            ON CONFLICT DO NOTHING`,
      args: [segments.slice(0, i + 1).join('/'), segments.slice(0, i).join('/'), name, TYPE_FOLDER],
    }));
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* liftResult(this.findFileRow(key));
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`libSQL row not found: ${key}`));
        }
        const extension = row.Extension ?? this.defaultFileExtension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: row.Content ?? '',
        });
        const callerKey = row.Parent === '' ? row.Name : `${row.Parent}/${row.Name}`;
        return {
          type: 'object',
          key: callerKey,
          ...timestampsOf(row),
          content,
          metadata: row.Revision ? { extension, revisionId: row.Revision } : { extension },
        } satisfies StorageObject;
      })
    );
  }

  /**
   * A folder with a row of its own reports that row's timestamps. The root,
   * and a folder that exists only through its children, have none.
   */
  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        const row = k === '' ? null : yield* liftResult(this.findFolderRow(k));
        if (row) return { type: 'folder', key, ...timestampsOf(row) } satisfies Folder;
        const exists = yield* liftResult(this.hasFolder(key));
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`libSQL folder not found: ${key || '<root>'}`));
        }
        return { type: 'folder', key } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const row = yield* liftResult(this.findFileRow(key));
        if (row) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const folder = yield* liftResult(this.hasFolder(key));
        if (folder) return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return yield* Effect.fail(new NotFoundError(`libSQL path not found: ${key}`));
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
        const existing = yield* liftResult(this.findFileRow(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${
                existing.Extension ?? this.defaultFileExtension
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
        const path = this.filePath(create.key, extension);

        // The ancestor folders and the object in one transaction. A concurrent
        // create of the same key, with any extension, fails the INSERT on the
        // (Type, Parent, Name) constraint, which surfaces as
        // EntryAlreadyExistsError and rolls the folder rows back with it.
        yield* liftResult(this.dataSource.batch([
          ...this.folderChainStatements(parent),
          {
            sql: `INSERT INTO ${this.tableName} (Path, Parent, Name, Type, Extension, Content, Revision)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [path, parent, name, TYPE_FILE, extension, serialized, newRevision()],
          },
        ]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileRow(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`libSQL row not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.Revision) {
          return yield* Effect.fail(
            new VersionMismatchError(`"${update.key}" changed since revision ${expected}`),
          );
        }
        if (update.content) {
          const extension = existing.Extension ?? this.defaultFileExtension;
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          // With a revision the UPDATE only matches the row it was read at,
          // so a write that lost a race affects no row.
          const set = `UPDATE ${this.tableName} SET Content = ?, Revision = ?, UpdatedAt = ${NOW} WHERE Path = ?`;
          const written = yield* liftResult(this.dataSource.execute(
            expected === undefined ? set : `${set} AND Revision = ?`,
            expected === undefined
              ? [serialized, newRevision(), existing.Path]
              : [serialized, newRevision(), existing.Path, expected],
          ));
          if (written.affected_row_count === 0) {
            const now = yield* liftResult(this.findFileRow(update.key));
            if (!now) return yield* Effect.fail(new NotFoundError(`libSQL row not found: ${update.key}`));
            return yield* Effect.fail(
              new VersionMismatchError(`"${update.key}" changed since revision ${expected ?? existing.Revision}`),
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
        const { parent, name } = splitPath(this.stripExtension(create.key));
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const existing = yield* liftResult(this.findFileRow(create.key));
        const extension = existing?.Extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const path = existing?.Path ?? this.filePath(create.key, extension);
        yield* liftResult(this.dataSource.batch([
          ...this.folderChainStatements(parent),
          {
            sql: `INSERT INTO ${this.tableName} (Path, Parent, Name, Type, Extension, Content, Revision)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(Path) DO UPDATE SET
                    Content = excluded.Content, Extension = excluded.Extension, Revision = excluded.Revision,
                    UpdatedAt = ${NOW}`,
            args: [path, parent, name, TYPE_FILE, extension, serialized, newRevision()],
          },
        ]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        yield* liftResult(this.dataSource.batch(this.folderChainStatements(k)));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * Resolves every key, then deletes all resolved rows in one transaction:
   * either every delete is applied or none is. Missing keys and non-empty
   * folders are skipped with a recoverable error. A folder whose children
   * are deleted in the same call is empty by the time its own delete runs.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let skipped = 0;
        const plans: RemovalPlan[] = [];

        for (const rawKey of keys) {
          const key = stripSlashes(rawKey);
          if (key === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const file = yield* Effect.promise(() => this.findFileRow(key));
          if (Result.isFailure(file)) {
            yield* emit.recoverableError(file.failure);
            skipped += 1;
            continue;
          }
          if (file.success) {
            plans.push({ key, kind: 'file', path: file.success.Path });
            continue;
          }
          const folderRow = yield* Effect.promise(() => this.findFolderRow(key));
          if (Result.isFailure(folderRow)) {
            yield* emit.recoverableError(folderRow.failure);
            skipped += 1;
            continue;
          }
          if (folderRow.success !== null) {
            plans.push({ key, kind: 'folder', path: key });
            continue;
          }
          // No row of its own: a folder only through its children, which this
          // call can't remove along with it.
          const children = yield* Effect.promise(() => this.hasChildren(key));
          if (Result.isFailure(children)) {
            yield* emit.recoverableError(children.failure);
            skipped += 1;
            continue;
          }
          yield* emit.recoverableError(
            children.success
              ? new ForbiddenError(`Refusing to delete non-empty folder "${key}"`)
              : new NotFoundError(`libSQL row not found: ${key}`),
          );
          skipped += 1;
        }

        if (plans.length === 0) return { removed: 0, skipped };

        // Files first, then folders deepest first, so a folder emptied by this
        // call passes its own "no children" condition.
        const depth = (p: string): number => p.split('/').length;
        const ordered = [
          ...plans.filter(p => p.kind === 'file'),
          ...plans.filter(p => p.kind === 'folder').sort((a, b) => depth(b.path) - depth(a.path)),
        ];
        const results = yield* liftResult(this.dataSource.batch(ordered.map(plan =>
          plan.kind === 'file'
            ? { sql: `DELETE FROM ${this.tableName} WHERE Path = ?`, args: [plan.path] }
            : {
              sql: `DELETE FROM ${this.tableName}
                    WHERE Path = ? AND Type = ?
                      AND NOT EXISTS (SELECT 1 FROM ${this.tableName} WHERE Parent = ?)`,
              args: [plan.path, TYPE_FOLDER, plan.path],
            }
        )));

        let removed = 0;
        for (let i = 0; i < ordered.length; i += 1) {
          const plan = ordered[i]!;
          if ((results[i]?.affected_row_count ?? 0) > 0) {
            yield* emit.data(plan.key);
            removed += 1;
            continue;
          }
          skipped += 1;
          if (plan.kind === 'folder') {
            const children = yield* Effect.promise(() => this.hasChildren(plan.path));
            if (Result.isSuccess(children) && children.success) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${plan.key}"`));
              continue;
            }
          }
          yield* emit.recoverableError(new NotFoundError(`libSQL row not found: ${plan.key}`));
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

  /** One `SELECT ... WHERE Parent = ?` per folder level. */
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
      // No `Content`: a listing only needs the names, and leaving the bodies
      // out keeps the response well under the server's response size limit.
      const result = yield* liftResult(this.dataSource.execute(
        `SELECT Path, Parent, Name, Type, Extension
         FROM ${this.tableName}
         WHERE Parent = ?`,
        [parent],
      ));
      const rows = result.rows.map(row => decodeRow(result.cols, row));
      const summaries: AtomSummary[] = rows.map(row => {
        const callerKey = row.Parent === '' ? row.Name : `${row.Parent}/${row.Name}`;
        return row.Type === TYPE_FILE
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
          'Each object is one row in a libSQL/SQLite table; the extension is stored in the `Extension` column.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over SELECT results; LIMIT/OFFSET pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'ifAbsent: the object INSERT fails on the UNIQUE (Type, Parent, Name) constraint, whatever '
          + 'the extension. ifVersion: the UPDATE carries `AND Revision = ?`, so a stale revision matches no row. '
          + 'ifEmpty: the folder DELETE carries `AND NOT EXISTS` a child, and an object is inserted in one '
          + 'transaction with its folder rows, so a child and the removal of its folder never both land.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
