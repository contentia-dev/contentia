# Contentia examples

This directory retains the `pnpm-workspace.yaml` scaffolding (an isolated `examples/` workspace that
consumes `contentia` from local source) for any future in-repo example that should build against the
working tree rather than a published release. It currently contains no apps.

## Setup (for a future in-repo example)

Use pnpm 12.23.0, the version pinned in the repository root.

Build the library first (from the repo root), then install here:

```sh
pnpm -C .. --filter contentia build
pnpm install
```

`contentia` is consumed from the local source tree (`workspace:*`), so examples run against your
local build. Re-run the build after changing library code.

Note: `pnpm clean` at the repo root removes `node_modules` everywhere, including here — just re-run
`pnpm install` in this directory afterwards.
