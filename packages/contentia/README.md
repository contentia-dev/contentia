<p align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="https://raw.githubusercontent.com/contentia-dev/contentia/develop/docs/public/contentia-mark-dark.svg"
    >
    <img
      src="https://raw.githubusercontent.com/contentia-dev/contentia/develop/docs/public/contentia-mark.svg"
      alt="Contentia logo"
      width="96"
      height="96"
    >
  </picture>
</p>

<h1 align="center">contentia</h1>

<p align="center">
  <strong>A modular, runtime-agnostic content API</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/contentia"><img src="https://img.shields.io/npm/v/contentia?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/contentia"><img src="https://img.shields.io/npm/dm/contentia" alt="npm downloads"></a>
  <a href="https://github.com/contentia-dev/contentia/blob/develop/LICENSE"><img src="https://img.shields.io/github/license/contentia-dev/contentia" alt="License"></a>
  <a href="https://github.com/contentia-dev/contentia/commits/develop"><img src="https://img.shields.io/github/last-commit/contentia-dev/contentia/develop" alt="Last Commit"></a>
</p>
<p align="center">
  <a href="https://github.com/contentia-dev/contentia/pulse"><img src="https://img.shields.io/github/commit-activity/m/contentia-dev/contentia/develop" alt="Commit Activity"></a>
  <a href="https://github.com/contentia-dev/contentia/network/dependencies"><img src="https://img.shields.io/librariesio/github/contentia-dev/contentia" alt="Dependencies"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/contentia-dev/contentia"><img src="https://api.scorecard.dev/projects/github.com/contentia-dev/contentia/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://socket.dev/npm/package/contentia"><img src="https://socket.dev/api/badge/npm/package/contentia" alt="Socket supply-chain score"></a>
</p>
<p align="center">
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=security_rating" alt="Security Rating"></a>
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=vulnerabilities" alt="Vulnerabilities"></a>
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=alert_status" alt="Quality Gate"></a>
</p>

One content API over any storage backend. Put your own UI or an existing admin in front of it, and
swap storage backends (filesystem, R2, GitHub, …) without rewriting code. Runs on Node, Bun, and
Cloudflare Workers.

```bash
pnpm add contentia
```

## Quick start

### Node / Bun

```ts
import { allowAll } from 'contentia/json-api';
import { markdownSerializer } from 'contentia/serializers/markdown';
import { buildJsonApi } from 'contentia/storage/api';
import { FileSystemStorageRepository } from 'contentia/storage/fs';

const repo = new FileSystemStorageRepository('./content', { md: markdownSerializer }, 'md');
const api = buildJsonApi({ repo, authorize: allowAll });

export default { fetch: api.fetch };
```

### Cloudflare Workers

```ts
import { allowAll } from 'contentia/json-api';
import { markdownSerializer } from 'contentia/serializers/markdown';
import { buildJsonApi } from 'contentia/storage/api';
import { R2StorageRepository } from 'contentia/storage/r2';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const repo = new R2StorageRepository(env.CONTENT_BUCKET, { md: markdownSerializer }, 'md');
    return buildJsonApi({ repo, authorize: allowAll }).fetch(request);
  },
};
```

## What's in the box

Contentia gives you one way to work with content across storage providers and runtimes. The package
includes:

- Interfaces for storage, documents, assets, and settings.
- Adapters for local files, cloud storage, databases, Git hosts, and existing content services.
- JSON:API endpoints, authentication, and server integrations.
- Serializers and testing utilities for building your own integrations.

Import only the parts you need. Browse the [adapters](https://contentia.dev/adapters/) and
[documentation](https://contentia.dev/) for setup guides and available exports.

## Companion packages

- [`@contentia/aws`](https://www.npmjs.com/package/@contentia/aws) — AWS service implementations
  (DynamoDB, S3 `StorageRepository`)

## Documentation

Full docs, architecture notes, and deployment guides live in the
[contentia repository](https://github.com/contentia-dev/contentia).

## Running tasks without Effect

Repository methods return a `ContentiaTask` (one result) or a `ContentiaStream` (many). Neither
needs Effect:

```ts
// A task is awaitable
const post = await repo.getObject('posts/hello');

// A stream is async-iterable: process each item as it becomes available
for await (const atom of repo.listAtoms('posts', { depth: 1, pagination: {} })) {
  console.log(atom.key);
}

// ...or load them all at once
const { items, done } = await repo.listAtoms('posts', { depth: 1, pagination: {} }).collect();
```

The uniterated `repo.listAtoms(...)` result is a lazy stream of chunks. Each backend can fetch a
page or batch in the way that suits it. Chunk-aware stream operations can carry those batches
through a pipeline between backends; the one-item-at-a-time `for await` view is a convenience at the
consumer end. It yields buffered items without another backend request until more data is needed.
Loading full objects may still require extra reads on some backends, and the destination controls
how it writes them. Use `listAtomSummaries` when you only need keys and types.

`task.run(options)` and `stream.collect(options)` take an optional `onProgress` callback, called for
every `ContentiaMetadata` event — both `Progress` and `RecoverableError` — as the task or stream
runs:

```ts
const result = await myTask.run({
  onProgress(meta) {
    if (meta._tag === 'Progress') console.log(meta.progress.message);
    if (meta._tag === 'RecoverableError') console.warn(meta.error);
  },
});

const { items, done } = await myStream.collect({
  onProgress(meta) {
    if (meta._tag === 'Progress') updateProgressBar(meta.progress);
  },
});
```

Without `onProgress` (including a plain `await` or `for await`), **`RecoverableError` and `Progress`
events are silently discarded**. Callers that need to surface warnings must pass the callback to
`run` or `collect`.

Tasks and streams are lazy, like Drizzle queries: nothing runs until you `await`, iterate, or
collect, and each time runs it again. A stream is not awaitable: `await repo.listAtoms(...)` does
nothing, so use `for await` or `.collect()`.

## License

MIT
