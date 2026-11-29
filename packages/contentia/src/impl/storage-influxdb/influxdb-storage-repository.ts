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
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { InfluxDbDataSource, InfluxPoint } from './influxdb-datasource.js';

export interface InfluxDbStorageRepositoryOptions {
  readonly dataSource: InfluxDbDataSource;
  /** Influx measurement to write into. Default `contentia_storage`. */
  readonly measurement?: string;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_MEASUREMENT = 'contentia_storage';

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
];

const TYPE_FILE = 'file';
const TYPE_FOLDER = 'folder';

/**
 * The `parent` tag of entries at the root. InfluxDB rejects empty tag
 * values, so the root gets a value no trimmed folder path can take.
 */
const ROOT_PARENT = '/';

type Row = Record<string, string>;

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/** The `parent` tag value for children of `folder` (`''` is the root). */
const parentTag = (folder: string): string => (folder === '' ? ROOT_PARENT : folder);

/** Every folder above `key`: `a/b/leaf` → `['a', 'a/b']`. */
const ancestorsOf = (key: string): string[] => {
  const segments = stripSlashes(key).split('/');
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'));
};

const validateIdentifier = (name: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid Flux/measurement identifier: ${name}`);
  }
};

/**
 * Escape a Flux string-literal value: `\` and `"` get backslash-escaped, and
 * so does `${`, which would otherwise start string interpolation.
 */
const escapeFluxString = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$\{/g, '\\${');

/**
 * Escape a value inside a delete predicate's double quotes. Delete
 * predicates don't interpolate, so only `\` and `"` are escaped.
 */
const escapePredicateString = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** `r.<column> == "<value>"`. */
const fluxEq = (column: string, value: string): string => `r.${column} == "${escapeFluxString(value)}"`;

/** An opaque token, fresh on every write. `crypto.randomUUID` is available on Node, Workers, Bun and Deno. */
const newRevision = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * A {@link StorageRepository} backed by InfluxDB v2. Every Contentia atom is
 * one series in a time-series measurement. The latest point per series is
 * what reads return — older points remain in storage until a delete or
 * retention-policy expiry.
 *
 * Data model:
 *
 *     measurement = contentia_storage
 *     tags        = kind ∈ {"file","folder"}, parent ("/" for the root), name, path,
 *                   extension (files only)
 *     fields      = content (files: the serialized content, JSON-encoded),
 *                   revision (a random token, new on every write),
 *                   createdAt (files, from the first update on: the `_time` of the
 *                   first point, carried forward)
 *     timestamp   = write time (ns)
 *
 * Tags are indexed in InfluxDB's TSI (time-series index); fields are
 * not. We tag `path` for the delete predicate (which only supports
 * equality on tags), and `content` is the bulky field that doesn't
 * need indexing. InfluxDB rejects empty tag values, so the root's `parent`
 * is `/`, and line protocol can't carry a newline in a value, so `content`
 * holds the serialized text as a JSON string.
 *
 * Wire format:
 *
 *  - **Line protocol writes.** `INSERT-equivalent` is a newline-delimited
 *    text body — `contentia_storage,kind=file,parent=notes,…` followed by
 *    `content="…",revision="…"` and a nanosecond timestamp.
 *
 *  - **Flux pipeline DSL for reads.** Every read is a Flux source string
 *    with `|>` pipe operators:
 *      ```
 *      from(bucket: "cms")
 *        |> range(start: 0)
 *        |> filter(fn: (r) => r._measurement == "contentia_storage" and r.kind == "file" and r.name == "hello")
 *        |> last()
 *        |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")
 *      ```
 *
 *  - **CSV responses.** Parsed via `parseAnnotatedCsv`, one header per table.
 *
 * Creating an entry also writes a folder point for every missing ancestor,
 * so `a/b/leaf` makes `a` and `a/b` show up in listings.
 *
 * `removeAtoms(N)` does N parallel `/api/v2/delete` calls — Influx's
 * predicate language doesn't support OR, so there is no bulk delete.
 */
export class InfluxDbStorageRepository extends StorageRepository {
  private readonly dataSource: InfluxDbDataSource;
  private readonly measurement: string;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: InfluxDbStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      measurement = DEFAULT_MEASUREMENT,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    validateIdentifier(measurement);
    this.dataSource = dataSource;
    this.measurement = measurement;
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

  /** The serialized text stored in a file row's JSON-encoded `content` field. */
  private decodeContent(row: Row): Effect.Effect<string, ContentiaError> {
    return Effect.try({
      try: () => {
        const decoded: unknown = JSON.parse(row['content'] ?? '');
        if (typeof decoded !== 'string') throw new Error('not a JSON string');
        return decoded;
      },
      catch: cause =>
        new InvalidData(`InfluxDB point for ${row['path'] ?? '<unknown>'} has unreadable content`, { cause }),
    });
  }

  /** When the entry in `row` was created: its `createdAt` field, else the `_time` of its only point. */
  private createdAtOf(row: Row): string {
    return row['createdAt'] ?? row['_time'] ?? new Date(0).toISOString();
  }

  /**
   * A point for a file. A first write passes no `createdAt`: the point's
   * own `_time` is the creation time. Every later write passes the entry's
   * creation time, which `last()` then reads from the newest point.
   */
  private filePoint(key: string, extension: string, serialized: string, createdAt?: string): InfluxPoint {
    const { parent, name } = splitPath(this.stripExtension(key));
    return {
      measurement: this.measurement,
      tags: { kind: TYPE_FILE, parent: parentTag(parent), name, extension, path: this.filePath(key, extension) },
      fields: {
        content: JSON.stringify(serialized),
        revision: newRevision(),
        ...(createdAt === undefined ? {} : { createdAt }),
      },
    };
  }

  private folderPoint(path: string): InfluxPoint {
    const { parent, name } = splitPath(path);
    return {
      measurement: this.measurement,
      tags: { kind: TYPE_FOLDER, parent: parentTag(parent), name, path },
      fields: { revision: newRevision() },
    };
  }

  /**
   * Build a Flux query that returns the latest point per series matching
   * `filter`, a Flux boolean expression over `r`. The pivot at the end
   * collapses Influx's row-per-field default into one row per series with a
   * column per field; tag columns are part of the group key and stay.
   */
  private fluxLatest(filter?: string): string {
    const filterExpr = fluxEq('_measurement', this.measurement) + (filter ? ` and ${filter}` : '');
    return `from(bucket: "${escapeFluxString(this.dataSource.bucket)}")
  |> range(start: 0)
  |> filter(fn: (r) => ${filterExpr})
  |> last()
  |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")`;
  }

  private query(filter?: string): Promise<ContentiaResult<Row[]>> {
    return this.dataSource.query(this.fluxLatest(filter));
  }

  /**
   * Resolve an extension-free key to its latest file row. `null` means the
   * key doesn't exist; a failed query is returned as its error.
   */
  private async findFileRow(key: string): Promise<ContentiaResult<Row | null>> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const rows = await this.query(
      `${fluxEq('kind', TYPE_FILE)} and ${fluxEq('parent', parentTag(parent))} and ${fluxEq('name', name)}`,
    );
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  /** The latest folder row at `path`, `null` if there is none. */
  private async findFolderRow(path: string): Promise<ContentiaResult<Row | null>> {
    const rows = await this.query(`${fluxEq('kind', TYPE_FOLDER)} and ${fluxEq('path', path)}`);
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success[0] ?? null);
  }

  /** Whether anything has `folder` as its parent. */
  private async hasChildren(folder: string): Promise<ContentiaResult<boolean>> {
    const rows = await this.query(fluxEq('parent', parentTag(folder)));
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    return Result.succeed(rows.success.length > 0);
  }

  /** Folder points for each of `paths` that has none yet. One query, whatever the depth. */
  private async missingFolderPoints(paths: readonly string[]): Promise<ContentiaResult<InfluxPoint[]>> {
    if (paths.length === 0) return Result.succeed([]);
    const anyPath = paths.map(p => fluxEq('path', p)).join(' or ');
    const rows = await this.query(`${fluxEq('kind', TYPE_FOLDER)} and (${anyPath})`);
    if (Result.isFailure(rows)) return Result.fail(rows.failure);
    const existing = new Set(rows.success.map(row => row['path']));
    return Result.succeed(paths.filter(p => !existing.has(p)).map(p => this.folderPoint(p)));
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* liftResult(this.findFileRow(key));
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`InfluxDB row not found: ${key}`));
        }
        const extension = row['extension'] ?? this.defaultFileExtension;
        const raw = yield* this.decodeContent(row);
        const content = yield* deserializeStorageContent(this.serializerRegistry, { key, extension, raw });
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: this.createdAtOf(row),
          updatedAt: row['_time'] ?? new Date(0).toISOString(),
          content,
          metadata: { extension, ...(row['revision'] ? { revisionId: row['revision'] } : {}) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          const probe = yield* liftResult(this.query());
          if (probe.length === 0) {
            return yield* Effect.fail(new NotFoundError('InfluxDB root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* liftResult(this.findFolderRow(k));
        if (explicit) {
          const t = explicit['_time'] ?? new Date(0).toISOString();
          return { type: 'folder', key: k, createdAt: t, updatedAt: t } satisfies Folder;
        }
        if (yield* liftResult(this.hasChildren(k))) {
          const now = new Date().toISOString();
          return { type: 'folder', key: k, createdAt: now, updatedAt: now } satisfies Folder;
        }
        return yield* Effect.fail(new NotFoundError(`InfluxDB folder not found: ${k}`));
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* liftResult(this.findFileRow(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        // getFolder fails with NotFoundError when nothing is there, and with
        // the mapped error when a query fails.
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
        const existing = yield* liftResult(this.findFileRow(create.key));
        if (existing) {
          return yield* Effect.fail(
            new EntryAlreadyExistsError(
              `An object with key "${create.key}" already exists with extension .${
                existing['extension'] ?? this.defaultFileExtension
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
        const folders = yield* liftResult(this.missingFolderPoints(ancestorsOf(this.stripExtension(create.key))));
        yield* liftResult(this.dataSource.write([...folders, this.filePoint(create.key, extension, serialized)]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileRow(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`InfluxDB row not found: ${update.key}`));
        }
        if (update.content) {
          // Checked here, then written: InfluxDB has no conditional write.
          const revisionId = update.metadata?.revisionId;
          if (revisionId !== undefined && revisionId !== existing['revision']) {
            return yield* Effect.fail(
              new VersionMismatchError(`InfluxDB row ${update.key} changed since revision ${revisionId}`),
            );
          }
          const extension = existing['extension'] ?? this.defaultFileExtension;
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension,
            content: update.content,
          });
          // A new point in the same series. The `|> last()` pipe on reads
          // sees the new version.
          yield* liftResult(
            this.dataSource.write([this.filePoint(update.key, extension, serialized, this.createdAtOf(existing))]),
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* liftResult(this.findFileRow(create.key));
        const extension = existing?.['extension'] ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* serializeStorageContent(this.serializerRegistry, {
            key: create.key,
            extension,
            content: create.content,
          })
          : '';
        const folders = existing
          ? []
          : yield* liftResult(this.missingFolderPoints(ancestorsOf(this.stripExtension(create.key))));
        const createdAt = existing ? this.createdAtOf(existing) : undefined;
        yield* liftResult(
          this.dataSource.write([...folders, this.filePoint(create.key, extension, serialized, createdAt)]),
        );
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        // Idempotent: only folders without a point get one, so an existing
        // folder keeps its timestamp.
        const folders = yield* liftResult(this.missingFolderPoints([...ancestorsOf(k), k]));
        yield* liftResult(this.dataSource.write(folders));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * N parallel `/api/v2/delete` calls — Influx v2's predicate language
   * doesn't support OR, so each key is its own delete request. A folder is
   * deleted only when nothing has it as its parent.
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

        type Outcome = { key: string, outcome: 'removed' } | { key: string, outcome: 'skipped', error: ContentiaError };

        const deleteSeries = async (key: string, kind: string, path: string): Promise<Outcome> => {
          const predicate = `_measurement="${this.measurement}" AND kind="${kind}" AND path="${
            escapePredicateString(path)
          }"`;
          const del = await this.dataSource.delete({ predicate });
          return Result.isSuccess(del) ? { key, outcome: 'removed' } : { key, outcome: 'skipped', error: del.failure };
        };

        const results = yield* Effect.promise(() =>
          Promise.all(cleanKeys.map(async (k): Promise<Outcome> => {
            const file = await this.findFileRow(k);
            if (Result.isFailure(file)) return { key: k, outcome: 'skipped', error: file.failure };
            if (file.success) return deleteSeries(k, TYPE_FILE, file.success['path'] ?? '');

            const [folder, children] = await Promise.all([this.findFolderRow(k), this.hasChildren(k)]);
            if (Result.isFailure(folder)) return { key: k, outcome: 'skipped', error: folder.failure };
            if (Result.isFailure(children)) return { key: k, outcome: 'skipped', error: children.failure };
            if (children.success) {
              return {
                key: k,
                outcome: 'skipped',
                error: new ForbiddenError(`Refusing to delete non-empty folder "${k}"`),
              };
            }
            if (folder.success) return deleteSeries(k, TYPE_FOLDER, k);
            return { key: k, outcome: 'skipped', error: new NotFoundError(`InfluxDB row not found: ${k}`) };
          }))
        );

        let removed = 0;
        let skipped = skipped0;
        for (const r of results) {
          if (r.outcome === 'removed') {
            yield* emit.data(r.key);
            removed += 1;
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

  /** One Flux query per folder level with `filter(r.parent == "$parent")` + `|> last()` + pivot. */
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
      const parent = stripSlashes(folderKey);
      const rows = yield* liftResult(this.query(fluxEq('parent', parentTag(parent))));
      const callerPrefix = parent === '' ? '' : `${parent}/`;
      const summaries: AtomSummary[] = rows.map(row => {
        const name = row['name'] ?? '';
        const isFile = row['kind'] === TYPE_FILE;
        return isFile
          ? { type: 'object-summary', key: callerPrefix + name }
          : { type: 'folder-summary', key: callerPrefix + name };
      });
      return summaries.filter(s => !this.isIgnored(s.key));
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description: 'Each object is one point in an InfluxDB measurement; the extension is stored as a tag.',
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description: 'In-memory slicing over CSV result rows; native LIMIT/OFFSET via Flux not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Each precondition is a Flux query, then a line-protocol write or a delete: InfluxDB '
          + 'writes and deletes points with no condition, so a write that lands in between goes undetected.',
        ifAbsent: 'best-effort',
        ifVersion: 'best-effort',
        ifEmpty: 'best-effort',
      },
    });
  }
}
