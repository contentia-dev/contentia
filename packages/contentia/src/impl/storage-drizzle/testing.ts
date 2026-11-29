import type { StorageContractCase } from '../../domain/storage/testing/index.js';

import {
  type DrizzleStorageCallbacks,
  type DrizzleStorageQueryBuilders,
  DrizzleStorageRepository,
  type StorageModel,
} from './storage-repository.js';

type Cond =
  | { kind: 'eq', key: string }
  | { kind: 'revisionEq', revision: string }
  | { kind: 'startsWith', prefix: string }
  | { kind: 'depthGt', depth: number }
  | { kind: 'depthLte', depth: number }
  | { kind: 'and', children: Cond[] };

const matches = (row: StorageModel, cond: Cond): boolean => {
  if (cond.kind === 'eq') return row.key === cond.key;
  if (cond.kind === 'revisionEq') return row.revision === cond.revision;
  if (cond.kind === 'startsWith') return row.key.startsWith(cond.prefix);
  if (cond.kind === 'depthGt') return row.depth > cond.depth;
  if (cond.kind === 'depthLte') return row.depth <= cond.depth;
  return cond.children.every(c => matches(row, c));
};

/**
 * In-memory backing store driving the Drizzle abstractions. The repository
 * never sees a real database; it only knows about the callbacks/builders it
 * was given. This exercises every code path that depends on those callbacks
 * being honoured.
 *
 * It models the table the README requires: `key` is unique, so inserting a
 * key that exists rejects, as a UNIQUE constraint violation does. `update`
 * applies to the rows matching `where` at the moment it runs, as a single
 * UPDATE statement does.
 */
export const makeInMemoryDrizzleStore = () => {
  const rows: StorageModel[] = [];

  const queryBuilders: DrizzleStorageQueryBuilders = {
    keyEquals: value => ({ kind: 'eq', key: value }) as Cond,
    revisionEquals: value => ({ kind: 'revisionEq', revision: value }) as Cond,
    keyStartsWith: prefix => ({ kind: 'startsWith', prefix }) as Cond,
    depthGt: value => ({ kind: 'depthGt', depth: value }) as Cond,
    depthLte: value => ({ kind: 'depthLte', depth: value }) as Cond,
    and: (...children) => ({ kind: 'and', children: children as Cond[] }) as Cond,
  };

  const callbacks: DrizzleStorageCallbacks = {
    async insert({ values }) {
      if (rows.some(r => r.key === values.key)) {
        throw new Error(`UNIQUE constraint failed: storage.key (${values.key})`);
      }
      rows.push({ ...values });
      return [{ ...values }];
    },
    async update({ where, values }) {
      const cond = where as Cond;
      const updated: StorageModel[] = [];
      for (let i = 0; i < rows.length; i += 1) {
        if (matches(rows[i]!, cond)) {
          rows[i] = { ...rows[i]!, ...values };
          updated.push({ ...rows[i]! });
        }
      }
      return updated;
    },
    async delete({ where }) {
      const cond = where as Cond;
      const removed: StorageModel[] = [];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (matches(rows[i]!, cond)) {
          removed.push(rows[i]!);
          rows.splice(i, 1);
        }
      }
      return removed;
    },
    async select({ where, limit, offset }) {
      const cond = where as Cond;
      const out = rows.filter(r => matches(r, cond));
      out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const sliced = offset ? out.slice(offset) : out;
      return limit ? sliced.slice(0, limit) : sliced;
    },
    async count({ where }) {
      const cond = where as Cond;
      return rows.filter(r => matches(r, cond)).length;
    },
  };

  return { queryBuilders, callbacks, rows };
};

export const drizzleStorageContractCase: StorageContractCase = {
  name: 'DrizzleStorageRepository (in-memory builders)',
  makeRepo: async () => {
    const { queryBuilders, callbacks } = makeInMemoryDrizzleStore();
    return new DrizzleStorageRepository({ queryBuilders, callbacks });
  },
  // listAtoms is a plain `key LIKE prefix%` query — a nonexistent folder just
  // matches zero rows, same as an existing-but-empty one. See LCMS-1004.
  missingFolderBehavior: 'silent',
};
