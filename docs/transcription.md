# Transcription

Transcription is [whisper.cpp](https://github.com/ggml-org/whisper.cpp),
running **locally** on your machine as a single self-contained binary — no
Python, no PyTorch, no account, no upload, no per-minute cost.

> *Transcription is slow — but it is free.* A long recording on a big model
> can take a while, though whisper.cpp is several times faster than the old
> Python implementation on the same hardware. That's still the trade you're
> making, just a better version of it.

whisper.cpp and ffmpeg both have to be installed. You don't have to arrange
that yourself: every command that transcribes checks first and offers to
install what's missing, and [`vno setup`](cli-reference.md#vno-setup) does the
same on demand — see [Installing whisper.cpp](#installing-whispercpp) below
for what that actually does.

## Choosing a model

`turbo` is the default and the right answer most of the time: near
`large`-quality, several times faster. Drop down only if `turbo` is too slow on
your hardware, or you're batching a long backlog.

| Model | Speed | Quality | Use when |
| --- | --- | --- | --- |
| `tiny` | fastest | rough | You just need something searchable |
| `base` | very fast | passable | Clear speech, quiet room |
| `small` | fast | decent | A reasonable floor for real use |
| `medium` | slow | good | Accents, crosstalk, background noise |
| `large` | slowest | best | Hard audio you can't re-record |
| `turbo` | fast | near-`large` | **Default. Start here.** |

Set your default with `vno setting` or the [UI's Settings
dialog](ui.md#settings) — it's stored as
[`defaultModel`](configuration.md#defaultmodel). Override per run with
`-m/--model`, or in the transcribe dialog's dropdown.

Models download themselves on first use into `whisper-cpp/models/` (a few
hundred MB to ~1.6 GB depending on size), validated after downloading and
cached afterwards. The first run of a new model will sit there apparently
doing nothing while it downloads — that's expected. See [Installing
whisper.cpp](#installing-whispercpp) for exactly where they live and how to
pre-fetch or inspect them with `vno setup --list-models`.

### Where models come from

Hugging Face (`huggingface.co/ggerganov/whisper.cpp`) is the canonical source —
it's what whisper.cpp's own download script uses. If it can't be reached, vno
falls through to `hf-mirror.com`, a community mirror serving byte-identical
files, so a blocked or throttled Hugging Face doesn't stop a download. A
partially-downloaded file carries over to the fallback rather than restarting,
which matters when a multi-gigabyte model fails near the end.

Behind an internal mirror, or working offline from a pre-seeded copy? Set
`VNO_MODEL_BASE` to a base URL and it replaces both sources:

```bash
VNO_MODEL_BASE=https://mirror.example.com/whisper vno setup --whisper-model small
```

vno expects to find `ggml-<name>.bin` directly under that URL — the same layout
Hugging Face uses. If every source fails, the error lists what each one said,
rather than reporting only the last failure.

## Getting the language right

whisper.cpp auto-detects the spoken language per file, from the first 30
seconds of audio. That works well in general, but its detector confuses
languages that sound alike — Hindi and Urdu are the classic case, because to
an acoustic model they are the same language. What its guess really decides is
which *script* you get back, and it can flip from one recording to the next.

Measured across seven Hindi recordings on one machine, both models available
by default disagreed with themselves and each other:

| Recording | `small` says | `large-v3-turbo` says |
| --- | --- | --- |
| 230202 | ur (0.65) | hi (0.77) |
| 230206 | hi (0.51) | ur (0.72) |
| 230218 | ur (0.62) | hi (0.86) |
| 230112 | ur (0.76) | hi (0.72) |
| 230125 | ur (0.53) | hi (0.81) |
| Voice 001 | hi (0.58) | hi (0.44) |
| Voice 015 | ur (0.49) | ur (0.73) |

The lesson worth taking from that table: **a bigger model does not fix this.**
Turbo is wrong on two of the seven, and confident while it's wrong. So there
are two real answers, and picking a better detector isn't either of them.

### Pin the language

Set [`transcribeLanguage`](configuration.md#transcribelanguage) to the language
you actually speak (`vno setting` → *Transcription language*, or the UI's
Settings dialog). Auto-detect never runs. Hindi still transcribes English words
mixed into Hindi speech correctly, so this also covers a "mostly Hindi with
some English" preference.

The cost is the notes that really are in another language: pinned to Hindi, an
English-only recording comes back mangled.

### Or guide the detection

[`crossLanguage`](configuration.md#crosslanguage) keeps auto-detect and
corrects it. Pick a model and vno runs a fast `-dl` detection pass before each
transcription, then rewrites the result through your own list — `ur → hi`
means "whenever you hear Urdu, transcribe it as Hindi". A detected language
with no entry is used exactly as detected, so English notes stay English.

whisper.cpp has no setting for this of its own. Its `-l` flag is a pin or
nothing; there is no way to bias auto-detect or restrict it to a shortlist,
and `--prompt` isn't applied during detection. So guiding it means detecting
first and rewriting the answer, which is what this does.

`small` is the sensible model here: it's installed by default, the detection
pass takes about 1.5 seconds against turbo's 3, and — per the table above —
being the bigger model doesn't make turbo right anyway. Since the rewrite
throws the Hindi/Urdu distinction away by construction, all the detector has
to get right is the much easier question of whether the recording is
Hindustani or English.

Set it up in `vno setting` → *Cross-language detection*, or the UI's Settings
dialog. Leave the model off and nothing extra runs.

A pinned `transcribeLanguage` wins over this: it's the more specific
instruction, so detection is skipped entirely rather than run and overruled.
Both surfaces set the pin back to *Auto* for you when you choose a detect
model, since otherwise the setting would quietly do nothing.

## Installing whisper.cpp

`vno setup` installs a prebuilt or freshly-built `whisper.cpp` binary,
per platform:

| Platform | How | Accelerator |
| --- | --- | --- |
| macOS | `brew install whisper-cpp` | Metal, automatically, on Apple silicon |
| Windows | A prebuilt release zip, CUDA build matched to your driver if you have an NVIDIA GPU | CUDA (NVIDIA), or BLAS-accelerated CPU otherwise |
| Linux | A prebuilt CPU binary, or built from source with `cmake` (needs `cmake`, `git`, a C++ compiler) if you have an NVIDIA GPU | CUDA if `nvidia-smi` finds a card, else CPU |

whisper.cpp ships no Vulkan build for any platform, so a non-NVIDIA GPU
(AMD, Intel) doesn't get hardware acceleration — Windows falls back to a
BLAS-accelerated CPU build, which is still faster than plain CPU.

It installs under your home directory: `~/.whisper-cpp/` on macOS/Linux,
`%LOCALAPPDATA%\whisper-cpp\` on Windows. That keeps the binary and a
multi-gigabyte model set out of the package manager's folder, so updating or
reinstalling vno doesn't remove them. `vno setup --local` installs into a
`whisper-cpp/` folder beside this copy of vno instead. That's meant for working
on vno from a checkout, and setup prints a warning when you use it. Either way,
the layout is the same:

```
whisper-cpp/
├── bin/          # the whisper.cpp binary (+ its .dll/.so files, when vendored)
├── models/       # ggml-*.bin model files
└── vno-install.json  # what setup found or built: version, platform, binary path, accelerator, models
```

Re-running `vno setup` is safe and fast — it only re-resolves what's already
there and downloads nothing it doesn't need to. `vno setup --list-models`
prints the model inventory (what's present, where, how big, whether it
validates) without installing or downloading anything.

Already have a whisper.cpp binary from somewhere else — a manual build, a
different tool that vendors one? When `vno setup` asks where to install,
choose **"I already have it installed"** and give it a path (the binary
itself, or a folder to search). Nothing is copied; the path is recorded in
`vno-install.json` and used in place.

## GPU acceleration

Unlike the old Python/PyTorch path, whisper.cpp's accelerator backend is
fixed by **which binary got installed**, not chosen per run — a Homebrew
install is Metal-accelerated, a Windows CUDA build is accelerated, a
CPU/BLAS-only build is not, and nothing about that changes at transcription
time. On Windows, the CUDA build is picked by asking `nvidia-smi` what CUDA
runtime your **driver** supports (not whether a CUDA toolkit is installed —
most machines don't have one, and don't need one: the zip bundles its own
runtime DLLs). `vno setup` names what it found or built and asks once
whether to use it:

```
Found NVIDIA GeForce RTX 3060 Laptop GPU acceleration (cuda).
? Use the accelerator for transcription? It's several times faster than the CPU.
```

The answer is remembered in [`accel`](configuration.md#accel). Turning it off
doesn't uninstall anything — it just passes `-ng` (no-GPU) to force the CPU
even on an accelerator-capable build. Toggle it from `vno setting` or the
UI's Settings dialog any time.

If an accelerated run fails part-way (a driver issue, not enough VRAM for the
model), vno says so, redoes that file on the CPU, and finishes the run on the
CPU:

```
Accelerator run failed: ggml_cuda_init: no CUDA-capable device is detected
Falling back to the CPU for the rest of this run.
```

## When whisper invents text

whisper doesn't fail loudly. When it goes wrong it produces fluent, confident,
entirely fabricated text — most often one sentence repeated across a stretch of
silence. The process exits successfully, the `.vtt` is well-formed, and nothing
warns you except reading it.

It's also uneven across machines. The same recording can be clean on a
Windows/CUDA box and a wall of repeats on Apple Silicon, so "it worked on my
other computer" tells you nothing about the file.

vno checks for this by default. [`decode.mode`](configuration.md#decode) picks
one of three strategies:

| Mode | What happens |
| --- | --- |
| `adaptive` *(default)* | Transcribes exactly as `auto` would, reads the `.vtt` back, and only if it finds a loop signature retries on progressively safer settings |
| `auto` | One pass on whisper.cpp's defaults. Never retried |
| `manual` | One pass on flags you set yourself. No checking, no retry |

**`adaptive` is free on a clean recording** — its first attempt *is* `auto`, so
nothing extra runs unless something actually looks wrong. When something does,
the run says so as it goes:

```
  flagged 42.0-91.5s: repeated x9: "Please subscribe to the channel"
Transcript looks hallucinated - retrying with "anti-loop"...
"anti-loop" came back clean.
Settled on "anti-loop".
```

The ladder is, in order: stop carrying decoded text between 30-second windows
and tighten the fallback thresholds; then also disable flash attention; then
fall back to `large-v3` — skipped if it isn't downloaded, or if it's already
the model you're using. A retry is kept only if it looks
*better* than what came before, so escalating can't cost you a transcript you'd
have accepted. If none of them help, you keep the best attempt and the log says
plainly that it still looks wrong rather than pretending otherwise.

**Genuine repetition isn't punished.** "Thank you", "yeah", "mm-hmm" and the
like are things people really do say over and over, and nothing in a transcript
distinguishes that from a stuck decoder — so those phrases are held to a much
higher bar (ten in a row, not three) before they count as a loop, and the
timing- and diversity-based checks skip that kind of chatter entirely.

**To investigate one recording**, `--decode` overrides the mode for a single run
without changing any setting:

```bash
vno t note.m4a --decode auto      # the plain one-pass behaviour, as a control
vno t note.m4a --decode manual    # your own flags, from `vno setting`
```

`manual` mode exposes the individual whisper.cpp flags — see
[`decode.manual`](configuration.md#decode) for the full table and
[Troubleshooting](troubleshooting.md#the-transcript-repeats-the-same-sentence-over-and-over)
for which to try first.

## Long recordings: chunks, timeouts and retries

Every recording is transcribed in pieces. vno finds the pauses with ffmpeg's
`silencedetect`, cuts the audio in the middle of them into chunks of at most
two minutes ([`chunking.targetSec`](configuration.md#chunking)), transcribes
each chunk on its own, and joins the results back into one `.vtt` on the
recording's timeline. A short recording is just one chunk.

Why: whisper's failures are worst on long files. In one pass, a loop at
minute 40 meant the adaptive ladder re-decoded the whole hour on every rung,
and a pass stuck in a loop had no time limit at all. In chunks:

- **Each chunk has a time limit**, learned from the run itself: four times the
  median pace of the chunks already done, and never under 90 seconds. The
  first chunk gets three times real time. A pass that runs past its limit is
  stopped and retried.
- **Each chunk gets up to two retries**, first on the `anti-loop` settings and
  then on `no-flash-attn`. A pass that stalls is almost always stuck in a loop,
  and those are the settings that break one.
- **The adaptive ladder runs per chunk**, so only the bad two minutes are
  re-decoded.
- **A chunk that never succeeds becomes a placeholder** such as
  `[24:00–26:00 could not be transcribed]`. The rest of the transcript is
  kept, and the run reports the file as partial.
- **The language is detected once per file**, on the stretch with the most
  speech, and pinned for every chunk. Detecting per chunk would let a
  recording switch language halfway through.

The run reports each chunk as it goes:

```
▸ Split into 31 chunks at silences
▸ Chunk 4/31 (6:02–8:00) done in 14s
▸ Chunk 9/31 (16:01–18:00) timed out after 95s - retrying with "anti-loop"...
▸ Chunk 9/31 (16:01–18:00) done in 22s (attempt 2, "anti-loop")
▸ 31 chunks, 1 retried, 0 failed, 3 speakers
```

In the browser, the job strip shows the same information as a bar with one
segment per chunk.

The chunk WAVs, each pass's `.vtt` and the full-length WAV all live in a
single temp folder, which is deleted when the run ends, whether it succeeded,
failed or was cancelled. The `.vtt` next to the recording is the only file
left behind.

`vno t <file> --no-chunk` (or `chunking.enabled: false`) runs one pass over the
whole file, the old behaviour, for comparing results on a suspect recording.

## Speaker labels

With the optional sherpa-onnx install, transcripts say who spoke:

```
00:00:00.000 --> 00:00:03.860
<v Speaker 1>Good morning everyone, thanks for joining the weekly planning call.

00:00:06.080 --> 00:00:10.780
<v Speaker 2>Morning. I have the numbers from last week ready whenever you want them.
```

Labels use WebVTT's standard `<v>` voice tag. The browser UI shows a label
wherever the speaker changes, and summaries are given the transcript with
`Speaker N:` at each turn.

Set it up with `vno setup --speakers`, or answer yes when plain `vno setup`
asks. That's about 80MB: the sherpa-onnx binary, a pyannote segmentation model
and a speaker-embedding model. [What's downloaded and where it's
stored](installation.md#what-gets-downloaded). Once it's installed, every transcription is
labelled by default. Diarization runs on the CPU alongside the transcription
and takes about four minutes per hour of audio.

- **One voice means no labels.** A monologue doesn't need `Speaker 1:` on every
  line.
- **When you know how many people are talking**, `--speakers 2` (or
  [`diarize.numSpeakers`](configuration.md#diarize)) gives better results than
  letting the count be guessed.
- **A failure never costs you the transcript.** If labelling breaks, the
  transcript is written without labels and the log says why.
- **Name the speakers** with **Rename speakers** in the app, or by clicking any speaker label. Renaming `Speaker 1` to `Manasvi` changes every line in the file at once. Giving two speakers the same name merges them.
- `--no-diarize` skips it for one run. `diarize.enabled: false` turns it off.

## Transcribe vs. translate

| | Task | Result |
| --- | --- | --- |
| **Transcribe** *(default)* | `transcribe` | Verbatim, in the language spoken |
| **Translate** | `translate` | English, whatever was spoken |

Translation is whisper.cpp's own task, done in the same pass — not a second step,
and not a separate service. It costs the same time as a transcription.

Reach it with `--translate` on the CLI, the *translate to English* checkbox in
the UI, or automatically on every import via
[`autoTranslate`](configuration.md#autotranslate).

**You get one file either way.** Translating replaces the verbatim transcript;
it doesn't sit alongside it. If you want both, transcribe first, rename the
`.vtt`, then translate.

## The output: one `.vtt` per recording

A single timed WebVTT file is written next to the audio:

```
260725_0126.mp3
260725_0126.vtt
```

```
WEBVTT

00:00:00.000 --> 00:00:30.000
Another thing which I would like to do for the tinker note…

00:00:30.000 --> 00:00:58.000
like that I would have to check that if double tap is allowed…
```

Why VTT and nothing else:

- **It's plain text.** Readable in any editor, greppable, diffable, and
  survives this tool being abandoned. No database, no lock-in.
- **The timings drive the follow-along highlight** in the [browser
  UI](ui.md) — the current line highlights and scrolls as it plays, and
  clicking a line seeks to it.

`.srt` and `.txt` files are still **read** if you have them from elsewhere
(a `.txt` displays without the follow-along highlight), and they're cleaned up
alongside their audio on delete. But whisper.cpp only ever writes `.vtt`.

Transcripts are looked up by name: `<same-stem>.vtt`, then `.srt`, then `.txt`.
Rename an audio file and you must rename its transcript to match, or the note
will look untranscribed.

## Editing transcripts

Transcription gets names, jargon and homophones wrong. Fix them in the [UI's
transcript editor](ui.md#transcript-editor) — one box per cue, timings
untouched, `Ctrl`/`Cmd`+`Enter` to save. Or edit the `.vtt` in any text editor;
the UI picks up the change on reload.

> ⚠️ **Re-transcribing overwrites your edits.** whisper.cpp writes straight over
> the `.vtt`. The re-transcribe picker asks for confirmation on already-
> transcribed files for exactly this reason — but once confirmed, hand-edits
> are gone.

## Re-transcribing

Worth doing when the first pass was on a small model, the audio was
misdetected as the wrong language, or you want a translation of something you
transcribed verbatim.

```bash
vno transcribe -f                    # picker lists every take, incl. transcribed
vno transcribe -f 250810_1328        # one specific file, no picker
vno transcribe -f 250810_1328 -m large --translate
```

Or use **Re-transcribe** on the take in the UI.

## Batching a backlog

Transcription is single-file. For a large backlog:

1. Set `defaultModel` to something you can live with (`turbo`, or `small` if
   the machine is modest).
2. Start it and walk away — `vno transcribe`, `Ctrl+A`, `Enter`.
3. Individual failures are logged and the batch carries on, so one corrupt file
   doesn't cost you the run.

If you'd rather it not open a browser at the end, pass `--no-open`.

---

[← Back to the docs index](README.md) · [The browser UI](ui.md) · [Troubleshooting](troubleshooting.md)
