# LDAP

`contentia/storage/ldap` is a `StorageRepository` on an LDAP directory. Folders are
`organizationalUnit` entries and objects are entries under them, so the content tree is the
directory tree.

The adapter doesn't bundle an LDAP client. It talks to a structural `LdapOps` interface with five
methods (`search`, `add`, `modify`, `del`, `bulkOps`), which you implement over `ldapjs`, a DSMLv2
or HTTP gateway, or any other client.

## Usage

```ts
import { markdownSerializer } from 'contentia/serializers/markdown';
import { LdapDataSource, type LdapOps, LdapStorageRepository } from 'contentia/storage/ldap';

const ops: LdapOps = createLdapOps(); // your wrapper around ldapjs or another client

const repo = new LdapStorageRepository({
  dataSource: new LdapDataSource({ ops }),
  baseDn: 'ou=cms,dc=example,dc=com',
  serializerRegistry: { md: markdownSerializer },
  defaultFileExtension: 'md',
});

await repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } });
```

### Options

| Option                 | Required | Default                                                                                          | Description                                                                                   |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `dataSource`           | yes      | —                                                                                                | An `LdapDataSource` wrapping your `LdapOps`.                                                  |
| `baseDn`               | yes      | —                                                                                                | DN all entries live under, e.g. `ou=cms,dc=example,dc=com`. The base entry is never modified. |
| `serializerRegistry`   | yes      | —                                                                                                | Maps file extension → `StorageSerializer`.                                                    |
| `defaultFileExtension` | yes      | —                                                                                                | Extension used for new objects when no other one is determined.                               |
| `fileObjectClass`      | no       | `'contentiaFile'`                                                                                | `objectClass` of object entries.                                                              |
| `folderObjectClass`    | no       | `'contentiaFolder'`                                                                              | Auxiliary `objectClass` added to folder OUs.                                                  |
| `contentAttribute`     | no       | `'contentiaContent'`                                                                             | Attribute holding the serialized content.                                                     |
| `parentAttribute`      | no       | `'contentiaParent'`                                                                              | Attribute holding the parent folder path.                                                     |
| `extensionAttribute`   | no       | `'contentiaExtension'`                                                                           | Attribute holding the file extension.                                                         |
| `ignoreList`           | no       | `['**/.keep', '**/.DS_Store', '**/Thumbs.db', '**/desktop.ini', '**/.catalog', '**/.contentia']` | [Glob patterns](../../domain/storage/README.md#ignore-lists) excluded from listings.          |
| `determineExtension`   | no       | `defaultDetermineExtension`                                                                      | Overrides how the extension of a new object is chosen.                                        |

### `LdapOps` contract

- `search` returns `[]` when nothing matches, including when the base DN doesn't exist. It never
  throws "no such object".
- `del` and `modify` on a missing DN throw an error with `name: 'LdapNoSuchObject'`.
- `add` on an existing DN throws an error with `name: 'LdapEntryAlreadyExists'`.
- Connection failures throw an error with `name: 'LdapConnectionFailed'`.
- `bulkOps` runs a list of `add` / `modify` / `del` operations and returns one
  `{ status: 'OK' | 'ERR', message? }` per operation. Plain LDAP has no multi-entry transaction (RFC
  5805 transactions are server-dependent), so most implementations run the operations one by one.

## Data model

The key `notes/hello` with extension `md` is stored at:

```
cn=hello.md,ou=notes,ou=cms,dc=example,dc=com
```

```ldif
dn: cn=hello.md,ou=notes,ou=cms,dc=example,dc=com
objectClass: top
objectClass: contentiaFile
cn: hello.md
contentiaParent: notes
contentiaExtension: md
contentiaContent: hi

dn: ou=notes,ou=cms,dc=example,dc=com
objectClass: top
objectClass: organizationalUnit
objectClass: contentiaFolder
ou: notes
contentiaParent:
```

The repository doesn't extend your schema. Add the attribute types and object classes once (use your
own OID prefix; `1.3.6.1.4.1.99999` is a placeholder):

```ldif
attributetype ( 1.3.6.1.4.1.99999.1.1
  NAME 'contentiaParent'
  DESC 'Contentia: parent folder path'
  EQUALITY caseExactMatch
  SYNTAX 1.3.6.1.4.1.1466.115.121.1.15
  SINGLE-VALUE )

attributetype ( 1.3.6.1.4.1.99999.1.2
  NAME 'contentiaExtension'
  DESC 'Contentia: file extension'
  EQUALITY caseExactMatch
  SYNTAX 1.3.6.1.4.1.1466.115.121.1.15
  SINGLE-VALUE )

attributetype ( 1.3.6.1.4.1.99999.1.3
  NAME 'contentiaContent'
  DESC 'Contentia: serialized content'
  EQUALITY caseExactMatch
  SYNTAX 1.3.6.1.4.1.1466.115.121.1.15
  SINGLE-VALUE )

objectclass ( 1.3.6.1.4.1.99999.2.1
  NAME 'contentiaFile' SUP top STRUCTURAL
  MUST ( cn $ contentiaParent $ contentiaExtension )
  MAY ( contentiaContent ) )

objectclass ( 1.3.6.1.4.1.99999.2.2
  NAME 'contentiaFolder' SUP top AUXILIARY
  MUST ( ou )
  MAY ( contentiaParent ) )
```

If you rename the object classes or attributes through the options, rename them here too.

## Behaviour notes

- **Lookups.** An extension-free key resolves with one `one`-scope search on the parent OU, OR-ing
  every registered extension: `(&(objectClass=contentiaFile)(|(cn=hello.md)(cn=hello.json)))`.
- **Listings.** One `one`-scope search on the folder's OU returns its direct children. Listing a
  folder that doesn't exist completes empty, with no warning, as long as `search` follows the
  contract above.
- **Folders.** LDAP needs a parent entry before a child can be added, so `createObject` and
  `createFolder` add any missing ancestor OUs first.
- **Updates.** `updateObject` is an LDAP `modify` that replaces the content attribute in place.
- **Timestamps and revisions.** Entries carry no timestamps here: `createdAt` and `updatedAt` are
  the Unix epoch. `metadata.revisionId` is the entry's DN, which doesn't change on update.
- **Deletes.** `removeAtoms` resolves every key, then deletes all objects and empty folders in one
  `bulkOps` call. A non-empty folder is skipped with a recoverable `ForbiddenError`, a missing key
  or a failed operation with a recoverable `NotFoundError`.
- **Escaping.** Filter values are escaped per RFC 4515 (`\`, `*`, `(`, `)`, NUL) and RDN values per
  RFC 4514, so a key like `a*b` matches literally. `escapeFilterValue`, `eqFilter`, `andFilter`,
  `orFilter`, `buildDn` and `parseDn` are exported for your own queries.
- **Capabilities.** Pagination is in-memory offset/page slicing over the search results; the paged
  results control (RFC 2696) isn't used, so a large folder comes back in one search. Cursor
  pagination and `subscribeChanges` are not supported.

## Errors

`LdapDataSource` maps what `LdapOps` throws by the error's `name`:

| Thrown `name`            | Error                     |
| ------------------------ | ------------------------- |
| `LdapNoSuchObject`       | `NotFoundError`           |
| `LdapEntryAlreadyExists` | `EntryAlreadyExistsError` |
| `LdapConnectionFailed`   | `ServiceUnavailableError` |
| anything else            | `InternalError`           |

The object lookup behind `getObject`, `updateObject` and `createObject` treats a failed search as a
missing object, so a search error there surfaces as `NotFoundError` (or lets `createObject` go
ahead). `getAtom` on a key that is neither an object nor a folder fails with `BadRequestError`.
