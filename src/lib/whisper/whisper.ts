import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import fs from "fs-extra";
import { which } from "../setup.ts";
import { resolveBinary, resolveModel, resolveVadModel } from "./whispercpp.ts";
import { normalizeLanguageMap } from "../shared/languages.ts";
import { repairSamsungM4A } from "../import/special-case-handling.ts";
import { parseCues, serializeCues, formatTimestamp } from "../notes/vtt.ts";
import { decodeArgs, neutralKnobs, LADDER } from "./decodeProfile.ts";
import { detectBadSpans, flaggedSeconds } from "./detect-hallucination.ts";
import {
  TranscriptionCancelled,
  PassTimeout,
  throwIfAborted,
  killOnAbort,
  lastLines,
  errorMessage,
  MAX_KEPT_OUTPUT,
} from "./process.ts";
import {
  planChunks,
  pickLanguageProbe,
  scanSilences,
  readWavInfo,
  sliceWav,
  stitch,
  assignSpeakers,
  clock,
} from "./chunked.ts";
import { resolveDiarizer, diarize } from "../diarize/sherpa.ts";
import type { ChunkPlan, ChunkCues, Silence, SpeakerSegment, WavInfo } from "./chunked.ts";
import type { DecodePlan } from "./decodeProfile.ts";
import type {
  AccelBackend,
  AccelState,
  ChunkProgress,
  ChunkSettings,
  ChunkState,
  Config,
  CrossLanguage,
  Cue,
  DiarizeSettings,
  ManualDecode,
} from "../../types.ts";

export { TranscriptionCancelled };

/** Receives whisper.cpp's output line by line. */
export type OutputCallback = (line: string) => void;

/**
 * Marks a line passed to `onOutput` as the job's current headline status -
 * e.g. "adaptive decode is retrying with a more conservative pass" - rather
 * than just one more line in the scrollback. context.ts:jobLog looks for this
 * prefix and mirrors the (stripped) line onto `job.status`, which the job
 * strip renders without the browser having to open the log panel.
 */
export const STATUS_PREFIX = "▸ ";

/**
 * Thrown by convertToWav when ffmpeg's own input listing shows no audio
 * stream at all - a screen recording with the mic muted/not granted, for
 * instance. Distinct from a genuine decode failure: there's no "-l"/model
 * combination that will ever produce speech from a file that never had
 * audio, so transcribeFile treats this as "nothing to transcribe" rather
 * than an error worth surfacing as a failure.
 */
export class NoAudioTrackError extends Error {
  constructor(fileName: string) {
    super(`${fileName} has no audio track`);
    this.name = "NoAudioTrackError";
  }
}

/**
 * Whether whisper.cpp is callable. Resolved by checking the vendored
 * whisper-cpp/bin/ (both install roots) and PATH under any of its binary
 * names, never by running it - a directory scan is instant, unlike the old
 * Python whisper which cost seconds to probe because it booted an interpreter.
 *
 * Installing it (and ffmpeg) is `cli/setup.ts`'s job - lib/ never prompts.
 */
export async function isWhisperInstalled(): Promise<boolean> {
  return Boolean(await resolveBinary({}));
}

export interface TranscribeOptions {
  model?: string;
  translate?: boolean;
  /** "cpu" forces `-ng`; anything else lets the binary use its built-in backend. */
  device?: string;
  threads?: number | null;
  onOutput?: OutputCallback | null;
  language?: string;
  crossLanguage?: CrossLanguage | null;
  /** Which decode strategy to run - see lib/whisper/decodeProfile.ts. Omitted = "auto". */
  decode?: DecodePlan | null;
  /** Whether and how to split the recording - see resolveChunkPlan. Omitted = one pass, no split. */
  chunking?: ChunkSettings | null;
  /** Whether to label speakers - see resolveDiarizePlan. Omitted = no labels. */
  diarize?: DiarizeSettings | null;
  /** Each chunk's state as it changes - the job strip's segmented bar. */
  onChunk?: ((progress: ChunkProgress) => void) | null;
  /** Aborting this kills the in-flight ffmpeg/whisper.cpp child and rejects with TranscriptionCancelled. */
  signal?: AbortSignal | null;
  /** Where to write the `.vtt`. Omitted = `<name>.vtt` beside the recording. */
  outputPath?: string | null;
}

/** What a run did, for the caller's "Saved" line. */
export interface TranscribeResult {
  chunks: number;
  /** Chunks that needed more than their first attempt. */
  retried: number;
  /** Chunks that never transcribed and were left as a placeholder cue. */
  failed: number;
  /** Distinct speakers labelled; 0 when diarization didn't run or found one voice. */
  speakers: number;
  /** Seconds of the final transcript that still look hallucinated. */
  flaggedSec: number;
}

const EMPTY_RESULT: TranscribeResult = { chunks: 0, retried: 0, failed: 0, speakers: 0, flaggedSec: 0 };

/**
 * The tail of a "Saved" line: says so when part of the transcript is a
 * placeholder, since the job otherwise looks like a clean success.
 */
export function resultNote(result: TranscribeResult | null | undefined): string {
  if (!result) return "";
  const notes: string[] = [];
  if (result.failed) notes.push(`${result.failed} chunk${result.failed === 1 ? "" : "s"} couldn't be transcribed - see the placeholders`);
  if (result.speakers > 1) notes.push(`${result.speakers} speakers`);
  return notes.length ? ` (${notes.join("; ")})` : "";
}

/**
 * Runs whisper.cpp on a single audio file, writing a timed transcript (.vtt)
 * next to the source file. VTT is plain, human-readable text plus the timing
 * that powers the follow-along highlight in `vno visualize`, so it's the
 * only transcript we keep - the rest of the tool keys off the `.vtt`.
 *
 * The pipeline, per file:
 *   1. ffmpeg decodes the input to the 16kHz mono WAV whisper.cpp requires.
 *   2. Speaker diarization starts on that WAV in the background (optional).
 *   3. ffmpeg's silencedetect finds the pauses, and the WAV is cut at them
 *      into chunks of at most `chunking.targetSec` (lib/whisper/chunked.ts).
 *   4. The language is decided once, so chunks can't disagree about it.
 *   5. Each chunk is transcribed under a timeout, with retries and (in
 *      "adaptive") its own hallucination ladder.
 *   6. The chunks' cues are stitched back onto one timeline, speakers are
 *      laid over them, and the result is written as `<name>.vtt`.
 *
 * Every intermediate - the WAV, the chunks, each pass's `.vtt` - lives in one
 * temp work dir that's removed in `finally`, so the `.vtt` beside the
 * recording is the only file a run leaves behind, success or not.
 *
 * With `translate: true` whisper.cpp translates into English instead of
 * transcribing verbatim (`-tr`). `device` is "cuda" (or another non-cpu
 * accelerator) to let the binary use whatever backend it was built with, or
 * "cpu" to force `-ng` even on an accelerator-capable build - the backend
 * itself is fixed at install time (see lib/whisper/whispercpp.ts), not chosen here.
 *
 * `crossLanguage` ({ model, map }) guides auto-detect rather than overriding
 * it: with a model set, a fast `-dl` pass decides the language first and its
 * answer is rewritten through `map` before the real run. Ignored unless
 * `language` is "auto" - a pinned language is the more specific instruction.
 *
 * `decode` picks how hard to work for a clean transcript: "auto" is one pass
 * on whisper.cpp's defaults, "manual" is one pass on the caller's flags, and
 * "adaptive" starts as "auto" then re-reads the transcript and retries on
 * more conservative settings if it looks hallucinated. See
 * lib/whisper/decodeProfile.ts; omitting it means "auto".
 *
 * `onOutput` receives whisper.cpp's output line by line; the viewer uses it
 * to stream progress into the browser. Without it, output goes to the
 * terminal.
 */
export async function transcribeFile(
  filePath: string,
  {
    model = "turbo",
    translate = false,
    device = "cpu",
    threads = null,
    onOutput = null,
    language = "auto",
    crossLanguage = null,
    decode = null,
    chunking = null,
    diarize: diarizeSettings = null,
    onChunk = null,
    signal = null,
    outputPath = null,
  }: TranscribeOptions = {}
): Promise<TranscribeResult> {
  const startedAt = Date.now();
  const outputDir = path.dirname(filePath);
  const baseName = path.basename(filePath, path.extname(filePath));
  const transcript = outputPath ?? path.join(outputDir, `${baseName}.vtt`);

  const binary = await resolveBinary({});
  if (!binary) {
    throw new Error("whisper.cpp isn't installed. Run `vno setup` to install it.");
  }
  const modelPath = await resolveModel(model);
  if (!modelPath) {
    throw new Error(`The "${model}" model isn't installed. Run \`vno setup --whisper-model ${model}\` to download it.`);
  }
  const ffmpeg = await which("ffmpeg");
  if (!ffmpeg) {
    throw new Error("ffmpeg isn't installed. Run `vno setup` to install it.");
  }
  const threadCount = threads || Math.max(1, os.cpus().length - 1);
  const plan = decode || { mode: "auto" as const, knobs: neutralKnobs() };

  // Runs the whole pipeline against a single input file. Split out so it can
  // be retried once against a repaired copy: a truncated Samsung .m4a (see
  // special-case-handling.ts) doesn't always make ffmpeg *throw* - ffmpeg can
  // open just enough of a mangled moov to exit 0 on a near-empty decode,
  // which whisper.cpp then also exits 0 on (0 timings, no segments), so the
  // real signal is the "no transcript on disk" check below, not a caught
  // exception from convertToWav.
  async function attempt(inputPath: string): Promise<TranscribeResult> {
    const workDir = await createWorkDir();
    // Diarization has its own abort so it can be stopped when the
    // transcription side fails, not only when the user cancels - otherwise
    // it would hold full.wav open and the work dir couldn't be removed.
    const diarizeAbort = new AbortController();
    const forwardAbort = () => diarizeAbort.abort();
    signal?.addEventListener("abort", forwardAbort);
    let diarizeRun: Promise<SpeakerSegment[] | null> | null = null;
    // Whether labelling has already finished (or never started) by the time
    // the last chunk is done - only an unfinished run is worth a "waiting" line.
    let diarizeSettled = false;
    let whisperOutput = "";
    let result: TranscribeResult = EMPTY_RESULT;

    try {
      throwIfAborted(signal);
      const wavPath = path.join(workDir, "full.wav");
      announce("Converting to WAV...", onOutput);
      await convertToWav(ffmpeg!, inputPath, wavPath, signal);
      const info = await readWavInfo(wavPath);

      diarizeRun = startDiarization(wavPath, diarizeSettings, { device, signal: diarizeAbort.signal, onOutput }).finally(() => {
        diarizeSettled = true;
      });

      // Runs against the WAV we just made, so guiding the language costs a
      // model load and one 30s encoder window - not a second conversion.
      let spokenLanguage = await guideLanguage({
        binaryPath: binary!.path,
        wavPath,
        language,
        crossLanguage,
        device,
        threads: threadCount,
        onOutput,
        signal,
      });

      const { chunks, silences } = await planCuts(ffmpeg!, wavPath, info, chunking, { signal, onOutput });

      // Decided once for the whole file. Left to auto-detect per chunk,
      // whisper.cpp re-guesses every two minutes off whatever 30 seconds open
      // that chunk, and a recording flips language mid-transcript - which
      // is a worse failure than today's single guess, not a better one.
      if (chunks.length > 1 && spokenLanguage === "auto") {
        spokenLanguage = await pinLanguage(binary!.path, {
          wavPath,
          info,
          workDir,
          probe: pickLanguageProbe(chunks, silences),
          modelPath: modelPath!,
          device,
          threads: threadCount,
          onOutput,
          signal,
        });
      }

      announce("Transcribing with whisper.cpp...", onOutput);
      const job: LadderJob = {
        wavPath,
        modelPath: modelPath!,
        translate,
        device,
        threads: threadCount,
        language: spokenLanguage,
        onOutput,
        signal,
        timeoutMs: null,
        offsetSec: 0,
        quietStderr: false,
      };
      const outcome = await transcribeChunks(binary!.path, job, chunks, { info, workDir, plan, onChunk });
      whisperOutput = outcome.output;

      let cues = stitch(outcome.parts);
      // Nothing came back at all - the silent-recording / mangled-input
      // case. Writing nothing lets the freshness check below fail the way it
      // always has, which is what routes a damaged Samsung file to its repair.
      if (cues.length === 0 && outcome.failed === 0) return EMPTY_RESULT;

      // A last look across the whole timeline: each chunk was already checked
      // on its own, but a loop can straddle a cut. Reported, never retried -
      // there's no single chunk to re-run for it.
      const flagged = detectBadSpans(cues.filter((c) => !c.text.startsWith("[")));
      const flaggedSec = flaggedSeconds(flagged);
      if (flagged.length) {
        status(
          `${Math.round(flaggedSec)}s still looks hallucinated (around ${flagged.slice(0, 3).map((s) => clock(s.start)).join(", ")}). ` +
            "Worth listening back before trusting those parts.",
          onOutput
        );
      }

      let speakers = 0;
      if (diarizeRun) {
        if (!diarizeSettled) status("Finishing speaker labels...", onOutput);
        const segments = await diarizeRun;
        if (segments) {
          const labelled = assignSpeakers(cues, segments);
          cues = labelled.cues;
          speakers = labelled.speakers;
        }
      }

      await fs.writeFile(transcript, serializeCues(cues), "utf8");
      result = { chunks: chunks.length, retried: outcome.retried, failed: outcome.failed, speakers, flaggedSec };
      if (chunks.length > 1 || speakers > 1) {
        const parts = [
          `${chunks.length} chunk${chunks.length === 1 ? "" : "s"}`,
          `${outcome.retried} retried`,
          `${outcome.failed} failed`,
        ];
        if (speakers > 1) parts.push(`${speakers} speakers`);
        status(parts.join(", "), onOutput);
      }
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      diarizeAbort.abort();
      if (diarizeRun) await diarizeRun.catch(() => null);
      await fs.remove(workDir).catch(() => {});
    }

    // Belt and braces: a zero exit code with no fresh transcript on disk is
    // still a failure (seen with an empty/near-silent recording, or a WAV
    // whisper.cpp accepted but couldn't align any segments in) - and the caller
    // is about to report "Saved" otherwise. Exit code 0 means runWhisperCpp
    // resolved rather than rejected, so there's no thrown error to relay; the
    // last lines of its own stdout/stderr are the only diagnostic there is.
    const stats = await fs.stat(transcript).catch(() => null);
    if (!stats || stats.mtimeMs < startedAt - 1000) {
      const tail = whisperOutput && lastLines(whisperOutput, 8);
      throw new Error(
        `whisper.cpp wrote no transcript for ${path.basename(filePath)}` +
          (tail ? ` - last output:\n${tail}` : " (it produced no output either)")
      );
    }
    return result;
  }

  try {
    return await attempt(filePath);
  } catch (err) {
    // A cancellation is never worth a repair-and-retry - the user asked to stop.
    if (err instanceof TranscriptionCancelled) throw err;
    // No audio track at all (e.g. a screen recording with a muted/absent
    // mic): there's nothing whisper.cpp could ever transcribe here, so
    // write a transcript that says so instead of failing the job the way a
    // genuine decode error would.
    if (err instanceof NoAudioTrackError) {
      status("No audio detected in this recording.", onOutput);
      await fs.writeFile(
        transcript,
        serializeCues([{ start: 0, end: 1, text: "[No audio detected in this recording]" }]),
        "utf8"
      );
      return EMPTY_RESULT;
    }
    // Only worth the extra decode/rebuild pass for that one known Samsung
    // shape; any other failure (corrupt audio, unsupported format, a real
    // silent recording, etc.) just propagates as before.
    if (path.extname(filePath).toLowerCase() !== ".m4a") throw err;
    // The repair replaces the recording in place (keeping the damaged file as
    // `<name>.original.m4a`), so the retry runs against the same path and the
    // transcript still lands under the name the user knows.
    const repaired = await repairSamsungM4A(filePath, { onOutput });
    if (!repaired) throw err;
    announce("Retrying transcription with the repaired recording...", onOutput);
    return await attempt(repaired);
  }
}

// ---------------------------------------------------------------------------
// The work dir
// ---------------------------------------------------------------------------

const WORK_DIR_PREFIX = "vno-tx-";

/**
 * A fresh temp folder for one attempt's intermediates. Also sweeps any left
 * by a run that never reached its `finally` - a killed process, a power cut
 * - since a long recording's WAV is over 100MB and the OS's own temp cleanup
 * can be a long time coming. Only folders older than a day, so a second vno
 * running right now never loses its files.
 */
async function createWorkDir(): Promise<string> {
  const tmp = os.tmpdir();
  const entries = await fs.readdir(tmp).catch(() => [] as string[]);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of entries) {
    if (!name.startsWith(WORK_DIR_PREFIX)) continue;
    const full = path.join(tmp, name);
    const stats = await fs.stat(full).catch(() => null);
    if (stats?.isDirectory() && stats.mtimeMs < cutoff) await fs.remove(full).catch(() => {});
  }
  return fs.mkdtemp(path.join(tmp, WORK_DIR_PREFIX));
}

// ---------------------------------------------------------------------------
// Planning the cuts
// ---------------------------------------------------------------------------

/**
 * Finds the pauses and decides the chunks. Two scans run side by side: a
 * strict one (-35dB) whose pauses are real silence, and a permissive one
 * (-30dB) consulted only for a stretch where the strict scan found nothing -
 * a recording with a fan or traffic under it. Both together cost a few
 * seconds on an hour of audio, since decoding PCM to nowhere is cheap.
 *
 * Chunking off is planned as one chunk covering the whole file, so the rest
 * of the pipeline - timeout, retries, stitching, speakers - is the same code
 * either way.
 */
async function planCuts(
  ffmpeg: string,
  wavPath: string,
  info: WavInfo,
  chunking: ChunkSettings | null,
  { signal, onOutput }: { signal: AbortSignal | null; onOutput: OutputCallback | null }
): Promise<{ chunks: ChunkPlan[]; silences: Silence[] }> {
  const whole: ChunkPlan[] = [{ index: 0, start: 0, end: info.duration, hardCut: false }];
  if (!chunking?.enabled) return { chunks: whole, silences: [] };
  const targetSec = Math.max(30, chunking.targetSec || 120);
  if (info.duration <= targetSec) return { chunks: whole, silences: [] };

  let primary: Silence[] = [];
  let fallback: Silence[] = [];
  try {
    announce("Scanning for silences to split at...", onOutput);
    [primary, fallback] = await Promise.all([
      scanSilences(ffmpeg, wavPath, { noiseDb: -35, minSilenceSec: 0.4, signal }),
      scanSilences(ffmpeg, wavPath, { noiseDb: -30, minSilenceSec: 0.3, signal }),
    ]);
  } catch (err) {
    if (err instanceof TranscriptionCancelled) throw err;
    // No pauses to aim for just means every cut is at the target length -
    // worse cuts, still a transcript.
    announce(`Silence scan failed (${lastLine(errorMessage(err))}); cutting at fixed lengths instead.`, onOutput);
  }

  const chunks = planChunks(info.duration, primary, fallback, { targetSec });
  const hard = chunks.filter((c) => c.hardCut).length;
  status(
    `Split into ${chunks.length} chunks at silences` + (hard ? ` (${hard} cut mid-audio - no pause near enough)` : ""),
    onOutput
  );
  return { chunks, silences: primary };
}

interface PinLanguageArgs {
  wavPath: string;
  info: WavInfo;
  workDir: string;
  probe: ChunkPlan;
  modelPath: string;
  device: string;
  threads: number;
  onOutput: OutputCallback | null;
  signal: AbortSignal | null;
}

/**
 * Detects the language once, with the model about to do the transcription,
 * on the stretch most likely to hold speech - and pins it for every chunk.
 * Same failure rule as guideLanguage: anything going wrong degrades to plain
 * auto-detect, never to a failed transcript.
 */
async function pinLanguage(binaryPath: string, args: PinLanguageArgs): Promise<string> {
  const { wavPath, info, workDir, probe, modelPath, device, threads, onOutput, signal } = args;
  const probeWav = path.join(workDir, "language-probe.wav");
  try {
    await sliceWav(info, wavPath, probe.start, Math.min(probe.end, probe.start + 30), probeWav);
    const detected = await detectLanguage(binaryPath, { wavPath: probeWav, modelPath, device, threads, signal });
    if (!detected) {
      announce("Couldn't settle on a language - each chunk will detect its own.", onOutput);
      return "auto";
    }
    announce(`Detected ${detected} - using it for every chunk.`, onOutput);
    return detected;
  } catch (err) {
    if (err instanceof TranscriptionCancelled) throw err;
    announce(`Language detection failed (${lastLine(errorMessage(err))}) - each chunk will detect its own.`, onOutput);
    return "auto";
  } finally {
    await fs.remove(probeWav).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Diarization
// ---------------------------------------------------------------------------

let diarizeHintShown = false;

/**
 * Starts speaker labelling on the full WAV and hands back the running
 * promise, which always resolves - to the segments, or to null if labelling
 * is off, isn't installed, or failed. That's the whole contract with the
 * rest of the pipeline: a speaker-labelling problem can cost the transcript
 * its labels, never the transcript.
 *
 * It runs concurrently with the chunk loop rather than before it, because
 * it's CPU-only and whisper.cpp is usually on the GPU - in parallel it's
 * close to free. On a CPU-only machine it gets a quarter of the cores, so it
 * doesn't starve the transcription it's waiting to label.
 */
async function startDiarization(
  wavPath: string,
  settings: DiarizeSettings | null,
  { device, signal, onOutput }: { device: string; signal: AbortSignal; onOutput: OutputCallback | null }
): Promise<SpeakerSegment[] | null> {
  if (!settings?.enabled) return null;
  try {
    const diarizer = await resolveDiarizer();
    if (!diarizer) {
      if (!diarizeHintShown) {
        diarizeHintShown = true;
        announce("Speaker labels are available as an optional install - run `vno setup` to add them.", onOutput);
      }
      return null;
    }
    const cpus = os.cpus().length;
    const threads = device === "cpu" ? Math.max(1, Math.floor(cpus / 4)) : Math.max(1, Math.min(4, cpus - 1));
    announce("Labelling speakers in the background...", onOutput);
    const segments = await diarize(diarizer, wavPath, {
      threads,
      numSpeakers: settings.numSpeakers,
      threshold: settings.threshold,
      signal,
    });
    return segments;
  } catch (err) {
    if (err instanceof TranscriptionCancelled || signal.aborted) return null;
    announce(`Speaker labelling failed (${lastLine(errorMessage(err))}) - the transcript won't have speaker labels.`, onOutput);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The chunk loop
// ---------------------------------------------------------------------------

/** Everything a single whisper.cpp pass needs except where to write it. */
interface LadderJob {
  wavPath: string;
  modelPath: string;
  translate: boolean;
  device: string;
  threads: number;
  language: string;
  onOutput: OutputCallback | null;
  signal?: AbortSignal | null;
  /** Kill a pass that runs longer than this - see chunkTimeoutMs. null = no limit. */
  timeoutMs: number | null;
  /** Shifts the timestamps in whisper.cpp's live output so they read as positions in the whole recording. */
  offsetSec: number;
  /** Don't stream stderr (model/backend banner) - only stdout's transcript lines. */
  quietStderr: boolean;
}

interface ChunksOutcome {
  parts: ChunkCues[];
  retried: number;
  failed: number;
  output: string;
}

/**
 * The retries a chunk gets after its first attempt fails or times out, in
 * order. A pass that runs far past its budget is almost always stuck in a
 * token loop, which is exactly what the ladder's first two rungs exist to
 * break - so they double as the retry settings. (The third rung, a different
 * model, is left to the adaptive ladder proper.)
 */
const RETRIES = LADDER.slice(0, 2);

/**
 * Transcribes every chunk in order, each through `transcribeChunk`. Chunks
 * are sliced out of the full WAV one at a time, just before they're needed,
 * and deleted straight after - so the work dir never holds more than the
 * full WAV plus one chunk, whatever the length of the recording.
 */
async function transcribeChunks(
  binaryPath: string,
  job: LadderJob,
  chunks: ChunkPlan[],
  { info, workDir, plan, onChunk }: { info: WavInfo; workDir: string; plan: DecodePlan; onChunk: TranscribeOptions["onChunk"] }
): Promise<ChunksOutcome> {
  const total = chunks.length;
  const rates: number[] = [];
  const parts: ChunkCues[] = [];
  let retried = 0;
  let failed = 0;
  let output = "";

  const report = (chunk: ChunkPlan, state: ChunkState, attempt: number, elapsedMs: number, reason?: string) => {
    if (!onChunk) return;
    try {
      onChunk({ index: chunk.index, total, start: chunk.start, end: chunk.end, state, attempt, elapsedMs, reason });
    } catch {
      // A display bug must never fail the transcription.
    }
  };
  for (const chunk of chunks) report(chunk, "pending", 0, 0);

  for (const chunk of chunks) {
    throwIfAborted(job.signal);
    const chunkWav = total === 1 ? job.wavPath : path.join(workDir, `chunk-${String(chunk.index + 1).padStart(3, "0")}.wav`);
    if (total > 1) await sliceWav(info, job.wavPath, chunk.start, chunk.end, chunkWav);
    try {
      // Chunks run in order, so once this one finishes everything up to its
      // end is done - the share of audio, not of chunks, since cuts land
      // wherever the pauses are.
      const totalSec = chunks[chunks.length - 1].end || 1;
      const progressAfter = `${Math.round((chunk.end / totalSec) * 100)}%`;
      const result = await transcribeChunk(binaryPath, {
        progressAfter,
        job: {
          ...job,
          wavPath: chunkWav,
          offsetSec: chunk.start,
          // The banner is the same every time; the first chunk shows it so
          // the backend in use is still visible, the rest don't repeat it.
          quietStderr: chunk.index > 0,
        },
        chunk,
        total,
        rates,
        workDir,
        plan,
        report,
      });
      parts.push({ chunk, cues: result.cues });
      if (result.attempts > 1) retried++;
      if (result.failed) failed++;
      if (result.output) output = result.output;
    } finally {
      if (total > 1) await fs.remove(chunkWav).catch(() => {});
    }
  }
  return { parts, retried, failed, output };
}

interface ChunkRun {
  job: LadderJob;
  chunk: ChunkPlan;
  total: number;
  /** Seconds of processing per second of audio, one entry per chunk that's finished first time. */
  rates: number[];
  workDir: string;
  plan: DecodePlan;
  report: (chunk: ChunkPlan, state: ChunkState, attempt: number, elapsedMs: number, reason?: string) => void;
  /** How much of the recording is behind us once this chunk finishes, e.g. "54%" - for the terminal, which has no bar. */
  progressAfter: string;
}

/**
 * One chunk, start to finish: the first attempt on the caller's decode plan
 * (the adaptive ladder, or a single pass), then up to two retries on the
 * anti-loop settings if that fails or times out.
 *
 * A chunk that never succeeds becomes a placeholder cue naming the stretch
 * it covers. Losing two minutes is bad; losing the other fifty-eight because
 * of them would be worse, and the placeholder makes the gap impossible to
 * miss when reading back. Only two failures are not retried: a cancel (the
 * user asked to stop), and an accelerator error, which is rethrown so the
 * caller's CPU fallback can take over the way it always has.
 */
async function transcribeChunk(
  binaryPath: string,
  { job, chunk, total, rates, workDir, plan, report, progressAfter }: ChunkRun
): Promise<{ cues: Cue[]; output: string; attempts: number; failed: boolean }> {
  const duration = Math.max(1, chunk.end - chunk.start);
  const label = total > 1 ? `Chunk ${chunk.index + 1}/${total} (${clock(chunk.start)}–${clock(chunk.end)})` : "Transcript";
  const tag = total > 1 ? `Chunk ${chunk.index + 1}/${total}: ` : "";
  let reason = "";

  for (let attempt = 0; attempt <= RETRIES.length; attempt++) {
    const timeoutMs = chunkTimeoutMs(duration, rates);
    const startedAt = Date.now();
    const retryRung = attempt > 0 ? RETRIES[attempt - 1] : null;
    report(chunk, attempt === 0 ? "running" : "retrying", attempt + 1, 0, reason || undefined);
    if (total > 1 && attempt === 0) status(`${label} transcribing...`, job.onOutput);

    try {
      const passJob = { ...job, timeoutMs };
      const result =
        attempt === 0 && plan.mode === "adaptive"
          ? await climbLadder(binaryPath, passJob, { workDir, tag })
          : await singlePass(binaryPath, passJob, retryRung ? retryRung.knobs : plan.knobs, workDir, retryRung ? retryRung.name : "pass");
      const elapsedMs = Date.now() - startedAt;
      if (attempt === 0) rates.push(elapsedMs / 1000 / duration);
      report(chunk, "done", attempt + 1, elapsedMs);
      if (total > 1) {
        status(
          `${label} done in ${Math.round(elapsedMs / 1000)}s` +
            (attempt > 0 ? ` (attempt ${attempt + 1}, "${retryRung!.name}")` : "") +
            ` - ${progressAfter} of the recording`,
          job.onOutput
        );
      }
      return { cues: result.cues, output: result.output, attempts: attempt + 1, failed: false };
    } catch (err) {
      if (err instanceof TranscriptionCancelled) throw err;
      const message = errorMessage(err);
      if (isDeviceError(message)) throw err;
      reason = err instanceof PassTimeout ? err.message : lastLine(message);
      const next = RETRIES[attempt];
      if (next) {
        status(`${label} ${reason} - retrying with "${next.name}"...`, job.onOutput);
      }
    }
  }

  report(chunk, "failed", RETRIES.length + 1, 0, reason);
  if (total > 1) {
    status(`${label} couldn't be transcribed (${reason}) - left a placeholder in the transcript - ${progressAfter} of the recording`, job.onOutput);
  } else {
    status(`${label} couldn't be transcribed (${reason}) - left a placeholder in the transcript.`, job.onOutput);
  }
  return {
    cues: [{ start: 0, end: duration, text: `[${clock(chunk.start)}–${clock(chunk.end)} could not be transcribed]` }],
    output: "",
    attempts: RETRIES.length + 1,
    failed: true,
  };
}

/**
 * How long one pass over a chunk may run before it's presumed stuck.
 *
 * There's no fixed right number - a turbo pass on CUDA is a tenth of real
 * time, large-v3 on a laptop CPU can be slower than real time - so it's
 * learned from the run itself: four times the median pace of the chunks
 * that have already finished, never less than 90s (a model load alone can
 * take a good part of that). Before any chunk has finished there's nothing to
 * learn from, so the first gets a generous three times real time.
 *
 * `VNO_CHUNK_TIMEOUT_SEC` pins it, for reproducing a timeout on purpose.
 */
function chunkTimeoutMs(duration: number, rates: number[]): number {
  const pinned = Number(process.env.VNO_CHUNK_TIMEOUT_SEC);
  if (Number.isFinite(pinned) && pinned > 0) return pinned * 1000;
  if (!rates.length) return Math.max(300, 3 * duration) * 1000;
  const sorted = [...rates].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return Math.max(90, 4 * median * duration) * 1000;
}

/** Each pass gets its own `-of` prefix in the work dir; whisper.cpp writes `<prefix>.vtt`. */
let passCounter = 0;
const passPrefix = (workDir: string, name: string) =>
  path.join(workDir, `pass-${++passCounter}-${name.replace(/[^a-z0-9-]+/gi, "_")}`);

/** One whisper.cpp pass over the job's WAV, read back as cues. Its `.vtt` is deleted once read. */
async function singlePass(
  binaryPath: string,
  job: LadderJob,
  knobs: ManualDecode,
  workDir: string,
  name: string,
  modelPath: string = job.modelPath
): Promise<{ cues: Cue[]; output: string }> {
  throwIfAborted(job.signal);
  const prefix = passPrefix(workDir, name);
  try {
    const output = await runWhisperCpp(binaryPath, {
      ...job,
      modelPath,
      outputPrefix: prefix,
      extraArgs: decodeArgs(knobs, await resolveVadModel()),
    });
    const content = await fs.readFile(`${prefix}.vtt`, "utf8").catch(() => "");
    return { cues: parseCues(content), output };
  } finally {
    await fs.remove(`${prefix}.vtt`).catch(() => {});
  }
}

/**
 * The adaptive mode, for one chunk: transcribe, read the result back, and
 * only if it looks hallucinated try again on more conservative settings.
 *
 * The first pass is deliberately identical to what "auto" would have done, so
 * a chunk that transcribes cleanly - which is nearly all of them - costs
 * exactly what it always did. Only a chunk that actually trips a detector in
 * detect-hallucination.ts pays for a retry, and since that's now two minutes
 * rather than the whole recording, a retry is cheap.
 *
 * A rung's output only replaces the incumbent if it flags *strictly less*
 * than what's already in hand. A more conservative decode can be worse as
 * easily as better, and escalating must never cost the user a transcript
 * they'd have been happy with. For the same reason a rung that times out is
 * just "no better" - the incumbent stands. Only the first pass timing out
 * propagates, since then there's no incumbent to keep.
 */
async function climbLadder(
  binaryPath: string,
  job: LadderJob,
  { workDir, tag }: { workDir: string; tag: string }
): Promise<{ cues: Cue[]; output: string }> {
  const { onOutput } = job;
  let best = await singlePass(binaryPath, job, neutralKnobs(), workDir, "L0");
  let bestName = "default settings";
  let flagged = detectBadSpans(best.cues);
  // Counted rather than derived from LADDER.length: a rung whose model isn't
  // installed, or that would re-run the model we're already on, is skipped
  // without a pass, and reporting it as an attempt would overstate the work.
  let attempts = 1;

  // Nothing came back at all. That's a silent chunk, or the
  // silent-recording / mangled-input case the caller already handles - and
  // no amount of decode tuning invents speech that isn't there.
  if (best.cues.length === 0) return best;

  for (const rung of LADDER) {
    if (flagged.length === 0) break;

    status(`${tag}gaps found (${flagged.length}) - attempting the "${rung.name}" pass...`, onOutput);
    for (const span of flagged) {
      announce(
        `  flagged ${(job.offsetSec + span.start).toFixed(1)}-${(job.offsetSec + span.end).toFixed(1)}s: ${span.reason}`,
        onOutput
      );
    }

    let rungModelPath = job.modelPath;
    if (rung.model) {
      // Never start a multi-gigabyte download inside a transcription job -
      // the user asked for a transcript, not an install.
      const resolved = await resolveModel(rung.model);
      if (!resolved) {
        announce(
          `Skipping the "${rung.name}" retry - it needs the ${rung.model} model. ` +
            `Run \`vno setup --whisper-model ${rung.model}\` to make it available.`,
          onOutput
        );
        continue;
      }
      // Already running the model this rung would switch to - which is the
      // normal case for someone whose default is large-v3 rather than turbo.
      // The rung's whole point is the change of model, so with the same
      // weights and the same flags as the previous rung it would spend a
      // full pass reproducing a transcript we already have.
      if (path.resolve(resolved) === path.resolve(job.modelPath)) {
        announce(`Skipping the "${rung.name}" retry - already running ${rung.model}.`, onOutput);
        continue;
      }
      rungModelPath = resolved;
    }

    let candidate: { cues: Cue[]; output: string };
    try {
      candidate = await singlePass(binaryPath, job, rung.knobs, workDir, rung.name, rungModelPath);
    } catch (err) {
      if (err instanceof TranscriptionCancelled) throw err;
      if (isDeviceError(errorMessage(err))) throw err;
      status(`${tag}"${rung.name}" ${err instanceof PassTimeout ? err.message : "failed"} - keeping the previous transcript.`, onOutput);
      attempts++;
      continue;
    }
    attempts++;
    const candidateFlagged = detectBadSpans(candidate.cues);

    if (candidate.cues.length > 0 && flaggedSeconds(candidateFlagged) < flaggedSeconds(flagged)) {
      best = candidate;
      bestName = rung.name;
      flagged = candidateFlagged;
      if (flagged.length === 0) {
        status(`${tag}"${rung.name}" came back clean.`, onOutput);
        break;
      }
      status(`${tag}"${rung.name}" is better but still flagged - trying the next one...`, onOutput);
    } else {
      status(`${tag}"${rung.name}" was no better - keeping the previous transcript.`, onOutput);
    }
  }

  if (flagged.length > 0) {
    status(
      `${tag}kept the best of ${attempts} attempt${attempts === 1 ? "" : "s"} (${bestName}), but ` +
        `${Math.round(flaggedSeconds(flagged))}s still looks hallucinated.`,
      onOutput
    );
  } else if (bestName !== "default settings") {
    status(`${tag}settled on "${bestName}".`, onOutput);
  }
  return best;
}

interface GuideLanguageArgs {
  binaryPath: string;
  wavPath: string;
  language: string;
  crossLanguage: CrossLanguage | null;
  device: string;
  threads: number;
  onOutput: OutputCallback | null;
  signal?: AbortSignal | null;
}

/**
 * The language to hand `-l`, having optionally let whisper.cpp vote first.
 *
 * whisper.cpp offers no way to bias or restrict auto-detect - `-l` is a pin
 * or nothing, and `--prompt` isn't in play during detection, which runs off a
 * single decoder step over the first 30s. So "auto, but never Urdu" has to be
 * built out here: detect with `-dl`, then rewrite the answer through the
 * user's map. A code with no entry passes through as detected.
 *
 * Every failure path degrades to plain "auto" rather than throwing. The
 * detection is an optimisation on top of what whisper.cpp would have done by
 * itself, so a missing model or an unparsable line must cost the user a
 * better guess, never the transcript.
 */
async function guideLanguage({
  binaryPath,
  wavPath,
  language,
  crossLanguage,
  device,
  threads,
  onOutput,
  signal,
}: GuideLanguageArgs): Promise<string> {
  const { model, map } = crossLanguageState({ crossLanguage });
  if (language !== "auto" || !model) return language;

  const modelPath = await resolveModel(model);
  if (!modelPath) {
    announce(`Language detection needs the "${model}" model - run \`vno setup --whisper-model ${model}\`. Detecting as usual instead.`, onOutput);
    return "auto";
  }

  let detected: string | null = null;
  try {
    announce(`Detecting the language with "${model}"...`, onOutput);
    detected = await detectLanguage(binaryPath, { wavPath, modelPath, device, threads, signal });
  } catch (err) {
    if (err instanceof TranscriptionCancelled) throw err;
    announce(`Language detection failed (${lastLine(errorMessage(err))}). Detecting as usual instead.`, onOutput);
    return "auto";
  }
  if (!detected) {
    announce("Language detection returned nothing. Detecting as usual instead.", onOutput);
    return "auto";
  }

  const chosen = map[detected] || detected;
  announce(
    chosen === detected
      ? `Detected ${detected}.`
      : `Detected ${detected}, transcribing as ${chosen}.`,
    onOutput
  );
  return chosen;
}

interface DetectLanguageArgs {
  wavPath: string;
  modelPath: string;
  device: string;
  threads: number;
  signal?: AbortSignal | null;
}

/**
 * One `-dl` pass: whisper.cpp detects the language and exits without
 * transcribing. The answer only ever appears in its log output, so it has to
 * be read back off stderr - there's no machine-readable form of it, which is
 * why this parses rather than asks.
 */
function detectLanguage(
  binaryPath: string,
  { wavPath, modelPath, device, threads, signal }: DetectLanguageArgs
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const args = ["-m", modelPath, "-f", wavPath, "-l", "auto", "-dl", "-t", String(threads)];
    if (device === "cpu") args.push("-ng");

    const child = spawn(binaryPath, args, { windowsHide: true });
    const cleanup = killOnAbort(child, signal, reject);
    let combined = "";
    // Not streamed to onOutput: this pass prints its own model/backend banner,
    // and repeating that before every file would bury the actual progress.
    const collect = (d: Buffer) => {
      combined = (combined + d.toString()).slice(-MAX_KEPT_OUTPUT);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      if (code !== 0) {
        reject(new Error(lastLines(combined, 4)));
        return;
      }
      const match = /auto-detected language:\s*([a-z]{2,3})\b/i.exec(combined);
      resolve(match ? match[1].toLowerCase() : null);
    });
  });
}

/**
 * Announces the start of a phase (WAV conversion, then transcription) so a
 * plain terminal run isn't silent for the whole file - previously the only
 * feedback was whichever of whisper.cpp's stdout/stderr streams happened to
 * carry output, so a run could sit with no visible progress at all.
 */
function announce(message: string, onOutput: OutputCallback | null): void {
  if (onOutput) onOutput(message);
  else console.log(chalk.dim(message));
}

/** Like `announce`, but also marks the line as the job's current headline status - see STATUS_PREFIX. */
function status(message: string, onOutput: OutputCallback | null): void {
  announce(STATUS_PREFIX + message, onOutput);
}

/** Decodes any input format into the 16kHz mono s16 WAV whisper.cpp requires. */
function convertToWav(ffmpeg: string, inputPath: string, wavPath: string, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      ["-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { windowsHide: true }
    );
    const cleanup = killOnAbort(child, signal, reject);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      if (code !== 0) {
        // ffmpeg lists every input stream before it starts converting, so
        // "no Audio: stream in the input listing" is a reliable signal that
        // this file never had audio to decode - not just that this
        // particular attempt failed. Checked ahead of the input's own
        // "Stream #0:0" marker so we don't false-positive on an unrelated
        // "Audio:" mention later in the log (e.g. an output-side error).
        const inputSection = stderr.split(/^Output #0/m)[0];
        const hasAudioStream = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*Audio:/.test(inputSection);
        if (!hasAudioStream) reject(new NoAudioTrackError(path.basename(inputPath)));
        else reject(new Error(`ffmpeg couldn't decode ${path.basename(inputPath)}:\n${lastLines(stderr)}`));
      } else resolve();
    });
  });
}

interface RunWhisperArgs {
  wavPath: string;
  modelPath: string;
  translate: boolean;
  device: string;
  threads: number;
  outputPrefix: string;
  onOutput: OutputCallback | null;
  language?: string;
  /** Decode flags from lib/whisper/decodeProfile.ts, appended last. */
  extraArgs?: string[];
  signal?: AbortSignal | null;
  /** Kill the pass and reject with PassTimeout after this long. null = no limit. */
  timeoutMs?: number | null;
  /** Added to the timestamps in the live output only - the .vtt stays chunk-relative. */
  offsetSec?: number;
  /** Stream stdout only; stderr is still kept for the failure message. */
  quietStderr?: boolean;
}

function runWhisperCpp(
  binaryPath: string,
  {
    wavPath,
    modelPath,
    translate,
    device,
    threads,
    outputPrefix,
    onOutput,
    language = "auto",
    extraArgs = [],
    signal,
    timeoutMs = null,
    offsetSec = 0,
    quietStderr = false,
  }: RunWhisperArgs
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "-m",
      modelPath,
      "-f",
      wavPath,
      "-l",
      language,
      "-ovtt",
      "-of",
      outputPrefix,
      "-t",
      String(threads),
    ];
    if (translate) args.push("-tr");
    // The backend a binary was built with is fixed at install time; `-ng`
    // is the one runtime lever left, for a user who wants to force the CPU
    // on an accelerator-capable build.
    if (device === "cpu") args.push("-ng");
    // Last, so a decode profile can override anything above it - whisper.cpp
    // takes the final occurrence of a repeated flag.
    args.push(...extraArgs);

    const child = spawn(binaryPath, args, { windowsHide: true });
    const cleanup = killOnAbort(child, signal, reject);
    // A pass stuck in a token loop can run for an hour and never exit on its
    // own; the timer is what turns that into a retry rather than a hang.
    const timer = timeoutMs
      ? setTimeout(() => {
          child.kill();
          reject(new PassTimeout(timeoutMs));
        }, timeoutMs)
      : null;
    const done = () => {
      if (timer) clearTimeout(timer);
      cleanup();
    };
    const show = (text: string) => {
      const shifted = offsetSec ? shiftTimestamps(text, offsetSec) : text;
      if (onOutput) emitLines(shifted, onOutput);
      else process.stdout.write(chalk.dim(shifted));
    };

    // Both streams are kept (not just stderr) so a clean exit that still
    // wrote no transcript - whisper.cpp does this for a silent/near-empty
    // recording - has something to show beyond a bare "no transcript" error.
    let combined = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString();
      combined = (combined + text).slice(-MAX_KEPT_OUTPUT);
      show(text);
    });
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString();
      stderr = (stderr + text).slice(-MAX_KEPT_OUTPUT);
      combined = (combined + text).slice(-MAX_KEPT_OUTPUT);
      // whisper.cpp logs backend selection and progress to stderr, so it's
      // worth surfacing live (same as stdout) even though it's also kept for
      // the failure message - except on chunks after the first, where it's
      // the same banner again every two minutes.
      if (!quietStderr) show(text);
    });
    child.on("error", (err) => {
      done();
      reject(err);
    });
    child.on("close", (code) => {
      done();
      if (code !== 0) {
        reject(new Error(stderr ? lastLines(stderr) : `whisper.cpp exited with code ${code}`));
        return;
      }
      resolve(combined);
    });
  });
}

/**
 * whisper.cpp prints each segment as `[00:01:02.500 --> 00:01:05.000]  text`,
 * timed from the start of whatever it was given - which for a chunk is the
 * chunk, not the recording. Shifted here so the live log reads as positions
 * in the file the user knows.
 */
function shiftTimestamps(text: string, offsetSec: number): string {
  return text.replace(/\[(\d{2}):(\d{2}):(\d{2})\.(\d{3}) --> (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/g, (_m, h1, m1, s1, ms1, h2, m2, s2, ms2) => {
    const a = Number(h1) * 3600 + Number(m1) * 60 + Number(s1) + Number(ms1) / 1000 + offsetSec;
    const b = Number(h2) * 3600 + Number(m2) * 60 + Number(s2) + Number(ms2) / 1000 + offsetSec;
    return `[${formatTimestamp(a)} --> ${formatTimestamp(b)}]`;
  });
}

/** Splits a chunk of child output into non-empty lines for `onOutput`. */
function emitLines(chunk: string, onOutput: OutputCallback): void {
  for (const line of chunk.split(/\r?\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed) onOutput(trimmed);
  }
}

/**
 * Acceleration state and the device decision, replacing lib/gpu.js's torch
 * probe. whisper.cpp has no runtime CUDA/CPU switch the way PyTorch does -
 * the backend (CUDA or Metal, whichever `vno setup` installed - or Vulkan
 * for a Vulkan-capable binary the user pointed at directly, since vno itself
 * ships no Vulkan asset) is fixed by which binary is in use, recorded in
 * vno-install.json, not re-probed on a hot path. `use` is still a real user
 * choice though: `-ng` forces the CPU even on an accelerator-capable build,
 * so "detected, but the user said no" survives.
 */

/** What the accel helpers accept: a whole config, or just the block. */
type AccelConfigLike = { accel?: Partial<AccelState> | null } | null | undefined;

/** The `accel` block, defaulted, for a config that predates the setting. */
export function accelState(config: AccelConfigLike): AccelState {
  return { backend: null, name: null, use: null, resolvedAt: null, ...(config?.accel || {}) };
}

/**
 * The device transcribeFile should run on. A non-CPU build is used unless
 * the user has said no - the browser has nowhere to ask at job time, and
 * "not asked yet" on a machine with a working accelerator build should be
 * fast rather than cautious.
 */
export function resolveAccel(config: AccelConfigLike): AccelBackend {
  const accel = accelState(config);
  return accel.backend && accel.backend !== "cpu" && accel.use !== false ? accel.backend : "cpu";
}

/** Whether the user has an accelerator-capable install they were never asked about. */
export function accelUnasked(config: AccelConfigLike): boolean {
  const accel = accelState(config);
  return Boolean(accel.backend) && accel.backend !== "cpu" && accel.use === null;
}

/** What the language helpers accept: a whole config, or just the block. */
type CrossLanguageConfigLike =
  | { crossLanguage?: Partial<CrossLanguage> | null }
  | null
  | undefined;

/** The `crossLanguage` block, defaulted, for a config that predates it. */
export function crossLanguageState(config: CrossLanguageConfigLike): CrossLanguage {
  const raw = config?.crossLanguage || {};
  return { model: raw.model || null, map: normalizeLanguageMap(raw.map) };
}

export interface LanguagePlan {
  language: string;
  crossLanguage: CrossLanguage;
}

/**
 * Everything the language decision needs, read from config in one place -
 * the `resolveAccel` of languages, and for the same reason: the browser has
 * nowhere to ask at job time, so the rule has to live somewhere both paths
 * call rather than being re-derived at each call site.
 *
 * A pinned `transcribeLanguage` wins outright: it's the more specific
 * instruction, and detecting only to overrule it would waste a model load.
 *
 * `override` is a per-job pin from the Transcribe dialog's own language
 * dropdown (single-take re-transcribe only) - it takes the same "wins
 * outright" treatment as the configured pin, without writing it back to
 * config, since it's a one-off for this run rather than a standing setting.
 */
export function resolveLanguagePlan(config: Partial<Config> | null | undefined, override?: string | null): LanguagePlan {
  const language = override || config?.transcribeLanguage || "auto";
  const cross = crossLanguageState(config);
  return { language, crossLanguage: language === "auto" ? cross : { model: null, map: {} } };
}

/**
 * Whether a whisper.cpp failure is about the accelerator rather than the
 * audio. Deliberately narrow - a false positive would retry a genuinely
 * broken file on the CPU and report the wrong cause. ggml's own error text,
 * not torch's - this replaces lib/gpu.js's torch-specific regex.
 */
export function isDeviceError(message: string | null | undefined): boolean {
  return /ggml_cuda_init|ggml_metal_init|no CUDA-capable device|CUDA error|cudaMalloc|out of memory|ggml_backend_.*failed|CUDA_ERROR/i.test(
    message || ""
  );
}

/**
 * The useful line of a whisper.cpp failure: a build/init failure can print
 * several lines, but also trailing blank ones, so "the last line" isn't it.
 */
export function lastLine(message: string | null | undefined): string {
  const lines = (message || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] || "no output";
}

/** What the chunking/diarize helpers accept: a whole config, or the blocks. */
type PipelineConfigLike =
  | { chunking?: Partial<ChunkSettings> | null; diarize?: Partial<DiarizeSettings> | null }
  | null
  | undefined;

/** The `chunking` block, defaulted, for a config that predates it. */
export function chunkingState(config: PipelineConfigLike): ChunkSettings {
  const raw = config?.chunking || {};
  const target = Number(raw.targetSec);
  return {
    enabled: raw.enabled !== false,
    // Below 30s a chunk is mostly model load; much above 5 minutes and a
    // loop is back to costing a long re-decode.
    targetSec: Number.isFinite(target) ? Math.min(600, Math.max(30, Math.round(target))) : 120,
  };
}

/** The `diarize` block, defaulted, for a config that predates it. */
export function diarizeState(config: PipelineConfigLike): DiarizeSettings {
  const raw = config?.diarize || {};
  const count = Number(raw.numSpeakers);
  const threshold = Number(raw.threshold);
  return {
    enabled: raw.enabled !== false,
    numSpeakers: raw.numSpeakers != null && Number.isInteger(count) && count >= 1 && count <= 20 ? count : null,
    threshold: Number.isFinite(threshold) && threshold > 0 && threshold < 2 ? threshold : 0.7,
  };
}

/** Per-run overrides from `vno t` - none of them written back to config. */
export interface PipelineOverrides {
  /** `--no-chunk`: one pass over the whole file, for A/B against chunking. */
  noChunk?: boolean;
  /** `--no-diarize`: skip speaker labels for this run. */
  noDiarize?: boolean;
  /** `--speakers <n>`: pin the speaker count for this run. */
  speakers?: number | null;
}

/**
 * Chunking and speaker settings for one run, read from config in one place -
 * the `resolveDecodePlan` of the pipeline, and for the same reason: every
 * caller (import, transcribe, the web job runner) reaches it rather than
 * re-deriving "on unless told otherwise" at each call site.
 */
export function resolvePipelinePlan(
  config: PipelineConfigLike,
  overrides: PipelineOverrides = {}
): { chunking: ChunkSettings; diarize: DiarizeSettings } {
  const chunking = chunkingState(config);
  const diarize = diarizeState(config);
  if (overrides.noChunk) chunking.enabled = false;
  if (overrides.noDiarize) diarize.enabled = false;
  if (overrides.speakers && overrides.speakers > 0) {
    diarize.numSpeakers = Math.round(overrides.speakers);
    // Asking for a count is asking for labels, even if config had them off.
    if (!overrides.noDiarize) diarize.enabled = true;
  }
  return { chunking, diarize };
}
