import path from "node:path";
import fs from "fs-extra";
import { which, runStep } from "../setup.ts";
import { HOMEBREW_URL } from "../webSources/whisperModels.ts";
import { llamaModelCatalog, llamaModelSources } from "../webSources/llamaModels.ts";
import {
  isWindows,
  isMac,
  errorMessage,
  downloadFile,
  sha256File,
  resolveInstallRoot as resolveEngineInstallRoot,
  installPaths,
  bothInstallRoots as bothEngineInstallRoots,
  isManagedModel as isEngineManagedModel,
  removeEngineModel,
  DEFAULT_INSTALL_MODE,
  relocateInstall,
  planRelocation,
} from "../engineInstall.ts";
import type { RelocationReport, RelocationPlan } from "../engineInstall.ts";
import type {
  InstallMode,
  EngineRoot,
  ModelRemoval,
  DownloadProgressCallback,
  ChecksumMismatchHandler,
} from "../engineInstall.ts";
import type { LlamaModelSource } from "../webSources/interfaces.ts";
import type { Config } from "../../types.ts";

/**
 * Installing and resolving the llama.cpp binary, and finding the (optional)
 * GGUF summarization models the user drops in - deliberately bare-bones,
 * unlike whisper.cpp's install story: llama.cpp is entirely optional, and
 * installing/updating the binary is the OS package manager's job
 * (`brew`/`winget`), not vno's. vno's only jobs here are (1) finding the
 * binary - PATH, or a manual override in `config.llamaCliPath` for when a
 * fresh `winget install` isn't visible on PATH in the same shell session -
 * and (2) knowing which folder(s) to look in for `.gguf` model files the
 * user places there themselves - vno can also download one of a curated
 * catalog (see webSources/llamaModels.ts:llamaModelCatalog and downloadModel below), each
 * with an optional SHA-256 checked once right after the download. No install
 * manifest either way.
 */

// Only the models/ folder concept is reused from engineInstall.ts (shared
// with whisper.cpp) - "local"/"global" now mean "which folder holds my
// models", never anything about the binary itself.
const ENGINE: EngineRoot = {
  folderName: "llama-cpp",
  manifestDescription: "Unused by llama.cpp's simplified install - kept only so the models/ folder layout matches whisper.cpp's.",
};

export type { InstallMode };

/** Where the local/global models folder lives for the given mode. */
export function resolveInstallRoot(mode: InstallMode = DEFAULT_INSTALL_MODE): string {
  return resolveEngineInstallRoot(ENGINE, mode);
}

export { installPaths };

/** Moves this engine's install from the other root into `to`'s - see engineInstall.ts:relocateInstall. */
export function relocate(to: InstallMode, opts: { onLog?: (line: string) => void } = {}): Promise<RelocationReport | null> {
  return relocateInstall(ENGINE, to, opts);
}

/** What `relocate(to)` would move, without moving anything. */
export function planRelocate(to: InstallMode): Promise<RelocationPlan | null> {
  return planRelocation(ENGINE, to);
}

/** Both models-folder roots, local first. */
export function bothInstallRoots(): string[] {
  return bothEngineInstallRoots(ENGINE);
}

/**
 * The models/ folder to show the user - whichever install root already has
 * one on disk (local first), or the default (global) root's folder (created if
 * missing) when neither does yet, so "Show models folder" always opens
 * somewhere real rather than erroring on a fresh install.
 */
export async function resolveModelsDir(): Promise<string> {
  for (const root of bothInstallRoots()) {
    const { modelsDir } = installPaths(root);
    if (await fs.pathExists(modelsDir)) return modelsDir;
  }
  const { modelsDir } = installPaths(resolveInstallRoot(DEFAULT_INSTALL_MODE));
  await fs.ensureDir(modelsDir);
  return modelsDir;
}

export type { LlamaModelSource };
export { llamaModelCatalog };

interface DownloadLlamaModelOptions {
  mode?: InstallMode;
  onProgress?: DownloadProgressCallback | null;
  onLog?: (line: string) => void;
  /**
   * Asked only if the catalog entry carries a `sha256` and the download
   * doesn't match it - see ChecksumMismatchHandler's doc comment. Omitted
   * entirely, a mismatch is logged and the file is kept rather than silently
   * deleted.
   */
  onChecksumMismatch?: ChecksumMismatchHandler;
}

/**
 * Downloads one of the curated `llamaModelCatalog()` entries into the given
 * install root's models/ directory - the guided counterpart to dropping a
 * `.gguf` in by hand. A file that fails validation once is deleted and
 * re-fetched exactly once, mirroring whisper.cpp's downloadModel. When the
 * catalog entry carries a `sha256`, it's verified once here, right after the
 * download - never on every later `listModels()` scan, which would mean
 * re-hashing a multi-gigabyte file on every startup.
 */
export async function downloadModel(
  alias: string,
  { mode = DEFAULT_INSTALL_MODE, onProgress = null, onLog = () => {}, onChecksumMismatch }: DownloadLlamaModelOptions = {}
): Promise<string> {
  const entry = llamaModelCatalog().find((m) => m.alias === alias);
  if (!entry) throw new Error(`"${alias}" isn't one of vno's curated summarization models.`);

  const existing = await resolveModel(entry.filename);
  if (existing) return existing;

  const root = resolveInstallRoot(mode);
  const { modelsDir } = installPaths(root);
  await fs.ensureDir(modelsDir);
  const destPath = path.join(modelsDir, entry.filename);
  const sources = llamaModelSources(entry.repo);
  const failures: string[] = [];

  for (const source of sources) {
    const url = `${source.base}/${entry.filename}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      onLog(`Downloading ${entry.filename}${attempt > 1 ? " (retry)" : ""} from ${source.label}...`);
      onLog(`  URL: ${url}`);
      try {
        await downloadFile(url, destPath, { onProgress });
      } catch (err) {
        // See whisper.cpp's downloadModel for why this moves to the next
        // mirror rather than retrying the same request, and leaves the
        // partial file for the next mirror to resume.
        failures.push(`${source.label}: ${errorMessage(err)}`);
        break;
      }

      const result = await validateModelFile(destPath);
      if (!result.valid) {
        onLog(`Downloaded file failed validation (${result.reason}); deleting and retrying.`);
        await fs.remove(destPath);
        await fs.remove(`${destPath}.part`).catch(() => {});
        if (attempt === 2) failures.push(`${source.label}: failed validation twice (${result.reason})`);
        continue;
      }

      if (entry.sha256) {
        const actual = await sha256File(destPath);
        if (actual.toLowerCase() !== entry.sha256.toLowerCase()) {
          onLog(`Checksum mismatch for ${entry.filename} (expected ${entry.sha256}, got ${actual}).`);
          const shouldDelete = onChecksumMismatch
            ? await onChecksumMismatch({ filename: entry.filename, expected: entry.sha256, actual })
            : false;
          if (shouldDelete) {
            await fs.remove(destPath);
            await fs.remove(`${destPath}.part`).catch(() => {});
            if (attempt === 2) failures.push(`${source.label}: checksum mismatch (deleted)`);
            continue;
          }
          onLog("Keeping the downloaded file despite the checksum mismatch.");
        }
      }

      return destPath;
    }
  }

  throw new Error(
    `Could not download ${entry.filename} from any source.\n` +
      failures.map((f) => `  - ${f}`).join("\n") +
      `\nTry again later, or set VNO_MODEL_BASE to a mirror you can reach.`
  );
}

/** Whether a model file sits inside one of vno's own local/global models/ folders. */
export function isManagedModel(filePath: string): boolean {
  return isEngineManagedModel(ENGINE, filePath);
}

/** Deletes one model file, refusing anything outside the local/global models/ folders. */
export async function removeModel(filePath: string): Promise<ModelRemoval> {
  return removeEngineModel(ENGINE, filePath);
}

// As of the b-series releases, llama.cpp's CLI binary is `llama-cli`(.exe).
// Older releases (and some package managers) still call it `main`.
const BINARY_NAMES = isWindows ? ["llama-cli.exe", "main.exe"] : ["llama-cli", "main"];

/**
 * Finds the llama.cpp binary: `config.llamaCliPath` first (a manual override
 * for when a fresh install isn't on this shell's PATH yet), then PATH under
 * any known spelling. No vendored install root, no manifest - the binary is
 * whatever the OS package manager put on PATH, or wherever the user pointed us.
 */
export async function resolveBinary(config: Pick<Config, "llamaCliPath"> | null | undefined): Promise<string | null> {
  const override = config?.llamaCliPath;
  if (override && (await fs.pathExists(override))) return override;

  for (const name of BINARY_NAMES) {
    const found = await which(name);
    if (found) return found;
  }
  return null;
}

/** Whether a usable llama.cpp binary can be found - never a spawn. */
export async function isLlamaInstalled(config: Pick<Config, "llamaCliPath"> | null | undefined): Promise<boolean> {
  return Boolean(await resolveBinary(config));
}

// ---------------------------------------------------------------------------
// Per-platform binary acquisition - both are one package-manager command;
// vno never downloads or builds llama.cpp itself.
// ---------------------------------------------------------------------------

export const WINGET_PACKAGE_ID = "ggml.llamacpp";

/** macOS: Homebrew. */
export async function installMacBinary(): Promise<string> {
  if (!(await which("brew"))) {
    throw new Error(`Homebrew isn't installed. Get it from ${HOMEBREW_URL}, then run \`vno setup --llama\` again.`);
  }
  const result = await runStep({ command: "brew", args: ["install", "llama.cpp"] });
  if (!result.ok) throw new Error(`brew install llama.cpp failed:\n${result.output}`);

  const resolved = await which("llama-cli");
  if (!resolved) throw new Error("brew install llama.cpp succeeded but llama-cli still isn't on PATH.");
  return resolved;
}

/** Windows: winget. Returns the resolved path if PATH already sees it in this shell, else null. */
export async function installWindowsBinary(): Promise<string | null> {
  if (!(await which("winget"))) {
    throw new Error("winget isn't available on this machine. Install llama.cpp yourself: https://github.com/ggml-org/llama.cpp/blob/master/docs/install.md");
  }
  const result = await runStep({
    command: "winget",
    args: ["install", "--id", WINGET_PACKAGE_ID, "-e", "--accept-source-agreements", "--accept-package-agreements"],
  });
  if (!result.ok) throw new Error(`winget install --id ${WINGET_PACKAGE_ID} failed:\n${result.output}`);

  for (const name of BINARY_NAMES) {
    const found = await which(name);
    if (found) return found;
  }
  // winget often registers PATH for a new shell only - not a failure, just
  // needs either a fresh terminal or a manually-given path.
  return null;
}

/** Where to point someone on a platform vno doesn't auto-install on (Linux). */
export function manualInstallHint(): string {
  return "Install llama.cpp yourself (e.g. your distro's package manager, or build from source), then either open a new terminal or give vno the binary's path: https://github.com/ggml-org/llama.cpp/blob/master/docs/install.md";
}

export function platformInstallDescription(): string {
  if (isMac) return "Installs via Homebrew (brew install llama.cpp).";
  if (isWindows) return `Installs via winget (winget install --id ${WINGET_PACKAGE_ID}).`;
  return "No automatic install on Linux - see the manual instructions.";
}

// ---------------------------------------------------------------------------
// Model discovery - a plain directory scan, no catalog, no download.
// ---------------------------------------------------------------------------

/** Why a model file was rejected, or how big it is if it passed. */
export interface ModelValidation {
  valid: boolean;
  reason?: string;
  size?: number;
}

/**
 * Whether a .gguf file at `filePath` is usable: readable, non-empty, and
 * starts with the GGUF magic bytes. Nothing more - every model here is
 * user-provided, so there's no catalog to check a hash or size against.
 */
export async function validateModelFile(filePath: string): Promise<ModelValidation> {
  let stats;
  try {
    stats = await fs.stat(filePath);
  } catch {
    return { valid: false, reason: "not readable" };
  }
  if (!stats.isFile() || stats.size === 0) return { valid: false, reason: "empty or not a file" };

  const handle = await fs.open(filePath, "r").catch(() => null);
  if (handle === null) return { valid: false, reason: "not readable" };
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await fs.read(handle, buffer, 0, 4, 0);
    if (bytesRead < 4) return { valid: false, reason: "too short to contain a header" };
    if (buffer.toString("ascii") !== "GGUF") return { valid: false, reason: "missing GGUF magic bytes" };
  } finally {
    await fs.close(handle);
  }

  return { valid: true, size: stats.size };
}

/**
 * Finds an already-present model by filename: an explicit path, the
 * `VNO_LLAMA_MODEL_PATH` override, or a matching filename in either
 * local/global models/ folder. Never downloads - if it's not there, the
 * user needs to place it there themselves.
 */
export async function resolveModel(name: string): Promise<string | null> {
  const raw = String(name).trim();
  const candidates: string[] = [];

  if (raw.includes("/") || raw.includes("\\")) {
    candidates.push(raw);
  }
  const filename = path.basename(raw);

  const envOverride = process.env.VNO_LLAMA_MODEL_PATH;
  if (envOverride) {
    const stats = await fs.stat(envOverride).catch(() => null);
    candidates.push(stats?.isDirectory() ? path.join(envOverride, filename) : envOverride);
  }

  for (const root of bothInstallRoots()) {
    candidates.push(path.join(installPaths(root).modelsDir, filename));
  }

  for (const candidate of candidates) {
    if (!(await fs.pathExists(candidate))) continue;
    const result = await validateModelFile(candidate);
    if (result.valid) return path.resolve(candidate);
  }
  return null;
}

/** One .gguf model file found on disk, wherever it lives. */
export interface ModelEntry {
  /** The install root it sits in, or "VNO_LLAMA_MODEL_PATH". */
  label: string;
  path: string;
  filename: string;
  size: number | null;
  valid: boolean;
  reason: string | null;
}

/**
 * An inventory of every .gguf file under either local/global models/ folder
 * (plus `VNO_LLAMA_MODEL_PATH`, if set) - drop a file in and it shows up
 * here, whether or not vno has ever heard of it. Doesn't touch the network.
 */
export async function listModels(): Promise<ModelEntry[]> {
  const seen = new Set<string>();
  const entries: ModelEntry[] = [];

  const check = async (label: string, filePath: string) => {
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (!(await fs.pathExists(resolved))) return;
    const result = await validateModelFile(resolved);
    const stats = await fs.stat(resolved).catch(() => null);
    entries.push({
      label,
      path: resolved,
      filename: path.basename(resolved),
      size: stats?.size ?? null,
      valid: result.valid,
      reason: result.reason || null,
    });
  };

  for (const root of bothInstallRoots()) {
    const { modelsDir } = installPaths(root);
    const files = await fs.readdir(modelsDir).catch(() => []);
    for (const file of files) {
      if (!/\.gguf$/i.test(file)) continue;
      await check(root, path.join(modelsDir, file));
    }
  }

  if (process.env.VNO_LLAMA_MODEL_PATH) {
    const envPath = process.env.VNO_LLAMA_MODEL_PATH;
    const stats = await fs.stat(envPath).catch(() => null);
    if (stats?.isFile()) {
      await check("VNO_LLAMA_MODEL_PATH", envPath);
    } else if (stats?.isDirectory()) {
      const files = await fs.readdir(envPath).catch(() => []);
      for (const file of files) {
        if (!/\.gguf$/i.test(file)) continue;
        await check("VNO_LLAMA_MODEL_PATH", path.join(envPath, file));
      }
    }
  }

  return entries;
}
