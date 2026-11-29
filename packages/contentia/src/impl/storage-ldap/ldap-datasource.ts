import * as Result from 'effect/Result';

import type { ContentiaError, ContentiaResult } from 'contentia/core';
import {
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  NotImplementedError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';

// ---------------------------------------------------------------------------
// LDAP — structural `LdapOps` abstraction
// ---------------------------------------------------------------------------
//
// LDAP at the wire level is ASN.1/BER over TCP (port 389/636 with TLS) —
// a binary protocol with its own message format. Real implementations
// pull in clients like `ldapjs` (Node), or talk to a gateway that exposes
// LDAP over JSON/XML (DSMLv2, SCIM, FreeIPA's JSON-RPC).
//
// The adapter doesn't depend on any specific client. The repository
// depends on a structural `LdapOps` interface (five methods: `search`,
// `add`, `modify`, `del`, `bulkOps`); users wire up their preferred
// client (or a mock).
//
// How the repository uses LDAP:
//
//   1. **DN-hierarchical addressing.** A Distinguished Name (DN) like
//      `cn=hello.md,ou=notes,dc=cms,dc=local` encodes the full path
//      *backwards* — RDN-by-RDN — into a comma-separated string. The
//      data source builds DNs via {@link buildDn}.
//
//   2. **`objectClass` schema model.** Every entry declares its type(s)
//      via a multi-valued `objectClass` attribute. The repository uses
//      `contentiaFile` and `contentiaFolder` (auxiliary) on top of `top` +
//      `organizationalUnit` (for folders).
//
//   3. **LDAP search filter DSL.** Filters are S-expression-ish strings:
//      `(&(objectClass=contentiaFile)(cn=hello.*))`. The repository builds
//      them; the {@link LdapOps.search} method consumes them verbatim.
//      `eqFilter` / `andFilter` / `orFilter` are exported for app code.
//
//   4. **Scope-based searches.** `base` (the DN itself), `one` (immediate
//      children), `sub` (the whole subtree). The repository uses `one`
//      for child listings.
//
//   5. **`bulkOps` for multi-entry writes.** Sequenced array of typed
//      action records ({kind: 'add' | 'modify' | 'del', ...}). Real LDAP
//      implementations may run them sequentially (transactional via LDAP
//      extensions) or independently (best-effort).

// ---------------------------------------------------------------------------
// Structural interface
// ---------------------------------------------------------------------------

/** One returned entry from an LDAP search. */
export interface LdapEntry {
  /** Distinguished Name. */
  readonly dn: string;
  /**
   * Attribute map. Single-valued attributes are returned as `string`;
   * multi-valued as `string[]`. The repository normalises to arrays
   * via {@link readAttribute}.
   */
  readonly attributes: Readonly<Record<string, string | string[]>>;
}

/** One operation within {@link LdapOps.bulkOps}. */
export type LdapBulkOp =
  | { readonly kind: 'add', readonly dn: string, readonly attributes: Record<string, string | string[]> }
  | { readonly kind: 'modify', readonly dn: string, readonly changes: ReadonlyArray<LdapModifyChange> }
  | { readonly kind: 'del', readonly dn: string };

export interface LdapModifyChange {
  readonly operation: 'add' | 'delete' | 'replace';
  readonly modification: { readonly type: string, readonly values: ReadonlyArray<string> };
}

/** Per-op outcome from {@link LdapOps.bulkOps}. */
export interface LdapBulkResult {
  readonly status: 'OK' | 'ERR';
  readonly message?: string;
  /**
   * For `ERR`, the `name` the operation's error would carry if it were thrown
   * (`LdapNotAllowedOnNonLeaf`, `LdapNoSuchObject`, …), so the data source can
   * map it to a typed error. Without it the failure maps to `InternalError`.
   */
  readonly name?: string;
}

/** Options for {@link LdapOps.modify}. */
export interface LdapModifyOptions {
  /**
   * An RFC 4515 filter the entry must match for the modify to apply. Send it
   * as the RFC 4528 Assertion Control (OID `1.3.6.1.1.12`, criticality TRUE):
   * the server evaluates it and applies the changes in one operation, and
   * refuses with `assertionFailed` (122) when the entry no longer matches.
   */
  readonly assertion?: string;
}

export interface LdapSearchOptions {
  /** Base DN of the search. */
  readonly base: string;
  /**
   * Traversal scope. LDAP defines three:
   *  - `base` — return the entry at `base` itself (if it matches `filter`)
   *  - `one`  — immediate children of `base` only
   *  - `sub`  — the entire subtree rooted at `base`
   */
  readonly scope: 'base' | 'one' | 'sub';
  /** RFC 4515 filter expression. */
  readonly filter: string;
  /** Optional attribute name allowlist; default = return everything. */
  readonly attributes?: ReadonlyArray<string>;
  /** Server-side cap on returned entries. */
  readonly sizeLimit?: number;
}

/**
 * Structural LDAP client. Any of these satisfy it:
 *
 *   - The official `ldapjs` v3 client (its `Client` shape maps 1:1 once
 *     wrapped to return Promises).
 *   - A custom DSMLv2/HTTP gateway shim.
 *   - The in-memory mock in the test file.
 *
 * The contract is that implementations:
 *
 *   - Throw an Error tagged with `name: 'LdapConnectionFailed'` on
 *     connection-level failures (the data source maps these to
 *     {@link ServiceUnavailableError}; any other thrown error becomes
 *     an `InternalError`).
 *   - Return `entries: []` from `search` when nothing matches — never
 *     throw "no such object" from search.
 *   - Throw an Error tagged with `name: 'LdapNoSuchObject'` on `del` /
 *     `modify` against a missing DN (the data source maps these to
 *     {@link NotFoundError}).
 *   - Throw an Error tagged with `name: 'LdapEntryAlreadyExists'` on
 *     `add` against an existing DN (mapped to
 *     {@link EntryAlreadyExistsError}).
 *   - Throw an Error tagged with `name: 'LdapNotAllowedOnNonLeaf'` on `del`
 *     of an entry that has children (mapped to {@link ForbiddenError}).
 *   - Send `options.assertion` of `modify` as the Assertion Control, and
 *     throw an Error tagged with `name: 'LdapAssertionFailed'` when the
 *     server answers `assertionFailed` (mapped to {@link VersionMismatchError}).
 *     A server without the control answers `unavailableCriticalExtension`:
 *     throw `name: 'LdapUnavailableCriticalExtension'` (mapped to
 *     {@link NotImplementedError}).
 */
export interface LdapOps {
  search(options: LdapSearchOptions): Promise<LdapEntry[]>;
  add(dn: string, attributes: Record<string, string | string[]>): Promise<void>;
  /**
   * Applies `changes` atomically. An implementation that ignores
   * `options.assertion` turns the repository's revision check into a lost
   * update; see {@link LdapModifyOptions}.
   */
  modify(dn: string, changes: ReadonlyArray<LdapModifyChange>, options?: LdapModifyOptions): Promise<void>;
  del(dn: string): Promise<void>;
  /**
   * Atomic batch. Real LDAP doesn't have a native multi-entry transaction
   * (only the LDAP Transactions extension, RFC 5805), so implementations
   * vary — the simplest fall back to sequential per-op execution and
   * return per-op results. The repository tolerates both.
   */
  bulkOps(operations: ReadonlyArray<LdapBulkOp>): Promise<LdapBulkResult[]>;
}

// ---------------------------------------------------------------------------
// DN building / parsing
// ---------------------------------------------------------------------------

/**
 * Build a DN from a base DN and an array of RDN pairs. RDNs in LDAP are
 * comma-separated *right-to-left*, with the most-specific first:
 *
 *     buildDn('dc=cms,dc=local', [['ou', 'notes'], ['cn', 'hello.md']])
 *     // → 'cn=hello.md,ou=notes,dc=cms,dc=local'
 *
 * Each RDN value is escaped per RFC 4514: `,`, `+`, `"`, `\`, `<`, `>`,
 * `;`, leading/trailing whitespace, and a leading `#` get backslash-escaped.
 */
export const buildDn = (baseDn: string, rdns: ReadonlyArray<readonly [string, string]>): string => {
  const escaped = rdns.map(([attr, value]) => `${attr}=${escapeRdnValue(value)}`);
  // RDNs are listed leaf-first (innermost first).
  escaped.reverse();
  return baseDn === '' ? escaped.join(',') : `${escaped.join(',')},${baseDn}`;
};

const escapeRdnValue = (value: string): string => {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const needsEscape = ch === ',' || ch === '+' || ch === '"' || ch === '\\' || ch === '<'
      || ch === '>' || ch === ';' || ch === '='
      || (i === 0 && (ch === '#' || ch === ' '))
      || (i === value.length - 1 && ch === ' ');
    out += needsEscape ? `\\${ch}` : ch;
  }
  return out;
};

/**
 * Split a DN into its RDN components. The inverse of {@link buildDn}.
 * Quoting and escaping are honoured per RFC 4514.
 */
export const parseDn = (dn: string): Array<{ attribute: string, value: string }> => {
  const parts: Array<{ attribute: string, value: string }> = [];
  let buf = '';
  let escaped = false;
  for (let i = 0; i < dn.length; i += 1) {
    const ch = dn[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === ',') {
      parts.push(splitRdn(buf));
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim() !== '') parts.push(splitRdn(buf));
  return parts;
};

const splitRdn = (raw: string): { attribute: string, value: string } => {
  const eqIdx = raw.indexOf('=');
  if (eqIdx === -1) throw new InternalError(`Invalid RDN (no =): ${raw}`);
  return {
    attribute: raw.slice(0, eqIdx).trim(),
    value: raw.slice(eqIdx + 1).trim(),
  };
};

// ---------------------------------------------------------------------------
// LDAP search-filter builders
// ---------------------------------------------------------------------------

/** Escape special chars in an LDAP filter value per RFC 4515 §3. */
export const escapeFilterValue = (value: string): string => {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '\\') out += '\\5c';
    else if (ch === '*') out += '\\2a';
    else if (ch === '(') out += '\\28';
    else if (ch === ')') out += '\\29';
    else if (ch === '\0') out += '\\00';
    else out += ch;
  }
  return out;
};

/** `(attr=value)` */
export const eqFilter = (attr: string, value: string): string => `(${attr}=${escapeFilterValue(value)})`;

/** `(&(f1)(f2)…)` */
export const andFilter = (...filters: string[]): string => `(&${filters.join('')})`;

/** `(|(f1)(f2)…)` */
export const orFilter = (...filters: string[]): string => `(|${filters.join('')})`;

// ---------------------------------------------------------------------------
// Helpers for reading attributes
// ---------------------------------------------------------------------------

/** Single value, or first of multi-valued, or `undefined`. */
export const readAttribute = (entry: LdapEntry, name: string): string | undefined => {
  const a = entry.attributes[name];
  if (a === undefined) return undefined;
  if (Array.isArray(a)) return a[0];
  return a;
};

/** Always an array, even when single-valued. */
export const readMultiValuedAttribute = (entry: LdapEntry, name: string): readonly string[] => {
  const a = entry.attributes[name];
  if (a === undefined) return [];
  if (Array.isArray(a)) return a;
  return [a];
};

// ---------------------------------------------------------------------------
// Data source — thin Effect-friendly wrapper over LdapOps
// ---------------------------------------------------------------------------

const isErrorWithName = (err: unknown, name: string): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: string };
  return e.name === name;
};

const mapError = (err: unknown, context: string): ContentiaError => {
  if (isErrorWithName(err, 'LdapNoSuchObject')) {
    return new NotFoundError(`LDAP entry not found: ${context}`, { cause: err });
  }
  if (isErrorWithName(err, 'LdapEntryAlreadyExists')) {
    return new EntryAlreadyExistsError(`LDAP entry already exists: ${context}`, { cause: err });
  }
  if (isErrorWithName(err, 'LdapNotAllowedOnNonLeaf')) {
    return new ForbiddenError(`LDAP entry has children: ${context}`, { cause: err });
  }
  if (isErrorWithName(err, 'LdapAssertionFailed')) {
    return new VersionMismatchError(`LDAP entry no longer matches the assertion: ${context}`, { cause: err });
  }
  if (isErrorWithName(err, 'LdapUnavailableCriticalExtension')) {
    return new NotImplementedError(`LDAP server does not support a critical control sent with ${context}`, {
      cause: err,
    });
  }
  if (isErrorWithName(err, 'LdapConnectionFailed')) {
    return new ServiceUnavailableError(`LDAP server unreachable for ${context}`, { cause: err });
  }
  return new InternalError(`LDAP operation failed for ${context}`, { cause: err });
};

/** A per-op bulk failure as the error it would have thrown, for {@link mapError}. */
const bulkFailure = (result: LdapBulkResult): Error => {
  const err = new Error(result.message ?? 'bulk operation failed');
  if (result.name !== undefined) err.name = result.name;
  return err;
};

export interface LdapDataSourceOptions {
  readonly ops: LdapOps;
}

/**
 * Effect-friendly wrapper around a user-provided {@link LdapOps}
 * implementation. Adds:
 *
 *  - ContentiaResult-shaped failure mapping (`LdapNoSuchObject`,
 *    `LdapEntryAlreadyExists`, `LdapNotAllowedOnNonLeaf`,
 *    `LdapAssertionFailed`, `LdapUnavailableCriticalExtension`,
 *    `LdapConnectionFailed` → typed Contentia errors), for thrown errors and
 *    for per-op `bulkOps` results alike.
 *  - DN/filter helpers re-exported.
 *
 * Use this directly if you want lower-level access; otherwise the
 * storage repository is the canonical entry point.
 */
export class LdapDataSource {
  readonly ops: LdapOps;

  constructor(options: LdapDataSourceOptions) {
    this.ops = options.ops;
  }

  async search(options: LdapSearchOptions): Promise<ContentiaResult<LdapEntry[]>> {
    try {
      return Result.succeed(await this.ops.search(options));
    } catch (err) {
      return Result.fail(mapError(err, `search ${options.base}`));
    }
  }

  async add(dn: string, attributes: Record<string, string | string[]>): Promise<ContentiaResult<void>> {
    try {
      await this.ops.add(dn, attributes);
      return Result.succeed(undefined);
    } catch (err) {
      return Result.fail(mapError(err, dn));
    }
  }

  async modify(
    dn: string,
    changes: ReadonlyArray<LdapModifyChange>,
    options: LdapModifyOptions = {},
  ): Promise<ContentiaResult<void>> {
    try {
      await this.ops.modify(dn, changes, options);
      return Result.succeed(undefined);
    } catch (err) {
      return Result.fail(mapError(err, dn));
    }
  }

  async del(dn: string): Promise<ContentiaResult<void>> {
    try {
      await this.ops.del(dn);
      return Result.succeed(undefined);
    } catch (err) {
      return Result.fail(mapError(err, dn));
    }
  }

  /**
   * Runs `operations` as one {@link LdapOps.bulkOps} call. The outer result
   * fails when the call itself does; each inner result is one operation's
   * outcome, its failure mapped by the result's `name`. An operation with no
   * result counts as failed.
   */
  async bulkOps(
    operations: ReadonlyArray<LdapBulkOp>,
  ): Promise<ContentiaResult<ReadonlyArray<ContentiaResult<void>>>> {
    if (operations.length === 0) return Result.succeed([]);
    let results: LdapBulkResult[];
    try {
      results = await this.ops.bulkOps(operations);
    } catch (err) {
      return Result.fail(mapError(err, `bulkOps(${operations.length})`));
    }
    return Result.succeed(operations.map((op, i): ContentiaResult<void> => {
      const result = results[i] ?? { status: 'ERR', message: 'no result for this operation' };
      return result.status === 'OK'
        ? Result.succeed(undefined)
        : Result.fail(mapError(bulkFailure(result), `${op.kind} ${op.dn}`));
    }));
  }
}
