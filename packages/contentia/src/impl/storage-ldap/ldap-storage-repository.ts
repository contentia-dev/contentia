import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';

import {
  BadRequestError,
  type ContentiaError,
  type ContentiaResult,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  NotFoundError,
  VersionMismatchError,
} from 'contentia/core';
import type {
  Atom,
  AtomSummary,
  Folder,
  FolderCreate,
  ListAtomsDone,
  ListAtomsOptions,
  RemoveAtomsDone,
  StorageObject,
  StorageObjectCreate,
  StorageObjectUpdate,
  StorageSerializerRegistry,
} from 'contentia/storage';
import {
  applyPagination,
  type Capabilities,
  collectAtomSummariesWithDepth,
  CompatibilityDate,
  defaultDetermineExtension,
  deserializeStorageContent,
  type DetermineExtension,
  naturalCompare,
  serializeStorageContent,
  StorageRepository,
} from 'contentia/storage';
import { compileIgnoreList, type IgnoreMatcher, unsupportedChanges } from 'contentia/storage';

import {
  buildDn,
  eqFilter,
  type LdapBulkOp,
  type LdapDataSource,
  type LdapEntry,
  type LdapModifyOptions,
  readAttribute,
} from './ldap-datasource.js';

export interface LdapStorageRepositoryOptions {
  readonly dataSource: LdapDataSource;
  /**
   * Base DN under which all Contentia entries live. Example:
   * `ou=cms,dc=example,dc=com`. The repository never modifies the
   * base entry itself.
   */
  readonly baseDn: string;
  /** objectClass for files. Default `contentiaFile`. */
  readonly fileObjectClass?: string;
  /** objectClass for folders. Default `contentiaFolder` (auxiliary on `organizationalUnit`). */
  readonly folderObjectClass?: string;
  /** Attribute name used to store file content. Default `contentiaContent`. */
  readonly contentAttribute?: string;
  /** Attribute name used to store the parent path. Default `contentiaParent`. */
  readonly parentAttribute?: string;
  /** Attribute name used to store the file extension. Default `contentiaExtension`. */
  readonly extensionAttribute?: string;
  /**
   * Operational attribute reported as `metadata.revisionId` and checked by `updateObject`. It must
   * change on every modify. Default `entryCSN` (OpenLDAP). Use `entryUSN` on 389 Directory Server
   * with the USN plugin, or `uSNChanged` on Active Directory. Entries without it report no
   * `revisionId`.
   */
  readonly revisionAttribute?: string;
  /**
   * Whether `updateObject` sends its revision check to the server as the RFC 4528 Assertion
   * Control. Default `true`. Set `false` for a server without the control (Active Directory):
   * the revision is then compared before the modify, in a separate request.
   */
  readonly assertionControl?: boolean;
  readonly serializerRegistry: StorageSerializerRegistry;
  readonly defaultFileExtension: string;
  readonly ignoreList?: readonly string[];
  readonly determineExtension?: DetermineExtension;
}

const DEFAULT_FILE_OBJECT_CLASS = 'contentiaFile';
const DEFAULT_FOLDER_OBJECT_CLASS = 'contentiaFolder';
const DEFAULT_CONTENT_ATTRIBUTE = 'contentiaContent';
const DEFAULT_PARENT_ATTRIBUTE = 'contentiaParent';
const DEFAULT_EXTENSION_ATTRIBUTE = 'contentiaExtension';
const DEFAULT_REVISION_ATTRIBUTE = 'entryCSN';

const DEFAULT_IGNORE_LIST = [
  '**/.keep',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/.catalog',
  '**/.contentia',
];

const liftResult = <A>(promise: Promise<ContentiaResult<A>>): Effect.Effect<A, ContentiaError> =>
  Effect.flatMap(Effect.promise(() => promise), Effect.fromResult);

const stripSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

const splitPath = (key: string): { parent: string, name: string } => {
  const k = stripSlashes(key);
  const last = k.lastIndexOf('/');
  if (last === -1) return { parent: '', name: k };
  return { parent: k.slice(0, last), name: k.slice(last + 1) };
};

/**
 * A {@link StorageRepository} backed by an LDAP directory. Each Contentia
 * atom maps to one LDAP entry; the hierarchy is encoded directly into
 * the Distinguished Name (DN).
 *
 * DN structure for a key `notes/hello`:
 *
 *     cn=hello,ou=notes,ou=cms,dc=example,dc=com
 *     └ leaf RDN └ ancestor OUs └ baseDn
 *
 * The key alone determines the DN; the extension lives in the
 * `contentiaExtension` attribute. So the directory itself guarantees one
 * object per key: an add on a taken DN fails, whatever the extensions.
 *
 * Folders are `organizationalUnit`s (the canonical container objectClass
 * in LDAP), augmented with the auxiliary `contentiaFolder` class so the
 * repository can recognise them. Files are entries with
 * `objectClass: contentiaFile` and three custom attributes — `contentiaParent`,
 * `contentiaExtension`, `contentiaContent`.
 *
 * How it maps onto LDAP:
 *
 *  - **DN-based addressing.** Right-to-left RDN ordering.
 *  - **`objectClass` schema model.** Entries carry their type as a
 *    multi-valued attribute.
 *  - **`base`-scope reads.** A key resolves with one search on its DN.
 *  - **`one`-scope subtree searches** for listings.
 *  - **`bulkOps` for multi-entry deletes.** `removeAtoms(N)` ships as one
 *    bulkOps call with N `del` actions.
 *  - **Server-side write preconditions.** Duplicate adds, deletes of
 *    non-leaf entries and, through the Assertion Control, modifies of an
 *    entry that changed are all refused by the server.
 */
export class LdapStorageRepository extends StorageRepository {
  private readonly dataSource: LdapDataSource;
  private readonly baseDn: string;
  private readonly fileObjectClass: string;
  private readonly folderObjectClass: string;
  private readonly contentAttribute: string;
  private readonly parentAttribute: string;
  private readonly extensionAttribute: string;
  private readonly revisionAttribute: string;
  private readonly assertionControl: boolean;
  private readonly serializerRegistry: StorageSerializerRegistry;
  private readonly defaultFileExtension: string;
  private readonly availableExtensions: readonly string[];
  private readonly isIgnored: IgnoreMatcher;
  private readonly determineExtension: DetermineExtension;

  constructor(options: LdapStorageRepositoryOptions) {
    super();
    const {
      dataSource,
      baseDn,
      fileObjectClass = DEFAULT_FILE_OBJECT_CLASS,
      folderObjectClass = DEFAULT_FOLDER_OBJECT_CLASS,
      contentAttribute = DEFAULT_CONTENT_ATTRIBUTE,
      parentAttribute = DEFAULT_PARENT_ATTRIBUTE,
      extensionAttribute = DEFAULT_EXTENSION_ATTRIBUTE,
      revisionAttribute = DEFAULT_REVISION_ATTRIBUTE,
      assertionControl = true,
      serializerRegistry,
      defaultFileExtension,
      ignoreList = DEFAULT_IGNORE_LIST,
      determineExtension = defaultDetermineExtension,
    } = options;

    if (!baseDn) throw new BadRequestError('LdapStorageRepository requires `baseDn`');
    this.dataSource = dataSource;
    this.baseDn = baseDn;
    this.fileObjectClass = fileObjectClass;
    this.folderObjectClass = folderObjectClass;
    this.contentAttribute = contentAttribute;
    this.parentAttribute = parentAttribute;
    this.extensionAttribute = extensionAttribute;
    this.revisionAttribute = revisionAttribute;
    this.assertionControl = assertionControl;
    this.serializerRegistry = serializerRegistry;
    this.defaultFileExtension = defaultFileExtension.startsWith('.')
      ? defaultFileExtension.slice(1)
      : defaultFileExtension;
    this.availableExtensions = Object.keys(serializerRegistry);
    this.determineExtension = determineExtension;
    this.isIgnored = compileIgnoreList(ignoreList);
  }

  // ───────────────────────── DN plumbing ─────────────────────────

  /** Build the DN of a folder at `key`. */
  private folderDn(key: string): string {
    const segments = stripSlashes(key).split('/').filter(s => s !== '');
    const rdns: Array<readonly [string, string]> = segments.map(s => ['ou', s]);
    return buildDn(this.baseDn, rdns);
  }

  /** Build the DN of the object at `key`. The key alone determines it, not the extension. */
  private fileDn(key: string): string {
    const segments = stripSlashes(this.stripExtension(key)).split('/').filter(s => s !== '');
    const fileName = segments[segments.length - 1] ?? '';
    const rdns: Array<readonly [string, string]> = [
      ...segments.slice(0, -1).map(s => ['ou', s] as const),
      ['cn', fileName],
    ];
    return buildDn(this.baseDn, rdns);
  }

  // ───────────────────────── content helpers ─────────────────────────

  private stripExtension(key: string): string {
    for (const ext of this.availableExtensions) {
      if (key.endsWith(`.${ext}`)) return key.slice(0, -(ext.length + 1));
    }
    return key;
  }

  private resolveExtension(key: string, metadata: StorageObject['metadata'] | undefined): string {
    const requested = this.determineExtension(key, {
      metadata,
      defaultExtension: this.defaultFileExtension,
    });
    if (requested && this.serializerRegistry[requested]) return requested;
    return this.defaultFileExtension;
  }

  /**
   * The content attribute for `serialized`. Omitted when empty: an empty value
   * is invalid for the directory-string syntax, and a missing one reads as `''`.
   */
  private contentAttributes(serialized: string): Record<string, string> {
    return serialized === '' ? {} : { [this.contentAttribute]: serialized };
  }

  // ───────────────────────── key resolution ─────────────────────────

  /**
   * Read the object entry at `key` with one `base`-scope search on its DN,
   * whatever its extension; the extension is the entry's extension attribute.
   */
  private resolveFile(key: string): Effect.Effect<{ entry: LdapEntry, extension: string } | null, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      if (stripSlashes(this.stripExtension(key)) === '') return null;
      // A search error is not a missing entry: it propagates, so a caller
      // like `removeAtoms` never proceeds as if the key were free.
      const entries = yield* liftResult(this.dataSource.search({
        base: this.fileDn(key),
        scope: 'base',
        filter: eqFilter('objectClass', this.fileObjectClass),
        // Operational attributes only come back when named (RFC 4511 §4.5.1.8).
        attributes: ['*', this.revisionAttribute],
        sizeLimit: 1,
      }));
      const entry = entries[0];
      if (!entry) return null;
      return { entry, extension: readAttribute(entry, this.extensionAttribute) ?? '' };
    });
  }

  /** Whether an entry exists at `dn`. A failed search propagates. */
  private entryExists(dn: string): Effect.Effect<boolean, ContentiaError> {
    return Effect.map(
      liftResult(this.dataSource.search({ base: dn, scope: 'base', filter: '(objectClass=*)', sizeLimit: 1 })),
      entries => entries.length > 0,
    );
  }

  /** Check whether a folder OU exists at `key`; the root is the base DN. */
  private hasFolder(key: string): Effect.Effect<boolean, ContentiaError> {
    const k = stripSlashes(key);
    return this.entryExists(k === '' ? this.baseDn : this.folderDn(k));
  }

  /**
   * The parent-path attribute for an entry whose parent is `parent`. Omitted
   * at the root: an empty value is invalid for the directory-string syntax.
   */
  private parentAttributes(parent: string): Record<string, string> {
    return parent === '' ? {} : { [this.parentAttribute]: parent };
  }

  // ───────────────────────── ancestor-folder bootstrap ─────────────────────────

  /**
   * Ensure every ancestor OU on the path to `key` exists. LDAP requires
   * the parent entry to exist before adding a child; we walk the segments
   * and `add` any missing OUs idempotently.
   */
  private ensureAncestorOus(key: string): Effect.Effect<void, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const segments = stripSlashes(this.stripExtension(key)).split('/').filter(s => s !== '');
      // The leaf is the file itself — don't create an OU for it.
      const ancestorSegments = segments.slice(0, -1);
      for (let i = 0; i < ancestorSegments.length; i += 1) {
        const partial = ancestorSegments.slice(0, i + 1).join('/');
        const dn = this.folderDn(partial);
        const segment = ancestorSegments[i]!;
        if (yield* this.entryExists(dn)) continue;
        const add = yield* Effect.promise(() =>
          this.dataSource.add(dn, {
            objectClass: ['top', 'organizationalUnit', this.folderObjectClass],
            ou: segment,
            ...this.parentAttributes(ancestorSegments.slice(0, i).join('/')),
          })
        );
        // EntryAlreadyExists is fine — race or pre-existing OU.
        if (Result.isFailure(add) && !(add.failure instanceof EntryAlreadyExistsError)) {
          return yield* Effect.fail(add.failure);
        }
      }
    });
  }

  private readRevision(entry: LdapEntry): string | undefined {
    const revision = readAttribute(entry, this.revisionAttribute);
    return revision === undefined || revision === '' ? undefined : revision;
  }

  // ───────────────────────── contract methods ─────────────────────────

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(() =>
      Effect.gen({ self: this }, function*() {
        const resolved = yield* this.resolveFile(key);
        if (!resolved) {
          return yield* Effect.fail(new NotFoundError(`LDAP entry not found: ${key}`));
        }
        const raw = readAttribute(resolved.entry, this.contentAttribute) ?? '';
        const parent = readAttribute(resolved.entry, this.parentAttribute) ?? '';
        const deserialized = yield* deserializeStorageContent(this.serializerRegistry, {
          key,
          extension: resolved.extension,
          raw,
        });
        const callerKey = parent === '' ? this.stripExtension(splitPath(stripSlashes(key)).name) : key;
        const revisionId = this.readRevision(resolved.entry);
        return {
          type: 'object',
          key: stripSlashes(callerKey),
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          content: deserialized,
          metadata: { extension: resolved.extension, ...(revisionId === undefined ? {} : { revisionId }) },
        } satisfies StorageObject;
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(() =>
      Effect.gen({ self: this }, function*() {
        const exists = yield* this.hasFolder(key);
        if (!exists) {
          return yield* Effect.fail(new NotFoundError(`LDAP folder not found: ${key || '<root>'}`));
        }
        const now = new Date().toISOString();
        return { type: 'folder', key: stripSlashes(key), createdAt: now, updatedAt: now } satisfies Folder;
      })
    );
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    return ContentiaTask.make<Atom>(emit =>
      Effect.gen({ self: this }, function*() {
        const file = yield* this.resolveFile(key);
        if (file) return yield* ContentiaTask.runValueForwarding(this.getObject(key), emit);
        if (yield* this.hasFolder(key)) return yield* ContentiaTask.runValueForwarding(this.getFolder(key), emit);
        return yield* Effect.fail(new NotFoundError(`LDAP entry not found: ${key}`));
      })
    );
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        if (!create.content) {
          return yield* Effect.fail(new BadRequestError('Object content is required for creation'));
        }
        const extension = this.resolveExtension(create.key, create.metadata);
        const serialized = yield* serializeStorageContent(this.serializerRegistry, {
          key: create.key,
          extension,
          content: create.content,
        });
        // LDAP needs parent OUs to exist — bootstrap them first.
        yield* this.ensureAncestorOus(create.key);

        // The DN depends on the key alone, so the add itself refuses a taken
        // key (entryAlreadyExists), whatever the extension of the object there.
        // There is no separate existence check for another writer to race.
        const { parent, name } = splitPath(this.stripExtension(create.key));
        const added = yield* Effect.promise(() =>
          this.dataSource.add(this.fileDn(create.key), {
            objectClass: ['top', this.fileObjectClass],
            cn: name,
            ...this.parentAttributes(parent),
            [this.extensionAttribute]: extension,
            ...this.contentAttributes(serialized),
          })
        );
        if (Result.isFailure(added)) {
          return yield* Effect.fail(
            added.failure instanceof EntryAlreadyExistsError
              ? new EntryAlreadyExistsError(`An object with key "${create.key}" already exists`, {
                cause: added.failure,
              })
              : added.failure,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(create.key), emit);
      })
    );
  }

  /**
   * Replaces the content attribute with one LDAP `modify`. Given a
   * `metadata.revisionId`, the modify carries the assertion
   * `(<revisionAttribute>=<revisionId>)` as the RFC 4528 Assertion Control:
   * the server applies it only while the entry is at that revision, and its
   * refusal fails with `VersionMismatchError`. With `assertionControl: false`
   * the revision is only compared before the modify, so a write landing
   * between the two goes undetected.
   */
  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.resolveFile(update.key);
        if (!existing) {
          return yield* Effect.fail(new NotFoundError(`LDAP entry not found: ${update.key}`));
        }
        const expected = update.metadata?.revisionId;
        const current = this.readRevision(existing.entry);
        if (expected !== undefined && expected !== current) {
          return yield* Effect.fail(
            new VersionMismatchError(
              `LDAP entry ${update.key} is at revision ${current ?? '<none>'}, not ${expected}`,
            ),
          );
        }
        if (update.content) {
          const serialized = yield* serializeStorageContent(this.serializerRegistry, {
            key: update.key,
            extension: existing.extension,
            content: update.content,
          });
          const options: LdapModifyOptions = expected !== undefined && this.assertionControl
            ? { assertion: eqFilter(this.revisionAttribute, expected) }
            : {};
          // LDAP `modify` with `replace` mutates the attribute in place; no
          // values removes it, as `contentAttributes` leaves it out when empty.
          const modified = yield* Effect.promise(() =>
            this.dataSource.modify(existing.entry.dn, [
              {
                operation: 'replace',
                modification: { type: this.contentAttribute, values: serialized === '' ? [] : [serialized] },
              },
            ], options)
          );
          if (Result.isFailure(modified)) {
            return yield* Effect.fail(
              modified.failure instanceof VersionMismatchError
                ? new VersionMismatchError(`LDAP entry ${update.key} changed since revision ${expected}`, {
                  cause: modified.failure,
                })
                : modified.failure,
            );
          }
        }
        return yield* ContentiaTask.runValueForwarding(this.getObject(update.key), emit);
      })
    );
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    return ContentiaTask.make<StorageObject>(emit =>
      Effect.gen({ self: this }, function*() {
        const existing = yield* this.resolveFile(create.key);
        if (existing) {
          // Path through update.
          return yield* ContentiaTask.runValueForwarding(
            this.updateObject({
              key: create.key,
              content: create.content,
            } as StorageObjectUpdate),
            emit,
          );
        }
        return yield* ContentiaTask.runValueForwarding(this.createObject(create), emit);
      })
    );
  }

  createFolder(folderCreate: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    return ContentiaTask.make<Folder>(emit =>
      Effect.gen({ self: this }, function*() {
        const k = stripSlashes(folderCreate.key);
        if (k === '') return yield* ContentiaTask.runValueForwarding(this.getFolder(''), emit);
        yield* this.ensureAncestorOus(`${k}/.`); // ensure all ancestors AND `k` itself
        return yield* ContentiaTask.runValueForwarding(this.getFolder(k), emit);
      })
    );
  }

  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const cleanKeys = keys.map(s => stripSlashes(s)).filter(s => s !== '');
        const skipped0 = keys.length - cleanKeys.length;
        if (cleanKeys.length === 0) {
          for (let i = 0; i < skipped0; i++) {
            yield* emit.recoverableError(new BadRequestError('Refusing to delete empty key'));
          }
          return { removed: 0, skipped: skipped0 };
        }

        // ── Round-trip 1: resolve every key to the DN of its object or
        //    folder OU, in parallel. A failed search fails the whole call
        //    before anything is deleted.
        type ResolvedEntry =
          | { readonly kind: 'object' | 'folder', readonly key: string, readonly dn: string }
          | { readonly kind: 'missing', readonly key: string };

        const resolveKey = (k: string): Effect.Effect<ResolvedEntry, ContentiaError> =>
          Effect.gen({ self: this }, function*() {
            const r = yield* this.resolveFile(k);
            if (r) return { kind: 'object', key: k, dn: r.entry.dn } as const;
            if (yield* this.hasFolder(k)) return { kind: 'folder', key: k, dn: this.folderDn(k) } as const;
            return { kind: 'missing', key: k } as const;
          });

        const resolved = yield* Effect.all(cleanKeys.map(resolveKey), { concurrency: 'unbounded' });
        const deletable = resolved.filter(
          (r): r is Extract<ResolvedEntry, { kind: 'object' | 'folder' }> => r.kind !== 'missing',
        );
        const missingEntries = resolved.filter(r => r.kind === 'missing');

        // ── Round-trip 2: ONE bulkOps call with a `del` per object and
        //    folder, in key order. The server deletes only leaf entries
        //    (notAllowedOnNonLeaf otherwise), so the delete itself refuses a
        //    folder that is not empty, also one that gained a child after
        //    round-trip 1.
        let removed = 0;
        let failed = 0;
        if (deletable.length > 0) {
          const ops: LdapBulkOp[] = deletable.map(d => ({ kind: 'del', dn: d.dn }));
          const outcomes = yield* liftResult(this.dataSource.bulkOps(ops));
          for (let i = 0; i < deletable.length; i += 1) {
            const outcome = outcomes[i]!;
            const d = deletable[i]!;
            if (Result.isSuccess(outcome)) {
              yield* emit.data(d.key);
              removed += 1;
              continue;
            }
            failed += 1;
            yield* emit.recoverableError(
              outcome.failure instanceof ForbiddenError
                ? new ForbiddenError(`Refusing to delete non-empty folder "${d.key}"`, { cause: outcome.failure })
                : outcome.failure,
            );
          }
        }
        for (const m of missingEntries) {
          yield* emit.recoverableError(new NotFoundError(`LDAP entry not found: ${m.key}`));
        }
        return { removed, skipped: skipped0 + missingEntries.length + failed };
      })
    );
  }

  listAtomSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<AtomSummary, ListAtomsDone> {
    return ContentiaStream.make<AtomSummary, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        if (summaries.length > 0) yield* emit.dataMany(summaries);
        return { total: aggregateTotal };
      })
    );
  }

  listAtoms(folderKey: string, options: ListAtomsOptions): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    return ContentiaStream.make<Atom, ListAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        const { summaries, aggregateTotal } = yield* this.collectFilteredSummaries(folderKey, options);
        for (const summary of summaries) {
          if (summary.type === 'object-summary') {
            const result = yield* Effect.result(ContentiaTask.runValueForwarding(this.getObject(summary.key), emit));
            if (Result.isFailure(result)) yield* emit.recoverableError(result.failure);
            else yield* emit.data(result.success);
          } else {
            const result = yield* Effect.result(ContentiaTask.runValueForwarding(this.getFolder(summary.key), emit));
            if (Result.isFailure(result)) yield* emit.recoverableError(result.failure);
            else yield* emit.data(result.success);
          }
        }
        return { total: aggregateTotal };
      })
    );
  }

  /**
   * One `scope='one'` LDAP search against the parent OU. Returns immediate
   * children only — files and OUs at this exact level. No need to
   * filter client-side or paginate prefix scans.
   */
  private collectFilteredSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): Effect.Effect<{ summaries: ReadonlyArray<AtomSummary>, aggregateTotal: number }, ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      // A missing OU lists as empty (`search` returns `[]` for it), so every nested failure is real.
      const all = yield* collectAtomSummariesWithDepth(folderKey, key => this.listFolderLevel(key), options.depth);
      const sorted = [...all].sort((a, b) => naturalCompare(a.key, b.key));
      const aggregateTotal = sorted.length;
      return { summaries: applyPagination(sorted, options.pagination), aggregateTotal };
    });
  }

  private listFolderLevel(
    folderKey: string,
  ): Effect.Effect<AtomSummary[], ContentiaError> {
    return Effect.gen({ self: this }, function*() {
      const k = stripSlashes(folderKey);
      const base = k === '' ? this.baseDn : this.folderDn(k);

      const entries = yield* liftResult(this.dataSource.search({
        base,
        scope: 'one',
        // `(objectClass=*)` — match everything; we discriminate by class
        // when projecting to summaries.
        filter: '(objectClass=*)',
      }));

      const summaries: AtomSummary[] = [];
      const callerPrefix = k === '' ? '' : `${k}/`;

      for (const entry of entries) {
        const classes = entry.attributes['objectClass'];
        const classList = Array.isArray(classes) ? classes : classes ? [classes] : [];
        if (classList.includes(this.fileObjectClass)) {
          const cn = readAttribute(entry, 'cn') ?? '';
          summaries.push({ type: 'object-summary', key: callerPrefix + cn });
        } else if (classList.includes('organizationalUnit') || classList.includes(this.folderObjectClass)) {
          const ou = readAttribute(entry, 'ou') ?? '';
          summaries.push({ type: 'folder-summary', key: callerPrefix + ou });
        }
      }

      const filtered = summaries.filter(s => !this.isIgnored(s.key));
      return filtered;
    });
  }

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-20'),
      fileExtensions: {
        supported: true,
        description:
          "Each object is one LDAP entry whose cn RDN is the key's last segment; the extension is stored in contentiaExtension.",
        supportedExtensions: this.serializerRegistry,
      },
      pagination: {
        supported: true,
        description:
          'In-memory slicing over LDAP search results; native server-side paging via the LDAP Paged Results control (RFC 2696) not yet pushed down.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'ifAbsent: the key alone determines the DN, and the server refuses an add on an existing DN '
          + '(entryAlreadyExists). '
          + (this.assertionControl
            ? `ifVersion: the modify carries (${this.revisionAttribute}=<revisionId>) as the RFC 4528 Assertion `
              + 'Control, which the server evaluates and refuses with assertionFailed. '
            : 'ifVersion: the revision is compared before the modify, in a separate request (assertionControl is '
              + 'off). ')
          + 'ifEmpty: the server deletes only leaf entries (notAllowedOnNonLeaf).',
        ifAbsent: 'enforced',
        ifVersion: this.assertionControl ? 'enforced' : 'best-effort',
        ifEmpty: 'enforced',
      },
    });
  }
}
