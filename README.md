<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/public/contentia-mark-dark.svg">
    <img src="docs/public/contentia-mark.svg" alt="Contentia logo" width="96" height="96">
  </picture>
</p>

<h1 align="center">Contentia</h1>

<p align="center">
  <strong>A modular, runtime-agnostic content API</strong>
</p>

<p align="center">
  <a href="https://github.com/contentia-dev/contentia/blob/develop/LICENSE"><img src="https://img.shields.io/github/license/contentia-dev/contentia" alt="License"></a>
  <a href="https://github.com/contentia-dev/contentia/pulse"><img src="https://img.shields.io/github/commit-activity/m/contentia-dev/contentia/develop" alt="Commit Activity"></a>
  <a href="https://github.com/contentia-dev/contentia/commits/develop"><img src="https://img.shields.io/github/last-commit/contentia-dev/contentia/develop" alt="Last Commit"></a>
</p>
<p align="center">
  <img src="https://img.shields.io/badge/node-24.x-brightgreen" alt="Node.js">
  <img src="https://img.shields.io/badge/pnpm-10.4.1-orange" alt="pnpm">
  <a href="https://github.com/contentia-dev/contentia/network/dependencies"><img src="https://img.shields.io/librariesio/github/contentia-dev/contentia" alt="Dependencies"></a>
</p>
<p align="center">
  <a href="https://scorecard.dev/viewer/?uri=github.com/contentia-dev/contentia"><img src="https://api.scorecard.dev/projects/github.com/contentia-dev/contentia/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://socket.dev/npm/package/contentia"><img src="https://socket.dev/api/badge/npm/package/contentia" alt="Socket supply-chain score"></a>
  <a href="https://sonarcloud.io/summary/overall?id=contentia-dev_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=contentia-dev_contentia&amp;metric=security_rating" alt="Security Rating"></a>
  <a href="https://sonarcloud.io/summary/overall?id=contentia-dev_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=contentia-dev_contentia&amp;metric=vulnerabilities" alt="Vulnerabilities"></a>
  <a href="https://sonarcloud.io/summary/overall?id=contentia-dev_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=contentia-dev_contentia&amp;metric=alert_status" alt="Quality Gate"></a>
</p>

---

One content API over any storage backend. Put your own UI or an existing admin in front of it, and
swap storage backends without rewriting code.

## Quick Start

```bash
pnpm add contentia@alpha
```

```typescript
import { allowAll } from 'contentia/json-api';
import { markdownSerializer } from 'contentia/serializers/markdown';
import { buildJsonApi } from 'contentia/storage/api';
import { FileSystemStorageRepository } from 'contentia/storage/fs';

const repo = new FileSystemStorageRepository('./content', { md: markdownSerializer }, 'md');
// `allowAll` = "this surface is intentionally open". Swap it for a real policy
// (or use `contentiaApi`) before this is reachable from an untrusted network.
const api = buildJsonApi({ repo, authorize: allowAll });

export default { fetch: api.fetch };
```

> **⚠️ You must state a policy** — `buildJsonApi` requires an `authorize` callback; there is no
> implicit default. It is invoked per action with the action's args + the `Request`, and returns
> `true`/`false`/a `ContentiaError`. `allowAll` above is the explicit opt-out for a surface you know
> is unreachable by untrusted callers. `authorize` decides _what_ a caller may do — it does not
> authenticate them; use `contentiaApi` for built-in Bearer auth. See
> [Getting Started](./docs/guides/getting-started.md) for both.

## Cloudflare Workers

```typescript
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

## Packages

This repository carries the two core packages. Some storage/asset adapters (`@contentia/aws`, …),
`@contentia/cli`, `@contentia/git-gateway`, the `portable-text-*` mappers, and the example apps were
moved out into their own repositories in June 2026 — see [Imports](./docs/reference/imports.md) for
how to install each one.

| Package     | Description                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contentia` | Core domain, APIs, default implementations, serializers, shared utilities (subpath exports: `contentia/storage/api`, `contentia/storage/fs`, `contentia/server/api`, `contentia/core`, …) |

See [docs/reference/imports.md](./docs/reference/imports.md) for every import path and its install
command, including the packages that now live in separate repositories.

## Documentation

- **[LLM-GUIDE.md](./LLM-GUIDE.md) — start here if you're an LLM/agent or want the 5-minute
  version**
- [Getting Started](./docs/guides/getting-started.md)
- [Architecture](./docs/concepts/architecture.md)
- [HTTP API](./docs/reference/json-api/index.md)
- [API Server](./docs/guides/api-server.md): mounting, authentication, and the login server
- [Imports](./docs/reference/imports.md)

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## Versions and upgrades

Contentia is in alpha, and new versions are published under the `alpha` npm tag. It follows semantic
versioning: until 1.0, a minor release or an alpha can include breaking changes, and the
[changelog](./packages/contentia/CHANGELOG.md) lists each one with what to change. `contentia`,
`@contentia/vite-plugin` and `@contentia/astro` are released together at the same version.

This README follows the `develop` branch, which can be ahead of the latest release. The README on
npm is the one that shipped with that version. Pin exact versions (`pnpm add -E contentia@alpha`),
commit your lockfile, and upgrade with the changelog open.

Read the [roadmap](./ROADMAP.md), [security policy](./SECURITY.md) and
[contribution guide](./CONTRIBUTING.md) before adopting it. [RELEASING.md](./RELEASING.md) has the
release steps.

## History

Contentia predates LLMs. I started it in 2016 with the schema-to-form generator I used for client
CMS systems. Once I could model a client's content schema with a higher-order schema, I had a
content-model editor—a Turing-complete schema-to-form generator, if you will. That started the
rabbit hole toward a perfectly loosely coupled CMS.

I came close to releasing it roughly eight years ago, during the JAMstack era. The scale and
maintenance of the monorepo caught up with me, together with the technical debt from all my earlier
mistakes and bad assumptions. Trimming it further would have destroyed the mechanics that made it
worth using.

### Claude

Without a team or a big budget, I could not have turned these ideas into a useful library. Claude
made that possible. It allowed me to build a large project from one mental model instead of
splitting it across a team, which I believe has led to an amazing result. Some parts of Contentia
may look strange at first. They have been designed, created, discarded, and rebuilt repeatedly until
the core became truly headless, backend-agnostic, and modular.

Claude made it possible to revive the project and fix the assumptions that stopped the earlier
version from shipping.

This matters more now than it did then, and it is becoming more relevant. Writing code is cheaper,
and LLMs need homogeneous access to information from different sources. Contentia is more than a CMS
core: it is a protocol for making content from those sources addressable through one surface.

## License

MIT
