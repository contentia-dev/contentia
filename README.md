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
  <img
    src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fcontentia-dev%2Fcontentia%2Fdevelop%2Fpackage.json&amp;query=%24.engines.node&amp;label=node&amp;color=brightgreen"
    alt="Node.js"
  >
  <img
    src="https://img.shields.io/badge/dynamic/regex?url=https%3A%2F%2Fraw.githubusercontent.com%2Fcontentia-dev%2Fcontentia%2Fdevelop%2Fpackage.json&amp;search=%22packageManager%22%5Cs%2A%3A%5Cs%2A%22pnpm%40%28%5B%5E%22%5D%2B%29%22&amp;replace=%241&amp;label=pnpm&amp;color=orange"
    alt="pnpm"
  >
  <a href="https://github.com/contentia-dev/contentia/network/dependencies"><img src="https://img.shields.io/badge/dependencies-view-blue" alt="View dependencies"></a>
</p>
<p align="center">
  <a href="https://scorecard.dev/viewer/?uri=github.com/contentia-dev/contentia"><img src="https://api.scorecard.dev/projects/github.com/contentia-dev/contentia/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://socket.dev/npm/package/contentia"><img src="https://socket.dev/api/badge/npm/package/contentia" alt="Socket supply-chain score"></a>
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=security_rating" alt="Security Rating"></a>
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=vulnerabilities" alt="Vulnerabilities"></a>
  <a href="https://sonarcloud.io/summary/overall?id=echo-sierra-studio_contentia"><img src="https://sonarcloud.io/api/project_badges/measure?project=echo-sierra-studio_contentia&amp;metric=alert_status" alt="Quality Gate"></a>
</p>

---

One content API over any storage backend. Put your own UI or an existing admin in front of it, and
swap storage backends without rewriting code.

## Installation

```bash
npm install contentia
```

## Requirements

- Node version 24 or later, Deno, Bun, Cloudflare Workers, or a modern browser

## Links

- [Website](https://contentia.dev)

## Packages

This repository publishes these npm packages separately:

| Package                                            | Description                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [`contentia`](./packages/contentia)                | Core package, contains [storage adapters](https://contentia.dev/adapters)                     |
| [`@contentia/vite-plugin`](./packages/vite-plugin) | Vite integration                                                                              |
| [`@contentia/astro`](./packages/astro)             | Astro loaders, live collections                                                               |
| [`@contentia/decap`](./packages/decap)             | [Decap CMS](https://decapcms.org) backend for reading and                                     |
| [`@contentia/cli`](./apps/cli)                     | `contentia` CLI for serving the API, local development, code generation, and data migrations. |

## Providers

Contentia supports local files, cloud storage, databases, Git hosts, and existing content services.
Some commonly used options are:

- [Filesystem](https://contentia.dev/adapters/fs)
- [Cloudflare R2](https://contentia.dev/adapters/r2)
- [S3-compatible storage](https://contentia.dev/adapters/s3)
- [Drizzle ORM (SQL databases)](https://contentia.dev/adapters/drizzle)
- [MongoDB](https://contentia.dev/adapters/mongodb)
- [GitHub](https://contentia.dev/adapters/github)
- [Contentful](https://contentia.dev/adapters/contentful)
- [Sanity](https://contentia.dev/adapters/sanity)
- [Notion](https://contentia.dev/adapters/notion)
- [Cloudinary](https://contentia.dev/adapters/cloudinary)

See the [full provider list](https://contentia.dev/adapters/) for every supported adapter and its
setup instructions.

## Documentation

- [Architecture](https://contentia.dev/concepts/architecture)
- [HTTP API](https://contentia.dev/reference/json-api/)
- [API Server](https://contentia.dev/guides/api-server): mounting, authentication, and the login
  server
- [LLM-GUIDE.md](./LLM-GUIDE.md) — start here if you're an LLM/agent or want the 5-minute version

## Contributing

Use Node.js 24 and pnpm 12.23.0 for this checkout; the root `packageManager` field pins pnpm.

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## Versions and upgrades

Contentia is in alpha, and approved releases move the `latest` npm tag. It follows semantic
versioning: until 1.0, a minor release or an alpha can include breaking changes, and the
[changelog](./packages/contentia/CHANGELOG.md) lists each one with what to change. `contentia`,
`@contentia/vite-plugin` and `@contentia/astro` are released together at the same version.

This README follows the `develop` branch, which can be ahead of the latest release. The README on
npm is the one that shipped with that version. Pin exact versions (`pnpm add -E contentia@latest`),
commit your lockfile, and upgrade with the changelog open.

Read the [roadmap](./ROADMAP.md), [security policy](./SECURITY.md) and
[contribution guide](./CONTRIBUTING.md) before adopting it. [RELEASING.md](./RELEASING.md) has the
versioning rules.

## History

Contentia started as a part of [Laika CMS](https://github.com/laikacms/laikacms) in 2016. In October
2026 Contentia became it's own project with no dependencies on Laika CMS.

### Claude

Without a team or a big budget, I could not have turned these ideas into a useful library. Claude
made that possible. It allowed me to build a large project from one mental model instead of
splitting it across a team, which I believe has led to an amazing result.

Claude made it possible to revive the project and fix the assumptions that stopped the earlier
version from shipping.

This matters more now than it did then, and it is becoming more relevant. Writing code is cheaper,
and LLMs need homogeneous access to information from different sources. Contentia is more than a CMS
core: it is a protocol for making content from those sources addressable through one surface.

## License

MIT
