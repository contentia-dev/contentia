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

import { allNodeProps, type CypherStatement, firstNodeProps, type Neo4jDataSource } from './neo4j-datasource.js';

export interface Neo4jStorageRepositoryOptions {
  readonly dataSource: Neo4jDataSource;
  /** Node label for file nodes. Default `ContentiaFile`. */
  readonly fileLabel?: string;
  /** Node label for folder nodes. Default `ContentiaFolder`. */
  readonly folderLabel?: string;
  /** Relationship type linking a child to its parent. Default `CHILD_OF`. */
  readonly relationshipType?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_LABEL = 'ContentiaFile';
const DEFAULT_FOLDER_LABEL = 'ContentiaFolder';
const DEFAULT_RELATIONSHIP_TYPE = 'CHILD_OF';

/**
 * Cypher reads run at read committed and take no locks, so a check in a `WHERE` can be stale by the
 * time the write lands. Writing a property takes the node's write lock until the transaction ends,
 * and reads after it see what other transactions committed. This dummy write is the lock idiom from
 * Neo4j's "Concurrent data access" docs; the property is removed again in the same statement.
 */
const lockNode = (variable: string): string =>
  `SET ${variable}._contentiaLock = true REMOVE ${variable}._contentiaLock`;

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

const validateLabel = (label: string): void => {
  if (!/^[A-Z][A-Za-z0-9_]*$/.test(label)) {
    throw new BadRequestError(`Invalid Cypher label (must be PascalCase identifier): ${label}`);
  }
};

const validateRelType = (relType: string): void => {
  if (!/^[A-Z][A-Z0-9_]*$/.test(relType)) {
    throw new BadRequestError(`Invalid Cypher relationship type (must be UPPER_SNAKE_CASE): ${relType}`);
  }
};

interface StoredNode {
  path: string;
  parent: string;
  name: string;
  extension?: string;
  content?: string;
  /** Write counter: 1 on create, +1 on every update. */
  revision?: number;
  createdAt: string;
  updatedAt: string;
}

/** `notes/sub` → `{ name: 'sub', parent: 'notes' }`, for the folder records of a path. */
const folderNames = (path: string): { name: string, parent: string } => {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? { name: path, parent: '' } : { name: path.slice(slash + 1), parent: path.slice(0, slash) };
};

/**
 * A {@link StorageRepository} backed by Neo4j via the transactional HTTP
 * endpoint. Each Contentia atom is a node — files carry the `ContentiaFile`
 * label, folders carry `ContentiaFolder` — and the hierarchy is encoded as
 * `[:CHILD_OF]` relationships pointing from children to their parents:
 *
 *     (notes/hello.md:ContentiaFile)-[:CHILD_OF]->(notes:ContentiaFolder)
 *
 * Five Cypher idioms shape the wire format:
 *
 *  - **Node pattern matching with labels.** `(f:ContentiaFile {path: $path})`
 *    binds a node by label-and-property; the label is the file/folder
 *    discriminator.
 *
 *  - **Arrow-relationship syntax.** `(child)-[:CHILD_OF]->(parent)`. The
 *    direction matters — Cypher arrows are part of the pattern grammar.
 *
 *  - **`DETACH DELETE`.** Removes a node and every relationship attached
 *    to it in one statement.
 *
 *  - **Multi-statement transactional commit.** Each Contentia operation
 *    that touches >1 graph element ships as a single `tx/commit`
 *    body with N statements — atomic at the endpoint, no `BEGIN`/`COMMIT`
 *    keywords needed.
 *
 *  - **`MERGE` for idempotent folder creation.**
 *    `MERGE (f:ContentiaFolder {path: $path})` either matches an existing
 *    node or creates a new one — Cypher's get-or-create primitive. Writes MERGE every folder
 *    above a key and its `[:CHILD_OF]` edge, so the whole chain is linked.
 *
 * File nodes carry a `revision` counter, set to 1 on create and raised by
 * every update; it is the object's `metadata.revisionId`.
 */
export class Neo4jStorageRepository extends StorageRepository {
  private readonly dataSource: Neo4jDataSource;
  private readonly fileLabel: string;
  private readonly folderLabel: string;
  private readonly relationshipType: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: Neo4jStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      fileLabel = DEFAULT_FILE_LABEL,
      folderLabel = DEFAULT_FOLDER_LABEL,
      relationshipType = DEFAULT_RELATIONSHIP_TYPE,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateLabel(fileLabel);
    validateLabel(folderLabel);
    validateRelType(relationshipType);

    this.dataSource = dataSource;
    this.fileLabel = fileLabel;
    this.folderLabel = folderLabel;
    this.relationshipType = relationshipType;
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
   * Resolve an extension-free key to its file node. One Cypher statement:
   *
   *     MATCH (f:ContentiaFile {parent: $parent, name: $name}) RETURN f LIMIT 1
   *
   * Indexed lookup on `(parent, name)` if the user has defined the
   * recommended index (see README). A failed request is returned, never
   * read as a miss.
   */
  private async findFileNode(key: string): Promise<ContentiaResult<StoredNode | null>> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const r = await this.dataSource.run(
      `MATCH (f:${this.fileLabel} {parent: $parent, name: $name}) RETURN f LIMIT 1`,
      { parent, name },
    );
    if (Result.isFailure(r)) return Result.fail(r.failure);
    return Result.succeed(firstNodeProps<StoredNode>(r.success));
  }

  /** Any file or folder whose `parent` is `folderKey`. Only this repository's labels count. */
  private hasChild(folderKey: string): Effect.Effect<boolean, ContentiaError> {
    return liftResult(this.dataSource.run(
      `MATCH (c) WHERE (c:${this.fileLabel} OR c:${this.folderLabel}) AND c.parent = $parent RETURN c LIMIT 1`,
      { parent: folderKey },
    )).pipe(Effect.map(result => result.data.length > 0));
  }

  /**
   * Statements that MERGE the folder at `folderPath` and every folder above
   * it, each linked to its parent by `[:CHILD_OF]`. Idempotent.
   */
  private folderChainStatements(folderPath: string, now: string): CypherStatement[] {
    const segments = stripSlashes(folderPath).split('/').filter(s => s !== '');
    const statements: CypherStatement[] = [];
    for (let i = 1; i <= segments.length; i += 1) {
      const path = segments.slice(0, i).join('/');
      const { name, parent } = folderNames(path);
      statements.push({
        statement: `MERGE (f:${this.folderLabel} {path: $path})
             ON CREATE SET f.name = $name, f.parent = $parent, f.createdAt = $now, f.updatedAt = $now`,
        parameters: { path, name, parent, now },
      });
      if (parent !== '') statements.push(this.linkToParentStatement(this.folderLabel, path, parent, now));
    }
    return statements;
  }

  /**
   * Link the node at `path` to the folder at `parent`, creating that folder if needed. The folder's
   * write lock is taken before the edge is created, so this transaction and a `removeAtoms` of the
   * folder run one after the other: on a dense node, creating an edge alone takes no node lock.
   */
  private linkToParentStatement(label: string, path: string, parent: string, now: string): CypherStatement {
    const names = folderNames(parent);
    return {
      statement: `MATCH (f:${label} {path: $path})
             MERGE (p:${this.folderLabel} {path: $parent})
               ON CREATE SET p.name = $parentName, p.parent = $parentParent, p.createdAt = $now, p.updatedAt = $now
             ${lockNode('p')}
             MERGE (f)-[:${this.relationshipType}]->(p)`,
      parameters: { path, parent, parentName: names.name, parentParent: names.parent, now },
    };
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const node = yield* liftResult(this.findFileNode(key));
        if (!node) {
          return yield* Effect.fail(new NotFoundError(`Neo4j file node not found: ${key}`));
        }
        const extension = node.extension ?? this.defaultFileExtension;
        const content = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension,
          raw: node.content ?? '',
        });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: node.createdAt ?? new Date(0).toISOString(),
          updatedAt: node.updatedAt ?? new Date(0).toISOString(),
          content,
          // A node written by something other than this repository may have no counter.
          metadata: { extension, revisionId: typeof node.revision === 'number' ? String(node.revision) : undefined },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          // Root — exist if anything exists with no [:CHILD_OF]->().
          const r = yield* liftResult(this.dataSource.run(
            // The square brackets around CHILD_OF make it a relationship pattern.
            `MATCH (n) WHERE (n:${this.fileLabel} OR n:${this.folderLabel}) AND NOT (n)-[:${this.relationshipType}]->() RETURN n LIMIT 1`,
          ));
          if (r.data.length === 0) {
            return yield* Effect.fail(new NotFoundError('Neo4j root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        // Explicit folder node?
        const explicit = yield* liftResult(this.dataSource.run(
          `MATCH (f:${this.folderLabel} {path: $path}) RETURN f LIMIT 1`,
          { path: k },
        ));
        const node = firstNodeProps<StoredNode>(explicit);
        if (node) {
          return {
            type: 'folder',
            key: k,
            createdAt: node.createdAt ?? new Date(0).toISOString(),
            updatedAt: node.updatedAt ?? new Date(0).toISOString(),
          } satisfies Folder;
        }
        // Implicit folder — any child?
        if (yield* this.hasChild(k)) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`Neo4j folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.findFileNode(key));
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
        const existing = yield* liftResult(this.findFileNode(create.key));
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
        const fullPath = this.filePath(create.key, extension);
        const now = new Date().toISOString();

        // One `tx/commit` body: CREATE the file node, MERGE every folder above
        // it (each linked to its own parent), then link the file to its
        // folder. The whole thing is atomic at the endpoint — partial
        // failures roll back. A concurrent create of the same key fails the
        // CREATE on the `(parent, name)` uniqueness constraint.
        const statements: CypherStatement[] = [
          {
            statement:
              `CREATE (f:${this.fileLabel} {path: $path, parent: $parent, name: $name, extension: $extension, content: $content, revision: 1, createdAt: $now, updatedAt: $now}) RETURN f`,
            parameters: { path: fullPath, parent, name, extension, content: serialized, now },
          },
        ];
        if (parent !== '') {
          statements.push(...this.folderChainStatements(parent, now));
          statements.push(this.linkToParentStatement(this.fileLabel, fullPath, parent, now));
        }
        yield* liftResult(this.dataSource.batch(statements));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileNode(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`Neo4j file node not found: ${update.key}`));
        }
        const expectedId = update.metadata?.revisionId;
        const expected = expectedId === undefined ? null : Number(expectedId);
        const mismatch = () =>
          new VersionMismatchError(
            `Neo4j file node ${update.key} is not at revision ${expectedId ?? '?'}`,
          );
        if (expected !== null && (!Number.isInteger(expected) || expected !== existing.revision)) {
          return yield* Effect.fail(mismatch());
        }
        if (update.content) {
          const extension = existing.extension ?? this.defaultFileExtension;
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          // The node is locked before its revision is read, so the WHERE sees the
          // latest committed revision and nothing can change it before the SET:
          // an update that landed since our read matches nothing.
          const result = yield* liftResult(this.dataSource.run(
            `MATCH (f:${this.fileLabel} {path: $path})
             ${lockNode('f')}
             WITH f WHERE $expected IS NULL OR f.revision = $expected
             SET f.content = $content, f.updatedAt = $now, f.revision = coalesce(f.revision, 0) + 1
             RETURN f`,
            {
              path: existing.path,
              expected: expected ?? existing.revision ?? null,
              content: serialized,
              now: new Date().toISOString(),
            },
          ));
          if (result.data.length === 0) {
            const stillThere = yield* liftResult(this.findFileNode(update.key));
            return yield* Effect.fail(
              stillThere ? mismatch() : new NotFoundError(`Neo4j file node not found: ${update.key}`),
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
        const existing = yield* liftResult(this.findFileNode(create.key));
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
        // `MERGE` is Cypher's idempotent get-or-create: the folder and every
        // folder above it, each linked to its parent, in one transaction.
        const statements = this.folderChainStatements(k, new Date().toISOString());
        yield* liftResult(this.dataSource.batch(statements));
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

        // ── Round-trip 1: resolve every key to its node path, one find per key.
        // A failed lookup fails the call rather than reading as "missing".
        const resolved: Array<{ key: string, resolved: StoredNode | null }> = [];
        for (const k of cleanKeys) {
          resolved.push({ key: k, resolved: yield* liftResult(this.findFileNode(k)) });
        }

        const found = resolved.filter(r => r.resolved !== null) as Array<{ key: string, resolved: StoredNode }>;
        const fileMissing = resolved.filter(r => r.resolved === null);

        // ── Round-trip 1b: for keys with no matching ContentiaFile, probe ContentiaFolder.
        interface FolderProbe {
          key: string;
          explicit: boolean;
          hasChildren: boolean;
        }
        const folderProbes: FolderProbe[] = [];
        for (const m of fileMissing) {
          const k = m.key;
          const explicitResult = yield* liftResult(this.dataSource.run(
            `MATCH (f:${this.folderLabel} {path: $path}) RETURN f LIMIT 1`,
            { path: k },
          ));
          const explicit = explicitResult.data.length > 0;
          // Files and sub-folders both count.
          const hasChildren = yield* this.hasChild(k);
          folderProbes.push({ key: k, explicit, hasChildren });
        }

        const emptyFolders = folderProbes.filter(p => p.explicit && !p.hasChildren);
        const nonEmptyFolders = folderProbes.filter(p => p.hasChildren);
        const trulyMissing = folderProbes.filter(p => !p.explicit && !p.hasChildren);

        // ── Round-trip 2: ONE `tx/commit` body with N `DETACH DELETE`
        // statements. Atomic — partial failures roll back. DETACH means
        // the [:CHILD_OF] relationships go too.
        if (found.length > 0) {
          yield* liftResult(this.dataSource.batch(
            found.map(f => ({
              statement: `MATCH (f:${this.fileLabel} {path: $path}) DETACH DELETE f`,
              parameters: { path: f.resolved.path },
            })),
          ));
        }

        // ── Round-trip 3: delete empty folder nodes one by one. Each statement
        // locks the folder before it looks for children, and a transaction that
        // links a child to the folder locks it too, so a child written after the
        // probe above keeps the folder.
        const removedFolders: string[] = [];
        for (const ef of emptyFolders) {
          const result = yield* liftResult(this.dataSource.run(
            `MATCH (f:${this.folderLabel} {path: $path})
             ${lockNode('f')}
             WITH f WHERE NOT EXISTS {
               MATCH (c) WHERE (c:${this.fileLabel} OR c:${this.folderLabel}) AND c.parent = $path
             }
             DETACH DELETE f
             RETURN count(*) AS deleted`,
            { path: ef.key },
          ));
          if (Number(result.data[0]?.row[0] ?? 0) > 0) {
            removedFolders.push(ef.key);
          } else if (yield* this.hasChild(ef.key)) {
            nonEmptyFolders.push(ef);
          } else {
            trulyMissing.push(ef);
          }
        }

        for (const f of found) yield* emit.data(f.key);
        for (const key of removedFolders) yield* emit.data(key);
        for (const nef of nonEmptyFolders) {
          yield* emit.recoverableError(new ForbiddenError(`Cannot remove non-empty folder: ${nef.key}`));
        }
        for (const m of trulyMissing) {
          yield* emit.recoverableError(new NotFoundError(`Neo4j node not found: ${m.key}`));
        }
        const skipped = skipped0 + nonEmptyFolders.length + trulyMissing.length;
        return { removed: found.length + removedFolders.length, skipped };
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
   * One Cypher pattern-match traversing incoming `[:CHILD_OF]`
   * relationships:
   *
   *     MATCH (p:ContentiaFolder {path: $parent})<-[:CHILD_OF]-(c)
   *     RETURN c
   *
   * The `<-[:CHILD_OF]-` arrow is the load-bearing bit: it follows
   * incoming edges.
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
      const k = stripSlashes(folderKey);
      const cypher = k === ''
        // Root: nodes with no outgoing [:CHILD_OF] edge.
        ? `MATCH (c) WHERE (c:${this.fileLabel} OR c:${this.folderLabel}) AND NOT (c)-[:${this.relationshipType}]->() RETURN c`
        // Subfolder: incoming-edge traversal.
        : `MATCH (p:${this.folderLabel} {path: $parent})<-[:${this.relationshipType}]-(c) RETURN c`;
      const result = yield* liftResult(this.dataSource.run(
        cypher,
        k === '' ? {} : { parent: k },
      ));
      const nodes = allNodeProps<StoredNode & { __label?: string }>(result);

      const callerPrefix = k === '' ? '' : `${k}/`;
      const summaries: AtomSummary[] = [];
      for (const node of nodes) {
        // The result row doesn't carry the label inline — infer from `extension`.
        const isFile = node.extension !== undefined;
        if (isFile) {
          summaries.push({ type: 'object-summary', key: callerPrefix + node.name });
        } else {
          summaries.push({ type: 'folder-summary', key: callerPrefix + node.name });
        }
      }
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          'Each object is one Neo4j node with the :ContentiaFile label; the extension is stored as the `extension` property.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over Cypher result rows; native SKIP/LIMIT pushdown not yet wired.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: "Each tx/commit is one transaction. createObject relies on the README's uniqueness "
          + 'constraint on (parent, name). updateObject and the delete of an empty folder lock the node before '
          + 'they read it, so their check and their write see the same committed state.',
        ifAbsent: 'enforced',
        ifVersion: 'enforced',
        ifEmpty: 'enforced',
      },
    });
  }
}
