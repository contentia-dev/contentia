import type { StorageContractCase } from 'contentia/storage/testing';

import {
  type Filter,
  type MongoCollectionLike,
  MongoDataSource,
  type PipelineStage,
  type StorageDoc,
} from '../mongodb-datasource.js';
import { MongoStorageRepository } from '../mongodb-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory MongoDB fake — all state is local to each InMemoryMongoCollection
// so every makeRepo() call gets a fully isolated store.
//
// The filter evaluator handles exactly the operator subset the repository
// emits:
//   - plain equality:                   {field: value}
//   - null, which (as in MongoDB) also matches a missing field
//   - $in / $eq / $ne:                   {field: {$in: [...]}}
//   - implicit $and (multiple fields):  {f1: v1, f2: v2}
//
// The aggregation pipeline evaluator handles $match, $sort, $project
// (exclusion only), $limit and $skip.
//
// `onceBeforeWrite` runs a hook just before a write is applied, so a test can
// land a concurrent write between the repository's check and its write.
// ---------------------------------------------------------------------------

type Predicate = (doc: StorageDoc) => boolean;

const valueMatches = (docVal: unknown, expected: unknown): boolean => {
  if (expected === null) return docVal === null || docVal === undefined;
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    const ops = expected as Record<string, unknown>;
    for (const [op, opVal] of Object.entries(ops)) {
      if (op === '$in' && Array.isArray(opVal)) {
        if (!opVal.includes(docVal)) return false;
      } else if (op === '$eq') {
        if (docVal !== opVal) return false;
      } else if (op === '$ne') {
        if (docVal === opVal) return false;
      } else {
        throw new Error(`unsupported filter op: ${op}`);
      }
    }
    return true;
  }
  return docVal === expected;
};

const makeFilterPredicate = (filter: Filter): Predicate => {
  const subs: Predicate[] = [];
  for (const [k, v] of Object.entries(filter)) {
    subs.push(doc => valueMatches((doc as unknown as Record<string, unknown>)[k], v));
  }
  return doc => subs.every(p => p(doc));
};

const evaluatePipeline = (docs: StorageDoc[], pipeline: PipelineStage[]): StorageDoc[] => {
  let working = [...docs];
  for (const stage of pipeline) {
    if ('$match' in stage) {
      const pred = makeFilterPredicate(stage.$match);
      working = working.filter(pred);
    } else if ('$sort' in stage) {
      const [field, dir] = Object.entries(stage.$sort)[0]!;
      working.sort((a, b) => {
        const va = String((a as unknown as Record<string, unknown>)[field!] ?? '');
        const vb = String((b as unknown as Record<string, unknown>)[field!] ?? '');
        return dir === 1 ? va.localeCompare(vb) : vb.localeCompare(va);
      });
    } else if ('$project' in stage) {
      working = working.map(doc => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(doc)) {
          if (stage.$project[k] === 0) continue;
          out[k] = v;
        }
        return out as unknown as StorageDoc;
      });
    } else if ('$limit' in stage) {
      working = working.slice(0, stage.$limit);
    } else if ('$skip' in stage) {
      working = working.slice(stage.$skip);
    }
  }
  return working;
};

/** A write the fake is about to apply. */
export type MongoWrite =
  | { readonly op: 'insertOne', readonly doc: StorageDoc }
  | { readonly op: 'replaceOne', readonly filter: Filter, readonly doc: StorageDoc }
  | { readonly op: 'deleteMany', readonly filter: Filter };

export class InMemoryMongoCollection implements MongoCollectionLike<StorageDoc> {
  /** Documents keyed by `_id`. */
  readonly store = new Map<string, StorageDoc>();
  /** How many times each method was called. */
  readonly calls = { findOne: 0, insertOne: 0, replaceOne: 0, deleteMany: 0, countDocuments: 0, aggregate: 0 };
  private readonly writeHooks: Array<{ when: (write: MongoWrite) => boolean, run: () => void }> = [];

  /**
   * Run `run` once, just before the first write that `when` accepts is applied. A change it makes
   * to `store` lands between the repository's check and its write, as a concurrent writer's would.
   */
  onceBeforeWrite(when: (write: MongoWrite) => boolean, run: () => void): void {
    this.writeHooks.push({ when, run });
  }

  private beforeWrite(write: MongoWrite): void {
    const index = this.writeHooks.findIndex(hook => hook.when(write));
    if (index === -1) return;
    const [hook] = this.writeHooks.splice(index, 1);
    hook!.run();
  }

  async findOne(filter: Filter): Promise<StorageDoc | null> {
    this.calls.findOne += 1;
    const pred = makeFilterPredicate(filter);
    for (const doc of this.store.values()) if (pred(doc)) return { ...doc };
    return null;
  }

  async insertOne(doc: StorageDoc) {
    this.calls.insertOne += 1;
    this.beforeWrite({ op: 'insertOne', doc });
    if (this.store.has(doc._id)) {
      const err = Object.assign(new Error(`E11000 duplicate key error: ${doc._id}`), { code: 11000 });
      throw err;
    }
    this.store.set(doc._id, { ...doc });
    return { insertedId: doc._id, acknowledged: true };
  }

  async replaceOne(filter: Filter, doc: StorageDoc, options?: { upsert?: boolean }) {
    this.calls.replaceOne += 1;
    this.beforeWrite({ op: 'replaceOne', filter, doc });
    const pred = makeFilterPredicate(filter);
    let matched = 0;
    for (const [id, d] of this.store) {
      if (pred(d)) {
        this.store.set(id, { ...doc, _id: id });
        matched = 1;
        break;
      }
    }
    if (matched === 0 && options?.upsert) {
      this.store.set(doc._id, { ...doc });
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: doc._id };
    }
    return { matchedCount: matched, modifiedCount: matched };
  }

  async deleteMany(filter: Filter) {
    this.calls.deleteMany += 1;
    this.beforeWrite({ op: 'deleteMany', filter });
    const pred = makeFilterPredicate(filter);
    let deletedCount = 0;
    for (const [id, doc] of [...this.store]) {
      if (pred(doc)) {
        this.store.delete(id);
        deletedCount += 1;
      }
    }
    return { deletedCount };
  }

  async countDocuments(filter: Filter): Promise<number> {
    this.calls.countDocuments += 1;
    const pred = makeFilterPredicate(filter);
    let n = 0;
    for (const doc of this.store.values()) if (pred(doc)) n += 1;
    return n;
  }

  aggregate(pipeline: PipelineStage[]) {
    this.calls.aggregate += 1;
    const snapshot = [...this.store.values()];
    return {
      async toArray() {
        return evaluatePipeline(snapshot, pipeline);
      },
    };
  }
}

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const mongodbContractCase: StorageContractCase = {
  name: 'MongoStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo(): Promise<MongoStorageRepository> {
    const collection = new InMemoryMongoCollection();
    const dataSource = new MongoDataSource({ collection });
    return new MongoStorageRepository({
      dataSource,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
