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
import { HygraphDataSource, type HygraphDataSourceOptions, type HygraphStage } from './hygraph-datasource.js';

export interface HygraphStorageRepositoryOptions extends HygraphDataSourceOptions {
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

interface FileNode {
  id: string;
  parent: string;
  name: string;
  path: string;
  extension: string;
  content: string;
  updatedAt?: string;
  createdAt?: string;
}

interface FolderNode {
  id: string;
  parent: string;
  name: string;
  path: string;
  updatedAt?: string;
  createdAt?: string;
}

interface Connection<T> {
  edges: Array<{ node: T }>;
  pageInfo: { hasNextPage: boolean, endCursor?: string | null };
}

interface ChildrenPage {
  contentiaObjectsConnection?: Connection<FileNode>;
  contentiaFoldersConnection?: Connection<FolderNode>;
}

// -----------------------------------------------------------------------
// GraphQL fragments — kept as constants so the test mock can dispatch by
// operationName, and so the diff between operations is easy to read.
// -----------------------------------------------------------------------

const FILE_FIELDS = `id parent name path extension content createdAt updatedAt`;
const FOLDER_FIELDS = `id parent name path createdAt updatedAt`;

/**
 * Looks an object up by its unique `path`. `path` is only a field of
 * `ContentiaObjectWhereUniqueInput` when the schema sets it as unique, so a
 * schema without that validation fails this query instead of quietly
 * allowing two entries for one key.
 */
const FIND_FILE_QUERY = `
  query FindContentiaObject($path: String!, $stage: Stage!) {
    contentiaObject(where: { path: $path }, stage: $stage) {
      ${FILE_FIELDS}
    }
  }
`;

const GET_FOLDER_QUERY = `
  query GetContentiaFolder($path: String!, $stage: Stage!) {
    contentiaFolders(where: { path: $path }, first: 1, stage: $stage) {
      ${FOLDER_FIELDS}
    }
  }
`;

/** Hygraph caps `first` at 100 (projects created before 14-06-2022 at 1000). */
const PAGE_SIZE = 100;

/**
 * One page of a folder's children: both models in one request, each with its
 * own cursor. `@include` drops a model once its pages are exhausted.
 */
const LIST_CHILDREN_QUERY = `
  query ListContentiaChildren(
    $parent: String!, $stage: Stage!, $first: Int!,
    $afterObject: String, $afterFolder: String,
    $withObjects: Boolean!, $withFolders: Boolean!
  ) {
    contentiaObjectsConnection(where: { parent: $parent }, stage: $stage, first: $first, after: $afterObject)
      @include(if: $withObjects) {
      edges { node { ${FILE_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
    contentiaFoldersConnection(where: { parent: $parent }, stage: $stage, first: $first, after: $afterFolder)
      @include(if: $withFolders) {
      edges { node { ${FOLDER_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const HAS_CHILDREN_QUERY = `
  query HasContentiaChildren($parent: String!, $stage: Stage!) {
    contentiaObjects(where: { parent: $parent }, first: 1, stage: $stage) { id }
    contentiaFolders(where: { parent: $parent }, first: 1, stage: $stage) { id }
  }
`;

const CREATE_FILE_MUTATION = `
  mutation CreateContentiaObject($data: ContentiaObjectCreateInput!) {
    createContentiaObject(data: $data) { ${FILE_FIELDS} }
  }
`;

const UPDATE_FILE_MUTATION = `
  mutation UpdateContentiaObject($id: ID!, $data: ContentiaObjectUpdateInput!) {
    updateContentiaObject(where: { id: $id }, data: $data) { ${FILE_FIELDS} }
  }
`;

const DELETE_FILE_MUTATION = `
  mutation DeleteContentiaObject($id: ID!) {
    deleteContentiaObject(where: { id: $id }) { id }
  }
`;

const CREATE_FOLDER_MUTATION = `
  mutation CreateContentiaFolder($data: ContentiaFolderCreateInput!) {
    createContentiaFolder(data: $data) { ${FOLDER_FIELDS} }
  }
`;

const DELETE_FOLDER_MUTATION = `
  mutation DeleteContentiaFolder($id: ID!) {
    deleteContentiaFolder(where: { id: $id }) { id }
  }
`;

const PUBLISH_FILE_MUTATION = `
  mutation PublishContentiaObject($id: ID!) {
    publishContentiaObject(where: { id: $id }, to: PUBLISHED) { id }
  }
`;

const PUBLISH_FOLDER_MUTATION = `
  mutation PublishContentiaFolder($id: ID!) {
    publishContentiaFolder(where: { id: $id }, to: PUBLISHED) { id }
  }
`;

const FIND_FOLDER_BY_PARENT_NAME_QUERY = `
  query FindContentiaFolderByParentName($parent: String!, $name: String!, $stage: Stage!) {
    contentiaFolders(where: { parent: $parent, name: $name }, first: 1, stage: $stage) {
      ${FOLDER_FIELDS}
    }
  }
`;

/**
 * A {@link StorageRepository} backed by Hygraph (formerly GraphCMS) via the
 * GraphQL Content API.
 *
 * Schema requirements (provision via Hygraph Studio):
 *
 *     model ContentiaObject {
 *       parent     String
 *       name       String
 *       path       String   // set as unique
 *       extension  String
 *       content    String   // long-text / multi-line
 *     }
 *
 *     model ContentiaFolder {
 *       parent  String
 *       name    String
 *       path    String
 *     }
 *
 * `path` is the object's extension-free key, and it must be unique: Hygraph
 * then refuses a create for a key another entry holds, whatever its
 * extension, which is what makes `createObject` safe against a racing create.
 *
 * Reads use the configured stage (`DRAFT` by default). Hygraph mutations
 * only ever change `DRAFT`, so with `stage: 'PUBLISHED'` the repository
 * publishes each entry it writes, and the read-back sees the write. Checks
 * that must see every entry (does this key exist, is this folder empty) read
 * `DRAFT`, which holds all of them.
 *
 * **Listing a folder is one GraphQL operation per page** that asks for both
 * child files and child folders in a single round-trip, each through its
 * Relay connection, following `endCursor` until `hasNextPage` is false.
 *
 * Runtime-agnostic — only depends on `fetch`. Caller owns PAT refresh via
 * `auth.tokenProvider`.
 */
export class HygraphStorageRepository extends StorageRepository {
  private readonly dataSource: HygraphDataSource;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly determineExtension: DetermineExtension;

  constructor(options: HygraphStorageRepositoryOptions) {
    super();
    this.dataSource = new HygraphDataSource(options);
    this.serializerRegistry = options.serializerRegistry;
    this.defaultFileExtension = options.defaultFileExtension.startsWith('.')
      ? options.defaultFileExtension.slice(1)
      : options.defaultFileExtension;
    this.determineExtension = options.determineExtension ?? defaultDetermineExtension;
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private get stage(): HygraphStage {
    return this.dataSource.stage;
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
   * A file's revision: a digest of `updatedAt` and the stored content. Hygraph
   * has no version counter, and two writes can share an `updatedAt`; the
   * content digest still tells them apart.
   */
  private async revisionOf(node: FileNode): Promise<string> {
    const bytes = new TextEncoder().encode(`${node.updatedAt ?? ''}\n${node.content}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Find the object at an extension-free key with one lookup by its unique
   * `path`, in `stage` (the configured one unless the caller needs every entry).
   */
  private async findExistingFile(
    key: string,
    stage: HygraphStage = this.stage,
  ): Promise<ContentiaResult<FileNode | null>> {
    const path = trimSlashes(key);
    if (path === '') return Result.succeed(null);
    const result = await this.dataSource.graphql<{ contentiaObject: FileNode | null }>(
      FIND_FILE_QUERY,
      { path, stage },
      'FindContentiaObject',
    );
    if (Result.isFailure(result)) return Result.fail(result.failure);
    return Result.succeed(result.success.contentiaObject ?? null);
  }

  private findFolder(path: string): Effect.Effect<FolderNode | undefined, ContentiaError> {
    return liftResult(this.dataSource.graphql<{ contentiaFolders: FolderNode[] }>(
      GET_FOLDER_QUERY,
      { path, stage: this.stage },
      'GetContentiaFolder',
    )).pipe(Effect.map(result => result.contentiaFolders[0]));
  }

  /** With `stage: 'PUBLISHED'`, publish an entry just written to `DRAFT`. */
  private async publishIfNeeded(model: 'object' | 'folder', id: string): Promise<ContentiaResult<void>> {
    if (this.stage !== 'PUBLISHED') return Result.succeed(undefined);
    const result = await this.dataSource.graphql(
      model === 'object' ? PUBLISH_FILE_MUTATION : PUBLISH_FOLDER_MUTATION,
      { id },
      model === 'object' ? 'PublishContentiaObject' : 'PublishContentiaFolder',
    );
    return Result.isFailure(result) ? Result.fail(result.failure) : Result.succeed(undefined);
  }

  private async findFolderByParentName(
    parent: string,
    name: string,
    stage: HygraphStage,
  ): Promise<ContentiaResult<FolderNode | undefined>> {
    const result = await this.dataSource.graphql<{ contentiaFolders: FolderNode[] }>(
      FIND_FOLDER_BY_PARENT_NAME_QUERY,
      { parent, name, stage },
      'FindContentiaFolderByParentName',
    );
    return Result.isFailure(result) ? Result.fail(result.failure) : Result.succeed(result.success.contentiaFolders[0]);
  }

  /**
   * Ensure folder records exist for every ancestor of `folderKey`. Walks
   * top-down, fetching by `(parent, name)` and creating any missing rung —
   * idempotent so retries are safe. With `stage: 'PUBLISHED'`, a rung that
   * isn't published yet is published.
   */
  private async ensureFolderChain(folderKey: string): Promise<ContentiaResult<void>> {
    const trimmed = trimSlashes(folderKey);
    if (trimmed === '') return Result.succeed(undefined);
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const ancestorParent = segments.slice(0, i).join('/');
      const ancestorName = segments[i]!;
      const ancestorPath = segments.slice(0, i + 1).join('/');
      if (this.stage !== 'DRAFT') {
        const visible = await this.findFolderByParentName(ancestorParent, ancestorName, this.stage);
        if (Result.isFailure(visible)) return Result.fail(visible.failure);
        if (visible.success) continue;
      }
      // DRAFT holds every entry, so it is the stage that says whether one exists.
      const draft = await this.findFolderByParentName(ancestorParent, ancestorName, 'DRAFT');
      if (Result.isFailure(draft)) return Result.fail(draft.failure);
      let id = draft.success?.id;
      if (id === undefined) {
        const created = await this.dataSource.graphql<{ createContentiaFolder: FolderNode }>(
          CREATE_FOLDER_MUTATION,
          { data: { parent: ancestorParent, name: ancestorName, path: ancestorPath } },
          'CreateContentiaFolder',
        );
        if (Result.isFailure(created)) return Result.fail(created.failure);
        id = created.success.createContentiaFolder.id;
      }
      const published = await this.publishIfNeeded('folder', id);
      if (Result.isFailure(published)) return published;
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
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: found.extension,
          raw: found.content,
        });
        const revisionId = yield* Effect.promise(() => this.revisionOf(found));
        return {
          type: 'object',
          key: trimSlashes(key),
          createdAt: found.createdAt,
          updatedAt: found.updatedAt,
          content,
          metadata: { extension: found.extension, revisionId },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') return { type: 'folder', key: '' } satisfies Folder;
        const folder = yield* this.findFolder(trimmed);
        if (!folder) return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        return {
          type: 'folder',
          key: trimmed,
          createdAt: folder.createdAt,
          updatedAt: folder.updatedAt,
        } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        const folder = trimmed === '' ? undefined : yield* this.findFolder(trimmed);
        if (trimmed === '' || folder) {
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
        // DRAFT holds every entry, published or not.
        const existing = yield* liftResult(this.findExistingFile(create.key, 'DRAFT'));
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

        const created = yield* Effect.result(liftResult(this.dataSource.graphql<{ createContentiaObject: FileNode }>(
          CREATE_FILE_MUTATION,
          {
            data: {
              parent,
              name: `${name}.${extension}`,
              path: trimSlashes(create.key),
              extension,
              content: serialized,
            },
          },
          'CreateContentiaObject',
        )));
        if (Result.isFailure(created)) {
          // `path` is unique, so Hygraph refuses the create when another writer
          // took the key since the probe. Its error carries no code to match on,
          // so the key is looked up again: an entry there means we lost the race.
          const winner = yield* liftResult(this.findExistingFile(create.key, 'DRAFT'));
          if (winner) {
            return yield* Effect.fail(
              new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`, {
                cause: created.failure,
              }),
            );
          }
          return yield* Effect.fail(created.failure);
        }
        yield* liftResult(this.publishIfNeeded('object', created.success.createContentiaObject.id));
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
        // Hygraph mutations take no precondition, so this check and the
        // write are two requests; a write landing between them goes unseen.
        const expected = update.metadata?.revisionId;
        if (expected !== undefined) {
          const current = yield* Effect.promise(() => this.revisionOf(existing));
          if (current !== expected) {
            return yield* Effect.fail(
              new VersionMismatchError(`Object "${update.key}" is at revision ${current}, not ${expected}`),
            );
          }
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          yield* liftResult(this.dataSource.graphql(
            UPDATE_FILE_MUTATION,
            { id: existing.id, data: { content: serialized } },
            'UpdateContentiaObject',
          ));
          yield* liftResult(this.publishIfNeeded('object', existing.id));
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

          // Folder?
          const folderQuery = yield* Effect.result(this.findFolder(trimmed));
          if (Result.isFailure(folderQuery)) {
            yield* emit.recoverableError(folderQuery.failure);
            skipped += 1;
            continue;
          }
          const folder = folderQuery.success;
          if (folder) {
            // DRAFT, so a child that isn't published yet still counts.
            const children = yield* Effect.result(
              liftResult(this.dataSource.graphql<{ contentiaObjects: unknown[], contentiaFolders: unknown[] }>(
                HAS_CHILDREN_QUERY,
                { parent: trimmed, stage: 'DRAFT' },
                'HasContentiaChildren',
              )),
            );
            if (Result.isFailure(children)) {
              yield* emit.recoverableError(children.failure);
              skipped += 1;
              continue;
            }
            if (children.success.contentiaObjects.length > 0 || children.success.contentiaFolders.length > 0) {
              yield* emit.recoverableError(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
              skipped += 1;
              continue;
            }
            const deleted = yield* Effect.result(liftResult(this.dataSource.graphql(
              DELETE_FOLDER_MUTATION,
              { id: folder.id },
              'DeleteContentiaFolder',
            )));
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
          const deleted = yield* Effect.result(liftResult(this.dataSource.graphql(
            DELETE_FILE_MUTATION,
            { id: file.success.id },
            'DeleteContentiaObject',
          )));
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
        const folder = yield* this.findFolder(trimmed);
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

  /** Every child of one folder, paging both connections until neither has a next page. */
  private listFolderLevel(folderKey: string): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const files: FileNode[] = [];
      const folders: FolderNode[] = [];
      let afterObject: string | undefined;
      let afterFolder: string | undefined;
      let withObjects = true;
      let withFolders = true;
      while (withObjects || withFolders) {
        const page: ChildrenPage = yield* liftResult(this.dataSource.graphql<ChildrenPage>(
          LIST_CHILDREN_QUERY,
          {
            parent: folderKey,
            stage: this.stage,
            first: PAGE_SIZE,
            afterObject,
            afterFolder,
            withObjects,
            withFolders,
          },
          'ListContentiaChildren',
        ));
        if (withObjects) {
          const connection: Connection<FileNode> | undefined = page.contentiaObjectsConnection;
          files.push(...(connection?.edges ?? []).map(e => e.node));
          afterObject = connection?.pageInfo.endCursor ?? undefined;
          withObjects = connection?.pageInfo.hasNextPage === true && afterObject !== undefined;
        }
        if (withFolders) {
          const connection: Connection<FolderNode> | undefined = page.contentiaFoldersConnection;
          folders.push(...(connection?.edges ?? []).map(e => e.node));
          afterFolder = connection?.pageInfo.endCursor ?? undefined;
          withFolders = connection?.pageInfo.hasNextPage === true && afterFolder !== undefined;
        }
      }

      const summaries: AtomSummary[] = [];
      for (const folder of folders) {
        summaries.push({
          type: 'folder-summary',
          key: folderKey === '' ? folder.name : `${folderKey}/${folder.name}`,
        });
      }
      for (const file of files) {
        const fullKey = folderKey === '' ? file.name : `${folderKey}/${file.name}`;
        const ext = file.extension;
        const bareKey = ext && fullKey.endsWith(`.${ext}`)
          ? fullKey.slice(0, -(ext.length + 1))
          : fullKey;
        summaries.push({ type: 'object-summary', key: bareKey });
      }
      return summaries;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Stores each object as a ContentiaObject GraphQL entity with `content` as a string field.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over GraphQL connections, read to the last page; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: "createObject relies on ContentiaObject's path being unique: Hygraph refuses to save an entry "
          + 'whose path another entry holds. Hygraph mutations take no other precondition, so updateObject '
          + 'compares metadata.revisionId with a digest of updatedAt and content, then updates, and removeAtoms '
          + 'queries a folder for children, then deletes it.',
        ifAbsent: 'enforced',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
