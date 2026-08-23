import fs from "node:fs";
import path from "node:path";

const MAX_PROFILE_BYTES = 16 * 1024;
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const PROFILE_READ_CHUNK_BYTES = 4096;

export interface AgentProfile {
  name: string;
  file: string;
  prompt: string;
  args: string[];
}

function isDirectory(candidate: string): boolean {
  try {
    const stat = fs.lstatSync(candidate);
    // A project-controlled `.pi/agents` symlink could redirect profile
    // discovery into an unrelated trusted directory. Profile files may be
    // symlinks only when they resolve back under a real project profile root.
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch { return false; }
}

/** Find the nearest project profile root. Both supported directories may coexist. */
export function profileDirectories(cwd: string): string[] {
  let current = path.resolve(cwd);
  while (true) {
    const directories = [path.join(current, ".agents", "agents"), path.join(current, ".pi", "agents")]
      .filter(isDirectory);
    if (directories.length > 0) return directories;
    const parent = path.dirname(current);
    if (parent === current) return [];
    current = parent;
  }
}

function safeProfileFiles(cwd: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const directory of profileDirectories(cwd)) {
    let root: string;
    try { root = fs.realpathSync(directory); } catch { continue; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".md")) continue;
      const name = entry.name.slice(0, -3);
      if (!PROFILE_NAME.test(name)) continue;
      const candidate = path.join(directory, entry.name);
      try {
        const real = fs.realpathSync(candidate);
        if (real !== root && !real.startsWith(`${root}${path.sep}`)) continue;
        if (!fs.statSync(real).isFile()) continue;
        files.set(name, real); // .pi/agents wins when both define the same name.
      } catch {
        // Ignore unreadable and unsafe entries without breaking discovery.
      }
    }
  }
  return files;
}

export function profileNames(cwd: string): string[] {
  return [...safeProfileFiles(cwd).keys()].sort();
}

function frontmatterValue(frontmatter: string, key: string): string | undefined {
  const value = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim();
  if (!value) return undefined;
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1).trim();
  }
  return value;
}

export function loadProfile(cwd: string, name?: string): AgentProfile | undefined {
  if (!name) return undefined;
  if (!PROFILE_NAME.test(name)) throw new Error(`Invalid agent profile name '${name}'`);
  const files = safeProfileFiles(cwd);
  const file = files.get(name);
  if (!file) {
    const searched = profileDirectories(cwd);
    const locations = searched.length > 0 ? searched.join(" or ") : ".pi/agents or .agents/agents";
    const available = [...files.keys()].sort();
    const suffix = available.length > 0 ? ` Available profiles: ${available.join(", ")}.` : " No profiles are available.";
    throw new Error(`Unknown agent profile '${name}'. Expected ${name}.md in ${locations}.${suffix} Omit agent to use Pi defaults; there is no implicit 'default' profile.`);
  }
  const stat = fs.statSync(file);
  if (stat.size > MAX_PROFILE_BYTES) throw new Error(`Agent profile '${name}' exceeds 16 KB`);
  // The size check above can race with a profile replacement or growth. Read
  // through a descriptor in bounded chunks so an accepted profile cannot cause
  // an unbounded allocation before frontmatter validation.
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.size > MAX_PROFILE_BYTES) {
      throw new Error(`Agent profile '${name}' exceeds 16 KB`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const requested = Math.min(PROFILE_READ_CHUNK_BYTES, MAX_PROFILE_BYTES + 1 - total);
      const chunk = Buffer.allocUnsafe(requested);
      const count = fs.readSync(descriptor, chunk, 0, requested, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_PROFILE_BYTES) throw new Error(`Agent profile '${name}' exceeds 16 KB`);
      chunks.push(chunk.subarray(0, count));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8");
    if (raw.includes("\0")) throw new Error(`Agent profile '${name}' contains invalid null bytes`);
    const match = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
    const frontmatter = match?.[1] ?? "";
    const body = match ? raw.slice(match[0].length).trim() : raw.trim();
    const model = frontmatterValue(frontmatter, "model");
    const thinking = frontmatterValue(frontmatter, "thinking");
    if (model && model.length > 256) throw new Error(`Model name in profile '${name}' exceeds 256 characters`);
    if (thinking && !THINKING_LEVELS.has(thinking)) {
      throw new Error(`Invalid thinking level '${thinking}' in profile '${name}'`);
    }
    return {
      name,
      file,
      prompt: body ? `[ROLE: ${name}]\n${body}\n\n` : "",
      args: [...(model ? ["--model", model] : []), ...(thinking ? ["--thinking", thinking] : [])],
    };
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}
