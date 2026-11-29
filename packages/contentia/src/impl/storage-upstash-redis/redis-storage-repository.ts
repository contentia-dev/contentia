import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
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
  type RedisCommandResult,
  UpstashRedisDataSource,
  type UpstashRedisDataSourceOptions,
} from './redis-datasource.js';
import {
  CREATE_FOLDER_SCRIPT,
  CREATE_SCRIPT,
  REMOVE_FOLDER_SCRIPT,
  REMOVE_OBJECT_SCRIPT,
  UPDATE_SCRIPT,
  UPSERT_SCRIPT,
} from './redis-scripts.js';

export interface UpstashRedisStorageRepositoryOptions extends UpstashRedisDataSourceOptions {
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  /**
   * Namespace prefix for every Redis key this repository touches. Defaults to
   * `contentia:storage`. Set this per tenant for multi-tenant deployments.
   */
  readonly namespace?: string;
  readonly determineExtension?: DetermineExtension;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** `a/b/c` → `{ parent: 'a/b', name: 'c' }`; `c` → `{ parent: '', name: 'c' }`. */
const splitPath = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const last = k.lastIndexOf('/');
  return last === -1 ? { parent: '', name: k } : { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/**
 * A {@link StorageRepository} backed by Redis via the
 * [Upstash REST API](https://upstash.com/docs/redis/features/restapi). Designed
 * for edge deployments where a TCP connection to Redis is not available but
 * HTTPS is — Cloudflare Workers, Vercel Edge, Deno Deploy.
 *
 * Key layout (configurable namespace, defaults to `contentia:storage`):
 *
 *     <namespace>:file:<path>.<ext>   → hash: `content` (serialized), `revision` (write counter)
 *     <namespace>:folder:<path>       → empty marker so empty folders exist
 *     <namespace>:children:<path>     → set: `f:<name>.<ext>` and `d:<name>` per child of the folder
 *
 * Every write is one Lua script (`EVAL`), which Redis runs as one atomic step,
 * and keeps the child index of the folder it writes in up to date: the
 * existence check and the insert of `createObject`, the revision check and the
 * write of `updateObject`, and the emptiness check (`SCARD` of the child index)
 * and the delete of a folder each happen together.
 *
 * Listing a folder reads its child index with one `SMEMBERS`. Finding an
 * extension-free key issues one pipelined `EXISTS` per registered serializer
 * extension in a single round-trip.
 */
export class UpstashRedisStorageRepository extends StorageRepository {
  private readonly dataSource: UpstashRedisDataSource;
  private readonly namespace: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly determineExtension: DetermineExtension;

  constructor(options: UpstashRedisStorageRepositoryOptions) {
    super();
    const {
      serializerRegistry,
      defaultFileExtension,
      namespace = 'contentia:storage',
      determineExtension = defaultDetermineExtension,
      ...dataSourceOptions
    } = options;
    this.dataSource = new UpstashRedisDataSource(dataSourceOptions);
    this.namespace = namespace.replace(/:+$/, '');
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
  }

  // -----------------------------------------------------------------------
  // Key construction
  // -----------------------------------------------------------------------

  private fileKey(path: string, extension: string): string {
    return `${this.namespace}:file:${trimSlashes(path)}.${extension}`;
  }

  private folderKey(path: string): string {
    return `${this.namespace}:folder:${trimSlashes(path)}`;
  }

  /** The set of `f:<name>.<ext>` and `d:<name>` entries for the objects and folders in `folder`. */
  private childIndexKey(folder: string): string {
    return `${this.namespace}:children:${trimSlashes(folder)}`;
  }

  /**
   * `folder` and every folder above it, top down, as the `link_folders` keys (the folder's marker,
   * then the child index of the folder above it) and arguments (the folder's entry) of the scripts.
   */
  private folderLinks(folder: string): { keys: string[], args: string[] } {
    const segments = trimSlashes(folder).split('/').filter(s => s !== '');
    const keys: string[] = [];
    const args: string[] = [];
    segments.forEach((name, i) => {
      keys.push(this.folderKey(segments.slice(0, i + 1).join('/')), this.childIndexKey(segments.slice(0, i).join('/')));
      args.push(`d:${name}`);
    });
    return { keys, args };
  }

  /** The entry of the object at `key` in its folder's child index. */
  private objectEntry(key: string, extension: string): string {
    return `f:${splitPath(key).name}.${extension}`;
  }

  /** Run one of the scripts in `redis-scripts.ts`. */
  private evalScript<T>(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Effect.Effect<T, ContentiaError> {
    return liftResult(this.dataSource.run<T>(['EVAL', script, keys.length, ...keys, ...args]));
  }

  // -----------------------------------------------------------------------
  // Serialization plumbing (same shape as every other StorageRepository)
  // -----------------------------------------------------------------------

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  // -----------------------------------------------------------------------
  // Existence probes
  // -----------------------------------------------------------------------

  /**
   * Pipeline an `EXISTS` for each registered extension against the path's
   * `<namespace>:file:<key>.<ext>` form — one HTTP round-trip resolves the
   * extension regardless of how many serializers are registered.
   */
  private async findExistingExtension(key: string): Promise<ContentiaResult<string | null>> {
    const path = trimSlashes(key);
    const commands = this.availableExtensions.map(ext => ['EXISTS', this.fileKey(path, ext)] as const);
    const piped = await this.dataSource.pipeline<number>(commands);
    if (Result.isFailure(piped)) return Result.fail(piped.failure);
    for (let i = 0; i < piped.success.length; i++) {
      const entry = piped.success[i] as RedisCommandResult<number>;
      if (entry.error) continue;
      if ((entry.result ?? 0) > 0) return Result.succeed(this.availableExtensions[i]);
    }
    return Result.succeed(null);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const extension = yield* liftResult(this.findExistingExtension(key));
        if (!extension) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const fields = yield* liftResult(
          this.dataSource.run<[string | null, string | null]>([
            'HMGET',
            this.fileKey(key, extension),
            'content',
            'revision',
          ]),
        );
        const [raw, revision] = fields;
        if (raw === null) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const content = yield* deserializeStorageContent(this.serializerRegistry, { key, extension, raw });
        return {
          type: 'object',
          key: trimSlashes(key),
          content,
          metadata: { extension, ...(revision === null ? {} : { revisionId: revision }) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed !== '') {
          const exists = yield* liftResult(
            this.dataSource.run<number>(['EXISTS', this.folderKey(trimmed)]),
          );
          if ((exists ?? 0) === 0) {
            return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
          }
        }
        return { type: 'folder', key: trimmed } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed !== '') {
          const folderExists = yield* liftResult(
            this.dataSource.run<number>(['EXISTS', this.folderKey(trimmed)]),
          );
          if ((folderExists ?? 0) > 0) {
            return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit) as Effect.Effect<
              Atom,
              ContentiaError
            >;
          }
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
        const existing = yield* liftResult(this.findExistingExtension(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing}`,
            ),
          );
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        // The script checks the key under every extension and writes it in one step, so a
        // concurrent create that raced past the lookup above makes it fail.
        const candidates = this.availableExtensions.map(ext => this.fileKey(create.key, ext));
        const { parent } = splitPath(create.key);
        const links = this.folderLinks(parent);
        const created = yield* this.evalScript<number>(
          CREATE_SCRIPT,
          [...candidates, this.childIndexKey(parent), ...links.keys],
          [
            candidates.length,
            candidates.indexOf(this.fileKey(create.key, extension)) + 1,
            serialized,
            this.objectEntry(create.key, extension),
            ...links.args,
          ],
        );
        if (created !== 1) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(`An object with key "${create.key}" was created concurrently`),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingExtension(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        const expected = update.metadata?.revisionId;
        const mismatch = () => new VersionMismatchError(`Object "${update.key}" is not at revision ${expected}`);
        if (!update.content) {
          const current = yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
          if (expected !== undefined && current.metadata?.revisionId !== expected) {
            return yield* Effect.fail(mismatch());
          }
          return current;
        }
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: update.key,
          extension: existing,
          content: update.content,
        });
        // The script compares the revision and writes in one step.
        const revision = yield* this.evalScript<number>(
          UPDATE_SCRIPT,
          [this.fileKey(update.key, existing)],
          [serialized, expected ?? ''],
        );
        if (revision === -1) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        if (revision === 0) return yield* Effect.fail(mismatch());
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findExistingExtension(create.key));
        const extension = existing ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const { parent } = splitPath(create.key);
        const links = this.folderLinks(parent);
        yield* this.evalScript<number>(
          UPSERT_SCRIPT,
          [this.fileKey(create.key, extension), this.childIndexKey(parent), ...links.keys],
          [serialized, this.objectEntry(create.key, extension), ...links.args],
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const links = this.folderLinks(folderCreate.key);
        if (links.keys.length > 0) yield* this.evalScript<number>(CREATE_FOLDER_SCRIPT, links.keys, links.args);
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

          // Is `key` a folder?
          const folderExists = yield* Effect.result(liftResult(
            this.dataSource.run<number>(['EXISTS', this.folderKey(trimmed)]),
          ));
          if (Result.isFailure(folderExists)) {
            yield* emit.recoverableError(folderExists.failure);
            skipped += 1;
            continue;
          }
          if ((folderExists.success ?? 0) > 0) {
            // The script checks the folder's child index and deletes the folder in one step.
            const { parent, name } = splitPath(trimmed);
            const outcome = yield* Effect.result(this.evalScript<string>(
              REMOVE_FOLDER_SCRIPT,
              [this.folderKey(trimmed), this.childIndexKey(trimmed), this.childIndexKey(parent)],
              [`d:${name}`],
            ));
            if (Result.isFailure(outcome)) {
              yield* emit.recoverableError(outcome.failure);
              skipped += 1;
            } else if (outcome.success === 'removed') {
              yield* emit.data(trimmed);
              removed += 1;
            } else if (outcome.success === 'not_empty') {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
            } else if (outcome.success === 'missing') {
              yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
              skipped += 1;
            } else {
              yield* emit.recoverableError(
                new InternalError(`Folder removal script returned ${JSON.stringify(outcome.success)}`),
              );
              skipped += 1;
            }
            continue;
          }

          // Otherwise resolve as a file under one of the registered extensions.
          const extension = yield* Effect.result(liftResult(this.findExistingExtension(key)));
          if (Result.isFailure(extension)) {
            yield* emit.recoverableError(extension.failure);
            skipped += 1;
            continue;
          }
          if (!extension.success) {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
            skipped += 1;
            continue;
          }
          const deleted = yield* Effect.result(this.evalScript<number>(
            REMOVE_OBJECT_SCRIPT,
            [this.fileKey(key, extension.success), this.childIndexKey(splitPath(trimmed).parent)],
            [this.objectEntry(trimmed, extension.success)],
          ));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else if (deleted.success === 1) {
            yield* emit.data(trimmed);
            removed += 1;
          } else {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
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
        const exists = yield* liftResult(
          this.dataSource.run<number>(['EXISTS', this.folderKey(trimmed)]),
        );
        if ((exists ?? 0) === 0) {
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

  /** One `SMEMBERS` of the folder's child index. */
  private listFolderLevel(
    trimmed: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const entries = yield* liftResult(this.dataSource.run<string[]>(['SMEMBERS', this.childIndexKey(trimmed)]));

      const seenFiles = new Set<string>();
      const seenFolders = new Set<string>();
      for (const entry of entries) {
        if (entry.startsWith('d:')) {
          seenFolders.add(entry.slice(2));
        } else if (entry.startsWith('f:')) {
          // Strip the extension; an object under an unregistered one is not listed.
          const file = entry.slice(2);
          const ext = this.availableExtensions.find(e => file.endsWith(`.${e}`));
          if (ext !== undefined) seenFiles.add(file.slice(0, -(ext.length + 1)));
        }
      }

      const summaries: AtomSummary[] = [
        ...[...seenFiles].map(name => ({
          type: 'object-summary' as const,
          key: trimmed === '' ? name : `${trimmed}/${name}`,
        })),
        ...[...seenFolders].map(name => ({
          type: 'folder-summary' as const,
          key: trimmed === '' ? name : `${trimmed}/${name}`,
        })),
      ];
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-19'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a Redis hash keyed by `<namespace>:file:<path>.<ext>`.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: "In-memory slicing over the folder's child index; cursor pagination is not exposed.",
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Every conditional write is one Lua script, which Redis runs as one atomic step: createObject '
          + 'checks the key under every registered extension, updateObject compares the revision counter, and a folder '
          + "delete checks that the folder's child index is empty before it deletes the folder.",
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
