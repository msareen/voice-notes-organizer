/**
 * The pieces of chunked transcription that aren't whisper.cpp itself: finding
 * the silences, deciding where to cut, slicing the WAV, and putting the
 * pieces' cues back together - plus laying speaker labels over the result.
 * whisper.ts owns the orchestration (which pass, which retry, what to report);
 * everything here is either pure or a single ffmpeg/file operation, so it can
 * be exercised on its own.
 *
 * Why chunk at all: whisper's failure mode on a long recording is a loop -
 * one sentence repeated for minutes, usually over silence - and a stalled
 * pass that never finishes. In one pass over an hour, a loop at minute 40
 * meant the adaptive ladder re-decoded all sixty minutes on every rung, and a
 * stall had no bound at all. Cut into ~2 minute pieces, each piece gets its
 * own timeout, its own retries and its own loop check, so only the bad two
 * minutes are ever redone.
 *
 * Why cut in silence: a cut mid-word loses or garbles that word on both
 * sides, and stitching overlapping windows back together reliably is its own
 * hard problem. A cut in the middle of a pause has nothing to stitch - the
 * cues on either side simply concatenate.
 */
import { spawn } from "node:child_process";
import fs from "fs-extra";
import { killOnAbort, lastLines } from "./process.ts";
import type { Cue } from "../../types.ts";

/** A stretch of silence, seconds into the recording. */
export interface Silence {
  start: number;
  end: number;
}

/** One planned chunk, seconds into the recording. */
export interface ChunkPlan {
  index: number;
  start: number;
  end: number;
  /** True when no silence fell in the window and the cut is mid-audio. */
  hardCut: boolean;
}

export interface PlanOptions {
  /** Longest a chunk may be. */
  targetSec: number;
  /** Shortest a chunk may be before a cut is considered - stops a pause at 5s producing a 5s chunk. */
  minSec?: number;
  /** A final piece shorter than this is folded into the one before it. */
  tailSec?: number;
}

/**
 * Where to cut. Walks forward from 0; for each chunk, picks the best silence
 * whose midpoint falls in `[start + minSec, start + targetSec]` and cuts at
 * that midpoint. "Best" favours longer pauses and later ones - a long pause
 * is the safest place to cut, and a later one keeps chunks close to the
 * target instead of halving them.
 *
 * `fallback` is a second, more permissive scan (a higher noise floor, so
 * quieter-but-not-silent counts). It's only consulted for a window the
 * primary scan found nothing in - a recording with constant background noise
 * - and a window with nothing in either gets a hard cut at the target, which
 * is the one case that can split a word.
 */
export function planChunks(
  duration: number,
  primary: Silence[],
  fallback: Silence[] = [],
  { targetSec, minSec, tailSec = 20 }: PlanOptions
): ChunkPlan[] {
  const target = Math.max(10, targetSec);
  const min = Math.min(minSec ?? target / 2, target);
  const chunks: ChunkPlan[] = [];
  if (!(duration > 0)) return [{ index: 0, start: 0, end: 0, hardCut: false }];

  let start = 0;
  while (duration - start > target) {
    const lo = start + min;
    const hi = start + target;
    const cut = bestCut(primary, lo, hi) ?? bestCut(fallback, lo, hi);
    const end = cut ?? hi;
    chunks.push({ index: chunks.length, start, end, hardCut: cut === null });
    start = end;
  }
  chunks.push({ index: chunks.length, start, end: duration, hardCut: false });

  // A sliver at the end (the last few seconds after the final pause) isn't
  // worth a whole whisper.cpp model load on its own.
  const last = chunks[chunks.length - 1];
  if (chunks.length > 1 && last.end - last.start < tailSec) {
    chunks.pop();
    chunks[chunks.length - 1].end = duration;
  }
  return chunks;
}

function bestCut(silences: Silence[], lo: number, hi: number): number | null {
  let best: number | null = null;
  let bestScore = -Infinity;
  for (const s of silences) {
    const mid = (s.start + s.end) / 2;
    if (mid < lo || mid > hi) continue;
    const position = hi > lo ? (mid - lo) / (hi - lo) : 1;
    const score = (s.end - s.start) * (0.5 + 0.5 * position);
    if (score > bestScore) {
      bestScore = score;
      best = mid;
    }
  }
  return best;
}

/** Seconds of silence inside [from, to]. */
export function silenceWithin(silences: Silence[], from: number, to: number): number {
  let total = 0;
  for (const s of silences) total += Math.max(0, Math.min(s.end, to) - Math.max(s.start, from));
  return total;
}

/**
 * The chunk to run the one-off language detection on. whisper.cpp's `-dl`
 * only ever listens to the first 30 seconds of what it's given, so the
 * chunk whose opening 30 seconds hold the most speech is the one most likely
 * to get a real answer rather than a guess from a pause.
 */
export function pickLanguageProbe(chunks: ChunkPlan[], silences: Silence[]): ChunkPlan {
  let best = chunks[0];
  let bestSpeech = -1;
  for (const c of chunks) {
    const window = Math.min(30, c.end - c.start);
    const speech = window - silenceWithin(silences, c.start, c.start + window);
    if (speech > bestSpeech + 1) {
      bestSpeech = speech;
      best = c;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// ffmpeg: the silence scan
// ---------------------------------------------------------------------------

export interface SilenceScanOptions {
  /** Anything quieter than this counts as silence. */
  noiseDb: number;
  /** Shortest pause worth reporting. */
  minSilenceSec: number;
  signal?: AbortSignal | null;
}

/**
 * Runs ffmpeg's `silencedetect` over the WAV and reads the intervals back off
 * stderr - it has no machine-readable output, but its two line shapes have
 * been stable for over a decade. Decoding PCM to nowhere is fast: an hour of
 * audio scans in a few seconds.
 */
export function scanSilences(
  ffmpeg: string,
  wavPath: string,
  { noiseDb, minSilenceSec, signal }: SilenceScanOptions
): Promise<Silence[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      ["-hide_banner", "-nostats", "-i", wavPath, "-af", `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`, "-f", "null", "-"],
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
        reject(new Error(`ffmpeg's silence scan failed:\n${lastLines(stderr)}`));
        return;
      }
      resolve(parseSilenceLog(stderr));
    });
  });
}

/** `silence_start: 12.3` ... `silence_end: 14.1 | silence_duration: 1.8`, paired up. */
export function parseSilenceLog(log: string): Silence[] {
  const silences: Silence[] = [];
  let open: number | null = null;
  for (const line of log.split(/\r?\n/)) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /silence_end:\s*([\d.]+)/.exec(line);
    if (e && open !== null) {
      silences.push({ start: open, end: Number(e[1]) });
      open = null;
    }
  }
  // A recording that ends in silence reports a start with no end.
  if (open !== null) silences.push({ start: open, end: Infinity });
  return silences;
}

// ---------------------------------------------------------------------------
// WAV slicing
// ---------------------------------------------------------------------------

/** What convertToWav produced: always 16kHz mono s16, so 32000 bytes a second. */
const BYTES_PER_SECOND = 16000 * 2;
const BLOCK_ALIGN = 2;

export interface WavInfo {
  dataOffset: number;
  dataBytes: number;
  duration: number;
}

/**
 * Finds the PCM data in a WAV ffmpeg wrote. The header isn't a fixed 44
 * bytes - ffmpeg adds a LIST chunk - so this walks the RIFF chunks. A data
 * size of 0 or 0xFFFFFFFF (written when the length wasn't known up front) is
 * replaced with "to the end of the file".
 */
export async function readWavInfo(wavPath: string): Promise<WavInfo> {
  const fd = await fs.open(wavPath, "r");
  try {
    const { size } = await fs.fstat(fd);
    const head = Buffer.alloc(Math.min(size, 64 * 1024));
    await fs.read(fd, head, 0, head.length, 0);
    if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error(`${wavPath} isn't a WAV file`);
    }
    let offset = 12;
    while (offset + 8 <= head.length) {
      const id = head.toString("ascii", offset, offset + 4);
      const chunkSize = head.readUInt32LE(offset + 4);
      if (id === "data") {
        const dataOffset = offset + 8;
        const available = size - dataOffset;
        const dataBytes = chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > available ? available : chunkSize;
        return { dataOffset, dataBytes, duration: dataBytes / BYTES_PER_SECOND };
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    throw new Error(`${wavPath} has no data chunk`);
  } finally {
    await fs.close(fd);
  }
}

/**
 * Writes `[start, end)` of the WAV as its own WAV, byte for byte. No ffmpeg
 * pass: the source is raw PCM at a known rate, so a slice is exact to the
 * sample and costs a file copy rather than a process spawn.
 */
export async function sliceWav(info: WavInfo, wavPath: string, start: number, end: number, outPath: string): Promise<void> {
  const align = (sec: number) => Math.min(info.dataBytes, Math.max(0, Math.round(sec * BYTES_PER_SECOND / BLOCK_ALIGN) * BLOCK_ALIGN));
  const from = align(start);
  const to = align(end);
  const length = Math.max(0, to - from);

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(BLOCK_ALIGN, 32);
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(length, 40);

  await fs.writeFile(outPath, header);
  if (length === 0) return;
  await new Promise<void>((resolve, reject) => {
    const read = fs.createReadStream(wavPath, { start: info.dataOffset + from, end: info.dataOffset + to - 1 });
    const write = fs.createWriteStream(outPath, { flags: "a" });
    read.on("error", reject);
    write.on("error", reject);
    write.on("finish", () => resolve());
    read.pipe(write);
  });
}

// ---------------------------------------------------------------------------
// Stitching
// ---------------------------------------------------------------------------

export interface ChunkCues {
  chunk: ChunkPlan;
  /** Relative to the chunk's own start, as whisper.cpp wrote them. */
  cues: Cue[];
}

const normalizeText = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Puts the chunks' cues back on the recording's timeline. Each chunk's cues
 * are shifted by its start and clamped inside it - whisper.cpp occasionally
 * stamps a final cue past the end of its input - and anything empty or
 * entirely outside its chunk is dropped.
 *
 * Cuts land in silence, so there's normally nothing to reconcile at a
 * boundary. The one exception worth handling is whisper repeating the last
 * sentence of the previous chunk as the first of the next (it hears the tail
 * of the same breath); that duplicate is dropped when it starts within two
 * seconds of the cut.
 */
export function stitch(parts: ChunkCues[]): Cue[] {
  const out: Cue[] = [];
  for (const { chunk, cues } of parts) {
    let first = true;
    for (const cue of cues) {
      const text = String(cue.text || "").trim();
      if (!text) continue;
      const start = Math.max(chunk.start, chunk.start + cue.start);
      const end = Math.min(chunk.end, chunk.start + Math.max(cue.end, cue.start));
      if (start >= chunk.end) continue;
      if (first && out.length) {
        const prev = out[out.length - 1];
        if (start - chunk.start < 2 && normalizeText(prev.text) === normalizeText(text)) {
          first = false;
          continue;
        }
      }
      first = false;
      out.push({ start, end: Math.max(start, end), text });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Speakers
// ---------------------------------------------------------------------------

/** One stretch of one speaker, as the diarizer reported it. */
export interface SpeakerSegment {
  start: number;
  end: number;
  /** The diarizer's own id, e.g. "speaker_03" - renumbered before it reaches a transcript. */
  speaker: string;
}

/**
 * Labels each cue with whoever the diarizer says was speaking during it -
 * the speaker with the most overlap, or, for a cue that overlaps no segment
 * at all (diarization drops very short utterances), the nearest one within
 * two seconds. Further away than that, a guess would be wrong as often as
 * right, so the cue stays unlabelled.
 *
 * Labels are renumbered "Speaker 1", "Speaker 2"... in order of first
 * appearance, so the transcript reads naturally rather than starting at
 * whichever cluster id came out of the clustering first. If everything comes
 * out as one speaker there's nothing to tell apart, and every label is left
 * off - a monologue shouldn't read "Speaker 1:" on every line.
 *
 * Returns new cue objects; the input is untouched.
 */
export function assignSpeakers(cues: Cue[], segments: SpeakerSegment[]): { cues: Cue[]; speakers: number } {
  if (!segments.length) return { cues: cues.map(withoutSpeaker), speakers: 0 };
  const raw = cues.map((cue) => dominantSpeaker(cue, segments));

  const rename = new Map<string, string>();
  for (const id of raw) if (id && !rename.has(id)) rename.set(id, `Speaker ${rename.size + 1}`);
  if (rename.size < 2) return { cues: cues.map(withoutSpeaker), speakers: rename.size };

  return {
    cues: cues.map((cue, i) => {
      const id = raw[i];
      return id ? { ...withoutSpeaker(cue), speaker: rename.get(id)! } : withoutSpeaker(cue);
    }),
    speakers: rename.size,
  };
}

function withoutSpeaker(cue: Cue): Cue {
  return { start: cue.start, end: cue.end, text: cue.text };
}

function dominantSpeaker(cue: Cue, segments: SpeakerSegment[]): string | null {
  const overlap = new Map<string, number>();
  let nearest: string | null = null;
  let nearestGap = Infinity;
  for (const seg of segments) {
    const o = Math.min(cue.end, seg.end) - Math.max(cue.start, seg.start);
    if (o > 0) overlap.set(seg.speaker, (overlap.get(seg.speaker) || 0) + o);
    else {
      const gap = Math.max(seg.start - cue.end, cue.start - seg.end);
      if (gap < nearestGap) {
        nearestGap = gap;
        nearest = seg.speaker;
      }
    }
  }
  let best: string | null = null;
  let bestOverlap = 0;
  for (const [speaker, o] of overlap) {
    if (o > bestOverlap) {
      bestOverlap = o;
      best = speaker;
    }
  }
  if (best) return best;
  return nearestGap <= 2 ? nearest : null;
}

/** "00:24:00" - for placeholder cues and status lines. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
