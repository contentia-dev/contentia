import type { StorageContractCase } from 'contentia/storage/testing';

import type { BlobDownload, BlobEntry, BlobOps, BlobProperties, BlobWriteConditions } from '../blob-datasource.js';
import { AzureBlobStorageRepository } from '../blob-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory BlobOps — satisfies the BlobOps interface directly so no Azure
// SDK is involved. It holds to the Blob service's behaviour:
//
//  - `listByHierarchy` reproduces hierarchy listing: blobs with a further
//    delimiter after the prefix surface once as a common prefix instead.
//  - Every upload gets a new ETag. `upload` checks its conditions against the
//    blob as it is when the upload applies: `ifNoneMatch: '*'` on an existing
//    blob fails with 409 `BlobAlreadyExists` (what the live service answers,
//    not the 412 its conditional-headers page lists), an `ifMatch` that isn't
//    the current ETag (or names a missing blob) with 412 `ConditionNotMet`.
//  - Errors are shaped like the SDK's `RestError`: `statusCode` and `code`.
//
// State is isolated per `createMockBlobOps()` call.
// ---------------------------------------------------------------------------

export interface MockBlob {
  content: string;
  contentType: string;
  etag: string;
  lastModified: Date;
}

export interface MockBlobOps {
  readonly ops: BlobOps;
  /** Blob name → stored blob. */
  readonly store: Map<string, MockBlob>;
  /**
   * Run `hook` once, just before the next upload is applied: an upload the
   * hook makes lands between the caller's reads and its write. The hook is
   * cleared before it runs, so its own uploads go straight through.
   */
  readonly beforeNextUpload: (hook: () => Promise<void> | void) => void;
}

const restError = (statusCode: number, code: string, message: string): Error =>
  Object.assign(new Error(message), { name: 'RestError', statusCode, code });

/** Why `conditions` refuse an upload over `existing`, or `null` when they hold. */
const unmetCondition = (existing: MockBlob | undefined, conditions: BlobWriteConditions | undefined): Error | null => {
  if (conditions?.ifNoneMatch !== undefined) {
    if (conditions.ifNoneMatch === '*' && existing) {
      return restError(409, 'BlobAlreadyExists', 'The specified blob already exists.');
    }
    if (conditions.ifNoneMatch !== '*' && existing?.etag === conditions.ifNoneMatch) {
      return restError(412, 'ConditionNotMet', 'The condition specified using HTTP conditional header(s) is not met.');
    }
  }
  if (conditions?.ifMatch !== undefined && existing?.etag !== conditions.ifMatch) {
    return restError(412, 'ConditionNotMet', 'The condition specified using HTTP conditional header(s) is not met.');
  }
  return null;
};

export const createMockBlobOps = (): MockBlobOps => {
  const store = new Map<string, MockBlob>();
  let etagCounter = 0;
  const newEtag = (): string => `"etag-${(++etagCounter).toString(36)}"`;
  let nextUploadHook: (() => Promise<void> | void) | undefined;

  const ops: BlobOps = {
    async exists(name: string): Promise<boolean> {
      return store.has(name);
    },

    async download(name: string): Promise<BlobDownload> {
      const blob = store.get(name);
      if (!blob) throw restError(404, 'BlobNotFound', 'The specified blob does not exist.');
      return {
        content: blob.content,
        properties: {
          contentLength: new TextEncoder().encode(blob.content).byteLength,
          lastModified: blob.lastModified,
          etag: blob.etag,
          contentType: blob.contentType,
        },
      };
    },

    async upload(
      name: string,
      content: string,
      contentType: string,
      conditions?: BlobWriteConditions,
    ): Promise<BlobProperties> {
      if (nextUploadHook) {
        const hook = nextUploadHook;
        nextUploadHook = undefined;
        await hook();
      }
      const unmet = unmetCondition(store.get(name), conditions);
      if (unmet) throw unmet;
      const etag = newEtag();
      const lastModified = new Date();
      store.set(name, { content, contentType, etag, lastModified });
      return {
        contentLength: new TextEncoder().encode(content).byteLength,
        lastModified,
        etag,
        contentType,
      };
    },

    async delete(name: string): Promise<void> {
      store.delete(name);
    },

    async *listByHierarchy(prefix: string, delimiter: string): AsyncIterable<BlobEntry> {
      const seen = new Set<string>();
      for (const name of [...store.keys()].sort()) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const idx = rest.indexOf(delimiter);
        if (idx === -1) {
          yield { kind: 'blob', name };
        } else {
          const dirPrefix = prefix + rest.slice(0, idx + 1);
          if (!seen.has(dirPrefix)) {
            seen.add(dirPrefix);
            yield { kind: 'prefix', name: dirPrefix };
          }
        }
      }
    },
  };

  return {
    ops,
    store,
    beforeNextUpload: hook => {
      nextUploadHook = hook;
    },
  };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const azureContractCase: StorageContractCase = {
  name: 'AzureBlobStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    return new AzureBlobStorageRepository({
      ops: createMockBlobOps().ops,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
