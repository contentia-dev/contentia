# `contentia/storage-bitbucket`

A Bitbucket-backed `StorageRepository` for Contentia via the
[Cloud REST v2 API](https://developer.atlassian.com/cloud/bitbucket/rest/intro/). Completes the
git-platform triumvirate alongside [`contentia/storage-github`](../storage-github) and
[`contentia/storage-gitlab`](../storage-gitlab).

Runtime-agnostic — only depends on `fetch`. Works on Node, Bun, Deno, Cloudflare Workers, and the
browser.

## `contentia/storage-bitbucket`

```ts
import { BitbucketStorageRepository } from 'contentia/storage-bitbucket';
import { markdownSerializer } from 'contentia/storage-serializers-markdown';

const repo = new BitbucketStorageRepository({
  workspace: 'esstudio',
  repo: 'content',
  branch: 'main',
  auth: {
    appPassword: { username: 'alice', password: process.env.BITBUCKET_APP_PW! },
    // or: oauthToken: process.env.BITBUCKET_OAUTH_TOKEN!,
    // or: tokenProvider: () => refreshedAccessToken(),
  },
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
  commitAuthor: { name: 'Contentia Bot', email: 'bot@example.com' },
});
```

### The Bitbucket-shaped quirk: one endpoint for every write

GitHub and GitLab each expose separate endpoints for `createOrUpdateFileContents` / `deleteFile`.
Bitbucket folds them into one call: `POST /repositories/{ws}/{repo}/src` with a multipart body. Each
form field whose name is a file path _adds or updates_ that file; each form field literally named
`files` whose value is a path _deletes_ that path. The entire commit lands atomically.

This repository keeps the storage-contract surface one-file-at-a-time for parity with the other git
platforms, but the underlying `dataSource.commit({puts, deletes, commitMessage, author})` is a
single round-trip multi-file commit you can call directly when you want one. Pass `parent` to have
Bitbucket refuse the commit with a 409 when that commit is no longer the branch head.

### How operations map

| Operation                       | Bitbucket call                                                                                                   |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `getObject`                     | `GET /src/{branch}/{path}` for content + `GET /src/{branch}/{path}?format=meta` for metadata                     |
| `createObject` / `updateObject` | `GET /refs/branches/{branch}`, the check at that head, then `POST /src` with `parents=<head>`                    |
| `createOrUpdateObject`          | `POST /src` with the path as a form-field name                                                                   |
| `removeAtoms`                   | `GET /refs/branches/{branch}`, the check at that head, then `POST /src` with `files=<path>` and `parents=<head>` |
| `getFolder`                     | `GET /src/{branch}/{path}/` (trailing slash) — Bitbucket only returns a listing for trailing-slash URLs          |
| `listAtomSummaries`             | same; paginates through `next` until exhausted                                                                   |
| `createFolder`                  | writes a `.keep` placeholder (git tracks files, not folders)                                                     |

### Auth model

Two modes, both handled behind the scenes:

- **App password** (`auth.appPassword`) — Bitbucket's pre-OAuth credential format. Username +
  app-password tuple sent as HTTP Basic.
- **OAuth 2.0** (`auth.oauthToken` or `auth.tokenProvider`) — modern flow. Token sent as Bearer.

The end-to-end auth-header test verifies that the right scheme reaches the wire (`Basic <b64>` for
app passwords, `Bearer <token>` for OAuth), so misconfiguration surfaces early.

- **Extra headers** (`auth.headers`) — a plain object of headers merged into every request, after
  the `Authorization` header and before any per-call override. No default. Useful for
  Bitbucket-adjacent proxies or gateways that require an additional header such as a tenant ID or a
  `User-Agent` override:

  ```ts
  auth: {
    oauthToken: process.env.BITBUCKET_OAUTH_TOKEN!,
    headers: { 'X-Tenant-Id': 'esstudio' },
  },
  ```

### Advanced options

- **`fetch`** — a custom `fetch` implementation. Defaults to `globalThis.fetch`. Useful for tests
  (inject a mock/spy) or non-standard runtimes that don't expose a global `fetch`:

  ```ts
  const repo = new BitbucketStorageRepository({
    // ...
    fetch: mySpyFetch,
  });
  ```

- **`apiUrl`** — overrides the API base URL. Defaults to `https://api.bitbucket.org/2.0`. Useful for
  pointing at a self-hosted Bitbucket Data Center mirror or a test double:

  ```ts
  const repo = new BitbucketStorageRepository({
    // ...
    apiUrl: 'https://bitbucket.internal.example.com/2.0',
  });
  ```

- **`ignoreList`** — [glob patterns](../../domain/storage/README.md#ignore-lists) for files excluded
  from directory listings. When supplied, overrides the built-in list entirely. Default:

  ```
  **/.keep
  **/.DS_Store
  **/Thumbs.db
  **/desktop.ini
  **/.catalog
  **/.contentia
  ```

- **`commitAuthor`** — `{ name: string; email: string }` stamped as both the author and committer on
  every write call. Omit to let Bitbucket infer the identity from the auth credential.

- **`determineExtension`** — custom resolver that picks the file extension for a new object given
  its key and metadata. Replaces the built-in `defaultDetermineExtension` logic when provided.

### Behaviour notes

- **Extension hiding.** Keys are extension-free at the boundary; the on-server file name is
  `<key>.<ext>` where `<ext>` is picked from the registered serializers (matches every other
  git-platform repository in the suite).
- **`metadata.revisionId`** is the git blob sha of the file's content, computed from the bytes read.
  It changes exactly when the content does.
- **Pagination.** `next`-URL drained to completion, then in-memory `offset`/`page` styles applied.
- **Errors.** 401 → `UpstreamUnAuthorizedError` (Bitbucket is an upstream, so a rejected credential
  surfaces as `UpstreamUnAuthorizedError`, not `AuthenticationError`), 403 → `ForbiddenError`, 404 →
  `NotFoundError`, 409 → `ConflictError`, 429 → `TooManyRequestsError`, 5xx →
  `ServiceUnavailableError`.

### What this does not do

- No commit signing.
- No PR / merge-request integration. Writes go directly to the configured branch.
- No webhook subscriptions.

## Concurrent writes

`getCapabilities().writePreconditions` declares:

| Precondition | Value      | Why                                                                                                                                                                                                                                                 |
| ------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ifAbsent`   | `enforced` | `createObject` reads the branch head, checks every registered extension at that commit, and commits with it as `parents`. Bitbucket refuses the commit with a 409 when the branch moved, so a create that raced in, under any extension, is caught. |
| `ifVersion`  | `enforced` | `updateObject` compares `metadata.revisionId` with the file at the head commit, then commits with that head as `parents`. A change that landed after the read makes Bitbucket refuse the commit.                                                    |
| `ifEmpty`    | `enforced` | `removeAtoms` lists the folder at the head commit and deletes its `.keep` marker with that head as `parents`, so a file added in between makes Bitbucket refuse the delete.                                                                         |

A 409 caused by an unrelated commit is not a conflict for this key: the write reruns on the new
head, up to five times, and then fails with `ConflictError`. `createOrUpdateObject` and
`createFolder` write without `parents`; the last write wins.
