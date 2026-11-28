/**
 * Minimal WebVTT / SRT parsing shared by the transcriber (to derive a plain
 * .txt from whisper's timed .vtt) and the visualizer (to drive the
 * follow-along transcript highlight). No external dependency - the format is
 * simple enough to walk line by line.
 */
import type { Cue } from "../../types.ts";

/**
 * Turns a timestamp like "00:01:02.500" (VTT) or "00:01:02,500" (SRT) - or
 * the short "01:02.500" form VTT allows - into seconds. Returns NaN if it
 * doesn't look like a timestamp.
 */
export function parseTimestamp(ts: string): number {
  const cleaned = String(ts).trim().replace(",", ".");
  const parts = cleaned.split(":");
  if (parts.length < 2 || parts.length > 3) return NaN;
  let seconds = 0;
  for (const part of parts) {
    const value = Number(part);
    if (!Number.isFinite(value)) return NaN;
    seconds = seconds * 60 + value;
  }
  return seconds;
}

const CUE_LINE =
  /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/;

/** `<v Speaker 1>` (or `<v.loud Speaker 1>`) at the start of a cue line. */
const VOICE_TAG = /^\s*<v(?:\.[^\s>]*)?\s+([^>]+)>/;

/**
 * Parses VTT or SRT content into an array of { start, end, text } cues, with
 * start/end in seconds. Cue numbering, the "WEBVTT" header, NOTE blocks and
 * inline tags are ignored. Works for both formats since the only thing we
 * key on is the "-->" timing line.
 */
export function parseCues(content: string): Cue[] {
  const cues: Cue[] = [];
  const lines = String(content).replace(/\r\n?/g, "\n").split("\n");

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(CUE_LINE);
    if (!match) continue;

    const start = parseTimestamp(match[1]);
    const end = parseTimestamp(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    const textLines: string[] = [];
    let speaker: string | undefined;
    i++;
    while (i < lines.length && lines[i].trim() !== "") {
      // The WebVTT voice tag is how speaker labels are stored, so it has to be
      // read before the blanket tag strip below throws it away with the rest.
      if (speaker === undefined) {
        const voice = VOICE_TAG.exec(lines[i]);
        if (voice) speaker = voice[1].trim() || undefined;
      }
      // Strip simple inline VTT tags (e.g. <c>, <00:00:01.000>) if present.
      textLines.push(lines[i].replace(/<[^>]*>/g, "").trim());
      i++;
    }
    const text = textLines.join(" ").replace(/\s+/g, " ").trim();
    if (text) cues.push(speaker ? { start, end, text, speaker } : { start, end, text });
  }

  return cues;
}

/** Joins parsed cues back into a plain-text transcript, one cue per line. */
export function cuesToPlainText(cues: Cue[]): string {
  return cues.map((c) => c.text).join("\n").trim() + "\n";
}

/**
 * The transcript as text, one cue per line, with `Speaker N: ` at the start
 * of each turn when the cues carry speaker labels. This is what the
 * summarizer reads, and a conversation summarised without knowing who said
 * what loses most of what made it a conversation.
 */
export function cuesToText(cues: Cue[]): string {
  let last: string | undefined;
  return cues
    .map((c) => {
      const turn = c.speaker && c.speaker !== last ? `${c.speaker}: ` : "";
      last = c.speaker;
      return turn + c.text;
    })
    .join("\n");
}

/** Seconds -> "00:01:02.500", the long VTT timestamp form. */
export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Number(seconds) || 0);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return [
    pad(Math.floor(total / 3600)),
    pad(Math.floor((total % 3600) / 60)),
    pad(Math.floor(total % 60)),
  ].join(":") + "." + pad(Math.round((total % 1) * 1000), 3);
}

/**
 * Renders cues back into a WebVTT document. Used when a transcript is edited
 * in the browser: only the text changes, the original timings are written
 * back verbatim so follow-along highlighting keeps working. A cue's speaker
 * becomes a `<v>` voice tag - the standard WebVTT spelling, so any player
 * that understands voices shows it, and any that doesn't just drops the tag.
 */
export function serializeCues(cues: Cue[]): string {
  const body = cues
    .map((c) => {
      const text = String(c.text ?? "").trim();
      // A `>` in a name would end the tag early, and the label is ours anyway.
      const speaker = c.speaker ? c.speaker.replace(/[<>]/g, "").trim() : "";
      return `${formatTimestamp(c.start)} --> ${formatTimestamp(c.end)}\n${speaker ? `<v ${speaker}>${text}` : text}`;
    })
    .join("\n\n");
  return `WEBVTT\n\n${body}\n`;
}
