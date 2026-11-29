import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import {
  type LdapBulkOp,
  type LdapBulkResult,
  LdapDataSource,
  type LdapEntry,
  type LdapModifyChange,
  type LdapModifyOptions,
  type LdapOps,
  type LdapSearchOptions,
} from '../ldap-datasource.js';
import { LdapStorageRepository } from '../ldap-storage-repository.js';

/** The fake's naming context: the one entry that may be added without a parent. */
export const SUFFIX = 'dc=example,dc=com';
export const BASE_DN = `ou=cms,${SUFFIX}`;

export interface FakeLdapEntry {
  dn: string;
  /** User attributes. */
  attributes: Record<string, string[]>;
  /** Server-maintained attributes, returned only when a search names them. */
  operational: Record<string, string>;
}

export const normaliseDn = (dn: string): string => dn.toLowerCase().replace(/\s*,\s*/g, ',').trim();

type Filter =
  | { kind: 'eq', attr: string, value: string, hasWildcard: boolean }
  | { kind: 'and', filters: Filter[] }
  | { kind: 'or', filters: Filter[] }
  | { kind: 'not', filter: Filter }
  | { kind: 'present', attr: string };

const parseFilter = (input: string): Filter => {
  let pos = 0;
  const skipWs = () => {
    while (pos < input.length && input[pos] === ' ') pos += 1;
  };
  const expectChar = (ch: string) => {
    if (input[pos] !== ch) throw new Error(`expected '${ch}' at ${pos} in ${input}`);
    pos += 1;
  };
  const parse = (): Filter => {
    skipWs();
    expectChar('(');
    skipWs();
    const ch = input[pos];
    if (ch === '&') {
      pos += 1;
      const fs: Filter[] = [];
      while (input[pos] !== ')') fs.push(parse());
      expectChar(')');
      return { kind: 'and', filters: fs };
    }
    if (ch === '|') {
      pos += 1;
      const fs: Filter[] = [];
      while (input[pos] !== ')') fs.push(parse());
      expectChar(')');
      return { kind: 'or', filters: fs };
    }
    if (ch === '!') {
      pos += 1;
      const inner = parse();
      expectChar(')');
      return { kind: 'not', filter: inner };
    }
    let attr = '';
    while (pos < input.length && input[pos] !== '=' && input[pos] !== ')') {
      attr += input[pos];
      pos += 1;
    }
    expectChar('=');
    let value = '';
    while (pos < input.length && input[pos] !== ')') {
      value += input[pos];
      pos += 1;
    }
    expectChar(')');
    if (value === '*') return { kind: 'present', attr };
    const decoded = value
      .replace(/\\28/g, '(').replace(/\\29/g, ')')
      .replace(/\\2a/g, '*').replace(/\\5c/g, '\\');
    return { kind: 'eq', attr, value: decoded, hasWildcard: decoded.includes('*') };
  };
  return parse();
};

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** User and operational values of `attr`: a filter matches both, as on a real server. */
const valuesOf = (entry: FakeLdapEntry, attr: string): string[] | undefined => {
  const operational = entry.operational[attr];
  return operational === undefined ? entry.attributes[attr] : [operational];
};

const evalFilter = (entry: FakeLdapEntry, filter: Filter): boolean => {
  switch (filter.kind) {
    case 'and':
      return filter.filters.every(f => evalFilter(entry, f));
    case 'or':
      return filter.filters.some(f => evalFilter(entry, f));
    case 'not':
      return !evalFilter(entry, filter.filter);
    case 'present':
      return valuesOf(entry, filter.attr) !== undefined;
    case 'eq': {
      const values = valuesOf(entry, filter.attr) ?? [];
      if (filter.hasWildcard) {
        const re = new RegExp('^' + filter.value.split('*').map(escapeRegex).join('.*') + '$');
        return values.some(v => re.test(v));
      }
      return values.includes(filter.value);
    }
  }
};

const parentDnOf = (dn: string): string => {
  const idx = dn.indexOf(',');
  return idx === -1 ? '' : dn.slice(idx + 1);
};

const ldapError = (name: string, message: string): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

/** Attributes the server maintains (`NO-USER-MODIFICATION`), as OpenLDAP does. */
const OPERATIONAL_ATTRIBUTES = ['entryCSN', 'createTimestamp', 'modifyTimestamp'];

/** `20261127101112Z`: GeneralizedTime at one-second resolution, as `modifyTimestamp`. */
const generalizedTime = (date: Date): string => date.toISOString().replace(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z');

/**
 * Projects an entry onto a search's requested attributes (RFC 4511 §4.5.1.8):
 * no list or `*` means all user attributes, `+` all operational ones (RFC
 * 3673), and an operational attribute otherwise only comes back by name.
 */
const project = (entry: FakeLdapEntry, requested: ReadonlyArray<string> | undefined): LdapEntry => {
  const wanted = requested ?? [];
  const allUser = wanted.length === 0 || wanted.includes('*');
  const allOperational = wanted.includes('+');
  const attributes: Record<string, string[]> = {};
  for (const [name, values] of Object.entries(entry.attributes)) {
    if (allUser || wanted.includes(name)) attributes[name] = [...values];
  }
  for (const [name, value] of Object.entries(entry.operational)) {
    if (allOperational || wanted.includes(name)) attributes[name] = [value];
  }
  return { dn: entry.dn, attributes };
};

/**
 * Rejects what a real server rejects: an empty value (the directory-string
 * syntax needs at least one character, RFC 4517 §3.3.6) and a write to a
 * server-maintained attribute.
 */
const checkValues = (dn: string, name: string, values: ReadonlyArray<string>): void => {
  if (OPERATIONAL_ATTRIBUTES.includes(name)) {
    throw ldapError('LdapConstraintViolation', `${name} is not user-modifiable (${dn})`);
  }
  if (values.some(v => v === '')) {
    throw ldapError('LdapInvalidAttributeSyntax', `${name}: value #0 invalid per syntax (${dn})`);
  }
};

/**
 * An in-memory {@link LdapOps} that evaluates the repository's real filter
 * strings and maintains `entryCSN` / `createTimestamp` / `modifyTimestamp`
 * the way OpenLDAP does. It refuses what a server refuses: an add on an
 * existing DN or under a missing parent, a delete of an entry with children,
 * and a modify whose RFC 4528 assertion the entry does not match. Each
 * operation checks and applies in one synchronous step, as a server does.
 */
export const createFakeLdapOps = (): { ops: LdapOps, entries: Map<string, FakeLdapEntry> } => {
  const entries = new Map<string, FakeLdapEntry>();
  let changeCount = 0;

  /** `YYYYmmddHHMMSS.uuuuuuZ#count#sid#mod`, unique per change. */
  const nextCsn = (now: Date): string => {
    changeCount += 1;
    const micros = `${String(now.getUTCMilliseconds()).padStart(3, '0')}000`;
    const time = generalizedTime(now).replace(/Z$/, `.${micros}Z`);
    return `${time}#${changeCount.toString(16).padStart(6, '0')}#000#000000`;
  };

  const ops: LdapOps = {
    async search(options: LdapSearchOptions): Promise<LdapEntry[]> {
      const filter = parseFilter(options.filter);
      const baseNormal = normaliseDn(options.base);
      const matches: FakeLdapEntry[] = [];
      if (options.scope === 'base') {
        const entry = entries.get(baseNormal);
        if (entry && evalFilter(entry, filter)) matches.push(entry);
      } else if (options.scope === 'one') {
        for (const entry of entries.values()) {
          if (normaliseDn(parentDnOf(entry.dn)) === baseNormal && evalFilter(entry, filter)) {
            matches.push(entry);
          }
        }
      } else {
        for (const entry of entries.values()) {
          const en = normaliseDn(entry.dn);
          if ((en === baseNormal || en.endsWith(',' + baseNormal)) && evalFilter(entry, filter)) {
            matches.push(entry);
          }
        }
      }
      const limit = options.sizeLimit ?? Infinity;
      return matches.slice(0, limit).map(e => project(e, options.attributes));
    },

    async add(dn: string, attributes: Record<string, string | string[]>): Promise<void> {
      const norm = normaliseDn(dn);
      if (entries.has(norm)) throw ldapError('LdapEntryAlreadyExists', `Entry already exists: ${dn}`);
      if (norm !== normaliseDn(SUFFIX) && !entries.has(normaliseDn(parentDnOf(dn)))) {
        throw ldapError('LdapNoSuchObject', `Parent of ${dn} does not exist`);
      }
      const normalised: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(attributes)) {
        const values = Array.isArray(v) ? [...v] : [v];
        checkValues(dn, k, values);
        normalised[k] = values;
      }
      const now = new Date();
      entries.set(norm, {
        dn,
        attributes: normalised,
        operational: {
          entryCSN: nextCsn(now),
          createTimestamp: generalizedTime(now),
          modifyTimestamp: generalizedTime(now),
        },
      });
    },

    async modify(dn: string, changes: ReadonlyArray<LdapModifyChange>, options: LdapModifyOptions = {}): Promise<void> {
      const entry = entries.get(normaliseDn(dn));
      if (!entry) throw ldapError('LdapNoSuchObject', `No such object: ${dn}`);
      // RFC 4528 §3: an assertion that is FALSE (or Undefined) stops the operation with assertionFailed.
      if (options.assertion !== undefined && !evalFilter(entry, parseFilter(options.assertion))) {
        throw ldapError('LdapAssertionFailed', `Assertion ${options.assertion} failed for ${dn}`);
      }
      // A modify is atomic (RFC 4511 §4.6): apply to a copy, commit at the end.
      const next: Record<string, string[]> = { ...entry.attributes };
      for (const c of changes) {
        const { type, values } = c.modification;
        checkValues(dn, type, values);
        if (c.operation === 'replace') {
          if (values.length > 0) next[type] = [...values];
          else delete next[type];
        } else if (c.operation === 'add') {
          next[type] = [...(next[type] ?? []), ...values];
        } else {
          const present = next[type] ?? [];
          if (present.length === 0 || values.some(v => !present.includes(v))) {
            throw ldapError('LdapNoSuchAttribute', `${type}: no such value (${dn})`);
          }
          const remaining = values.length === 0 ? [] : present.filter(v => !values.includes(v));
          if (remaining.length > 0) next[type] = remaining;
          else delete next[type];
        }
      }
      const now = new Date();
      entry.attributes = next;
      entry.operational = { ...entry.operational, entryCSN: nextCsn(now), modifyTimestamp: generalizedTime(now) };
    },

    async del(dn: string): Promise<void> {
      const norm = normaliseDn(dn);
      if (!entries.has(norm)) throw ldapError('LdapNoSuchObject', `No such object: ${dn}`);
      const hasChildren = [...entries.values()].some(e => normaliseDn(parentDnOf(e.dn)) === norm);
      if (hasChildren) throw ldapError('LdapNotAllowedOnNonLeaf', `Entry has children: ${dn}`);
      entries.delete(norm);
    },

    async bulkOps(operations: ReadonlyArray<LdapBulkOp>): Promise<LdapBulkResult[]> {
      const results: LdapBulkResult[] = [];
      for (const op of operations) {
        try {
          if (op.kind === 'add') await ops.add(op.dn, op.attributes);
          else if (op.kind === 'modify') await ops.modify(op.dn, op.changes);
          else await ops.del(op.dn);
          results.push({ status: 'OK' });
        } catch (e) {
          results.push({ status: 'ERR', message: (e as Error).message, name: (e as Error).name });
        }
      }
      return results;
    },
  };

  return { ops, entries };
};

/** Adds the suffix and base entries; real LDAP requires the base DN to exist. */
export const provisionBaseDn = async (ops: LdapOps): Promise<void> => {
  await ops.add(SUFFIX, { objectClass: ['top', 'dcObject', 'organization'], dc: 'example', o: 'Example' });
  await ops.add(BASE_DN, { objectClass: ['top', 'organizationalUnit'], ou: 'cms' });
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const ldapContractCase: StorageContractCase = {
  name: 'LdapStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const { ops } = createFakeLdapOps();
    await provisionBaseDn(ops);
    return new LdapStorageRepository({
      dataSource: new LdapDataSource({ ops }),
      baseDn: BASE_DN,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
