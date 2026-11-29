import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  ConflictError,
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
  PostgrestDataSource,
  type PostgrestDataSourceOptions,
  type PostgrestFilter,
  type PostgrestRow,
} from './postgrest-datasource.js';

export interface PostgrestStorageRepositoryOptions extends PostgrestDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

/** One row of the storage table, by its (quoted, case-sensitive) column names. */
interface StorageRow extends PostgrestRow {
  Parent: string;
  Name: string;
  Path: string;
  Type: 'file' | 'folder';
  Extension?: string | null;
  Content?: string | null;
  created_at?: string;
  updated_at?: string;
}

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

/** How often a blind `updateObject` retries when another writer changes the row between its read and its write. */
const MAX_UPDATE_ATTEMPTS = 3;

/**
 * How often `createObject` and `createFolder` retry when a folder above the
 * key is removed between the moment their `INSERT` skipped it as present and
 * the moment it checked the foreign key.
 */
const MAX_INSERT_ATTEMPTS = 3;

/** The unique constraint `createObject` and `createFolder` skip existing rows on. */
const ROW_IDENTITY = ['Type', 'Path'] as const;

/** A row as `createObject` and `createFolder` insert it: every row has the same keys. */
type NewRow = Pick<StorageRow, 'Parent' | 'Name' | 'Path' | 'Type'> & {
  Extension: string | null,
  Content: string | null,
};

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

const eq = (column: string, value: string): PostgrestFilter => ({ column, operator: 'eq', value });

/**
 * The `updated_at` for a write: now, or 1 ms after the current value when
 * the clock hasn't passed it, so the revision changes on every write.
 */
const nextUpdatedAt = (current: string | undefined): string => {
  const now = Date.now();
  const previous = current === undefined ? Number.NaN : Date.parse(current);
  return new Date(Number.isFinite(previous) && previous >= now ? previous + 1 : now).toISOString();
};

/**
 * A {@link StorageRepository} backed by a Supabase / PostgREST table.
 * Postgres-over-HTTP for the price of a single fetch dependency — runs
 * on Node, Bun, Deno, Cloudflare Workers, Vercel Edge, the browser.
 *
 * Required table schema (provision once via Supabase Studio or `psql`).
 * Column names are PascalCase (quoted in SQL) because PostgREST filter
 * parameters are case-sensitive — `?Parent=eq.foo` maps to `"Parent"`.
 *
 * ```sql
 * create table contentia_storage (
 *   id           uuid primary key default gen_random_uuid(),
 *   "Parent"     text not null,
 *   "Name"       text not null,
 *   "Path"       text not null,
 *   "Type"       text not null check ("Type" in ('file', 'folder')),
 *   "Extension"  text,
 *   "Content"    text,
 *   created_at   timestamptz not null default now(),
 *   updated_at   timestamptz not null default now(),
 *   "ParentType" text generated always as (case when "Parent" <> '' then 'folder' end) stored,
 *   unique ("Type", "Path"),
 *   foreign key ("ParentType", "Parent") references contentia_storage ("Type", "Path")
 * );
 * create index contentia_storage_parent_idx on contentia_storage ("Parent");
 * ```
 *
 * `unique ("Type", "Path")` allows one object and one folder per key. The
 * foreign key ties every row below the root to its folder's row, so Postgres
 * refuses to delete a folder that still has something in it and to insert
 * into a folder that is gone. The repository assumes the table is
 * provisioned and never runs DDL.
 *
 * `metadata.revisionId` is the row's `updated_at`. Every write sets a
 * new, strictly later `updated_at` and filters on the one it read
 * (`updated_at=eq.<revision>`), so a concurrent change makes the write
 * match no row. Writes read the affected rows back
 * (`Prefer: return=representation`): a write that matched no row is
 * re-checked to tell a missing row, a concurrent change and a row that
 * row-level security filtered out apart.
 */
export class PostgrestStorageRepository extends StorageRepository {
  private readonly dataSource: PostgrestDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: PostgrestStorageRepositoryOptions) {
    super();
    this.dataSource = new PostgrestDataSource(options);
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

  private toStorageObject(key: string, row: StorageRow): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const extension = row.Extension ?? '';
      const content = yield* deserializeStorageContent(this.serializerRegistry, {
        key,
        extension,
        raw: row.Content ?? '',
      });
      return {
        type: 'object',
        key: trimSlashes(key),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        content,
        metadata: { extension, revisionId: row.updated_at },
      } satisfies StorageObject;
    });
  }

  /**
   * Find an extension-free file with **one PostgREST request**: one
   * `Name.eq."<name>.<ext>"` condition per registered extension, joined
   * into a single `or=(…)` group.
   */
  private async findExistingFile(key: string): Promise<ContentiaResult<StorageRow | null>> {
    const { parent, name } = splitKey(key);
    if (name === '' || this.availableExtensions.length === 0) return Result.succeed(null);
    const rows = await this.dataSource.list<StorageRow>(
      [eq('Type', TYPE_FILE), eq('Parent', parent)],
      { or: this.availableExtensions.map(ext => eq('Name', `${name}.${ext}`)), limit: 1 },
    );
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  private async findFolder(path: string): Promise<ContentiaResult<StorageRow | null>> {
    const trimmed = trimSlashes(path);
    if (trimmed === '') return Result.succeed(null);
    const rows = await this.dataSource.list<StorageRow>([eq('Type', TYPE_FOLDER), eq('Path', trimmed)], { limit: 1 });
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  /** Rows for `folderKey` and every folder above it, root first. */
  private folderChainRows(folderKey: string): NewRow[] {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return [];
    const segments = trimmed.split('/');
    return segments.map((name, i) => ({
      Parent: segments.slice(0, i).join('/'),
      Name: name,
      Path: segments.slice(0, i + 1).join('/'),
      Type: TYPE_FOLDER,
      Extension: null,
      Content: null,
    }));
  }

  /**
   * Insert `rows` in one statement, skipping the ones whose (Type, Path)
   * already exists; returns the rows that were inserted. A folder above the
   * rows that was removed while the statement ran fails it on the foreign
   * key, and it is retried: the retry inserts that folder again.
   */
  private insertSkippingExisting(rows: readonly NewRow[]): Effect.Effect<StorageRow[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      for (let attempt = 1;; attempt++) {
        const inserted = yield* Effect.result(liftResult(this.dataSource.insert<StorageRow>(
          rows as StorageRow[],
          { ignoreDuplicatesOn: ROW_IDENTITY },
        )));
        if (Result.isSuccess(inserted)) return inserted.success;
        if (!(inserted.failure instanceof ConflictError) || attempt >= MAX_INSERT_ATTEMPTS) {
          return yield* Effect.fail(inserted.failure);
        }
      }
    });
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const found = yield* liftResult(this.findExistingFile(key));
        if (!found) return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        return yield* this.toStorageObject(key, found);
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
          createdAt: found.created_at,
          updatedAt: found.updated_at,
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
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new InvalidData('Object content is required for creation'));
        }
        const { parent, name } = splitKey(create.key);
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.Extension}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });

        // The missing folders and the object in one INSERT … ON CONFLICT
        // ("Type", "Path") DO NOTHING. An object that already exists, or that a
        // concurrent create inserted first, is skipped and so not returned.
        const path = trimSlashes(create.key);
        const inserted = yield* this.insertSkippingExisting([...this.folderChainRows(parent), {
          Parent: parent,
          Name: `${name}.${extension}`,
          Path: path,
          Type: TYPE_FILE,
          Extension: extension,
          Content: serialized,
        }]);
        const row = inserted.find(r => r.Type === TYPE_FILE && r.Path === path);
        if (!row) {
          return yield* Effect.fail(new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`));
        }
        return yield* this.toStorageObject(create.key, row);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const expected = update.metadata?.revisionId;
        let current = yield* liftResult(this.findExistingFile(update.key));
        if (!current) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        const stale = (row: StorageRow) =>
          new VersionMismatchError(
            `Object "${update.key}" is at revision ${row.updated_at}, not the expected ${expected}`,
          );
        if (expected !== undefined && current.updated_at !== expected) return yield* Effect.fail(stale(current));
        if (!update.content) return yield* this.toStorageObject(update.key, current);

        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: update.key,
          extension: current.Extension ?? this.defaultFileExtension,
          content: update.content,
        });
        for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
          const seen = current.updated_at;
          const filters = [eq('Type', TYPE_FILE), eq('Path', current.Path)];
          if (seen !== undefined) filters.push(eq('updated_at', seen));
          const patched = yield* liftResult(this.dataSource.update<StorageRow>(
            filters,
            { Content: serialized, updated_at: nextUpdatedAt(seen) },
          ));
          if (patched[0]) return yield* this.toStorageObject(update.key, patched[0]);

          // No row matched: it is gone, it moved on, or row-level security hid it.
          const after: StorageRow | null = yield* liftResult(this.findExistingFile(update.key));
          if (!after) {
            return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
          }
          if (after.updated_at === seen) {
            return yield* Effect.fail(
              new ForbiddenError(`PostgREST updated no row for "${update.key}"; check row-level security`),
            );
          }
          if (expected !== undefined) return yield* Effect.fail(stale(after));
          current = after;
        }
        return yield* Effect.fail(
          new VersionMismatchError(
            `Object "${update.key}" changed during each of ${MAX_UPDATE_ATTEMPTS} update attempts`,
          ),
        );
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
        const created = yield* Effect.result(ContentiaTask.runValueForwarding(this.createObject(create), emit));
        if (Result.isSuccess(created)) return created.success;
        // Lost a race with a concurrent create of the same key: update instead.
        if (!(created.failure instanceof EntryAlreadyExistsError)) return yield* Effect.fail(created.failure);
        const raced = yield* liftResult(this.findExistingFile(create.key));
        if (!raced) return yield* Effect.fail(created.failure);
        return yield* ContentiaTask.runValueForwarding(
          this.updateObject({ key: create.key, content: create.content }),
          emit,
        );
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const chain = this.folderChainRows(folderCreate.key);
        if (chain.length > 0) yield* this.insertSkippingExisting(chain);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  /**
   * Resolves every key to its row, then deletes the objects with one
   * `Type=eq.file&Path=in.(…)` DELETE and each empty folder with a DELETE of
   * its own. A folder that has something in it is skipped with a recoverable
   * `ForbiddenError`: found by the lookup, or, when something was put in it
   * after the lookup, by the foreign key refusing the DELETE.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;

        const files = new Map<string, string>();
        const folders = new Map<string, string>();
        for (const key of keys) {
          const trimmed = trimSlashes(key);
          if (trimmed === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const folder = yield* Effect.result(liftResult(this.findFolder(trimmed)));
          if (Result.isFailure(folder)) {
            yield* emit.recoverableError(folder.failure);
            skipped += 1;
            continue;
          }
          if (folder.success) {
            const children = yield* Effect.result(liftResult(this.dataSource.list<StorageRow>(
              [eq('Parent', trimmed)],
              { select: ['Path'], limit: 1 },
            )));
            if (Result.isFailure(children)) {
              yield* emit.recoverableError(children.failure);
              skipped += 1;
              continue;
            }
            if (children.success.length > 0) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
              continue;
            }
            folders.set(folder.success.Path, trimmed);
            continue;
          }
          const file = yield* Effect.result(liftResult(this.findExistingFile(key)));
          if (Result.isFailure(file)) {
            yield* emit.recoverableError(file.failure);
            skipped += 1;
            continue;
          }
          if (!file.success) {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
            skipped += 1;
            continue;
          }
          files.set(file.success.Path, trimmed);
        }

        /** Report a target the DELETE did not return: gone first, or kept by row-level security. */
        const notDeleted = (type: 'file' | 'folder', key: string) =>
          Effect.gen({ self: this }, function*() {
            skipped += 1;
            const still = yield* Effect.result(liftResult(
              type === TYPE_FOLDER ? this.findFolder(key) : this.findExistingFile(key),
            ));
            if (Result.isFailure(still)) yield* emit.recoverableError(still.failure);
            else if (still.success) {
              yield* emit.recoverableError(
                new ForbiddenError(`PostgREST deleted no row for "${key}"; check row-level security`),
              );
            } else yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
          });

        if (files.size > 0) {
          const deleted = yield* Effect.result(liftResult(this.dataSource.delete<StorageRow>([
            eq('Type', TYPE_FILE),
            { column: 'Path', operator: 'in', values: [...files.keys()] },
          ])));
          if (Result.isFailure(deleted)) {
            for (const _ of [...files, ...folders]) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            }
            return { removed, skipped };
          }
          const deletedPaths = new Set(deleted.success.map(row => row.Path));
          for (const [path, key] of files) {
            if (!deletedPaths.has(path)) {
              yield* notDeleted(TYPE_FILE, key);
              continue;
            }
            yield* emit.data(key);
            removed += 1;
          }
        }

        for (const [path, key] of folders) {
          const deleted = yield* Effect.result(liftResult(this.dataSource.delete<StorageRow>([
            eq('Type', TYPE_FOLDER),
            eq('Path', path),
          ])));
          if (Result.isFailure(deleted)) {
            // A 409 on a DELETE is the foreign key: something was put in the folder after the lookup.
            yield* emit.recoverableError(
              deleted.failure instanceof ConflictError
                ? new ForbiddenError(`Refusing to delete non-empty folder "${key}"`, { cause: deleted.failure })
                : deleted.failure,
            );
            skipped += 1;
            continue;
          }
          if (deleted.success.length === 0) {
            yield* notDeleted(TYPE_FOLDER, key);
            continue;
          }
          yield* emit.data(key);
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

  /**
   * Every row directly inside `trimmed`, read page by page so a server row
   * cap can't truncate it. Pages are ordered by (Path, Type), which is
   * unique, so they can't overlap.
   */
  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const rows = yield* liftResult(this.dataSource.listAll<StorageRow>(
        [eq('Parent', trimmed)],
        { select: ['Name', 'Path', 'Type', 'Extension'], order: 'Path.asc,Type.asc' },
      ));
      return rows.map((row): AtomSummary => {
        if (row.Type === TYPE_FOLDER) return { type: 'folder-summary', key: row.Path };
        const ext = row.Extension ?? '';
        const fullKey = trimmed === '' ? row.Name : `${trimmed}/${row.Name}`;
        const bareKey = ext && fullKey.endsWith(`.${ext}`)
          ? fullKey.slice(0, -(ext.length + 1))
          : fullKey;
        return { type: 'object-summary', key: bareKey };
      });
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a row in a Supabase Postgres table accessed via PostgREST.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over the full folder listing, read from PostgREST in `limit`/`offset` pages; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'ifAbsent: the object is inserted with ON CONFLICT ("Type", "Path") DO NOTHING, and one that '
          + 'is skipped fails with EntryAlreadyExistsError. ifVersion: the PATCH filters on the `updated_at` it '
          + 'read, so a stale revision matches no row. ifEmpty: the foreign key from ("ParentType", "Parent") to '
          + 'the folder row makes Postgres refuse to delete a folder with something in it. All three need the '
          + 'documented table schema.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
