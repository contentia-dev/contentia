/**
 * The slice of the AWS SDK v3 S3 API that `S3AssetsRepository` uses. It builds
 * on `contentia/storage/s3`'s structural client (`S3ClientLike`,
 * `S3Commands`), widening only what assets need: binary bodies, the
 * `Cache-Control` header, the object's headers on `HeadObject`, and
 * `CopyObject` for metadata updates. As there, callers pass in the real
 * `S3Client` and command classes, and `contentia` never imports
 * `@aws-sdk/client-s3` itself.
 */

import type {
  S3Commands,
  S3HeadObjectOutput,
  S3PutObjectInput,
} from '../storage-s3/infrastructure/datasources/s3-client.js';

/** `PutObject` input for an asset upload: a binary body plus caching headers. */
export interface S3AssetPutObjectInput extends Omit<S3PutObjectInput, 'Body'> {
  Body: string | Uint8Array | ReadableStream<Uint8Array>;
  CacheControl?: string;
}

export interface S3AssetPutObjectOutput {
  ETag?: string;
}

/**
 * `HeadObject` output: the object's headers. A metadata update rewrites the
 * object with `CopyObject`, which drops every header it isn't given, so the
 * repository reads them all here and passes them back.
 */
export interface S3AssetHeadObjectOutput extends S3HeadObjectOutput {
  ContentType?: string;
  CacheControl?: string;
  ContentDisposition?: string;
  ContentEncoding?: string;
  ContentLanguage?: string;
  Expires?: Date;
  /** Absent for `STANDARD`. */
  StorageClass?: string;
  ServerSideEncryption?: string;
  SSEKMSKeyId?: string;
  BucketKeyEnabled?: boolean;
  WebsiteRedirectLocation?: string;
}

/**
 * Storage classes for a copy. The AWS SDK types the field as a union of the
 * values its release knows, so a plain `string` doesn't fit and a newer value
 * would not fit an older SDK. This lists the long-standing ones; at runtime
 * the repository passes through whatever `HeadObject` returned.
 */
export type S3AssetStorageClass =
  | 'STANDARD'
  | 'REDUCED_REDUNDANCY'
  | 'STANDARD_IA'
  | 'ONEZONE_IA'
  | 'INTELLIGENT_TIERING'
  | 'GLACIER'
  | 'DEEP_ARCHIVE';

/** Server-side encryption S3 accepts on a copy; see {@link S3AssetStorageClass} for why it is narrow. */
export type S3AssetServerSideEncryption = 'AES256' | 'aws:kms';

/**
 * `CopyObject` input for rewriting an object's metadata in place: the object
 * copied onto itself with `MetadataDirective: 'REPLACE'`. `CopySource` is
 * `<bucket>/<key>` with the key URL-encoded.
 */
export interface S3AssetCopyObjectInput {
  Bucket: string;
  Key: string;
  CopySource: string;
  /** Copy only if the source still has this ETag; S3 answers 412 otherwise. */
  CopySourceIfMatch?: string;
  MetadataDirective: 'REPLACE';
  ContentType?: string;
  CacheControl?: string;
  ContentDisposition?: string;
  ContentEncoding?: string;
  ContentLanguage?: string;
  Expires?: Date;
  Metadata?: Record<string, string>;
  StorageClass?: S3AssetStorageClass;
  ServerSideEncryption?: S3AssetServerSideEncryption;
  SSEKMSKeyId?: string;
  BucketKeyEnabled?: boolean;
  WebsiteRedirectLocation?: string;
}

export interface S3AssetCopyObjectOutput {
  CopyObjectResult?: { ETag?: string, LastModified?: Date };
}

/**
 * The command classes from `@aws-sdk/client-s3` that `S3AssetsRepository`
 * sends. The SDK's classes accept every input above. It needs
 * `CopyObjectCommand` on top of what `S3StorageRepository` takes.
 */
export interface S3AssetsCommands
  extends Pick<S3Commands, 'HeadObjectCommand' | 'DeleteObjectCommand' | 'ListObjectsV2Command'>
{
  PutObjectCommand: new(input: S3AssetPutObjectInput) => object;
  CopyObjectCommand: new(input: S3AssetCopyObjectInput) => object;
}
