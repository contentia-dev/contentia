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

import { errorForStatement, type SurrealDbDataSource } from './surrealdb-datasource.js';

export interface SurrealDbStorageRepositoryOptions {
  readonly dataSource: SurrealDbDataSource;
  /** Default table for file records. Default `contentia_file`. */
  readonly fileTable?: string;
  /** Default table for folder records. Default `contentia_folder`. */
  readonly folderTable?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_TABLE = 'contentia_file';
const DEFAULT_FOLDER_TABLE = 'contentia_folder';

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

/** `'a/b/c'` → `['a', 'a/b', 'a/b/c']`; `''` → `[]`. */
const folderChain = (folder: string): string[] => {
  const segments = stripSlashes(folder).split('/').filter(s => s !== '');
  return segments.map((_, i) => segments.slice(0, i + 1).join('/'));
};

/** Stored record shape — what we write into the file/folder tables. */
interface StoredRecord {
  id?: string; // SurrealDB returns this as `<table>:<id>`
  /** The path with the extension, for files: `notes/hello.md`. */
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  type: 'file' | 'folder';
  /** Files only: an opaque token, fresh on every content write. */
  revision?: string;
  createdAt: string;
  updatedAt: string;
}

const revisionIdOf = (row: StoredRecord): string | undefined => row.revision;

/** A fresh opaque revision for every write. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

/** Record id of a file record: its key without the extension, `parent/name`. */
const fileRecordId = (row: Pick<StoredRecord, 'parent' | 'name'>): string =>
  row.parent === '' ? row.name : `${row.parent}/${row.name}`;

/** SQL-injection guard for table names. */
const validateIdentifier = (name: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid SQL identifier: ${name}`);
  }
};

/**
 * A {@link StorageRepository} backed by a SurrealDB cluster, talking the
 * HTTP `/rpc` endpoint over `fetch`. Every Contentia atom becomes a row in
 * one of two tables — `contentia_file` or `contentia_folder` — with the key
 * as the SurrealDB record id. A file's record id carries no extension, so a
 * key holds one file whatever its extension.
 *
 * Five traits shape the implementation:
 *
 *  - **`type::record($table, $path)`-shaped record references.** SurQL
 *    treats `<table>:<id>` as a first-class composite identifier; we
 *    construct them via the `type::record()` function for safe binding
 *    of arbitrary paths (slashes, special characters — all fine).
 *
 *  - **Namespace / database headers.** Namespace and database are scoped
 *    via the `Surreal-NS` and `Surreal-DB` HTTP headers. Multiple Contentia
 *    instances share a cluster by handing the data source distinct
 *    (namespace, database) pairs.
 *
 *  - **BEGIN / COMMIT transactions over SurQL.** `removeAtoms(N)`
 *    ships as one query containing
 *    `BEGIN TRANSACTION; DELETE ...; DELETE ...; ...; COMMIT TRANSACTION;`.
 *    Atomic, one HTTP round-trip.
 *
 *  - **Revision token.** File records carry a `revision` token, fresh on
 *    every content write, and every content write is
 *    `UPDATE … WHERE revision = $revision` on the token it read, so a write
 *    that lost a race matches nothing; `metadata.revisionId` is that token.
 *
 *  - **Per-statement result envelopes.** Even a single-statement query
 *    returns an array; the data source's `one()` helper unwraps to
 *    keep the repository code clean. Transactions return per-statement
 *    results in the same shape — partial failures are observable
 *    per-step.
 */
export class SurrealDbStorageRepository extends StorageRepository {
  private readonly dataSource: SurrealDbDataSource;
  private readonly fileTable: string;
  private readonly folderTable: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: SurrealDbStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileTable = DEFAULT_FILE_TABLE,
      folderTable = DEFAULT_FOLDER_TABLE,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIdentifier(fileTable);
    validateIdentifier(folderTable);

    this.dataSource = dataSource;
    this.fileTable = fileTable;
    this.folderTable = folderTable;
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
   * Resolve an extension-free key to its file record. One SurQL statement:
   *
   *     SELECT * FROM <fileTable> WHERE type = "file" AND parent = $parent
   *                                AND name = $name LIMIT 1
   *
   * A failed query fails; only an empty result means the key is free.
   */
  private findFileRecord(key: string): Effect.Effect<StoredRecord | null, ContentiaError> {
    const { parent, name } = splitPath(this.stripExtension(key));
    return Effect.map(
      liftResult(this.dataSource.one<StoredRecord[]>(
        `SELECT * FROM ${this.fileTable} WHERE type = "file" AND parent = $parent AND name = $name LIMIT 1`,
        { parent, name },
      )),
      rows => rows[0] ?? null,
    );
  }

  /** Whether `table` has any row matching `where` (SurQL, may be empty). */
  private anyRow(table: string, where: string, vars: Record<string, unknown>): Effect.Effect<boolean, ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.one<StoredRecord[]>(`SELECT id FROM ${table}${where} LIMIT 1`, vars)),
      rows => rows.length > 0,
    );
  }

  /** Whether `key` has a direct child — a file or a folder record. */
  private hasChildren(key: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      if (yield* this.anyRow(this.fileTable, ' WHERE parent = $parent', { parent: key })) return true;
      return yield* this.anyRow(this.folderTable, ' WHERE parent = $parent', { parent: key });
    });
  }

  /** Either an explicit folder record exists at `key`, OR it has a child. */
  private hasFolder(key: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const k = stripSlashes(key);
      if (k === '') {
        if (yield* this.anyRow(this.fileTable, '', {})) return true;
        return yield* this.anyRow(this.folderTable, '', {});
      }
      if (yield* this.anyRow(this.folderTable, ' WHERE path = $path', { path: k })) return true;
      return yield* this.hasChildren(k);
    });
  }

  /**
   * Create a folder record for each key that has none, in one request with
   * one `CREATE` per key. A record that already exists is fine; any other
   * failed statement fails.
   */
  private ensureFolders(keys: readonly string[]): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      if (keys.length === 0) return;
      const now = new Date().toISOString();
      const results = yield* liftResult(this.dataSource.batch(keys.map(key => {
        const { parent, name } = splitPath(key);
        const record: StoredRecord = { path: key, parent, name, type: 'folder', createdAt: now, updatedAt: now };
        return {
          surql: `CREATE type::record($table, $path) CONTENT $value`,
          vars: { table: this.folderTable, path: key, value: record },
        };
      })));
      for (const [i, statement] of results.entries()) {
        if (statement.status !== 'ERR') continue;
        const error = errorForStatement(statement, `folder ${keys[i]}`);
        if (!(error instanceof EntryAlreadyExistsError)) return yield* Effect.fail(error);
      }
    });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* this.findFileRecord(key);
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`SurrealDB record not found: ${key}`));
        }
        const extension = row.extension ?? this.defaultFileExtension;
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
          metadata: { extension, revisionId: revisionIdOf(row) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const exists = yield* this.hasFolder(key);
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`SurrealDB folder not found: ${key || '<root>'}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key: stripSlashes(key), createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const row = yield* this.findFileRecord(key);
        if (row) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit).pipe(
          Effect.mapError(e => e instanceof NotFoundError ? new NotFoundError(`SurrealDB path not found: ${key}`) : e),
        );
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const existing = yield* this.findFileRecord(create.key);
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
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const now = new Date().toISOString();
        const record: StoredRecord = {
          path: this.filePath(create.key, extension),
          parent,
          name,
          extension,
          content: serialized,
          type: 'file',
          revision: newRevision(),
          createdAt: now,
          updatedAt: now,
        };

        yield* this.ensureFolders(folderChain(parent));
        // `CREATE type::record("contentia_file", $id)` — type::record safely
        // constructs the table:id record reference from arbitrary input. The id
        // carries no extension, so a concurrent create of the key in any
        // extension makes this fail.
        yield* liftResult(this.dataSource.one(
          `CREATE type::record($table, $id) CONTENT $value`,
          { table: this.fileTable, id: fileRecordId(record), value: record },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.findFileRecord(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`SurrealDB record not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && expected !== revisionIdOf(existing)) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `SurrealDB record ${update.key} is at revision ${revisionIdOf(existing)}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension ?? this.defaultFileExtension,
            content: update.content,
          });
          // `UPDATE … MERGE` patches selected fields; the WHERE, on the revision
          // read above, makes it match nothing when another write landed since.
          const condition = existing.revision === undefined ? 'revision = NONE' : 'revision = $revision';
          const updated = yield* liftResult(this.dataSource.one<StoredRecord[]>(
            `UPDATE type::record($table, $id) MERGE $merge WHERE ${condition}`,
            {
              table: this.fileTable,
              id: fileRecordId(existing),
              merge: {
                content: serialized,
                revision: newRevision(),
                updatedAt: new Date().toISOString(),
              },
              ...(existing.revision === undefined ? {} : { revision: existing.revision }),
            },
          ));
          if (updated.length === 0) {
            return yield* Effect.fail(
              new VersionMismatchError(`SurrealDB record ${update.key} changed while it was being updated`),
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
        const existing = yield* this.findFileRecord(create.key);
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
        // Idempotent: a folder record that already exists is left as it is.
        yield* this.ensureFolders(folderChain(k));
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

        // ── Round-trip 1: resolve every key to its file record, one SELECT per
        //    key. A failed lookup fails the whole removal before anything is
        //    deleted.
        const resolved = yield* Effect.forEach(
          cleanKeys,
          key => Effect.map(this.findFileRecord(key), row => ({ key, row })),
        );
        const found = resolved.flatMap(r => r.row ? [{ key: r.key, row: r.row }] : []);
        const fileMissing = resolved.filter(r => r.row === null).map(r => r.key);

        // ── Round-trip 1b: for file-miss keys, probe for a folder record and
        //    for children. A folder with children is non-empty whether or
        //    not it has a record of its own. The delete is a later request, so
        //    a child created in between goes unnoticed.
        const folderProbes = yield* Effect.forEach(fileMissing, key =>
          Effect.gen({ self: this }, function*() {
            const explicit = yield* this.anyRow(this.folderTable, ' WHERE path = $path', { path: key });
            const hasChildren = yield* this.hasChildren(key);
            return { key, explicit, hasChildren };
          }));

        const emptyFolders = folderProbes.filter(p => p.explicit && !p.hasChildren);
        const nonEmptyFolders = folderProbes.filter(p => p.hasChildren);
        const trulyMissing = folderProbes.filter(p => !p.explicit && !p.hasChildren);

        // ── Round-trip 2: ONE BEGIN/COMMIT transaction with N DELETE
        // statements. Atomic — partial failures roll back. The whole SurQL
        // string is built and sent in a single HTTP request.
        if (found.length > 0) {
          yield* liftResult(this.dataSource.transaction(
            found.map(f => ({
              surql: `DELETE type::record($table, $id)`,
              vars: { table: this.fileTable, id: fileRecordId(f.row) },
            })),
          ));
        }

        // ── Round-trip 3: delete empty folder records one by one.
        for (const ef of emptyFolders) {
          yield* liftResult(this.dataSource.one(
            `DELETE type::record($table, $path)`,
            { table: this.folderTable, path: ef.key },
          ));
        }

        for (const f of found) yield* emit.data(f.key);
        for (const ef of emptyFolders) yield* emit.data(ef.key);
        for (const nef of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${nef.key}`));
        }
        for (const m of trulyMissing) {
          yield* emit.recoverableError(new NotFoundError(`SurrealDB record not found: ${m.key}`));
        }
        const skipped = skipped0 + nonEmptyFolders.length + trulyMissing.length;
        return { removed: found.length + emptyFolders.length, skipped };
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
   * Two SELECTs — one per table — joined client-side. Could be one
   * SurQL via subqueries, but the two-statement form is clearer here.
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
      const parent = stripSlashes(folderKey);
      const fileRows = yield* liftResult(this.dataSource.one<StoredRecord[]>(
        `SELECT * FROM ${this.fileTable} WHERE parent = $parent`,
        { parent },
      ));
      const folderRows = yield* liftResult(this.dataSource.one<StoredRecord[]>(
        `SELECT * FROM ${this.folderTable} WHERE parent = $parent`,
        { parent },
      ));
      const callerPrefix = parent === '' ? '' : `${parent}/`;
      const files: AtomSummary[] = fileRows.map(r => ({
        type: 'object-summary',
        key: callerPrefix + r.name,
      }));
      const folders: AtomSummary[] = folderRows.map(r => ({
        type: 'folder-summary',
        key: callerPrefix + r.name,
      }));
      const merged: AtomSummary[] = [...files, ...folders]
        .filter(s => !this.isIgnored(s.key));
      return merged;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one SurrealDB record with its extension in the `extension` field; its record id '
          + 'is the key without the extension, so a key holds one object.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over SurQL SELECT results; LIMIT/START pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject is a CREATE on the record id, the key without its extension, which fails when the '
          + 'record exists. A content write is one UPDATE … WHERE revision = $revision on the token it read, and '
          + 'SurrealDB fails the later of two commits that write the same record. removeAtoms checks a folder for '
          + 'children and deletes it in separate requests. A transaction would not close that gap: SurrealDB runs '
          + 'transactions at snapshot isolation, which misses a child another transaction creates meanwhile.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'best-effort',
      },
    });
  }
}
