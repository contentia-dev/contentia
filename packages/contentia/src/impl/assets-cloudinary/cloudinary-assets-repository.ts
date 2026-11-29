import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  type Asset,
  type AssetCreate,
  type AssetMetadata,
  type AssetsCapabilities,
  AssetsCompatibilityDate,
  AssetsRepository,
  type AssetUpdate,
  type AssetUrl,
  type AssetVariations,
  type DeleteAssetsDone,
  type GetResourceOptions,
  type ListResourcesDone,
  type ListResourcesOptions,
  type Resource,
  validateListFilters,
} from 'contentia/assets';
import {
  BadRequestError,
  type ContentiaDone,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  InternalError,
  InvalidData,
  NotFoundError,
} from 'contentia/core';
import { applyPagination, type Folder, type FolderCreate, naturalCompare } from 'contentia/storage';

import {
  CLOUDINARY_DELETE_LIMIT,
  CloudinaryDataSource,
  type CloudinaryDataSourceOptions,
  type CloudinaryResource,
} from './cloudinary-datasource.js';

/** Declarative spec for a single Cloudinary URL transform. */
export interface CloudinaryVariationSpec {
  readonly name: string;
  /**
   * Cloudinary transformation string (e.g. `w_400,h_300,c_fill`). Inserted
   * verbatim into the delivery URL.
   */
  readonly transform: string;
  /** Optional fixed width — surfaced in the `AssetVariation`. */
  readonly width?: number;
  /** Optional fixed height — surfaced in the `AssetVariation`. */
  readonly height?: number;
  /** Optional MIME type override (e.g. `image/webp` when forcing a format). */
  readonly mimeType?: string;
}

/** Reasonable default variation set — six common transforms. */
export const DEFAULT_VARIATIONS: ReadonlyArray<CloudinaryVariationSpec> = [
  { name: 'thumbnail', transform: 'c_fill,w_150,h_150', width: 150, height: 150 },
  { name: 'small', transform: 'c_limit,w_400', width: 400 },
  { name: 'medium', transform: 'c_limit,w_800', width: 800 },
  { name: 'large', transform: 'c_limit,w_1600', width: 1600 },
  { name: 'webp', transform: 'f_webp,q_auto', mimeType: 'image/webp' },
  { name: 'avif', transform: 'f_avif,q_auto', mimeType: 'image/avif' },
];

export interface CloudinaryAssetsRepositoryOptions extends CloudinaryDataSourceOptions {
  /** Override the default variation set (six standard transforms). */
  readonly variations?: ReadonlyArray<CloudinaryVariationSpec>;
  /** Resource type to target for the repository. Defaults to `image`. */
  readonly resourceType?: 'image' | 'video' | 'raw';
}

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** The most contextual metadata pairs Cloudinary keeps on one asset. */
const MAX_CONTEXT_PAIRS = 1000;
/** The longest value Cloudinary accepts for a contextual metadata key. */
const MAX_CONTEXT_VALUE_LENGTH = 1024;

/**
 * Why Cloudinary would refuse `context` as contextual metadata, or
 * `undefined` when it wouldn't. Cloudinary documents that keys and values
 * can't be empty, values hold at most 1024 characters and no control
 * characters besides newline, and an asset holds at most 1000 pairs. It
 * documents escaping `=` and `|` in values only, so a key holding either is
 * refused here.
 */
const contextProblem = (context: Readonly<Record<string, string>>): string | undefined => {
  const entries = Object.entries(context);
  if (entries.length > MAX_CONTEXT_PAIRS) return `it has ${entries.length} keys, more than ${MAX_CONTEXT_PAIRS}`;
  for (const [key, value] of entries) {
    if (key === '' || value === '') return `key "${key}" or its value is empty`;
    if (/[=|]/.test(key)) return `key "${key}" holds "=" or "|"`;
    if (value.length > MAX_CONTEXT_VALUE_LENGTH) {
      return `the value of "${key}" is longer than ${MAX_CONTEXT_VALUE_LENGTH} characters`;
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(key + value)) {
      return `key "${key}" or its value holds a control character`;
    }
  }
  return undefined;
};

const sameRecord = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
};

/** Pull a single content field out of an `Asset.content` defensively. */
const fieldOf = <T>(asset: Asset, key: string): T | undefined => {
  const value = (asset.content as Record<string, unknown>)[key];
  return value as T | undefined;
};

/**
 * An {@link AssetsRepository} backed by Cloudinary.
 *
 * Cloudinary is structured around **public ids** (path-like strings),
 * **formats** (stored separately from the id) and **transformations**
 * embedded in the delivery URL. This implementation maps each of those
 * onto the Contentia `AssetsRepository` shape:
 *
 * - Asset key → Cloudinary `public_id` (`/` segments are real folders).
 * - `content` carries
 *   `{ publicId, version, format, resourceType, bytes, width?, height?, customMetadata }`
 *   so downstream code has everything it needs without another round-trip.
 *   `customMetadata` is the asset's contextual metadata (`context.custom`).
 * - `getUrls` and `getVariations` compute deterministic delivery URLs —
 *   no API call per call, every result is cache-friendly. The variation
 *   set is configurable; see {@link DEFAULT_VARIATIONS}.
 * - `getMetadata` returns the discriminated `ImageMetadata` union directly
 *   from the Admin API response.
 *
 * Auth: HTTP Basic for the Admin API + signed params for the Upload API.
 * Runtime-agnostic — only depends on `fetch` and Web Crypto.
 */
export class CloudinaryAssetsRepository extends AssetsRepository {
  private readonly dataSource: CloudinaryDataSource;
  private readonly variations: ReadonlyArray<CloudinaryVariationSpec>;
  private readonly resourceType: 'image' | 'video' | 'raw';

  constructor(options: CloudinaryAssetsRepositoryOptions) {
    super();
    this.dataSource = new CloudinaryDataSource(options);
    this.variations = options.variations ?? DEFAULT_VARIATIONS;
    this.resourceType = options.resourceType ?? 'image';
  }

  // -----------------------------------------------------------------------
  // Capability + helpers
  // -----------------------------------------------------------------------

  getCapabilities(): ContentiaTask.ContentiaTask<AssetsCapabilities> {
    return ContentiaTask.succeed<AssetsCapabilities>({
      compatibilityDate: AssetsCompatibilityDate.make('2026-05-20'),
      pagination: {
        supported: true,
        description: 'In-memory slicing over the Cloudinary admin listing; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      versionTracking: {
        supported: false,
        description: 'Cloudinary resource versions are not surfaced as version tokens.',
      },
      changes: {
        supported: false,
        description: 'Cloudinary offers no change feed; getSyncToken/listChanges are not implemented.',
      },
    });
  }

  /** Build the deterministic delivery URL for a resource + optional transform. */
  private deliveryUrl(resource: { publicId: string, version: number, format: string }, transform = ''): string {
    const parts = [
      this.dataSource.deliveryBase,
      this.dataSource.cloudName,
      this.resourceType,
      'upload',
    ];
    if (transform !== '') parts.push(transform);
    parts.push(`v${resource.version}`);
    parts.push(`${resource.publicId}.${resource.format}`);
    return parts.join('/');
  }

  /** Convert a raw Cloudinary resource into a Contentia {@link Asset}. */
  private toAsset(resource: CloudinaryResource): Asset {
    return {
      type: 'asset',
      key: resource.public_id,
      createdAt: resource.created_at,
      updatedAt: resource.created_at,
      content: {
        publicId: resource.public_id,
        version: resource.version,
        format: resource.format,
        resourceType: resource.resource_type,
        bytes: resource.bytes,
        width: resource.width,
        height: resource.height,
        etag: resource.etag,
        customMetadata: { ...resource.context?.custom },
      },
    };
  }

  /** Convert a raw Cloudinary resource into an `ImageMetadata`-shaped payload. */
  private toMetadata(resource: CloudinaryResource): AssetMetadata {
    return {
      key: resource.public_id,
      metadata: resource.resource_type === 'image' && resource.width && resource.height
        ? {
          kind: 'image',
          size: resource.bytes,
          mimeType: `image/${resource.format}`,
          extension: resource.format,
          width: resource.width,
          height: resource.height,
          hash: resource.etag,
          hashAlgorithm: resource.etag ? 'etag' : undefined,
        } as AssetMetadata['metadata']
        : {
          kind: 'binary',
          size: resource.bytes,
          mimeType: `application/${resource.format}`,
          extension: resource.format,
          hash: resource.etag,
          hashAlgorithm: resource.etag ? 'etag' : undefined,
        } as AssetMetadata['metadata'],
    };
  }

  // -----------------------------------------------------------------------
  // Asset operations
  // -----------------------------------------------------------------------

  getAsset(key: string, _options?: GetResourceOptions): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        const resource = yield* liftResult(this.dataSource.getResource(key, this.resourceType));
        if (!resource) {
          return yield* Effect.fail(new NotFoundError(`No asset found at key "${key}"`));
        }
        return this.toAsset(resource);
      })
    );
  }

  /** Uploads with `overwrite=false`; `customMetadata` becomes the asset's contextual metadata. */
  createAsset(create: AssetCreate): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        const problem = create.customMetadata && contextProblem(create.customMetadata);
        if (problem) {
          return yield* Effect.fail(
            new InvalidData(`Cloudinary can't store the custom metadata of "${create.key}": ${problem}`),
          );
        }
        const uploaded = yield* liftResult(
          this.dataSource.upload(create.key, create.content, create.mimeType, {
            overwrite: false,
            resourceType: this.resourceType,
            context: create.customMetadata,
          }),
        );
        return this.toAsset(uploaded);
      })
    );
  }

  /**
   * Replaces the asset's contextual metadata with `customMetadata`. Cloudinary
   * keeps no MIME type or `Cache-Control` of an asset, so an update asking for
   * either fails with `BadRequestError` and sends nothing.
   *
   * Cloudinary doesn't document whether its `context` `add` command keeps
   * keys it isn't given, so the update clears the context (`remove_all`),
   * then adds `customMetadata`, and reads the asset back: the result is
   * `customMetadata` either way, and a read-back that differs fails with
   * `InternalError`. The two commands are separate requests: if the second
   * fails, the asset is left without contextual metadata, and running the
   * update again completes it.
   */
  updateAsset(update: AssetUpdate): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        const unsupported = [
          ...(update.mimeType === undefined ? [] : ['mimeType']),
          ...(update.cacheControl === undefined ? [] : ['cacheControl']),
        ];
        if (unsupported.length > 0) {
          return yield* Effect.fail(
            new BadRequestError(
              `Cloudinary keeps no ${unsupported.join(' or ')} for an asset ("${update.key}"); `
                + 'only customMetadata can be updated',
            ),
          );
        }
        const wanted = update.customMetadata;
        const problem = wanted && contextProblem(wanted);
        if (problem) {
          return yield* Effect.fail(
            new InvalidData(`Cloudinary can't store the custom metadata of "${update.key}": ${problem}`),
          );
        }
        const current = yield* liftResult(this.dataSource.getResource(update.key, this.resourceType));
        if (!current) return yield* Effect.fail(new NotFoundError(`No asset found at key "${update.key}"`));
        if (wanted === undefined) return this.toAsset(current);

        const missing = new NotFoundError(`No asset found at key "${update.key}"`);
        const cleared = yield* liftResult(this.dataSource.removeAllContext(update.key, this.resourceType));
        if (!cleared.includes(update.key)) return yield* Effect.fail(missing);
        if (Object.keys(wanted).length > 0) {
          const added = yield* liftResult(this.dataSource.addContext(update.key, wanted, this.resourceType));
          if (!added.includes(update.key)) return yield* Effect.fail(missing);
        }

        const after = yield* liftResult(this.dataSource.getResource(update.key, this.resourceType));
        if (!after) return yield* Effect.fail(missing);
        if (!sameRecord(after.context?.custom ?? {}, wanted)) {
          return yield* Effect.fail(
            new InternalError(
              `Cloudinary stored contextual metadata for "${update.key}" that differs from the update`,
            ),
          );
        }
        return this.toAsset(after);
      })
    );
  }

  deleteAsset(key: string): ContentiaTask.ContentiaTask<void> {
    return ContentiaTask.make<void>(() =>
      Effect.gen({ self: this }, function*() {
        const deleted = yield* liftResult(this.dataSource.deleteResources([key], this.resourceType));
        const verdict = deleted[key];
        if (verdict !== 'deleted' && verdict !== 'not_found') {
          return yield* Effect.fail(
            new InternalError(`Cloudinary did not confirm delete of "${key}" (answered ${verdict ?? 'nothing'})`),
          );
        }
      })
    );
  }

  /**
   * Deletes in requests of up to 100 public ids, Cloudinary's limit. A failed
   * request skips its keys with one recoverable error; a key Cloudinary
   * reports `not_found` is skipped with a `NotFoundError`, and any other
   * verdict with an `InternalError`.
   */
  deleteAssets(keys: readonly string[]): ContentiaStream.ContentiaStream<string, DeleteAssetsDone> {
    return ContentiaStream.make<string, DeleteAssetsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (let start = 0; start < keys.length; start += CLOUDINARY_DELETE_LIMIT) {
          const batch = keys.slice(start, start + CLOUDINARY_DELETE_LIMIT);
          const deleted = yield* Effect.result(
            liftResult(this.dataSource.deleteResources(batch, this.resourceType)),
          );
          if (Result.isFailure(deleted)) {
            yield* emit.recoverableError(deleted.failure);
            skipped += batch.length;
            continue;
          }
          for (const key of batch) {
            const verdict = deleted.success[key];
            if (verdict === 'deleted') {
              yield* emit.data(key);
              removed += 1;
              continue;
            }
            yield* emit.recoverableError(
              verdict === 'not_found'
                ? new NotFoundError(`Cloudinary asset "${key}" was not found`)
                : new InternalError(`Cloudinary did not confirm delete of "${key}" (answered ${verdict ?? 'nothing'})`),
            );
            skipped += 1;
          }
        }
        return { removed, skipped };
      })
    );
  }

  // -----------------------------------------------------------------------
  // Resource / listing operations
  // -----------------------------------------------------------------------

  getResource(
    key: string,
    _options?: GetResourceOptions,
  ): ContentiaTask.ContentiaTask<ReadonlyArray<Resource>> {
    return ContentiaTask.make<ReadonlyArray<Resource>>(emit =>
      Effect.gen({ self: this }, function*() {
        // Try as an asset first. A failed lookup propagates; only a missing asset falls through to folders.
        const asset = yield* liftResult(this.dataSource.getResource(key, this.resourceType));
        if (asset) return [this.toAsset(asset)] as ReadonlyArray<Resource>;
        const folder = yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return [folder] as ReadonlyArray<Resource>;
      })
    );
  }

  listResources(
    folderKey: string,
    options: ListResourcesOptions,
  ): ContentiaStream.ContentiaStream<Resource, ListResourcesDone> {
    return ContentiaStream.make<Resource, ListResourcesDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const filterError = validateListFilters(options.filters, undefined);
        if (filterError) return yield* Effect.fail(filterError);
        const trimmed = trimSlashes(folderKey);

        const folders = yield* Effect.result(liftResult(this.dataSource.listFolders(trimmed)));
        if (Result.isFailure(folders)) {
          if (folders.failure instanceof NotFoundError) {
            yield* emit.recoverableError(folders.failure);
            return { total: 0 } satisfies ContentiaDone;
          }
          return yield* Effect.fail(folders.failure);
        }

        // Cloudinary's prefix is a plain string match, so list under `folder/`
        // (not `folder`, which also matches `folder-2/…`) and keep only direct
        // children: ids with no further `/`.
        const prefix = trimmed === '' ? '' : `${trimmed}/`;
        const assets = yield* liftResult(this.dataSource.listResources(prefix, this.resourceType));
        const directAssets = assets.filter(resource =>
          resource.public_id.startsWith(prefix) && !resource.public_id.slice(prefix.length).includes('/')
        );

        const folderResources: Folder[] = folders.success.map(f => ({
          type: 'folder',
          key: f.path,
        }));
        const assetResources: Asset[] = directAssets.map(r => this.toAsset(r));

        const summaries: Resource[] = [...folderResources, ...assetResources];
        summaries.sort((a, b) => naturalCompare(keyOf(a), keyOf(b)));

        const sliced = applyPagination(summaries, options.pagination);
        if (sliced.length > 0) yield* emit.dataMany(sliced);
        return { total: summaries.length } satisfies ContentiaDone;
      })
    );
  }

  // -----------------------------------------------------------------------
  // URL / variation / metadata streams
  // -----------------------------------------------------------------------

  getUrls(assets: Asset[]): ContentiaStream.ContentiaStream<AssetUrl, ContentiaDone> {
    return ContentiaStream.make<AssetUrl, ContentiaDone>(emit =>
      Effect.gen({ self: this }, function*() {
        for (const asset of assets) {
          const publicId = fieldOf<string>(asset, 'publicId');
          const version = fieldOf<number>(asset, 'version');
          const format = fieldOf<string>(asset, 'format');
          if (!publicId || version === undefined || !format) {
            yield* emit.recoverableError(
              new NotFoundError(`Asset "${asset.key}" is missing publicId/version/format`),
            );
            continue;
          }
          yield* emit.data({
            key: asset.key,
            url: this.deliveryUrl({ publicId, version, format }),
          });
        }
        return { total: assets.length } satisfies ContentiaDone;
      })
    );
  }

  getVariations(assets: Asset[]): ContentiaStream.ContentiaStream<AssetVariations, ContentiaDone> {
    return ContentiaStream.make<AssetVariations, ContentiaDone>(emit =>
      Effect.gen({ self: this }, function*() {
        for (const asset of assets) {
          const publicId = fieldOf<string>(asset, 'publicId');
          const version = fieldOf<number>(asset, 'version');
          const format = fieldOf<string>(asset, 'format');
          if (!publicId || version === undefined || !format) {
            yield* emit.recoverableError(
              new NotFoundError(`Asset "${asset.key}" is missing publicId/version/format`),
            );
            continue;
          }
          const variations: Record<string, AssetVariations['variations'][string]> = {};
          for (const spec of this.variations) {
            variations[spec.name] = {
              variant: spec.name,
              url: this.deliveryUrl({ publicId, version, format }, spec.transform),
              width: spec.width,
              height: spec.height,
              mimeType: spec.mimeType,
            };
          }
          yield* emit.data({ key: asset.key, variations });
        }
        return { total: assets.length } satisfies ContentiaDone;
      })
    );
  }

  getMetadata(assets: Asset[]): ContentiaStream.ContentiaStream<AssetMetadata, ContentiaDone> {
    return ContentiaStream.make<AssetMetadata, ContentiaDone>(emit =>
      Effect.gen({ self: this }, function*() {
        for (const asset of assets) {
          const resource = yield* Effect.result(liftResult(this.dataSource.getResource(asset.key, this.resourceType)));
          if (Result.isFailure(resource)) {
            yield* emit.recoverableError(resource.failure);
            continue;
          }
          if (!resource.success) {
            yield* emit.recoverableError(new NotFoundError(`Asset "${asset.key}" not found`));
            continue;
          }
          yield* emit.data(this.toMetadata(resource.success));
        }
        return { total: assets.length } satisfies ContentiaDone;
      })
    );
  }

  // -----------------------------------------------------------------------
  // Folder operations
  // -----------------------------------------------------------------------

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const trimmed = trimSlashes(key);
        if (trimmed === '') return { type: 'folder', key: '' } satisfies Folder;
        // GET /folders/{path} 404s when the folder doesn't exist — use it as the probe.
        yield* liftResult(this.dataSource.listFolders(trimmed));
        return { type: 'folder', key: trimmed } satisfies Folder;
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        yield* liftResult(this.dataSource.createFolder(trimSlashes(folderCreate.key)));
        return { type: 'folder', key: trimSlashes(folderCreate.key) } satisfies Folder;
      })
    );
  }

  deleteFolder(key: string, _recursive?: boolean): ContentiaTask.ContentiaTask<void> {
    return ContentiaTask.make<void>(() =>
      Effect.gen({ self: this }, function*() {
        // Cloudinary refuses non-empty folders with a 409 (Conflict). We surface
        // that as the upstream error rather than silently recursing — bulk-delete
        // assets first if you really want a recursive purge.
        yield* liftResult(this.dataSource.deleteFolder(trimSlashes(key)));
      })
    );
  }
}

/** Read the key off either an Asset or a Folder for sorting. */
const keyOf = (r: Resource): string => r.key;
