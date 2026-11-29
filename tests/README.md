# Behaviour scenarios

vno has no automated test runner. Instead, `features/` holds Gherkin
scenarios that describe how a command must behave, including the edge
cases that have broken before. An agent or a contributor goes through the
relevant ones by hand after changing the code they cover.

Each `.feature` file says:

- which code it covers,
- what has to be installed,
- how to set up a scratch folder.

Run the scenarios there, never against real recordings. A scenario marked
as a regression describes a bug that shipped, so keep it even if it looks
obvious.

When you fix a bug or add a flag, add or update a scenario here in the
same change. Write steps as commands and checks someone can run, not as
step-definition code.

| File | Covers |
| --- | --- |
| [features/transcribe-output.feature](features/transcribe-output.feature) | `vno t <file> -o <path>` and `-o -` |

`tests/` is not in `files` in package.json, so it isn't published to npm.
