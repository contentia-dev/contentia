import * as Cause from 'effect/Cause';
import * as Result from 'effect/Result';

import {
  ContentiaError,
  type ContentiaResult,
  EntryAlreadyExistsError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  QuotaExceededError,
  VersionMismatchError,
} from 'contentia/core';
import type { Key } from 'contentia/storage';

import type { WebStorageEntry } from '../../domain/entities/web-storage-entry.js';

/**
 * Resolves the backing Web `Storage` object on demand. Called lazily — never
 * at import time or at repository-construction time — so the module and a
 * constructed-but-unused repository stay SSR-safe.
 */
export type WebStorageProvider = () => Storage;

/** The JSON envelope persisted at each physical Web Storage key. */
interface WebStorageEnvelope {
  /** The serialized document body, produced by the object's `StorageSerializer`. */
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** Marker file name used to represent an explicitly-created, possibly-empty folder. */
const FOLDER_MARKER = '.keep';

/**
 * The revision of a stored entry: a cyrb53 hash of its raw stored string, which carries the body
 * and the `updatedAt` of the write. Not cryptographic; it only has to tell two stored states apart.
 */
const revisionOf = (raw: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
};

const isQuotaError = (error: unknown): boolean => {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'QuotaExceededError' || error.code === 22;
  }
  return error instanceof Error && error.name === 'QuotaExceededError';
};

const mapStorageError = (error: unknown, message: string): ContentiaError => {
  // Errors already typed by this module (e.g. `IllegalStateException` from a
  // missing default `Storage` during SSR) pass through unchanged rather than
  // being masked as a generic `InternalError`.
  if (error instanceof ContentiaError) return error;
  if (isQuotaError(error)) {
    return new QuotaExceededError(message, { cause: error, translation: { message: 'storage.web.quotaExceeded' } });
  }
  return new InternalError(message, {
    cause: Cause.fail(error),
    translation: { message: 'storage.web.unexpectedError' },
  });
};

/**
 * `WebStorageDataSource` provides low-level operations for interacting with a Web
 * `Storage`-shaped backing store (`localStorage`, `sessionStorage`, or an
 * injected in-memory shim). Web Storage is a flat key-value store, so this
 * implementation simulates a hierarchical file system the same way
 * `R2DataSource` does for Cloudflare R2:
 *
 * - Folders are represented by key prefixes.
 * - Empty folders are represented by `.keep` marker entries.
 * - File extensions are handled transparently and encoded in the physical key.
 *
 * Every physical key is namespaced as `${namespace}:${logicalKeyWithExtension}`
 * so that repositories sharing one `Storage` under different namespaces never
 * observe each other's keys (or unrelated data already in that `Storage`) — see
 * {@link listPhysicalEntries}, the single point all reads/writes/listings funnel
 * through for the namespace-prefix filter.
 *
 * Each conditional write ({@link createIfAbsent}, {@link update}, {@link deleteAtoms})
 * checks and writes in one synchronous step, with no `await` in between, so
 * nothing else on the same page can interleave. Other tabs and windows of the
 * same origin share `localStorage` without any locking (HTML Standard, Web
 * storage), so their writes still can.
 */
export class WebStorageDataSource {
  constructor(
    private readonly storageProvider: WebStorageProvider,
    private readonly namespace: string,
    private readonly availableExtensions: string[] = [],
  ) {}

  private get storage(): Storage {
    return this.storageProvider();
  }

  private get physicalPrefix(): string {
    return `${this.namespace}:`;
  }

  private normalizeKey(key: Key): Key {
    return key.replace(/^\/+|\/+$/g, '');
  }

  private stripExtension(key: Key): Key {
    for (const ext of this.availableExtensions) {
      if (key.endsWith(`.${ext}`)) return key.slice(0, -(ext.length + 1));
    }
    return key;
  }

  private toPhysicalKey(logicalKeyWithExtension: string): string {
    return `${this.physicalPrefix}${logicalKeyWithExtension}`;
  }

  /** Every physical key in `storage` belonging to this namespace, with the prefix stripped. */
  private listPhysicalEntries(): Array<{ physicalKey: string, logicalKeyWithExtension: string }> {
    const prefix = this.physicalPrefix;
    const store = this.storage;
    const entries: Array<{ physicalKey: string, logicalKeyWithExtension: string }> = [];
    for (let i = 0; i < store.length; i++) {
      const physicalKey = store.key(i);
      if (physicalKey === null || !physicalKey.startsWith(prefix)) continue;
      entries.push({ physicalKey, logicalKeyWithExtension: physicalKey.slice(prefix.length) });
    }
    return entries;
  }

  /** The envelope at `physicalKey` and the raw string it was parsed from; `null` when absent or not an envelope. */
  private readStored(physicalKey: string): { envelope: WebStorageEnvelope, raw: string } | null {
    const raw = this.storage.getItem(physicalKey);
    if (raw === null) return null;
    try {
      return { envelope: JSON.parse(raw) as WebStorageEnvelope, raw };
    } catch {
      return null;
    }
  }

  private readEnvelope(physicalKey: string): WebStorageEnvelope | null {
    return this.readStored(physicalKey)?.envelope ?? null;
  }

  private physicalKeyFor(key: Key, extension: string): { physicalKey: string, logicalKey: string } {
    const keyWithoutExt = this.stripExtension(this.normalizeKey(key));
    const logicalWithExt = extension ? `${keyWithoutExt}.${extension}` : keyWithoutExt;
    return { physicalKey: this.toPhysicalKey(logicalWithExt), logicalKey: keyWithoutExt };
  }

  private writeEnvelope(physicalKey: string, content: string, existing: WebStorageEnvelope | null): void {
    const now = new Date().toISOString();
    const envelope: WebStorageEnvelope = {
      body: content,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.storage.setItem(physicalKey, JSON.stringify(envelope));
  }

  private resolveKeyWithExtension(
    key: Key,
  ): { physicalKey: string, logicalKey: string, extension: string } | null {
    const normalized = this.normalizeKey(key);
    const keyWithoutExt = this.stripExtension(normalized);
    for (const ext of this.availableExtensions) {
      const logicalWithExt = ext ? `${keyWithoutExt}.${ext}` : keyWithoutExt;
      const physicalKey = this.toPhysicalKey(logicalWithExt);
      if (this.readEnvelope(physicalKey) !== null) {
        return { physicalKey, logicalKey: keyWithoutExt, extension: ext };
      }
    }
    return null;
  }

  /** Check if an object exists with any of the available extensions. Returns the extension if found. */
  async findExistingObjectExtension(key: Key): Promise<string | null> {
    try {
      const resolved = this.resolveKeyWithExtension(key);
      return resolved?.extension ?? null;
    } catch {
      return null;
    }
  }

  /** The stored body, and the revision of the same read. */
  async getObjectContents(
    key: Key,
  ): Promise<ContentiaResult<{ content: string, key: string, extension: string, revision: string }>> {
    try {
      const resolved = this.resolveKeyWithExtension(key);
      const stored = resolved ? this.readStored(resolved.physicalKey) : null;
      if (!resolved || !stored) {
        return Result.fail(
          new NotFoundError(`Object at ${key} does not exist`, {
            translation: { message: 'storage.web.fileNotFound' },
          }),
        );
      }
      return Result.succeed({
        content: stored.envelope.body,
        key: resolved.logicalKey,
        extension: resolved.extension,
        revision: revisionOf(stored.raw),
      });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to read object at ${key}`));
    }
  }

  async getObjectMeta(key: Key): Promise<
    ContentiaResult<{ createdAt: Date, updatedAt: Date, key: string, extension: string }>
  > {
    try {
      const resolved = this.resolveKeyWithExtension(key);
      if (!resolved) {
        return Result.fail(
          new NotFoundError(`Object at ${key} does not exist`, {
            translation: { message: 'storage.web.fileNotFound' },
          }),
        );
      }
      const envelope = this.readEnvelope(resolved.physicalKey);
      if (!envelope) {
        return Result.fail(
          new NotFoundError(`Object at ${key} does not exist`, {
            translation: { message: 'storage.web.fileNotFound' },
          }),
        );
      }
      return Result.succeed({
        createdAt: new Date(envelope.createdAt),
        updatedAt: new Date(envelope.updatedAt),
        key: resolved.logicalKey,
        extension: resolved.extension,
      });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to read metadata for object at ${key}`));
    }
  }

  /**
   * A "folder" has no physical record on its own; its existence is implied by
   * any physical key beginning with `${key}/`, or by an explicit `.keep`
   * marker written by {@link createFolder}. Timestamps are synthesized (the
   * flat store keeps none for a synthetic folder).
   */
  async getFolderMeta(key: Key): Promise<ContentiaResult<{ createdAt: Date, updatedAt: Date }>> {
    try {
      const normalized = this.normalizeKey(key);
      const prefix = normalized ? `${normalized}/` : '';
      const hasEntries = this.listPhysicalEntries().some(e => e.logicalKeyWithExtension.startsWith(prefix));
      if (!hasEntries) {
        return Result.fail(
          new NotFoundError(`Folder at ${key} does not exist`, {
            translation: { message: 'storage.web.directoryNotFound' },
          }),
        );
      }
      const now = new Date();
      return Result.succeed({ createdAt: now, updatedAt: now });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to read metadata for folder at ${key}`));
    }
  }

  /** List the immediate children of `prefix` (one level — same delimiter semantics as R2's `listDirectory`). */
  async listDirectory(prefix: Key): Promise<ContentiaResult<WebStorageEntry[]>> {
    try {
      const normalizedPrefix = this.normalizeKey(prefix);
      const searchPrefix = normalizedPrefix ? `${normalizedPrefix}/` : '';

      const dirNames = new Set<string>();
      const entries: WebStorageEntry[] = [];
      let hasAnyListing = false;

      for (const { logicalKeyWithExtension } of this.listPhysicalEntries()) {
        if (searchPrefix && !logicalKeyWithExtension.startsWith(searchPrefix)) continue;
        hasAnyListing = true;
        const tail = logicalKeyWithExtension.slice(searchPrefix.length);
        const sepIdx = tail.indexOf('/');
        if (sepIdx !== -1) {
          dirNames.add(tail.slice(0, sepIdx));
          continue;
        }
        // Skip the folder marker itself — it is not a real entry.
        if (tail === FOLDER_MARKER) continue;
        entries.push({ type: 'file', key: `${searchPrefix}${tail}` });
      }

      for (const dirName of dirNames) entries.push({ type: 'dir', key: `${searchPrefix}${dirName}` });

      // A flat store can't distinguish an empty existing folder from a
      // non-existent one unless a `.keep` marker was written — mirrors R2.
      if (!hasAnyListing) {
        return Result.fail(
          new NotFoundError(`Folder at ${prefix} does not exist`, {
            translation: { message: 'storage.web.directoryNotFound' },
          }),
        );
      }

      return Result.succeed(entries);
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to list folder at ${prefix}`));
    }
  }

  /** Write `content` unconditionally, creating the entry or overwriting it. */
  async createOrUpdate(key: Key, content: string, extension: string): Promise<ContentiaResult<{ key: string }>> {
    try {
      const { physicalKey, logicalKey } = this.physicalKeyFor(key, extension);
      this.writeEnvelope(physicalKey, content, this.readEnvelope(physicalKey));
      return Result.succeed({ key: logicalKey });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to write object at ${key}`));
    }
  }

  /**
   * Write `content` only when no object exists at `key` under any extension;
   * otherwise fail with `EntryAlreadyExistsError`. The check and the write are
   * one synchronous step.
   */
  async createIfAbsent(key: Key, content: string, extension: string): Promise<ContentiaResult<{ key: string }>> {
    try {
      const existing = this.resolveKeyWithExtension(key);
      if (existing) {
        return Result.fail(
          new EntryAlreadyExistsError(
            `An object with key "${existing.logicalKey}" already exists with extension .${existing.extension}`,
          ),
        );
      }
      const { physicalKey, logicalKey } = this.physicalKeyFor(key, extension);
      this.writeEnvelope(physicalKey, content, null);
      return Result.succeed({ key: logicalKey });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to write object at ${key}`));
    }
  }

  /**
   * Overwrite the existing object at `key`.`extension` with `content` (or, when
   * `content` is `undefined`, only run the checks). Fails with `NotFoundError`
   * when the object is gone and, when `expectedRevision` is given, with
   * `VersionMismatchError` when the stored revision differs. The checks and the
   * write are one synchronous step.
   */
  async update(
    key: Key,
    extension: string,
    content: string | undefined,
    expectedRevision: string | undefined,
  ): Promise<ContentiaResult<{ key: string }>> {
    try {
      const { physicalKey, logicalKey } = this.physicalKeyFor(key, extension);
      const stored = this.readStored(physicalKey);
      if (!stored) {
        return Result.fail(
          new NotFoundError(`Object at ${key} does not exist`, {
            translation: { message: 'storage.web.fileNotFound' },
          }),
        );
      }
      const current = revisionOf(stored.raw);
      if (expectedRevision !== undefined && current !== expectedRevision) {
        return Result.fail(
          new VersionMismatchError(`Object "${logicalKey}" is at revision ${current}, not ${expectedRevision}`),
        );
      }
      if (content !== undefined) this.writeEnvelope(physicalKey, content, stored.envelope);
      return Result.succeed({ key: logicalKey });
    } catch (error) {
      return Result.fail(mapStorageError(error, `Failed to write object at ${key}`));
    }
  }

  /**
   * Delete atoms by their logical key: an object, or a folder that holds
   * nothing but its `.keep` marker. A folder with anything else in it is
   * refused with a `ForbiddenError` and left untouched. Each key is checked and
   * deleted in one synchronous step.
   */
  async *deleteAtoms(keys: readonly Key[]): AsyncGenerator<ContentiaResult<Key>> {
    for (const key of keys) {
      try {
        yield this.deleteAtom(key);
      } catch (error) {
        yield Result.fail(mapStorageError(error, `Failed to delete atom at ${key}`));
      }
    }
  }

  private deleteAtom(key: Key): ContentiaResult<Key> {
    const resolved = this.resolveKeyWithExtension(key);
    if (resolved) {
      this.storage.removeItem(resolved.physicalKey);
      return Result.succeed(resolved.logicalKey);
    }
    const normalized = this.normalizeKey(key);
    const prefix = normalized ? `${normalized}/` : '';
    const marker = `${prefix}${FOLDER_MARKER}`;
    const inFolder = this.listPhysicalEntries().filter(e => e.logicalKeyWithExtension.startsWith(prefix));
    if (inFolder.length === 0) {
      return Result.fail(
        new NotFoundError(`Atom at ${key} does not exist`, {
          translation: { message: 'storage.web.fileNotFound' },
        }),
      );
    }
    if (inFolder.some(e => e.logicalKeyWithExtension !== marker)) {
      return Result.fail(new ForbiddenError(`Folder "${normalized}" is not empty`));
    }
    for (const entry of inFolder) this.storage.removeItem(entry.physicalKey);
    return Result.succeed(normalized);
  }
}
