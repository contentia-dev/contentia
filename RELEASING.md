# Releasing

Each change gets a changeset (`pnpm changeset`) in the pull request that makes it.

The three core packages, `contentia`, `@contentia/vite-plugin` and `@contentia/astro`, are
version-fixed: a changeset for any of them moves all three to the same version. `@contentia/cli` is
not in that group and versions on its own; select only it in `pnpm changeset` for a CLI-only change.
