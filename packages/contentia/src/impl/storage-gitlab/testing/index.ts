import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { GitlabStorageRepository } from '../gitlab-storage-repository.js';

const PROJECT_ID = '42';
const BRANCH = 'main';
const API_URL = 'https://gl.test/api/v4';

interface MockFile {
  /** Base64, as the files API returns it. */
  content: string;
  blob_id: string;
  last_commit_id: string;
  committed_date: string;
  created_date: string;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const refused = (message: string) => json({ message }, 400);

const utf8ToBase64 = (text: string): string => {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const base64ToUtf8 = (b64: string): string =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));

/**
 * In-memory GitLab REST v4 server for the files, tree and commits endpoints the
 * datasource uses. Writes follow GitLab's rules:
 *
 * - `POST` on an existing file: 400 `A file with this name already exists`.
 * - `PUT`/`DELETE` with a `last_commit_id`: GitLab's `file_has_changed?`. It compares
 *   the last commit that touched the path on the branch with the last commit that
 *   touched it as of `last_commit_id`, and refuses with a 400 when they differ. An
 *   unknown commit id is not checked, as in GitLab.
 * - `PUT`/`DELETE` on a missing file: 400 `A file with this name doesn't exist`.
 *
 * `interleaveAfterRead(path, fn)` runs `fn` once, right after the next file `GET` of
 * `path` is answered: another writer acting between the repository's check and its
 * write.
 */
export const createInMemoryGitlab = (options: { projectId?: string } = {}) => {
  const projectId = options.projectId ?? PROJECT_ID;
  const files = new Map<string, MockFile>();
  /** Every commit that touched a path, deletions included, in commit order. */
  const pathHistory = new Map<string, number[]>();
  const afterRead = new Map<string, () => void>();
  let commitCounter = 0;

  const commit = (path: string): string => {
    commitCounter += 1;
    pathHistory.set(path, [...(pathHistory.get(path) ?? []), commitCounter]);
    return `commit-${commitCounter}`;
  };

  const commitNumber = (id: string): number | undefined => {
    const match = /^commit-(\d+)$/.exec(id);
    const n = match ? Number(match[1]) : undefined;
    return n !== undefined && n >= 1 && n <= commitCounter ? n : undefined;
  };

  /** `Gitlab::Git::Commit.last_for_path`: the last commit at or before `upTo` that touched `path`. */
  const lastForPath = (path: string, upTo: number): number | undefined =>
    (pathHistory.get(path) ?? []).filter(n => n <= upTo).at(-1);

  /** GitLab's `file_has_changed?(path, commit_id)`. */
  const fileHasChanged = (path: string, lastCommitId: unknown): boolean => {
    if (typeof lastCommitId !== 'string') return false;
    const fromBranch = lastForPath(path, commitCounter);
    if (fromBranch === undefined) return false;
    const upTo = commitNumber(lastCommitId);
    if (upTo === undefined) return false;
    const fromCommitId = lastForPath(path, upTo);
    if (fromCommitId === undefined) return false;
    return fromBranch !== fromCommitId;
  };

  const put = (path: string, base64: string): void => {
    const now = new Date().toISOString();
    const existing = files.get(path);
    files.set(path, {
      content: base64,
      blob_id: `blob-${path}-${commitCounter + 1}`,
      last_commit_id: commit(path),
      committed_date: now,
      created_date: existing?.created_date ?? now,
    });
  };

  /** Another writer's commit: stores `text` at `path`. */
  const writeFile = (path: string, text: string): void => put(path, utf8ToBase64(text));

  /** The file's text on the branch, or `undefined`. */
  const readText = (path: string): string | undefined => {
    const file = files.get(path);
    return file ? base64ToUtf8(file.content) : undefined;
  };

  const interleaveAfterRead = (path: string, fn: () => void): void => {
    afterRead.set(path, fn);
  };

  const segmentsOf = (path: string): string[] => path.split('/').filter(s => s.length > 0);

  const directChildren = (parent: string): Array<{ name: string, path: string, type: 'tree' | 'blob' }> => {
    const parentSegs = segmentsOf(parent);
    const seenDirs = new Set<string>();
    const out: Array<{ name: string, path: string, type: 'tree' | 'blob' }> = [];
    for (const path of files.keys()) {
      const segs = segmentsOf(path);
      if (parentSegs.length >= segs.length) continue;
      if (parentSegs.some((seg, i) => segs[i] !== seg)) continue;
      if (segs.length === parentSegs.length + 1) {
        out.push({ name: segs[segs.length - 1], path: segs.join('/'), type: 'blob' });
      } else {
        const dirSegs = segs.slice(0, parentSegs.length + 1);
        const dirPath = dirSegs.join('/');
        if (!seenDirs.has(dirPath)) {
          seenDirs.add(dirPath);
          out.push({ name: dirSegs[dirSegs.length - 1], path: dirPath, type: 'tree' });
        }
      }
    }
    return out;
  };

  const getFile = (filePath: string): Response => {
    const file = files.get(filePath);
    if (!file) return json({ message: '404 File Not Found' }, 404);
    return json({
      file_path: filePath,
      file_name: filePath.split('/').pop(),
      encoding: 'base64',
      content: file.content,
      blob_id: file.blob_id,
      commit_id: file.last_commit_id,
      last_commit_id: file.last_commit_id,
      size: file.content.length,
    });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    const projectPrefix = `/api/v4/projects/${projectId}`;
    const body = (): Record<string, unknown> => JSON.parse((init?.body as string) ?? '{}') as Record<string, unknown>;

    const fileMatch = pathname.match(
      new RegExp(`^${projectPrefix.replace(/\//g, '\\/')}\\/repository\\/files\\/(.+)$`),
    );
    if (fileMatch) {
      const filePath = decodeURIComponent(fileMatch[1]);
      if (method === 'GET') {
        try {
          return getFile(filePath);
        } finally {
          const hook = afterRead.get(filePath);
          afterRead.delete(filePath);
          hook?.();
        }
      }
      if (method === 'POST') {
        if (files.has(filePath)) return refused('A file with this name already exists');
        const b = body();
        put(filePath, String(b.content ?? ''));
        return json({ file_path: filePath, branch: b.branch }, 201);
      }
      if (method === 'PUT') {
        const b = body();
        if (fileHasChanged(filePath, b.last_commit_id)) {
          return refused('You are attempting to update a file that has changed since you started editing it.');
        }
        if (!files.has(filePath)) return refused("A file with this name doesn't exist");
        put(filePath, String(b.content ?? files.get(filePath)!.content));
        return json({ file_path: filePath, branch: b.branch });
      }
      if (method === 'DELETE') {
        const b = body();
        if (fileHasChanged(filePath, b.last_commit_id)) {
          return refused('You are attempting to delete a file that has been previously updated.');
        }
        if (!files.has(filePath)) return refused("A file with this name doesn't exist");
        files.delete(filePath);
        commit(filePath);
        return new Response(null, { status: 204 });
      }
    }

    if (pathname === `${projectPrefix}/repository/tree` && method === 'GET') {
      const path = url.searchParams.get('path') ?? '';
      const perPage = Number(url.searchParams.get('per_page') ?? '20');
      const page = Number(url.searchParams.get('page') ?? '1');
      const entries = directChildren(path);
      if (entries.length === 0 && path !== '') {
        const isPrefix = [...files.keys()].some(p => p.startsWith(`${path}/`));
        if (!isPrefix) return json({ message: '404 Tree Not Found' }, 404);
      }
      const start = (page - 1) * perPage;
      const slice = entries.slice(start, start + perPage);
      const totalPages = Math.max(1, Math.ceil(entries.length / perPage));
      const nextPage = page < totalPages ? String(page + 1) : '';
      return json(
        slice.map(e => ({ id: `tree-${e.path}`, name: e.name, type: e.type, path: e.path, mode: '100644' })),
        200,
        {
          'X-Total': String(entries.length),
          'X-Total-Pages': String(totalPages),
          'X-Page': String(page),
          'X-Per-Page': String(perPage),
          'X-Next-Page': nextPage,
        },
      );
    }

    if (pathname === `${projectPrefix}/repository/commits` && method === 'GET') {
      const path = url.searchParams.get('path') ?? '';
      const file = files.get(path);
      if (!file) return json([], 200, { 'X-Total-Pages': '0' });
      return json(
        [{
          id: file.last_commit_id,
          committed_date: file.committed_date,
          authored_date: file.committed_date,
          created_at: file.committed_date,
        }],
        200,
        { 'X-Total-Pages': '1' },
      );
    }

    return json({ unhandled: `${method} ${pathname}` }, 501);
  };

  return { files, fetch: fetchImpl, writeFile, readText, interleaveAfterRead };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const gitlabContractCase: StorageContractCase = {
  name: 'GitlabStorageRepository',
  // A missing folder surfaces as a recoverableError (NotFoundError). See LCMS-1004.
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const server = createInMemoryGitlab();
    return new GitlabStorageRepository({
      projectId: PROJECT_ID,
      branch: BRANCH,
      apiUrl: API_URL,
      auth: { token: 'glpat-test' },
      fetch: server.fetch,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
