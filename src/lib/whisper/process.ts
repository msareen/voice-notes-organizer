/**
 * Child-process plumbing shared by every spawn in the transcription pipeline:
 * whisper.cpp and ffmpeg (whisper.ts, chunked.ts) and sherpa-onnx
 * (lib/diarize/sherpa.ts). Split out of whisper.ts so the diarizer can use the
 * same cancellation wiring without importing the module that orchestrates it.
 */
import type { spawn } from "node:child_process";

/** Thrown when a caller's AbortSignal fires mid-run; never a real transcription failure. */
export class TranscriptionCancelled extends Error {
  constructor() {
    super("Cancelled");
    this.name = "TranscriptionCancelled";
  }
}

/**
 * Thrown when one whisper.cpp pass runs past its time budget and is killed.
 * Kept distinct from TranscriptionCancelled on purpose: a cancel means the
 * user wants to stop, a timeout means this pass is probably stuck in a token
 * loop and deserves a retry on more conservative settings.
 */
export class PassTimeout extends Error {
  constructor(readonly ms: number) {
    super(`timed out after ${Math.round(ms / 1000)}s`);
    this.name = "PassTimeout";
  }
}

export function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) throw new TranscriptionCancelled();
}

/**
 * Wires an AbortSignal to a spawned child: firing it kills the child and
 * rejects the caller's promise with TranscriptionCancelled instead of
 * whatever exit-code error the kill would otherwise produce. Every spawn in
 * the pipeline goes through it so cancelling a job actually stops the running
 * process rather than just the job loop between files.
 */
export function killOnAbort(
  child: ReturnType<typeof spawn>,
  signal: AbortSignal | null | undefined,
  reject: (err: Error) => void
): () => void {
  if (!signal) return () => {};
  const onAbort = () => {
    child.kill();
    reject(new TranscriptionCancelled());
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort);
  return () => signal.removeEventListener("abort", onAbort);
}

// Caps how much of a child's output is kept for an error message. whisper.cpp
// (like ffmpeg) can print a line per segment on a long file, and holding all
// of it just to report a failure would be a needless multi-megabyte retention.
export const MAX_KEPT_OUTPUT = 64 * 1024;

/** The tail of a child's output, trimmed to the useful part of a failure. */
export function lastLines(text: string, count = 20): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-count).join("\n") || "no output";
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
