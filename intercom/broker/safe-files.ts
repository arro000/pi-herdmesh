import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, parse, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
/** Hard ceiling for intercom runtime artifacts, including corrupt input. */
export const MAX_RUNTIME_FILE_BYTES = 4 * 1024 * 1024;
const RUNTIME_READ_CHUNK_BYTES = 64 * 1024;
const RESOURCE_LIMIT = "ERR_RUNTIME_FILE_TOO_LARGE";
export const UNSAFE_RUNTIME_PATH = "ERR_UNSAFE_RUNTIME_PATH";

function unsafe(message: string): never {
  const error = new Error(message);
  (error as NodeJS.ErrnoException).code = UNSAFE_RUNTIME_PATH;
  throw error;
}

export function isUnsafeRuntimePath(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === UNSAFE_RUNTIME_PATH;
}

function checkDirectoryChain(directory: string, create: boolean, platform: NodeJS.Platform): void {
  const absolute = resolve(directory);
  const root = parse(absolute).root;
  const components = relative(root, absolute).split(sep).filter(Boolean);
  let current = root;
  for (const component of components) {
    current = join(current, component);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(current, { mode: 0o700 });
      stat = lstatSync(current);
    }
    // lstat is intentional: Windows junctions/reparse points visible to Node
    // as symlinks are rejected rather than resolved by recursive mkdir.
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      unsafe(`Refusing to use non-private runtime directory '${absolute}'`);
    }
    if (create && platform !== "win32" && current === absolute) {
      let descriptor: number | undefined;
      try {
        descriptor = openSync(current, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
        const opened = fstatSync(descriptor);
        if (opened.isSymbolicLink?.() || !opened.isDirectory()) unsafe(`Refusing to use non-private runtime directory '${absolute}'`);
        try {
          fchmodSync(descriptor, 0o700);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
          chmodSync(current, 0o700);
          const repaired = lstatSync(current);
          if (repaired.isSymbolicLink() || !repaired.isDirectory()) unsafe(`Refusing to use non-private runtime directory '${absolute}'`);
        }
      } finally {
        if (descriptor !== undefined) {
          try { closeSync(descriptor); } catch { /* best effort */ }
        }
      }
    }
  }
}

/** Validate (and, for writers, create) every directory component without following symlinks. */
export function ensureRuntimeDirectory(directory: string, platform: NodeJS.Platform = process.platform): void {
  checkDirectoryChain(directory, true, platform);
}

/** Validate every existing directory component; unlike ensure, never creates on read. */
export function validateRuntimeDirectory(directory: string): void {
  checkDirectoryChain(directory, false, process.platform);
}

function assertRegularTarget(filePath: string, allowAbsent = true): void {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (allowAbsent && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) unsafe(`Refusing to use symlink or non-regular runtime file '${resolve(filePath)}'`);
}

/** Read an artifact only after validating its complete parent directory chain. */
export function readRuntimeFile(filePath: string, encoding: BufferEncoding = "utf8"): string {
  validateRuntimeDirectory(resolve(filePath, ".."));
  assertRegularTarget(filePath, false);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) unsafe(`Refusing to read non-regular runtime file '${resolve(filePath)}'`);
    if (stat.size > MAX_RUNTIME_FILE_BYTES) {
      const error = new Error(`Refusing to read oversized runtime file '${resolve(filePath)}' (${stat.size} > ${MAX_RUNTIME_FILE_BYTES} bytes)`);
      (error as NodeJS.ErrnoException).code = RESOURCE_LIMIT;
      throw error;
    }
    // Read in bounded chunks rather than allocating based on an untrusted
    // runtime-file size. A file that grows after fstat is detected as well.
    const chunks: Buffer[] = [];
    let total = 0;
    let firstRead = true;
    while (true) {
      const remaining = MAX_RUNTIME_FILE_BYTES + 1 - Math.min(total, MAX_RUNTIME_FILE_BYTES + 1);
      const requested = firstRead
        ? Math.min(RUNTIME_READ_CHUNK_BYTES, Math.max(1, stat.size + 1))
        : Math.min(RUNTIME_READ_CHUNK_BYTES, remaining);
      firstRead = false;
      const chunk = Buffer.allocUnsafe(requested);
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      total += count;
      if (total > MAX_RUNTIME_FILE_BYTES) {
        const error = new Error(`Refusing to read oversized runtime file '${resolve(filePath)}' (> ${MAX_RUNTIME_FILE_BYTES} bytes)`);
        (error as NodeJS.ErrnoException).code = RESOURCE_LIMIT;
        throw error;
      }
    }
    return Buffer.concat(chunks, total).toString(encoding);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") unsafe(`Refusing to read symlink runtime file '${resolve(filePath)}'`);
    throw error;
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

/** Create a regular artifact exclusively, used for lock ownership. */
export function createRuntimeFile(
  filePath: string,
  contents: string,
  options: { mode?: number; platform?: NodeJS.Platform } = {},
): void {
  const mode = options.mode ?? 0o600;
  const platform = options.platform ?? process.platform;
  const absolute = resolve(filePath);
  validateRuntimeDirectory(resolve(absolute, ".."));
  assertRegularTarget(absolute);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
    if (platform !== "win32") fchmodSync(descriptor, mode);
    const bytes = Buffer.from(contents, "utf8");
    let offset = 0;
    while (offset < bytes.length) offset += requireWrite(descriptor, bytes, offset);
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

/** Atomically write a regular artifact, refusing destination symlinks. */
export function writeRuntimeFile(
  filePath: string,
  contents: string,
  options: { mode?: number; platform?: NodeJS.Platform } = {},
): void {
  const mode = options.mode ?? 0o600;
  const platform = options.platform ?? process.platform;
  const absolute = resolve(filePath);
  validateRuntimeDirectory(resolve(absolute, ".."));
  assertRegularTarget(absolute);
  const temporary = `${absolute}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
    try {
      if (platform !== "win32") fchmodSync(descriptor, mode);
      // writeFileSync on a descriptor does not reopen or follow a path.
      const bytes = Buffer.from(contents, "utf8");
      let offset = 0;
      while (offset < bytes.length) offset += (requireWrite(descriptor, bytes, offset));
    } finally {
      closeSync(descriptor);
      descriptor = undefined;
    }
    assertRegularTarget(temporary, false);
    assertRegularTarget(absolute);
    if (platform === "win32") {
      // Windows cannot rename over an existing file. Never unlink a symlink or
      // any non-regular destination on this less-atomic replacement path.
      try { unlinkSync(absolute); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    renameSync(temporary, absolute);
    if (platform !== "win32") {
      const target = openSync(absolute, constants.O_RDONLY | NOFOLLOW);
      try { fchmodSync(target, mode); } finally { closeSync(target); }
    }
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* best effort */ }
    }
    try { assertRegularTarget(temporary, false); unlinkSync(temporary); } catch { /* absent or unsafe temp */ }
  }
}

// fs.writeSync is kept behind a tiny helper so writes remain descriptor-based.
function requireWrite(descriptor: number, bytes: Buffer, offset: number): number {
  return writeSync(descriptor, bytes, offset, bytes.length - offset, null);
}

/** Remove only a regular artifact (or a Unix socket when explicitly allowed). */
export function removeRuntimeFile(filePath: string, options: { allowSocket?: boolean; platform?: NodeJS.Platform } = {}): void {
  const platform = options.platform ?? process.platform;
  validateRuntimeDirectory(resolve(filePath, ".."));
  let stat;
  try { stat = lstatSync(filePath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const socket = typeof stat.isSocket === "function" && stat.isSocket();
  if (stat.isSymbolicLink()) unsafe(`Refusing to remove symlink runtime file '${resolve(filePath)}'`);
  if (!stat.isFile() && !(options.allowSocket && socket && platform !== "win32")) {
    unsafe(`Refusing to remove non-regular runtime file '${resolve(filePath)}'`);
  }
  try { unlinkSync(filePath); } catch { /* concurrent removal/replacement */ }
}
