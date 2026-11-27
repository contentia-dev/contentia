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
import { D1DataSource, type D1DataSourceOptions, type D1Row } from './d1-datasource.js';

export const DEFAULT_TABLE_NAME = 'contentia_storage';

export interface D1StorageRepositoryOptions extends D1DataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  /** Table name; defaults to `contentia_storage`. */
  readonly tableName?: string;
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

/**
 * The SQL DDL the repository needs. Exported so callers can wire this into
 * their D1 migration setup (Wrangler, drizzle-kit, raw
 * `wrangler d1 execute --file=schema.sql`, etc.). The repository never runs DDL on its own — it
 * assumes the table already exists.
 *
 * Returns a single CREATE TABLE statement (no trailing semicolon).
 */
export const schemaDdl = (tableName = DEFAULT_TABLE_NAME): string =>
  `
CREATE TABLE IF NOT EXISTS "${tableName}" (
  parent_key TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('file', 'folder')),
  extension TEXT,
  content TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (parent_key, name)
)`.trim();

interface StorageRow {
  parent_key: string;
  name: string;
  type: 'file' | 'folder';
  extension: string | null;
  content: string | null;
  created_at: string;
  updated_at: string;
  etag: string;
}

const rowToStorageRow = (row: D1Row): StorageRow => ({
  parent_key: String(row.parent_key ?? ''),
  name: String(row.name ?? ''),
  type: (row.type === 'folder' ? 'folder' : 'file'),
  extension: row.extension === null || row.extension === undefined ? null : String(row.extension),
  content: row.content === null || row.content === undefined ? null : String(row.content),
  created_at: String(row.created_at ?? new Date(0).toISOString()),
  updated_at: String(row.updated_at ?? new Date(0).toISOString()),
  etag: String(row.etag ?? ''),
});

/** Folder rows per multi-row INSERT: 6 parameters each, D1 allows 100 per query. */
const FOLDER_ROWS_PER_INSERT = 16;

const newEtag = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * A {@link StorageRepository} backed by Cloudflare D1 (a managed SQLite
 * database) over its HTTP REST API. Edge-friendly: D1 returns query results
 * over plain HTTP, so this implementation runs on Node, Bun, Deno, Workers,
 * and the browser — no SQLite driver required.
 *
 * Schema (one table per repository instance, configurable name):
 *
 *     parent_key TEXT NOT NULL    folder path of the entry's parent
 *     name       TEXT NOT NULL    basename — includes the extension for files
 *     type       TEXT NOT NULL    'file' | 'folder'
 *     extension  TEXT             files only
 *     content    TEXT             serialized content, files only
 *     created_at TEXT NOT NULL    ISO timestamp
 *     updated_at TEXT NOT NULL    ISO timestamp
 *     etag       TEXT NOT NULL    opaque per-write tag — exposed as `metadata.revisionId`
 *     PRIMARY KEY (parent_key, name)
 *
 * Listing a folder is one indexed `SELECT … WHERE parent_key = ?`. Finding
 * an extension-free key is one primary-key range scan,
 * `SELECT … WHERE parent_key = ? AND name >= ? AND name < ?`, over every
 * name that starts with the key's basename and a dot, filtered client-side to the registered
 * serializer extensions: one round-trip whatever the registry size, and no
 * `LIKE` (D1 rejects `LIKE` patterns over 50 bytes).
 *
 * The repository never runs DDL — call {@link schemaDdl} once at deploy
 * time to provision the table.
 */
export class D1StorageRepository extends StorageRepository {
  private readonly dataSource: D1DataSource;
  private readonly tableName: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: D1StorageRepositoryOptions) {
    super();
    this.dataSource = new D1DataSource(options);
    // Aggressively reject anything that could break the SQL — D1 doesn't
    // accept identifiers as bound parameters, so the table name has to be
    // interpolated. Limit to a safe character set.
    const tableName = options.tableName ?? DEFAULT_TABLE_NAME;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
      throw new BadRequestError(
        `D1StorageRepository tableName must match /^[A-Za-z_][A-Za-z0-9_]*$/; got "${tableName}"`,
      );
    }
    this.tableName = tableName;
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

  private serializerFor(extension: string): Effect.Effect<StorageSerializerRegistry[string], ContentiaError> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (serializer) return Effect.succeed(serializer);
    return Effect.fail(
      new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      ),
    );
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

  private deserialize(
    extension: string,
    raw: string,
    key: string,
  ): Effect.Effect<StorageObjectContent, ContentiaError> {
    return Effect.flatMap(this.serializerFor(extension), serializer =>
      Effect.tryPromise({
        try: () => serializer.deserializeDocumentFileContents(raw, {}),
        catch: cause =>
          cause instanceof ContentiaError
            ? cause
            : new InvalidData(`Could not parse the stored .${extension} content of "${key}"`, { cause }),
      }));
  }

  private async getRow(parentKey: string, name: string): Promise<ContentiaResult<StorageRow | null>> {
    const rows = await this.dataSource.query<D1Row>(
      `SELECT * FROM "${this.tableName}" WHERE parent_key = ? AND name = ?`,
      [parentKey, name],
    );
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    const row = rows.success[0];
    return Result.succeed(row ? rowToStorageRow(row) : null);
  }

  /**
   * Find a file by extension-free key: one primary-key range scan over the
   * names in `[<name>., <name>/)`, which is every name that starts with
   * `<name>.` (no name contains `/`), then a client-side filter to the
   * registered serializer extensions. A failed query is returned as its
   * error; only a query that ran and matched nothing succeeds with `null`.
   */
  private async findExistingFile(key: string): Promise<ContentiaResult<StorageRow | null>> {
    const { parent, name } = splitKey(key);
    if (name === '') return Result.succeed(null);
    const rows = await this.dataSource.query<D1Row>(
      `SELECT * FROM "${this.tableName}" WHERE parent_key = ? AND name >= ? AND name < ?`,
      [parent, `${name}.`, `${name}/`],
    );
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    for (const raw of rows.success) {
      const row = rowToStorageRow(raw);
      if (row.type !== 'file') continue;
      const ext = row.extension ?? '';
      if (ext && this.availableExtensions.includes(ext) && row.name === `${name}.${ext}`) {
        return Result.succeed(row);
      }
    }
    return Result.succeed(null);
  }

  /**
   * Insert a folder row for `folderKey` and every folder above it, keeping
   * rows that already exist. One multi-row `INSERT … ON CONFLICT DO NOTHING`
   * per 16 levels (D1 allows 100 bound parameters per query).
   */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    const now = new Date().toISOString();
    const rows = segments.map((name, i) => [segments.slice(0, i).join('/'), name, 'folder', now, now, newEtag()]);
    for (let start = 0; start < rows.length; start += FOLDER_ROWS_PER_INSERT) {
      const chunk = rows.slice(start, start + FOLDER_ROWS_PER_INSERT);
      const exec = await this.dataSource.execute(
        `INSERT INTO "${this.tableName}" (parent_key, name, type, created_at, updated_at, etag) VALUES `
          + chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')
          + ' ON CONFLICT DO NOTHING',
        chunk.flat(),
      );
      if (Result.isFailure(exec)) return Result.fail(exec.failure);
    }
    return Result.succeed(undefined);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* liftResult(this.findExistingFile(key));
        if (!row || !row.extension || row.content === null) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const content = yield* this.deserialize(row.extension, row.content, key);
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          content,
          metadata: { extension: row.extension, revisionId: row.etag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        const { parent, name } = splitKey(trimmed);
        const row = yield* liftResult(this.getRow(parent, name));
        if (!row || row.type !== 'folder') {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return {
          type: 'folder',
          key: trimmed,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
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
        const { parent, name } = splitKey(trimmed);
        const direct = yield* liftResult(this.getRow(parent, name));
        if (direct?.type === 'folder') {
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
        const { parent, name } = splitKey(create.key);
        if (name === '') {
          return yield* Effect.fail(new BadRequestError('Cannot create the storage root as an object'));
        }
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* this.serialize(extension, create.content);
        if (parent !== '') yield* liftResult(this.ensureFolderChain(parent));
        const now = new Date().toISOString();
        // A plain INSERT: a concurrent create of the same name fails on the
        // primary key and surfaces as EntryAlreadyExistsError.
        yield* liftResult(this.dataSource.execute(
          `INSERT INTO "${this.tableName}" `
            + `(parent_key, name, type, extension, content, created_at, updated_at, etag) `
            + `VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [parent, `${name}.${extension}`, 'file', extension, serialized, now, now, newEtag()],
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== existing.etag) {
          return yield* Effect.fail(new VersionMismatchError(`"${update.key}" changed since revision ${expected}`));
        }
        if (update.content) {
          const serialized = yield* this.serialize(existing.extension!, update.content);
          // Conditional on the etag that was read, so a write that lands in
          // between makes this UPDATE match nothing. `RETURNING` reports
          // exactly which row changed.
          const written = yield* liftResult(this.dataSource.query<D1Row>(
            `UPDATE "${this.tableName}" SET content = ?, updated_at = ?, etag = ? `
              + `WHERE parent_key = ? AND name = ? AND etag = ? RETURNING etag`,
            [serialized, new Date().toISOString(), newEtag(), existing.parent_key, existing.name, existing.etag],
          ));
          if (written.length === 0) {
            const now = yield* liftResult(this.findExistingFile(update.key));
            if (!now) return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
            if (expected !== undefined) {
              return yield* Effect.fail(
                new VersionMismatchError(`"${update.key}" changed since revision ${expected}`),
              );
            }
            // A blind update raced another write: last write wins, so apply
            // it on top of the revision just read.
            return yield* ContentiaTask.runValueForwarding(this.updateObject(update), emit);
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
   * Resolves every key, then deletes objects first and folders deepest
   * first, one statement per key. A folder is deleted only if it is empty
   * at that moment, so a folder can be removed together with everything in
   * it. Each key is reported on its own.
   */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        const plans: Array<{ key: string, kind: 'file' | 'folder', parent: string, name: string }> = [];

        for (const key of keys) {
          const trimmed = trimSlashes(key);
          if (trimmed === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }
          const { parent, name } = splitKey(trimmed);
          const direct = yield* Effect.promise(() => this.getRow(parent, name));
          if (Result.isFailure(direct)) {
            yield* emit.recoverableError(direct.failure);
            skipped += 1;
            continue;
          }
          if (direct.success?.type === 'folder') {
            plans.push({ key: trimmed, kind: 'folder', parent, name });
            continue;
          }
          const file = yield* Effect.promise(() => this.findExistingFile(trimmed));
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
          plans.push({ key: trimmed, kind: 'file', parent: file.success.parent_key, name: file.success.name });
        }

        const depth = (p: { key: string }): number => p.key.split('/').length;
        const ordered = [
          ...plans.filter(p => p.kind === 'file'),
          ...plans.filter(p => p.kind === 'folder').sort((a, b) => depth(b) - depth(a)),
        ];
        for (const plan of ordered) {
          const deleted = yield* Effect.promise(() =>
            plan.kind === 'file'
              ? this.dataSource.query<D1Row>(
                `DELETE FROM "${this.tableName}" WHERE parent_key = ? AND name = ? RETURNING name`,
                [plan.parent, plan.name],
              )
              : this.dataSource.query<D1Row>(
                `DELETE FROM "${this.tableName}" WHERE parent_key = ? AND name = ? AND type = ? `
                  + `AND NOT EXISTS (SELECT 1 FROM "${this.tableName}" WHERE parent_key = ?) RETURNING name`,
                [plan.parent, plan.name, 'folder', plan.key],
              )
          );
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
            continue;
          }
          if (deleted.success.length > 0) {
            yield* emit.data(plan.key);
            removed += 1;
            continue;
          }
          skipped += 1;
          if (plan.kind === 'folder') {
            const children = yield* Effect.promise(() =>
              this.dataSource.query<D1Row>(`SELECT 1 FROM "${this.tableName}" WHERE parent_key = ? LIMIT 1`, [
                plan.key,
              ])
            );
            if (Result.isSuccess(children) && children.success.length > 0) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${plan.key}"`));
              continue;
            }
          }
          yield* emit.recoverableError(new NotFoundError(`No atom found at key "${plan.key}"`));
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
        const { parent, name } = splitKey(trimmed);
        const folderRow = yield* liftResult(this.getRow(parent, name));
        if (!folderRow || folderRow.type !== 'folder') {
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

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const trimmed = trimSlashes(folderKey);
      // No `content`: a listing only needs the names, and leaving the bodies
      // out keeps the result far from D1's 50 MB result limit.
      const rows = yield* liftResult(this.dataSource.query<D1Row>(
        `SELECT name, type, extension FROM "${this.tableName}" WHERE parent_key = ?`,
        [trimmed],
      ));
      const summaries: AtomSummary[] = rows.map((raw): AtomSummary => {
        const row = rowToStorageRow(raw);
        const fullKey = trimmed === '' ? row.name : `${trimmed}/${row.name}`;
        if (row.type === 'folder') return { type: 'folder-summary', key: fullKey };
        const ext = row.extension ?? '';
        const bareKey = ext && fullKey.endsWith(`.${ext}`)
          ? fullKey.slice(0, -(ext.length + 1))
          : fullKey;
        return { type: 'object-summary', key: bareKey };
      });
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a SQLite row keyed by (parent_key, name); name carries the extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `SELECT … WHERE parent_key = ?`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}
