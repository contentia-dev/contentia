import type { AssetsContractCase } from '../../domain/assets/testing/index.js';
import type { S3HeadObjectOutput } from '../storage-s3/infrastructure/datasources/s3-client.js';
import { InMemoryS3Client, inMemoryS3Commands, type InMemoryS3Object } from '../storage-s3/testing.js';

import type {
  S3AssetCopyObjectInput,
  S3AssetCopyObjectOutput,
  S3AssetHeadObjectOutput,
  S3AssetPutObjectInput,
  S3AssetsCommands,
} from './s3-assets-client.js';
import { S3AssetsRepository } from './s3-assets-repository.js';

/** The headers S3 stores per object on top of what `InMemoryS3Client` keeps. */
export type S3AssetObjectHeaders = Pick<
  S3AssetCopyObjectInput,
  | 'CacheControl'
  | 'ContentDisposition'
  | 'ContentEncoding'
  | 'ContentLanguage'
  | 'Expires'
  | 'StorageClass'
  | 'ServerSideEncryption'
  | 'SSEKMSKeyId'
  | 'BucketKeyEnabled'
  | 'WebsiteRedirectLocation'
>;

/** What the in-memory `PutObjectCommand` takes: the repository's input, plus headers a test can set. */
export type InMemoryS3AssetPutObjectInput = S3AssetPutObjectInput & S3AssetObjectHeaders;

/**
 * Command classes shaped like `@aws-sdk/client-s3`'s, for the in-memory
 * client: storage's `inMemoryS3Commands`, with a `PutObjectCommand` that takes
 * binary bodies and a `CopyObjectCommand`.
 */
export const inMemoryS3AssetsCommands = {
  HeadObjectCommand: inMemoryS3Commands.HeadObjectCommand,
  DeleteObjectCommand: inMemoryS3Commands.DeleteObjectCommand,
  ListObjectsV2Command: inMemoryS3Commands.ListObjectsV2Command,
  PutObjectCommand: class PutObjectCommand {
    constructor(readonly input: InMemoryS3AssetPutObjectInput) {}
  },
  CopyObjectCommand: class CopyObjectCommand {
    constructor(readonly input: S3AssetCopyObjectInput) {}
  },
} satisfies S3AssetsCommands;

/** S3's `Content-Type` for an object stored without one. */
const DEFAULT_CONTENT_TYPE = 'binary/octet-stream';

/** S3's default bucket encryption, applied to every object written without an explicit one. */
const DEFAULT_ENCRYPTION = 'AES256';

/** Characters allowed unencoded in `CopySource`; anything else must be percent-encoded. */
const COPY_SOURCE_CHARS = /^[A-Za-z0-9\-._~!$&'()*,;=:@/%]*$/;

/** An error shaped like the AWS SDK's service exceptions. */
const s3Error = (name: string, status: number, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

const readBytes = async (body: S3AssetPutObjectInput['Body']): Promise<Uint8Array> => {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
};

/**
 * `InMemoryS3Client` holds text bodies; asset bodies are bytes. They are kept
 * as one UTF-16 code unit per byte, so `body.length` (what the base client
 * reports as `ContentLength` and `Size`) is the byte count. {@link bytesOf}
 * turns a stored body back into bytes.
 */
const toByteString = (bytes: Uint8Array): string => {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
};

/** The bytes of an object stored by {@link InMemoryS3AssetsClient}. */
export const bytesOf = (object: InMemoryS3Object): Uint8Array => Uint8Array.from(object.body, c => c.charCodeAt(0));

const contentHeaders = (from: S3AssetObjectHeaders): S3AssetObjectHeaders => ({
  CacheControl: from.CacheControl,
  ContentDisposition: from.ContentDisposition,
  ContentEncoding: from.ContentEncoding,
  ContentLanguage: from.ContentLanguage,
  Expires: from.Expires,
});

const storedHeaders = (from: S3AssetObjectHeaders): S3AssetObjectHeaders => ({
  ...contentHeaders(from),
  StorageClass: from.StorageClass,
  ServerSideEncryption: from.ServerSideEncryption,
  SSEKMSKeyId: from.SSEKMSKeyId,
  BucketKeyEnabled: from.BucketKeyEnabled,
  WebsiteRedirectLocation: from.WebsiteRedirectLocation,
});

/**
 * `contentia/storage/s3`'s `InMemoryS3Client`, extended to what
 * `S3AssetsRepository` sends on top, following S3's documented behaviour:
 *
 * - `PutObject` takes binary bodies (bytes or a stream, read in full) and
 *   stores the object's headers. Without a `ContentType` the object gets
 *   `binary/octet-stream`; without encryption it gets the bucket default
 *   (`AES256`).
 * - `HeadObject` returns those headers. `StorageClass` is omitted for
 *   `STANDARD`, as S3 does.
 * - `CopyObject` needs a URL-encoded `CopySource`, answers `NoSuchKey` (404)
 *   for a missing source and `PreconditionFailed` (412) when
 *   `CopySourceIfMatch` doesn't match. A copy onto itself is refused
 *   (`InvalidRequest`, 400) unless it replaces metadata or changes storage
 *   class, encryption or website redirect. `MetadataDirective: 'REPLACE'`
 *   takes the content headers and user metadata from the request and drops
 *   the rest; the default (`COPY`) keeps the source's. Storage class,
 *   encryption and website redirect are never copied: unset means `STANDARD`,
 *   the bucket default and none. The ETag stays the same unless the copy is
 *   KMS-encrypted, since a single-part ETag is the MD5 of the content.
 *
 * Every other command and its semantics (404s, idempotent deletes, user
 * metadata, `ListObjectsV2` delimiters and paging) are the base client's.
 */
export class InMemoryS3AssetsClient extends InMemoryS3Client {
  /** Headers per stored object; a new write is a new object, so stale headers never carry over. */
  private readonly headers = new WeakMap<InMemoryS3Object, S3AssetObjectHeaders>();

  override async send(command: object): Promise<unknown> {
    if (command instanceof inMemoryS3AssetsCommands.CopyObjectCommand) return this.copy(command);
    if (command instanceof inMemoryS3AssetsCommands.PutObjectCommand) {
      const { Bucket, Key, Body, ContentType, Metadata } = command.input;
      const body = toByteString(await readBytes(Body));
      return this.write(command, { Bucket, Key, Body: body, ContentType, Metadata }, storedHeaders(command.input));
    }
    const out = await super.send(command);
    if (command instanceof inMemoryS3Commands.HeadObjectCommand) {
      const { Bucket, Key } = command.input;
      const object = this.bucket(Bucket).get(Key)!;
      const stored = this.headers.get(object) ?? {};
      const encryption = stored.ServerSideEncryption ?? DEFAULT_ENCRYPTION;
      const head: S3AssetHeadObjectOutput = {
        ...(out as S3HeadObjectOutput),
        ContentType: object.contentType ?? DEFAULT_CONTENT_TYPE,
        ...contentHeaders(stored),
        StorageClass: stored.StorageClass === 'STANDARD' ? undefined : stored.StorageClass,
        ServerSideEncryption: encryption,
        SSEKMSKeyId: encryption.startsWith('aws:kms') ? stored.SSEKMSKeyId : undefined,
        BucketKeyEnabled: encryption.startsWith('aws:kms') ? stored.BucketKeyEnabled : undefined,
        WebsiteRedirectLocation: stored.WebsiteRedirectLocation,
      };
      return head;
    }
    return out;
  }

  /** Store through the base client's `PutObject`, recording `command` (not the re-encoded put) as sent. */
  private async write(
    command: object,
    put: { Bucket: string, Key: string, Body: string, ContentType?: string, Metadata?: Record<string, string> },
    headers: S3AssetObjectHeaders,
  ): Promise<{ ETag?: string }> {
    const stored = new inMemoryS3Commands.PutObjectCommand({
      ...put,
      ContentType: put.ContentType ?? DEFAULT_CONTENT_TYPE,
    });
    const out = (await super.send(stored)) as { ETag?: string };
    this.sent[this.sent.indexOf(stored)] = command;
    this.headers.set(this.bucket(put.Bucket).get(put.Key)!, headers);
    return out;
  }

  private async copy(
    command: InstanceType<typeof inMemoryS3AssetsCommands.CopyObjectCommand>,
  ): Promise<S3AssetCopyObjectOutput> {
    const input = command.input;
    if (!COPY_SOURCE_CHARS.test(input.CopySource)) {
      this.sent.push(command);
      throw s3Error('InvalidArgument', 400, 'Invalid copy source encoding');
    }
    const slash = input.CopySource.indexOf('/');
    let sourceKey: string;
    try {
      sourceKey = decodeURIComponent(input.CopySource.slice(slash + 1));
    } catch {
      this.sent.push(command);
      throw s3Error('InvalidArgument', 400, 'Invalid copy source encoding');
    }
    const sourceBucket = input.CopySource.slice(0, slash);
    const source = slash > 0 ? this.bucket(sourceBucket).get(sourceKey) : undefined;
    if (!source) {
      this.sent.push(command);
      throw s3Error('NoSuchKey', 404, 'The specified key does not exist.');
    }
    if (input.CopySourceIfMatch !== undefined && input.CopySourceIfMatch !== source.etag) {
      this.sent.push(command);
      throw s3Error('PreconditionFailed', 412, 'At least one of the pre-conditions you specified did not hold');
    }
    const replace = (input.MetadataDirective as string | undefined) === 'REPLACE';
    const onto = sourceBucket === input.Bucket && sourceKey === input.Key;
    const changesStorage = input.StorageClass !== undefined || input.ServerSideEncryption !== undefined
      || input.WebsiteRedirectLocation !== undefined;
    if (onto && !replace && !changesStorage) {
      this.sent.push(command);
      throw s3Error(
        'InvalidRequest',
        400,
        "This copy request is illegal because it is trying to copy an object to itself without changing the object's "
          + 'metadata, storage class, website redirect location or encryption attributes.',
      );
    }
    const sourceHeaders = this.headers.get(source) ?? {};
    const headers: S3AssetObjectHeaders = {
      ...contentHeaders(replace ? input : sourceHeaders),
      StorageClass: input.StorageClass,
      ServerSideEncryption: input.ServerSideEncryption,
      SSEKMSKeyId: input.SSEKMSKeyId,
      BucketKeyEnabled: input.BucketKeyEnabled,
      WebsiteRedirectLocation: input.WebsiteRedirectLocation,
    };
    const sourceEtag = source.etag;
    await this.write(command, {
      Bucket: input.Bucket,
      Key: input.Key,
      Body: source.body,
      ContentType: replace ? input.ContentType : source.contentType,
      Metadata: replace ? input.Metadata : source.metadata,
    }, headers);
    const copied = this.bucket(input.Bucket).get(input.Key)!;
    if (!(input.ServerSideEncryption ?? DEFAULT_ENCRYPTION).startsWith('aws:kms')) copied.etag = sourceEtag;
    return { CopyObjectResult: { ETag: copied.etag, LastModified: copied.lastModified } };
  }
}

export const s3AssetsContractCase: AssetsContractCase = {
  name: 'S3AssetsRepository (in-memory S3 client)',
  makeRepo: () =>
    new S3AssetsRepository({
      client: new InMemoryS3AssetsClient(),
      bucket: 'contract',
      commands: inMemoryS3AssetsCommands,
    }),
};
