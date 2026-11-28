import path from "node:path";
import chalk from "chalk";
import {
  transcribeFile,
  resolveAccel,
  accelState,
  accelUnasked,
  isDeviceError,
  lastLine,
  resolveLanguagePlan,
  resolvePipelinePlan,
  resultNote,
  TranscriptionCancelled,
} from "../../../lib/whisper/whisper.ts";
import type { TranscribeResult } from "../../../lib/whisper/whisper.ts";
import { resolveDecodePlan } from "../../../lib/whisper/decodeProfile.ts";
import { isLanguageChoice } from "../../../lib/shared/languages.ts";
import { MODELS } from "../constants.ts";
import type { ServerContext } from "../context.ts";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface WhisperRunOptions {
  model: string;
  translate: boolean;
  /** Per-job language pin from the Transcribe dialog - see resolveLanguagePlan's `override`. */
  language?: string | null;
}

/** Runs whisper over one file, with this job's shared device decision. */
export type WhisperRun = (file: string) => Promise<TranscribeResult>;

/**
 * One job's whisper runs, sharing the device decision across its files.
 *
 * The page has nowhere to ask at job time, so an accelerator the user was
 * never asked about is used and announced rather than left idle - the
 * Settings dialog is where they turn it off. A run that fails on the
 * accelerator downgrades the rest of the job to the CPU; there's nothing to
 * forget in config, since the backend is fixed by which binary is installed
 * and re-checking it is free (unlike the old torch probe).
 *
 * Shared with the import route, whose optional post-import translate pass
 * reuses the exact same fallback behaviour.
 */
export function createWhisperRunner(ctx: ServerContext) {
  return function whisperRunner({ model, translate, language: languageOverride = null }: WhisperRunOptions): WhisperRun {
    let device: string = resolveAccel(ctx.config);
    const { language, crossLanguage } = resolveLanguagePlan(ctx.config, languageOverride);
    const decode = resolveDecodePlan(ctx.config);
    const { chunking, diarize } = resolvePipelinePlan(ctx.config);
    const signal = ctx.jobSignal();
    if (device !== "cpu") {
      const accel = accelState(ctx.config);
      ctx.jobLog(`Using accelerated transcription${accel.name ? ` (${accel.name})` : ""}.`);
      if (accelUnasked(ctx.config)) ctx.jobLog("Turn this off in Settings if you'd rather stay on the CPU.");
    }

    const shared = {
      model,
      translate,
      language,
      crossLanguage,
      decode,
      chunking,
      diarize,
      signal,
      onOutput: (line: string) => ctx.jobLog(line),
      onChunk: ctx.jobChunk,
    };

    return async function run(file: string): Promise<TranscribeResult> {
      try {
        return await transcribeFile(file, { ...shared, device });
      } catch (err) {
        if (err instanceof TranscriptionCancelled) throw err;
        if (device === "cpu" || !isDeviceError(errorMessage(err))) throw err;
        ctx.jobLog(`Accelerator run failed: ${lastLine(errorMessage(err))}`);
        ctx.jobLog("Falling back to the CPU for the rest of this job.");
        device = "cpu";
      }
      return await transcribeFile(file, { ...shared, device: "cpu" });
    };
  };
}

interface TranscribeBody {
  rels?: unknown;
  model?: string;
  translate?: unknown;
  language?: unknown;
}

/** POST /api/transcribe. */
export function createTranscribeRoutes(ctx: ServerContext) {
  const whisperRunner = createWhisperRunner(ctx);

  async function transcribe(body: TranscribeBody): Promise<Response> {
    const busy = ctx.guardJob();
    if (busy) return busy;
    // The browser can't run an installer, so the page points at the CLI, which
    // can: `vno setup` offers the install for whichever half is missing.
    const deps = await ctx.dependencyStatus();
    if (!deps.whisper || !deps.ffmpeg) {
      const missing = [!deps.ffmpeg && "ffmpeg", !deps.whisper && "whisper"].filter(Boolean);
      return ctx.sendJson(412, {
        error: `${missing.join(" and ")} ${missing.length > 1 ? "aren't" : "isn't"} on your PATH. Run \`vno setup\` in a terminal to install ${missing.length > 1 ? "them" : "it"}.`,
      });
    }

    const rels: string[] = (Array.isArray(body.rels) ? body.rels : []).filter((rel: string) => ctx.noteFor(rel));
    if (rels.length === 0) return ctx.sendJson(400, { error: "No valid files selected" });

    const model = MODELS.includes(body.model!) ? body.model! : ctx.config.defaultModel || "turbo";
    const translate = Boolean(body.translate);
    const language = isLanguageChoice(body.language) ? body.language : null;

    ctx.startJob("transcribe", `${translate ? "Translating" : "Transcribing"} ${rels.length} file(s)`, rels.length);

    (async () => {
      const verb = translate ? "Translating" : "Transcribing";
      const runWhisper = whisperRunner({ model, translate, language });
      let done = 0;
      let cancelled = false;
      for (const rel of rels) {
        const full = ctx.resolveInside(rel);
        ctx.jobProgress(done, `${verb} ${path.basename(rel)} (${done + 1}/${rels.length})`);
        ctx.jobLog(`[${done + 1}/${rels.length}] ${verb} ${rel}`);
        console.log(chalk.cyan(`\n[${done + 1}/${rels.length}] ${verb} ${rel} (from the browser)...`));
        try {
          const result = await runWhisper(full!);
          done++;
          const savedTo = rel.replace(/\.[^.]+$/, ".vtt");
          const note = resultNote(result);
          ctx.jobLog(`Saved ${savedTo}${note}`);
          console.log(chalk.green(`Saved -> ${savedTo}${note}`));
        } catch (err) {
          if (err instanceof TranscriptionCancelled) {
            cancelled = true;
            ctx.jobLog(`Cancelled while transcribing ${rel}.`);
            console.log(chalk.yellow(`Cancelled while transcribing ${rel}.`));
            break;
          }
          ctx.jobLog(`FAILED ${rel}: ${errorMessage(err)}`);
          console.log(chalk.red(`Failed to transcribe ${rel}: ${errorMessage(err)}`));
        }
        ctx.jobProgress(done);
      }
      const summary = cancelled
        ? `Cancelled - ${translate ? "translated" : "transcribed"} ${done}/${rels.length} file(s)`
        : `${translate ? "Translated" : "Transcribed"} ${done}/${rels.length} file(s)`;
      ctx.jobProgress(done, summary);
      console.log(chalk.cyan(summary));
      await ctx.endJob(null);
    })().catch((err) => ctx.endJob(err));

    return ctx.sendJson(202, { started: true });
  }

  return { transcribe };
}
