import type { createAppAuth } from '@octokit/auth-app';
import type { Octokit } from '@octokit/rest';
import type { ContentiaResult } from 'contentia/core';
import {
  ConflictError,
  DirInsteadOfFile,
  EntryAlreadyExistsError,
  FileInsteadOfDir,
  ForbiddenError,
  InternalError,
  NotFoundError,
  TooManyRequestsError,
  UpstreamUnAuthorizedError,
  VersionMismatchError,
} from 'contentia/core';
import * as Result from 'effect/Result';

type GithubAppAuthOptions = {
  appId: string | number,
  privateKey: string,
  installationId: string | number,
  octokit?: undefined,
};

type GithubOctokitAuthOptions = {
  /** Pre-configured Octokit instance. When provided, App credentials are not required. */
  octokit: Octokit,
  appId?: undefined,
  privateKey?: undefined,
  installationId?: undefined,
};

export type GithubDataSourceOptions = {
  owner: string,
  repo: string,
  branch: string,
  /** Token cache TTL in seconds. Installation tokens last ~1h; default refresh well before. */
  tokenTtlSeconds?: number,
  /** User-Agent string sent on all requests. */
  userAgent?: string,
} & (GithubAppAuthOptions | GithubOctokitAuthOptions);

interface GithubDirEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'submodule' | 'symlink';
  sha: string;
}

const DEFAULT_TOKEN_TTL_SECONDS = 50 * 60;
const DEFAULT_USER_AGENT = 'contentia/storage-github';

/**
 * Convert a base64 string to UTF-8 text. Works in both Node and Workers
 * (no `Buffer` dependency).
 */
function base64ToText(b64: string): string {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

/** Convert UTF-8 text to a base64 string. */
function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

interface OctokitError {
  status: number;
  message?: string;
  response?: {
    headers?: Record<string, string | number | undefined>,
    data?: unknown,
  };
}

const isOctokitError = (e: unknown): e is OctokitError =>
  typeof e === 'object' && e !== null && 'status' in e && typeof (e as { status: unknown }).status === 'number';

/** Octokit puts GitHub's message on the error and on the response body; either may be set. */
const octokitMessage = (e: OctokitError): string => {
  const body = e.response?.data;
  const bodyMessage = typeof body === 'object' && body !== null && 'message' in body
    ? String((body as { message: unknown }).message)
    : '';
  return `${e.message ?? ''} ${bodyMessage}`;
};

/** GitHub's 422 body when a create targets a path that already holds a file. */
const SHA_NOT_SUPPLIED = /"sha" wasn't supplied/i;

type WriteOptions = { commitMessage?: string, author?: { name: string, email: string } };

/**
 * I/O against a single GitHub repository. Stateless aside from a cached
 * installation token. All errors are mapped onto contentia error types.
 */
export class GithubDataSource {
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly userAgent: string;
  private readonly tokenTtlMs: number;

  private readonly externalOctokit?: Octokit;
  private readonly appCredentials?: { appId: string | number, privateKey: string, installationId: string | number };
  private auth?: ReturnType<typeof createAppAuth>;

  private cachedOctokit?: Octokit;
  private cachedTokenExpiry = 0;

  constructor(opts: GithubDataSourceOptions) {
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.branch = opts.branch;
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.tokenTtlMs = (opts.tokenTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS) * 1000;

    if (opts.octokit) {
      this.externalOctokit = opts.octokit;
    } else {
      this.appCredentials = {
        appId: opts.appId,
        privateKey: this.normalizePrivateKey(opts.privateKey),
        installationId: opts.installationId,
      };
    }
  }

  /**
   * GitHub App private keys are PEM strings. When passed via env vars they often arrive
   * with literal `\n` sequences and surrounding quotes — normalize those.
   */
  private normalizePrivateKey(raw: string): string {
    return raw.replace(/\\n/g, '\n').replace(/^"+|"+$/g, '');
  }

  /** Get an authenticated Octokit; mints a fresh installation token when the cached one expires. */
  private async getOctokit(): Promise<Octokit> {
    if (this.externalOctokit) return this.externalOctokit;
    if (this.cachedOctokit && Date.now() < this.cachedTokenExpiry) return this.cachedOctokit;

    // `@octokit/rest` and `@octokit/auth-app` are optional peers of `contentia`,
    // loaded the first time App credentials need a client, so importing this
    // module never requires them.
    const [{ createAppAuth }, { Octokit }] = await Promise.all([
      import('@octokit/auth-app'),
      import('@octokit/rest'),
    ]);
    this.auth ??= createAppAuth(this.appCredentials!);
    const result = await this.auth({ type: 'installation' });
    const token = (result as { token: string }).token;
    this.cachedOctokit = new Octokit({ auth: token, userAgent: this.userAgent });
    this.cachedTokenExpiry = Date.now() + this.tokenTtlMs;
    return this.cachedOctokit;
  }

  /**
   * Fetch a file's content + sha. Returns NotFound when the path is a directory or missing.
   */
  async getFileContents(
    relativePath: string,
  ): Promise<ContentiaResult<{ content: string, sha: string, path: string }>> {
    try {
      const octokit = await this.getOctokit();
      const { data } = await octokit.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        ref: this.branch,
      });

      if (Array.isArray(data)) {
        return Result.fail(
          new DirInsteadOfFile(`Expected a file at ${relativePath} but found a directory`),
        );
      }
      if (data.type !== 'file' || !('content' in data)) {
        return Result.fail(
          new DirInsteadOfFile(`Expected a file at ${relativePath} but found ${data.type}`),
        );
      }

      const content = data.encoding === 'base64' ? base64ToText(data.content) : data.content;
      return Result.succeed({ content, sha: data.sha, path: relativePath });
    } catch (e) {
      return this.mapError<{ content: string, sha: string, path: string }>(e, relativePath);
    }
  }

  /** Get just the metadata (sha, lastModified) without downloading content. */
  async getFileMeta(
    relativePath: string,
  ): Promise<ContentiaResult<{ sha: string, createdAt: Date, updatedAt: Date }>> {
    try {
      const octokit = await this.getOctokit();
      const { data } = await octokit.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        ref: this.branch,
      });
      if (Array.isArray(data) || data.type !== 'file') {
        return Result.fail(new DirInsteadOfFile(`Expected a file at ${relativePath}`));
      }

      const commitInfo = await this.getFirstAndLastCommitForFile(relativePath);
      return Result.succeed({
        sha: data.sha,
        createdAt: commitInfo.createdAt ?? new Date(0),
        updatedAt: commitInfo.updatedAt ?? new Date(0),
      });
    } catch (e) {
      return this.mapError<{ sha: string, createdAt: Date, updatedAt: Date }>(e, relativePath);
    }
  }

  /** Earliest and latest commit timestamps for a path. */
  private async getFirstAndLastCommitForFile(
    relativePath: string,
  ): Promise<{ createdAt?: Date, updatedAt?: Date }> {
    try {
      const octokit = await this.getOctokit();
      const { data: recent, headers } = await octokit.rest.repos.listCommits({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        sha: this.branch,
        per_page: 1,
      });

      if (recent.length === 0) return {};
      const updatedAt = recent[0].commit.author?.date ?? recent[0].commit.committer?.date;

      const link = headers.link;
      const lastPage = link?.match(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/i)?.[1];
      let createdAt = updatedAt;

      if (lastPage && Number(lastPage) > 1) {
        const { data: first } = await octokit.rest.repos.listCommits({
          owner: this.owner,
          repo: this.repo,
          path: relativePath,
          sha: this.branch,
          per_page: 1,
          page: Number(lastPage),
        });
        createdAt = first[0]?.commit.author?.date ?? first[0]?.commit.committer?.date ?? updatedAt;
      }

      return {
        createdAt: createdAt ? new Date(createdAt) : undefined,
        updatedAt: updatedAt ? new Date(updatedAt) : undefined,
      };
    } catch {
      return {};
    }
  }

  /** List immediate children of a directory. Empty array when missing (mirrors storage-fs). */
  async listDirectory(relativePath: string): Promise<ContentiaResult<GithubDirEntry[]>> {
    try {
      const octokit = await this.getOctokit();
      const { data } = await octokit.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        ref: this.branch,
      });

      if (!Array.isArray(data)) {
        return Result.fail(
          new FileInsteadOfDir(`Expected a directory at ${relativePath} but found a file`),
        );
      }

      return Result.succeed(
        data
          .filter(e => e.type === 'file' || e.type === 'dir')
          .map(e => ({ name: e.name, path: e.path, type: e.type, sha: e.sha })),
      );
    } catch (e) {
      if (isOctokitError(e) && e.status === 404) {
        // GitHub returns 404 for an empty directory. Treat as empty rather than missing —
        // matches storage-fs semantics where listing an empty dir yields [].
        return Result.succeed([]);
      }
      return this.mapError<GithubDirEntry[]>(e, relativePath);
    }
  }

  /**
   * Create a file that must not exist yet. The request carries no `sha`, so GitHub
   * refuses it with a 422 when a file is already at the path; that maps to
   * `EntryAlreadyExistsError`.
   */
  async createFile(
    relativePath: string,
    content: string,
    options: WriteOptions = {},
  ): Promise<ContentiaResult<{ sha: string, path: string }>> {
    try {
      return await this.putFile(
        relativePath,
        content,
        undefined,
        options.commitMessage ?? `Create ${relativePath}`,
        options,
      );
    } catch (e) {
      if (isOctokitError(e) && e.status === 422 && SHA_NOT_SUPPLIED.test(octokitMessage(e))) {
        return Result.fail(new EntryAlreadyExistsError(`A file already exists at ${relativePath}`));
      }
      return this.mapError<{ sha: string, path: string }>(e, relativePath);
    }
  }

  /**
   * Replace a file whose blob sha is `expectedSha`. GitHub checks the sha as part of
   * the write and answers 409 when the file changed since, which maps to
   * `VersionMismatchError`.
   */
  async updateFile(
    relativePath: string,
    content: string,
    expectedSha: string,
    options: WriteOptions = {},
  ): Promise<ContentiaResult<{ sha: string, path: string }>> {
    try {
      return await this.putFile(
        relativePath,
        content,
        expectedSha,
        options.commitMessage ?? `Update ${relativePath}`,
        options,
      );
    } catch (e) {
      return this.mapError<{ sha: string, path: string }>(e, relativePath);
    }
  }

  /**
   * Create or replace a file, whatever is there. Looks up the current blob sha first,
   * because GitHub needs it to replace a file; the last write wins.
   */
  async createOrUpdate(
    relativePath: string,
    content: string,
    options: WriteOptions = {},
  ): Promise<ContentiaResult<{ sha: string, path: string }>> {
    try {
      const existing = await this.getFileContents(relativePath);
      const sha = Result.isSuccess(existing) ? existing.success.sha : undefined;
      const message = options.commitMessage ?? `${sha ? 'Update' : 'Create'} ${relativePath}`;
      return await this.putFile(relativePath, content, sha, message, options);
    } catch (e) {
      return this.mapError<{ sha: string, path: string }>(e, relativePath);
    }
  }

  /** One `PUT /contents/{path}`. Throws the Octokit error so each caller maps it. */
  private async putFile(
    relativePath: string,
    content: string,
    sha: string | undefined,
    message: string,
    options: WriteOptions,
  ): Promise<ContentiaResult<{ sha: string, path: string }>> {
    const octokit = await this.getOctokit();
    const { data } = await octokit.repos.createOrUpdateFileContents({
      owner: this.owner,
      repo: this.repo,
      path: relativePath,
      message,
      content: textToBase64(content),
      branch: this.branch,
      sha,
      author: options.author,
      committer: options.author,
    });

    const newSha = data.content?.sha;
    if (!newSha) {
      return Result.fail(new InternalError('GitHub did not return a sha for the written file'));
    }
    return Result.succeed({ sha: newSha, path: relativePath });
  }

  /** Delete a file by sha. Empty-folder semantics are handled at the repository layer. */
  async deleteFile(
    relativePath: string,
    sha: string,
    options: { commitMessage?: string, author?: { name: string, email: string } } = {},
  ): Promise<ContentiaResult<{ path: string }>> {
    try {
      const octokit = await this.getOctokit();
      await octokit.repos.deleteFile({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        message: options.commitMessage ?? `Delete ${relativePath}`,
        sha,
        branch: this.branch,
        author: options.author,
        committer: options.author,
      });
      return Result.succeed({ path: relativePath });
    } catch (e) {
      return this.mapError<{ path: string }>(e, relativePath);
    }
  }

  /**
   * Distinguish file vs dir vs missing. Throws NotFoundError for missing paths so the caller
   * can decide whether that's terminal — matches storage-fs.isDir behavior.
   */
  async pathType(relativePath: string): Promise<'file' | 'dir'> {
    const octokit = await this.getOctokit();
    try {
      const { data } = await octokit.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: relativePath,
        ref: this.branch,
      });
      return Array.isArray(data) ? 'dir' : 'file';
    } catch (e) {
      if (isOctokitError(e) && e.status === 404) {
        throw new NotFoundError(`The path at ${relativePath} does not exist`);
      }
      // Route non-404 failures (429 rate-limit, 403 forbidden, 5xx, ...) through the same
      // status→domain-error mapping used elsewhere, so callers can distinguish a real
      // rate-limit/forbidden response from a generic failure instead of treating them alike.
      const mapped = this.mapError<never>(e, relativePath);
      throw Result.isFailure(mapped) ? mapped.failure : e;
    }
  }

  private mapError<T>(error: unknown, contextPath: string): ContentiaResult<T> {
    if (!isOctokitError(error)) {
      return Result.fail(
        new InternalError(`GitHub request failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
    switch (error.status) {
      case 404:
        return Result.fail(new NotFoundError(`The file at ${contextPath} does not exist`));
      case 401:
        return Result.fail(
          new UpstreamUnAuthorizedError(
            `GitHub rejected this server's credential for ${contextPath}: ${error.message ?? 'unauthorized'}`,
          ),
        );
      case 403: {
        const rateLimitRemaining = error.response?.headers?.['x-ratelimit-remaining'];
        if (rateLimitRemaining === '0' || rateLimitRemaining === 0) {
          return Result.fail(
            new TooManyRequestsError(`GitHub rate limit exceeded for ${contextPath}`),
          );
        }
        const msg = error.message ?? '';
        if (msg.includes('Resource not accessible by')) {
          return Result.fail(
            new ForbiddenError(`Resource not accessible for ${contextPath}: ${msg}`),
          );
        }
        return Result.fail(
          new ForbiddenError(`Insufficient permissions for ${contextPath}: ${msg || 'forbidden'}`),
        );
      }
      case 429:
        return Result.fail(new TooManyRequestsError(`GitHub rate-limited request for ${contextPath}`));
      case 409:
      case 422:
        return Result.fail(
          new VersionMismatchError(
            `Conflict writing ${contextPath}: someone else modified the file since you last viewed it.`,
          ),
        );
      default:
        return Result.fail(
          new InternalError(`GitHub returned ${error.status} for ${contextPath}: ${error.message ?? 'error'}`),
        );
    }
  }
}

export { ConflictError };
