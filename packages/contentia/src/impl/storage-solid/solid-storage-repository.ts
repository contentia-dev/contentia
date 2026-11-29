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
  CompatibilityDate,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  naturalCompare,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { SolidDataSource } from './solid-datasource.js';

export interface SolidStorageRepositoryOptions {
  readonly dataSource: SolidDataSource;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
  '**/.acl',
  '**/.meta',
];

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/**
 * A {@link StorageRepository} backed by a Solid Pod / LDP-compatible
 * server. Resources at URIs, folders at trailing-slash URIs, listings
 * as Turtle.
 *
 * URL layout:
 *
 *     <podRoot>notes/                ← LDP basic container (folder)
 *     <podRoot>notes/hello.md        ← LDP RDF resource (file)
 *     <podRoot>notes/.acl            ← WAC ACL (not managed)
 *
 * The repository never touches `.acl` resources directly — those live
 * with whoever provisioned the Pod. Five distinguishing traits:
 *
 *  - **URI-as-identity.** Every resource is at its canonical URL. The
 *    surfaced `revisionId` is the ETag from the server, or `undefined`
 *    when it sends none.
 *
 *  - **Trailing-slash addressing.** Folder URLs end in `/`, file URLs do
 *    not. The repository builds these URLs deterministically from the
 *    Contentia key.
 *
 *  - **RDF/Turtle container listings.** `listContainer()` GETs the
 *    container with `Accept: text/turtle`, parses the response, and
 *    returns each `ldp:contains` child URL with a container/resource
 *    discriminator.
 *
 *  - **Content negotiation by file extension.** `application/json` for
 *    `.json` files, `text/markdown` for `.md`, etc. The repository sets
 *    `Content-Type` on PUT and accepts whatever the server returns on GET.
 *
 *  - **`If-None-Match: *` for create-only PUTs.** The repository emits
 *    this header on `createObject` so a concurrent writer can't silently
 *    overwrite. 412 Precondition Failed → `EntryAlreadyExistsError`.
 *
 * `removeAtoms(N)` does NOT pack into a single round-trip — LDP has no
 * native bulk endpoint, and SPARQL UPDATE isn't part of the core spec
 * either. We do N parallel DELETEs.
 */
export class SolidStorageRepository extends StorageRepository {
  private readonly dataSource: SolidDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: SolidStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    this.dataSource = dataSource;
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── URL builders ─────────────────────────

  /** URL of a file resource. */
  private fileUrl(key: string, extension: string): string {
    const k = stripSlashes(this.stripExtension(key));
    return this.dataSource.resolveUrl(`${k}.${extension}`);
  }

  /** URL of a container — always trailing-slash. */
  private folderUrl(key: string): string {
    const k = stripSlashes(key);
    if (k === '') return this.dataSource.podRoot;
    return this.dataSource.resolveUrl(`${k}/`);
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

  /**
   * Resolve an extension-free key to its `(url, extension, etag)` via
   * parallel HEADs across the registered extensions. With small N
   * (a few formats) this is wall-clock single-round-trip latency. Only
   * 404/410 count as a miss: if any probe fails otherwise, the lookup
   * fails, so a caller never treats an unreadable key as free.
   */
  private async resolveFile(
    key: string,
  ): Promise<ContentiaResult<{ url: string, extension: string, etag?: string } | null>> {
    const stripped = this.stripExtension(stripSlashes(key));
    const probes = await Promise.all(
      this.availableExtensions.map(async extension => ({
        extension,
        head: await this.dataSource.head(this.fileUrl(stripped, extension)),
      })),
    );
    for (const { head } of probes) {
      if (Result.isFailure(head)) return Result.fail(head.failure);
    }
    for (const { extension, head } of probes) {
      if (Result.isSuccess(head) && head.success) {
        return Result.succeed({ url: head.success.url, extension, etag: head.success.etag });
      }
    }
    return Result.succeed(null);
  }

  /** Ensure every ancestor container exists. */
  private async ensureAncestorContainers(key: string): Promise<ContentiaResult<void>> {
    const segments = stripSlashes(this.stripExtension(key)).split('/').filter(s => s !== '');
    const ancestors = segments.slice(0, -1);
    for (let i = 0; i < ancestors.length; i += 1) {
      const partial = ancestors.slice(0, i + 1).join('/');
      const url = this.folderUrl(partial);
      // HEAD probe — if it exists, skip; otherwise create.
      const exists = await this.dataSource.head(url);
      if (Result.isFailure(exists)) return Result.fail(exists.failure);
      if (exists.success) continue;
      const create = await this.dataSource.createContainer(url);
      if (Result.isFailure(create)) {
        // 412 / EntryAlreadyExists is fine — race condition or pre-existing.
        if (!(create.failure instanceof EntryAlreadyExistsError)) return create;
      }
    }
    return Result.succeed(undefined);
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`Solid resource not found: ${key}`));
        }
        const resource = yield* liftResult(this.dataSource.getResource(resolved.url));
        if (!resource) {
          return yield* Effect.fail(new NotFoundError(`Solid resource disappeared: ${key}`));
        }
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: resource.content,
        });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: resource.lastModified ?? new Date(0).toISOString(),
          updatedAt: resource.lastModified ?? new Date(0).toISOString(),
          content,
          // The ETag is the only per-write version a Pod reports; without one there is no revision.
          metadata: { extension: resolved.extension, revisionId: resource.etag },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const url = this.folderUrl(key);
        const exists = yield* liftResult(this.dataSource.head(url));
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`Solid container not found: ${key || '<root>'}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key: stripSlashes(key), createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.resolveFile(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        // Neither a resource nor a container: getFolder fails with NotFoundError.
        return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const existing = yield* liftResult(this.resolveFile(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${existing.extension}`,
            ),
          );
        }
        // Ancestors first — LDP servers vary on auto-creating intermediate
        // containers, so we do it explicitly.
        yield* liftResult(this.ensureAncestorContainers(create.key));

        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const url = this.fileUrl(create.key, extension);
        yield* liftResult(this.dataSource.putResource(url, serialized, {
          contentType: contentTypeFor(extension),
          createOnly: true, // `If-None-Match: *` — create-only via HTTP precondition
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Solid resource not found: ${update.key}`));
        }
        // Optimistic concurrency. `If-Match` makes the server check the revision as part of the
        // PUT; comparing with the probe's ETag first fails a stale update without sending it.
        const expected = update.metadata?.revisionId;
        if (expected !== undefined && existing.etag !== undefined && existing.etag !== expected) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `Solid resource "${update.key}" is at revision ${existing.etag}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          yield* liftResult(this.dataSource.putResource(existing.url, serialized, {
            contentType: contentTypeFor(existing.extension),
            ifMatch: expected,
          }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        // Without content there is nothing to write: an empty body would wipe an existing object.
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for createOrUpdateObject'));
        }
        const existing = yield* liftResult(this.resolveFile(create.key));
        const extension = existing?.extension ?? this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        yield* liftResult(this.ensureAncestorContainers(create.key));
        const url = existing?.url ?? this.fileUrl(create.key, extension);
        yield* liftResult(this.dataSource.putResource(url, serialized, {
          contentType: contentTypeFor(extension),
        }));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        yield* liftResult(this.ensureAncestorContainers(`${k}/.`)); // ensure ancestors AND `k` itself
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * LDP has no native bulk-delete primitive. `removeAtoms(N)` issues N
   * parallel DELETEs and aggregates the results. SPARQL UPDATE (where
   * supported) could do this in one statement on some backends, but it
   * isn't part of the core Solid spec.
   *
   * Per-key outcomes, each failure a recoverable error:
   *   - resource or empty container deleted → removed
   *   - 404 / 410 on every probe            → skipped, `NotFoundError`
   *   - container with children (or a 409)  → skipped, `ForbiddenError`
   *   - any other failed request            → skipped, with that request's error
   */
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

        type Outcome =
          | { key: string, outcome: 'removed' }
          | { key: string, outcome: 'missing' }
          | { key: string, outcome: 'non-empty-folder' }
          | { key: string, outcome: 'failed', error: ContentiaError };

        const removeOne = async (k: string): Promise<Outcome> => {
          const deleted = (del: ContentiaResult<void>): Outcome =>
            Result.isSuccess(del) ? { key: k, outcome: 'removed' } : { key: k, outcome: 'failed', error: del.failure };
          const file = await this.resolveFile(k);
          if (Result.isFailure(file)) return { key: k, outcome: 'failed', error: file.failure };
          if (file.success) return deleted(await this.dataSource.deleteResource(file.success.url));
          // Probe folder container.
          const containerUrl = this.folderUrl(k);
          const head = await this.dataSource.head(containerUrl);
          if (Result.isFailure(head)) return { key: k, outcome: 'failed', error: head.failure };
          if (!head.success) return { key: k, outcome: 'missing' };
          // Container exists — check for children before deleting.
          const children = await this.dataSource.listContainer(containerUrl);
          if (Result.isFailure(children)) return { key: k, outcome: 'failed', error: children.failure };
          if (children.success.length > 0) return { key: k, outcome: 'non-empty-folder' };
          return deleted(await this.dataSource.deleteResource(containerUrl));
        };

        // Resolve + delete in parallel per key.
        const results = yield* Effect.promise(() => Promise.all(cleanKeys.map(removeOne)));

        let removed = 0;
        let skipped = skipped0;
        for (const r of results) {
          if (r.outcome === 'removed') {
            yield* emit.data(r.key);
            removed += 1;
          } else if (r.outcome === 'missing') {
            yield* emit.recoverableError(new NotFoundError(`Solid resource not found: ${r.key}`));
            skipped += 1;
          } else if (r.outcome === 'non-empty-folder') {
            yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${r.key}"`));
            skipped += 1;
          } else {
            yield* emit.recoverableError(r.error);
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
        const { summaries, aggregateTotal, warnings } = yield* this.collectFilteredSummaries(folderKey, options);
        for (const warning of warnings) yield* emit.recoverableError(warning);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal, warnings } = yield* this.collectFilteredSummaries(folderKey, options);
        for (const warning of warnings) yield* emit.recoverableError(warning);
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
   * One LDP container GET per level — the Turtle response carries every
   * child via `ldp:contains` triples, no client-side hierarchy
   * reconstruction needed.
   *
   * A container that 404s, whether the requested one or one removed
   * mid-walk, lists as empty with a recoverable `NotFoundError`. Any other
   * failure, at any depth, fails the listing.
   */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<
    { summaries: ReadonlyArray<AtomSummary>, aggregateTotal: number, warnings: ReadonlyArray<ContentiaError> },
    ContentiaError
  > {
    return Effect.gen({ self: this }, function*() {
      const warnings: ContentiaError[] = [];
      const walk = (key: string, depth: number): Effect.Effect<AtomSummary[], ContentiaError> =>
        Effect.gen({ self: this }, function*() {
          const level = yield* Effect.result(this.listFolderLevel(key));
          if (Result.isFailure(level)) {
            if (level.failure.code !== NotFoundError.CODE) return yield* Effect.fail(level.failure);
            warnings.push(level.failure);
            return [];
          }
          const summaries = [...level.success];
          if (depth > 1) {
            for (const child of level.success) {
              if (child.type === 'folder-summary') summaries.push(...(yield* walk(child.key, depth - 1)));
            }
          }
          return summaries;
        });
      const all = yield* walk(folderKey, options.depth);
      const sorted = all.sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal, warnings };
    });
  }

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const containerUrl = this.folderUrl(folderKey);
      const children = yield* liftResult(this.dataSource.listContainer(containerUrl));

      const callerPrefix = stripSlashes(folderKey) === '' ? '' : `${stripSlashes(folderKey)}/`;
      const summaries: AtomSummary[] = [];
      for (const child of children) {
        // The child URL is absolute; recover the path segment relative to the container.
        const relative = child.url.startsWith(containerUrl)
          ? child.url.slice(containerUrl.length)
          : child.url;
        const trimmed = relative.replace(/\/+$/, '');
        if (trimmed === '') continue;
        if (child.isContainer) {
          summaries.push({ type: 'folder-summary', key: callerPrefix + trimmed });
        } else {
          // Strip a known serializer extension from the file name.
          let name = trimmed;
          for (const ext of this.availableExtensions) {
            if (name.endsWith(`.${ext}`)) {
              name = name.slice(0, -(ext.length + 1));
              break;
            }
          }
          summaries.push({ type: 'object-summary', key: callerPrefix + name });
        }
      }

      const filtered = summaries.filter(s => !this.isIgnored(s.key));
      return filtered;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one LDP RDF resource at <podRoot>/<key>.<ext>; the extension is preserved as the URL suffix.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over LDP container Turtle listings; native pagination via Link headers (RFC 5988) not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'createObject PUTs with `If-None-Match: *` and updateObject with `If-Match: <revisionId>`. '
          + 'The Solid Protocol requires servers to conform to HTTP Semantics (RFC 9110), which has the origin '
          + 'server evaluate both before it writes. A create is checked per URL, so with more than one '
          + 'registered extension a racing create of the same key under another extension is caught only by '
          + 'the HEAD probes. revisionId is the ETag; a server that sends none gives no revision to check. '
          + 'The server refuses to delete a container that still contains resources (409).',
        ifAbsent: this.availableExtensions.length > 1 ? 'best-effort' : 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}

/** Best-effort Content-Type for the registered serializer formats. */
const contentTypeFor = (extension: string): string => {
  const map: Record<string, string> = {
    json: 'application/json',
    md: 'text/markdown',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    txt: 'text/plain',
    html: 'text/html',
    xml: 'application/xml',
    ttl: 'text/turtle',
  };
  return map[extension] ?? 'application/octet-stream';
};
