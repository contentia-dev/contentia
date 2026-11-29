import type { StorageContractCase } from 'contentia/storage/testing';

import { BitbucketStorageRepository } from '../bitbucket-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Bitbucket Cloud API: a branch whose every commit is a snapshot of
// the whole tree. Covers the endpoints the datasource uses:
//   GET  /repositories/{ws}/{repo}/refs/branches/{name}       → branch head
//   GET  /repositories/{ws}/{repo}/src/{ref}/{path}           → file content
//   GET  /repositories/{ws}/{repo}/src/{ref}/{path}?format=meta → file metadata
//   GET  /repositories/{ws}/{repo}/src/{ref}/{path}/          → directory listing
//   POST /repositories/{ws}/{repo}/src                        → commit
// `{ref}` is the branch name or a commit hash, as on Bitbucket. A commit that
// names the branch and a `parents` hash is refused with a 409 unless the parent
// is the branch head, which is how Bitbucket documents `branch` + `parents`.
//
// `interleaveAfterRead(path, fn)` runs `fn` once, right after the next `/src`
// read of `path` (file, meta or listing) is answered: another writer acting
// between the repository's check and its write.
// ---------------------------------------------------------------------------

export interface InMemoryBitbucketOptions {
  readonly workspace?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly apiUrl?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const META_KEYS = new Set(['branch', 'message', 'author', 'files', 'parents']);

export const createInMemoryBitbucket = (options: InMemoryBitbucketOptions = {}) => {
  const workspace = options.workspace ?? 'test-workspace';
  const repoSlug = options.repo ?? 'test-repo';
  const branch = options.branch ?? 'main';
  const apiUrl = options.apiUrl ?? 'https://api.bb.test/2.0';

  const snapshots = new Map<string, Map<string, string>>();
  const commitDates = new Map<string, string>();
  let commitCounter = 0;
  const root = '0'.repeat(40);
  snapshots.set(root, new Map());
  commitDates.set(root, new Date('2026-01-01').toISOString());
  let head = root;
  let lastAuthorization: string | undefined;
  const afterRead = new Map<string, () => void>();

  /** Commit `change` on top of the head; returns the new head. */
  const commitOnHead = (change: (tree: Map<string, string>) => void): string => {
    const tree = new Map(snapshots.get(head));
    change(tree);
    const hash = (++commitCounter).toString(16).padStart(40, '0');
    snapshots.set(hash, tree);
    commitDates.set(hash, new Date().toISOString());
    head = hash;
    return hash;
  };

  /** Another writer's commit: stores `content` at `path`. */
  const writeFile = (path: string, content: string): void => {
    commitOnHead(tree => tree.set(path, content));
  };

  /** The files at the branch head. */
  const headFiles = (): ReadonlyMap<string, string> => snapshots.get(head)!;

  const interleaveAfterRead = (path: string, fn: () => void): void => {
    afterRead.set(path, fn);
  };

  const repoPathname = new URL(
    `${apiUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}`,
  ).pathname;

  const decodeSegments = (encoded: string): string =>
    encoded.split('/').filter(s => s.length > 0).map(decodeURIComponent).join('/');

  const resolveRef = (
    ref: string,
  ): string | undefined => (ref === branch ? head : snapshots.has(ref) ? ref : undefined);

  const readSrc = (ref: string, tree: Map<string, string>, filePath: string, url: URL, isListing: boolean) => {
    if (isListing) {
      const prefix = filePath === '' ? '' : `${filePath}/`;
      const seen = new Set<string>();
      const values: Array<{ type: string, path: string, size?: number, commit: { hash: string } }> = [];
      for (const [name, content] of tree) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash === -1) {
          values.push({
            type: 'commit_file',
            path: name,
            size: new TextEncoder().encode(content).byteLength,
            commit: { hash: ref },
          });
        } else {
          const dir = prefix + rest.slice(0, slash);
          if (!seen.has(dir)) {
            seen.add(dir);
            values.push({ type: 'commit_directory', path: dir, commit: { hash: ref } });
          }
        }
      }
      if (values.length === 0 && filePath !== '') return json({ error: { message: `not found: ${filePath}` } }, 404);
      return json({ values });
    }
    const content = tree.get(filePath);
    if (content === undefined) return json({ error: { message: `not found: ${filePath}` } }, 404);
    if (url.searchParams.get('format') === 'meta') {
      // `commit` is the commit the file was read at, as in Bitbucket's own example.
      return json({
        type: 'commit_file',
        path: filePath,
        size: new TextEncoder().encode(content).byteLength,
        commit: { hash: ref, date: commitDates.get(ref) },
      });
    }
    return new Response(content, { status: 200 });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    lastAuthorization = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (!url.pathname.startsWith(repoPathname)) return json({ error: { message: 'bad url' } }, 404);
    const rest = url.pathname.slice(repoPathname.length);

    if (method === 'GET' && rest === `/refs/branches/${encodeURIComponent(branch)}`) {
      return json({ type: 'branch', name: branch, target: { type: 'commit', hash: head } });
    }

    if (method === 'POST' && rest === '/src') {
      const body = init?.body;
      if (!(body instanceof FormData)) return json({ error: { message: 'expected multipart form data' } }, 400);
      if (body.get('branch') !== branch) {
        return json({ error: { message: `unknown branch: ${body.get('branch')}` } }, 400);
      }
      const parents = body.get('parents');
      if (typeof parents === 'string' && parents !== head) {
        return json({ error: { message: `${parents} is not the tip of ${branch}` } }, 409);
      }
      const puts: Array<[string, string]> = [];
      for (const [key, value] of body.entries()) {
        if (META_KEYS.has(key)) continue;
        puts.push([key, value instanceof Blob ? await value.text() : String(value)]);
      }
      const hash = commitOnHead(tree => {
        for (const path of body.getAll('files')) if (typeof path === 'string') tree.delete(path);
        for (const [path, content] of puts) tree.set(path, content);
      });
      return json({ hash }, 201);
    }

    const srcMatch = rest.match(/^\/src\/([^/]+)(\/.*)?$/);
    if (method === 'GET' && srcMatch) {
      const ref = decodeURIComponent(srcMatch[1]);
      const resolved = resolveRef(ref);
      if (!resolved) return json({ error: { message: `unknown ref: ${ref}` } }, 404);
      const encodedPath = srcMatch[2] ?? '/';
      const filePath = decodeSegments(encodedPath);
      const isListing = encodedPath.endsWith('/');
      try {
        return readSrc(resolved, snapshots.get(resolved)!, filePath, url, isListing);
      } finally {
        const hook = afterRead.get(filePath);
        afterRead.delete(filePath);
        hook?.();
      }
    }

    return json({ error: { message: `unhandled: ${method} ${url.pathname}` } }, 501);
  };

  return { fetch: fetchImpl, headFiles, writeFile, interleaveAfterRead, lastAuth: () => lastAuthorization };
};

const serializerRegistry = {
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as unknown,
  },
};

export const bitbucketContractCase: StorageContractCase = {
  name: 'BitbucketStorageRepository',
  // Matches GitLab: a missing folder surfaces as a recoverableError (NotFoundError).
  // See LCMS-1004.
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const mock = createInMemoryBitbucket();
    return new BitbucketStorageRepository({
      workspace: 'test-workspace',
      repo: 'test-repo',
      branch: 'main',
      auth: { oauthToken: 'test-oauth-token' },
      apiUrl: 'https://api.bb.test/2.0',
      fetch: mock.fetch,
      serializerRegistry: serializerRegistry as never,
      defaultFileExtension: 'json',
    });
  },
};
