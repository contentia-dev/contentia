# Cloudinary

`contentia/assets/cloudinary` is an `AssetsRepository` on [Cloudinary](https://cloudinary.com/),
using its Upload and Admin APIs over `fetch`. It needs only `fetch` and Web Crypto (`crypto.subtle`,
for signing uploads).

```bash
pnpm add contentia
```

```ts
import { CloudinaryAssetsRepository } from 'contentia/assets/cloudinary';

const repo = new CloudinaryAssetsRepository({
  auth: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME!,
    apiKey: process.env.CLOUDINARY_API_KEY!,
    apiSecret: process.env.CLOUDINARY_API_SECRET!,
  },
  // Optional: replace the default six transforms (thumbnail/small/medium/large/webp/avif):
  // variations: [{ name: 'og', transform: 'c_fill,w_1200,h_630', width: 1200, height: 630 }],
});
```

## Options

| Option         | Required | Default                           | Description                                                                            |
| -------------- | -------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| `auth`         | yes      | —                                 | `{ cloudName, apiKey, apiSecret }`.                                                    |
| `variations`   | no       | `DEFAULT_VARIATIONS`              | `{ name, transform, width?, height?, mimeType? }` entries returned by `getVariations`. |
| `resourceType` | no       | `'image'`                         | Cloudinary resource type to work with: `'image'`, `'video'` or `'raw'`.                |
| `apiUrl`       | no       | `https://api.cloudinary.com/v1_1` | API base URL.                                                                          |
| `deliveryUrl`  | no       | `https://res.cloudinary.com`      | Base of the URLs that `getUrls` and `getVariations` build.                             |
| `fetch`        | no       | `globalThis.fetch`                | Custom `fetch`, for tests and non-standard runtimes.                                   |
| `subtle`       | no       | `globalThis.crypto.subtle`        | `SubtleCrypto` used for SHA-1 upload signatures.                                       |

## How it maps

| Contentia concept      | Cloudinary equivalent                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Asset key              | `public_id` (path-like, with real folders)                                                                                                     |
| Asset content          | binary upload through the Upload API                                                                                                           |
| `customMetadata`       | [contextual metadata](https://cloudinary.com/documentation/image_upload_api_reference_context.md) (`context.custom`)                           |
| `getUrls(asset)`       | `<deliveryUrl>/<cloud>/<resourceType>/upload/v<version>/<publicId>.<format>`, built locally                                                    |
| `getVariations(asset)` | the same URL with a [transformation](https://cloudinary.com/documentation/transformation_reference) (`c_fill,w_400,…`) inserted, built locally |
| `getMetadata(asset)`   | Admin `GET /resources/<resourceType>/upload/<publicId>` → `image` metadata (or `binary` when there are no dimensions)                          |
| `Folder`               | real Cloudinary folder (Admin folders API)                                                                                                     |

`getUrls` and `getVariations` make no API calls: the URLs are composed from the asset's `version`,
`publicId` and `format`, which `getAsset` and `listResources` already return in the asset's
`content`. Unlike [Cloudflare Images](../assets-cloudflare-images), where variants are named entries
configured in the account, a variation here is any Cloudinary transformation string.

## Auth

- **Upload API**: signed parameters, used for uploads and the `context` method. The repository
  computes `signature = SHA1(sorted_kv_pairs + api_secret)` with Web Crypto and sends the signature,
  not the secret. As in the official SDKs' default signature version, an `&` inside a pair is signed
  as `%26`, and an array is signed under its name without `[]`, its items joined by `,`.
  `signParams` is exported so you can verify or recompute signatures.
- **Admin API**: HTTP Basic with `api_key:api_secret`. Used for `getAsset`, `listResources`,
  `getMetadata`, deletes and folder operations.

## Behaviour notes

- **Path-shaped public ids.** `createAsset({ key: 'photos/hero', … })` uploads with
  `public_id=photos/hero`, and Cloudinary creates the `photos` folder. This is Cloudinary's fixed
  folder mode, where a public id's path is its folder. Dynamic folder mode, where folders are set
  apart from public ids, is not supported. Public ids and folder paths go in Admin API URLs with
  literal `/` separators, as in Cloudinary's docs and SDKs.
- **No overwrites.** `createAsset` uploads with `overwrite=false`, so an existing `public_id` fails
  with `EntryAlreadyExistsError`. To replace a binary, delete the asset and create it again, or call
  `CloudinaryDataSource.upload` with `overwrite: true`.
- **Updates replace the contextual metadata.** `updateAsset` sets the asset's contextual metadata to
  exactly `customMetadata`. Neither the Admin API's update nor the `context` method's `add` command
  documents whether keys it isn't given are kept, so the update sends `command=remove_all`, then
  `command=add` (left out for an empty `customMetadata`), and reads the asset back; a read-back that
  differs fails with `InternalError`. The commands are separate requests: if `add` fails, the asset
  is left without contextual metadata until the update is run again. Cloudinary keeps no MIME type
  or `Cache-Control` of an asset, so an update that asks for `mimeType` or `cacheControl` fails with
  `BadRequestError` and sends nothing; an update without `customMetadata` changes nothing.
- **Contextual metadata rules.** `createAsset` stores `customMetadata` as contextual metadata too.
  Values have `=` and `|` escaped with `\`, as the SDKs do. Metadata Cloudinary documents it would
  refuse fails with `InvalidData` before any request: an empty key or value, a value over 1024
  characters, a control character other than newline, more than 1000 keys, and a key holding `=` or
  `|` (escaping is documented for values only). Listings ask for `context=true`, so every asset
  carries its `customMetadata`.
- **Direct-children listing.** `listResources` reads the folder's subfolders from
  `GET /folders/{path}`, then lists resources with the prefix `{path}/` and keeps only direct
  children. Cloudinary's prefix is a plain string match, so the trailing `/` keeps `photos-hero` out
  of a listing of `photos`. Both listings follow `next_cursor` to the end, 500 per page. Cloudinary
  returns at most 2000 root folders. A missing folder returns `total: 0` with a recoverable
  `NotFoundError`.
- **Lookups.** `getResource` reports a failed asset lookup as that error. Only a missing asset falls
  back to looking for a folder.
- **Permanent deletes.** `deleteAsset` and `deleteAssets` call `DELETE /resources/<type>/upload`;
  there is no trash. `deleteAssets` sends up to 100 public ids per request, Cloudinary's limit. A
  failed request skips its keys with one recoverable error. Cloudinary answers a verdict per id: a
  missing asset (`not_found`) is skipped with a recoverable `NotFoundError`, and an id that isn't
  confirmed as deleted is skipped with an `InternalError`. `deleteAsset` treats a missing asset as
  deleted and fails with an `InternalError` when the delete isn't confirmed. `deleteFolder` passes
  through Cloudinary's refusal to delete a non-empty folder.
- **Timestamps.** `createdAt` and `updatedAt` are both the resource's `created_at`.
- **No filters, version tokens or change feed.** `listResources` rejects any `filters` with
  `InvalidData`, and `getCapabilities()` reports `versionTracking` and `changes` as unsupported.
  Pagination is in-memory offset/page slicing.

## Errors

| HTTP                     | Contentia error                             |
| ------------------------ | ------------------------------------------- |
| 400 (`"already exists"`) | `EntryAlreadyExistsError`                   |
| 400 (other)              | `InternalError` (with the upstream message) |
| 401                      | `AuthenticationError`                       |
| 403                      | `ForbiddenError`                            |
| 404                      | `NotFoundError`                             |
| 420 / 429                | `TooManyRequestsError`                      |
| 5xx, network failure     | `ServiceUnavailableError`                   |
| Other                    | `InternalError`                             |

## What this does not do

- No video streaming profiles. Set `resourceType: 'video'` to work with videos as plain resources.
- No upload presets (unsigned uploads). Uploads are always signed.
- No [eager](https://cloudinary.com/documentation/upload_images#eager_transformations)
  transformations. Variations are derived URLs that Cloudinary renders on first request, not
  pre-generated resources.
