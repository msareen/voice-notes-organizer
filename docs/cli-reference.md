# CLI reference

Every command and flag. Run `vno --help` or `vno <command> --help` for the
same thing, shorter.

Everything here works unlinked too, as `bun bin/vno.ts <command>`.

| Command | Aliases | What it does |
| --- | --- | --- |
| [`vno import`](#vno-import) | `vno` (default) | Detect volumes and import new recordings |
| [`vno transcribe`](#vno-transcribe) | `vno t`, `vno --t`, `vno -t` | Transcribe or translate recordings with whisper.cpp |
| [`vno visualize`](#vno-visualize) | `vno v`, `vno viz`, `vno vis`, `vno --v` | Launch the browser UI |
| [`vno cleanup`](#vno-cleanup) | — | Delete very short recordings |
| [`vno explore`](#vno-explore) | `vno open` | Open the target folder in Explorer / Finder |
| [`vno setting`](#vno-setting) | `vno settings` | Interactive settings wizard |
| [`vno status`](#vno-status) | — | Report whether everything is installed and ready |
| [`vno setup`](#vno-setup) | `vno doctor` | Check ffmpeg + whisper.cpp, install what's missing |
| [`vno config`](#vno-config) | — | Print the config file path |

---

## Progress bars

Several commands do a slow thing once per recording — an `ffprobe` to measure
duration, a file copy, a transcript check. On a large library that used to be a
long silence, so each shows a bar with the count and the folder it's working
through:

```
Reading recordings [████████████░░░░░░░░░░░░] 268/526  Sony
```

You'll see it in `visualize` (and anything that opens the viewer), `transcribe`
before the picker, `cleanup`'s duration scan, and `import`'s copy. Each one
clears itself when its step finishes, so nothing is left on screen.

Bars are drawn only on a terminal — piping or redirecting output gives you the
ordinary lines with no escape codes. Warnings printed mid-scan (a file that
couldn't be copied, say) appear above the bar and stay there.

---

## `vno import`

The default command — plain `vno` runs it.

Detects connected volumes. For each **new** volume it asks (via arrow-key
menus) whether to import audio files into the target folder, and whether to
remember that choice. If you say yes, it also lets you browse the volume's
folders and pin a specific subfolder as the sync root — useful for devices that
bury audio several folders deep (`PRIVATE\SONY\VOICE\FOLDER01\…`).

**Known volumes are auto-imported (or skipped) silently next time**, using the
remembered choice and subfolder. Press `Esc` at any prompt to cancel — anything
already copied is kept.

Imported files land **flat**, one folder per device. See
[Import & sync](import-and-sync.md) for why, and for how name collisions are
handled. The copy itself runs behind a [progress bar](#progress-bars), and ends
with a per-volume summary of what was copied and what was already there.

**Auto-translate:** after importing, `vno` offers *once* to auto-translate new
notes to English as they come in. Your answer is remembered and applied to
every future import without asking. Toggle or reset it with `vno setting`.

**When the run finishes** — and only if it actually brought something in — it
launches the [browser UI](ui.md) so the new notes are immediately playable.
The CLI then stays up serving that page until you close the tab.

| Flag | Effect |
| --- | --- |
| `--no-open` | Don't launch the browser UI when the run finishes |

---

## `vno transcribe`

Aliases: `vno t`, `vno --t`, `vno -t`.

Lists audio files in the target folder that don't have a transcript yet, lets
you pick which to transcribe, and runs whisper.cpp on each. One file is
written next to the audio: a timed `.vtt` (`note.m4a` → `note.vtt`).

### The picker

The rows show durations, which means an `ffprobe` per candidate before the
picker can open — [progress bars](#progress-bars) cover that wait.

- **Filters live as you type** — start typing to narrow to rows whose text
  (name, recorded date, or duration) contains what you typed; `Backspace` to
  edit. The count updates as you go.
- `↑` / `↓` move (no wraparound), **`Space`** toggles a row, **`Ctrl+A`**
  toggles all *currently visible* rows, **`Enter`** transcribes everything
  that's both checked and visible.
- Each row shows the file's **recorded date** — read from the recorder's
  filename (`250810_1328` → `2025-08-10 13:28`), falling back to the file's
  modified time — and its **duration**.
- **`Esc`** at any point, including mid-selection, quits without transcribing.

It then asks which whisper model to use, defaulting to your
[`defaultModel`](configuration.md#defaultmodel) (`turbo` out of the box).

### Re-transcribing

Pass `-f` **on its own** and the picker lists *every* recording, not just
untranscribed ones, with a `• transcribed` marker on the ones that already have
a `.vtt`. Nothing is pre-selected in this mode (a reflex `Enter` would
otherwise overwrite everything), and selecting a marked row asks for
confirmation.

> whisper.cpp writes straight over the old file, so **hand-edits made in the
> transcript editor are lost** when you re-transcribe.

Naming a file directly (`-f 250810_1328`) also re-transcribes it, without the
picker.

| Flag | Effect |
| --- | --- |
| `-m, --model <name>` | Model to use: `turbo`, `tiny`, `base`, `small`, `medium`, `large`. Skips the prompt |
| `-f, --file [name]` | Transcribe one specific file without the picker — full path, path relative to the target, bare filename (with or without extension), or a unique substring. **Passing `-f` with no value** switches the picker into re-transcribe mode |
| `-s, --filter <text>` | Pre-seed the picker's live filter |
| `--translate` | Produce an English translation (whisper.cpp's translate task) instead of a verbatim transcript |
| `--decode <mode>` | `auto`, `adaptive` or `manual` for this run only, overriding [`decode.mode`](configuration.md#decode). `--decode auto` is vno's plain one-pass behaviour, so it's the control to compare a bad transcript against |
| `--no-chunk` | One pass over the whole file instead of ~2 minute chunks split at silences, for this run only. The A/B control for [chunking](transcription.md#long-recordings-chunks-timeouts-and-retries) |
| `--no-diarize` | No speaker labels for this run, even with sherpa-onnx installed |
| `--speakers <n>` | How many people speak, for this run. Gives better labels than letting the count be guessed |
| `-o, --output <path>` | Write the transcript to this path instead of next to the source file, or `-` for stdout. Only meaningful with a direct `[file]` argument (see below) |
| `--no-open` | Don't launch the browser UI when the run finishes |

Before anything else it checks that `ffmpeg` and whisper.cpp are installed,
and offers to install whichever is missing — the same check [`vno
setup`](#vno-setup) runs. The check happens up front, not after you've picked
files, because the picker shows durations that need `ffprobe`.

Once at least one file has been converted, it launches the [browser
UI](ui.md) so you can play and proof-read the new transcripts right away.

### Direct one-shot mode

```bash
vno t ./some/recording.m4a                    # transcribe, write next to the source
vno t ./some/recording.m4a -o notes.vtt        # transcribe, write to a chosen path
vno t ./some/recording.m4a --translate -o en.vtt
```

Passing a **file argument directly** (not `-f`) skips the picker *and* the
model prompt entirely — it's meant for scripted, one-off use. Differences from
`-f`:

- The file doesn't need to live under the [target folder](configuration.md#target)
  or even be a recording vno has seen before — any path that exists is accepted.
- No model prompt: it silently uses [`defaultModel`](configuration.md#defaultmodel)
  (`turbo` out of the box) unless `-m` is passed.
- `-o <path>` writes the `.vtt` to that path instead of next to the source
  file (creating parent folders as needed).
- It never opens the browser UI when done, regardless of `--no-open` /
  [`openWhenDone`](configuration.md#openwhendone) — this mode is for scripting,
  not for reviewing the result in the viewer.

#### Using it from another tool

This mode is built to compose. It **exits non-zero** when the transcription
fails — a missing file, a whisper error — so a caller can branch on it:

```bash
vno t "$f" -o out.vtt || { echo "transcription failed"; exit 1; }
```

`-o -` writes the transcript to **stdout** instead of a file. In that mode the
transcript is the only thing on stdout; vno's progress lines and whisper.cpp's
own output move to stderr, so a pipe receives clean VTT:

```bash
vno t interview.mp4 -o - 2>/dev/null | your-summariser
```

The intermediate `.vtt` whisper.cpp writes beside the source is removed
afterwards in this mode — you didn't ask for a file, and leaving one behind
would quietly mark the recording as already transcribed.

Pair it with [`vno status`](#vno-status) to check the machine is set up before
starting:

```bash
vno status >/dev/null || { echo "run: vno setup"; exit 1; }
```

#### Video files

Video recordings are recognized everywhere, not just here — import, the
picker, cleanup and the browser UI all go by the [supported audio and video
extensions](configuration.md#supported-audio-and-video-extensions). In the
browser UI, a video plays in a themed frame above the same transport and
cue-synced transcript used for audio; see [the UI docs](ui.md#right-pane--the-playback-deck).

This direct mode works the same way it does for audio: the file is passed to
ffmpeg, which extracts the audio track from any container it can read — so
`.mp4`, `.mkv`, `.mov` and `.webm` all transcribe, video track ignored:

```bash
vno t screencast.mp4 -o notes.vtt
```

It still runs the same ffmpeg/whisper.cpp check as every other path, and walks
you through [`vno setup`](#vno-setup) if something's missing.

More detail in [Transcription](transcription.md).

---

## `vno summarize`

Summarizes one recording's transcript with llama.cpp — **optional**, and
never installed by anything else in vno. One recording at a time; no picker,
no batch mode.

```bash
vno summarize 250810_1328
vno summarize interview.mp3 -m my-model-Q4_K_M.gguf
```

| Flag | Effect |
| --- | --- |
| `-m, --model <name>` | Summarization model to use. Defaults to [`summaryModel`](configuration.md#summarymodel) |

The recording needs a transcript already (`vno t` first) — this reads the
transcript text, it doesn't touch the audio. Writes `<name>.summary.txt` next
to the audio, same convention as `.vtt`.

If llama.cpp isn't installed, this points at `vno setup --llama` rather than
trying to install anything itself. Full detail in
[Summarization](summarization.md).

---

## `vno visualize`

Aliases: `vno v`, `vno viz`, `vno vis`, `vno --v`. (`-v` is reserved for `vno --version`.)

Starts a local web server and opens the two-pane organizer in your browser.
**Everything the CLI can do can be done from there.** Fully documented in
[The browser UI](ui.md).

| Flag | Effect |
| --- | --- |
| `-p, --port <number>` | Port to listen on **for this run**, overriding the configured one ([`port`](configuration.md#port), default `9477`). Fixed across runs rather than picked per launch. If it's busy with another `vno v` instance, opens a tab to that instance instead of picking a new port. `0` picks a free port automatically instead |
| `--no-open` | Start the server without opening a browser (prints the URL) |

Startup measures every recording with `ffprobe`, which on a large library takes
a while, so a progress bar shows the count and the folder being read. It clears
itself the moment the viewer is up. See [Progress bars](#progress-bars).

---

## `vno cleanup`

Scans the target folder for recordings shorter than a threshold — the 2-second
accidental button presses — using `ffprobe` to measure duration, behind a
[progress bar](#progress-bars) since that's one probe per recording. Shows the
list, then asks for confirmation (**default: no**) before deleting them along
with any matching `.vtt` / `.srt` / `.txt` sidecar.

| Flag | Effect |
| --- | --- |
| `-f, --file <names...>` | Delete exactly these recordings instead of scanning for short ones |
| `-t, --threshold <seconds>` | Recordings shorter than this are candidates. Default `3` |
| `--originals` | Also offer the `*.original.m4a` copies kept beside repaired Samsung recordings |
| `--dry-run` | List what would be deleted, delete nothing |

The same scan-and-confirm flow is available from the UI's *Cleanup* button,
where `--originals` is the *Also list pre-repair originals* checkbox.

### Deleting pre-repair originals

When vno repairs a damaged Samsung recording it keeps the broken file as
`<name>.original.m4a` (see
[Troubleshooting](troubleshooting.md#a-samsung-recording-wont-play-or-transcribe)).
Those backups are hidden from the takes list and from every other command;
`--originals` is how you get rid of them once you're happy with the repair.

They're listed as their own group and deleted separately from recordings: they
have no transcripts to take with them, and they're never written to the
[deletion ledger](configuration.md#rememberdeletions) — the recording they came
from is still there under its own name, so remembering them would suppress a
future import of a file nobody deleted.

`--originals` works even when `ffprobe` is missing: the short-recording scan
needs it, the backups don't, so they're still offered.

### Deleting named recordings

`-f` takes one or more recordings and deletes them with their transcripts,
skipping the duration scan entirely:

```bash
vno cleanup -f 250724_1032                        # bare name
vno cleanup -f 250724_1032.mp3 250724_1105.mp3    # several at once
vno cleanup -f "IC RECORDER/250725_0900.mp3"      # path relative to the target
vno cleanup -f 250724_1032 --dry-run              # show what would go
```

Names resolve exactly like [`vno transcribe -f`](#vno-transcribe): an absolute
path, a path relative to the target, or a bare filename matched
case-insensitively — with or without the extension. A name matching several
recordings lists them and asks you to narrow it down.

**If any name doesn't resolve, nothing is deleted** — a typo makes you re-run
with a fixed list rather than silently deleting the subset that did match. The
confirmation still applies (default *no*), and everything deleted goes into the
ledger.

Because it never measures duration, `-f` is also the way to delete recordings
when `ffprobe` isn't installed.

Everything deleted here is written to the [deletion
ledger](import-and-sync.md#deleted-recordings-stay-deleted), so plugging the
recorder back in and importing again won't copy it back.

> **Deleting only ever happens here, or from the UI** (its *Cleanup* and
> per-take *Delete*), and always behind a confirmation. `import` and
> `transcribe` never delete anything — aside from `import` moving previously
> nested files up into the flat layout.

---

## `vno cleanup ledger`

Deletes the deletion ledger (`~/.vno/deleted.json`) after showing how much it
remembers. Exactly the same thing as deleting that file by hand.

```bash
vno cleanup ledger
```

**No recording is touched.** All this does is make vno forget what you deleted
— so the next import copies those recordings back if the device still has
them. That's the point: it's how you undo a deletion you've changed your mind
about.

The ledger can also be cleared from `vno setting`, and switched off entirely
with the [`rememberDeletions`](configuration.md#rememberdeletions) setting.

---

## `vno setting`

Alias: `vno settings`.

An interactive wizard for the switches you're most likely to flip without
hand-editing `config.json`:

- whether imports **auto-translate** (on / off / ask each time)
- the default **whisper model**
- the **transcription language** — auto-detect, a pinned language, or any
  whisper.cpp code ([`transcribeLanguage`](configuration.md#transcribelanguage))
- **cross-language detection** — the model that runs the detection pass, plus
  the list of "when it detects X, transcribe as Y" rewrites
  ([`crossLanguage`](configuration.md#crosslanguage))
- **GPU acceleration** on or off (installing whisper.cpp with a matching
  backend is `vno setup`'s job — this only flips what was found)
- the **target** import folder
- whether finished runs **launch the browser UI**
- the browser UI's **theme** ([`theme`](configuration.md#theme))
- **forget all remembered volume choices**
- **check ffmpeg + whisper.cpp** and install what's missing (runs [`vno
  setup`](#vno-setup); the menu line shows the current state)

Arrow keys to pick a setting, `Esc` to exit; changes save as you make them. Most
of these are also editable from the [UI's Settings dialog](ui.md#settings).

---

## `vno status`

Answers "is vno ready to work?" without changing anything — no installs, no
downloads, no prompts.

```bash
vno status
```

```
vno status - win32 x64

  ✓ ffmpeg          C:\...\ffmpeg.EXE
  ✓ ffprobe         C:\...\ffprobe.EXE
  ✓ whisper.cpp     C:\...\whisper-cli.exe
  ✓ whisper models
      small                        C:\...\ggml-small.bin
      large-v3-turbo               C:\...\ggml-large-v3-turbo.bin
  ✓ accel           NVIDIA GeForce RTX 3060 Laptop GPU in use
  ✓ llama.cpp       C:\...\llama-cli.exe
  ✓ llama models
      gemma-4-E2B-it-Q4_K_M.gguf   C:\...\gemma-4-E2B-it-Q4_K_M.gguf
  ✓ vno://          registered
```

Grouped by engine, in the order a machine actually needs them: the shared
media tools, then everything whisper.cpp (binary, its models, the
accelerator), then everything llama.cpp (binary, its models — entirely
optional, see [Summarization](summarization.md)), then the unrelated
`vno://` browser-launch handler last.

It ends with a one-line verdict — **Ready** or **Not ready** with the specific
blockers listed — and **exits 0 when ready, 1 when not**, so another tool can
gate on it without parsing anything:

```bash
vno status >/dev/null && vno t recording.mp3
```

| Flag | Effect |
| --- | --- |
| `--json` | Machine-readable output: `ready`, `blockers`, `warnings`, and the `required`/`optional` detail |

**Required vs optional is the point of the command.** ffmpeg, whisper.cpp and
at least one valid model are the difference between "can transcribe" and
"can't" — anything missing there is a blocker and makes the command exit 1.
GPU acceleration and the `vno://` handler are reported as notes instead:
they change how pleasant vno is, not whether it works, so a CPU-only machine
with no protocol handler still reports **Ready**. Reporting those at the same
severity would train people to ignore the output.

A model that's present but fails validation counts as missing — a truncated
download is the failure people actually hit, since the binary installs in
seconds and the multi-gigabyte model is what gets interrupted.

This is a separate command rather than an alias of `setup`, because an alias
would inherit setup's offer-to-install behaviour, and a command called
`status` that starts downloading gigabytes would be a poor surprise.
[`vno setup --check`](#vno-setup) prints the same lines without the verdict or
the exit code.

It covers the **external tools**, not your settings. For those, use
[`vno setting`](#vno-setting) or the [UI's Settings dialog](ui.md#settings);
[`vno config`](#vno-config) prints the file path. To see which whisper models
are on disk, use `vno setup --list-models`.

---

## `vno setup`

Alias: `vno doctor`.

Reports whether `ffmpeg`, `ffprobe` and whisper.cpp are installed — with the
resolved path of each — then offers to install whatever is missing.

```bash
vno setup
vno setup --check         # report only, never offer to install
vno setup --local         # development only: install beside this vno checkout instead of your home directory
vno setup --whisper-model small   # fetch just this whisper model instead of the defaults
vno setup --list-models   # print the model inventory and exit; installs nothing
vno setup --remove-model  # pick installed models to delete and reclaim the space
vno setup --whisper       # pick any number of whisper models from a checklist (tiny…large-v3-turbo)
vno setup --llama         # optional: install llama.cpp (brew/winget), then pick model(s) from a curated checklist
vno setup --speakers      # optional: install sherpa-onnx for speaker labels (plain `vno setup` asks first)
vno setup --llama --summary-model qwen3.5-2b    # ...and fetch a specific catalog model, no prompts
```

| Flag | Effect |
| --- | --- |
| `--check` | Print the status and stop. Installs and downloads nothing |
| `--global` | Install under your home directory without asking, and **move** anything installed in the local folder there first (see [Moving between local and global](#moving-between-local-and-global)). Global is the default anyway: whisper.cpp goes in `~/.whisper-cpp` (`%LOCALAPPDATA%\whisper-cpp` on Windows), speaker labels in `~/.sherpa-onnx`, summarization models in `~/.llama-cpp/models`. See [where it's stored](installation.md#where-its-stored) |
| `--local` | **Development only.** Move a global install here, and install everything this run installs beside this copy of vno, in `whisper-cpp/`, `sherpa-onnx/` and `llama-cpp/` folders, and print a warning saying so. Under a `bun install -g`, that folder belongs to the package manager, and an update can remove it. Never offered interactively |
| `--whisper-model <name>` | Fetch just this whisper (transcription) model instead of the default set (`small` + `turbo`). Summarization models use `--summary-model`; speaker-label models come with `--speakers`. The old `--model` spelling still works, with a deprecation notice |
| `--whisper` | Pick any number of whisper.cpp models to install from a checklist (`tiny`, `base`, `small`, `medium`, `large-v3`, `large-v3-turbo`), showing which are already installed |
| `--list-models` | Print the model inventory (whisper **and** summarization) and exit |
| `--remove-model [name]` | Delete installed models to reclaim disk space. **Bare**, opens a picker over everything installed; with a name, targets that one. Always confirmed, defaulting to *no* |
| `--llama` | Install llama.cpp for transcript summarization (optional) via `brew`/`winget`, then offer a curated, tiered checklist of small "edge" models to download. Re-run any time |
| `--summary-model <name>` | Fetch this one summarization model non-interactively, skipping the checklist. A catalog alias (e.g. `qwen3.5-2b`) is downloaded and checksum-verified; a name already in your models folder is just confirmed, never re-downloaded. If llama.cpp isn't installed yet, pass `--llama` alongside it (`--summary-model` alone won't install the binary — it tells you to add `--llama` instead) |

`--remove-model` only ever deletes model files sitting inside vno's own
local/global `models/` folders (whisper's or llama's). One found through
Homebrew's share directory or a `WHISPER_MODEL_PATH` / `VNO_LLAMA_MODEL_PATH`
override belongs to whatever put it there — those are listed by
`--list-models` but never offered for deletion. It needs a terminal to
confirm in, so it refuses in a pipe or CI rather than deleting unprompted. If
the model you delete is the one `summaryModel` names, that setting is
cleared; if it's the one `defaultModel` names, you're told the next
transcribe will offer to download it again.

Plain `vno setup` (neither flag passed) still asks — once, and only if
llama.cpp isn't installed yet — whether to set it up, right after the
ffmpeg/whisper.cpp flow: "Set up llama.cpp for optional transcript
summarization?". Say no (or press Esc) and nothing installs; vno asks again
next time you run `vno setup` with llama.cpp still missing. A non-interactive
run (a pipe, CI) skips the question entirely rather than hanging on it. See
[Summarization](summarization.md).

### Moving between local and global

`vno setup --global` and `vno setup --local` don't just choose where new
things go. They first move whatever the *other* folder holds: whisper.cpp,
summarization models and the speaker-label install, binaries and models
alike. Then they rewrite every path vno recorded about them. That means each
`vno-install.json`, and `llamaCliPath` in `~/.vno/config.json` when it
pointed into the folder that moved.

Before moving, it lists each install with its size and asks **"Move them?"**,
defaulting to yes since the flag already asked for it. It also tells you when
the move is to another drive, which makes it a full copy. In a pipe or CI it
moves without asking.

A **plain `vno setup`** never moves anything by itself. If it finds anything
in the local folder, which is meant for development only, it lists it with
sizes and asks whether to move it to the global folder, defaulting to *no*.
In a pipe or CI it prints `Run vno setup --global to move it` instead.

- **Already there?** A binary already in the destination wins, and the extra
  copy is deleted. A model already there at the same size is the same model,
  so the extra copy is deleted too.
- **A clash** (a model with the same name but a different size) is left
  where it is and reported. One of the two is probably a broken download, and
  vno won't guess which one to delete.
- **Nothing is lost on a failure.** Each file moves separately. A locked file
  (vno transcribing in another window, say) is reported and the rest still
  move. Run the command again once it's free.
- **Across drives** (`D:\` checkout, `C:\` home) a move is a copy and then a
  delete, so a multi-gigabyte model set takes a while.

If whisper.cpp isn't installed and neither `--local` nor `--global` was
passed, vno asks: install it (globally), or **point at one
you already have** — a path to the binary itself, or to a folder containing
it (searched for `whisper-cpp`, `whisper-cli` or `whisper-cli.exe`). Pointing
at an existing install never copies anything; the path is recorded in
`vno-install.json` and used from wherever it is. You're also asked whether that
build has GPU acceleration, since vno has no way to know without you telling
it — "yes, or not sure" tries it and falls back to the CPU automatically if
it fails.

ffmpeg installs through whatever package manager you already have on the
machine, first match wins:

| Platform | Tried in this order |
| --- | --- |
| Windows | winget → Chocolatey → Scoop |
| macOS | Homebrew → MacPorts |
| Linux | apt → dnf → yum → pacman → zypper → apk → Homebrew |

whisper.cpp installs per-platform, not through a package manager (except on
macOS, where Homebrew *is* the install): Homebrew on macOS; on Windows, a
release zip with a CUDA build matched to your driver's supported CUDA
runtime if you have an NVIDIA GPU, a BLAS-accelerated CPU build otherwise; on
Linux, a prebuilt CPU binary, or a `cmake` source build if you have an
NVIDIA GPU (there's no prebuilt Linux CUDA asset). See [Installing
whisper.cpp](transcription.md#installing-whispercpp) for exactly what that
does and where things land.

```
  ✓ whisper.cpp  D:\code\voice-note-organizer\whisper-cpp\bin\whisper-cli.exe
  ✓ accel        NVIDIA GeForce RTX 3060 Laptop GPU in use
```

Because whisper.cpp's accelerator backend (CUDA/Metal/CPU) is fixed by
which binary got installed, checking it costs nothing and happens on every
`vno setup`, not just the first — unlike the old torch probe, there's no slow
path to gate behind `--check`. Re-run `vno setup` after adding a GPU (or
changing drivers) to pick up a better backend.

**Windows only, for now:** `vno setup` also reports and offers to register
`vno://` as a URL protocol handler — the same mechanism a `msteams://` or
`zoommtg://` link uses, so a browser (in particular, the [PWA's offline
page](ui.md#installing-as-an-app)) can trigger the OS's native "Open vno?"
prompt and have that launch `vno v` for you, instead of you switching to a
terminal. It's a per-user registry key (`HKCU\Software\Classes\vno`, no
admin needed) pointing at this exact install's `node` and `bin/vno.js`
paths; `vno setup` re-offers it as an update if a later reinstall moves
those paths. macOS and Linux don't have this yet — they need an actual
app bundle / `.desktop` file respectively rather than a registry key, so
their offline page just tells you to run `vno v` yourself.

**Nothing is installed without you confirming it.** You always see what's
about to happen first, and can choose to do it yourself instead. Where a
system package manager needs root, the command is prefixed with `sudo` — so
you may be asked for your password; on Windows you may get a UAC prompt. In a
non-interactive shell (a pipe, CI) vno prints the command and stops rather than
asking a question nobody can answer.

Afterwards vno re-reads your `PATH` — from the registry on Windows, and by
adding the usual install directories elsewhere — so a freshly installed
ffmpeg is usable in the same run instead of after a terminal restart. If it
still isn't visible, vno says so rather than pretending it worked. (whisper.cpp
itself is vendored under `whisper-cpp/bin/`, not put on `PATH`, so this
doesn't apply to it.)

If it finds leftover model files from the old Python whisper install
(`~/.cache/whisper/*.pt` — often several gigabytes), it reports them and asks
before deleting; whisper.cpp can't use them, so there's no reason to keep them.

**This check runs by itself.** `vno transcribe`, `vno cleanup`'s duration scan,
and an import that auto-translates all run it before starting work, so a
missing tool surfaces as an install offer instead of a failure part-way
through. When everything is present the check is silent and instant — it's a
`PATH` lookup, not a program launch.

The browser UI can't install anything (it's a web page), so it shows the same
information and points you back at `vno setup`.

---

## `vno explore`

Opens the folder your recordings live in, in the machine's own file manager —
Explorer on Windows, Finder on macOS, whatever `xdg-open` picks on Linux.

```bash
vno explore                   # open the target folder
vno explore 250810_1328       # open the folder that recording lives in
vno open 250810_1328.mp3      # same thing
```

| Argument | Effect |
| --- | --- |
| `[file]` | Open this recording's containing folder instead of the target folder. Resolved like `-f` elsewhere: absolute path, path relative to the target, a bare filename with or without its extension, or a unique substring |

The path is printed before the window opens, so you still have something to
copy if your desktop has no file manager to hand. Naming a file that matches
nothing — or matches several recordings — prints the same explanation
`transcribe -f` and `cleanup -f` do, and exits non-zero without opening
anything.

`vno explore <file>` opens the containing folder rather than highlighting the
file itself — selecting a specific item depends on the file manager building
shell context info for it, which a broken or unreachable third-party shell
extension (cloud-sync tools are common offenders) can make fail silently on
some machines, so it's dropped in favor of something that always works.

The browser UI has the same thing on its **Explore** button, plus a `⧉` on each
device group and *Open file location* on each take.

---

## `vno config`

Prints the path to the config file (`~/.vno/config.json`). See
[Configuration](configuration.md) for what's in it.

---

## Package scripts

Every command is also a package script, for running without linking:

```bash
bun run import
bun run transcribe --file 250810_1328
bun run cleanup --dry-run
bun run visualize --port 9477
bun run explore 250810_1328
bun run setting
bun run setup
bun run config
```

Flags pass straight through — unlike npm, Bun needs no `--` separator.

There's also `bun run typecheck`, which runs `tsc --noEmit` over the three
projects (the CLI/server, the browser modules, and the service worker). It
compiles nothing: Bun runs the TypeScript directly, so this is a check, not a
build.

---

[← Back to the docs index](README.md) · [The browser UI](ui.md) · [Configuration](configuration.md)
