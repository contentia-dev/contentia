# Glossary

Shared vocabulary for the `contentia` bounded context. Terms here are load-bearing: code and docs
use them with exactly these meanings. Background for the first three entries is in
[Architecture](../concepts/architecture).

## local mode

The `@contentia/vite-plugin` is running under `vite dev` **and** `localApi: true` is set. In local
mode the plugin mounts Contentia's own JSON:API under `/__contentia` on the Vite dev server so a
JSON:API client (e.g. the Decap admin) can read and write content without a remote backend. The API
is unauthenticated by design and only ever live while the dev server is running — a production build
has no route to it.

See [Vite plugin → Local mode](../guides/vite#local-mode).

## remote mode

The opposite of local mode: the admin communicates with a deployed Contentia API (e.g. a Hono server
or a Cloudflare Worker). The Vite dev server may or may not be running; the distinguishing factor is
that content reads and writes go to a remote HTTP endpoint, not to `/__contentia` on localhost.

## protocol

The entire `contentia` bounded context: the repository contracts
([`DocumentsRepository`](./api/contentia/documents/classes/DocumentsRepository),
[`AssetsRepository`](./api/contentia/assets/classes/AssetsRepository),
[`StorageRepository`](./api/contentia/storage/classes/StorageRepository)) plus the default
implementations built on top of other repositories. It knows only atoms, folders, keys, metadata,
and summaries; the `content` field is the user's own arbitrary JSON and is never interpreted.
Contentia minus the CMS is "basically a protocol".

## repository

One individual contract within the protocol: documents, assets, or storage. Implementations range
from real sources (filesystem, R2, S3, WebDAV, Drizzle, Obsidian) to compositions over other
repositories (catalog, JSON:API proxy).

## catalog

The opinionated layer of the protocol: the named collections — document folders and media folders —
that a store's content is organised into, each with a directory, an optional JSON Schema, and (for
media) accepted content types. The contract is
[`CatalogProvider`](./api/contentia/catalog/classes/CatalogProvider); `contentia/documents/catalog`
and `contentia/assets/catalog` are the repositories that project those collections onto generic
[atoms and folders](#atom--folder). A catalog is optional: a backend can implement
`DocumentsRepository` directly and never expose one.

Where a catalog is persisted is the provider's business, not the contract's.
`contentia/catalog-convention` keeps it in storage under `.contentia/` (`.contentia/catalog`,
`.contentia/schemas/<collection>`, `.contentia/revisions/<collection>`); `contentia/catalog-decap`
derives it from a Decap config object; a DynamoDB provider has no path at all. Those keys are
deliberately extensionless so the storage repository's configured serializers decide the on-disk
format.

Not to be confused with pnpm's `catalog:` dependency protocol, which this repo also uses — that one
is a package-manager concern and never appears in library code.

## adapter

A repository implementation for one specific service: a `StorageRepository`, `DocumentsRepository`,
or `AssetsRepository` backed by R2, the filesystem, a git host, a SQL database, and so on. Adapters
are interchangeable behind their contract; everything above the repository works unchanged whichever
one is plugged in. See [Adapters](../adapters/) for the full list.

## CMS integration

The CMS-specific layer built on repositories. It owns every opinionated choice its CMS needs (entry
shapes, slugs, workflow states, deploy previews, commit messages). For Decap this is
[`@contentia/decap`](../guides/decap), a Decap backend that talks to the Contentia API from its own
package, outside the protocol. CMS features never move from a CMS integration into the protocol;
swapping one CMS's integration for another's is a migration by design. ADR-006 predates this term
and calls it an "adapter".

## version

An opaque per-record change token, exposed as the optional `version` field on documents, unpublished
records, record summaries, and assets. It changes if and only if the record's content changed, and
is comparable only by equality; it is never parsed or interpreted. A git blob or commit sha, a
database row version, and an R2 ETag are all valid implementations. Capability-gated via
`getCapabilities().versionTracking`.

## sync token

An opaque per-scope change token returned by `getSyncToken(options?)`. One token covers one scope: a
folder, or the whole store when no folder is given. It changes whenever anything inside the scope
changes, making it a cheap "did anything change?" polling primitive. A git implementation returns
the branch head sha; a database implementation returns a sequence or max(updatedAt).
Capability-gated via `getCapabilities().changes.syncToken`.

## change feed

The `listChanges({ since, folder? })` stream: enumerates what changed inside a scope since a
previously obtained sync token, as `{ key, version?, deleted }` change summaries. The stream's done
value carries the new sync token to resume from. Capability-gated via
`getCapabilities().changes.changeFeed`.

## write preconditions

The conditions a storage write checks before it applies: `ifAbsent` (`createObject` refuses an
existing key), `ifVersion` (`updateObject` with a stale `metadata.revisionId` fails with
`VersionMismatchError`) and `ifEmpty` (`removeAtoms` refuses a folder with anything in it).
`getCapabilities().writePreconditions` reports each as `enforced` (checked as part of the write, so
of two racing writes one fails) or `best-effort` (checked, then written, so a write in between goes
undetected); `ifVersion` can also be `unsupported`. The storage side of ADR-007's write-precondition
ladder.

## atom / folder

The storage domain's generic vocabulary: an atom is either a storage object or a folder. These are
wrappers around the user's content, not a data model imposed on it.

## ContentiaTask / ContentiaStream

The two return types every repository method uses: `ContentiaTask<T>` for a single result and
`ContentiaStream<T, D>` for many results with a typed done value. Both are thin, Effect-based
abstractions — internally they are Effects, so they carry the typed error channel, tracing, and
interruption semantics Effect provides, and an Effect consumer can `yield*` them directly inside an
`Effect.gen`.

They are deliberately **not** raw `Effect` values. Wrapping Effect behind
[`ContentiaTask`](./api/contentia/core/namespaces/ContentiaTask/)/[`ContentiaStream`](./api/contentia/core/namespaces/ContentiaStream/)
keeps Effect an implementation detail of the protocol rather than a hard requirement on the caller:
the library can be consumed with or without adopting Effect. See [dual API](#dual-api).

API reference: [`ContentiaTask`](./api/contentia/core/namespaces/ContentiaTask/) and
[`ContentiaStream`](./api/contentia/core/namespaces/ContentiaStream/).

## dual API

A design rule: `contentia` is built on Effect internally, but must be usable by consumers who do not
use Effect. Repository methods therefore return
[ContentiaTask / ContentiaStream](#contentiatask--contentiastream), which are Effect channels and
plain JavaScript at the same time:

- **A task is awaitable.** `await task` runs it and resolves with its value; `task.run(options?)`
  does the same and takes options such as `onProgress`.
- **A stream is async-iterable.** `for await (const item of stream)` yields its items one at a time;
  `stream.collect(options?)` resolves with all of them plus the done value.

None of this requires the caller to import Effect. This is intentional and load-bearing: new code
must preserve it. Do not expose a raw `Effect` type across a public repository boundary, and do not
force callers into an Effect runtime to use a repository — every `ContentiaTask` must stay awaitable
and every `ContentiaStream` iterable.
