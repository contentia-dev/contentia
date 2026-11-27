import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  NotFoundError,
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
  StorageObjectContent,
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
  type DetermineExtension,
  naturalCompare,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import type { InfluxDbDataSource } from './influxdb-datasource.js';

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

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

const validateIdentifier = (name: string): void => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new BadRequestError(`Invalid Flux/measurement identifier: ${name}`);
  }
};

/** Escape a Flux string-literal value — `"` and `\` get backslash-escaped. */
const escapeFluxString = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * A {@link StorageRepository} backed by InfluxDB v2. Every Contentia atom is
 * one point in a time-series measurement. The "latest" version per
 * `(kind, parent, name)` tag-set is what reads return — older points
 * remain in storage until a delete or retention-policy expiry.
 *
 * Data model:
 *
 *     measurement = contentia_storage
 *     tags        = kind ∈ {"file","folder"}, parent, name, extension, path
 *     fields      = content
 *     timestamp   = write time (ns)
 *
 * Tags are indexed in InfluxDB's TSI (time-series index); fields are
 * not. We tag `path` for the delete predicate (which only supports
 * equality on tags), and `content` is the bulky field that doesn't
 * need indexing.
 *
 * Wire format:
 *
 *  - **Line protocol writes.** `INSERT-equivalent` is a newline-delimited
 *    text body — `contentia_storage,kind=file,parent=notes,…` followed by
 *    `content="hi"` and a nanosecond timestamp.
 *
 *  - **Flux pipeline DSL for reads.** Every read is a Flux source string
 *    with `|>` pipe operators:
 *      ```
 *      from(bucket: "cms")
 *        |> range(start: 0)
 *        |> filter(fn: (r) => r._measurement == "contentia_storage" and r.kind == "file" and r.name == "hello")
 *        |> last()
 *        |> pivot(rowKey: [...], columnKey: ["_field"], valueColumn: "_value")
 *      ```
 *
 *  - **Annotated CSV responses.** Parsed via `parseAnnotatedCsv`.
 *
 *  - **Tags vs fields.** Tags are indexed strings; fields are arbitrary.
 *
 *  - **`|> last()` latest-value semantics.** Reads always include this
 *    pipe to dedupe across the time series.
 *
 *  - **Nanosecond timestamps** in all writes.
 *
 * `removeAtoms(N)` does N parallel `/api/v2/delete` calls — Influx's
 * predicate language doesn't reliably support OR across versions, so
 * there is no bulk delete.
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

  private async serialize(extension: string, content: StorageObjectContent): Promise<string> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.serializeDocumentFileContents(content, {});
  }

  private async deserialize(extension: string, raw: string): Promise<StorageObjectContent> {
    const ext = extension.startsWith('.') ? extension.slice(1) : extension;
    const serializer = this.serializerRegistry[ext];
    if (!serializer) {
      throw new BadRequestError(
        `No serializer found for file extension: .${ext}. `
          + `Available formats: ${this.availableExtensions.join(', ')}`,
      );
    }
    return serializer.deserializeDocumentFileContents(raw, {});
  }

  private filePath(key: string, extension: string): string {
    const stripped = stripSlashes(this.stripExtension(key));
    return `${stripped}.${extension}`;
  }

  /**
   * Resolve an extension-free key to its row via a Flux query with
   * `|> last()` semantics:
   *
   *     from(bucket) |> range(start: 0)
   *                  |> filter(fn: (r) => r._measurement == M and r.kind == "file" and r.parent == P and r.name == N)
   *                  |> last() |> pivot(...)
   */
  private async findFileRow(key: string): Promise<Record<string, string> | null> {
    const { parent, name } = splitPath(this.stripExtension(key));
    const flux = this.fluxFilterLatest({
      kind: TYPE_FILE,
      parent,
      name,
    });
    const r = await this.dataSource.query(flux);
    if (Result.isFailure(r)) return null;
    return r.success[0] ?? null;
  }

  /**
   * Build a Flux query that returns the latest point per `(kind, parent,
   * name)` tag-set matching the supplied tag predicates. The pivot at
   * the end collapses Influx's row-per-field-value default into one
   * row per record with field columns.
   */
  private fluxFilterLatest(tagPredicates: Record<string, string>): string {
    const filters = Object.entries(tagPredicates)
      .map(([k, v]) => `r.${k} == "${escapeFluxString(v)}"`)
      .join(' and ');
    const filterExpr = `r._measurement == "${escapeFluxString(this.measurement)}"`
      + (filters ? ` and ${filters}` : '');
    return `from(bucket: "${escapeFluxString(this.dataSource.bucket)}")
  |> range(start: 0)
  |> filter(fn: (r) => ${filterExpr})
  |> last()
  |> pivot(rowKey: ["_time", "kind", "parent", "name", "extension", "path"], columnKey: ["_field"], valueColumn: "_value")`;
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const row = yield* Effect.promise(() => this.findFileRow(key));
        if (!row) {
          return yield* Effect.fail(new NotFoundError(`InfluxDB row not found: ${key}`));
        }
        const extension = row['extension'] ?? this.defaultFileExtension;
        const content = yield* Effect.promise(() => this.deserialize(extension, row['content'] ?? ''));
        const t = row['_time'] ?? new Date(0).toISOString();
        return {
          type: 'object',
          key: stripSlashes(key),
          createdAt: t,
          updatedAt: t,
          content,
          // The `_time` of the latest point is the version: every write
          // gets a new timestamp.
          metadata: { extension, revisionId: t },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(key);
        if (k === '') {
          const probe = yield* liftResult(this.dataSource.query(
            this.fluxFilterLatest({}),
          ));
          if (probe.length === 0) {
            return yield* Effect.fail(new NotFoundError('InfluxDB root folder is empty'));
          }
          const now = new Date().toISOString();
          return { type: 'folder', key: '', createdAt: now, updatedAt: now } satisfies Folder;
        }
        const explicit = yield* liftResult(this.dataSource.query(
          this.fluxFilterLatest({ kind: TYPE_FOLDER, path: k }),
        ));
        if (explicit.length > 0) {
          const t = explicit[0]!['_time'] ?? new Date(0).toISOString();
          return { type: 'folder', key: k, createdAt: t, updatedAt: t } satisfies Folder;
        }
        const childProbe = yield* liftResult(this.dataSource.query(
          this.fluxFilterLatest({ parent: k }),
        ));
        if (childProbe.length > 0) {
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
        const file = yield* Effect.promise(() => this.findFileRow(key));
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        const folder = yield* Effect.result(ContentiaTask.runValueForwarding(this.getFolder(key), emit));
        if (Result.isSuccess(folder)) return folder.success;
        return yield* Effect.fail(new BadRequestError(`Path not found: ${key}`));
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const existing = yield* Effect.promise(() => this.findFileRow(create.key));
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
        const serialized = yield* Effect.promise(() => this.serialize(extension, create.content));
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = this.filePath(create.key, extension);
        yield* liftResult(this.dataSource.write([{
          measurement: this.measurement,
          tags: { kind: TYPE_FILE, parent, name, extension, path: fullPath },
          fields: { content: serialized },
        }]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* Effect.promise(() => this.findFileRow(update.key));
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`InfluxDB row not found: ${update.key}`));
        }
        if (update.content) {
          const extension = existing['extension'] ?? this.defaultFileExtension;
          const serialized = yield* Effect.promise(() => this.serialize(extension, update.content!));
          // Re-write the point with a new timestamp. The `|> last()`
          // pipe on reads sees the new version.
          yield* liftResult(this.dataSource.write([{
            measurement: this.measurement,
            tags: {
              kind: TYPE_FILE,
              parent: existing['parent'] ?? '',
              name: existing['name'] ?? '',
              extension,
              path: existing['path'] ?? this.filePath(update.key, extension),
            },
            fields: { content: serialized },
          }]));
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* Effect.promise(() => this.findFileRow(create.key));
        const extension = existing?.['extension'] ?? this.resolveExtension(create.key, create.metadata);
        const serialized = create.content
          ? yield* Effect.promise(() => this.serialize(extension, create.content!))
          : '';
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const fullPath = existing?.['path'] ?? this.filePath(create.key, extension);
        yield* liftResult(this.dataSource.write([{
          measurement: this.measurement,
          tags: { kind: TYPE_FILE, parent, name, extension, path: fullPath },
          fields: { content: serialized },
        }]));
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        const { parent, name } = splitPath(k);
        yield* liftResult(this.dataSource.write([{
          measurement: this.measurement,
          tags: { kind: TYPE_FOLDER, parent, name, extension: '', path: k },
          fields: { content: '' },
        }]));
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  /**
   * N parallel `/api/v2/delete` calls — Influx v2's predicate language
   * doesn't reliably support OR across versions, so each key is its own
   * delete request.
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

        const results = yield* Effect.promise(async () => {
          return await Promise.all(cleanKeys.map(async k => {
            const row = await this.findFileRow(k);
            if (!row) return { key: k, outcome: 'missing' as const };
            const predicate = `_measurement="${escapeFluxString(this.measurement)}" AND path="${
              escapeFluxString(row['path'] ?? '')
            }"`;
            const del = await this.dataSource.delete({ predicate });
            return Result.isSuccess(del)
              ? { key: k, outcome: 'removed' as const }
              : { key: k, outcome: 'failed' as const, error: del.failure };
          }));
        });

        let removed = 0;
        let skipped = skipped0;
        for (const r of results) {
          if (r.outcome === 'removed') {
            yield* emit.data(r.key);
            removed += 1;
          } else if (r.outcome === 'missing') {
            yield* emit.recoverableError(new NotFoundError(`InfluxDB row not found: ${r.key}`));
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

  /** One Flux query with `filter(r.parent == "$parent")` + `|> last()` + pivot. */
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
      const rows = yield* liftResult(this.dataSource.query(
        this.fluxFilterLatest({ parent }),
      ));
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
    });
  }
}
