import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_WAIT_MS = 2_000;
const DEFAULT_STALE_MS = 30_000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

interface LockOwner { token?: unknown; pid?: unknown }

/**
 * Prepare a private runtime directory before writing durable state. mkdir's
 * mode is ignored for an existing directory, and following a symlink here
 * would redirect registry/result writes outside the project runtime tree.
 */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const PATH_REFUSAL = "ERR_UNSAFE_RUNTIME_PATH";
const RESOURCE_LIMIT = "ERR_RUNTIME_FILE_TOO_LARGE";
/** Hard ceiling for any durable runtime file read, including corrupt input. */
export const MAX_RUNTIME_FILE_BYTES = 4 * 1024 * 1024;
const RUNTIME_READ_CHUNK_BYTES = 64 * 1024;

function refusePath(message: string): never {
  const error = new Error(message);
  (error as NodeJS.ErrnoException).code = PATH_REFUSAL;
  throw error;
}

export function isUnsafeRuntimePath(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === PATH_REFUSAL;
}

/**
 * Validate each runtime component independently.  recursive mkdir follows an
 * existing symlink, so it is intentionally avoided here.  The lstat/open
 * sequence is still subject to replacement races on platforms without
 * O_NOFOLLOW; callers should treat a refusal as a hard failure.
 */
export function ensurePrivateDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  const components = path.relative(root, absolute).split(path.sep).filter(Boolean);
  let current = root;
  for (const component of components) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      refusePath(`Refusing to use non-private runtime directory '${absolute}'`);
    }
    if (process.platform !== "win32" && current === absolute) {
      let descriptor: number | undefined;
      try {
        descriptor = fs.openSync(current, fs.constants.O_RDONLY | DIRECTORY | NOFOLLOW);
        const opened = fs.fstatSync(descriptor);
        if (opened.isSymbolicLink?.() || !opened.isDirectory()) {
          refusePath(`Refusing to use non-private runtime directory '${absolute}'`);
        }
        try {
          fs.fchmodSync(descriptor, 0o700);
        } catch (error) {
          // macOS filesystems may reject fchmod on directory descriptors;
          // retain the validated path fallback for that portable case.
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
          fs.chmodSync(current, 0o700);
          const repaired = fs.lstatSync(current);
          if (repaired.isSymbolicLink() || !repaired.isDirectory()) refusePath(`Refusing to use non-private runtime directory '${absolute}'`);
        }
      } finally {
        if (descriptor !== undefined) {
          try { fs.closeSync(descriptor); } catch { /* best effort */ }
        }
      }
    }
  }
}

/** Validate each existing parent component without creating missing directories. */
export function validatePrivateDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  const components = path.relative(root, absolute).split(path.sep).filter(Boolean);
  let current = root;
  for (const component of components) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      refusePath(`Refusing to use non-private runtime directory '${absolute}'`);
    }
  }
}

/** Reject symlinks and non-regular files, while allowing an absent target. */
export function assertSafeRegularFile(file: string): void {
  validatePrivateDirectory(path.dirname(file));
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    refusePath(`Refusing to use symlink or non-regular runtime file '${path.resolve(file)}'`);
  }
}

/** Read a regular file without following a symlink at open time where supported. */
export function readRegularFile(file: string, encoding: BufferEncoding = "utf8"): string {
  // Check the complete parent chain before lstat/open of the file.
  validatePrivateDirectory(path.dirname(file));
  assertSafeRegularFile(file);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) refusePath(`Refusing to read non-regular runtime file '${path.resolve(file)}'`);
    if (stat.size > MAX_RUNTIME_FILE_BYTES) {
      const error = new Error(`Refusing to read oversized runtime file '${path.resolve(file)}' (${stat.size} > ${MAX_RUNTIME_FILE_BYTES} bytes)`);
      (error as NodeJS.ErrnoException).code = RESOURCE_LIMIT;
      throw error;
    }
    // Read in bounded chunks rather than allocating the maximum for every
    // tiny lock/state file. A file that grows after fstat is still detected.
    const chunks: Buffer[] = [];
    let total = 0;
    let firstRead = true;
    while (true) {
      const remaining = MAX_RUNTIME_FILE_BYTES + 1 - Math.min(total, MAX_RUNTIME_FILE_BYTES + 1);
      const requested = firstRead ? Math.min(RUNTIME_READ_CHUNK_BYTES, Math.max(1, stat.size + 1)) : Math.min(RUNTIME_READ_CHUNK_BYTES, remaining);
      firstRead = false;
      const chunk = Buffer.allocUnsafe(requested);
      const count = fs.readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      total += count;
      if (total > MAX_RUNTIME_FILE_BYTES) {
        const error = new Error(`Refusing to read oversized runtime file '${path.resolve(file)}' (> ${MAX_RUNTIME_FILE_BYTES} bytes)`);
        (error as NodeJS.ErrnoException).code = RESOURCE_LIMIT;
        throw error;
      }
    }
    return Buffer.concat(chunks, total).toString(encoding);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      refusePath(`Refusing to read symlink runtime file '${path.resolve(file)}'`);
    }
    throw error;
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

/**
 * Preserve an existing runtime file before a schema migration or corrupt-file
 * recovery. The backup is created atomically in the same directory and is
 * never replaced once present, so the first copy remains useful evidence for
 * recovery. Returns the backup path when a source existed.
 */
export function backupRegularFile(file: string, backup = `${file}.bak`): string | undefined {
  validatePrivateDirectory(path.dirname(file));
  let source: fs.Stats;
  try { source = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (source.isSymbolicLink() || !source.isFile()) {
    refusePath(`Refusing to back up symlink or non-regular runtime file '${path.resolve(file)}'`);
  }
  // Never follow or overwrite a user-controlled backup path.
  try {
    const existing = fs.lstatSync(backup);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      refusePath(`Refusing to use non-regular runtime backup '${path.resolve(backup)}'`);
    }
    return backup;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  atomicWriteFile(backup, readRegularFile(file), { mode: 0o600, chmodAfterRename: true });
  return backup;
}

/**
 * Remove only an existing regular file; ownership cleanup never removes a
 * symlink or follows a symlinked parent. Validate the complete parent chain
 * before inspecting the target, since lstat(file) alone still follows parent
 * symlinks during path resolution.
 */
export function safeUnlinkRegularFile(file: string): void {
  try {
    validatePrivateDirectory(path.dirname(file));
  } catch (error) {
    // A missing parent means the target cannot exist. Security refusals must
    // propagate so callers do not continue as though cleanup was safe.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return;
  try { fs.unlinkSync(file); } catch { /* concurrent replacement/removal */ }
}

function processIsAlive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    // ESRCH is the only definitive "not alive" result. EPERM (and unknown
    // platform-specific probe errors) must be treated as alive so a lock is
    // not removed while its owner is merely uninspectable.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function staleLockCanBeRemoved(lockFile: string, staleMs: number): boolean {
  assertSafeRegularFile(lockFile);
  if (Date.now() - fs.lstatSync(lockFile).mtimeMs <= staleMs) return false;
  try {
    const owner = JSON.parse(readRegularFile(lockFile)) as LockOwner;
    return !processIsAlive(owner.pid);
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
    return true;
  }
}

/** Run a synchronous operation while holding a crash-recoverable file lock. */
export function withFileLock<T>(
  file: string,
  operation: () => T,
  options: { busyMessage: string; waitMs?: number; staleMs?: number },
): T {
  const lockFile = `${file}.lock`;
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const token = randomUUID();
  let descriptor: number | undefined;
  while (descriptor === undefined) {
    try {
      // O_EXCL prevents following an existing symlink; O_NOFOLLOW also makes
      // the intent explicit on Unix and closes the creation race where available.
      assertSafeRegularFile(lockFile);
      const created = fs.openSync(lockFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
      try {
        fs.writeFileSync(created, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
        descriptor = created;
      } catch (error) {
        try { fs.closeSync(created); } catch { /* best effort */ }
        safeUnlinkRegularFile(lockFile);
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Existing symlinks and non-regular locks are never stale-recovered.
      try {
        assertSafeRegularFile(lockFile);
        if (staleLockCanBeRemoved(lockFile, staleMs)) safeUnlinkRegularFile(lockFile);
      } catch (lockError) {
        if (isUnsafeRuntimePath(lockError)) throw lockError;
        // Another process released or replaced the lock.
      }
      if (Date.now() >= deadline) throw new Error(options.busyMessage);
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
  try {
    return operation();
  } finally {
    try { fs.closeSync(descriptor); } catch { /* already closed */ }
    try {
      const owner = JSON.parse(readRegularFile(lockFile)) as LockOwner;
      if (owner.token === token) safeUnlinkRegularFile(lockFile);
    } catch (error) {
      // A symlinked parent is a security refusal, not an ordinary race. Do not
      // hide it and continue as though the lock was safely released.
      if (isUnsafeRuntimePath(error)) throw error;
      /* already released or replaced */
    }
  }
}

/** Replace a file through a same-directory temporary file, cleaning up on failure. */
export function atomicWriteFile(
  file: string,
  contents: string,
  options: { mode?: number; chmodAfterRename?: boolean; platform?: NodeJS.Platform } = {},
): void {
  const mode = options.mode ?? 0o600;
  const platform = options.platform ?? process.platform;
  // chmod is not a portable permission primitive on Windows. In particular,
  // chmodSync can toggle the read-only DOS attribute instead of setting Unix
  // mode bits, so callers must not use it as part of the Windows write path.
  const restrictAfterRename = options.chmodAfterRename === true && platform !== "win32";
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // A destination symlink must never be replaced on the Windows unlink path,
    // and the temporary itself is created with exclusive/no-follow flags.
    assertSafeRegularFile(file);
    const descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    try { fs.writeFileSync(descriptor, contents); } finally { fs.closeSync(descriptor); }
    if (restrictAfterRename) {
      const tempDescriptor = fs.openSync(temporary, fs.constants.O_RDONLY | NOFOLLOW);
      try { fs.fchmodSync(tempDescriptor, mode); } finally { fs.closeSync(tempDescriptor); }
    }
    assertSafeRegularFile(temporary);
    assertSafeRegularFile(file);
    if (platform === "win32") {
      // Windows rejects rename over an existing destination (EEXIST/EPERM),
      // unlike POSIX. Remove it first; the temporary is same-directory and is
      // always cleaned up below. This is the closest portable replacement
      // available to Node's fs API.
      try {
        // assertSafeRegularFile above intentionally rejects a symlink rather
        // than unlinking it. This path is inherently less atomic on Windows.
        fs.unlinkSync(file);
      } catch (error) {
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        if (code !== "ENOENT") throw error;
      }
      fs.renameSync(temporary, file);
    } else {
      fs.renameSync(temporary, file);
    }
    if (restrictAfterRename) {
      const targetDescriptor = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
      try { fs.fchmodSync(targetDescriptor, mode); } finally { fs.closeSync(targetDescriptor); }
    }
  } finally {
    safeUnlinkRegularFile(temporary);
  }
}
