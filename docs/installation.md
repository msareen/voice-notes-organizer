# Installation

The [main README](../README.md#getting-started) has the four steps most people
need. This page is the long version: what has to be on the machine already,
other ways to run the CLI, and how to install the dependencies by hand if you'd
rather not let `vno setup` do it.

## What you need first

- **[Bun](https://bun.sh) 1.2+** to run the CLI. Everything else `vno setup`
  can install for you. vno ships as TypeScript that Bun executes directly —
  there is no build output, and Node can't run it.
- **ffmpeg** on your `PATH` — whisper.cpp needs it to decode audio into the
  16kHz mono WAV it accepts, and `vno cleanup` uses `ffprobe` (shipped with
  ffmpeg) to measure durations.
- On Linux, building whisper.cpp from source needs `cmake`, `git` and a C++
  compiler already on the machine — `vno setup` tells you the exact command if
  any are missing.

No Python and no PyTorch, on any platform. Transcription is a single
self-contained binary.

## Installing the CLI

```bash
bun install -g @msareen/voice-notes-organizer
```

That puts `vno` on your `PATH`. To try it without installing anything:

```bash
bunx @msareen/voice-notes-organizer          # same as `vno`
bunx @msareen/voice-notes-organizer v        # ...or any other command
```

To update later:

```bash
bun update -g @msareen/voice-notes-organizer
```

To remove it:

```bash
bun remove -g @msareen/voice-notes-organizer
```

> **Coming from a 0.x install?** Those were installed with npm and run under
> Node. Remove the old one first (`npm uninstall -g
> @msareen/voice-notes-organizer`), then install as above — your recordings,
> transcripts and `~/.vno` settings are untouched by either step. Re-run `vno
> setup` afterwards on Windows so the `vno://` handler points at the new
> install.

That leaves `~/.vno` (your config, and the record of what you've deleted) and
your recordings alone — uninstalling the tool never touches either. Delete
`~/.vno` yourself if you want it gone too.

## Installing ffmpeg and whisper.cpp

```bash
vno setup
```

Checks `ffmpeg`/`ffprobe` and whisper.cpp, then offers to install whatever is
missing — ffmpeg through whatever package manager you already have, whisper.cpp
as a per-platform prebuilt binary (or a source build on Linux with an NVIDIA
GPU). It then fetches the default model set (`small` + `turbo`).

**Nothing is installed without you confirming it**, and you don't have to
remember to run it: `vno transcribe`, `vno cleanup`'s duration scan and an
import that auto-translates all run the same check first, and offer the same
install. `vno setup --check` reports and installs nothing.

📖 [**Full `vno setup` reference →**](cli-reference.md#vno-setup) — every flag,
where things land, and how the GPU backend is chosen.
[Installing whisper.cpp](transcription.md#installing-whispercpp) covers the
per-platform detail.

## Optional: speaker labels

`vno setup --speakers` (or answering yes when plain `vno setup` asks) installs
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)'s speaker diarization
next to whisper.cpp, in the same local or global location. It downloads a
prebuilt CPU binary (Windows x64/arm64, macOS, Linux x64/arm64) and two small
models, about 80MB in total, and checks each download against a pinned
SHA-256. Unpacking uses the system `tar`, which ships with Windows 10+,
macOS and Linux.

Without it, transcription works exactly the same, just without `Speaker N`
labels. To remove it, delete the `sherpa-onnx` folder. See [Speaker
labels](transcription.md#speaker-labels).

### What gets downloaded

vno runs sherpa-onnx as a separate program, the same way it runs whisper.cpp:
there's no npm package or native addon. Setup downloads three things, all
from the [k2-fsa/sherpa-onnx GitHub
releases](https://github.com/k2-fsa/sherpa-onnx/releases). Each one is fixed
to an exact version and SHA-256 in `src/lib/webSources/sherpaModels.ts`:

| Piece | What it does | Source |
| --- | --- | --- |
| sherpa-onnx `v2.0.3` CPU build, without TTS | The `sherpa-onnx-offline-speaker-diarization` program, with ONNX Runtime included as a shared library | `releases/download/v2.0.3/sherpa-onnx-v2.0.3-<platform>-….tar.bz2` |
| pyannote segmentation 3.0 (`model.int8.onnx`) | Finds *where* someone is speaking | `releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2` |
| NVIDIA NeMo TitaNet small (`nemo_en_titanet_small.onnx`, ~40MB) | Works out *who* each stretch of speech is, from a voiceprint | `releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx` |

The archive for each platform:

| Platform | Archive |
| --- | --- |
| Windows x64 / arm64 | `…-win-x64-shared-MT-Release-no-tts` / `…-win-arm64-shared-MT-Release-no-tts` |
| macOS (Intel and Apple Silicon) | `…-osx-universal2-shared-no-tts` |
| Linux x64 | `…-linux-x64-shared-no-tts` |
| Linux arm64 | `…-linux-aarch64-shared-cpu` |

On Windows it's the `MT` build (static C runtime), so it doesn't need the
Visual C++ redistributable. The pyannote archive holds both a full and an int8
model. vno keeps only the int8 one, plus its `LICENSE`. "recongition" is
misspelled that way in the upstream release tag.

Nothing is fetched while transcribing. Once setup has finished, speaker
labelling runs fully offline. Downloads go to a temporary `vno-sherpa-*`
folder and are deleted afterwards. If a checksum doesn't match, the file is
thrown away and nothing is installed.

### Where it's stored

sherpa-onnx goes in the same place as whisper.cpp:

| Mode | Folder |
| --- | --- |
| Global *(default)* | `~/.sherpa-onnx` (`%LOCALAPPDATA%\sherpa-onnx` on Windows) |
| Local *(`vno setup --local`, development only)* | `sherpa-onnx/` beside this copy of vno. In a repo checkout that's the repo root, where the folder is gitignored |

Local is never offered as a choice, and setup prints a warning when
`--local` is used. A plain `vno setup` that finds a local install offers to
move it to the global folder (default *no*). `vno setup --global` moves it
after one confirmation, and `--local` moves it back. Each command rewrites every recorded
path as it goes. See [Moving between local and
global](cli-reference.md#moving-between-local-and-global). Under a `bun install -g`, "beside vno" means inside the
package manager's own folder, which an update can replace.

Inside that folder:

```
sherpa-onnx/
  vno-install.json                         # version, platform and the exact paths below
  bin/
    sherpa-onnx-v2.0.3-<platform>-…/       # the release archive, unpacked as published
      bin/sherpa-onnx-offline-speaker-diarization(.exe)
      bin/onnxruntime.dll …                # (.so / .dylib under lib/ elsewhere)
  models/
    pyannote-segmentation-3-0/
      model.int8.onnx
      LICENSE
    nemo_en_titanet_small.onnx
```

The archive is unpacked whole, so `bin/` also holds sherpa-onnx's other tools
(`sherpa-onnx-vad`, `sherpa-onnx-offline`, …). vno only runs the diarization
one, at the path recorded in `vno-install.json`. vno looks in the local folder
first, then the global one, and looks for each of the three pieces
separately. So a global binary with local models still works.

## Installing the dependencies yourself

Prefer to skip `vno setup` and do it by hand:

| OS | ffmpeg | whisper.cpp |
| --- | --- | --- |
| macOS | `brew install ffmpeg` | `brew install whisper-cpp` |
| Windows | `winget install --id Gyan.FFmpeg -e` | download a [release zip](https://github.com/ggml-org/whisper.cpp/releases) |
| Linux (Debian/Ubuntu) | `sudo apt install ffmpeg` | `git clone` + `cmake` build — see [Transcription](transcription.md#installing-whispercpp) |

Verify with `ffmpeg -version`, `ffprobe -version` and `vno setup --check`.

If you install whisper.cpp somewhere yourself, `vno setup` can be pointed at
it rather than installing a second copy — choose **"I already have it
installed"** when it asks, and give it the path. Nothing is copied.

---

[← Back to the docs index](README.md) · [Transcription](transcription.md) · [Troubleshooting](troubleshooting.md)
