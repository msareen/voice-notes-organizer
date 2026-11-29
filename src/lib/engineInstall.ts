import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import crypto from "node:crypto";
import fs from "fs-extra";
import { realpath } from "node:fs/promises";
import type { AccelBackend } from "../types.ts";

/**
 * Engine-agnostic pieces of "install and resolve a vendored binary +
 * models under a vno-managed folder, tracked by a vno-install.json
 * manifest" - shared by whisper.cpp (lib/whisper/whispercpp.ts) and llama.cpp
 * (lib/llama/llamacpp.ts). Nothing here knows which engine it's serving; each
 * engine module binds an `EngineRoot` describing its own folder name and
 * manifest description text, and calls through to these.
 *
 * Per-platform binary acquisition (release asset picking, Homebrew formula
 * names, source-build recipes) and model catalog/naming stay in the engine
 * modules - those genuinely differ per engine.
 */

export const isWindows = os.platform() === "win32";
export const isMac = os.platform() === "darwin";

// vno is a globally-installed CLI, not a project you `bun install` into, so
// "local" has no cwd to anchor to: it means beside vno's own install,
// resolved off import.meta.url the same way the server finds its asset
// directory. For a `bun install -g` that's a folder inside the package
// manager's global node_modules - one it owns and may replace on update - so
// local is opt-in only (`vno setup --local`), meant for working on vno from a
// checkout. Everything defaults to global.
export const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Which install root a call targets: under $HOME (the default), or beside this vno install (development). */
export type InstallMode = "local" | "global";

/** Where installs and downloads go unless `vno setup --local` asked otherwise. */
export const DEFAULT_INSTALL_MODE: InstallMode = "global";

/** Printed whenever something is about to be installed into the local root. */
export const LOCAL_INSTALL_WARNING =
  "Local install: this goes beside this copy of vno, which is meant for vno development. " +
  "Under a `bun install -g`, that folder belongs to the package manager and an update can remove it. " +
  "Leave out --local to install globally instead.";

/** The binary an install produced or was pointed at, as recorded in vno-install.json. */
export interface BinaryRecord {
  path: string;
  name: string;
  source: string;
  /** The release asset it came out of, when it came from one. */
  asset?: string;
}

/** The accelerator backend baked into the installed binary. */
export interface AccelRecord {
  backend: AccelBackend;
  name: string | null;
}

/** vno-install.json. Every field but `description` is whatever the run that wrote it recorded. */
export interface InstallManifest {
  /** Human-readable, for anyone who opens the file - never read back by vno. */
  description?: string;
  version?: string;
  platform?: string;
  arch?: string;
  mode?: InstallMode;
  binary?: BinaryRecord;
  accel?: AccelRecord;
  installedAt?: string;
  /** Absolute paths of models downloaded into this root, keyed by model stem. */
  models?: Record<string, string>;
}

export interface InstallLayout {
  root: string;
  binDir: string;
  modelsDir: string;
  manifestPath: string;
}

/** Identifies an engine's own folder name and manifest text - the only per-engine bits these helpers need. */
export interface EngineRoot {
  /** e.g. "whisper-cpp" / "llama-cpp" - the folder name under PACKAGE_ROOT and under $HOME. */
  folderName: string;
  /** Purely informational text written into vno-install.json's `description` field. */
  manifestDescription: string;
}

/** Where `engine`'s folder lives for the given mode. */
export function resolveInstallRoot(engine: EngineRoot, mode: InstallMode = DEFAULT_INSTALL_MODE): string {
  if (mode === "global") {
    if (isWindows) {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
      return path.join(localAppData, engine.folderName);
    }
    return path.join(os.homedir(), `.${engine.folderName}`);
  }
  return path.join(PACKAGE_ROOT, engine.folderName);
}

/** The fixed layout inside an install root, local or global. */
export function installPaths(root: string): InstallLayout {
  return {
    root,
    binDir: path.join(root, "bin"),
    modelsDir: path.join(root, "models"),
    manifestPath: path.join(root, "vno-install.json"),
  };
}

/** Reads vno-install.json for a root, or null if it's not there or unreadable. */
export async function readManifest(root: string): Promise<InstallManifest | null> {
  const { manifestPath } = installPaths(root);
  try {
    return await fs.readJson(manifestPath);
  } catch {
    return null;
  }
}

/** Writes vno-install.json, creating the root/bin/models layout if needed. */
export async function writeManifest(engine: EngineRoot, root: string, data: InstallManifest): Promise<void> {
  const paths = installPaths(root);
  await fs.ensureDir(paths.binDir);
  await fs.ensureDir(paths.modelsDir);
  await fs.writeJson(paths.manifestPath, { ...data, description: engine.manifestDescription }, { spaces: 2 });
}

/** Both install roots, local first (an explicit `--local` dev install wins) - used by resolution that must check both. */
export function bothInstallRoots(engine: EngineRoot): string[] {
  return [resolveInstallRoot(engine, "local"), resolveInstallRoot(engine, "global")];
}

/**
 * Whether a model file is one vno put there - i.e. it sits inside either
 * install root's models/. This is the line deletion is allowed to cross and
 * nothing else is: a model found via Homebrew's share directory belongs to
 * brew, and one found through WHISPER_MODEL_PATH/VNO_LLAMA_MODEL_PATH belongs
 * to whoever pointed the variable there. Both are referenced, never copied,
 * so removing them would be deleting someone else's file out from under a
 * different tool.
 */
export function isManagedModel(engine: EngineRoot, filePath: string): boolean {
  const resolved = path.resolve(filePath);
  return bothInstallRoots(engine).some((root) => {
    const rel = path.relative(installPaths(root).modelsDir, resolved);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/** What `removeEngineModel` did, so a caller can report bytes reclaimed. */
export interface ModelRemoval {
  removed: boolean;
  reason?: string;
  freedBytes: number;
}

/**
 * Deletes one model file vno installed, and drops whatever manifest entry
 * pointed at it. Refuses anything outside the engine's own models/ dirs (see
 * `isManagedModel`) rather than trusting the caller's path.
 *
 * The manifest sweep matches on the recorded *value*, not the key, because
 * the two engines key `models` differently - whisper.cpp by stem, llama.cpp
 * by filename - and a stale entry pointing at a file that no longer exists
 * would make `resolveModel` hand out a dead path.
 */
export async function removeEngineModel(engine: EngineRoot, filePath: string): Promise<ModelRemoval> {
  const resolved = path.resolve(filePath);
  if (!isManagedModel(engine, resolved)) {
    return { removed: false, reason: "not inside a vno-managed models/ folder", freedBytes: 0 };
  }

  const stats = await fs.stat(resolved).catch(() => null);
  if (!stats?.isFile()) return { removed: false, reason: "not found", freedBytes: 0 };

  try {
    await fs.remove(resolved);
  } catch (err) {
    return { removed: false, reason: err instanceof Error ? err.message : String(err), freedBytes: 0 };
  }

  for (const root of bothInstallRoots(engine)) {
    const manifest = await readManifest(root);
    if (!manifest?.models) continue;
    const kept = Object.entries(manifest.models).filter(([, recorded]) => path.resolve(recorded) !== resolved);
    if (kept.length === Object.keys(manifest.models).length) continue;
    // A failed manifest rewrite must not turn a successful delete into an
    // error - the file is already gone, and a stale entry self-heals on the
    // next download of the same model.
    await writeManifest(engine, root, { ...manifest, models: Object.fromEntries(kept) }).catch(() => {});
  }

  return { removed: true, freedBytes: stats.size };
}

/** Runs a command and collects stdout, never throwing - used for probes. */
export function probeCommand(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out.trim() : null));
  });
}

/** What accelerator this machine could plausibly use, decided at install time. */
export interface AccelCandidate {
  backend: "cpu" | "cuda";
  name: string | null;
  driverVersion: string | null;
  cudaVersion: string | null;
}

/**
 * What accelerator this machine can plausibly use, decided at install time
 * rather than probed at runtime - a binary's accel backend is fixed by which
 * one got installed, not chosen per run the way torch's device is. Shared by
 * every engine: it's a question about the GPU, not about whisper.cpp or
 * llama.cpp specifically.
 *
 * The CUDA version that matters for picking a prebuilt asset is the driver's
 * supported runtime - plain `nvidia-smi` prints it as "CUDA Version: X.Y" in
 * its header - not whether a CUDA *toolkit* (`nvcc`) is installed. NVIDIA
 * drivers are backward compatible with older CUDA runtimes, and release
 * assets typically bundle their own runtime DLLs, so a machine with a current
 * driver and no toolkit at all still runs a prebuilt CUDA build fine.
 * Checking for `nvcc` instead would wrongly report "no CUDA" on exactly that
 * (common) machine.
 */
export async function detectAccelCandidate(): Promise<AccelCandidate> {
  const gpuInfo = await probeCommand("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]);
  if (!gpuInfo) {
    return { backend: "cpu", name: null, driverVersion: null, cudaVersion: null };
  }
  const [name, driverVersion] = gpuInfo.split(",").map((s) => s.trim());

  const plain = await probeCommand("nvidia-smi", []);
  const versionMatch = plain && plain.match(/CUDA Version:\s*([\d.]+)/i);

  return {
    backend: "cuda",
    name: name || "NVIDIA GPU",
    driverVersion: driverVersion || null,
    cudaVersion: versionMatch ? versionMatch[1] : null,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function findFile(dir: string, filename: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFile(full, filename);
      if (found) return found;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return full;
    }
  }
  return null;
}

/**
 * Points vno at a binary the user already has, instead of installing one.
 * `inputPath` can be the binary itself or a folder containing it (searched
 * for any of `binaryNames`). Never copies the file - the resolved absolute
 * path is recorded in vno-install.json, the same reference-don't-copy
 * approach model resolution uses for a model found outside the active
 * install root.
 */
export async function registerExternalBinary(
  engine: EngineRoot,
  binaryNames: string[],
  defaultVersion: string,
  inputPath: string,
  {
    mode = DEFAULT_INSTALL_MODE,
    backend = "unknown",
    name = null,
  }: { mode?: InstallMode; backend?: AccelRecord["backend"]; name?: string | null } = {}
): Promise<InstallManifest> {
  const expanded = inputPath.replace(/^~(?=$|[\\/])/, os.homedir());
  const resolved = path.resolve(expanded);
  const stats = await fs.stat(resolved).catch(() => null);
  if (!stats) throw new Error(`${resolved} doesn't exist.`);

  let binaryPath = resolved;
  if (stats.isDirectory()) {
    let found: string | null = null;
    for (const candidateName of binaryNames) {
      found = await findFile(resolved, candidateName);
      if (found) break;
    }
    if (!found) {
      throw new Error(`Couldn't find a binary (${binaryNames.join(", ")}) under ${resolved}.`);
    }
    binaryPath = found;
  }

  const root = resolveInstallRoot(engine, mode);
  const existing = (await readManifest(root)) || {};
  const manifest: InstallManifest = {
    ...existing,
    version: existing.version || defaultVersion,
    platform: os.platform(),
    arch: os.arch(),
    mode,
    binary: { path: binaryPath, name: path.basename(binaryPath), source: "external" },
    accel: { backend, name },
    installedAt: new Date().toISOString(),
  };
  await writeManifest(engine, root, manifest);
  return manifest;
}

// ---------------------------------------------------------------------------
// Downloading: shared by release binary archives and model files.
// Redirect-following and resumable, writes to a .part file so an
// interrupted run never leaves something that looks complete.
// ---------------------------------------------------------------------------

/** Bytes received so far, and the total when the server declared one. */
export interface DownloadProgress {
  received: number;
  total: number | null;
}

export type DownloadProgressCallback = (progress: DownloadProgress) => void;

/** Lowercase hex SHA-256 of a file's contents, streamed rather than loaded whole. */
export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    hash.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** What a checksum mismatch handler is told, to explain the choice to the user. */
export interface ChecksumMismatch {
  filename: string;
  expected: string;
  actual: string;
}

/**
 * Asked only when a *known* checksum doesn't match a freshly downloaded file
 * - never for a model with no checksum on file, which skips the check
 * entirely. Return true to delete the file (and retry/try the next mirror),
 * false to keep it anyway. vno never deletes a download on a checksum
 * mismatch without this confirmation - see downloadModel in whispercpp.ts and
 * llamacpp.ts, the only callers.
 */
export type ChecksumMismatchHandler = (info: ChecksumMismatch) => Promise<boolean> | boolean;

interface DownloadOptions {
  onProgress?: DownloadProgressCallback | null;
  headers?: Record<string, string>;
}

/**
 * Downloads `url` to `destPath`, following redirects and resuming a partial
 * `.part` file with an HTTP Range request when one exists. Renames to the
 * final name only once the response has been fully written.
 */
export async function downloadFile(
  url: string,
  destPath: string,
  { onProgress = null, headers = {} }: DownloadOptions = {}
): Promise<string> {
  const partPath = `${destPath}.part`;
  await fs.ensureDir(path.dirname(destPath));

  let startAt = 0;
  if (await fs.pathExists(partPath)) {
    startAt = (await fs.stat(partPath)).size;
  }

  const requestHeaders: Record<string, string> = { ...headers };
  if (startAt > 0) requestHeaders.Range = `bytes=${startAt}-`;

  const response = await fetch(url, { headers: requestHeaders, redirect: "follow" });
  if (!response.ok && response.status !== 206) {
    // A server that doesn't honour Range starts over from the top.
    if (startAt > 0 && response.status !== 416) {
      await fs.remove(partPath);
      return downloadFile(url, destPath, { onProgress, headers });
    }
    throw new Error(`Download failed: ${response.status} ${response.statusText} (${url})`);
  }
  if (!response.body) throw new Error(`Download failed: ${url} returned no body`);

  const resumed = response.status === 206;
  const total = Number(response.headers.get("content-length") || 0) + (resumed ? startAt : 0);
  const writeStream = fs.createWriteStream(partPath, { flags: resumed ? "a" : "w" });

  let received = resumed ? startAt : 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    await new Promise<void>((resolve, reject) => {
      writeStream.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
    });
    if (onProgress) onProgress({ received, total: total || null });
  }
  await new Promise<void>((resolve, reject) => writeStream.end((err?: Error | null) => (err ? reject(err) : resolve())));

  await fs.move(partPath, destPath, { overwrite: true });
  return destPath;
}

// ---------------------------------------------------------------------------
// Minimal tar.gz extraction (no archiver dependency) - handles regular files
// only, which is all a prebuilt release tarball contains.
// ---------------------------------------------------------------------------

/** Extracts every regular file in a gzipped tar into destDir. */
export async function extractTarGz(tarGzPath: string, destDir: string): Promise<string[]> {
  const gz = await fs.readFile(tarGzPath);
  const buffer = zlib.gunzipSync(gz);

  const extracted: string[] = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive marker

    const name = tarString(header, 0, 100);
    if (!name) break;
    const prefix = tarString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(tarString(header, 124, 12) || "0", 8) || 0;
    const typeFlag = String.fromCharCode(header[156]);

    const dataStart = offset + 512;
    if (typeFlag === "0" || typeFlag === "\0") {
      const destPath = path.join(destDir, fullName);
      if (!path.resolve(destPath).startsWith(path.resolve(destDir) + path.sep)) {
        throw new Error(`Refusing to extract ${fullName}: escapes the destination directory`);
      }
      await fs.ensureDir(path.dirname(destPath));
      await fs.writeFile(destPath, buffer.subarray(dataStart, dataStart + size));
      extracted.push(destPath);
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return extracted;
}

function tarString(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8").trim();
}

// ---------------------------------------------------------------------------
// Minimal ZIP extraction (no archiver dependency - only DEFLATE and store are
// supported, which is what GitHub release zips use).
// ---------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

/** Extracts every file in a zip into destDir, keeping its internal paths. */
export async function extractZip(zipPath: string, destDir: string): Promise<string[]> {
  const buffer = await fs.readFile(zipPath);

  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error(`${zipPath} doesn't look like a zip file (no end-of-central-directory)`);

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  const extracted: string[] = [];
  for (let i = 0; i < entryCount; i++) {
    if (buffer.readUInt32LE(centralDirOffset) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`${zipPath} has a corrupt central directory entry`);
    }
    const compressionMethod = buffer.readUInt16LE(centralDirOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralDirOffset + 20);
    const nameLength = buffer.readUInt16LE(centralDirOffset + 28);
    const extraLength = buffer.readUInt16LE(centralDirOffset + 30);
    const commentLength = buffer.readUInt16LE(centralDirOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(centralDirOffset + 42);
    const name = buffer.toString("utf8", centralDirOffset + 46, centralDirOffset + 46 + nameLength);

    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new Error(`${zipPath} has a corrupt local file header for ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

    if (!name.endsWith("/")) {
      const destPath = path.join(destDir, name);
      // Zip slip: refuse anything that would land outside destDir.
      if (!path.resolve(destPath).startsWith(path.resolve(destDir) + path.sep)) {
        throw new Error(`Refusing to extract ${name}: escapes the destination directory`);
      }
      await fs.ensureDir(path.dirname(destPath));
      const data = compressionMethod === 8 ? zlib.inflateRawSync(compressed) : compressed;
      await fs.writeFile(destPath, data);
      extracted.push(destPath);
    }

    centralDirOffset += 46 + nameLength + extraLength + commentLength;
  }
  return extracted;
}

export { findFile, errorMessage };

/**
 * Adds `engine.folderName/` to .gitignore, but only in a dev checkout of this
 * repo (a .git directory beside package.json) - a globally installed vno has
 * no working tree to ignore anything in, and touching a file there would be
 * pointless at best.
 */
export async function ensureGitignoreEntry(engine: EngineRoot, mode: InstallMode): Promise<void> {
  if (mode !== "local") return;
  const gitDir = path.join(PACKAGE_ROOT, ".git");
  const gitignorePath = path.join(PACKAGE_ROOT, ".gitignore");
  if (!(await fs.pathExists(gitDir)) || !(await fs.pathExists(gitignorePath))) return;

  const content = await fs.readFile(gitignorePath, "utf8");
  const pattern = new RegExp(`(^|\\n)${engine.folderName}\\/?(\\r?\\n|$)`);
  if (pattern.test(content)) return;
  const separator = content.endsWith("\n") ? "" : "\n";
  await fs.appendFile(
    gitignorePath,
    `${separator}\n# ${engine.folderName} binary + models (vno setup, local mode)\n${engine.folderName}/\n`
  );
}

// ---------------------------------------------------------------------------
// Moving an install between the local and global roots
//
// `vno setup --global` / `--local` consolidate everything into the chosen
// root instead of leaving a second copy behind: the binary, every model, and
// every absolute path vno recorded about them. Both roots are fixed,
// computable paths, so a move is "move the files, then rewrite any recorded
// path that pointed inside the old root" - nothing else knows where they were.

/** If `p` is an absolute path inside `from`, the same path under `to`; otherwise null. */
export function rebasePath(p: string, from: string, to: string): string | null {
  if (!path.isAbsolute(p)) return null;
  const rel = path.relative(path.resolve(from), path.resolve(p));
  if (rel === "") return path.resolve(to);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return path.join(path.resolve(to), rel);
}

/** `rebasePath` against any of several spellings of the same folder. */
export function rebasePathFromAny(p: string, fromAliases: string[], to: string): string | null {
  for (const from of fromAliases) {
    const rebased = rebasePath(p, from, to);
    if (rebased) return rebased;
  }
  return null;
}

/**
 * The path with symlinks, junctions and Windows 8.3 short names (`MANASV~1`)
 * expanded, when it exists; otherwise just resolved. Paths are compared as
 * text, and Windows hands out both spellings of the same folder - a manifest
 * written under one would otherwise never match a root resolved under the other.
 */
export async function canonicalPath(p: string): Promise<string> {
  return realpath(p).catch(() => path.resolve(p));
}

/** Applies `fn` to every string anywhere inside `value`. */
async function mapStrings<T>(value: T, fn: (s: string) => Promise<string> | string): Promise<T> {
  if (typeof value === "string") return (await fn(value)) as T;
  if (Array.isArray(value)) return (await Promise.all(value.map((v) => mapStrings(v, fn)))) as T;
  if (value && typeof value === "object") {
    const entries = await Promise.all(
      Object.entries(value as Record<string, unknown>).map(async ([k, v]) => [k, await mapStrings(v, fn)] as const)
    );
    return Object.fromEntries(entries) as T;
  }
  return value;
}

/** What one `relocateInstall` did, for the caller to report. */
export interface RelocationReport {
  from: string;
  to: string;
  /** Paths relative to the root, moved into `to`. */
  moved: string[];
  /** Already present (same size) in `to`, so the copy in `from` was deleted. */
  duplicatesRemoved: string[];
  /** Left behind in `from`, with why - a clash with a different file, or a failed move. */
  kept: { path: string; reason: string }[];
  /** Bytes moved. */
  bytes: number;
  /** Whether `from` ended up empty and was deleted. */
  sourceRemoved: boolean;
  /** Every spelling `from` had before the move - for rebasing paths recorded elsewhere (config). */
  fromAliases: string[];
}

/**
 * Files the OS's file browser leaves in any folder it has shown: Finder's
 * `.DS_Store` and `._*` resource forks, Explorer's `Thumbs.db` and
 * `desktop.ini`. They aren't part of an install, so they never count as
 * something to move, and a folder holding only these counts as empty.
 */
const OS_CLUTTER = /^(\.DS_Store|\._.*|Thumbs\.db|desktop\.ini)$/i;

async function hasEntries(dir: string): Promise<boolean> {
  const entries = await fs.readdir(dir).catch(() => null);
  return Boolean(entries && entries.some((name) => !OS_CLUTTER.test(name)));
}

/** Files under `dir`, as paths relative to it (OS clutter left out). */
async function listFilesRecursive(dir: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (OS_CLUTTER.test(entry.name)) continue;
    const rel = path.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...(await listFilesRecursive(dir, rel)));
    else files.push(rel);
  }
  return files;
}

/** Deletes empty directories (OS clutter aside) bottom-up under (and including) `dir`. */
async function pruneEmptyDirs(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    if (entry.isDirectory()) await pruneEmptyDirs(path.join(dir, entry.name));
  }
  if (!(await hasEntries(dir))) await fs.remove(dir).catch(() => {});
}

async function pathSize(p: string): Promise<number> {
  const stats = await fs.stat(p).catch(() => null);
  if (!stats) return 0;
  if (!stats.isDirectory()) return stats.size;
  let total = 0;
  for (const rel of await listFilesRecursive(p)) total += (await fs.stat(path.join(p, rel)).catch(() => null))?.size ?? 0;
  return total;
}

export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** What `relocateInstall` would move, worked out without touching anything. */
export interface RelocationPlan {
  from: string;
  to: string;
  /** Top-level pieces (`bin`, each model file, anything else), relative to the root, with their sizes. */
  items: { path: string; bytes: number }[];
  /** Upper bound: duplicates already in `to` are deleted rather than moved. */
  totalBytes: number;
}

/** The dry run behind the "move it?" questions. Null when the other root has nothing in it. */
export async function planRelocation(engine: EngineRoot, to: InstallMode): Promise<RelocationPlan | null> {
  const from = resolveInstallRoot(engine, to === "global" ? "local" : "global");
  const dest = resolveInstallRoot(engine, to);
  if (path.resolve(from) === path.resolve(dest) || !(await hasEntries(from))) return null;
  const items: RelocationPlan["items"] = [];
  for (const name of await fs.readdir(from).catch(() => [] as string[])) {
    if (name === "vno-install.json" || OS_CLUTTER.test(name)) continue;
    if (name === "models") {
      for (const rel of await listFilesRecursive(path.join(from, "models"))) {
        items.push({ path: path.join("models", rel), bytes: await pathSize(path.join(from, "models", rel)) });
      }
    } else {
      items.push({ path: name, bytes: await pathSize(path.join(from, name)) });
    }
  }
  if (items.length === 0) return null;
  return { from, to: dest, items, totalBytes: items.reduce((sum, item) => sum + item.bytes, 0) };
}

/**
 * Moves whatever `engine` has in the other root into `to`'s root, merging
 * with anything already there, and rewrites vno-install.json to match.
 * Returns null when the other root has nothing to move.
 *
 * Clashes resolve in favour of what's already at the destination: a binary
 * there wins (the source's duplicate is deleted, so two binaries can't keep
 * competing in resolution), a model of the same size counts as the same
 * model (the source copy is deleted), and a model of a *different* size is
 * left where it is and reported - one of the two is probably a broken
 * download, and guessing which would risk deleting the good one. Every move
 * is independent: a locked or failed file is reported and the rest still
 * move. Across drives a move is a copy then a delete, so it takes as long as
 * the copy.
 */
export async function relocateInstall(
  engine: EngineRoot,
  to: InstallMode,
  { onLog = () => {} }: { onLog?: (line: string) => void } = {}
): Promise<RelocationReport | null> {
  const from = resolveInstallRoot(engine, to === "global" ? "local" : "global");
  const dest = resolveInstallRoot(engine, to);
  if (path.resolve(from) === path.resolve(dest) || !(await hasEntries(from))) return null;

  // Taken before anything moves: once the files are gone, neither the root
  // nor the paths recorded inside it can be expanded any more.
  const fromAliases = [...new Set([path.resolve(from), await canonicalPath(from)])];
  const report: RelocationReport = {
    from, to: dest, moved: [], duplicatesRemoved: [], kept: [], bytes: 0, sourceRemoved: false, fromAliases,
  };
  const rawSrcManifest = await readManifest(from);
  const srcManifest = rawSrcManifest
    ? await mapStrings(rawSrcManifest, (s) => (path.isAbsolute(s) ? canonicalPath(s) : s))
    : null;
  const dstManifest = await readManifest(dest);
  await fs.ensureDir(dest);

  const move = async (rel: string): Promise<boolean> => {
    const size = await pathSize(path.join(from, rel));
    onLog(`Moving ${rel} (${formatSize(size)})...`);
    try {
      await fs.move(path.join(from, rel), path.join(dest, rel));
      report.moved.push(rel);
      report.bytes += size;
      return true;
    } catch (err) {
      report.kept.push({ path: rel, reason: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };

  // The binary folder moves as one piece: the executable and the libraries
  // beside it only work together.
  let binaryMoved = false;
  let binaryLeftBehind = false;
  let destBinaryWins = false;
  const srcBin = path.join(from, "bin");
  const dstBin = path.join(dest, "bin");
  if (await hasEntries(srcBin)) {
    const recorded = dstManifest?.binary?.path;
    const destHasBinary = (await hasEntries(dstBin)) && (!recorded || (await fs.pathExists(recorded)));
    if (destHasBinary) {
      destBinaryWins = true;
      onLog(`${dest} already has its own binary - removing the duplicate in ${from}.`);
      try {
        await fs.remove(srcBin);
        report.duplicatesRemoved.push("bin");
      } catch (err) {
        report.kept.push({ path: "bin", reason: err instanceof Error ? err.message : String(err) });
        binaryLeftBehind = true;
      }
    } else {
      await fs.remove(dstBin).catch(() => {});
      binaryMoved = await move("bin");
      binaryLeftBehind = !binaryMoved;
    }
  }

  for (const relInModels of await listFilesRecursive(path.join(from, "models"))) {
    const rel = path.join("models", relInModels);
    const srcStat = await fs.stat(path.join(from, rel)).catch(() => null);
    const dstStat = await fs.stat(path.join(dest, rel)).catch(() => null);
    if (!srcStat) continue;
    if (!dstStat) {
      await move(rel);
    } else if (dstStat.size === srcStat.size) {
      await fs.remove(path.join(from, rel));
      report.duplicatesRemoved.push(rel);
    } else {
      report.kept.push({ path: rel, reason: `a different ${relInModels} (${formatSize(dstStat.size)}) is already in ${dest}` });
    }
  }

  // Anything else in the root (licences, notes someone left there).
  for (const name of await fs.readdir(from).catch(() => [] as string[])) {
    if (name === "bin" || name === "models" || name === "vno-install.json" || OS_CLUTTER.test(name)) continue;
    if (await fs.pathExists(path.join(dest, name))) report.kept.push({ path: name, reason: `${name} already exists in ${dest}` });
    else await move(name);
  }

  // The manifest: the source's record with every path rebased, merged with
  // the destination's own. Whichever side's binary survived keeps its fields.
  const rebased = srcManifest ? await mapStrings(srcManifest, (s) => rebasePathFromAny(s, fromAliases, dest) ?? s) : null;
  // A binary recorded outside both roots (one the user pointed vno at)
  // never moved, so its record carries over unchanged.
  if (rebased && (destBinaryWins || binaryLeftBehind)) {
    delete rebased.binary;
    delete rebased.accel;
  }
  let merged: InstallManifest | null =
    rebased && dstManifest ? (binaryMoved ? { ...dstManifest, ...rebased } : { ...rebased, ...dstManifest }) : (rebased ?? dstManifest);
  if (merged) {
    const models: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...rebased?.models, ...dstManifest?.models })) {
      if (typeof value === "string" && (await fs.pathExists(value))) models[key] = value;
    }
    merged = { ...merged, mode: to, models };
    const description = srcManifest?.description ?? dstManifest?.description ?? engine.manifestDescription;
    await fs.writeJson(installPaths(dest).manifestPath, { ...merged, description }, { spaces: 2 });
  }

  // The source keeps its manifest only while it still holds a binary, so a
  // leftover record can never point resolution back at files that moved.
  if (!binaryLeftBehind) await fs.remove(installPaths(from).manifestPath).catch(() => {});
  await pruneEmptyDirs(from);
  report.sourceRemoved = !(await fs.pathExists(from));
  if (to === "local") await ensureGitignoreEntry(engine, "local");
  return report;
}
