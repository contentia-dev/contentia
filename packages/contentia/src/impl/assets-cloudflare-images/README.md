# Cloudflare Images

`contentia/assets/cloudflare-images` is an `AssetsRepository` on
[Cloudflare Images](https://developers.cloudflare.com/images/), talking to the Cloudflare API over
`fetch`. It runs anywhere `fetch` does.

```bash
pnpm add contentia
```

```ts
import { CloudflareImagesAssetsRepository } from 'contentia/assets/cloudflare-images';

const repo = new CloudflareImagesAssetsRepository({
  auth: { apiToken: process.env.CLOUDFLARE_API_TOKEN! }, // Images:Edit scope
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
  accountHash: process.env.CLOUDFLARE_IMAGES_ACCOUNT_HASH!, // different from accountId
  variants: [
    { name: 'public', mimeType: 'image/jpeg' },
    { name: 'thumbnail', width: 150, height: 150 },
    { name: 'medium', width: 800 },
  ],
});
```

The account hash is not the account id. It is shown in the Cloudflare Images dashboard and appears
in delivery URLs like `https://imagedelivery.net/<hash>/<imageId>/<variant>`. `defaultDeliveryUrl`
percent-encodes each segment of the id, so a `%` in an id is sent as `%25`, as Cloudflare requires.

## Options

| Option             | Required | Default                                | Description                                                                                                                                               |
| ------------------ | -------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`             | yes      | —                                      | `{ apiToken }` or `{ tokenProvider }` (called before every request), plus optional extra `headers`.                                                       |
| `accountId`        | yes      | —                                      | The Cloudflare account id.                                                                                                                                |
| `accountHash`      | yes      | —                                      | The Images account hash used in delivery URLs.                                                                                                            |
| `variants`         | no       | `[]`                                   | Variants configured in your account, see below.                                                                                                           |
| `deliveryUrl`      | no       | `defaultDeliveryUrl`                   | `({ accountHash, imageId, variant }) => string`. Override it to serve through a custom delivery domain. `imageId` is the raw id, so encode it in the URL. |
| `allowedMimeTypes` | no       | any                                    | `createAsset` fails with `ForbiddenError` for a MIME type outside this list.                                                                              |
| `apiUrl`           | no       | `https://api.cloudflare.com/client/v4` | API base URL.                                                                                                                                             |
| `fetch`            | no       | `globalThis.fetch`                     | Custom `fetch`, for tests and non-standard runtimes.                                                                                                      |

## Variants

Cloudflare Images defines variants **at the account level**: they are named entries you configure in
the dashboard (`public`, `thumbnail`, `medium`). `getVariations` returns one URL per variant you
list in `variants`, and `getUrls` returns the `public` variant's URL. A misnamed variant fails with
a 404 at the delivery gateway, not when you write the asset. This differs from
[Cloudinary](../assets-cloudinary), where variations are arbitrary URL transforms.

## Notes

- **No native folders.** Cloudflare Images is a flat keyspace. The repository encodes the folder
  hierarchy into image ids with `/` (Cloudflare allows `/` in ids up to 1024 characters) and filters
  listings client-side after enumerating `GET /images/v1?page=…`. Every listing pays for that full
  enumeration, which matters on large accounts. `createFolder` and `deleteFolder` are no-ops: a
  folder exists while at least one image id starts with its prefix.
- **Uploads don't overwrite.** An upload with an id that is already taken is refused, and
  `createAsset` fails with `EntryAlreadyExistsError`.
- **Updates set the image's metadata.** `updateAsset` sends `customMetadata` as the image's
  `metadata` with `PATCH /images/v1/{id}`, then reads the image back. The result is the image's
  metadata after the update, exactly `customMetadata`. An update without `customMetadata` changes
  nothing. Cloudflare Images keeps no MIME type or `Cache-Control` per image, so an update that sets
  `mimeType` or `cacheControl` fails with `BadRequestError` and sends nothing. A missing image fails
  with `NotFoundError`.
- **Removing metadata keys.** Cloudflare's
  [update image](https://developers.cloudflare.com/api/resources/images/subresources/v1/methods/edit/)
  schema doesn't say whether a PATCHed `metadata` replaces the stored one or merges into it. An
  update that keeps or changes every stored key works either way. When an update leaves a stored key
  out and Cloudflare keeps it, the read-back differs from `customMetadata` and `updateAsset` fails
  with `InternalError` naming the kept keys, instead of reporting an update it didn't make. Delete
  the image and create it again to drop keys in that case.
- **Metadata size.** Cloudflare limits an image's metadata to 1024 bytes and refuses a larger upload
  or update.
- **Deletes.** `deleteAsset` treats a missing image as deleted. `deleteAssets` skips a missing image
  with a recoverable `NotFoundError`, so `removed` and `skipped` are accurate.
- **Lookups.** `getResource` reports a failed image lookup as that error. Only a missing image falls
  back to looking for a folder.
- **Metadata.** Cloudflare Images returns neither dimensions nor size, so `getMetadata` reports
  `binary` metadata with `size: 0` and the image id as the hash.
- **No filters, version tokens or change feed.** `listResources` rejects any `filters` with
  `InvalidData`, and `getCapabilities()` reports `versionTracking` and `changes` as unsupported.
  Pagination is in-memory offset/page slicing.
