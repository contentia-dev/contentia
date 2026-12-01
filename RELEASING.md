# Releasing

The three core packages (`contentia`, `@contentia/vite-plugin`, `@contentia/astro`) are
version-fixed via changesets. The release workflow stages unpublished versions with pnpm. It
resolves `catalog:` dependency ranges into the tarball, while npm does not. The `prepack` guard in
`scripts/check-no-pnpm-catalog-deps.mjs` catches an accidental npm staging attempt.

Releases are staged from `main` by `.github/workflows/release.yml`. A maintainer reviews and
approves each staged package on npm with 2FA before it goes live. The workflow authenticates with
npm trusted publishing, so it needs no npm token. The published packages carry npm provenance, which
users can check with `npm audit signatures`.

Work lands on `develop`; promoting `develop` to `main` is what releases.

## Releasing

```sh
pnpm changeset                  # as usual, per change
pnpm changeset version          # bumps the versions and writes the changelogs
git commit -am "chore(release): version packages to 1.3.0-alpha.0"
git push origin develop
git push origin develop:main    # promote: the workflow stages the packages
```

On `main`, the workflow first runs the checks: format, lint, typecheck, tests and the CLI tarball
smoke test (the same ones the husky hooks run), and a gitleaks scan of everything reachable from
`main`. If they pass, it builds the packages and stages every unpublished workspace version. Open
the Staged Packages tab on npmjs.com, inspect the package names, versions, tarballs and tags, then
approve them with 2FA. Approve the whole release together when batch approval is available. A staged
version is not installable until approved.

The workflow stages with `--tag latest`, including alpha versions. Approval applies that tag, so the
workflow needs only stage-publish permission, not npm dist-tag permission. To move another tag after
approval, use your own npm account: `npm dist-tag add contentia@<version> alpha` (and repeat for any
other package that should have an `alpha` tag). This changes a tag on an already published version
and requires your own npm authentication.

After all core packages are live on npm, tag the exact commit that staged them if its `v*` tag does
not yet exist. Pushing the tag triggers the existing Create release workflow, which creates the
GitHub prerelease for alpha versions:

```sh
git tag v<version> <staging-commit-sha>
git push origin v<version>
```

The staging job summary prints the concrete command and commit SHA. Do not create the GitHub tag
before npm approval; a push without a version bump stages nothing new.

The checks run only on `main`, to keep Actions minutes down; `develop` relies on the hooks. To run
them on another branch, start the workflow by hand on it (Actions → Release → Run workflow): it runs
the checks and skips the publish. If gitleaks flags something that isn't a secret, add its
fingerprint (printed with the finding) to `.github/workflows/.gitleaksignore`.

While `.changeset/pre.json` exists (pre mode), Changesets gives versions the prerelease suffix.
Enter pre mode with `pnpm changeset pre enter alpha` and end it with `pnpm changeset pre exit`
before versioning the stable release. The npm dist-tag is controlled by the stage command above, not
the prerelease suffix.

`@contentia/cli` is **not** part of the changeset `fixed` group: it versions independently. Select
only it in `pnpm changeset` and release the same way; the GitHub release follows the core version.

## One-time setup

1. In the repository settings, create the environment `release` and limit its deployment branches to
   `main`. A GitHub reviewer is optional; npm approval is the release gate.
2. For each package on npmjs.com, open Settings → Trusted publishing and add GitHub Actions:
   organization `contentia-dev`, repository `contentia`, workflow `release.yml`, environment
   `release`. Leave direct `npm publish` and `npm dist-tag` permissions off; staged publishing is
   allowed by default. Existing connections with direct publishing enabled must be deleted and
   recreated to change their permissions.
3. Remove the old `NPM_TOKEN` secret, revoke the token, and set publishing access to require
   two-factor authentication and disallow tokens. The workflow does not set `NODE_AUTH_TOKEN` or ask
   `setup-node` to write an npm auth entry, so pnpm can exchange the job's OIDC identity for a
   staging credential.

## Publishing from your machine

If the workflow can't run, stage from a clean `main` checkout with your own npm credentials:

```sh
pnpm -r --filter './packages/*' --filter @contentia/cli stage publish --tag latest --access public
```

Those stages lack CI provenance. Review and approve them on npm as above. Always use pnpm for
staging so `catalog:` dependencies are resolved in the tarballs.

## SBOM (Software Bill of Materials)

The npm packages ship without an SBOM. Each consumer's tools (Dependabot, Trivy, OSV-Scanner, `npm
sbom`) build one from their own lockfile, which covers Contentia and the dependency versions they
actually installed. An SBOM from our lockfile would only list the versions we tested with. If an
audit asks for one anyway, pnpm generates it:

```sh
pnpm --filter contentia sbom --sbom-format cyclonedx --prod > contentia.cdx.json
```
