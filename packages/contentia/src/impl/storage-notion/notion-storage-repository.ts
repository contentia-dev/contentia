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
  naturalCompare,
  StorageRepository,
} from 'contentia/storage';

import { unsupportedChanges } from 'contentia/storage';
import {
  type NotionBlock,
  NotionDataSource,
  type NotionDataSourceOptions,
  paragraphsForBody,
} from './notion-datasource.js';

export interface NotionStorageRepositoryOptions extends NotionDataSourceOptions {
  /**
   * Notion page id that acts as the storage root. All operations are scoped
   * under this page; pages above it are invisible.
   */
  readonly rootPageId: string;
  /**
   * Optional serializer registry — present only for capability advertisement.
   * Notion stores plain text in paragraph blocks; serializers don't run.
   */
  readonly serializerRegistry?: StorageSerializerRegistry;
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitKey = (key: string): { parent: string, name: string } => {
  const k = trimSlashes(key);
  const idx = k.lastIndexOf('/');
  return idx === -1 ? { parent: '', name: k } : { parent: k.slice(0, idx), name: k.slice(idx + 1) };
};

/** Render paragraph blocks into a `\n`-joined body string. */
const blocksToBody = (blocks: ReadonlyArray<NotionBlock>): string => {
  const paragraphs: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'paragraph') continue;
    const text = (block.paragraph?.rich_text ?? []).map(rt => rt.plain_text).join('');
    paragraphs.push(text);
  }
  return paragraphs.join('\n');
};

/**
 * A page's revision: a digest of its body as {@link blocksToBody} renders
 * it, so it changes exactly when the content does.
 */
const revisionOf = async (blocks: ReadonlyArray<NotionBlock>): Promise<string> => {
  const bytes = new TextEncoder().encode(blocksToBody(blocks));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
};

/** Does a block list contain any `child_page` blocks? Used to discriminate folders. */
const hasChildPages = (blocks: ReadonlyArray<NotionBlock>): boolean =>
  blocks.some(b => b.type === 'child_page' && !b.archived);

/**
 * A {@link StorageRepository} backed by a Notion workspace via the public API.
 *
 * **Page hierarchy as storage hierarchy.** A storage key like `notes/hello`
 * resolves to a Notion page reached by walking title-by-title under a
 * configured `rootPageId`. Path → page-id resolution is cached
 * per-repository-instance so repeat reads under the same folder don't pay
 * for the walk twice — same pattern as `contentia/storage/google-drive`.
 *
 * **Pages with child pages are folders; leaf pages are objects.** The object
 * body is the rendered text of the page's paragraph blocks (everything
 * non-`child_page`), joined by `\n`. On write, the page's body paragraphs
 * are replaced by fresh paragraphs holding `content.body`, laid out within
 * Notion's request limits (one paragraph unless the body is very long).
 *
 * Trade-offs (made explicit in the README):
 *
 * - **Empty folders aren't visible.** Notion doesn't expose a "folder vs page"
 *   marker, so a page with no `child_page` blocks looks identical to a leaf
 *   object. `createFolder('x')` succeeds, but `listAtomSummaries('')`
 *   surfaces `x` as an `object-summary` until you put something in it.
 * - **Plain-text body only.** Rich-text formatting, headings, lists, embeds
 *   are lossy. Use a Notion-aware adapter on top if you need fidelity.
 * - **Revisions are body digests.** Notion pages have no version, and
 *   `last_edited_time` is rounded down to the minute, so it can't tell two
 *   edits apart. `metadata.revisionId` is a digest of the body instead.
 * - **Preconditions are checked, then written.** Notion has no conditional
 *   page writes, no unique titles, and no refusal to archive a page with
 *   children, so each precondition is a read sent before the write.
 *
 * Runtime-agnostic — only depends on `fetch`. Caller owns OAuth refresh via
 * `auth.tokenProvider`.
 */
export class NotionStorageRepository extends StorageRepository {
  private readonly dataSource: NotionDataSource;
  private readonly rootPageId: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly pathCache = new Map<string, string>();

  constructor(options: NotionStorageRepositoryOptions) {
    super();
    this.dataSource = new NotionDataSource(options);
    this.rootPageId = options.rootPageId;
    this.serializerRegistry = options.serializerRegistry ?? {};
  }

  /** Resolve a slash-separated key to a Notion page id by walking titles. */
  private async resolvePath(key: string): Promise<ContentiaResult<string | null>> {
    const trimmed = trimSlashes(key);
    if (trimmed === '') return Result.succeed(this.rootPageId);
    const cachedId = this.pathCache.get(trimmed);
    if (cachedId) return Result.succeed(cachedId);

    const segments = trimmed.split('/');
    let parentId = this.rootPageId;
    for (let i = 0; i < segments.length; i++) {
      const child = await this.dataSource.findChildByTitle(parentId, segments[i]);
      if (Result.isFailure(child)) return Result.fail(child.failure);
      if (!child.success) return Result.succeed(null);
      parentId = child.success.id;
    }
    this.pathCache.set(trimmed, parentId);
    return Result.succeed(parentId);
  }

  /** Resolve a folder key — same as `resolvePath` but rejects nonexistent paths. */
  private async resolveFolderId(key: string): Promise<ContentiaResult<string>> {
    const resolved = await this.resolvePath(key);
    if (Result.isFailure(resolved)) return Result.fail(resolved.failure);
    if (resolved.success === null) {
      return Result.fail(new NotFoundError(`Notion page not found for "${key}"`));
    }
    return Result.succeed(resolved.success);
  }

  // -----------------------------------------------------------------------
  // StorageRepository implementation
  // -----------------------------------------------------------------------

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolvePath(key));
        if (resolved === null || resolved === this.rootPageId) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const blocks = yield* liftResult(this.dataSource.listBlockChildren(resolved));
        const page = yield* liftResult(this.dataSource.getPage(resolved));
        if (!page) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${key}"`));
        }
        const revisionId = yield* Effect.promise(() => revisionOf(blocks));
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: page.createdTime,
          updatedAt: page.lastEditedTime,
          content: { body: blocksToBody(blocks) },
          metadata: { revisionId },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolvePath(key));
        if (resolved === null) {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        if (resolved === this.rootPageId) {
          return { type: 'folder', key: '' } satisfies Folder;
        }
        const page = yield* liftResult(this.dataSource.getPage(resolved));
        if (!page) {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return {
          type: 'folder',
          key: trimSlashes(key),
          createdAt: page.createdTime,
          updatedAt: page.lastEditedTime,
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
        const resolved = yield* liftResult(this.resolvePath(key));
        if (resolved === null) {
          return yield* Effect.fail(new NotFoundError(`No atom found at key "${key}"`));
        }
        const blocks = yield* liftResult(this.dataSource.listBlockChildren(resolved));
        // A page is a folder if it currently holds child pages.
        if (hasChildPages(blocks)) {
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
          return yield* Effect.fail(new BadRequestError(`Notion object keys cannot be empty`));
        }
        const body = String((create.content as { body?: unknown }).body ?? '');
        // Fail a body Notion can't hold before writing any folder page.
        yield* Effect.fromResult(paragraphsForBody(body));
        const parentId = yield* liftResult(this.ensureFolderChain(parent));

        // Notion has no unique titles, so this lookup and the create are two
        // requests; a sibling created between them goes unseen.
        const existing = yield* liftResult(this.dataSource.findChildByTitle(parentId, name));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`),
          );
        }
        const created = yield* liftResult(this.dataSource.createChildPage(parentId, name, body));
        this.pathCache.set(trimSlashes(create.key), created.id);
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolvePath(update.key));
        if (resolved === null || resolved === this.rootPageId) {
          return yield* Effect.fail(new NotFoundError(`No object found at key "${update.key}"`));
        }
        // Notion takes no precondition on a block write, so this check and the
        // write are separate requests; a change landing between them goes unseen.
        const expected = update.metadata?.revisionId;
        if (expected !== undefined) {
          const blocks = yield* liftResult(this.dataSource.listBlockChildren(resolved));
          const current = yield* Effect.promise(() => revisionOf(blocks));
          if (current !== expected) {
            return yield* Effect.fail(
              new VersionMismatchError(`Object "${update.key}" is at revision ${current}, not ${expected}`),
            );
          }
        }
        if (update.content) {
          const body = String((update.content as { body?: unknown }).body ?? '');
          yield* liftResult(this.dataSource.replacePageBody(resolved, body));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(create.key);
        const existing = yield* liftResult(this.resolvePath(trimmed));
        if (existing && existing !== this.rootPageId) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({ key: trimmed, content: create.content }),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  /** Walk a folder chain, creating each intermediate page that doesn't yet exist. */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<string>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(this.rootPageId);
    const segments = trimmed.split('/');
    let parentId = this.rootPageId;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const cacheKey = segments.slice(0, i + 1).join('/');
      const cached = this.pathCache.get(cacheKey);
      if (cached) {
        parentId = cached;
        continue;
      }
      const existing = await this.dataSource.findChildByTitle(parentId, segment);
      if (Result.isFailure(existing)) return Result.fail(existing.failure);
      if (existing.success) {
        parentId = existing.success.id;
      } else {
        const created = await this.dataSource.createChildPage(parentId, segment);
        if (Result.isFailure(created)) return Result.fail(created.failure);
        parentId = created.success.id;
      }
      this.pathCache.set(cacheKey, parentId);
    }
    return Result.succeed(parentId);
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
            yield* emit.recoverableError(new ForbiddenError('Refusing to delete the configured root page'));
            skipped += 1;
            continue;
          }
          const resolved = yield* Effect.result(liftResult(this.resolvePath(trimmed)));
          if (Result.isFailure(resolved)) {
            yield* emit.recoverableError(resolved.failure);
            skipped += 1;
            continue;
          }
          if (resolved.success === null) {
            yield* emit.recoverableError(new NotFoundError(`No atom found at key "${key}"`));
            skipped += 1;
            continue;
          }
          // Refuse non-empty folder deletes for parity with every other StorageRepository.
          // Notion does not refuse to archive a page with children, so this probe
          // and the archive are separate requests; a child created between them
          // ends up under an archived page.
          const blocks = yield* Effect.result(liftResult(this.dataSource.listBlockChildren(resolved.success)));
          if (Result.isFailure(blocks)) {
            yield* emit.recoverableError(blocks.failure);
            skipped += 1;
            continue;
          }
          if (hasChildPages(blocks.success)) {
            yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
            skipped += 1;
            continue;
          }
          const archived = yield* Effect.result(liftResult(this.dataSource.archivePage(resolved.success)));
          if (Result.isFailure(archived)) {
            yield* emit.recoverableError(archived.failure);
            skipped += 1;
          } else {
            this.pathCache.delete(trimmed);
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
      const resolved = yield* Effect.result(liftResult(this.resolveFolderId(folderKey)));
      if (Result.isFailure(resolved)) {
        if (resolved.failure instanceof NotFoundError) {
          return { summaries: [] as ReadonlyArray<AtomSummary>, missingFolder: resolved.failure, aggregateTotal: 0 };
        }
        return yield* Effect.fail(resolved.failure);
      }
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
      const folderId = yield* liftResult(this.resolveFolderId(folderKey));
      const pages = yield* liftResult(this.dataSource.listChildPages(folderId));

      // For each direct child page we must determine whether it is a folder
      // (has at least one child_page block) or a leaf object. We cannot rely
      // on `has_children` from the parent's block listing — that field is true
      // whenever a page has ANY block children (paragraphs, headings, …), not
      // specifically child_page blocks. Fetch each child's block list and
      // check explicitly, matching the logic used by `getAtom`.
      const summaries: AtomSummary[] = [];
      for (const page of pages) {
        const summaryKey = folderKey === '' ? page.title : `${trimSlashes(folderKey)}/${page.title}`;
        const childBlocks = yield* liftResult(this.dataSource.listBlockChildren(page.id));
        summaries.push({
          type: hasChildPages(childBlocks) ? 'folder-summary' : 'object-summary',
          key: summaryKey,
        });
      }
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: this.serializerRegistry && Object.keys(this.serializerRegistry).length > 0
        ? {
          supported: true,
          description:
            'Serializers advertised but Notion stores plain-text paragraph blocks — extensions are not used on the wire.',
          supportedExtensions: this.serializerRegistry,
        }
        : {
          supported: false,
          description: 'Notion stores plain-text paragraph blocks — extensions are not meaningful.',
        },
      pagination: {
        supported: true,
        description: 'In-memory slicing over `GET /blocks/{id}/children`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Notion has no conditional page writes, no unique titles, and no refusal to archive a page '
          + 'with children, so each precondition is a read sent before the write, in a separate request. '
          + 'revisionId is a digest of the page body.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
