/**
 * The slice of the AWS SDK v3 S3 API that `S3AssetsRepository` uses. It builds
 * on `contentia/storage/s3`'s structural client (`S3ClientLike`,
 * `S3Commands`), widening only what assets need: binary bodies, the
 * `Cache-Control` header, and `ContentType` on `HeadObject`. As there, callers
 * pass in the real `S3Client` and command classes, and `contentia` never
 * imports `@aws-sdk/client-s3` itself.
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

export interface S3AssetHeadObjectOutput extends S3HeadObjectOutput {
  ContentType?: string;
}

/**
 * The command classes from `@aws-sdk/client-s3` that `S3AssetsRepository`
 * sends. The SDK's classes accept every input above, so the commands object
 * you pass to `S3StorageRepository` works here too.
 */
export interface S3AssetsCommands
  extends Pick<S3Commands, 'HeadObjectCommand' | 'DeleteObjectCommand' | 'ListObjectsV2Command'>
{
  PutObjectCommand: new(input: S3AssetPutObjectInput) => object;
}
