import * as Effect from 'effect/Effect';

import {
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  NotFoundError,
} from '../../../shared/core/index.js';

import type {
  Atom,
  AtomSummary,
  Capabilities,
  Folder,
  FolderCreate,
  ListAtomsDone,
  ListAtomsOptions,
  RemoveAtomsDone,
  StorageObject,
  StorageObjectCreate,
  StorageObjectUpdate,
} from '../index.js';
import { applyPagination, CompatibilityDate, StorageRepository, unsupportedChanges } from '../index.js';

/**
 * A `StorageRepository` backed by an in-memory `Map`. Intended for use as the
 * stub provider behind impls that compose a `StorageRepository` (e.g.
 * `documents-catalog`, `assets-catalog`) when running their contract
 * tests — those impls' "third-party" is the storage layer itself, so this
 * gives the contract a fast, leak-free backing without depending on the FS
 * impl's filename/extension semantics.
 *
 * Folders are tracked as a separate set of keys; non-empty folders are
 * also implied by the presence of any object whose key starts with `<folder>/`.
 * Listings return both kinds, like a filesystem does.
 */
export class InMemoryStorageRepository extends StorageRepository {
  private readonly objects = new Map<string, StorageObject>();
  private readonly folders = new Set<string>();

  getCapabilities(): ContentiaTask.ContentiaTask<Capabilities> {
    return ContentiaTask.succeed<Capabilities>({
      compatibilityDate: CompatibilityDate.make('2026-05-11'),
      fileExtensions: {
        supported: false,
        description: 'In-memory storage has no notion of file extensions.',
      },
      pagination: {
        supported: true,
        description: 'Naive in-memory slicing by offset/limit.',
        styles: { offset: true, page: true, cursor: false },
      },
      changes: unsupportedChanges,
      writePreconditions: {
        description: 'Each write checks and applies its precondition synchronously, in one turn of the event loop. '
          + 'Objects carry no revisionId.',
        ifAbsent: 'enforced',
        ifVersion: 'unsupported',
        ifEmpty: 'enforced',
      },
    });
  }

  getObject(key: string): ContentiaTask.ContentiaTask<StorageObject> {
    const v = this.objects.get(key);
    if (!v) return ContentiaTask.fail(new NotFoundError(`Not found: ${key}`));
    return ContentiaTask.succeed(v);
  }

  createObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    if (this.objects.has(create.key)) {
      return ContentiaTask.fail(new EntryAlreadyExistsError(`Already exists: ${create.key}`));
    }
    const now = new Date().toISOString();
    const obj: StorageObject = {
      type: 'object',
      key: create.key,
      content: (create.content ?? {}) as StorageObject['content'],
      createdAt: now,
      updatedAt: now,
    };
    this.objects.set(create.key, obj);
    return ContentiaTask.succeed(obj);
  }

  createOrUpdateObject(create: StorageObjectCreate): ContentiaTask.ContentiaTask<StorageObject> {
    const existing = this.objects.get(create.key);
    const now = new Date().toISOString();
    const obj: StorageObject = {
      type: 'object',
      key: create.key,
      content: (create.content ?? {}) as StorageObject['content'],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.objects.set(create.key, obj);
    return ContentiaTask.succeed(obj);
  }

  updateObject(update: StorageObjectUpdate): ContentiaTask.ContentiaTask<StorageObject> {
    const existing = this.objects.get(update.key);
    if (!existing) return ContentiaTask.fail(new NotFoundError(`Not found: ${update.key}`));
    const updated: StorageObject = {
      ...existing,
      content: (update.content ?? existing.content) as StorageObject['content'],
      updatedAt: new Date().toISOString(),
    };
    this.objects.set(update.key, updated);
    return ContentiaTask.succeed(updated);
  }

  /** Removes objects and empty folders; a folder with anything in it is refused. */
  removeAtoms(keys: readonly string[]): ContentiaStream.ContentiaStream<string, RemoveAtomsDone> {
    return ContentiaStream.make<string, RemoveAtomsDone>(emit =>
      Effect.gen({ self: this }, function*() {
        let removed = 0;
        let skipped = 0;
        for (const key of keys) {
          if (this.objects.delete(key)) {
            yield* emit.data(key);
            removed += 1;
            continue;
          }
          const hasChildren = [...this.objects.keys(), ...this.folders].some(k => k.startsWith(`${key}/`));
          if (hasChildren) {
            yield* emit.recoverableError(new ForbiddenError(`Folder "${key}" is not empty`));
            skipped += 1;
          } else if (this.folders.delete(key)) {
            yield* emit.data(key);
            removed += 1;
          } else {
            skipped += 1;
          }
        }
        return { removed, skipped };
      })
    );
  }

  getFolder(key: string): ContentiaTask.ContentiaTask<Folder> {
    const exists = this.folders.has(key)
      || [...this.objects.keys()].some(k => k.startsWith(`${key}/`));
    if (!exists) return ContentiaTask.fail(new NotFoundError(`Folder not found: ${key}`));
    const now = new Date().toISOString();
    return ContentiaTask.succeed({ type: 'folder', key, createdAt: now, updatedAt: now } as Folder);
  }

  createFolder(create: FolderCreate): ContentiaTask.ContentiaTask<Folder> {
    this.folders.add(create.key);
    const now = new Date().toISOString();
    return ContentiaTask.succeed({
      type: 'folder',
      key: create.key,
      createdAt: now,
      updatedAt: now,
    } as Folder);
  }

  getAtom(key: string): ContentiaTask.ContentiaTask<Atom> {
    const obj = this.objects.get(key);
    if (obj) return ContentiaTask.succeed(obj as Atom);
    if (this.folders.has(key) || [...this.objects.keys()].some(k => k.startsWith(`${key}/`))) {
      const now = new Date().toISOString();
      return ContentiaTask.succeed({ type: 'folder', key, createdAt: now, updatedAt: now } as Atom);
    }
    return ContentiaTask.fail(new NotFoundError(`Atom not found: ${key}`));
  }

  /** Every folder: the created ones, plus each folder above an object or a created folder. */
  private folderKeys(): Set<string> {
    const keys = new Set(this.folders);
    for (const key of [...this.folders, ...this.objects.keys()]) {
      const segments = key.split('/');
      for (let i = 1; i < segments.length; i++) keys.add(segments.slice(0, i).join('/'));
    }
    return keys;
  }

  /** Whether `key` sits under `folderKey`, at most `depth` levels down. */
  private inListing(key: string, folderKey: string, depth: number): boolean {
    const prefix = folderKey ? (folderKey.endsWith('/') ? folderKey : folderKey + '/') : '';
    if (prefix && !key.startsWith(prefix)) return false;
    const maxDepth = (folderKey ? folderKey.split('/').length : 0) + depth;
    return key.split('/').length <= maxDepth;
  }

  listAtoms(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<Atom, ListAtomsDone> {
    const now = new Date().toISOString();
    const all: Atom[] = [];
    for (const [k, v] of this.objects.entries()) {
      if (this.inListing(k, folderKey, options.depth)) all.push(v as Atom);
    }
    for (const k of this.folderKeys()) {
      if (this.inListing(k, folderKey, options.depth)) {
        all.push({ type: 'folder', key: k, createdAt: now, updatedAt: now } as Atom);
      }
    }
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const total = all.length;
    const page = applyPagination(all, options.pagination);
    return page.length > 0
      ? ContentiaStream.succeedMany(page, { total })
      : ContentiaStream.empty({ total });
  }

  listAtomSummaries(
    folderKey: string,
    options: ListAtomsOptions,
  ): ContentiaStream.ContentiaStream<AtomSummary, ListAtomsDone> {
    const now = new Date().toISOString();
    const all: AtomSummary[] = [];
    for (const [k, v] of this.objects.entries()) {
      if (!this.inListing(k, folderKey, options.depth)) continue;
      all.push({
        type: 'object-summary',
        key: v.key,
        createdAt: v.createdAt,
        updatedAt: v.updatedAt,
      } as AtomSummary);
    }
    for (const k of this.folderKeys()) {
      if (this.inListing(k, folderKey, options.depth)) {
        all.push({ type: 'folder-summary', key: k, createdAt: now, updatedAt: now } as AtomSummary);
      }
    }
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const total = all.length;
    const page = applyPagination(all, options.pagination);
    return page.length > 0
      ? ContentiaStream.succeedMany(page, { total })
      : ContentiaStream.empty({ total });
  }
}
