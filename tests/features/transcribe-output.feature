Feature: Transcribing one file with -o
  `vno t <file> -o <path>` writes the transcript to <path>, or prints it
  with `-o -`. Scripts chain these runs with `&&`, so the exit code must be
  0 whenever the transcript was written.

  Code: src/cli/transcribe.ts (runTranscribeDirect, transcribeMany) and the
  `outputPath` option of transcribeFile in src/lib/whisper/whisper.ts.

  How to run: needs ffmpeg and whisper.cpp with the `small` model
  (`vno setup --check`). Work in a scratch folder, never in a real
  recordings folder. A 4-second tone is enough, since whisper only has to
  write a valid .vtt:

    ffmpeg -loglevel error -f lavfi -i "sine=frequency=440:duration=4" -ar 16000 -ac 1 clip.wav

  Run each scenario from a clean folder holding only clip.wav, and pass
  `-m small --no-open --no-diarize` so a run takes seconds.

  Background:
    Given a scratch folder holding only "clip.wav"

  # Regression: 0.9.1 and earlier wrote clip.vtt, then moved it onto itself
  # and exited 1 with "Source and destination must not be the same", which
  # stopped `vno t a -o a.vtt && vno t b -o b.vtt` after the first file.
  Scenario: -o names the same path the transcript gets without -o
    When I run "vno t clip.wav -o clip.vtt"
    Then the exit code is 0
    And "clip.vtt" is a WebVTT file
    And the output ends with "Saved -> <scratch>/clip.vtt"
    And the output does not contain "Source and destination"

  Scenario: -o names the same path in a different letter case
    # Matters on macOS and Windows, where file names ignore case.
    When I run "vno t clip.wav -o CLIP.vtt"
    Then the exit code is 0
    And the folder holds exactly one .vtt file

  Scenario: -o names another folder that does not exist yet
    When I run "vno t clip.wav -o out/nested/other.vtt"
    Then the exit code is 0
    And "out/nested/other.vtt" is a WebVTT file
    And there is no "clip.vtt" beside the recording

  # Regression: before the fix, an existing clip.vtt was overwritten by the
  # new transcript and then moved to the -o path, so the original was lost.
  Scenario: A transcript already beside the recording is left alone
    Given "clip.vtt" contains "ORIGINAL SIDECAR"
    When I run "vno t clip.wav -o out/other.vtt"
    Then the exit code is 0
    And "clip.vtt" still contains exactly "ORIGINAL SIDECAR"
    And "out/other.vtt" is a WebVTT file

  Scenario: -o overwrites an existing file at the destination
    Given "out/other.vtt" contains "OLD"
    When I run "vno t clip.wav -o out/other.vtt"
    Then the exit code is 0
    And "out/other.vtt" is a WebVTT file

  Scenario: -o - prints the transcript and leaves no file behind
    When I run "vno t clip.wav -o -" with stderr discarded
    Then the exit code is 0
    And stdout starts with "WEBVTT"
    And stdout contains no progress lines
    And there is no "clip.vtt" beside the recording
    And no "vno-out-*" folder is left in the system temp folder

  Scenario: -o - does not touch a transcript already beside the recording
    Given "clip.vtt" contains "ORIGINAL SIDECAR"
    When I run "vno t clip.wav -o -" with stderr discarded
    Then the exit code is 0
    And "clip.vtt" still contains exactly "ORIGINAL SIDECAR"

  Scenario: Without -o the transcript goes beside the recording
    When I run "vno t clip.wav"
    Then the exit code is 0
    And "clip.vtt" is a WebVTT file

  Scenario: Chained runs all complete
    Given a second recording "clip2.wav"
    When I run "vno t clip.wav -o clip.vtt && vno t clip2.wav -o clip2.vtt"
    Then the exit code is 0
    And "clip.vtt" and "clip2.vtt" are both WebVTT files

  Scenario: A missing input file fails without writing anything
    When I run "vno t missing.wav -o missing.vtt"
    Then the exit code is not 0
    And stderr contains "File not found"
    And no "missing.vtt" is created
