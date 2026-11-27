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
in delivery URLs like `https://imagedelivery.net/<hash>/<imageId>/<variant>`.

## Options

| Option             | Required | Default                                | Description                                                                                             |
| ------------------ | -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `auth`             | yes      | —                                      | `{ apiToken }` or `{ tokenProvider }` (called before every request), plus optional extra `headers`.     |
| `accountId`        | yes      | —                                      | The Cloudflare account id.                                                                              |
| `accountHash`      | yes      | —                                      | The Images account hash used in delivery URLs.                                                          |
| `variants`         | no       | `[]`                                   | Variants configured in your account, see below.                                                         |
| `deliveryUrl`      | no       | `defaultDeliveryUrl`                   | `({ accountHash, imageId, variant }) => string`. Override it to serve through a custom delivery domain. |
| `allowedMimeTypes` | no       | any                                    | `createAsset` fails with `ForbiddenError` for a MIME type outside this list.                            |
| `apiUrl`           | no       | `https://api.cloudflare.com/client/v4` | API base URL.                                                                                           |
| `fetch`            | no       | `globalThis.fetch`                     | Custom `fetch`, for tests and non-standard runtimes.                                                    |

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
- **`updateAsset` is not supported.** Cloudflare Images has no metadata-update endpoint and does not
  overwrite an existing id on upload, so `updateAsset` fails with `NotImplementedError`. To replace
  an asset, delete it and create it again.
- **Deletes are idempotent.** Cloudflare's 404 for a missing id counts as success, so `deleteAssets`
  reports every key it was given as removed.
- **Metadata.** Cloudflare Images returns neither dimensions nor size, so `getMetadata` reports
  `binary` metadata with `size: 0` and the image id as the hash.
- **No filters, version tokens or change feed.** `listResources` rejects any `filters` with
  `InvalidData`, and `getCapabilities()` reports `versionTracking` and `changes` as unsupported.
  Pagination is in-memory offset/page slicing.
