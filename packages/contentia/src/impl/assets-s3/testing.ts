import type { AssetsContractCase } from '../../domain/assets/testing/index.js';
import type { S3HeadObjectOutput } from '../storage-s3/infrastructure/datasources/s3-client.js';
import { InMemoryS3Client, inMemoryS3Commands, type InMemoryS3Object } from '../storage-s3/testing.js';

import type { S3AssetHeadObjectOutput, S3AssetPutObjectInput, S3AssetsCommands } from './s3-assets-client.js';
import { S3AssetsRepository } from './s3-assets-repository.js';

/**
 * Command classes shaped like `@aws-sdk/client-s3`'s, for the in-memory
 * client: storage's `inMemoryS3Commands`, with a `PutObjectCommand` that takes
 * binary bodies.
 */
export const inMemoryS3AssetsCommands = {
  HeadObjectCommand: inMemoryS3Commands.HeadObjectCommand,
  DeleteObjectCommand: inMemoryS3Commands.DeleteObjectCommand,
  ListObjectsV2Command: inMemoryS3Commands.ListObjectsV2Command,
  PutObjectCommand: class PutObjectCommand {
    constructor(readonly input: S3AssetPutObjectInput) {}
  },
} satisfies S3AssetsCommands;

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

/**
 * `contentia/storage/s3`'s `InMemoryS3Client`, extended to what
 * `S3AssetsRepository` sends on top: binary `PutObject` bodies (bytes or a
 * stream, read in full as S3 does) and `ContentType` on `HeadObject`. Every
 * other command and its semantics (404s, idempotent deletes, user metadata,
 * `ListObjectsV2` delimiters and paging) are the base client's.
 */
export class InMemoryS3AssetsClient extends InMemoryS3Client {
  override async send(command: object): Promise<unknown> {
    if (command instanceof inMemoryS3AssetsCommands.PutObjectCommand) {
      const { Bucket, Key, Body, ContentType, Metadata } = command.input;
      const body = toByteString(await readBytes(Body));
      const stored = new inMemoryS3Commands.PutObjectCommand({ Bucket, Key, Body: body, ContentType, Metadata });
      const out = await super.send(stored);
      // Record the caller's command (CacheControl, original body), not the re-encoded one.
      this.sent[this.sent.indexOf(stored)] = command;
      return out;
    }
    const out = await super.send(command);
    if (command instanceof inMemoryS3Commands.HeadObjectCommand) {
      const { Bucket, Key } = command.input;
      const head: S3AssetHeadObjectOutput = {
        ...(out as S3HeadObjectOutput),
        ContentType: this.bucket(Bucket).get(Key)?.contentType,
      };
      return head;
    }
    return out;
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
  // S3's DeleteObject succeeds for keys that don't exist and deleteAssets
  // doesn't probe first, so a missing key is counted as removed.
  skip: ['deleteAssetsTracksSkipped'],
};
