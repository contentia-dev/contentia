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
 *     "Parent"    text not null
 *     "Name"      text not null
 *     "Path"      text not null unique
 *     "Type"      text not null check ("Type" in ('file','folder'))
 *     "Extension" text
 *     "Content"   text
 *     created_at  timestamptz not null default now()
 *     updated_at  timestamptz not null default now()
 *
 * The repository assumes the table is provisioned and never runs DDL.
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

  private serializerFor(extension: string) {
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
            : new InvalidData(`Failed to serialize content as .${extension}`, { cause }),
      }));
  }

  private deserialize(extension: string, raw: string): Effect.Effect<StorageObjectContent, ContentiaError> {
    return Effect.flatMap(this.serializerFor(extension), serializer =>
      Effect.tryPromise({
        try: () => serializer.deserializeDocumentFileContents(raw, {}),
        catch: cause =>
          cause instanceof ContentiaError
            ? cause
            : new InvalidData(`Failed to parse stored .${extension} content`, { cause }),
      }));
  }

  private toStorageObject(key: string, row: StorageRow): Effect.Effect<StorageObject, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const extension = row.Extension ?? '';
      const content = yield* this.deserialize(extension, row.Content ?? '');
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

  /** Insert one row; fails with `ForbiddenError` when the server reports no inserted row. */
  private async insertOne(row: Omit<StorageRow, 'created_at' | 'updated_at'>): Promise<ContentiaResult<StorageRow>> {
    const inserted = await this.dataSource.insert<StorageRow>([row as StorageRow]);
    if (Result.isFailure(inserted)) return Result.fail(inserted.failure);
    const first = inserted.success[0];
    if (!first) {
      return Result.fail(new ForbiddenError(`PostgREST inserted no row for "${row.Path}"; check row-level security`));
    }
    return Result.succeed(first);
  }

  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const ancestorPath = segments.slice(0, i + 1).join('/');
      const existing = await this.findFolder(ancestorPath);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success) continue;
      const inserted = await this.insertOne({
        Parent: segments.slice(0, i).join('/'),
        Name: segments[i]!,
        Path: ancestorPath,
        Type: TYPE_FOLDER,
      });
      if (Result.isSuccess(inserted)) continue;
      // A concurrent writer may have created the same folder; anything else
      // holding the path (an object) is a real conflict.
      if (!(inserted.failure instanceof EntryAlreadyExistsError)) return Result.fail(inserted.failure);
      const raced = await this.findFolder(ancestorPath);
      if (Result.isFailure(raced)) return Result.fail(raced.failure);
      if (!raced.success) return Result.fail(inserted.failure);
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
        const serialized = yield* this.serialize(extension, create.content);
        if (parent !== '') yield* liftResult(this.ensureFolderChain(parent));

        // A concurrent create of the same key loses on the unique `Path`
        // (409 / 23505), which the data source maps to EntryAlreadyExistsError.
        const row = yield* liftResult(this.insertOne({
          Parent: parent,
          Name: `${name}.${extension}`,
          Path: trimSlashes(create.key),
          Type: TYPE_FILE,
          Extension: extension,
          Content: serialized,
        }));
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

        const serialized = yield* this.serialize(current.Extension ?? this.defaultFileExtension, update.content);
        for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
          const seen = current.updated_at;
          const filters = [eq('Path', current.Path)];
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
        yield* liftResult(this.ensureFolderChain(folderCreate.key));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(folderCreate.key), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;

        // Resolve every key to a row (file or folder), then delete them all
        // with one `Path=in.(…)` DELETE.
        const targets = new Map<string, { key: string, type: 'file' | 'folder' }>();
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
            targets.set(folder.success.Path, { key: trimmed, type: TYPE_FOLDER });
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
          targets.set(file.success.Path, { key: trimmed, type: TYPE_FILE });
        }

        if (targets.size === 0) return { removed, skipped };

        const deleted = yield* Effect.result(liftResult(this.dataSource.delete<StorageRow>([
          { column: 'Path', operator: 'in', values: [...targets.keys()] },
        ])));
        if (Result.isFailure(deleted)) {
          for (const _ of targets) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          }
          return { removed, skipped };
        }

        const deletedPaths = new Set(deleted.success.map(row => row.Path));
        for (const [path, target] of targets) {
          if (deletedPaths.has(path)) {
            yield* emit.data(target.key);
            removed += 1;
            continue;
          }
          // Not deleted: either it went away first, or row-level security hid it from the DELETE.
          skipped += 1;
          const still = yield* Effect.result(liftResult(
            target.type === TYPE_FOLDER ? this.findFolder(target.key) : this.findExistingFile(target.key),
          ));
          if (Result.isFailure(still)) yield* emit.recoverableError(still.failure);
          else if (still.success) {
            yield* emit.recoverableError(
              new ForbiddenError(`PostgREST deleted no row for "${target.key}"; check row-level security`),
            );
          } else yield* emit.recoverableError(new NotFoundError(`No atom found at key "${target.key}"`));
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

  /** Every row directly inside `trimmed`, read page by page so a server row cap can't truncate it. */
  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const rows = yield* liftResult(this.dataSource.listAll<StorageRow>(
        [eq('Parent', trimmed)],
        { select: ['Name', 'Path', 'Type', 'Extension'], order: 'Path.asc' },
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
    });
  }
}
