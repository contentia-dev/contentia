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

import type { TrelloCard, TrelloDataSource, TrelloList } from './trello-datasource.js';

export interface TrelloStorageRepositoryOptions {
  readonly dataSource: TrelloDataSource;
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

/**
 * The name we use for the "root container" list — the bucket where
 * root-level files live. Tracked as a known constant so the repository
 * can distinguish it from user-named folders.
 *
 * `__root__` is unlikely to collide with a user-intended folder name
 * (path segments don't normally contain underscores at this position).
 */
const ROOT_LIST_NAME = '__root__';

/**
 * A {@link StorageRepository} backed by a Trello board. Every file is a
 * card; every folder is a list (`open` Trello state); root-level files
 * live in a special list named `__root__`.
 *
 * Mapping example:
 *
 *     Contentia key:    notes/hello                 (file)
 *     Trello:       list "notes" contains card "hello.md"
 *
 *     Contentia key:    notes/sub/deep              (file in nested folder)
 *     Trello:       list "notes/sub" contains card "deep.md"
 *
 *     Contentia key:    notes/sub                   (folder)
 *     Trello:       list named "notes/sub" exists
 *
 *     Contentia key:    standalone                  (root-level file)
 *     Trello:       list "__root__" contains card "standalone.md"
 *
 * Five Trello-specific behaviours shape the wire format:
 *
 *  - **Path-as-list-name encoding.** Trello has only two natural levels
 *    of hierarchy (list + card); we use the list's NAME as the folder
 *    path, joining slashes. `notes/sub/deep` is a list literally named
 *    `notes/sub/deep`.
 *
 *  - **Floating-point `pos` ordering.** New cards/lists are appended at
 *    the bottom (`pos: 'bottom'`); Trello assigns a positive-float `pos`
 *    server-side. `metadata.revisionId` is a digest of the card's
 *    `dateLastActivity` and `desc`.
 *
 *  - **Soft-delete via `closed=true` for lists.** Trello doesn't expose
 *    a physical-delete endpoint for lists; the repository archives
 *    instead. Cards CAN be physically deleted (`DELETE /1/cards/:id`).
 *
 *  - **`?key=…&token=…` URL auth.** Carried in the data source layer.
 *
 *  - **In-memory list cache.** Trello's API requires enumerating lists
 *    via `GET /boards/:id/lists` to find one by name. The data source
 *    layer doesn't cache; the repository keeps a per-call snapshot but
 *    doesn't persist it — concurrent writers may invalidate it.
 *
 * A folder exists when a list carries its path, or when any list's name
 * starts with `<path>/`: `notes/sub/deep` makes `notes` and `notes/sub`
 * folders without lists of their own.
 *
 * `removeAtoms(N)` does N parallel `DELETE /1/cards/:id` calls — Trello
 * has no bulk-delete endpoint.
 */
export class TrelloStorageRepository extends StorageRepository {
  private readonly dataSource: TrelloDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: TrelloStorageRepositoryOptions) {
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

  private parentToListName(parent: string): string {
    return parent === '' ? ROOT_LIST_NAME : parent;
  }

  /** Find a list by its Trello name. `null` when absent; a failed request is returned. */
  private async findListByName(listName: string): Promise<ContentiaResult<TrelloList | null>> {
    const result = await this.dataSource.listBoardLists();
    if (Result.isFailure(result)) return Result.fail(result.failure);
    return Result.succeed(result.success.find(l => l.name === listName) ?? null);
  }

  /** Whether `folderKey` is a folder: a list of that name, or a list somewhere under it. */
  private isFolder(lists: readonly TrelloList[], folderKey: string): boolean {
    return lists.some(l => l.name !== ROOT_LIST_NAME && (l.name === folderKey || l.name.startsWith(`${folderKey}/`)));
  }

  /**
   * A card's revision: a digest of `dateLastActivity` and `desc`. Trello has
   * no version counter, and two changes can land in the same millisecond;
   * the digest still changes when the content does.
   */
  private async revisionOf(card: TrelloCard): Promise<string> {
    const bytes = new TextEncoder().encode(`${card.dateLastActivity ?? ''}\n${card.desc ?? ''}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Resolve an extension-free key to its `(list, card, extension)` triple.
   *
   * Two-step lookup:
   *   1. Find the list named after the parent path (in `lists` when given).
   *   2. Within that list, find a card whose name starts with `<name>.`
   *      and ends with a known serializer extension.
   *
   * A failed request is returned, never read as "not found".
   */
  private async resolveFile(
    key: string,
    lists?: readonly TrelloList[],
  ): Promise<ContentiaResult<{ list: TrelloList, card: TrelloCard, extension: string } | null>> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const listName = this.parentToListName(parent);
    let list: TrelloList | null;
    if (lists) {
      list = lists.find(l => l.name === listName) ?? null;
    } else {
      const found = await this.findListByName(listName);
      if (Result.isFailure(found)) return Result.fail(found.failure);
      list = found.success;
    }
    if (!list) return Result.succeed(null);
    const cardsResult = await this.dataSource.listListCards(list.id);
    if (Result.isFailure(cardsResult)) return Result.fail(cardsResult.failure);
    const prefix = `${name}.`;
    for (const card of cardsResult.success) {
      // Match `<name>.<ext>` where `<ext>` is registered.
      if (!card.name.startsWith(prefix)) continue;
      const ext = card.name.slice(prefix.length);
      if (this.availableExtensions.includes(ext)) {
        return Result.succeed({ list, card, extension: ext });
      }
    }
    return Result.succeed(null);
  }

  /** Ensure a list exists with the given name; return the (existing or new) list. */
  private async ensureList(listName: string): Promise<ContentiaResult<TrelloList>> {
    const existing = await this.findListByName(listName);
    if (Result.isFailure(existing)) return Result.fail(existing.failure);
    if (existing.success) return Result.succeed(existing.success);
    return await this.dataSource.createList(listName, { pos: 'bottom' });
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* liftResult(this.resolveFile(key));
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`Trello card not found: ${key}`));
        }
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw: resolved.card.desc ?? '',
        });
        const revisionId = yield* Effect.promise(() => this.revisionOf(resolved.card));
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: resolved.card.dateLastActivity ?? new Date(0).toISOString(),
          updatedAt: resolved.card.dateLastActivity ?? new Date(0).toISOString(),
          content,
          metadata: { extension: resolved.extension, revisionId },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          // Root — succeed if any non-archived list exists in the board.
          const lists = yield* liftResult(this.dataSource.listBoardLists());
          if (lists.length === 0) {
            return yield* Effect.fail(new NotFoundError('Trello board has no open lists'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const lists = yield* liftResult(this.dataSource.listBoardLists());
        if (!this.isFolder(lists, k)) {
          return yield* Effect.fail(new NotFoundError(`Trello list not found: ${k}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.resolveFile(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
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
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const list = yield* liftResult(this.ensureList(this.parentToListName(parent)));
        // Card names aren't unique and creating a card takes no precondition:
        // a card another writer created since the probe above is not detected.
        yield* liftResult(this.dataSource.createCard(list.id, `${name}.${extension}`, {
          desc: serialized,
          pos: 'bottom',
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
          return yield* Effect.fail(new NotFoundError(`Trello card not found: ${update.key}`));
        }
        // Trello takes no precondition on a card update, so this check and
        // the write are two requests; a change landing between them goes unseen.
        const expected = update.metadata?.revisionId;
        if (expected !== undefined) {
          const current = yield* Effect.promise(() => this.revisionOf(existing.card));
          if (current !== expected) {
            return yield* Effect.fail(
              new VersionMismatchError(`Trello card ${update.key} is at revision ${current}, not ${expected}`),
            );
          }
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          yield* liftResult(this.dataSource.updateCard(existing.card.id, { desc: serialized }));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.resolveFile(create.key));
        if (existing) {
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({
              key: create.key,
              content: create.content,
            } as StorageObjectUpdate),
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
        yield* liftResult(this.ensureList(k));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * `removeAtoms(N)` does N parallel `DELETE /1/cards/:id` calls. Trello
   * has no bulk-delete endpoint, so the deletes are independent, not
   * atomic.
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

        // One snapshot of the board's lists, then a parallel resolve + delete per key.
        const lists = yield* liftResult(this.dataSource.listBoardLists());
        const results = yield* Effect.promise(async () => {
          return await Promise.all(cleanKeys.map(async k => {
            const resolved = await this.resolveFile(k, lists);
            if (Result.isFailure(resolved)) return { key: k, outcome: 'failed' as const, error: resolved.failure };
            if (resolved.success) {
              const del = await this.dataSource.deleteCard(resolved.success.card.id);
              return Result.isSuccess(del)
                ? { key: k, outcome: 'removed' as const }
                : { key: k, outcome: 'failed' as const, error: del.failure };
            }
            // Folders are Trello lists; a list named `k/…` is a sub-folder.
            const list = lists.find(l => l.name === k);
            const hasSubFolders = lists.some(l => l.name.startsWith(`${k}/`));
            if (hasSubFolders) return { key: k, outcome: 'non-empty-folder' as const };
            if (!list) return { key: k, outcome: 'missing' as const };
            const cardsResult = await this.dataSource.listListCards(list.id);
            if (Result.isFailure(cardsResult)) {
              return { key: k, outcome: 'failed' as const, error: cardsResult.failure };
            }
            if (cardsResult.success.length > 0) return { key: k, outcome: 'non-empty-folder' as const };
            // Archive (soft-delete) the list.
            const archive = await this.dataSource.archiveList(list.id);
            return Result.isSuccess(archive)
              ? { key: k, outcome: 'removed' as const }
              : { key: k, outcome: 'failed' as const, error: archive.failure };
          }));
        });

        let removed = 0;
        let skipped = skipped0;
        for (const r of results) {
          if (r.outcome === 'removed') {
            yield* emit.data(r.key);
            removed += 1;
          } else if (r.outcome === 'missing') {
            yield* emit.recoverableError(new NotFoundError(`Trello card or list not found: ${r.key}`));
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
   * For `folderKey === ''` (root), summaries are:
   *   - All cards in the `__root__` list (as files)
   *   - All other open lists in the board (as folders)
   *
   * For a named folder, summaries are:
   *   - All cards in the list with matching name (as files)
   *   - (Trello has only two natural levels, so deeper subfolders
   *     don't appear here unless their list names start with
   *     `<folderKey>/`)
   */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<{ summaries: ReadonlyArray<AtomSummary>, aggregateTotal: number }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const lists = yield* liftResult(this.dataSource.listBoardLists());
      const all = yield* collectAtomSummariesWithDepth(
        folderKey,
        key => this.listFolderLevel(lists, key),
        options.depth,
      );
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(
    lists: readonly TrelloList[],
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const k = stripSlashes(folderKey);
      const summaries: AtomSummary[] = [];

      // Files from the list whose name matches folderKey (or __root__ for root).
      const ownListName = this.parentToListName(k);
      const ownList = lists.find(l => l.name === ownListName);
      if (ownList) {
        const cards = yield* liftResult(this.dataSource.listListCards(ownList.id));
        for (const card of cards) {
          // Strip a registered serializer extension.
          let stripped = card.name;
          for (const ext of this.availableExtensions) {
            if (stripped.endsWith(`.${ext}`)) {
              stripped = stripped.slice(0, -(ext.length + 1));
              break;
            }
          }
          summaries.push({
            type: 'object-summary',
            key: k === '' ? stripped : `${k}/${stripped}`,
          });
        }
      }

      // Subfolder lists — those whose names start with `<k>/` (or any
      // non-`__root__` list, at the root level).
      for (const list of lists) {
        if (list.name === ROOT_LIST_NAME) continue;
        if (list.name === ownListName) continue;
        let folderName: string | null = null;
        if (k === '') {
          // Root: every non-root list whose name doesn't contain `/` is
          // a top-level folder; deeper lists are surfaced as their first
          // path segment.
          const firstSlash = list.name.indexOf('/');
          folderName = firstSlash === -1 ? list.name : list.name.slice(0, firstSlash);
        } else if (list.name.startsWith(`${k}/`)) {
          // Subfolder: take the next segment under `k/`.
          const after = list.name.slice(k.length + 1);
          const slash = after.indexOf('/');
          folderName = slash === -1 ? after : after.slice(0, slash);
        }
        if (folderName !== null) {
          const fullKey = k === '' ? folderName : `${k}/${folderName}`;
          if (!summaries.some(s => s.type === 'folder-summary' && s.key === fullKey)) {
            summaries.push({ type: 'folder-summary', key: fullKey });
          }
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
          'Each object is one Trello card; the extension is encoded into the card name and tracked separately.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over Trello card listings, read in full; native cursor pagination not pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: "Trello's REST API takes no precondition on any write, and card names in a list are not "
          + 'unique. createObject looks the key up, then creates the card; updateObject compares '
          + "metadata.revisionId with a digest of the card's dateLastActivity and desc, then updates it; removeAtoms "
          + "lists a folder's cards and sub-folder lists, then archives its list.",
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
