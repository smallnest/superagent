<!-- reviewed-through: 969e797 (2026-11-15) -->
# Lessons from this repository's work

superagent is a small repository where agents write most of the code. Most of
what goes wrong here has already gone wrong once: a setting shipped but read
nowhere, a note written after the worker that needed it started, a doc line that
claimed a test nobody ran. This file keeps those occasions as rules — the rule,
why it holds, and the commit, test or run that showed it.

Read this before changing code. Add to it before you finish.

## How to use this file

- A lesson is a rule someone can follow, then the thing that taught it. The
  evidence keeps the rule from drifting into general advice.
- `Seen N×` counts separate tasks. A rule seen three times moves into
  [AGENTS.md](AGENTS.md), so its check runs where the work already runs.
- Add a lesson when a task needed a second pass, a test went red for a reason no
  test named, or a commit or doc claimed more than was run. Not general advice.
- Every task ends with a new lesson, a raised `Seen`, or `No new lesson: <reason>`.
- Keep this file under about 220 lines: delete a rule that no longer holds,
  merge the ones that say the same thing, cut a story to its sentence.
- When you review a stretch of commits, move the `reviewed-through:` marker at
  the top to the last commit you read.

## Read what you were given

**A setting is wired and proven before it ships.**
- `01cdaf7`: `executor.maxWorkers` sat in the schema unused; the fix added a queue and a test (`tests/poll.test.ts`) proving a second ticket waits until the first ends.
- A settings test that parses the number proves the parser, not the limit.
- Seen 1× (2026-11-09).

**One setting has one schema.**
- `src/settings.ts` defaulted `maxWorkers` to 1 while an unused copy in `src/core/policy.ts` defaulted to 3 (plus unused `limits.ts`/`admission.ts`, deleted 2026-11-17). Delete dead copies in the same commit.
- Seen 2× (2026-11-17).

**A test that is documented is the test that ran.**
- `08ba7ca` claimed "the Feishu path was tested from Feishu" for a single live run (`9dff1d1` fixed it). Name the exact run, account, and date — or say "not tested".
- Seen 1× (2026-11-08).

**External ids and event keys are read from the CLI or the API, never guessed.**
- `6692d0d`/`8130f82`/`ec6afe5`: guessed Feishu keys/bot ids pass unit tests and fail live; `superagent setup` reads them from `gh` and `lark-cli`.
- Seen 1× (2026-11-08).

**A second forge is a second event shape, not a rename of the first.**
- 2026-11-17: GitLab `/todos` includes the note, author, and iid in one call while GitHub notifications need a second call; review heads also differ (`refs/merge-requests/<iid>/head` vs `pull/<n>/head`).
- Seen 1× (2026-11-17).

**One rule with two homes is enforced by the schema, not the docs.**
- 2026-11-17: one installation serves one forge (`github.enabled` and `gitlab.enabled` cannot both be true); enforce in `SettingsSchema`, not only README.
- Seen 1× (2026-11-17).

**A schema default cannot be told from a value the operator wrote.**
- 2026-11-17: `gitlab.host` defaulted to `gitlab.com`, masking self-managed origins in `setup gitlab`; treat the schema default as unset until overridden.
- Seen 1× (2026-11-17).

## Order of what runs

**Anything the work must read is in place before the call that starts it.**
- `01cdaf7`: `Tickets.restart` wrote the recovery note after dispatch so the worker missed it; attach inputs before dispatch.
- Seen 1× (2026-11-09).

**Pass an optional argument where the decision is made, not after a spread.**
- `a9ed1d7`: `site` landed after an optional spread and was lost when Feishu was off; build arguments in one place and test with the optional absent.
- Seen 1× (2026-11-09).

**A shared log is appended to; it is never read back and rewritten.**
- `01cdaf7`: rewriting the turn log lost concurrent entries; append one entry per turn.
- Seen 1× (2026-11-09).

**A library does not end the process that embeds it.**
- `01cdaf7`: `process.exit` inside `runLoop` broke VITEST; gate exit in one top-level place (`VITEST` check) owned by `bin/`.
- Seen 1× (2026-11-09).

**A restart continues the ticket; it does not make a new one.**
- `01cdaf7`: disk state is the truth; at startup `recover()` marks left-running assignments interrupted and restarts them through the Engine.
- Seen 1× (2026-11-09).

**A reply is posted once, in this process or the next.**
- 2026-11-17: `drain()`/`send()` without `outbox:<id>` state re-posted a GitLab note twice 18 s apart; `send()` now withdraws on success and persists `outbox:<id>`.
- Seen 2× (2026-11-17).

**A stand-in proves the shape; a live account proves the rounds.**
- 2026-11-17: fake `glab` tests passed while live `poll --once` still double-posted and left a turn half-run.
- 2026-11-22: `twitter.test.ts` passed against bare arrays/objects, whereas live `opencli twitter whoami/search -f json` wraps payloads in `{"ok":true,"data":...}`. Test the exact live CLI shape too.
- Seen 2× (2026-11-17, 2026-11-22).

**A one-round process finishes what it started.**
- 2026-11-17: `poll --once` with `finish` awaits `executor.idle()`, delivers, and posts before exiting (live run merged MR !2 and posted both notes).
- Seen 1× (2026-11-17).

**A question the process exits before sending is never asked.**
- 2026-11-17: `workflow` DMs sent unawaited from `start` were killed on exit; executor tracks pending asks/answers and `idle()` awaits them.
- Seen 1× (2026-11-17).

**A recovery path goes through the same gate as a new start.**
- 2026-11-17: `recover()` bypassed `dispatch` and ran unapproved workflow tickets; route both through `dispatch`.
- Seen 1× (2026-11-17).

**The queue's own choice is a person's act, not a bot message.**
- 2026-11-17: a proposed issue authored by the agent's own account (`chaoyuepan`) was dropped as `bot`; `issueTrigger` marks non-bot authors human.
- Seen 1× (2026-11-17).

**A queue follows the work's order, not the API's.**
- 2026-11-17: `[Phase 0]`-first picked newest `#2585` over its prerequisites `#2548`–`#2560`; sort open issues by ascending `iid`.
- Seen 1× (2026-11-17).

**A long-lived branch is not a per-ticket worktree.**
- 2026-11-17: `executor.worktree: false` runs in the checkout's own long-lived branch one issue at a time instead of splitting/merging per-ticket branches.
- Seen 1× (2026-11-17).

**A worktree's end takes its work out first.**
- 2026-11-19: `removeWorktree()` previously only ran on failed creation, keeping ended worktrees/branches while `log.md` lived only inside them. Cleanup now saves `worktree.patch`, pushes unpushed commits (keeping the worktree if push fails), and removes the rest (`tests/cleanup.test.ts`, `tests/poll.test.ts`).
- Seen 1× (2026-11-19).

**`--once --finish` drains async assessments before `executor.idle()`, and triaged implementations opt out of `readOnly`.**
- 2026-11-22: `assessor` runs asynchronously, so `--once --finish` needs `assessor.idle()` -> `decide()` -> initial `send()` before waiting on `executor.idle()`. Meanwhile `inferred` tickets default to `readOnly` unless `scope === 'triage_implement'` (`src/runner.ts`, `src/assessing.ts`, `tests/triage.test.ts`).
- Seen 1× (2026-11-22).

**Budget pruners stamp headers before trimming, and rule matching keeps numeric tokens.**
- 2026-11-22: Writing `<!-- reviewed-through: ... -->` after the `maxLines` loop added +2 lines past `maxLines: 40`, and filtering 1-char tokens in `tokenJaccard` conflated `rule 1` with `rule 2` (`src/lessons.ts`, `tests/lessons.test.ts`).
- Seen 1× (2026-11-22).

**Each source keeps its own poll clock, and CLI error readers parse stdout JSON and multi-line stderr.**
- 2026-11-22: `runner.ts` woke every 15 s for Feishu and polled Twitter on every round despite `twitter.pollSeconds: 300`, triggering HTTP 429; `commands.ts` ignored stdout JSON errors (`opencli`) and `feishu.ts` logged only single regex-matched stderr lines (`"error": {`), hiding both the 429 and a remote Feishu bus conflict (`online_instance_cnt=2`).
- Seen 1× (2026-11-22).

## Verification

**A test that starts a real agent is opt-in, and says what it costs.**
- `tests/agents.live.test.ts` runs only with `SUPERAGENT_LIVE=1`; changes needing a real CLI cite a live run in the commit body.
- Seen 1× (2026-11-08).

**Text cut for a person is tested with the strings that must survive.**
- `6990b3e`: `deliverable()` cuts at 200 chars while keeping decimals, filenames, and IDs (`zod 4.4.3`, `README.md`) whole.
- Seen 1× (2026-11-08).

**A prompt is a file in `prompts/`, and a test proves it reaches the agent.**
- `816a475`: standing rules live in `prompts/` (editable without rebuild, shipped in tarball); `tests/prompts.test.ts` verifies composed prompts carry them.
- Seen 1× (2026-11-08).

**A red in a full run is compared against the base before it is blamed on the change.**
- 2026-11-17: when a full run failed on `poll.test.ts` that passed alone, checking a clean base worktree (`969e797`) proved it predated the change.
- Seen 1× (2026-11-17).

**A test waits for the state it checks, not for a duration.**
- 2026-11-17: `poll.test.ts` slept 400/300 ms and flaked; it now polls for the start marker and log entry within a bounded deadline.
- Seen 1× (2026-11-17).

**A test's own deadline fits inside the test's timeout.**
- 2026-11-17: `pr-review.test.ts` polled 10 s inside vitest's 5 s default timeout; it now sets a 30 s test timeout.
- Seen 1× (2026-11-17).

## Packaging and releases

**Build at pack time, not at install time.**
- `c21c2af`: npm 11 refuses unapproved install scripts and `lib/` ships in the tarball (`prepack` builds `tsdown`). Verify releases by installing the tarball into an empty dir.
- Seen 1× (2026-11-08).

Publish checks moved to [AGENTS.md](AGENTS.md) (Publishing) after three occurrences.

## Open work these lessons name

- Live triage, Twitter, and post-outbox GitHub/Feishu rounds against real accounts (only GitLab ran live since the outbox change).
