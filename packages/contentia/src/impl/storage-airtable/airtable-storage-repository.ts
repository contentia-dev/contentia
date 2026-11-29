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
  AirtableDataSource,
  type AirtableDataSourceOptions,
  type AirtableRecord,
  escapeAirtableString,
} from './airtable-datasource.js';

export interface AirtableStorageRepositoryOptions extends AirtableDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly determineExtension?: DetermineExtension;
}

interface StorageFields {
  readonly Parent: string;
  readonly Name: string;
  readonly Path: string;
  readonly Type: 'file' | 'folder';
  readonly Extension?: string;
  readonly Content?: string;
  // Index signature so this satisfies `Record<string, unknown>` — required
  // by the generic constraint on `AirtableRecord<F>`.
  readonly [key: string]: unknown;
}

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/**
 * A file record's revision: a digest of its `Content` field, so it changes
 * exactly when the stored content does.
 */
const revisionOf = async (record: AirtableRecord<StorageFields>): Promise<string> => {
  const bytes = new TextEncoder().encode(String(record.fields.Content ?? ''));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/**
 * A {@link StorageRepository} backed by an Airtable table.
 *
 * Each storage entry is one Airtable record. The table must carry the
 * documented schema (provision once via the Airtable UI):
 *
 *     Parent     — Single line text
 *     Name       — Single line text
 *     Path       — Single line text  (extension-free key; folders are looked up by it)
 *     Type       — Single select     values: file, folder
 *     Extension  — Single line text  (files only)
 *     Content    — Long text         (files only)
 *
 * Two Airtable quirks the repository handles invisibly:
 *
 * - **`filterByFormula` is Airtable's own DSL** — fields in `{Braces}`,
 *   string literals double-quoted with embedded `"` doubled.
 *   {@link escapeAirtableString} keeps user input safe in the formula.
 * - **Batch endpoints cap at 10 records** per call. The data source chunks
 *   bigger batches automatically, so `removeAtoms(50_keys)` quietly fires
 *   the minimum 5 + N HTTP calls instead of one big batch the server would
 *   reject.
 *
 * Airtable has no unique fields and takes no precondition on a write, so
 * every write precondition is a lookup followed by the write, in separate
 * requests. `metadata.revisionId` is a digest of the record's `Content`: an
 * Airtable record carries no version or modified time (only `createdTime`).
 */
export class AirtableStorageRepository extends StorageRepository {
  private readonly dataSource: AirtableDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: AirtableStorageRepositoryOptions) {
    super();
    this.dataSource = new AirtableDataSource(options);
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
   * Find an extension-free file with one `filterByFormula` call that
   * `OR`s every registered extension. Single round-trip regardless of
   * how many serializers are registered — Algolia / D1 / Sanity all use
   * the same trick with their own languages.
   */
  private async findExistingFile(key: string): Promise<ContentiaResult<AirtableRecord<StorageFields> | null>> {
    const { parent, name } = splitKey(key);
    if (name === '') return Result.succeed(null);
    const nameClause = this.availableExtensions
      .map(ext => `{Name} = ${escapeAirtableString(`${name}.${ext}`)}`)
      .join(', ');
    const formula = `AND({Type} = ${escapeAirtableString(TYPE_FILE)}, {Parent} = ${
      escapeAirtableString(parent)
    }, OR(${nameClause}))`;
    const rows = await this.dataSource.list<StorageFields>(formula, { maxRecords: 1 });
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  private async findFolder(path: string): Promise<ContentiaResult<AirtableRecord<StorageFields> | null>> {
    const trimmed = trimSlashes(path);
    if (trimmed === '') return Result.succeed(null);
    const formula = `AND({Type} = ${escapeAirtableString(TYPE_FOLDER)}, {Path} = ${escapeAirtableString(trimmed)})`;
    const rows = await this.dataSource.list<StorageFields>(formula, { maxRecords: 1 });
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  /** Idempotently create folder records for every ancestor of `folderKey`. */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const ancestorParent = segments.slice(0, i).join('/');
      const ancestorName = segments[i];
      const ancestorPath = segments.slice(0, i + 1).join('/');
      const existing = await this.findFolder(ancestorPath);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success) continue;
      const created = await this.dataSource.create<StorageFields>([{
        fields: {
          Parent: ancestorParent,
          Name: ancestorName,
          Path: ancestorPath,
          Type: TYPE_FOLDER,
        },
      }]);
      if (Result.isFailure(created)) return Result.fail(created.failure);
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
        const extension = String(found.fields.Extension ?? '');
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: String(found.fields.Content ?? ''),
        });
        const revisionId = yield* Effect.promise(() => revisionOf(found));
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: found.createdTime,
          updatedAt: found.createdTime,
          content,
          metadata: { extension, revisionId },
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
          createdAt: found.createdTime,
          updatedAt: found.createdTime,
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
        // Airtable has no unique fields, so this lookup and the create are two
        // requests; a create landing between them goes unseen.
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.fields.Extension}`,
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

        yield* liftResult(this.dataSource.create<StorageFields>([{
          fields: {
            Parent: parent,
            Name: `${name}.${extension}`,
            Path: trimSlashes(create.key),
            Type: TYPE_FILE,
            Extension: extension,
            Content: serialized,
          },
        }]));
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
        // Airtable takes no precondition on a record update, so this check and
        // the write are two requests; a change landing between them goes unseen.
        const expected = update.metadata?.revisionId;
        if (expected !== undefined) {
          const current = yield* Effect.promise(() => revisionOf(existing));
          if (current !== expected) {
            return yield* Effect.fail(
              new VersionMismatchError(`Object "${update.key}" is at revision ${current}, not ${expected}`),
            );
          }
        }
        if (update.content) {
          const extension = String(existing.fields.Extension ?? this.defaultFileExtension);
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          yield* liftResult(this.dataSource.update<StorageFields>([{
            id: existing.id,
            fields: { Content: serialized },
          }]));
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

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;

        // 1. Resolve every key to a record id (or surface a per-key error).
        //    Then ship one bulk DELETE that the data source chunks at 10
        //    records per HTTP call — `removeAtoms(50)` becomes 5 calls, not 50.
        const resolved: Array<{ key: string, id: string }> = [];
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
            // Nothing ties a child's `Parent` to the folder record, so this probe
            // and the delete are separate requests; a child created between them
            // is left without its folder.
            const children = yield* Effect.result(liftResult(this.dataSource.list<StorageFields>(
              `{Parent} = ${escapeAirtableString(trimmed)}`,
              { maxRecords: 1 },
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
            resolved.push({ key: trimmed, id: folder.success.id });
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
          resolved.push({ key: trimmed, id: file.success.id });
        }

        if (resolved.length === 0) return { removed, skipped };

        const ids = resolved.map(r => r.id);
        const deletedResult = yield* Effect.result(liftResult(this.dataSource.delete(ids)));
        if (Result.isFailure(deletedResult)) {
          for (const _ of resolved) {
            yield* emit.recoverableError(deletedResult.failure);
            skipped += 1;
          }
          return { removed, skipped };
        }
        const deletedSet = new Set(deletedResult.success);
        for (const { key, id } of resolved) {
          if (deletedSet.has(id)) {
            yield* emit.data(key);
            removed += 1;
          } else {
            yield* emit.recoverableError(new NotFoundError(`Airtable did not confirm deletion of "${key}"`));
            skipped += 1;
          }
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

  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const rows = yield* liftResult(this.dataSource.list<StorageFields>(
        `{Parent} = ${escapeAirtableString(trimmed)}`,
      ));
      const summaries: AtomSummary[] = rows.map((row): AtomSummary => {
        const fields = row.fields;
        const fullKey = trimmed === '' ? fields.Name : `${trimmed}/${fields.Name}`;
        if (fields.Type === TYPE_FOLDER) {
          return { type: 'folder-summary', key: fields.Path };
        }
        const ext = fields.Extension ?? '';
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
        description: 'Stores each object as an Airtable record with `Content` as a Long Text field.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `filterByFormula` results; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Airtable has no unique fields and no conditional writes, so each precondition is a '
          + 'filterByFormula lookup sent before the write, in a separate request. revisionId is a digest of '
          + "the record's Content.",
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
