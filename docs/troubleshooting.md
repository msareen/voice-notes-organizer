# Troubleshooting

## `whisper.cpp` or `ffmpeg` isn't found

```
ffmpeg and whisper.cpp aren't on your PATH, and transcribing needs them.
```

Run:

```bash
vno setup
```

It reports which of `ffmpeg`, `ffprobe` and `whisper.cpp` are missing and
offers to install them — ffmpeg with your machine's package manager,
whisper.cpp per-platform (Homebrew on macOS; a CUDA-matched or BLAS-CPU
release zip on Windows; a prebuilt CPU binary, or a `cmake` source build if
you have an NVIDIA GPU, on Linux; see [Installing
whisper.cpp](transcription.md#installing-whispercpp)). The commands it offers
are in the [CLI reference](cli-reference.md#vno-setup) if you'd rather run
them yourself. You don't have to remember to run it — `vno transcribe`, `vno
cleanup` and auto-translating imports all run the same check first.

## `vno setup` installed it, but vno still can't find it

Check what vno itself resolves, and where:

```bash
vno setup --check
```

whisper.cpp is vendored into `whisper-cpp/bin/` (local or global, see
[Installing whisper.cpp](transcription.md#installing-whispercpp)) rather than
put on your system `PATH`, so a new terminal shouldn't be necessary — but if
`vno setup --check` still shows it missing right after a successful install,
something wrote the binary somewhere unexpected. The install log `vno setup`
printed says exactly where it put it; check `vno-install.json` in that
`whisper-cpp/` folder for the recorded path.

**On Windows**, every `.dll` the release zip shipped has to stay beside
`whisper-cli.exe` — if you moved or copied just the `.exe` out of
`whisper-cpp/bin/`, it won't start. Re-run `vno setup` to re-extract the zip
cleanly rather than patching the folder by hand.

## A model isn't found

```
The "small" model isn't installed. Run `vno setup --whisper-model small` to download it.
```

Models live in `whisper-cpp/models/` as `ggml-<name>.bin` files. Run
`vno setup --list-models` to see what's present, where, and whether each one
validates (size and header check) — a file that fails validation is treated
as absent and gets deleted and re-downloaded on the next `vno setup`. Point
`WHISPER_MODEL_PATH` at a file or directory to use a model from somewhere
else entirely (a shared network location, one you downloaded by hand).

## Durations show as `?`

That's `ffprobe` (part of ffmpeg) missing. Run `vno setup`.

Duration reading fails **quietly** by design, so a missing ffprobe never blocks
import or playback: the picker and the UI show `?`, and the takes list has no
`LEN` chip. The one place it isn't quiet is `vno cleanup`'s short-recording
scan, which would otherwise report "nothing is short" when the truth is "I
can't measure anything" — that stops and offers the install instead.

## No volumes are detected

- The recorder must be in **USB mass-storage / file-transfer mode**, not
  charging-only or MTP. Check it appears in Explorer / Finder first.
- **Internal drives are excluded on purpose.** Detection only accepts USB, SD,
  MMC and FireWire buses (plus mapped network drives on Windows), and never the
  system disk. See [Import & sync](import-and-sync.md#what-counts-as-a-volume).
- **Linux:** only `/media/<user>`, `/media` and `/run/media/<user>` are
  scanned. `/mnt` is deliberately skipped.
- Anything the detector won't see can be added by hand as a
  [`sources`](configuration.md#sources) entry — it's then imported on every run
  without prompting.

## A volume imports silently / stopped asking me

That's [`knownMounts`](configuration.md#knownmounts) doing its job — you
answered once and it remembered. To change your mind, edit that section of
`~/.vno/config.json`, or run `vno setting` → *forget all remembered volume
choices*.

## Import copied the wrong files, or far too many

You're syncing the whole volume rather than the recorder's audio folder. Pin a
subfolder: the CLI prompt offers a folder browser, and the UI's import dialog
has a **Subfolder** button per volume. See
[Pinning a subfolder](import-and-sync.md#pinning-a-subfolder).

## A Samsung recording won't play or transcribe

Samsung's Voice Recorder writes the sample index (`moov`) at the **end** of the
file, so a copy or cloud sync that was interrupted leaves the audio (`mdat`)
complete but the index cut off mid-table. The file looks normal and even reports
the right duration — that's read from the movie header, which survives — but
nothing can decode it: not VLC, not Windows Media Player, not ffmpeg. So playback
fails and `vno transcribe` produces nothing.

vno detects that shape (the recorder's vendor atoms plus an atom chain running
past the end of the file) and **rebuilds the recording in place**, keeping the
damaged file beside it as `<name>.original.m4a`. Nothing else changes: the
recording keeps its name, its transcript, and its place in the list.

- **It happens automatically**, the first time vno builds the note for that file
  — opening the UI is enough — or on a failed transcription, whichever comes
  first. There's nothing to run by hand.
- **The damaged file is kept, not deleted**, as `<name>.original.m4a`. Those are
  hidden from the takes list and every other command, so they can't turn into
  duplicate notes.
- **To get rid of the backups**, run `vno cleanup --originals`, or tick *Also
  list pre-repair originals* in the UI's Cleanup dialog and pick the ones to
  delete. They're worth keeping until you've played the repaired recording and
  are happy with it.
- **The recovered recording is re-encoded**, since the frame boundaries have to
  be recovered by decoding. One extra AAC generation on a voice memo is
  inaudible, and whisper downmixes to 16kHz mono anyway.
- **The repair is verified, not assumed**: the frame count it recovers is
  checked against the count the file recorded before it was cut, *before*
  anything is renamed. A shortfall is reported rather than passed off as a clean
  recovery, and a repair that can't be vouched for never replaces your file.

If the log says `mdat itself is truncated`, the audio really is incomplete —
the file was cut before the recording finished, and there's nothing to recover.
Re-copy it from the phone. If it says `no Samsung Voice Recorder markers found`,
the file is broken some other way and this repair deliberately doesn't touch it.

Already have a repaired recording and want the original back? Rename
`<name>.original.m4a` over it — but it's the damaged file, so it will simply be
repaired again the next time vno reads it.

## A recording shows no transcript, but the `.vtt` exists

Transcripts are matched **by filename stem**: `note.mp3` ↔ `note.vtt`. If you
renamed one and not the other, rename it back — or rename both to match.

Also check the sidecar is beside the audio, not in a subfolder.

## The transcript repeats the same sentence over and over

This is whisper hallucinating, not vno losing the audio. The model can fall
into a loop — most often across a stretch of silence — and produce fluent,
confident, entirely invented text. It exits successfully and the `.vtt` is
well-formed, so nothing warns you except reading it.

It is much worse on some machines than others. The same recording can be clean
on a Windows/CUDA box and a wall of repeats on Apple Silicon, so "it works on
my other computer" doesn't mean the file is fine.

**vno checks for this by default.** [`decode.mode`](configuration.md#decode) is
`"adaptive"`, which transcribes normally, reads the result back, and retries on
safer settings if it spots a loop. If you're seeing repeats anyway:

- **Check which mode you're on** — `vno setting` → *Transcription quality*. If
  it's `auto`, nothing is checking; switch it to `adaptive`.
- **Watch the run.** Adaptive prints what it flagged and which retry it settled
  on. If it says the result *still* looks hallucinated after every rung, the
  ladder couldn't fix it and the steps below are worth trying by hand.
- **Find the one flag your machine needs.** Switch to `manual` and try these,
  one at a time:
  - **Carry context between windows → Off.** The biggest single lever. A loop
    that starts in one 30-second window can no longer feed itself into the next.
  - **Flash attention → Off.** On by default in whisper.cpp, and its Metal
    implementation is the usual suspect for output that's broken only on a Mac.
    Costs speed and nothing else.
  - **Speech detection (VAD) → On.** Keeps silence away from the decoder, which
    is where invented text comes from. Needs `vno setup` to have fetched its
    model.
- **Try a different model.** `vno t <file> -m large-v3` — `large-v3-turbo` is a
  distillation with a much smaller decoder, and escaping a loop is exactly the
  kind of thing that gets distilled away.
- **Compare against the old behaviour** with `vno t <file> --decode auto`, which
  is one plain pass with no checking, to confirm what's actually changing.

A genuinely repetitive recording — someone really did say the same thing six
times — can't be fixed by any of this, and vno will tell you it kept the best
attempt rather than pretending it succeeded. Phrases people repeat normally
("thank you", "yeah", "mm-hmm") are held to a much higher bar before they count
as a loop, so an ordinary end-of-call goodbye won't trigger any of this.

## The browser page won't open, or says "Invalid session token"

The session token (inlined into the page URL) is persisted in
`~/.vno/session-token` and reused across runs — a stable URL, so a
bookmarked one (or an installed PWA shortcut) keeps working:

- **The port is fixed** — `9477` unless you've changed it. If something else
  is already bound to it, `vno v` checks whether that something is a `vno v`
  instance already running (same token) and, if so, just opens a browser tab
  to it instead of starting a second server. If it's genuinely something
  else, pick a free port with `--port` for one run, or change it for good in
  `vno setting` → *Viewer port* ([`port`](configuration.md#port)).
- If a token still shows as invalid, the token file may have been deleted or
  corrupted between runs — reload the page vno just printed rather than an
  old bookmark.
- If no browser opens, the URL is in the terminal — paste it manually.
- `--no-open` starts the server without launching a browser at all.

## "Port is already in use" — but nothing is using it (Windows)

If `vno v` reports the port as taken and `netstat`/`Get-NetTCPConnection`
shows nothing listening on it — and trying the next port up fails the same
way — the port is probably inside a **reserved range**, not in use at all.
Windows hands whole TCP ranges to Hyper-V's dynamic port allocator (WSL2 and
Docker Desktop both pull it in), and a `bind()` inside one fails exactly like
a real conflict. List them with:

```powershell
netsh interface ipv4 show excludedportrange protocol=tcp
```

If the default falls inside a listed range, no amount of retrying will help —
pick a port outside every range and make it stick:

```bash
vno setting     # → Viewer port
```

Reserved ranges are reassigned on reboot, so a port that worked yesterday can
be swallowed today; picking one well away from the ephemeral range (say
`9477`) is the durable fix. Note that changing the port means an **already
installed PWA keeps pointing at the old one** — its `start_url` was baked in
at install time, so reinstall the app from the new URL.

## The CLI exits as soon as I close the tab

By design — the browser tab *is* the session. Reloads and second tabs are fine;
closing the last tab ends the CLI a few seconds later. A job already running
finishes first. Use **Quit** in the header to end it deliberately.

## A UI edit doesn't show up

There's no build step: `app.css`, `app.js` and every module under `assets/js/`
are read from disk per request, so a **browser reload** is enough. If it's
still stale, hard-reload (`Ctrl`/`Cmd`+`Shift`+`R`). Only changes to
`web/server/` or anything in `lib/` need a restart.

## "Transcript changed on disk — reload and try again"

The `.vtt` changed underneath the editor (usually a re-transcribe finished
while it was open). The save is refused rather than clobbering the newer file.
Reload the page and redo the edit.

## Transcription is unbearably slow

Expected on CPU, though whisper.cpp is several times faster than the old
Python implementation on the same hardware — see [Choosing a
model](transcription.md#choosing-a-model). Drop to `small` or `base`, or leave
a batch running overnight. The first run of any model also downloads it
(hundreds of MB to ~1.6 GB), which looks like a hang.

If your machine has an NVIDIA GPU or is a Mac, check vno knows about it:
`vno setup` installs a build matched to it (CUDA on NVIDIA, Metal
automatically on Apple silicon) and offers to use it, which is several times
faster. AMD and Intel GPUs on Windows/Linux aren't accelerated — whisper.cpp
ships no Vulkan build — so those fall back to a BLAS-accelerated CPU build,
still faster than plain CPU but not GPU-fast. See [GPU
acceleration](transcription.md#gpu-acceleration).

## `vno` isn't a recognised command

Your shell hasn't picked up Bun's global bin folder, or the install didn't take.
Restart the shell first, then check the package is actually there:

```bash
bun pm ls -g               # should list @msareen/voice-notes-organizer
```

Bun's global bin is `~/.bun/bin` (`%USERPROFILE%\.bun\bin` on Windows) and has
to be on your `PATH` — Bun's own installer adds it, but a shell that predates
the install won't have it. Either way you can skip the global bin entirely:

```bash
bunx @msareen/voice-notes-organizer <command>
```

Working from a clone (`bun link`)? Same checks apply, and you can always run it
in place with `bun bin/vno.ts <command>`.

## The config file is broken

If `~/.vno/config.json` can't be parsed, `vno` backs it up to
`config.json.bak-<timestamp>` and writes a fresh default rather than crashing.
Your `knownMounts` and `sources` are in the backup if you want them back.

---

Still stuck? [Open an issue](https://github.com/msareen/voice-notes-organizer/issues)
with the command you ran and the full output.

---

[← Back to the docs index](README.md) · [Transcription](transcription.md) · [Configuration](configuration.md)
