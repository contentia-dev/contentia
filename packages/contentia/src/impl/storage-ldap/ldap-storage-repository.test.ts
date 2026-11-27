import {
  ContentiaStream,
  ContentiaTask,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { andFilter, buildDn, eqFilter, LdapDataSource, type LdapOps, orFilter, parseDn } from './ldap-datasource.js';
import { LdapStorageRepository, type LdapStorageRepositoryOptions } from './ldap-storage-repository.js';
import {
  BASE_DN,
  createFakeLdapOps,
  type FakeLdapEntry,
  ldapContractCase,
  normaliseDn,
  provisionBaseDn,
} from './testing/index.js';

runStorageRepositoryContract(ldapContractCase);

// The repository runs against the shared in-memory fake in `./testing`,
// wrapped to count calls and record the last search filter.

let entries: Map<string, FakeLdapEntry>; // keyed by normalised DN
let mockOps: LdapOps;
let searchCount: number;
let bulkOpsCount: number;
let lastFilter: string | null = null;

// ---------------------------------------------------------------------------
// Serializer registry
// ---------------------------------------------------------------------------

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 100 };

const makeRepo = (options: Partial<LdapStorageRepositoryOptions> = {}): LdapStorageRepository =>
  new LdapStorageRepository({
    dataSource: new LdapDataSource({ ops: mockOps }),
    baseDn: BASE_DN,
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
    ...options,
  });

/** Makes every call of `method` throw an error with `name`, as a client does. */
const failing = (method: keyof LdapOps, name: string): void => {
  mockOps = {
    ...mockOps,
    [method]: async () => {
      const err = new Error(`${method} failed`);
      err.name = name;
      throw err;
    },
  };
};

beforeEach(async () => {
  const fake = createFakeLdapOps();
  entries = fake.entries;
  searchCount = 0;
  bulkOpsCount = 0;
  lastFilter = null;
  mockOps = {
    ...fake.ops,
    search: options => {
      searchCount += 1;
      lastFilter = options.filter;
      return fake.ops.search(options);
    },
    bulkOps: operations => {
      bulkOpsCount += 1;
      return fake.ops.bulkOps(operations);
    },
  };
  await provisionBaseDn(fake.ops);
});

afterEach(() => {
  entries.clear();
});

// ---------------------------------------------------------------------------
// Helper tests
// ---------------------------------------------------------------------------

describe('buildDn / parseDn', () => {
  it('round-trips RDNs in LDAP right-to-left order', () => {
    const dn = buildDn(BASE_DN, [['ou', 'notes'], ['cn', 'hello.md']]);
    expect(dn).toBe(`cn=hello.md,ou=notes,${BASE_DN}`);
    const parsed = parseDn(dn);
    expect(parsed.map(r => `${r.attribute}=${r.value}`)).toEqual([
      'cn=hello.md',
      'ou=notes',
      'ou=cms',
      'dc=example',
      'dc=com',
    ]);
  });

  it('escapes RDN values per RFC 4514', () => {
    const dn = buildDn(BASE_DN, [['cn', 'name,with=special;chars']]);
    // Escaped chars: `,` → `\,`, `=` → `\=`, `;` → `\;`.
    expect(dn).toBe(`cn=name\\,with\\=special\\;chars,${BASE_DN}`);
  });
});

describe('LDAP filter builders', () => {
  it('builds equality, AND, OR filters', () => {
    expect(eqFilter('cn', 'hello')).toBe('(cn=hello)');
    expect(eqFilter('cn', 'with*star')).toBe('(cn=with\\2astar)');
    expect(andFilter(eqFilter('cn', 'a'), eqFilter('ou', 'b')))
      .toBe('(&(cn=a)(ou=b))');
    expect(orFilter(eqFilter('cn', 'a'), eqFilter('cn', 'b')))
      .toBe('(|(cn=a)(cn=b))');
  });
});

// ---------------------------------------------------------------------------
// Repository tests
// ---------------------------------------------------------------------------

describe('LdapStorageRepository', () => {
  it('createObject stores an entry at the right DN with the right objectClass', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    // The entry's entryCSN surfaces as revisionId.
    const csn = entries.get(normaliseDn(`cn=hello.md,ou=notes,${BASE_DN}`))?.operational['entryCSN'];
    expect(csn).toBeDefined();
    expect(created.metadata?.revisionId).toBe(csn);

    // Verify the on-wire entry.
    const stored = entries.get(normaliseDn(`cn=hello.md,ou=notes,${BASE_DN}`));
    expect(stored?.attributes['objectClass']).toEqual(['top', 'contentiaFile']);
    expect(stored?.attributes['cn']).toEqual(['hello.md']);
    expect(stored?.attributes['contentiaParent']).toEqual(['notes']);
    expect(stored?.attributes['contentiaExtension']).toEqual(['md']);
    expect(stored?.attributes['contentiaContent']).toEqual(['hi']);

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('createObject auto-creates ancestor OUs (LDAP requires parent entries to exist)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'a/b/c/deep', content: { body: 'x' } }),
    );
    // All three intermediate OUs were materialised.
    expect(entries.has(normaliseDn(`ou=a,${BASE_DN}`))).toBe(true);
    expect(entries.has(normaliseDn(`ou=b,ou=a,${BASE_DN}`))).toBe(true);
    expect(entries.has(normaliseDn(`ou=c,ou=b,ou=a,${BASE_DN}`))).toBe(true);
    // And the leaf file.
    expect(entries.has(normaliseDn(`cn=deep.md,ou=c,ou=b,ou=a,${BASE_DN}`))).toBe(true);
  });

  it('extension-free key resolution uses a single OR-filter search', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    searchCount = 0;
    lastFilter = null;
    await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    // The repository emits a single search with the OR'd cn filter.
    // We have md + json registered as extensions.
    expect(lastFilter).toBe('(&(objectClass=contentiaFile)(|(cn=hello.md)(cn=hello.json)))');
    expect(searchCount).toBe(1);
  });

  it('createObject rejects duplicates via LdapEntryAlreadyExists → EntryAlreadyExistsError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('updateObject uses `replace` operation in modify()', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' } }),
    );
    const stored = entries.get(normaliseDn(`cn=x.md,ou=notes,${BASE_DN}`));
    expect(stored?.attributes['contentiaContent']).toEqual(['b']);
  });

  it('removeAtoms ships as ONE bulkOps call with N `del` actions', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    bulkOpsCount = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // *The* distinctive trait — exactly one bulkOps call regardless of N.
    expect(bulkOpsCount).toBe(1);
    // Files gone; ancestor OUs preserved.
    expect(entries.has(normaliseDn(`cn=a.md,ou=notes,${BASE_DN}`))).toBe(false);
    expect(entries.has(normaliseDn(`ou=notes,${BASE_DN}`))).toBe(true);
  });

  it('removeAtoms reports missing keys as skipped without aborting', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty LDAP OU (folder) via bulkOps del and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    const folderDn = normaliseDn('ou=empty-folder,' + BASE_DN);
    expect(entries.has(folderDn)).toBe(true);

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(entries.has(folderDn)).toBe(false);
  });

  it('removeAtoms emits ForbiddenError for a non-empty LDAP OU (folder with file entries)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.data).toHaveLength(0);
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    // OU must still exist.
    const folderDn = normaliseDn('ou=notes,' + BASE_DN);
    expect(entries.has(folderDn)).toBe(true);
  });

  it('removeAtoms emits ForbiddenError for a non-empty LDAP OU (folder with sub-folder)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'parent/child' }));

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['parent']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
  });

  it('listAtomSummaries uses scope=one against the parent OU', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    // A deeper file (`notes/sub/c`) creates an `ou=sub` OU.
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/sub/c', content: { body: 'c' } }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
    // `notes/sub/c` is NOT a child of `notes` directly — should not appear.
  });

  it('createFolder creates an OU entry', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    const stored = entries.get(normaliseDn(`ou=empty,${BASE_DN}`));
    expect(stored?.attributes['objectClass']).toEqual(['top', 'organizationalUnit', 'contentiaFolder']);
    const folder = await ContentiaTask.runPromise(repo.getFolder('empty'));
    expect(folder.type).toBe('folder');
  });

  it('createFolder is idempotent (LdapEntryAlreadyExists swallowed)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    // Just the one entry — no duplicate, no error.
    expect([...entries.keys()].filter(k => k.startsWith('ou=twice,'))).toHaveLength(1);
  });

  it('getFolder fails for a missing OU', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found/i);
  });

  it('filter escaping protects against LDAP injection via filenames', async () => {
    // A filename with parens / asterisk / backslash should be escaped per
    // RFC 4515 in the filter sent over the wire.
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      // Note: cn doesn't allow special chars by default in some LDAP servers;
      // but we *test* the filter escaping behaviour by including a
      // *star* in the name. Our escape produces \2a — the parser decodes it.
      repo.createObject({ type: 'object', key: 'a*b', content: { body: 'x' } }),
    );
    searchCount = 0;
    lastFilter = null;
    await ContentiaTask.runPromise(repo.getObject('a*b'));
    // The wire filter must escape `*` so it isn't interpreted as wildcard.
    expect(lastFilter).toContain('\\2a');
    expect(lastFilter).not.toMatch(/cn=a\*b\./); // unescaped form must not appear
  });
});

describe('LdapStorageRepository: root-level entries', () => {
  it('omits the parent attribute at the root, since servers reject an empty value', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'hello', content: { body: 'hi' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'top' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top/nested', content: { body: 'n' } }));

    expect(entries.get(normaliseDn(`cn=hello.md,${BASE_DN}`))?.attributes).not.toHaveProperty('contentiaParent');
    expect(entries.get(normaliseDn(`ou=top,${BASE_DN}`))?.attributes).not.toHaveProperty('contentiaParent');
    expect(entries.get(normaliseDn(`cn=nested.md,ou=top,${BASE_DN}`))?.attributes['contentiaParent']).toEqual([
      'top',
    ]);

    const fetched = await ContentiaTask.runPromise(repo.getObject('hello'));
    expect(fetched).toMatchObject({ key: 'hello', content: { body: 'hi' } });
  });
});

describe('LdapStorageRepository: failed lookups', () => {
  it('createObject fails with the mapped error and adds nothing when the lookup search fails', async () => {
    let adds = 0;
    const add = mockOps.add;
    mockOps = { ...mockOps, add: (dn, attributes) => (adds += 1, add(dn, attributes)) };
    failing('search', 'LdapConnectionFailed');
    const repo = makeRepo();

    await expect(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(adds).toBe(0);
  });

  it('getObject and getAtom fail with the mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    );
    failing('search', 'LdapConnectionFailed');
    const repo = makeRepo();

    await expect(ContentiaTask.runPromise(repo.getObject('notes/x'))).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    await expect(ContentiaTask.runPromise(repo.getAtom('notes/x'))).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(ContentiaTask.runPromise(repo.getFolder('notes'))).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('removeAtoms fails with the mapped error instead of reporting keys as missing', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }),
    );
    failing('search', 'LdapConnectionFailed');

    await expect(ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['notes/x']))).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(entries.has(normaliseDn(`cn=x.md,ou=notes,${BASE_DN}`))).toBe(true);
  });

  it('a depth listing fails with the mapped error when a nested search fails', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/sub/c', content: { body: 'c' } }),
    );
    const search = mockOps.search;
    const subDn = normaliseDn(`ou=sub,ou=notes,${BASE_DN}`);
    mockOps = {
      ...mockOps,
      search: async options => {
        if (normaliseDn(options.base) !== subDn || options.scope !== 'one') return search(options);
        const err = new Error('connection reset');
        err.name = 'LdapConnectionFailed';
        throw err;
      },
    };

    await expect(
      ContentiaStream.runPromiseCollect(makeRepo().listAtomSummaries('notes', { depth: 2, pagination: PAGE })),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('removeAtoms reports a failed bulk delete as an InternalError, not NotFoundError', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'x' } }));
    mockOps = { ...mockOps, bulkOps: async ops => ops.map(() => ({ status: 'ERR', message: 'busy' })) };

    const result = await ContentiaStream.runPromiseCollect(makeRepo().removeAtoms(['notes/x']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(InternalError);
  });
});

describe('LdapStorageRepository: revisions', () => {
  it('updateObject with the current revisionId succeeds; a stale one fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'notes/x', content: { body: 'b' }, metadata: created.metadata }),
    );
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);

    await expect(
      ContentiaTask.runPromise(
        repo.updateObject({ key: 'notes/x', content: { body: 'c' }, metadata: created.metadata }),
      ),
    ).rejects.toBeInstanceOf(VersionMismatchError);
    const stored = entries.get(normaliseDn(`cn=x.md,ou=notes,${BASE_DN}`));
    expect(stored?.attributes['contentiaContent']).toEqual(['b']);
  });

  it('reports no revisionId when the server does not maintain the revision attribute', async () => {
    const repo = makeRepo({ revisionAttribute: 'uSNChanged' });
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    expect(created.metadata?.revisionId).toBeUndefined();
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(updated.content).toEqual({ body: 'b' });
  });
});
