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
  escapePbFilterValue,
  PocketBaseDataSource,
  type PocketBaseDataSourceOptions,
  type PocketBaseRecord,
} from './pocketbase-datasource.js';

export interface PocketBaseStorageRepositoryOptions extends PocketBaseDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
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

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

/**
 * cyrb53: a 53-bit string hash, as hex. Not cryptographic; it only has to
 * tell two contents apart when PocketBase stamps both with the same
 * `updated` millisecond.
 */
const fingerprint = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
};

/**
 * The revision of a file record: its `updated` autodate plus a fingerprint
 * of its stored content. `updated` alone has millisecond resolution, so two
 * writes in the same millisecond would share it.
 */
const revisionOf = (record: PocketBaseRecord): string => {
  const hash = fingerprint(String(record.content ?? ''));
  return typeof record.updated === 'string' ? `${record.updated}#${hash}` : hash;
};

/**
 * A {@link StorageRepository} backed by [PocketBase](https://pocketbase.io):
 * a single self-hosted binary, SQLite under the hood, REST + JWT on the wire.
 *
 * Each storage entry is one PocketBase record in a configured collection
 * (defaults to `contentia_storage`):
 *
 *     parent      parent folder path
 *     name        basename — includes the extension for files
 *     path        full storage key (indexed for fast lookups)
 *     type        'file' | 'folder'
 *     extension   on-server file extension                    (files only)
 *     content     serialized object content                   (files only)
 *
 * Listing a folder is two calls for non-root keys: one `findOne` to verify
 * the folder exists (`filter=type="folder" && path="folder/path"`), then one
 * list (`filter=parent="folder/path"`). Root listing (`folderKey === ""`) skips
 * the existence check and does a single list call.
 * Finding an extension-free key uses PocketBase's `||` to disjunct N
 * candidate names — `filter=parent="..." && (name="k.json" || name="k.md")`
 * — so the registered serializer extensions get checked in one round-trip.
 *
 * Required collection schema (provision once via the PocketBase admin UI
 * or `pb migrate`):
 *
 *     parent     TEXT
 *     name       TEXT  (indexed, not unique on its own; pair with parent)
 *     path       TEXT  (unique index, required: createObject relies on it)
 *     type       SELECT  values: file, folder
 *     extension  TEXT
 *     content    TEXT
 *
 * The unique index on `path` is what makes `createObject` safe against a
 * concurrent create of the same key: PocketBase answers the second `POST`
 * with a 400 whose `data.path.code` is `validation_not_unique`, which the
 * data source reports as `EntryAlreadyExistsError`.
 *
 * `metadata.revisionId` is the record's `updated` autodate plus a
 * fingerprint of its content. `updateObject` with a `revisionId` compares it
 * with the current record before the `PATCH` and fails with
 * `VersionMismatchError` when they differ. PocketBase has no conditional
 * update, so a write landing between that read and the `PATCH` still wins.
 *
 * Runtime-agnostic — only depends on `fetch`. Caller owns JWT refresh via
 * `auth.tokenProvider`.
 */
export class PocketBaseStorageRepository extends StorageRepository {
  private readonly dataSource: PocketBaseDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: PocketBaseStorageRepositoryOptions) {
    super();
    this.dataSource = new PocketBaseDataSource(options);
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
   * Resolve an extension-free key to its on-PB record in one round-trip:
   * `filter=parent="..." && (name="k.json" || name="k.md" || ...)`.
   * Returns `null` when nothing matches.
   */
  private async findExistingFile(key: string): Promise<ContentiaResult<PocketBaseRecord | null>> {
    const { parent, name } = splitKey(key);
    if (name === '') return Result.succeed(null);
    const nameClause = this.availableExtensions
      .map(ext => `name = ${escapePbFilterValue(`${name}.${ext}`)}`)
      .join(' || ');
    const filter = `type = ${escapePbFilterValue(TYPE_FILE)} && parent = ${
      escapePbFilterValue(parent)
    } && (${nameClause})`;
    const hit = await this.dataSource.findOne(filter);
    if (Result.isFailure(hit)) return Result.fail(hit.failure);
    return Result.succeed(hit.success);
  }

  /**
   * Write a folder record for every missing ancestor of `folderKey`. A folder another writer
   * created first counts as created; a file at an ancestor's path fails the chain.
   */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const ancestorPath = segments.slice(0, i + 1).join('/');
      const atPath = () => this.dataSource.findOne(`path = ${escapePbFilterValue(ancestorPath)}`);
      const existing = await atPath();
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success === null) {
        const created = await this.dataSource.create({
          parent: segments.slice(0, i).join('/'),
          name: segments[i],
          path: ancestorPath,
          type: TYPE_FOLDER,
        });
        if (Result.isSuccess(created)) continue;
        if (!(created.failure instanceof EntryAlreadyExistsError)) return Result.fail(created.failure);
        // The unique index on `path` refused it: another writer got there first. Fine if a folder.
        const raced = await atPath();
        if (Result.isFailure(raced)) return Result.fail(raced.failure);
        if (raced.success?.type !== TYPE_FOLDER) return Result.fail(created.failure);
      } else if (existing.success.type !== TYPE_FOLDER) {
        return Result.fail(
          new EntryAlreadyExistsError(`Cannot create folder "${ancestorPath}": a file is stored there`),
        );
      }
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
        const extension = String(found.extension ?? '');
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: String(found.content ?? ''),
        });
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: typeof found.created === 'string' ? found.created : undefined,
          updatedAt: typeof found.updated === 'string' ? found.updated : undefined,
          content,
          metadata: { extension, revisionId: revisionOf(found) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') return { type: 'folder', key: '' } satisfies Folder;
        const found = yield* liftResult(this.dataSource.findOne(
          `type = ${escapePbFilterValue(TYPE_FOLDER)} && path = ${escapePbFilterValue(trimmed)}`,
        ));
        if (!found) return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        return {
          type: 'folder',
          key: trimmed,
          createdAt: typeof found.created === 'string' ? found.created : undefined,
          updatedAt: typeof found.updated === 'string' ? found.updated : undefined,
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
        const direct = yield* liftResult(this.dataSource.findOne(
          `path = ${escapePbFilterValue(trimmed)}`,
        ));
        if (direct?.type === TYPE_FOLDER) {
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
        const existing = yield* liftResult(this.findExistingFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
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
        // The unique index on `path` refuses this when another writer created the key since the
        // lookup above, and the data source reports that as `EntryAlreadyExistsError`.
        const record = (yield* liftResult(this.dataSource.create({
          parent,
          name: `${name}.${extension}`,
          path: trimSlashes(create.key),
          type: TYPE_FILE,
          extension,
          content: serialized,
        }))) as PocketBaseRecord;
        return {
          type: 'object',
          key: trimSlashes(create.key),
          createdAt: typeof record.created === 'string' ? record.created : undefined,
          updatedAt: typeof record.updated === 'string' ? record.updated : undefined,
          content: create.content,
          metadata: { extension, revisionId: revisionOf(record) },
        } satisfies StorageObject;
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
        // PocketBase's PATCH takes no precondition: a write between this check and the PATCH wins.
        if (expected !== undefined && revisionOf(existing) !== expected) {
          return yield* Effect.fail(
            new VersionMismatchError(`Object "${update.key}" changed since revision ${expected}`),
          );
        }
        if (update.content) {
          const extension = String(existing.extension ?? this.defaultFileExtension);
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          yield* liftResult(this.dataSource.patch(existing.id, { content: serialized }));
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
        for (const key of keys) {
          const trimmed = trimSlashes(key);
          if (trimmed === '') {
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the storage root'));
            skipped += 1;
            continue;
          }

          const direct = yield* Effect.result(liftResult(this.dataSource.findOne(
            `path = ${escapePbFilterValue(trimmed)}`,
          )));
          if (Result.isFailure(direct)) {
            yield* emit.recoverableError(direct.failure);
            skipped += 1;
            continue;
          }

          if (direct.success?.type === TYPE_FOLDER) {
            // One child is enough to refuse: `findOne` asks for one record
            // and skips the count, instead of paging through every child.
            // PocketBase's DELETE takes no precondition, so a child created
            // between this check and the DELETE goes undetected.
            const child = yield* Effect.result(liftResult(this.dataSource.findOne(
              `parent = ${escapePbFilterValue(trimmed)}`,
            )));
            if (Result.isFailure(child)) {
              yield* emit.recoverableError(child.failure);
              skipped += 1;
              continue;
            }
            if (child.success !== null) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
              continue;
            }
            const deleted = yield* Effect.result(liftResult(this.dataSource.delete(direct.success.id)));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(trimmed);
              removed += 1;
            }
            continue;
          }

          // Otherwise resolve as a file with extension.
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
          const deleted = yield* Effect.result(liftResult(this.dataSource.delete(file.success.id)));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else {
            yield* emit.data(trimmed);
            removed += 1;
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
        const folder = yield* liftResult(this.dataSource.findOne(
          `type = ${escapePbFilterValue(TYPE_FOLDER)} && path = ${escapePbFilterValue(trimmed)}`,
        ));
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
      const children = yield* liftResult(this.dataSource.list(
        `parent = ${escapePbFilterValue(trimmed)}`,
      ));
      const summaries: AtomSummary[] = children.map((row): AtomSummary => {
        const name = String(row.name ?? '');
        const fullKey = trimmed === '' ? name : `${trimmed}/${name}`;
        if (row.type === TYPE_FOLDER) {
          return { type: 'folder-summary', key: fullKey };
        }
        const ext = typeof row.extension === 'string' ? row.extension : '';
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
        description: 'Stores each object as a PocketBase record with the on-server name carrying the extension.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over PocketBase\'s `filter=parent="..."` list calls; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: "createObject relies on the collection's unique index on `path`: PocketBase refuses a "
          + 'second record with the same path, reported as EntryAlreadyExistsError. PocketBase has no '
          + 'conditional update or delete, so updateObject compares the revisionId with a fresh read before '
          + 'its PATCH, and removeAtoms looks for a child before its DELETE.',
        ifAbsent: 'enforced',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
