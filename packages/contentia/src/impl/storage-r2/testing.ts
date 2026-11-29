import type { StorageContractCase } from '../../domain/storage/testing/index.js';
import { jsonSerializer } from '../../serializers/storage-serializers-json/index.js';

import { R2StorageRepository } from './infrastructure/repositories/r2-storage-repository.js';

/** An object held by {@link InMemoryR2Bucket}. */
export interface InMemoryR2Object {
  key: string;
  body: string;
  uploaded: Date;
  /** Unquoted, as R2 reports `R2Object.etag`. */
  etag: string;
  customMetadata: Record<string, string>;
}

/** The `R2Bucket` methods {@link InMemoryR2Bucket} implements. */
export type InMemoryR2Method = 'head' | 'get' | 'put' | 'delete' | 'list';

interface PutOptions {
  customMetadata?: Record<string, string>;
  httpMetadata?: unknown;
  onlyIf?: R2Conditional | Headers;
}

/**
 * Whether `onlyIf` holds for `current`, the way the Workers runtime evaluates
 * an `R2Conditional`: etags are unquoted (a quoted one is a `TypeError`), and
 * `*` matches any stored object.
 */
const conditionHolds = (onlyIf: R2Conditional, current: InMemoryR2Object | undefined): boolean => {
  for (const etag of [onlyIf.etagMatches, onlyIf.etagDoesNotMatch]) {
    if (etag !== undefined && etag.startsWith('"') && etag.endsWith('"')) {
      throw new TypeError(`Conditional ETag should not be wrapped in quotes (${etag}).`);
    }
  }
  if (onlyIf.uploadedBefore !== undefined || onlyIf.uploadedAfter !== undefined) {
    throw new Error('InMemoryR2Bucket: uploadedBefore / uploadedAfter are not implemented');
  }
  const matches = (etag: string) => current !== undefined && (etag === '*' || etag === current.etag);
  if (onlyIf.etagMatches !== undefined && !matches(onlyIf.etagMatches)) return false;
  if (onlyIf.etagDoesNotMatch !== undefined && matches(onlyIf.etagDoesNotMatch)) return false;
  return true;
};

/**
 * An in-memory stand-in for the Workers `R2Bucket` binding: `head`, `get`,
 * `put`, `delete` (one key or many, idempotent) and `list` (prefix,
 * delimiter, limit, cursor), with custom metadata and a fresh unquoted etag
 * per write.
 *
 * `put` honours `onlyIf` as an `R2Conditional` the way R2 does: when the
 * condition fails it resolves to `null` and stores nothing. The `Headers`
 * form is not implemented and throws. Each call runs to completion before the
 * next starts, so the check and the write are one step, as on R2.
 * {@link beforeNext} runs another writer's call in between two of the
 * repository's.
 */
export class InMemoryR2Bucket {
  readonly store = new Map<string, InMemoryR2Object>();
  private etags = 0;
  private clock = Date.parse('2026-01-01T00:00:00Z');
  private readonly pending = new Map<InMemoryR2Method, () => unknown>();

  /**
   * Run `action` once, just before the next call to `method` is applied: a
   * write from another Worker racing the repository's check and its write.
   */
  beforeNext(method: InMemoryR2Method, action: () => unknown): void {
    this.pending.set(method, action);
  }

  private async interleave(method: InMemoryR2Method): Promise<void> {
    const action = this.pending.get(method);
    if (!action) return;
    this.pending.delete(method);
    await action();
  }

  private describe(obj: InMemoryR2Object) {
    return {
      key: obj.key,
      size: obj.body.length,
      uploaded: obj.uploaded,
      etag: obj.etag,
      httpEtag: `"${obj.etag}"`,
      customMetadata: { ...obj.customMetadata },
    };
  }

  async head(key: string) {
    await this.interleave('head');
    const obj = this.store.get(key);
    return obj ? this.describe(obj) : null;
  }

  async get(key: string) {
    await this.interleave('get');
    const obj = this.store.get(key);
    if (!obj) return null;
    return { ...this.describe(obj), text: async () => obj.body };
  }

  async put(key: string, body: string, options: PutOptions = {}) {
    await this.interleave('put');
    if (options.onlyIf !== undefined) {
      if (options.onlyIf instanceof Headers) {
        throw new Error('InMemoryR2Bucket: the Headers form of onlyIf is not implemented');
      }
      if (!conditionHolds(options.onlyIf, this.store.get(key))) return null;
    }
    // Each write advances the clock so `uploaded` visibly changes.
    this.clock += 1000;
    const obj: InMemoryR2Object = {
      key,
      body,
      uploaded: new Date(this.clock),
      etag: `etag-${++this.etags}`,
      customMetadata: { ...options.customMetadata },
    };
    this.store.set(key, obj);
    return this.describe(obj);
  }

  async delete(keys: string | string[]) {
    await this.interleave('delete');
    for (const key of Array.isArray(keys) ? keys : [keys]) this.store.delete(key);
  }

  async list(opts: { prefix?: string, delimiter?: string, cursor?: string, limit?: number }) {
    await this.interleave('list');
    const prefix = opts.prefix ?? '';
    const delimiter = opts.delimiter;
    const limit = opts.limit ?? 1000;

    const matching = Array.from(this.store.values())
      .filter(o => o.key.startsWith(prefix))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const startIdx = opts.cursor
      ? matching.findIndex(o => o.key === opts.cursor)
      : 0;
    const sliceStart = startIdx === -1 ? matching.length : startIdx;

    const objects: ReturnType<InMemoryR2Bucket['describe']>[] = [];
    const delimitedPrefixSet = new Set<string>();

    let i = sliceStart;
    for (; i < matching.length && objects.length < limit; i++) {
      const o = matching[i];
      if (delimiter) {
        const tail = o.key.slice(prefix.length);
        const sepIdx = tail.indexOf(delimiter);
        if (sepIdx !== -1) {
          delimitedPrefixSet.add(prefix + tail.slice(0, sepIdx + delimiter.length));
          continue;
        }
      }
      objects.push(this.describe(o));
    }

    const truncated = i < matching.length;
    return {
      objects,
      delimitedPrefixes: Array.from(delimitedPrefixSet).sort(),
      truncated,
      cursor: truncated ? matching[i].key : undefined,
    };
  }
}

export const r2StorageContractCase: StorageContractCase = {
  name: 'R2StorageRepository (in-memory R2 stub)',
  makeRepo: async () => {
    const bucket = new InMemoryR2Bucket();
    return new R2StorageRepository(bucket as unknown as R2Bucket, { json: jsonSerializer }, 'json');
  },
  // R2 has no real folder concept; an empty prefix listing is synthesized
  // into a NotFoundError so callers get the same warning contract as FS/WebDAV.
  // See LCMS-1004.
  missingFolderBehavior: 'warning',
};
