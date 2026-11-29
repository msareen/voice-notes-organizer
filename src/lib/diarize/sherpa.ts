import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import fs from "fs-extra";
import { which } from "../setup.ts";
import {
  isWindows,
  downloadFile,
  sha256File,
  findFile,
  installPaths,
  bothInstallRoots,
  resolveInstallRoot as resolveEngineInstallRoot,
  readManifest,
  writeManifest,
  ensureGitignoreEntry,
  DEFAULT_INSTALL_MODE,
  relocateInstall,
  planRelocation,
} from "../engineInstall.ts";
import type { RelocationReport, RelocationPlan } from "../engineInstall.ts";
import type { EngineRoot, InstallMode, DownloadProgressCallback } from "../engineInstall.ts";
import { sherpaAsset, sherpaAssetUrl, SHERPA_VERSION, SEGMENTATION_MODEL, EMBEDDING_MODEL } from "../webSources/sherpaModels.ts";
import { killOnAbort, lastLines, MAX_KEPT_OUTPUT } from "../whisper/process.ts";
import type { SpeakerSegment } from "../whisper/chunked.ts";

/**
 * Speaker labelling ("who spoke") through sherpa-onnx's offline speaker
 * diarization - entirely optional, the way llama.cpp summarization is.
 * Nothing here is ever on the critical path of a transcript: if it isn't
 * installed, or a run fails, the transcript is written exactly as it would
 * have been without it (see whisper.ts:startDiarization).
 *
 * It's a separate engine rather than something whisper.cpp does because
 * whisper.cpp can't: its `-tdrz` speaker-turn flag needs a special English-only
 * model and only marks *that* the speaker changed, never *who* - so speaker 1
 * coming back after speaker 2 is indistinguishable from a third person.
 * sherpa-onnx clusters voice embeddings over the whole recording, which is
 * what gives the same person the same label throughout.
 *
 * Installs under the same local/global roots and vno-install.json layout as
 * whisper.cpp (engineInstall.ts), so `vno setup` treats it the same way. It's
 * a prebuilt CPU binary everywhere - fast enough (about four minutes for an
 * hour of audio on four threads) that a GPU build wouldn't earn its download.
 */

const ENGINE: EngineRoot = {
  folderName: "sherpa-onnx",
  manifestDescription:
    "sherpa-onnx speaker diarization, installed by `vno setup` for speaker labels. Optional - delete this folder to remove it.",
};

const BINARY_NAME = isWindows ? "sherpa-onnx-offline-speaker-diarization.exe" : "sherpa-onnx-offline-speaker-diarization";

export type { InstallMode };

/** Moves this engine's install from the other root into `to`'s - see engineInstall.ts:relocateInstall. */
export function relocate(to: InstallMode, opts: { onLog?: (line: string) => void } = {}): Promise<RelocationReport | null> {
  return relocateInstall(ENGINE, to, opts);
}

/** What `relocate(to)` would move, without moving anything. */
export function planRelocate(to: InstallMode): Promise<RelocationPlan | null> {
  return planRelocation(ENGINE, to);
}

export function resolveInstallRoot(mode: InstallMode = DEFAULT_INSTALL_MODE): string {
  return resolveEngineInstallRoot(ENGINE, mode);
}

/** Everything a diarization run needs, resolved to absolute paths. */
export interface Diarizer {
  binary: string;
  segmentationModel: string;
  embeddingModel: string;
}

const segmentationPath = (root: string) =>
  path.join(installPaths(root).modelsDir, SEGMENTATION_MODEL.dir, SEGMENTATION_MODEL.file);
const embeddingPath = (root: string) => path.join(installPaths(root).modelsDir, EMBEDDING_MODEL.file);

/**
 * The installed binary and both models, or null if any of the three is
 * missing. A directory scan and a few stats, never an execution - the same
 * rule whisper.cpp's resolveBinary follows, so it's cheap enough to call at
 * the start of every file and on every `/api/state`.
 *
 * Each piece is looked for in both roots independently, so a global binary
 * with local models (or the reverse) still resolves.
 */
export async function resolveDiarizer(): Promise<Diarizer | null> {
  const roots = bothInstallRoots(ENGINE);
  let binary: string | null = null;
  let segmentationModel: string | null = null;
  let embeddingModel: string | null = null;
  for (const root of roots) {
    if (!binary) {
      const recorded = (await readManifest(root))?.binary?.path;
      if (recorded && (await fs.pathExists(recorded))) binary = recorded;
    }
    if (!segmentationModel && (await isFile(segmentationPath(root)))) segmentationModel = segmentationPath(root);
    if (!embeddingModel && (await isFile(embeddingPath(root)))) embeddingModel = embeddingPath(root);
  }
  return binary && segmentationModel && embeddingModel ? { binary, segmentationModel, embeddingModel } : null;
}

async function isFile(p: string): Promise<boolean> {
  const stats = await fs.stat(p).catch(() => null);
  return Boolean(stats?.isFile() && stats.size > 0);
}

/** What `vno setup` reports: which of the three pieces are present. */
export interface DiarizerStatus {
  installed: boolean;
  binary: string | null;
  segmentationModel: string | null;
  embeddingModel: string | null;
  /** Whether a prebuilt binary exists for this platform at all. */
  supported: boolean;
}

export async function diarizerStatus(): Promise<DiarizerStatus> {
  const resolved = await resolveDiarizer();
  if (resolved) return { installed: true, ...resolved, supported: true };
  const roots = bothInstallRoots(ENGINE);
  let binary: string | null = null;
  let segmentationModel: string | null = null;
  let embeddingModel: string | null = null;
  for (const root of roots) {
    binary ||= (await readManifest(root))?.binary?.path ?? null;
    if (!segmentationModel && (await isFile(segmentationPath(root)))) segmentationModel = segmentationPath(root);
    if (!embeddingModel && (await isFile(embeddingPath(root)))) embeddingModel = embeddingPath(root);
  }
  return { installed: false, binary, segmentationModel, embeddingModel, supported: sherpaAsset() !== null };
}

export interface InstallDiarizerOptions {
  mode?: InstallMode;
  onLog?: (message: string) => void;
  onProgress?: DownloadProgressCallback | null;
}

/**
 * Downloads and unpacks the sherpa-onnx binary and both models into an
 * install root, skipping whatever's already there. Every download is checked
 * against its pinned SHA-256 before anything is extracted or kept.
 */
export async function installDiarizer({ mode = DEFAULT_INSTALL_MODE, onLog = () => {}, onProgress = null }: InstallDiarizerOptions = {}): Promise<Diarizer> {
  const asset = sherpaAsset();
  if (!asset) throw new Error(`sherpa-onnx has no prebuilt binary for ${process.platform}-${process.arch}.`);

  const root = resolveInstallRoot(mode);
  const { binDir, modelsDir } = installPaths(root);
  await fs.ensureDir(binDir);
  await fs.ensureDir(modelsDir);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "vno-sherpa-"));

  try {
    const manifest = (await readManifest(root)) || {};
    let binary = manifest.binary?.path && (await fs.pathExists(manifest.binary.path)) ? manifest.binary.path : null;

    if (!binary) {
      onLog(`Downloading ${asset.name}...`);
      const archive = path.join(scratch, asset.name);
      await downloadFile(sherpaAssetUrl(asset), archive, { onProgress });
      await verify(archive, asset.sha256, asset.name);
      onLog("Unpacking...");
      await extractTarBz2(archive, binDir);
      binary = await findFile(binDir, BINARY_NAME);
      if (!binary) throw new Error(`Unpacked ${asset.name} but couldn't find ${BINARY_NAME} inside ${binDir}.`);
      if (!isWindows) await fs.chmod(binary, 0o755);
    }

    if (!(await isFile(segmentationPath(root)))) {
      onLog(`Downloading the speaker segmentation model (${SEGMENTATION_MODEL.archive})...`);
      const archive = path.join(scratch, SEGMENTATION_MODEL.archive);
      await downloadFile(SEGMENTATION_MODEL.url, archive, { onProgress });
      await verify(archive, SEGMENTATION_MODEL.sha256, SEGMENTATION_MODEL.archive);
      const unpacked = path.join(scratch, "segmentation");
      await fs.ensureDir(unpacked);
      await extractTarBz2(archive, unpacked);
      const model = await findFile(unpacked, SEGMENTATION_MODEL.file);
      if (!model) throw new Error(`${SEGMENTATION_MODEL.archive} didn't contain ${SEGMENTATION_MODEL.file}.`);
      const dest = path.dirname(segmentationPath(root));
      await fs.ensureDir(dest);
      await fs.copy(model, segmentationPath(root));
      // The model's own licence travels with it.
      const license = await findFile(unpacked, "LICENSE");
      if (license) await fs.copy(license, path.join(dest, "LICENSE"));
    }

    if (!(await isFile(embeddingPath(root)))) {
      onLog(`Downloading the speaker embedding model (${EMBEDDING_MODEL.file})...`);
      const tmp = path.join(scratch, EMBEDDING_MODEL.file);
      await downloadFile(EMBEDDING_MODEL.url, tmp, { onProgress });
      await verify(tmp, EMBEDDING_MODEL.sha256, EMBEDDING_MODEL.file);
      await fs.move(tmp, embeddingPath(root), { overwrite: true });
    }

    await writeManifest(ENGINE, root, {
      ...manifest,
      version: SHERPA_VERSION,
      platform: process.platform,
      arch: process.arch,
      mode,
      binary: { path: binary, name: BINARY_NAME, source: "release-tarball", asset: asset.name },
      installedAt: new Date().toISOString(),
      models: {
        segmentation: segmentationPath(root),
        embedding: embeddingPath(root),
      },
    });
    await ensureGitignoreEntry(ENGINE, mode);
    return { binary, segmentationModel: segmentationPath(root), embeddingModel: embeddingPath(root) };
  } finally {
    await fs.remove(scratch).catch(() => {});
  }
}

async function verify(file: string, expected: string, label: string): Promise<void> {
  const actual = await sha256File(file);
  if (actual !== expected) {
    await fs.remove(file).catch(() => {});
    throw new Error(`Checksum mismatch for ${label} (expected ${expected}, got ${actual}) - discarded it.`);
  }
}

/**
 * sherpa-onnx ships only .tar.bz2, and Node has no bzip2, so this leans on
 * the system `tar` - present on macOS and Linux, and on Windows 10+ as
 * System32\tar.exe (bsdtar). On Windows that one is used by full path on
 * purpose: Git for Windows puts GNU tar on PATH, and GNU tar reads the colon
 * in `C:\...` as a remote host and fails.
 */
async function extractTarBz2(archive: string, destDir: string): Promise<void> {
  const systemTar = isWindows ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : null;
  const tar = systemTar && (await fs.pathExists(systemTar)) ? systemTar : await which("tar");
  if (!tar) throw new Error("Unpacking sherpa-onnx needs `tar`, which isn't on this machine's PATH.");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tar, ["-xjf", archive, "-C", destDir], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed:\n${lastLines(stderr)}`))));
  });
}

export interface DiarizeOptions {
  threads: number;
  /** Known speaker count, or null to let clustering decide from `threshold`. */
  numSpeakers?: number | null;
  threshold?: number;
  signal?: AbortSignal | null;
  /** 0-100, parsed off the binary's own `progress` lines. */
  onProgress?: ((percent: number) => void) | null;
}

/**
 * One diarization run over a whole recording. Speaker identity has to be
 * clustered across the entire file - diarizing chunk by chunk would give
 * every chunk its own "speaker 0" - so this always gets the full WAV, never a
 * chunk, and runs alongside the chunked transcription rather than inside it.
 *
 * Input must be 16kHz mono s16 WAV, which is exactly what convertToWav
 * already produces for whisper.cpp; sherpa-onnx refuses any other rate
 * rather than resampling.
 *
 * Segments come back on stdout as `0.638 -- 6.848 speaker_00`, after a config
 * dump and a "Started" line that the pattern simply doesn't match. Progress
 * and timing go to stderr.
 */
export function diarize(diarizer: Diarizer, wavPath: string, { threads, numSpeakers = null, threshold = 0.7, signal = null, onProgress = null }: DiarizeOptions): Promise<SpeakerSegment[]> {
  return new Promise((resolve, reject) => {
    const args = [
      `--segmentation.pyannote-model=${diarizer.segmentationModel}`,
      `--embedding.model=${diarizer.embeddingModel}`,
      `--segmentation.num-threads=${threads}`,
      `--embedding.num-threads=${threads}`,
      numSpeakers && numSpeakers > 0
        ? `--clustering.num-clusters=${Math.round(numSpeakers)}`
        : `--clustering.cluster-threshold=${threshold}`,
      wavPath,
    ];
    const child = spawn(diarizer.binary, args, { windowsHide: true, cwd: path.dirname(diarizer.binary) });
    const cleanup = killOnAbort(child, signal, reject);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString();
      stderr = (stderr + text).slice(-MAX_KEPT_OUTPUT);
      if (onProgress) {
        const matches = [...text.matchAll(/progress\s+([\d.]+)%/g)];
        const last = matches[matches.length - 1];
        if (last) onProgress(Number(last[1]));
      }
    });
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      if (code !== 0) {
        reject(new Error(lastLines(stderr, 4)));
        return;
      }
      resolve(parseSegments(stdout));
    });
  });
}

export function parseSegments(stdout: string): SpeakerSegment[] {
  const segments: SpeakerSegment[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+(?:\.\d+)?)\s+--\s+(\d+(?:\.\d+)?)\s+(\S+)/.exec(line);
    if (m) segments.push({ start: Number(m[1]), end: Number(m[2]), speaker: m[3] });
  }
  return segments;
}
