import type { StorageContractCase } from 'contentia/storage/testing';

import type { BlobEntry, BlobOps, BlobProperties } from '../blob-datasource.js';
import { AzureBlobStorageRepository } from '../blob-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory BlobOps — satisfies the BlobOps interface directly so no Azure
// SDK is involved. `listByHierarchy` reproduces Azure's hierarchy listing:
// blobs with a further delimiter after the prefix surface once as a common
// prefix instead. State is isolated per `createMockBlobOps()` call.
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
}

export const createMockBlobOps = (): MockBlobOps => {
  const store = new Map<string, MockBlob>();
  let etagCounter = 0;
  const newEtag = (): string => `"etag-${(++etagCounter).toString(36)}"`;

  const ops: BlobOps = {
    async exists(name: string): Promise<boolean> {
      return store.has(name);
    },

    async getProperties(name: string): Promise<BlobProperties | null> {
      const blob = store.get(name);
      if (!blob) return null;
      return {
        contentLength: new TextEncoder().encode(blob.content).byteLength,
        lastModified: blob.lastModified,
        etag: blob.etag,
        contentType: blob.contentType,
      };
    },

    async download(name: string): Promise<string> {
      const blob = store.get(name);
      if (!blob) throw Object.assign(new Error(`BlobNotFound: ${name}`), { code: 'BlobNotFound', statusCode: 404 });
      return blob.content;
    },

    async upload(name: string, content: string, contentType: string): Promise<BlobProperties> {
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

  return { ops, store };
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
