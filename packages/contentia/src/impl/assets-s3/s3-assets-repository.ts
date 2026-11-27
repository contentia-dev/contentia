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
  AuthenticationError,
  ConflictError,
  type ContentiaDone,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from 'contentia/core';
import { applyPagination, type Folder, type FolderCreate, naturalCompare, pathCombine } from 'contentia/storage';

import type { S3ClientLike, S3ListObjectsV2Output } from '../storage-s3/infrastructure/datasources/s3-client.js';
import type {
  S3AssetHeadObjectOutput,
  S3AssetPutObjectOutput,
  S3AssetsCommands,
  S3AssetServerSideEncryption,
  S3AssetStorageClass,
} from './s3-assets-client.js';

/** What a URL builder gets: the full S3 object key (prefix included), the bucket and the prefix. */
export interface S3AssetUrlInput {
  /** The object's S3 key, `keyPrefix` included. */
  readonly key: string;
  readonly bucket: string;
  /** The configured `keyPrefix` without surrounding slashes, or `''`. */
  readonly keyPrefix: string;
}

/**
 * Declarative spec for one variation URL. The repository hands you the
 * resolved S3 object key (prefix included); you return the deliverable URL.
 */
export interface S3AssetVariationSpec {
  readonly name: string;
  /** Build the delivery URL for this variant. */
  readonly url: (input: S3AssetUrlInput) => string;
  readonly width?: number;
  readonly height?: number;
  readonly mimeType?: string;
}

export interface S3AssetsRepositoryOptions {
  /** An `S3Client` from `@aws-sdk/client-s3` (or anything with the same `send`). */
  readonly client: S3ClientLike;
  /** The bucket to read from and write to. */
  readonly bucket: string;
  /** The command classes from `@aws-sdk/client-s3`. */
  readonly commands: S3AssetsCommands;
  /**
   * Scope every key under this prefix, e.g. `'assets'` stores `photos/hero`
   * as `assets/photos/hero`. Leading/trailing slashes are normalised.
   */
  readonly keyPrefix?: string;
  /**
   * Builds the `getUrls` result for the original asset. Defaults to
   * {@link defaultS3AssetUrl} which produces `https://<bucket>.s3.amazonaws.com/<key>`.
   * Set this to a CloudFront / Lambda@Edge / custom CDN URL builder.
   */
  readonly urlFor?: (input: S3AssetUrlInput) => string;
  /** Variation specs — typically a fixed set of resize templates. Defaults to `[]`. */
  readonly variations?: ReadonlyArray<S3AssetVariationSpec>;
  /**
   * Optional list of MIME types accepted by `createAsset` and `updateAsset`.
   * When present, anything outside the list is rejected upfront with
   * `ForbiddenError` before anything is written.
   */
  readonly allowedMimeTypes?: ReadonlyArray<string>;
}

/** Percent-encodes each segment of an object key, keeping the `/` separators. */
const encodeKey = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

/**
 * Default URL builder: the standard virtual-hosted-style S3 URL, with each
 * key segment percent-encoded.
 */
export const defaultS3AssetUrl = (input: S3AssetUrlInput): string =>
  `https://${input.bucket}.s3.amazonaws.com/${encodeKey(input.key)}`;

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

/** Recognise S3 "not found" across statusCode / Code shapes. */
const isNotFound = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { name?: string, Code?: string, $metadata?: { httpStatusCode?: number } };
  if (e.name === 'NoSuchKey' || e.name === 'NotFound') return true;
  if (e.Code === 'NoSuchKey' || e.Code === 'NotFound') return true;
  return e.$metadata?.httpStatusCode === 404;
};

const mapS3Error = (error: unknown, context: string): ContentiaError => {
  if (isNotFound(error)) return new NotFoundError(`S3 object not found: ${context}`, { cause: error });
  if (typeof error === 'object' && error !== null) {
    const e = error as { $metadata?: { httpStatusCode?: number } };
    const status = e.$metadata?.httpStatusCode;
    if (status === 401) return new AuthenticationError(`S3 authentication failed for ${context}`, { cause: error });
    if (status === 403) return new ForbiddenError(`S3 access denied for ${context}`, { cause: error });
    if (status === 412) {
      return new ConflictError(`S3 object changed while it was being updated: ${context}`, { cause: error });
    }
    if (status === 429) return new TooManyRequestsError(`S3 throttled request for ${context}`, { cause: error });
    if (status !== undefined && status >= 500) {
      return new ServiceUnavailableError(`S3 returned HTTP ${status} for ${context}`, { cause: error });
    }
  }
  return new InternalError(`S3 operation failed for ${context}`, { cause: error });
};

/** What `HeadObject` says about an asset. */
interface HeadedAsset {
  readonly size: number;
  readonly etag?: string;
  readonly contentType?: string;
  readonly lastModified?: Date;
  readonly customMetadata: Record<string, string>;
  /** Every header `HeadObject` returned, for carrying them through a `CopyObject`. */
  readonly headers: S3AssetHeadObjectOutput;
}

/**
 * Best-effort filename → MIME-type → extension hint. Used only to derive a
 * `format` field on the asset's content object when the upload didn't carry
 * an explicit one.
 */
const extensionFromMime = (mime: string): string | undefined => {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'application/pdf': 'pdf',
  };
  return map[mime];
};

/**
 * An {@link AssetsRepository} backed by Amazon S3 (or any S3-API-compatible
 * store). This is the **second contract** layered on the same S3 client used
 * by `contentia/storage/s3` — same bucket, same auth, same key model.
 *
 * The interesting design choice: **variations are pure URL transforms**. S3
 * doesn't process images; you pair this repository with CloudFront +
 * Lambda@Edge / Cloudflare Image Resizing / Imgix / your own resize worker.
 * Each {@link S3AssetVariationSpec} owns the function that produces the
 * variant's URL from the asset's key. The default variations list is empty,
 * because variants only make sense once you've named your CDN.
 *
 * Same per-bucket / per-prefix model as the storage repo:
 *
 * - One asset = one S3 object.
 * - Folders are virtual prefixes; an empty folder is materialized as a
 *   `.keep` placeholder so listings can surface it.
 * - The S3 ETag is exposed as `content.etag` on the returned `Asset` entity.
 *   When you call `getMetadata()`, the same value surfaces as `metadata.hash`
 *   with `metadata.hashAlgorithm === 'etag'` on the `AssetMetadata` result.
 *
 * Pair this with `contentia/storage/s3` on the same bucket — they
 * don't conflict because the assets repository writes under different keys
 * (typically `assets/<key>` via `keyPrefix`).
 */
export class S3AssetsRepository extends AssetsRepository {
  private readonly client: S3ClientLike;
  private readonly bucket: string;
  private readonly commands: S3AssetsCommands;
  private readonly keyPrefix: string;
  private readonly urlFor: (input: S3AssetUrlInput) => string;
  private readonly variations: ReadonlyArray<S3AssetVariationSpec>;
  private readonly allowedMimeTypes: ReadonlySet<string> | null;

  constructor(options: S3AssetsRepositoryOptions) {
    super();
    this.client = options.client;
    this.bucket = options.bucket;
    this.commands = options.commands;
    this.keyPrefix = trimSlashes(options.keyPrefix ?? '');
    this.urlFor = options.urlFor ?? defaultS3AssetUrl;
    this.variations = options.variations ?? [];
    this.allowedMimeTypes = options.allowedMimeTypes ? new Set(options.allowedMimeTypes) : null;
  }

  // -----------------------------------------------------------------------
  // Path helpers — keep the storage and assets repos using compatible keys.
  // -----------------------------------------------------------------------

  private fullKey(relativeKey: string): string {
    const base = this.keyPrefix;
    const k = trimSlashes(relativeKey);
    return base === '' ? k : k === '' ? base : `${base}/${k}`;
  }

  private relativeKey(fullKey: string): string {
    const base = this.keyPrefix;
    if (base === '') return fullKey;
    if (fullKey === base) return '';
    return fullKey.startsWith(`${base}/`) ? fullKey.slice(base.length + 1) : fullKey;
  }

  // -----------------------------------------------------------------------
  // Asset shape conversion
  // -----------------------------------------------------------------------

  private urlInput(asset: Asset): S3AssetUrlInput {
    return { key: this.fullKey(asset.key), bucket: this.bucket, keyPrefix: this.keyPrefix };
  }

  /** Construct a Contentia `Asset` from the headers we hold on a created/fetched object. */
  private buildAsset(
    relativeKey: string,
    props: {
      size: number,
      etag?: string,
      contentType?: string,
      lastModified?: Date,
      filename?: string,
      customMetadata?: Record<string, string>,
    },
  ): Asset {
    const format = props.contentType ? extensionFromMime(props.contentType) : undefined;
    return {
      type: 'asset',
      key: trimSlashes(relativeKey),
      createdAt: props.lastModified?.toISOString(),
      updatedAt: props.lastModified?.toISOString(),
      content: {
        size: props.size,
        etag: props.etag,
        mimeType: props.contentType,
        filename: props.filename,
        format,
        customMetadata: props.customMetadata,
      },
    };
  }

  private assetFromHead(relativeKey: string, head: HeadedAsset): Asset {
    return this.buildAsset(relativeKey, {
      size: head.size,
      etag: head.etag,
      contentType: head.contentType,
      lastModified: head.lastModified,
      filename: head.customMetadata['filename'],
      customMetadata: head.customMetadata,
    });
  }

  /** `HeadObject` on the asset: `null` when it doesn't exist, a mapped error when the request fails. */
  private async headAsset(relativeKey: string): Promise<ContentiaResult<HeadedAsset | null>> {
    try {
      const out = (await this.client.send(
        new this.commands.HeadObjectCommand({ Bucket: this.bucket, Key: this.fullKey(relativeKey) }),
      )) as S3AssetHeadObjectOutput;
      return Result.succeed({
        size: out.ContentLength ?? 0,
        etag: out.ETag,
        contentType: out.ContentType,
        lastModified: out.LastModified,
        customMetadata: out.Metadata ?? {},
        headers: out,
      });
    } catch (error) {
      if (isNotFound(error)) return Result.succeed(null);
      return Result.fail(mapS3Error(error, relativeKey));
    }
  }

  // -----------------------------------------------------------------------
  // AssetsRepository implementation
  // -----------------------------------------------------------------------

  getCapabilities(): ContentiaTask.ContentiaTask<AssetsCapabilities> {
    return ContentiaTask.succeed<AssetsCapabilities>({
      compatibilityDate: AssetsCompatibilityDate.make('2026-05-20'),
      pagination: {
        supported: true,
        description: 'In-memory slicing over `ListObjectsV2`; cursor pagination is not exposed.',
        styles: { offset: true, page: true, cursor: false },
      },
      versionTracking: {
        supported: false,
        description: 'S3 ETags are exposed as `content.etag`, not as version tokens: for multipart uploads and '
          + 'SSE-KMS / SSE-C objects an ETag can change without the content changing.',
      },
      changes: {
        supported: false,
        description: 'S3 offers no pull-based change feed; getSyncToken/listChanges are not implemented.',
      },
    });
  }

  getAsset(key: string, _options?: GetResourceOptions): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        const head = yield* liftResult(this.headAsset(key));
        if (!head) return yield* Effect.fail(new NotFoundError(`No asset found at key "${key}"`));
        return this.assetFromHead(key, head);
      })
    );
  }

  createAsset(create: AssetCreate): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        if (this.allowedMimeTypes && !this.allowedMimeTypes.has(create.mimeType)) {
          return yield* Effect.fail(new ForbiddenError(`Disallowed MIME type "${create.mimeType}"`));
        }

        const metadata: Record<string, string> = { ...(create.customMetadata ?? {}) };
        if (create.filename) metadata['filename'] = create.filename;

        const fullKey = this.fullKey(create.key);
        // Effect.tryPromise turns SDK rejections into proper Effect failures.
        // Plain Effect.promise treats them as defects, which deadlocks the
        // outer Channel — surface mapped ContentiaErrors instead.
        const result = yield* Effect.tryPromise({
          try: async () =>
            (await this.client.send(
              new this.commands.PutObjectCommand({
                Bucket: this.bucket,
                Key: fullKey,
                // The SDK takes Uint8Array and streams; an ArrayBuffer is viewed as bytes.
                Body: create.content instanceof ArrayBuffer ? new Uint8Array(create.content) : create.content,
                ContentType: create.mimeType,
                CacheControl: create.cacheControl,
                Metadata: metadata,
              }),
            )) as S3AssetPutObjectOutput,
          catch: error => mapS3Error(error, create.key),
        });
        // Refresh metadata via HeadObject so size/lastModified are accurate.
        const head = yield* liftResult(this.headAsset(create.key));
        if (!head) {
          return yield* Effect.fail(new InternalError(`Asset disappeared immediately after upload: ${create.key}`));
        }
        return this.buildAsset(create.key, {
          size: head.size,
          etag: head.etag ?? result.ETag,
          contentType: head.contentType ?? create.mimeType,
          lastModified: head.lastModified,
          filename: create.filename,
          customMetadata: head.customMetadata,
        });
      })
    );
  }

  /**
   * Rewrites the asset's headers by copying the object onto itself with
   * `MetadataDirective: 'REPLACE'`. A replace keeps only the headers it is
   * given, so every header `HeadObject` returned is sent back, with
   * `mimeType`, `cacheControl` and `customMetadata` (which replaces the
   * existing custom metadata; the stored `filename` is kept) applied on top.
   * The copy is conditional on the ETag that was read, so a write in between
   * fails with `ConflictError` instead of being overwritten.
   */
  updateAsset(update: AssetUpdate): ContentiaTask.ContentiaTask<Asset> {
    return ContentiaTask.make<Asset>(() =>
      Effect.gen({ self: this }, function*() {
        if (update.mimeType !== undefined && this.allowedMimeTypes && !this.allowedMimeTypes.has(update.mimeType)) {
          return yield* Effect.fail(new ForbiddenError(`Disallowed MIME type "${update.mimeType}"`));
        }
        const head = yield* liftResult(this.headAsset(update.key));
        if (!head) return yield* Effect.fail(new NotFoundError(`No asset found at key "${update.key}"`));
        const changes = update.mimeType !== undefined || update.cacheControl !== undefined
          || update.customMetadata !== undefined;
        if (!changes) return this.assetFromHead(update.key, head);

        const metadata: Record<string, string> = { ...(update.customMetadata ?? head.customMetadata) };
        const filename = head.customMetadata['filename'];
        if (filename !== undefined) metadata['filename'] = filename;
        const fullKey = this.fullKey(update.key);
        const headers = head.headers;
        yield* Effect.tryPromise({
          try: async () =>
            this.client.send(
              new this.commands.CopyObjectCommand({
                Bucket: this.bucket,
                Key: fullKey,
                CopySource: `${this.bucket}/${encodeKey(fullKey)}`,
                CopySourceIfMatch: head.etag,
                MetadataDirective: 'REPLACE',
                ContentType: update.mimeType ?? headers.ContentType,
                CacheControl: update.cacheControl ?? headers.CacheControl,
                ContentDisposition: headers.ContentDisposition,
                ContentEncoding: headers.ContentEncoding,
                ContentLanguage: headers.ContentLanguage,
                Expires: headers.Expires,
                Metadata: metadata,
                // Passed through as read: S3 knows more values than the SDK-compatible unions list.
                StorageClass: headers.StorageClass as S3AssetStorageClass | undefined,
                ServerSideEncryption: headers.ServerSideEncryption as S3AssetServerSideEncryption | undefined,
                SSEKMSKeyId: headers.SSEKMSKeyId,
                BucketKeyEnabled: headers.BucketKeyEnabled,
                WebsiteRedirectLocation: headers.WebsiteRedirectLocation,
              }),
            ),
          catch: error => mapS3Error(error, update.key),
        });
        const updated = yield* liftResult(this.headAsset(update.key));
        if (!updated) return yield* Effect.fail(new NotFoundError(`No asset found at key "${update.key}"`));
        return this.assetFromHead(update.key, updated);
      })
    );
  }

  deleteAsset(key: string): ContentiaTask.ContentiaTask<void> {
    return ContentiaTask.make<void>(() =>
      Effect.gen({ self: this }, function*() {
        yield* Effect.tryPromise({
          try: async () =>
            this.client.send(
              new this.commands.DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
            ),
          catch: error => mapS3Error(error, key),
        });
      })
    );
  }

  /**
   * Deletes each key that exists. `DeleteObject` succeeds for a missing key,
   * so each key is checked with `HeadObject` first: a missing key is skipped
   * with a `NotFoundError`, and a failed check skips the key with its error.
   */
  deleteAssets(keys: readonly string[]): ContentiaStream.ContentiaStream<string, DeleteAssetsDone> {
    return ContentiaStream.make<string, DeleteAssetsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          const result = yield* Effect.result(Effect.gen({ self: this }, function*() {
            const head = yield* liftResult(this.headAsset(key));
            if (!head) return yield* Effect.fail(new NotFoundError(`No asset found at key "${key}"`));
            yield* Effect.tryPromise({
              try: async () =>
                this.client.send(
                  new this.commands.DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
                ),
              catch: error => mapS3Error(error, key),
            });
          }));
          if (Result.isFailure(result)) {
            yield* emit.recoverableError(result.failure);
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

  // -----------------------------------------------------------------------
  // URL + variation + metadata streams
  // -----------------------------------------------------------------------

  getUrls(assets: Asset[]): ContentiaStream.ContentiaStream<AssetUrl, ContentiaDone> {
    return ContentiaStream.make<AssetUrl, ContentiaDone>(emit =>
      Effect.gen({ self: this }, function*() {
        for (const asset of assets) {
          const url = this.urlFor(this.urlInput(asset));
          yield* emit.data({ key: asset.key, url });
        }
        return { total: assets.length } satisfies ContentiaDone;
      })
    );
  }

  getVariations(assets: Asset[]): ContentiaStream.ContentiaStream<AssetVariations, ContentiaDone> {
    return ContentiaStream.make<AssetVariations, ContentiaDone>(emit =>
      Effect.gen({ self: this }, function*() {
        for (const asset of assets) {
          const variations: Record<string, AssetVariations['variations'][string]> = {};
          for (const spec of this.variations) {
            variations[spec.name] = {
              variant: spec.name,
              url: spec.url(this.urlInput(asset)),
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
          const head = yield* Effect.result(liftResult(this.headAsset(asset.key)));
          if (Result.isFailure(head)) {
            yield* emit.recoverableError(head.failure);
            continue;
          }
          if (!head.success) {
            yield* emit.recoverableError(new NotFoundError(`Asset "${asset.key}" not found`));
            continue;
          }
          // S3 doesn't intrinsically know image dimensions; surface user-metadata
          // width/height hints when callers attached them at upload time.
          const widthHint = head.success.customMetadata['width'];
          const heightHint = head.success.customMetadata['height'];
          const isImage = head.success.contentType?.startsWith('image/');
          const baseMime = head.success.contentType ?? 'application/octet-stream';
          const metadata = isImage && widthHint && heightHint
            ? {
              kind: 'image' as const,
              size: head.success.size,
              mimeType: baseMime,
              hash: head.success.etag,
              hashAlgorithm: head.success.etag ? 'etag' : undefined,
              width: Number(widthHint),
              height: Number(heightHint),
            }
            : {
              kind: 'binary' as const,
              size: head.success.size,
              mimeType: baseMime,
              hash: head.success.etag,
              hashAlgorithm: head.success.etag ? 'etag' : undefined,
            };
          yield* emit.data({ key: asset.key, metadata: metadata as AssetMetadata['metadata'] });
        }
        return { total: assets.length } satisfies ContentiaDone;
      })
    );
  }

  // -----------------------------------------------------------------------
  // Resource / folder operations — flat object store with virtual folders.
  // -----------------------------------------------------------------------

  getResource(key: string, _options?: GetResourceOptions): ContentiaTask.ContentiaTask<ReadonlyArray<Resource>> {
    return ContentiaTask.make<ReadonlyArray<Resource>>(emit =>
      Effect.gen({ self: this }, function*() {
        // A failed check propagates; only a missing object falls through to the folder lookup.
        const head = yield* liftResult(this.headAsset(key));
        if (head) return [this.assetFromHead(key, head)] as ReadonlyArray<Resource>;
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
        const prefix = this.fullKey(folderKey);
        const searchPrefix = prefix === '' ? '' : `${prefix}/`;
        const entries: Resource[] = [];
        let continuationToken: string | undefined;
        do {
          const out = yield* Effect.tryPromise({
            try: async () =>
              (await this.client.send(
                new this.commands.ListObjectsV2Command({
                  Bucket: this.bucket,
                  Prefix: searchPrefix,
                  Delimiter: '/',
                  ContinuationToken: continuationToken,
                }),
              )) as S3ListObjectsV2Output,
            catch: error => mapS3Error(error, folderKey || '<root>'),
          });
          for (const object of out.Contents ?? []) {
            if (!object.Key) continue;
            if (object.Key.endsWith('/.keep') || object.Key === `${searchPrefix}.keep`) continue;
            entries.push(
              {
                type: 'asset',
                key: this.relativeKey(object.Key),
                content: {
                  size: object.Size ?? 0,
                  etag: object.ETag,
                },
              } satisfies Asset,
            );
          }
          for (const common of out.CommonPrefixes ?? []) {
            if (!common.Prefix) continue;
            entries.push(
              {
                type: 'folder',
                key: this.relativeKey(common.Prefix.replace(/\/+$/, '')),
              } satisfies Folder,
            );
          }
          continuationToken = out.IsTruncated ? out.NextContinuationToken : undefined;
        } while (continuationToken);

        entries.sort((a, b) => naturalCompare(a.key, b.key));
        const sliced = applyPagination(entries, options.pagination);
        if (sliced.length > 0) yield* emit.dataMany(sliced);
        return { total: entries.length } satisfies ContentiaDone;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const prefix = this.fullKey(key);
        const search = prefix === '' ? '' : `${prefix}/`;
        const out = yield* Effect.tryPromise({
          try: async () =>
            (await this.client.send(
              new this.commands.ListObjectsV2Command({ Bucket: this.bucket, Prefix: search, MaxKeys: 1 }),
            )) as S3ListObjectsV2Output,
          catch: error => mapS3Error(error, key || '<root>'),
        });
        const empty = (out.Contents?.length ?? 0) === 0 && (out.CommonPrefixes?.length ?? 0) === 0;
        if (empty) {
          return yield* Effect.fail(new NotFoundError(`No folder found at key "${key}"`));
        }
        return { type: 'folder', key: trimSlashes(key) } satisfies Folder;
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        // S3 has no real folder concept — drop a `.keep` so the prefix shows up
        // in listings.
        const keepKey = this.fullKey(pathCombine(folderCreate.key, '.keep'));
        yield* Effect.tryPromise({
          try: async () =>
            this.client.send(
              new this.commands.PutObjectCommand({ Bucket: this.bucket, Key: keepKey, Body: '' }),
            ),
          catch: error => mapS3Error(error, folderCreate.key),
        });
        return { type: 'folder', key: trimSlashes(folderCreate.key) } satisfies Folder;
      })
    );
  }

  deleteFolder(key: string, recursive?: boolean): ContentiaTask.ContentiaTask<void> {
    return ContentiaTask.make<void>(() =>
      Effect.gen({ self: this }, function*() {
        const prefix = this.fullKey(key);
        const search = prefix === '' ? '' : `${prefix}/`;
        // Every key under the prefix, across all ListObjectsV2 pages (1000 keys each).
        const keys: string[] = [];
        let continuationToken: string | undefined;
        do {
          const page = yield* Effect.tryPromise({
            try: async () =>
              (await this.client.send(
                new this.commands.ListObjectsV2Command({
                  Bucket: this.bucket,
                  Prefix: search,
                  ContinuationToken: continuationToken,
                }),
              )) as S3ListObjectsV2Output,
            catch: error => mapS3Error(error, key),
          });
          for (const object of page.Contents ?? []) if (object.Key) keys.push(object.Key);
          continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (continuationToken);
        // If anything besides `.keep` markers is in there and this isn't recursive, refuse.
        const hasReal = keys.some(k => !k.endsWith('/.keep'));
        if (hasReal && !recursive) {
          return yield* Effect.fail(new ForbiddenError(`Refusing to delete non-empty folder "${key}"`));
        }
        // Delete all objects under the prefix (and the `.keep`).
        for (const objectKey of keys) {
          yield* Effect.tryPromise({
            try: async () =>
              this.client.send(new this.commands.DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey })),
            catch: error => mapS3Error(error, key),
          });
        }
      })
    );
  }
}
