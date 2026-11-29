import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  type ContentiaError,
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
  CompatibilityDate,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  naturalCompare,
  pathToSegments,
  serializeStorageContent,
  StorageRepository,
  unsupportedChanges,
  type WritePreconditionsCapability,
} from 'contentia/storage';

import { WebDavConfig, WebDavDataSource } from '../datasources/webdav-datasource.js';

/** Lift a `Promise<ContentiaResult<A>>` into `Effect<A, ContentiaError>`. */
const liftResult = <A>(promise: Promise<Result.Result<A, ContentiaError>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/** ISO timestamp from an optional `Date`, or `undefined` when the server gave none. */
const isoOrUndefined = (date: Date | undefined): string | undefined => date?.toISOString();

/**
 * A {@link StorageRepository} backed by any RFC 4918 WebDAV server — Nextcloud,
 * ownCloud, Apache `mod_dav`, `rclone serve webdav`, and friends.
 *
 * WebDAV maps almost one-to-one onto the storage contract: collections are
 * folders, resources are objects, and `PROPFIND`/`GET`/`PUT`/`DELETE`/`MKCOL`
 * cover every operation. As with the filesystem repository, keys are
 * extension-free: the on-server file extension is chosen from the serializer
 * registry and hidden from callers.
 *
 * The implementation is runtime-agnostic — it only needs a `fetch`.
 */
export class WebDavStorageRepository extends StorageRepository {
  private readonly dataSource: WebDavDataSource;
  private readonly availableExtensions: readonly string[];
  private readonly writePreconditions: WritePreconditionsCapability;

  constructor(
    config: WebDavConfig,
    private readonly serializerRegistry: StorageSerializerRegistry,
    private readonly defaultFileExtension: string,
    /** Optional policy for picking the on-server extension of a new object. */
    private readonly determineExtension: DetermineExtension = defaultDetermineExtension,
  ) {
    super();
    if (defaultFileExtension.startsWith('.')) {
      this.defaultFileExtension = defaultFileExtension.slice(1);
    }
    this.availableExtensions = Object.keys(this.serializerRegistry);
    this.dataSource = new WebDavDataSource(config, this.availableExtensions);
    this.writePreconditions = webDavWritePreconditions(
      config.conditionalRequests === true,
      this.availableExtensions.length,
    );
  }

  private resolveExtension(
    key: string,
    metadata: StorageObject['metadata'] | undefined,
  ): Effect.Effect<string, ContentiaError> {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (!requested) return Effect.succeed(this.defaultFileExtension);
    if (!this.serializerRegistry[requested]) {
      return Effect.fail(
        new BadRequestError(
          `determineExtension returned unregistered extension "${requested}". `
            + `Available: ${this.availableExtensions.join(', ')}`,
          { translation: { message: 'storage.webdav.invalidRequest' } },
        ),
      );
    }
    return Effect.succeed(requested);
  }

  /**
   * `metadata.revisionId` is the resource's `getetag`, from the same `PROPFIND` that located it.
   * The `GET` that follows may see a newer body; a revision older than the body only makes a
   * later conditional update fail, never overwrite unseen content.
   */
  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.dataSource.resolveExisting(key));
        if (!resolved) {
          return yield* Effect.fail(
            new NotFoundError(`No object found at key "${key}"`, {
              translation: { message: 'storage.webdav.fileNotFound' },
            }),
          );
        }
        const raw = yield* liftResult(this.dataSource.readFile(key, resolved.extension));
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw,
        });
        return {
          type: 'object',
          key,
          createdAt: isoOrUndefined(resolved.resource.creationDate),
          updatedAt: isoOrUndefined(resolved.resource.lastModified),
          content,
          metadata: {
            extension: resolved.extension,
            ...(resolved.resource.etag === undefined ? {} : { revisionId: resolved.resource.etag }),
          },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const resource = yield* liftResult(this.dataSource.statResource(key));
        if (!resource || !resource.isCollection) {
          return yield* Effect.fail(
            new NotFoundError(`No folder found at key "${key}"`, {
              translation: { message: 'storage.webdav.directoryNotFound' },
            }),
          );
        }
        return {
          type: 'folder',
          key,
          createdAt: isoOrUndefined(resource.creationDate),
          updatedAt: isoOrUndefined(resource.lastModified),
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const resource = yield* liftResult(this.dataSource.statResource(key));
        if (resource?.isCollection) {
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

  /**
   * Checks every registered extension for an existing object, then `PUT`s with
   * `If-None-Match: *`, so a server that honours it refuses the write when the file appeared in
   * between.
   */
  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(
            new InvalidData('Object content is required for creation', {
              translation: { message: 'storage.webdav.contentRequired' },
            }),
          );
        }
        const existing = yield* liftResult(this.dataSource.resolveExisting(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
              { translation: { message: 'storage.webdav.entryAlreadyExists' } },
            ),
          );
        }
        const extension = yield* this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        yield* liftResult(this.dataSource.writeFile(create.key, extension, serialized, { ifNoneMatch: '*' }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.dataSource.resolveExisting(create.key));
        const extension = existing
          ? existing.extension
          : yield* this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        yield* liftResult(this.dataSource.writeFile(create.key, extension, serialized));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * With `metadata.revisionId`, compares it with the resource's current `getetag`, then `PUT`s with
   * `If-Match: <revisionId>`, so a server that honours it refuses the write when the resource
   * changed in between. Without one, the write is unconditional.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.dataSource.resolveExisting(update.key));
        if (!existing) {
          return yield* Effect.fail(
            new NotFoundError(`No object found at key "${update.key}"`, {
              translation: { message: 'storage.webdav.fileNotFound' },
            }),
          );
        }
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && existing.resource.etag !== expected) {
          return yield* Effect.fail(
            new VersionMismatchError(
              existing.resource.etag === undefined
                ? `The server reports no ETag for "${update.key}", so revision ${expected} cannot be checked`
                : `Object "${update.key}" is at revision ${existing.resource.etag}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          yield* liftResult(
            this.dataSource.writeFile(
              update.key,
              existing.extension,
              serialized,
              expected === undefined ? undefined : { ifMatch: expected },
            ),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.dataSource.ensureCollection(folderCreate.key));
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
          const statResult = yield* Effect.result(liftResult(this.dataSource.statResource(key)));
          if (Result.isFailure(statResult)) {
            yield* emit.recoverableError(statResult.failure);
            skipped += 1;
            continue;
          }

          // A collection at `key`: refuse to delete it while it still has children. `DELETE` on a
          // collection is recursive (RFC 4918 §9.6.1), so this is a check, then a delete.
          if (statResult.success?.isCollection) {
            const children = yield* Effect.result(liftResult(this.dataSource.listChildren(key)));
            if (Result.isFailure(children)) {
              yield* emit.recoverableError(children.failure);
              skipped += 1;
              continue;
            }
            if (children.success.length > 0) {
              yield* emit.recoverableError(
                new ForbiddenError(`Folder "${key}" is not empty`, {
                  translation: { message: 'storage.webdav.directoryNotEmpty' },
                }),
              );
              skipped += 1;
              continue;
            }
            const deleted = yield* Effect.result(liftResult(this.dataSource.deleteResource(key)));
            if (Result.isFailure(deleted)) {
              yield* emit.recoverableError(deleted.failure);
              skipped += 1;
            } else {
              yield* emit.data(key);
              removed += 1;
            }
            continue;
          }

          // Otherwise resolve the object's on-server file (key + extension).
          const resolved = yield* Effect.result(liftResult(this.dataSource.resolveExisting(key)));
          if (Result.isFailure(resolved)) {
            yield* emit.recoverableError(resolved.failure);
            skipped += 1;
            continue;
          }
          if (!resolved.success) {
            yield* emit.recoverableError(
              new NotFoundError(`No atom found at key "${key}"`, {
                translation: { message: 'storage.webdav.atomNotFound' },
              }),
            );
            skipped += 1;
            continue;
          }
          const target = `${key}.${resolved.success.extension}`;
          const deleted = yield* Effect.result(liftResult(this.dataSource.deleteResource(target)));
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += 1;
          } else {
            yield* emit.data(key);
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
        const { summaries, total, missingFolder, recoverableErrors } = yield* this.collectSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        for (const err of recoverableErrors) yield* emit.recoverableError(err);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, total, missingFolder, recoverableErrors } = yield* this.collectSummaries(folderKey, options);
        if (missingFolder) yield* emit.recoverableError(missingFolder);
        for (const err of recoverableErrors) yield* emit.recoverableError(err);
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
        return { total };
      })
    );
  }

  /**
   * Recursively collect WebDAV children under `folderKey` up to
   * `maxRelativeDepth` levels below the starting collection. Depth=1 lists
   * direct children only, matching `PROPFIND Depth: 1` semantics.
   *
   * All PROPFIND failures are surfaced rather than silently swallowed:
   * - A `NotFoundError` at depth 1 is returned as `missingFolder` (the
   *   canonical "folder does not exist" signal for the listing contract).
   * - Any other failure at depth 1 or any failure at depth > 1 is collected
   *   in `recoverableErrors` so the caller can route them through
   *   `emit.recoverableError`.
   */
  private async collectWebDavEntriesRecursively(
    folderKey: string,
    maxRelativeDepth: number,
    currentRelativeDepth: number = 1,
  ): Promise<{
    children: Array<{ key: string, isCollection: boolean }>,
    missingFolder?: ContentiaError,
    recoverableErrors: ContentiaError[],
  }> {
    const listing = await this.dataSource.listChildren(folderKey);
    if (Result.isFailure(listing)) {
      if (currentRelativeDepth === 1 && listing.failure instanceof NotFoundError) {
        return { children: [], missingFolder: listing.failure, recoverableErrors: [] };
      }
      return { children: [], recoverableErrors: [listing.failure] };
    }
    const children: Array<{ key: string, isCollection: boolean }> = [];
    const recoverableErrors: ContentiaError[] = [];
    for (const child of listing.success) {
      children.push({ key: child.key, isCollection: child.isCollection });
      if (child.isCollection && currentRelativeDepth < maxRelativeDepth) {
        const nested = await this.collectWebDavEntriesRecursively(
          child.key,
          maxRelativeDepth,
          currentRelativeDepth + 1,
        );
        children.push(...nested.children);
        recoverableErrors.push(...nested.recoverableErrors);
      }
    }
    return { children, recoverableErrors };
  }

  /**
   * Shared listing core: recursively collects children via `PROPFIND Depth: 1`
   * calls up to `options.depth` levels. Sorts naturally and paginates in
   * memory. A missing collection is reported via `missingFolder` (a recoverable
   * {@link NotFoundError}) rather than failing the stream. Non-404 PROPFIND
   * failures (at any depth) are returned in `recoverableErrors` for the caller
   * to forward through `emit.recoverableError`.
   */
  private collectSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    {
      summaries: ReadonlyArray<AtomSummary>,
      total: number,
      missingFolder?: ContentiaError,
      recoverableErrors: ContentiaError[],
    },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const { children, missingFolder, recoverableErrors } = yield* Effect.promise(() =>
        this.collectWebDavEntriesRecursively(folderKey, options.depth)
      );
      if (missingFolder) {
        return { summaries: [] as ReadonlyArray<AtomSummary>, total: 0, missingFolder, recoverableErrors };
      }

      const summaries = children.map((child): AtomSummary => {
        if (child.isCollection) {
          return { type: 'folder-summary', key: child.key };
        }
        let key = child.key;
        for (const extension of this.availableExtensions) {
          if (key.endsWith(`.${extension}`)) {
            key = key.slice(0, -(extension.length + 1));
            break;
          }
        }
        return { type: 'object-summary', key };
      });

      const sorted = [...summaries].sort((a, b) => naturalCompare(a.key, b.key));
      const total = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), total, recoverableErrors };
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-19'),
      fileExtensions: {
        supported: true,
        description: 'Stores objects as files on the WebDAV server using any registered serializer extension',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over a PROPFIND Depth:1 listing; cursor pagination is not supported.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: this.writePreconditions,
    });
  }
}

/**
 * What a WebDAV repository can claim. The `If-None-Match: *` and `If-Match` headers are sent on
 * every create and revision-checked update; whether the server evaluates them is up to the
 * server, so they count as enforced only when `conditionalRequests` says it does.
 */
const webDavWritePreconditions = (
  conditionalRequests: boolean,
  extensionCount: number,
): WritePreconditionsCapability => {
  const singlePath = extensionCount === 1;
  const ifAbsent = conditionalRequests && singlePath ? 'enforced' : 'best-effort';
  const ifVersion = conditionalRequests ? 'enforced' : 'best-effort';
  const absent = !conditionalRequests
    ? 'createObject checks for an existing object, then PUTs with If-None-Match: *, which this server is not known to honour.'
    : singlePath
    ? 'createObject PUTs with If-None-Match: *, which the server refuses with 412 when the file exists.'
    : 'createObject PUTs with If-None-Match: *, which guards one file name; with several registered '
      + 'extensions, two racing creates that pick different extensions both succeed.';
  const version = conditionalRequests
    ? 'updateObject PUTs with If-Match: <revisionId>, the getetag of the earlier read; the server refuses a stale one with 412.'
    : 'updateObject compares revisionId (the getetag) with the current getetag, then PUTs.';
  return {
    description: `${absent} ${version} WebDAV DELETE on a collection is recursive, so removeAtoms lists a `
      + 'folder, then deletes it only when it was empty.',
    ifAbsent,
    ifVersion,
    ifEmpty: 'best-effort',
  };
};

/** A path segment count helper kept for parity with the filesystem repository. */
export const webDavKeyDepth = (key: string): number => pathToSegments(key).length;
