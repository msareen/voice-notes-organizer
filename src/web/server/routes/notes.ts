import path from "node:path";
import fs from "fs-extra";
import { readTranscript, findTranscript } from "../../../lib/notes/notes.ts";
import { refreshNote } from "../../../lib/notes/notes.ts";
import { parseCues, serializeCues } from "../../../lib/notes/vtt.ts";
import { openPath, revealInFolder } from "../../../lib/open.ts";
import type { ServerContext } from "../context.ts";

/** What the deck's Explore action posts: a note, or a folder. */
interface RevealBody {
  rel?: string;
  dir?: string;
}

/**
 * The editor sends text only. `cues` (an array of strings, one per cue) is the
 * timed form; `text` is the plain one.
 */
interface TranscriptBody {
  rel: string;
  cues?: unknown;
  text?: unknown;
}

/** Speaker renames for one transcript: current label -> new name. */
interface SpeakersBody {
  rel: string;
  names?: unknown;
}

/** Longest name accepted; it's a label above a line, not a biography. */
const MAX_SPEAKER_NAME = 60;

/**
 * A usable speaker name, or null to leave that speaker as it was. `<` and
 * `>` are dropped because the name lands inside a WebVTT `<v ...>` tag, where
 * either would end the tag early.
 */
function cleanSpeakerName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_SPEAKER_NAME);
  return name || null;
}

/** POST /api/reveal, PUT /api/transcript, PUT /api/transcript/speakers, POST /api/notes/refresh, POST /api/notes/delete. */
export function createNotesRoutes(ctx: ServerContext) {
  function reveal(body: RevealBody): Response {
    const rel = body.rel;
    if (rel) {
      const full = ctx.resolveInside(rel);
      if (!full) return ctx.sendJson(400, { error: "Path outside the target folder" });
      revealInFolder(full);
      return ctx.sendJson(200, { opened: rel });
    }
    const dir = ctx.resolveInside(body.dir || "");
    if (!dir) return ctx.sendJson(400, { error: "Path outside the target folder" });
    openPath(dir);
    return ctx.sendJson(200, { opened: body.dir || "." });
  }

  async function saveTranscript(body: TranscriptBody): Promise<Response> {
    const note = ctx.noteFor(body.rel);
    if (!note) return ctx.sendJson(404, { error: "Unknown note" });
    const audio = ctx.resolveInside(body.rel);
    if (!audio) return ctx.sendJson(400, { error: "Path outside the target folder" });
    const base = audio.slice(0, -path.extname(audio).length);

    if (Array.isArray(body.cues)) {
      // Timed transcript: only the text is editable, the original timings are
      // read back off disk and written out unchanged.
      const incoming = body.cues as unknown[];
      const existing = await findTranscript(audio);
      if (!existing || existing.ext === ".txt") {
        return ctx.sendJson(409, { error: "No timed transcript to update" });
      }
      const cues = parseCues(await fs.readFile(existing.path, "utf8"));
      if (cues.length !== incoming.length) {
        return ctx.sendJson(409, { error: "Transcript changed on disk - reload and try again" });
      }
      const merged = cues.map((cue, i) => ({ ...cue, text: String(incoming[i] ?? "").replace(/\s+/g, " ").trim() }));
      const out = existing.ext === ".vtt" ? existing.path : base + ".vtt";
      await fs.writeFile(out, serializeCues(merged.filter((c) => c.text)), "utf8");
    } else {
      const text = String(body.text ?? "").trim();
      const existing = await findTranscript(audio);
      const out = existing && existing.ext === ".txt" ? existing.path : base + ".txt";
      if (!text && existing) await fs.remove(existing.path);
      else await fs.writeFile(out, text + "\n", "utf8");
    }

    Object.assign(note, await readTranscript(audio));
    ctx.log(`Transcript saved from the browser: ${body.rel}`);
    return ctx.sendJson(200, { note });
  }

  /**
   * Renames speakers across a whole transcript in one write - "Speaker 1"
   * becomes "Priya" on every line at once, rather than line by line in the
   * editor. Like the text editor, it re-reads the cues off disk and changes
   * only the speaker field, so timings and wording are untouched. A blank or
   * missing new name leaves that speaker as it was, and giving two speakers
   * the same name merges them - the fix for a voice diarization split in two.
   */
  async function renameSpeakers(body: SpeakersBody): Promise<Response> {
    const note = ctx.noteFor(body.rel);
    if (!note) return ctx.sendJson(404, { error: "Unknown note" });
    const audio = ctx.resolveInside(body.rel);
    if (!audio) return ctx.sendJson(400, { error: "Path outside the target folder" });
    const existing = await findTranscript(audio);
    if (!existing || existing.ext !== ".vtt") {
      return ctx.sendJson(409, { error: "Only a timed (.vtt) transcript has speakers to rename" });
    }

    const raw = body.names && typeof body.names === "object" ? (body.names as Record<string, unknown>) : {};
    const renames = new Map<string, string>();
    for (const [from, to] of Object.entries(raw)) {
      const name = cleanSpeakerName(to);
      if (name && name !== from) renames.set(from, name);
    }

    const cues = parseCues(await fs.readFile(existing.path, "utf8"));
    if (renames.size) {
      const renamed = cues.map((cue) => (cue.speaker && renames.has(cue.speaker) ? { ...cue, speaker: renames.get(cue.speaker)! } : cue));
      await fs.writeFile(existing.path, serializeCues(renamed), "utf8");
      ctx.log(`Speakers renamed from the browser: ${body.rel}`);
    }

    Object.assign(note, await readTranscript(audio));
    return ctx.sendJson(200, { note, renamed: renames.size });
  }

  /**
   * The startup scan trusts a cached duration keyed by size+mtime (fast on a
   * big library - see lib/notes/notes.ts:buildNotes), which can go stale if a file
   * was replaced without vno noticing. Selecting a note in the browser calls
   * this to recheck just that one file - a single ffprobe, not a full rescan -
   * and patches the shared notes array in place via the same object
   * reference noteFor hands out elsewhere.
   */
  async function refresh(body: { rel: string }): Promise<Response> {
    const note = ctx.noteFor(body.rel);
    if (!note) return ctx.sendJson(404, { error: "Unknown note" });
    const audio = ctx.resolveInside(body.rel);
    if (!audio) return ctx.sendJson(400, { error: "Path outside the target folder" });
    Object.assign(note, await refreshNote(ctx.target, audio));
    return ctx.sendJson(200, { note });
  }

  async function deleteNote(body: { rel: string }): Promise<Response> {
    const note = ctx.noteFor(body.rel);
    if (!note) return ctx.sendJson(404, { error: "Unknown note" });
    const { removed, entry } = await ctx.removeRecording(body.rel);
    await ctx.remember(entry ? [entry] : [], "delete");
    ctx.notes = ctx.notes.filter((n) => n.rel !== body.rel);
    ctx.broadcast("notes", { count: ctx.notes.length });
    ctx.log(`Deleted from the browser: ${body.rel}`);
    return ctx.sendJson(200, { removed });
  }

  return { reveal, saveTranscript, renameSpeakers, refresh, deleteNote };
}
