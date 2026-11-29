import { exec } from 'child_process';
import type { ContentiaResult } from 'contentia/core';
import {
  DirInsteadOfFile,
  EntryAlreadyExistsError,
  FileInsteadOfDir,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
} from 'contentia/core';
import { pathCombine, pathToSegments } from 'contentia/storage';
import { createHash } from 'crypto';
import * as Result from 'effect/Result';
import type { Stats } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import posixPath from 'path/posix';
import trash from 'trash';
import type { DirSub, FileOrDir } from '../../domain/entities/file.js';
import { mapFsErrorToContentiaError } from './utilities.js';

// Reject keys that resolve outside the configured content root, preventing
// path-traversal reads/writes via "../" segments in object keys (LCMS-199).
const isWithinRoot = (basePath: string, fullPath: string): boolean => {
  const resolvedBase = path.resolve(basePath);
  const resolvedFull = path.resolve(fullPath);
  return resolvedFull === resolvedBase || resolvedFull.startsWith(resolvedBase + path.sep);
};

const TRAVERSAL_ERROR = 'Object key escapes the configured content root';

const get = (obj: unknown, key: string): unknown => {
  if (typeof obj !== 'object' || obj === null) return undefined;
  return (obj as Record<string, unknown>)[key];
};

/** The revision of a file's contents: a SHA-256 of its bytes. */
const revisionOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Options for {@link FileSystemDataSource.createOrUpdate}. */
export interface CreateOrUpdateOptions {
  /**
   * Open the file with the exclusive-create flag (`wx`), so the write fails with
   * `EntryAlreadyExistsError` when the file exists, as part of the same `open`.
   */
  readonly exclusive?: boolean;
}

export class FileSystemDataSource {
  constructor(
    private readonly availableExtensions: string[] = [],
    private readonly defaultFileExtension: string = '',
  ) {}

  /**
   * Strip any extension from the path if it matches one of the available extensions.
   * This ensures the interface never exposes file extensions.
   */
  private stripExtension(relativePath: string): string {
    for (const ext of this.availableExtensions) {
      if (relativePath.endsWith(`.${ext}`)) {
        return relativePath.slice(0, -(ext.length + 1));
      }
    }
    return relativePath;
  }

  /**
   * Resolve a relative path (without extension) to the actual file path with extension.
   * Tries to find the file with any available extension.
   * Returns the resolved path with extension, or null if not found.
   */
  private async resolvePathWithExtension(
    basePath: string,
    relativePath: string,
  ): Promise<string | null> {
    if (!isWithinRoot(basePath, path.join(basePath, relativePath))) {
      return null;
    }

    // Strip any extension that user may have mistakenly added
    const pathWithoutExt = this.stripExtension(relativePath);

    // Try to find file with any available extension
    for (const ext of this.availableExtensions) {
      const pathWithExt = `${pathWithoutExt}.${ext}`;
      const fullPath = path.join(basePath, pathWithExt);

      try {
        await fs.access(fullPath);
        // File exists with this extension
        return pathWithExt;
      } catch {
        // File doesn't exist with this extension, try next
        continue;
      }
    }

    // No file found with any extension
    return null;
  }

  /**
   * Check if a file exists with any of the available extensions.
   * Returns the extension if found, null otherwise.
   */
  async findExistingFileExtension(
    basePath: string,
    relativePath: string,
  ): Promise<string | null> {
    if (!isWithinRoot(basePath, path.join(basePath, relativePath))) {
      return null;
    }

    const pathWithoutExt = this.stripExtension(relativePath);

    for (const ext of this.availableExtensions) {
      const pathWithExt = `${pathWithoutExt}.${ext}`;
      const fullPath = path.join(basePath, pathWithExt);

      try {
        await fs.access(fullPath);
        return ext;
      } catch {
        continue;
      }
    }

    return null;
  }

  async fsStat(fullPath: string): Promise<ContentiaResult<Stats>> {
    try {
      return Result.succeed(await fs.stat(fullPath));
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        switch (error.code) {
          case 'ENOENT':
            return Result.fail(
              new NotFoundError(`The file at ${fullPath} does not exist`, {
                cause: error,
                translation: { message: 'storage.fs.fileNotFound' },
              }),
            );
          case 'EPERM':
            return Result.fail(
              new ForbiddenError(
                `The file at ${fullPath} could not be deleted because you don't have the necessary permissions`,
                { cause: error, translation: { message: 'storage.fs.permissionDenied' } },
              ),
            );
          case 'EACCES':
            return Result.fail(
              new ForbiddenError(
                `The file at ${fullPath} could not be deleted because you don't have access to it`,
                { cause: error, translation: { message: 'storage.fs.permissionDenied' } },
              ),
            );
          case 'ENOTEMPTY':
            return Result.fail(
              new ForbiddenError(
                `The directory at ${fullPath} could not be deleted because it is not empty`,
                { cause: error, translation: { message: 'storage.fs.directoryNotEmpty' } },
              ),
            );
          case 'EISDIR':
            return Result.fail(
              new DirInsteadOfFile(`The path ${fullPath} is a directory`, {
                cause: error,
                translation: { message: 'storage.fs.expectedFileFoundDirectory' },
              }),
            );
          case 'EEXIST':
            return Result.fail(
              new FileInsteadOfDir(`The path ${fullPath} is a file`, {
                cause: error,
                translation: { message: 'storage.fs.expectedDirectoryFoundFile' },
              }),
            );
          default:
            return Result.fail(
              new InternalError('An unexpected error occurred while trying to delete the file', {
                cause: error,
                translation: { message: 'storage.fs.unexpectedFileSystemError' },
              }),
            );
        }
      } else {
        return Result.fail(
          new InternalError('Unexpected error during fs.stat', {
            cause: error,
            translation: { message: 'storage.fs.unexpectedFileSystemError' },
          }),
        );
      }
    }
  }

  /**
   * Delete files and empty folders. Files go to the OS trash, or are unlinked
   * when no trash is available. A folder is removed with `rmdir`, which the OS
   * refuses for a non-empty directory, so a child written after the emptiness
   * check keeps the folder in place. Files `isMarker` accepts (`.keep`,
   * `.DS_Store`, ...) do not count as content; they are deleted with the folder.
   * Folders are removed deepest first, so a folder and its empty subfolders can
   * go in one call.
   */
  async *deleteEntries(
    basePath: string,
    entries: readonly DirSub[],
    isMarker: (relativePath: string) => boolean = () => false,
  ): AsyncGenerator<ContentiaResult<DirSub[]>> {
    const files: DirSub[] = [];
    const dirs: DirSub[] = [];
    for (const entry of entries) {
      const fullPath = path.join(basePath, entry.path);
      if (!isWithinRoot(basePath, fullPath)) {
        yield Result.fail(
          new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
        );
        continue;
      }
      const statResult = await this.fsStat(fullPath);
      if (Result.isFailure(statResult)) {
        yield Result.fail(statResult.failure);
        continue;
      }
      const stat = statResult.success;
      if (stat.isDirectory() && entry.type !== 'dir') {
        yield Result.fail(
          new DirInsteadOfFile(`The path ${fullPath} is a directory`, {
            translation: { message: 'storage.fs.expectedFileFoundDirectory' },
          }),
        );
        continue;
      }
      if (stat.isFile() && entry.type !== 'file') {
        yield Result.fail(
          new FileInsteadOfDir(`The path ${fullPath} is a file`, {
            translation: { message: 'storage.fs.expectedDirectoryFoundFile' },
          }),
        );
        continue;
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        yield Result.fail(
          new ForbiddenError(`Currently only files and directories can be deleted`, {
            translation: { message: 'storage.fs.entryTypeUnsupported' },
          }),
        );
        continue;
      }
      (entry.type === 'dir' ? dirs : files).push(entry);
    }

    if (files.length > 0) {
      const paths = files.map(entry => path.join(basePath, entry.path));
      try {
        await trash(paths);
      } catch {
        // trash unavailable (e.g. WSL without PowerShell); fall back to direct deletion
        for (const p of paths) {
          await fs.rm(p, { force: true });
        }
      }
      yield Result.succeed(files);
    }

    for (const dir of [...dirs].sort((a, b) => b.path.length - a.path.length)) {
      yield await this.removeEmptyDirectory(basePath, dir, isMarker);
    }
  }

  /**
   * Remove one folder that holds nothing but marker files. The emptiness check
   * is `rmdir` itself: a child that appears after the `readdir` makes it fail
   * with `ENOTEMPTY`, and the folder stays.
   */
  private async removeEmptyDirectory(
    basePath: string,
    dir: DirSub,
    isMarker: (relativePath: string) => boolean,
  ): Promise<ContentiaResult<DirSub[]>> {
    const fullPath = path.join(basePath, dir.path);
    const notEmpty = (cause?: unknown) =>
      Result.fail(
        new ForbiddenError(`Folder "${dir.path}" is not empty`, {
          cause,
          translation: { message: 'storage.fs.directoryNotEmpty' },
        }),
      );
    try {
      const children = await fs.readdir(fullPath, { withFileTypes: true });
      const markers = children.filter(child => child.isFile() && isMarker(posixPath.join(dir.path, child.name)));
      if (markers.length < children.length) return notEmpty();
      for (const marker of markers) {
        await fs.rm(path.join(fullPath, marker.name), { force: true });
      }
      await fs.rmdir(fullPath);
      return Result.succeed([dir]);
    } catch (error) {
      // POSIX lets rmdir report a non-empty directory as either ENOTEMPTY or EEXIST.
      const code = get(error, 'code');
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return notEmpty(error);
      return Result.fail(mapFsErrorToContentiaError(error));
    }
  }

  getFileContents = async (
    basePath: string,
    relativePath: string,
  ): Promise<ContentiaResult<{ content: string, path: string, extension: string, revision: string }>> => {
    if (!isWithinRoot(basePath, path.join(basePath, relativePath))) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }
    try {
      const resolvedPath = await this.resolvePathWithExtension(basePath, relativePath);

      if (!resolvedPath) {
        return Result.fail(
          new NotFoundError(`The file at ${relativePath} does not exist`, {
            translation: { message: 'storage.fs.fileNotFound' },
          }),
        );
      }

      const fullPath = path.join(basePath, resolvedPath);
      const bytes = await fs.readFile(fullPath);
      const content = bytes.toString('utf8');

      // Extract extension from resolved path
      const lastDot = resolvedPath.lastIndexOf('.');
      const extension = lastDot > 0 ? resolvedPath.slice(lastDot + 1) : '';

      // Return path without extension for the interface
      const pathWithoutExt = this.stripExtension(resolvedPath);

      return Result.succeed({ content, path: pathWithoutExt, extension, revision: revisionOf(bytes) });
    } catch (error) {
      console.error(error);
      if (get(error, 'code') === 'ENOENT') {
        return Result.fail(
          new NotFoundError(`The file at ${relativePath} does not exist`, {
            translation: { message: 'storage.fs.fileNotFound' },
          }),
        );
      } else {
        return Result.fail(
          new InternalError(`Failed to read file: ${error instanceof Error ? error.message : String(error)}`, {
            translation: { message: 'storage.fs.failedToReadFile' },
          }),
        );
      }
    }
  };

  getFileMeta = async (
    basePath: string,
    relativePath: string,
  ): Promise<ContentiaResult<{ size: number, createdAt: Date, updatedAt: Date, path: string, extension: string }>> => {
    if (!isWithinRoot(basePath, path.join(basePath, relativePath))) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }
    try {
      const resolvedPath = await this.resolvePathWithExtension(basePath, relativePath);

      if (!resolvedPath) {
        return Result.fail(
          new NotFoundError(`The file at ${relativePath} does not exist`, {
            translation: { message: 'storage.fs.fileNotFound' },
          }),
        );
      }

      const fullPath = path.join(basePath, resolvedPath);
      const st = await fs.stat(fullPath);
      // Use birth time when available (APFS/NTFS/ext4 ≥ 4.11); fall back to ctime
      // only on filesystems that report birthtimeMs=0 (some tmpfs/network mounts).
      const createdAt = st.birthtimeMs > 0 ? st.birthtime : st.ctime;

      // Extract extension from resolved path
      const lastDot = resolvedPath.lastIndexOf('.');
      const extension = lastDot > 0 ? resolvedPath.slice(lastDot + 1) : '';

      // Return path without extension for the interface
      const pathWithoutExt = this.stripExtension(resolvedPath);

      return Result.succeed({ size: st.size, createdAt, updatedAt: st.mtime, path: pathWithoutExt, extension });
    } catch (error) {
      console.error(error);
      if (get(error, 'code') === 'ENOENT') {
        return Result.fail(
          new NotFoundError(`The file at ${relativePath} does not exist`, {
            translation: { message: 'storage.fs.fileNotFound' },
          }),
        );
      } else {
        return Result.fail(
          new InternalError(`Failed to get file metadata`, {
            translation: { message: 'storage.fs.failedToGetFileMetadata' },
          }),
        );
      }
    }
  };

  getDirMeta = async (
    basePath: string,
    relativePath: string,
  ): Promise<ContentiaResult<{ createdAt: Date, updatedAt: Date }>> => {
    const fullPath = path.join(basePath, relativePath);
    if (!isWithinRoot(basePath, fullPath)) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }
    try {
      const st = await fs.stat(fullPath);
      const createdAt = st.birthtimeMs > 0 ? st.birthtime : st.ctime;
      return Result.succeed({ createdAt, updatedAt: st.mtime });
    } catch (error) {
      console.error(error);
      if (get(error, 'code') === 'ENOENT') {
        return Result.fail(
          new NotFoundError(`The directory at ${relativePath} does not exist`, {
            translation: { message: 'storage.fs.directoryNotFound' },
          }),
        );
      } else {
        return Result.fail(
          new InternalError(`Failed to get directory metadata`, {
            translation: { message: 'storage.fs.failedToGetDirectoryMetadata' },
          }),
        );
      }
    }
  };

  private listWin32Drives = (): Promise<ContentiaResult<DirSub[]>> => {
    return new Promise((resolve, reject) => {
      exec('wmic logicaldisk get name', (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        if (stderr) {
          resolve(
            Result.fail(
              new InternalError(`Failed to list drives`, {
                translation: { message: 'storage.fs.failedToListDrives' },
              }),
            ),
          );
          return;
        }
        const drives = stdout
          .split('\n')
          .filter(line => /^[A-Za-z]:/.test(line)) // Match lines like "C:"
          .map(line => line.trim());

        resolve(
          Result.succeed(drives.map(drive => ({
            type: 'dir' as const,
            path: drive,
          }))),
        );
      });
    });
  };

  private listDirectory = async (fullPath: string): Promise<ContentiaResult<DirSub[]>> => {
    const isRoot = path.normalize(fullPath) === path.normalize(path.resolve(fullPath, '/'));
    if (os.platform() === 'win32') {
      if (isRoot) {
        return await this.listWin32Drives();
      } else {
        const [driveLetter, ...rest] = pathToSegments(path.posix.normalize(fullPath));
        fullPath = path.win32.normalize(pathCombine(driveLetter + ':', ...rest));
      }
    }
    const entries = await fs.readdir(fullPath, { withFileTypes: true });
    return Result.succeed(
      entries
        .filter(entry => entry.isFile() || entry.isDirectory())
        .map(entry => ({
          type: entry.isDirectory() ? 'dir' : ('file' as const),
          path: posixPath.join(fullPath, entry.name),
        })),
    );
  };

  getDirectoryContents = async (
    basePath: string,
    relativePath: string,
  ): Promise<ContentiaResult<DirSub[]>> => {
    const fullPath = path.join(basePath, relativePath);
    if (!isWithinRoot(basePath, fullPath)) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }
    try {
      const listing = await this.listDirectory(fullPath);
      if (Result.isFailure(listing)) return listing;
      const remapped = listing.success.map(entry => ({
        type: entry.type,
        path: path.relative(basePath, entry.path),
      }));
      return Result.succeed(remapped);
    } catch (error) {
      if (get(error, 'code') === 'ENOENT') {
        // Expected when listing a folder that doesn't exist yet (e.g. a new
        // collection or an empty media folder) — surface as NotFound without
        // logging an error on the normal path.
        return Result.fail(
          new NotFoundError(`The directory at ${fullPath} does not exist`, {
            translation: { message: 'storage.fs.directoryNotFound' },
          }),
        );
      } else {
        console.error(error);
        return Result.fail(
          new InternalError(
            `Failed to get directory contents: ${error instanceof Error ? error.message : String(error)}`,
            { translation: { message: 'storage.fs.failedToListDirectory' } },
          ),
        );
      }
    }
  };

  createOrUpdate = async (
    basePath: string,
    relativePath: string,
    content: string,
    extension: string,
    options: CreateOrUpdateOptions = {},
  ): Promise<ContentiaResult<{ path: string }>> => {
    if (!isWithinRoot(basePath, path.join(basePath, relativePath))) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }
    // Strip any extension user may have added and use the provided extension
    const pathWithoutExt = this.stripExtension(relativePath);
    const pathWithExt = extension ? `${pathWithoutExt}.${extension}` : pathWithoutExt;
    const fullPath = path.join(basePath, pathWithExt);
    const dirPath = path.dirname(fullPath);

    try {
      // Ensure the parent directory exists. `mkdir -p` is a no-op when the
      // directory already exists and never throws ENOENT, so there's no need to
      // probe with access() first — the old check-then-create logged an error
      // (and was a TOCTOU race) on the normal "first write to a new folder" path.
      await fs.mkdir(dirPath, { recursive: true });
    } catch (error) {
      console.error(error, { fullPath, dirPath });
      return Result.fail(mapFsErrorToContentiaError(error));
    }

    try {
      await fs.writeFile(fullPath, content, { flag: options.exclusive ? 'wx' : 'w' });

      // Return path without extension for the interface
      return Result.succeed({ path: pathWithoutExt });
    } catch (error) {
      if (options.exclusive && get(error, 'code') === 'EEXIST') {
        return Result.fail(
          new EntryAlreadyExistsError(`An object already exists at "${pathWithExt}"`, {
            cause: error,
            translation: { message: 'storage.fs.entryAlreadyExists' },
          }),
        );
      }
      console.error(error, { fullPath, dirPath });
      return Result.fail(mapFsErrorToContentiaError(error));
    }
  };

  isDir = async (basePath: string, relativePath: string): Promise<boolean> => {
    const fullPath = path.join(basePath, relativePath);
    if (!isWithinRoot(basePath, fullPath)) {
      throw new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } });
    }
    try {
      const stat = await fs.stat(fullPath);
      return stat.isDirectory();
    } catch (error) {
      console.error(error);
      throw mapFsErrorToContentiaError(error);
    }
  };

  getFileSystemEntry = async (
    basePath: string,
    relativePath: string,
    type: 'file' | 'dir' | 'both',
  ): Promise<ContentiaResult<FileOrDir>> => {
    const fullPath = path.join(basePath, relativePath);
    if (!isWithinRoot(basePath, fullPath)) {
      return Result.fail(
        new InvalidData(TRAVERSAL_ERROR, { translation: { message: 'storage.fs.pathTraversalRejected' } }),
      );
    }

    try {
      const stat = await fs.stat(fullPath);

      if (stat.isDirectory()) {
        if (type === 'file') {
          return Result.fail(
            new DirInsteadOfFile(
              `When fetching ${relativePath} a file was expected but a directory was found`,
              { translation: { message: 'storage.fs.expectedFileFoundDirectory' } },
            ),
          );
        }
        const dirent = await fs.readdir(fullPath, { withFileTypes: true });
        const sub = dirent
          .map(entry => {
            if (entry.isDirectory()) {
              return {
                type: 'dir' as const,
                path: posixPath.join(relativePath, entry.name),
              };
            } else if (entry.isFile()) {
              return {
                type: 'file' as const,
                path: posixPath.join(relativePath, entry.name),
              };
            } else return undefined;
          })
          .filter(Boolean) as DirSub[];

        const entry = {
          type: 'dir' as const,
          path: relativePath,
          content: sub,
        };

        return Result.succeed(entry);
      } else if (stat.isFile()) {
        if (type === 'dir') {
          return Result.fail(
            new FileInsteadOfDir(
              `When fetching ${relativePath} a directory was expected but a file was found`,
              { translation: { message: 'storage.fs.expectedDirectoryFoundFile' } },
            ),
          );
        }
        const content = await fs.readFile(fullPath, 'utf-8');
        return Result.succeed({
          type: 'file' as const,
          path: relativePath,
          content,
        });
      } else {
        return Result.fail(
          new ForbiddenError(
            `The path ${fullPath} is not a file or directory`,
            { translation: { message: 'storage.fs.entryTypeUnsupported' } },
          ),
        );
      }
    } catch (error) {
      console.error(error, { fullPath, type });
      return Result.fail(mapFsErrorToContentiaError(error));
    }
  };

  listFileSystemDirectory = async (
    basePath: string,
    relativePath: string,
  ): Promise<ContentiaResult<DirSub[]>> => {
    try {
      const result = await this.getDirectoryContents(basePath, relativePath);
      return result;
    } catch (error) {
      console.error(error);
      if (error instanceof NotFoundError) {
        return Result.fail(error);
      }
      return Result.fail(
        new InternalError(`Failed to list directory: ${error instanceof Error ? error.message : String(error)}`, {
          translation: { message: 'storage.fs.failedToListDirectory' },
        }),
      );
    }
  };
}
