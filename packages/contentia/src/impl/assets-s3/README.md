# `contentia/assets/s3`

An `AssetsRepository` on any S3-compatible object store: AWS S3, MinIO, Backblaze B2, DigitalOcean
Spaces, Cloudflare R2 over its S3 endpoint, or any other service that speaks the S3 API. It uses the
same client, bucket and key model as [`contentia/storage/s3`](../storage-s3), so one bucket can hold
both your content and your assets. On a Cloudflare Worker with an R2 bucket binding, use
[`contentia/assets/r2`](../assets-r2) instead.

`@aws-sdk/client-s3` is not a dependency of `contentia`. You pass in your own `S3Client` and the
command classes, so code that doesn't use S3 never bundles the AWS SDK.

```bash
pnpm add contentia @aws-sdk/client-s3
```

## Usage

```ts
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { S3AssetsRepository } from 'contentia/assets/s3';

const assets = new S3AssetsRepository({
  client: new S3Client({ region: 'eu-west-1' }),
  bucket: 'my-content',
  commands: {
    HeadObjectCommand,
    PutObjectCommand,
    CopyObjectCommand,
    DeleteObjectCommand,
    ListObjectsV2Command,
  },
  keyPrefix: 'assets',
  urlFor: ({ key }) => `https://cdn.example.com/${key}`, // CloudFront or any other CDN
  variations: [
    {
      name: 'thumbnail',
      url: ({ key }) => `https://cdn.example.com/100x100/${key}`,
      width: 100,
      height: 100,
    },
    { name: 'medium', url: ({ key }) => `https://cdn.example.com/800/${key}`, width: 800 },
  ],
  allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif'],
});
```

For MinIO, B2 or any other non-AWS store, set `endpoint` (and usually `forcePathStyle: true`) on the
`S3Client`. For R2's S3 endpoint, use `region: 'auto'` and `endpoint:
'https://<account-id>.r2.cloudflarestorage.com'`.

### Pairing with `contentia/storage/s3`

Give the two repositories different key prefixes on the same bucket and they never see each other's
objects. One commands object works for both; the assets repository also needs `CopyObjectCommand`:

```ts
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { S3AssetsRepository } from 'contentia/assets/s3';
import { jsonSerializer } from 'contentia/serializers/json';
import { S3StorageRepository } from 'contentia/storage/s3';

const client = new S3Client({ region: 'eu-west-1' });
const commands = {
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
};

const storage = new S3StorageRepository(
  { client, bucket: 'my-content', commands, keyPrefix: 'content' },
  { json: jsonSerializer },
  'json',
);
const assets = new S3AssetsRepository({
  client,
  bucket: 'my-content',
  commands,
  keyPrefix: 'assets',
});
```

### Options

| Option             | Type                                 | Required | Default             | Description                                                                                                                                                                                           |
| ------------------ | ------------------------------------ | -------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`           | `S3ClientLike`                       | yes      | —                   | An `S3Client` from `@aws-sdk/client-s3`, or anything with the same `send(command)` method.                                                                                                            |
| `bucket`           | `string`                             | yes      | —                   | The bucket to read from and write to.                                                                                                                                                                 |
| `commands`         | `S3AssetsCommands`                   | yes      | —                   | `HeadObjectCommand`, `PutObjectCommand`, `CopyObjectCommand`, `DeleteObjectCommand` and `ListObjectsV2Command` from `@aws-sdk/client-s3`.                                                             |
| `keyPrefix`        | `string`                             | no       | `''`                | Stores every key under this prefix, e.g. `'assets'` stores `photos/hero` as `assets/photos/hero`. Slashes are normalised. Callers never see it.                                                       |
| `urlFor`           | `(input: S3AssetUrlInput) => string` | no       | `defaultS3AssetUrl` | Builds the URL `getUrls` returns. Gets the full S3 key (prefix included), the bucket and the prefix. The default is `https://<bucket>.s3.amazonaws.com/<key>`, with each key segment percent-encoded. |
| `variations`       | `S3AssetVariationSpec[]`             | no       | `[]`                | One entry per variant: a `name`, a `url` builder with the same input as `urlFor`, and optional `width`, `height` and `mimeType` to report.                                                            |
| `allowedMimeTypes` | `string[]`                           | no       | any type            | When set, `createAsset` and `updateAsset` reject any other MIME type with a `ForbiddenError` before writing.                                                                                          |

## Behaviour notes

- **Variations are URLs.** S3 doesn't process images. Pair the repository with something that does
  (CloudFront with Lambda@Edge, Cloudflare Image Resizing, Imgix, your own resize worker), and let
  each `S3AssetVariationSpec` build the variant's URL from the asset's key. `getUrls` and
  `getVariations` build every URL locally, with no requests to S3.
- **Uploads.** `createAsset` sends one `PutObject` with the asset's `Content-Type`, `Cache-Control`
  and custom metadata (plus the original `filename`, when given), then a `HeadObject` to read back
  its size and `LastModified`. Content can be a `Uint8Array`, an `ArrayBuffer` or a
  `ReadableStream`. The AWS SDK needs a known length for a stream, so prefer bytes.
- **Updates.** S3 can't change an object's metadata in place, so `updateAsset` copies the object
  onto itself with `CopyObject` and `MetadataDirective: 'REPLACE'`. A replace keeps only the headers
  it is sent, so the repository reads every header with `HeadObject` and sends them all back, with
  the new `mimeType` and `cacheControl` applied. `customMetadata` replaces the existing custom
  metadata; the stored `filename` is kept. Storage class, encryption (including the KMS key) and
  website redirect are carried over too. The copy is conditional on the ETag it read, so if the
  object changes in between, the update fails with a `ConflictError` and the other write stands. An
  update with nothing to change writes nothing. Things to know:
  - `CopyObject` copies at most 5 GB in one request; updating a larger object fails.
  - The copy doesn't keep the object's ACL: it becomes private. With ACLs disabled (the S3 default
    for new buckets) this changes nothing. Tags are kept.
  - In a versioned bucket the copy is a new version, and the previous version stays.
  - SSE-C encrypted objects can't be updated, because the repository doesn't hold the key.
- **Metadata.** The S3 `ETag` is returned as `content.etag` on every asset, and as `metadata.hash`
  (with `hashAlgorithm: 'etag'`) from `getMetadata`. S3 doesn't know image dimensions, so
  `getMetadata` returns `ImageMetadata` only when the upload carried `width` and `height` in
  `customMetadata`, and `BinaryMetadata` otherwise.
- **Folders.** S3 has no folders. A folder is a key prefix, and `createFolder` writes an empty
  `.keep` object so an empty folder still shows up. `listResources` returns the direct children of a
  folder, with sub-prefixes as folder resources. `deleteFolder` refuses a folder that holds anything
  besides `.keep` markers unless `recursive` is `true`.
- **Deletes.** S3's `DeleteObject` succeeds for keys that don't exist. `deleteAsset` follows that
  and succeeds for a missing key. `deleteAssets` checks each key with `HeadObject` first and skips a
  missing key with a `NotFoundError`, so `removed` and `skipped` are accurate. If the check fails,
  the key is skipped with that error and not deleted.
- **Errors.** A missing object is a `NotFoundError`; HTTP 401, 403, 412 and 429 map to
  `AuthenticationError`, `ForbiddenError`, `ConflictError` and `TooManyRequestsError`, and 5xx to
  `ServiceUnavailableError`. A failed `HeadObject` is reported as that error, never as a missing
  asset.
- **Capabilities.** Pagination is in-memory offset/page slicing over the full `ListObjectsV2`
  listing; cursor pagination is not supported, and neither are filters. ETags are not advertised as
  version tokens, because for multipart uploads and SSE-KMS or SSE-C encrypted objects an ETag can
  change without the content changing. There is no change feed.

## Testing

`testing.ts` exports `InMemoryS3AssetsClient` and `inMemoryS3AssetsCommands`:
`contentia/storage/s3`'s in-memory bucket, extended with binary upload bodies, the object headers S3
stores (with its defaults for content type, storage class and encryption) and `CopyObject` with S3's
rules for metadata directives, preconditions and copying an object onto itself. `bytesOf` reads a
stored body back. It also exports `s3AssetsContractCase`, which runs the shared assets contract
against it.
