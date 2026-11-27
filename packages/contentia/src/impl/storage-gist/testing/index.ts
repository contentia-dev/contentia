import type { StorageContractCase } from 'contentia/storage/testing';

import { GistStorageRepository } from '../gist-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory GitHub Gist API. Handles GET + PATCH /gists/{id} and the
// `raw_url` host, and models what GitHub documents
// (https://docs.github.com/en/rest/gists/gists#truncation):
//
// - each file's `content` holds at most 1 MB; past that the file is flagged
//   `truncated` and the full content is served at `raw_url`, on another host;
// - the file list holds at most 300 files; past that the gist is flagged
//   `truncated`;
// - the revision in `history` changes only when a PATCH changes the gist;
// - a file set to blank content is treated as missing: an existing file is
//   deleted, a new one is rejected with 422;
// - filenames can't contain `/`.
// ---------------------------------------------------------------------------

export const GIST_ID = 'contract-test-gist';
export const API_URL = 'https://mock.github.contract';
export const RAW_HOST = 'https://gist.githubusercontent.mock';
export const GIST_TOKEN = 'gh_pat_test';

export interface MockGistFile {
  readonly filename: string;
  readonly content: string;
}

export interface MockGistOptions {
  /** Bytes of each file's content GitHub returns inline. GitHub: 1 MB. */
  readonly maxInlineBytes?: number;
  /** Files GitHub lists per gist. GitHub: 300. */
  readonly maxListedFiles?: number;
}

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

const truncateToBytes = (s: string, max: number): string => {
  const bytes = new TextEncoder().encode(s);
  return bytes.length <= max ? s : new TextDecoder().decode(bytes.slice(0, max));
};

export const createMockGist = (options: MockGistOptions = {}) => {
  const maxInlineBytes = options.maxInlineBytes ?? 1024 * 1024;
  const maxListedFiles = options.maxListedFiles ?? 300;
  const files = new Map<string, MockGistFile>();
  const createdAt = new Date('2026-01-01').toISOString();
  let updatedAt = createdAt;
  let revisionCounter = 1;
  const history: string[] = [`v${revisionCounter.toString().padStart(8, '0')}`];
  const requests: RecordedRequest[] = [];
  let patchCount = 0;

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const rawUrlFor = (filename: string) =>
    `${RAW_HOST}/octocat/${GIST_ID}/raw/${history[0]}/${encodeURIComponent(filename)}`;

  const gistResponse = () => {
    const sorted = [...files.values()].sort((a, b) => a.filename.localeCompare(b.filename));
    const listed = sorted.slice(0, maxListedFiles);
    return {
      id: GIST_ID,
      created_at: createdAt,
      updated_at: updatedAt,
      history: history.map(version => ({ version })),
      truncated: sorted.length > maxListedFiles,
      files: Object.fromEntries(listed.map(f => {
        const size = byteLength(f.content);
        return [f.filename, {
          filename: f.filename,
          content: truncateToBytes(f.content, maxInlineBytes),
          size,
          raw_url: rawUrlFor(f.filename),
          truncated: size > maxInlineBytes,
        }];
      })),
    };
  };

  const validationFailed = (message: string) =>
    json({ message: 'Validation Failed', errors: [{ resource: 'Gist', field: 'files', code: message }] }, 422);

  const fetchImpl: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : input.toString();
    const url = new URL(href);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    requests.push({ url: href, method, headers });

    if (href.startsWith(`${RAW_HOST}/`)) {
      const filename = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const file = files.get(filename);
      if (!file || method !== 'GET') return new Response('404: Not Found', { status: 404 });
      return new Response(file.content, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    if (!href.startsWith(API_URL)) return new Response('unknown host', { status: 502 });
    if (headers['Authorization'] !== `Bearer ${GIST_TOKEN}`) {
      return json({ message: 'Requires authentication' }, 401);
    }
    if (url.pathname !== `/gists/${GIST_ID}`) return json({ message: 'Not Found' }, 404);

    if (method === 'GET') return json(gistResponse());

    if (method === 'PATCH') {
      patchCount += 1;
      const body = JSON.parse((init?.body as string) ?? '{}') as {
        files?: Record<string, { content?: string } | null>,
      };
      const changes = Object.entries(body.files ?? {});
      if (changes.length === 0) return validationFailed('missing_field');
      // Validate the whole delta first: GitHub applies a PATCH whole or not at all.
      for (const [filename, value] of changes) {
        if (filename.includes('/')) return validationFailed('invalid');
        const blank = value === null || value.content === undefined || value.content.trim() === '';
        if (blank && !files.has(filename)) return validationFailed('missing_field');
      }
      let changed = false;
      for (const [filename, value] of changes) {
        const content = value?.content;
        if (content === undefined || content.trim() === '') {
          files.delete(filename);
          changed = true;
        } else if (files.get(filename)?.content !== content) {
          files.set(filename, { filename, content });
          changed = true;
        }
      }
      if (changed) {
        revisionCounter += 1;
        history.unshift(`v${revisionCounter.toString().padStart(8, '0')}`);
        updatedAt = new Date(Date.parse(createdAt) + revisionCounter * 1000).toISOString();
      }
      return json(gistResponse());
    }

    return json({ message: 'Not Found' }, 404);
  };

  return {
    fetch: fetchImpl,
    files,
    requests,
    patchCount: () => patchCount,
    /** Put a file in the gist directly, as another client would. */
    seed: (filename: string, content: string) => {
      files.set(filename, { filename, content });
      revisionCounter += 1;
      history.unshift(`v${revisionCounter.toString().padStart(8, '0')}`);
    },
  };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
  },
});

export const gistContractCase: StorageContractCase = {
  name: 'GistStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createMockGist();
    return new GistStorageRepository({
      gistId: GIST_ID,
      auth: { token: GIST_TOKEN },
      apiUrl: API_URL,
      fetch: mock.fetch,
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
