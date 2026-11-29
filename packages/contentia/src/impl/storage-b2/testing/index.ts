import type { StorageContractCase } from 'contentia/storage/testing';

import type { B2FileVersion } from '../b2-datasource.js';
import { B2DataSource } from '../b2-datasource.js';
import { B2StorageRepository } from '../b2-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Backblaze B2 native API, following B2's documented semantics for
// the endpoints `B2DataSource` calls:
//
//   POST <authorize>/b2api/v3/b2_authorize_account   Basic auth
//   POST <api>/b2api/v3/b2_get_upload_url            account token
//   POST <upload-url>                                 upload token + SHA-1
//   POST <api>/b2api/v3/b2_list_file_names            account token
//   POST <api>/b2api/v3/b2_list_file_versions         account token
//   POST <api>/b2api/v3/b2_delete_file_version        account token
//   GET  <download>/file/<bucket>/<name>              account token
//
// - Every upload adds a version; a name's latest version is what downloads
//   and `b2_list_file_names` see, and deleting it makes the previous one
//   current again.
// - Listings return at most 1000 entries per call (`maxFileCount` defaults to
//   100) and continue through `nextFileName` (and `nextFileId` for
//   versions). With a `delimiter`, subfolders come back once each as
//   `action: 'folder'` entries with null ids.
// - Uploads are rejected unless `X-Bz-Content-Sha1` matches the body.
// - File names are percent-encoded; a download path with `%2F` is rejected,
//   as B2 doesn't accept an encoded `/` in a URL path.
// - A missing version on delete is a 400 `file_not_present`; a missing file
//   on download is a 404.
//
// Anything else answers 501, so a datasource change that relies on more of
// B2 fails loudly instead of passing against a fake that ignores it.
// ---------------------------------------------------------------------------

export const B2_FAKE = {
  authorizeUrl: 'https://api.backblazeb2.test',
  apiUrl: 'https://api005.backblazeb2.test',
  downloadUrl: 'https://f005.backblazeb2.test',
  uploadUrlPrefix: 'https://pod-005.backblazeb2.test/upload',
  keyId: 'b2_key_test',
  applicationKey: 'b2_app_test',
  accountToken: 'b2_account_token_xyz',
  bucketId: 'bkt-contentia',
  bucketName: 'contentia-bucket',
} as const;

/** Most entries one list call returns, whatever `maxFileCount` asks for. */
const MAX_PAGE = 1000;
const DEFAULT_PAGE = 100;

/** One stored version of a file name. */
export interface B2FakeVersion {
  readonly fileId: string;
  readonly fileName: string;
  readonly action: 'upload' | 'hide';
  readonly content: string;
  readonly contentType: string;
  readonly contentSha1: string;
  readonly uploadTimestamp: number;
}

export interface B2Fake {
  /** `fetch` that serves the B2 API from memory. */
  readonly fetch: typeof fetch;
  /** Versions per file name, newest first. */
  readonly versions: Map<string, B2FakeVersion[]>;
  /** Upload tokens handed out by `b2_get_upload_url`. */
  readonly uploadTokens: Set<string>;
  /** Calls per endpoint (`b2_authorize_account`, `upload`, `download`, …). */
  readonly calls: Map<string, number>;
  /** Headers of the last upload, for asserting on request shape. */
  lastUploadHeaders: Record<string, string> | null;
  /** Store a version directly, bypassing the API. */
  seed(fileName: string, content: string, contentType?: string): B2FakeVersion;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const b2Error = (status: number, code: string, message = code): Response => json({ status, code, message }, status);

/** B2's percent-decoding: `+` is a space, `%XX` a UTF-8 byte. */
const decodeB2 = (encoded: string): string => decodeURIComponent(encoded.replace(/\+/g, '%20'));

const sha1Hex = async (content: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(content));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

const toFileVersion = (version: B2FakeVersion): B2FileVersion => ({
  fileId: version.fileId,
  fileName: version.fileName,
  action: version.action,
  contentLength: new TextEncoder().encode(version.content).byteLength,
  contentSha1: version.action === 'upload' ? version.contentSha1 : null,
  contentType: version.contentType,
  uploadTimestamp: version.uploadTimestamp,
});

const folderEntry = (fileName: string): B2FileVersion => ({
  fileId: null,
  fileName,
  action: 'folder',
  contentLength: 0,
  contentSha1: null,
  contentType: null,
  uploadTimestamp: 0,
});

/** B2 orders names by their UTF-8 bytes. */
const compareNames = (a: string, b: string): number => {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return x.length - y.length;
};

const pageSize = (maxFileCount: number | undefined): number =>
  Math.min(maxFileCount === undefined || maxFileCount === 0 ? DEFAULT_PAGE : maxFileCount, MAX_PAGE);

export const createB2Fake = (): B2Fake => {
  const versions = new Map<string, B2FakeVersion[]>();
  const uploadTokens = new Set<string>();
  const calls = new Map<string, number>();
  let fileIdCounter = 0;
  let clock = Date.parse('2026-01-01T00:00:00Z');

  const count = (endpoint: string) => calls.set(endpoint, (calls.get(endpoint) ?? 0) + 1);

  const store = (fileName: string, content: string, contentType: string, contentSha1: string): B2FakeVersion => {
    clock += 1000;
    const version: B2FakeVersion = {
      fileId: `4_z${(++fileIdCounter).toString().padStart(20, '0')}`,
      fileName,
      action: 'upload',
      content,
      contentType,
      contentSha1,
      uploadTimestamp: clock,
    };
    versions.set(fileName, [version, ...(versions.get(fileName) ?? [])]);
    return version;
  };

  const sortedNames = (prefix: string): string[] =>
    [...versions.keys()].filter(name => name.startsWith(prefix)).sort(compareNames);

  const listFileNames = (body: {
    prefix?: string,
    startFileName?: string,
    maxFileCount?: number,
    delimiter?: string,
  }): Response => {
    const prefix = body.prefix ?? '';
    const entries: B2FileVersion[] = [];
    const seenFolders = new Set<string>();
    for (const name of sortedNames(prefix)) {
      const latest = versions.get(name)![0]!;
      if (latest.action === 'hide') continue;
      const cut = body.delimiter ? name.indexOf(body.delimiter, prefix.length) : -1;
      if (cut === -1) {
        entries.push(toFileVersion(latest));
        continue;
      }
      const folder = name.slice(0, cut + body.delimiter!.length);
      if (!seenFolders.has(folder)) {
        seenFolders.add(folder);
        entries.push(folderEntry(folder));
      }
    }
    const start = body.startFileName ?? '';
    const remaining = entries.filter(entry => compareNames(entry.fileName, start) >= 0);
    const size = pageSize(body.maxFileCount);
    const files = remaining.slice(0, size);
    return json({ files, nextFileName: remaining[size]?.fileName ?? null });
  };

  const listFileVersions = (body: {
    prefix?: string,
    startFileName?: string,
    startFileId?: string,
    maxFileCount?: number,
  }): Response => {
    if (body.startFileId !== undefined && body.startFileName === undefined) {
      return b2Error(400, 'bad_request', 'startFileId requires startFileName');
    }
    const all = sortedNames(body.prefix ?? '').flatMap(name => versions.get(name)!);
    let from = 0;
    if (body.startFileName !== undefined) {
      const start = body.startFileName;
      from = all.findIndex(v =>
        compareNames(v.fileName, start) > 0
        || (v.fileName === start && (body.startFileId === undefined || v.fileId === body.startFileId))
      );
      if (from === -1) from = all.length;
    }
    const size = pageSize(body.maxFileCount);
    const page = all.slice(from, from + size);
    const next = all[from + size];
    return json({
      files: page.map(toFileVersion),
      nextFileName: next?.fileName ?? null,
      nextFileId: next?.fileId ?? null,
    });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    const apiCall = (name: string) => url === `${B2_FAKE.apiUrl}/b2api/v3/${name}` && method === 'POST';
    const body = (): Record<string, unknown> => JSON.parse(init?.body as string) as Record<string, unknown>;

    if (url === `${B2_FAKE.authorizeUrl}/b2api/v3/b2_authorize_account` && method === 'POST') {
      count('b2_authorize_account');
      if (headers['Authorization'] !== `Basic ${btoa(`${B2_FAKE.keyId}:${B2_FAKE.applicationKey}`)}`) {
        return b2Error(401, 'bad_auth_token', 'bad credentials');
      }
      return json({
        apiInfo: { storageApi: { apiUrl: B2_FAKE.apiUrl, downloadUrl: B2_FAKE.downloadUrl } },
        authorizationToken: B2_FAKE.accountToken,
      });
    }

    if (url.startsWith(`${B2_FAKE.uploadUrlPrefix}/`) && method === 'POST') {
      count('upload');
      fake.lastUploadHeaders = headers;
      const token = url.slice(B2_FAKE.uploadUrlPrefix.length + 1);
      if (!uploadTokens.has(token) || headers['Authorization'] !== token) {
        return b2Error(401, 'bad_auth_token');
      }
      const rawName = headers['X-Bz-File-Name'] ?? '';
      if (/%2f/i.test(rawName)) return b2Error(400, 'bad_request', 'File names must not encode "/"');
      const content = typeof init?.body === 'string' ? init.body : '';
      const declared = (headers['X-Bz-Content-Sha1'] ?? '').toLowerCase();
      const actual = await sha1Hex(content);
      if (declared !== actual) {
        return b2Error(400, 'bad_request', `Sha1 did not match data received: declared=${declared} actual=${actual}`);
      }
      const version = store(decodeB2(rawName), content, headers['Content-Type'] ?? 'b2/x-auto', actual);
      return json(toFileVersion(version));
    }

    const downloadPrefix = `${B2_FAKE.downloadUrl}/file/${B2_FAKE.bucketName}/`;
    if (url.startsWith(downloadPrefix) && method === 'GET') {
      count('download');
      if (headers['Authorization'] !== B2_FAKE.accountToken) return b2Error(401, 'bad_auth_token');
      const rawName = url.slice(downloadPrefix.length);
      if (/%2f/i.test(rawName)) return b2Error(400, 'bad_request', 'Encoded "/" in the file name');
      const latest = versions.get(decodeB2(rawName))?.[0];
      if (!latest || latest.action === 'hide') return b2Error(404, 'not_found', 'File not present');
      return new Response(latest.content, { status: 200, headers: { 'content-type': latest.contentType } });
    }

    const accountApi = ['b2_get_upload_url', 'b2_list_file_names', 'b2_list_file_versions', 'b2_delete_file_version'];
    const endpoint = accountApi.find(apiCall);
    if (!endpoint) return b2Error(501, 'unhandled', `${method} ${url}`);
    count(endpoint);
    if (headers['Authorization'] !== B2_FAKE.accountToken) return b2Error(401, 'bad_auth_token');
    const request = body();
    if (endpoint !== 'b2_delete_file_version' && request['bucketId'] !== B2_FAKE.bucketId) {
      return b2Error(400, 'bad_bucket_id', `Invalid bucketId: ${String(request['bucketId'])}`);
    }

    switch (endpoint) {
      case 'b2_get_upload_url': {
        const token = `b2_upload_${uploadTokens.size + 1}_${Math.random().toString(36).slice(2, 10)}`;
        uploadTokens.add(token);
        return json({ uploadUrl: `${B2_FAKE.uploadUrlPrefix}/${token}`, authorizationToken: token });
      }
      case 'b2_list_file_names':
        return listFileNames(request);
      case 'b2_list_file_versions':
        if (request['delimiter'] !== undefined) return b2Error(501, 'unhandled', 'delimiter on list_file_versions');
        return listFileVersions(request);
      default: {
        const { fileName, fileId } = request as { fileName: string, fileId: string };
        const list = versions.get(fileName) ?? [];
        if (!list.some(v => v.fileId === fileId)) {
          return b2Error(400, 'file_not_present', `File not present: ${fileName} ${fileId}`);
        }
        const rest = list.filter(v => v.fileId !== fileId);
        if (rest.length === 0) versions.delete(fileName);
        else versions.set(fileName, rest);
        return json({ fileId, fileName });
      }
    }
  };

  const fake: B2Fake = {
    fetch: fetchImpl,
    versions,
    uploadTokens,
    calls,
    lastUploadHeaders: null,
    seed: (fileName, content, contentType = 'text/plain') => store(fileName, content, contentType, 'seeded'),
  };
  return fake;
};

/** A `B2DataSource` pointed at `fake`, optionally through a `fetch` wrapper. */
export const fakeB2DataSource = (fake: B2Fake, fetchImpl: typeof fetch = fake.fetch): B2DataSource =>
  new B2DataSource({
    auth: { keyId: B2_FAKE.keyId, applicationKey: B2_FAKE.applicationKey },
    bucketId: B2_FAKE.bucketId,
    bucketName: B2_FAKE.bucketName,
    authorizeUrl: B2_FAKE.authorizeUrl,
    fetch: fetchImpl,
  });

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const backblazeContractCase: StorageContractCase = {
  name: 'B2StorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    return new B2StorageRepository({
      dataSource: fakeB2DataSource(createB2Fake()),
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
