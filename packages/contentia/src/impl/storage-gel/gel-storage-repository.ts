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

import type { GelDataSource } from './gel-datasource.js';

export interface GelStorageRepositoryOptions {
  readonly dataSource: GelDataSource;
  /** EdgeQL type name for file records. Default `ContentiaFile`. */
  readonly fileType?: string;
  /** EdgeQL type name for folder records. Default `ContentiaFolder`. */
  readonly folderType?: string;
  /** Optional `module::Type` qualifier; default is the unqualified type name. */
  readonly moduleName?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_TYPE = 'ContentiaFile';
const DEFAULT_FOLDER_TYPE = 'ContentiaFolder';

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

/** EdgeQL identifier guard — type names and module names. */
const validateIdentifier = (name: string): void => {
  // EdgeQL identifiers are PascalCase or snake_case; module names are
  // lowercase. We accept either to be flexible. No `::` allowed in the
  // value passed to validateIdentifier; the moduleName is interpolated
  // separately.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid EdgeQL identifier: ${name}`);
  }
};

interface StoredRow {
  id?: string;
  path: string;
  parent: string;
  name: string;
  extension?: string | null;
  content?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A {@link StorageRepository} on Gel (formerly EdgeDB), over the HTTP EdgeQL endpoint. Each atom is
 * one object of an EdgeQL type, `ContentiaFile` or `ContentiaFolder` by default.
 *
 * - Writes are shape literals with typed parameters: `INSERT ContentiaFile { path := <str>$path, … }`.
 * - Reads name the properties they load: `SELECT ContentiaFile { id, path, parent, content }`.
 * - `createFolder` inserts with `UNLESS CONFLICT ON .path`, so an existing folder is left as it is,
 *   and a file upsert adds `ELSE ( UPDATE … )`.
 * - `removeAtoms` is one `FOR p IN array_unpack(<array<str>>$paths) UNION ( DELETE … )` query: one
 *   statement, one transaction.
 */
export class GelStorageRepository extends StorageRepository {
  private readonly dataSource: GelDataSource;
  private readonly fileType: string;
  private readonly folderType: string;
  private readonly moduleName: string | undefined;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: GelStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileType = DEFAULT_FILE_TYPE,
      folderType = DEFAULT_FOLDER_TYPE,
      moduleName,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIdentifier(fileType);
    validateIdentifier(folderType);
    if (moduleName !== undefined) validateIdentifier(moduleName);

    this.dataSource = dataSource;
    this.fileType = fileType;
    this.folderType = folderType;
    this.moduleName = moduleName;
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── helpers ─────────────────────────

  /** Qualified type name (`module::Type`) for use inside EdgeQL queries. */
  private qualifyType(type: string): string {
    return this.moduleName ? `${this.moduleName}::${type}` : type;
  }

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

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its file row via one EdgeQL query:
   *
   *     SELECT ContentiaFile { id, path, parent, name, extension, content, createdAt, updatedAt }
   *     FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1
   *
   * Indexed on `(parent, name)` if the user has declared the suggested
   * schema index.
   */
  private async findFileRow(key: string): Promise<StoredRow | null> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const r = await this.dataSource.one<StoredRow>(
      `SELECT ${this.qualifyType(this.fileType)} { id, path, parent, name, extension, content, createdAt, updatedAt }
       FILTER .parent = <str>$parent AND .name = <str>$name LIMIT 1`,
      { parent, name },
    );
    if (Result.isFailure(r)) return null;
    return r.success;
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* Effect.promise(() => this.findFileRow(key));
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`Gel row not found: ${key}`));
        }
        const extension = row.extension ?? this.defaultFileExtension;
        const content = yield* Effect.promise(() => this.deserialize(extension, row.content ?? ''));
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: row.createdAt ?? new Date(0).toISOString(),
          updatedAt: row.updatedAt ?? new Date(0).toISOString(),
          content,
          // Gel auto-generates UUID ids for every object — surface as revisionId.
          metadata: { extension, revisionId: row.id ?? row.path },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          const probe = yield* liftResult(this.dataSource.one<{ id: string }>(
            `SELECT ${this.qualifyType(this.fileType)} { id } LIMIT 1`,
          ));
          if (probe) {
            const now = new Date().toISOString();
            return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
          }
          const folderProbe = yield* liftResult(this.dataSource.one<{ id: string }>(
            `SELECT ${this.qualifyType(this.folderType)} { id } LIMIT 1`,
          ));
          if (folderProbe) {
            const now = new Date().toISOString();
            return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
          }
          return yield* Effect.fail(new NotFoundError('Gel root folder is empty'));
        }
        const explicit = yield* liftResult(this.dataSource.one<StoredRow>(
          `SELECT ${this.qualifyType(this.folderType)} { id, path, parent, name, createdAt, updatedAt }
           FILTER .path = <str>$path LIMIT 1`,
          { path: k },
        ));
        if (explicit) {
          return {
            type: 'folder',
            key: k,
            createdAt: explicit.createdAt ?? new Date(0).toISOString(),
            updatedAt: explicit.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // Implicit folder: any descendant file with this as parent?
        const childProbe = yield* liftResult(this.dataSource.one<{ id: string }>(
          `SELECT ${this.qualifyType(this.fileType)} { id } FILTER .parent = <str>$parent LIMIT 1`,
          { parent: k },
        ));
        if (childProbe) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`Gel folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* Effect.promise(() => this.findFileRow(key));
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
        const existing = yield* Effect.promise(() => this.findFileRow(create.key));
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
        const serialized = yield* Effect.promise(() => this.serialize(extension, create.content));
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();
        // `:=` is the EdgeQL assignment operator (not `=`, which is comparison).
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.fileType)} {
             path := <str>$path,
             parent := <str>$parent,
             name := <str>$name,
             extension := <str>$extension,
             content := <str>$content,
             createdAt := <str>$now,
             updatedAt := <str>$now
           }`,
          { path: fullPath, parent, name, extension, content: serialized, now },
        ));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* Effect.promise(() => this.findFileRow(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Gel row not found: ${update.key}`));
        }
        if (update.content) {
          const extension = existing.extension ?? this.defaultFileExtension;
          const serialized = yield* Effect.promise(() => this.serialize(extension, update.content!));
          yield* liftResult(this.dataSource.query(
            `UPDATE ${this.qualifyType(this.fileType)}
             FILTER .path = <str>$path
             SET { content := <str>$content, updatedAt := <str>$now }`,
            { path: existing.path, content: serialized, now: new Date().toISOString() },
          ));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* Effect.promise(() => this.findFileRow(create.key));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* Effect.promise(() => this.serialize(extension, create.content!))
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();
        // `UNLESS CONFLICT ON .path ELSE ( UPDATE … )` — EdgeQL's
        // UPSERT idiom. On conflict the ELSE branch runs as the
        // alternate action.
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.fileType)} {
             path := <str>$path, parent := <str>$parent, name := <str>$name,
             extension := <str>$extension, content := <str>$content,
             createdAt := <str>$now, updatedAt := <str>$now
           }
           UNLESS CONFLICT ON .path
           ELSE (
             UPDATE ${this.qualifyType(this.fileType)}
             SET { content := <str>$content, updatedAt := <str>$now }
           )`,
          { path: fullPath, parent, name, extension, content: serialized, now },
        ));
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
        const now = new Date().toISOString();
        // UNLESS CONFLICT ON .path with no ELSE branch — idempotent
        // insert; existing rows are left untouched.
        yield* liftResult(this.dataSource.query(
          `INSERT ${this.qualifyType(this.folderType)} {
             path := <str>$path,
             parent := <str>$parent,
             name := <str>$name,
             createdAt := <str>$now,
             updatedAt := <str>$now
           }
           UNLESS CONFLICT ON .path`,
          { path: k, parent, name, now },
        ));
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

        // ── Round-trip 1: resolve every key to its full path via parallel SELECTs.
        const resolved = yield* Effect.promise(async () => {
          const out: Array<{ key: string, resolved: StoredRow | null }> = [];
          for (const k of cleanKeys) {
            out.push({ key: k, resolved: await this.findFileRow(k) });
          }
          return out;
        });

        const found = resolved.filter(r => r.resolved !== null) as Array<{ key: string, resolved: StoredRow }>;
        const fileMissing = resolved.filter(r => r.resolved === null);

        // ── Round-trip 1b: for keys with no matching ContentiaFile, probe ContentiaFolder.
        interface FolderProbeResult {
          key: string;
          folderRow: StoredRow | null;
          hasChildren: boolean;
        }
        const folderProbes = yield* Effect.promise(async (): Promise<FolderProbeResult[]> => {
          const results: FolderProbeResult[] = [];
          for (const m of fileMissing) {
            const folderResult = await this.dataSource.one<StoredRow>(
              `SELECT ${this.qualifyType(this.folderType)} { id, path, parent, name, createdAt, updatedAt }
               FILTER .path = <str>$path LIMIT 1`,
              { path: m.key },
            );
            const folderRow = Result.isSuccess(folderResult) ? (folderResult.success as StoredRow | null) : null;
            let hasChildren = false;
            if (folderRow) {
              const childResult = await this.dataSource.one<{ id: string }>(
                `SELECT ${this.qualifyType(this.fileType)} { id } FILTER .parent = <str>$parent LIMIT 1`,
                { parent: m.key },
              );
              if (Result.isSuccess(childResult) && childResult.success) {
                hasChildren = true;
              } else {
                const folderChildResult = await this.dataSource.one<{ id: string }>(
                  `SELECT ${this.qualifyType(this.folderType)} { id } FILTER .parent = <str>$parent LIMIT 1`,
                  { parent: m.key },
                );
                hasChildren = Result.isSuccess(folderChildResult) && folderChildResult.success !== null;
              }
            }
            results.push({ key: m.key, folderRow, hasChildren });
          }
          return results;
        });

        const emptyFolders = folderProbes.filter(p => p.folderRow !== null && !p.hasChildren) as Array<
          FolderProbeResult & { folderRow: StoredRow }
        >;
        const nonEmptyFolders = folderProbes.filter(p => p.folderRow !== null && p.hasChildren);
        const trulyMissing = folderProbes.filter(p => p.folderRow === null);

        // ── Round-trip 2: ONE EdgeQL `FOR ... UNION (...)` query for files.
        // Single statement; one transaction. Iterates the unpacked
        // <array<str>> parameter, running DELETE once per element.
        if (found.length > 0) {
          const paths = found.map(f => f.resolved.path);
          yield* liftResult(this.dataSource.query(
            `FOR p IN array_unpack(<array<str>>$paths) UNION (
               DELETE ${this.qualifyType(this.fileType)} FILTER .path = p
             )`,
            { paths },
          ));
        }

        // ── Round-trip 3: delete empty folder records one by one.
        for (const ef of emptyFolders) {
          yield* liftResult(this.dataSource.query(
            `DELETE ${this.qualifyType(this.folderType)} FILTER .path = <str>$path`,
            { path: ef.folderRow.path },
          ));
        }

        for (const f of found) yield* emit.data(f.key);
        for (const ef of emptyFolders) yield* emit.data(ef.key);
        for (const nef of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${nef.key}`));
        }
        for (const m of trulyMissing) {
          yield* emit.recoverableError(new NotFoundError(`Gel row not found: ${m.key}`));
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
   * Two parallel EdgeQL queries — one per type — with `FILTER .parent =
   * <str>$parent`. Could be one query via a UNION but the two-statement
   * form is clearer.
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

  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const parent = stripSlashes(folderKey);
      const fileRows = yield* liftResult(this.dataSource.query<StoredRow>(
        `SELECT ${this.qualifyType(this.fileType)} { id, path, parent, name, extension }
         FILTER .parent = <str>$parent`,
        { parent },
      ));
      const folderRows = yield* liftResult(this.dataSource.query<StoredRow>(
        `SELECT ${this.qualifyType(this.folderType)} { id, path, parent, name }
         FILTER .parent = <str>$parent`,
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
          'Each object is one Gel row of type ContentiaFile; the extension is stored in the `extension` property.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over EdgeQL result arrays; native OFFSET/LIMIT pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
    });
  }
}
