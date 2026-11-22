# superagent

[中文文档](README.zh.md) · [Architecture](docs/always-on-architecture.md) · [Lessons](LESSONS.md) · [Agent Skill](SKILL.md)

**An autonomous, file-backed, always-on maintainer agent** that watches **GitHub Issues**, **GitLab Issues**, **Feishu chats**, and **Twitter/X**, triages bugs and feature requests like [`yetone/magpie`](https://github.com/yetone/magpie), replies with grounded codebase analysis, implements accepted work in isolated git worktrees, reports completion summaries, and self-evolves [`LESSONS.md`](LESSONS.md).

- **No web panel. No database.** All durable state lives as plain JSON and Markdown files under `stateDir` (`ls` and `cat` answer everything).
- **No vendor lock-in.** Execution and triage run on your choice of **Claude Code**, **Codex**, or **opencode** behind one `AgentRunner` contract.
- **Read-only triage, isolated implementation.** Incoming issues, chats, and tweets are investigated strictly read-only first; only approved changes execute in per-ticket git worktrees with credential-scoped CLI shims.
- **Self-evolving memory.** Every completed implementation can distill an actionable lesson into `LESSONS.md`, and periodic pruning deduplicates, archives stale singletons, enforces `maxLines`, and promotes `Seen 3×` rules into `AGENTS.md`.

---

## How the Maintenance Loop Works

```mermaid
flowchart LR
  S["Sources<br/>GitHub · GitLab · Feishu · Twitter/X"] --> I["Event Inbox & Dedup"]
  I --> G{"Policy & Gate"}
  G -- "Mention / Allowed" --> E["Executor (Git Worktree)"]
  G -- "Issue / Chat / Tweet" --> T["Read-Only Triage Agent<br/>(bug_report | feature_request | other)"]
  T -- "other" --> X["Silent Ignore"]
  T -- "decline / needs_info / duplicate" --> R1["Reply Analysis & Decision<br/>+ Auto Labels"]
  T -- "implement (auto)" --> R2["Reply Plan & Start<br/>+ Auto Labels"]
  R2 --> E
  E --> V["Verify Commands & Tests"]
  V --> L["Record Lesson -> LESSONS.md"]
  L --> R3["Reply Summary & PR/MR Link"]
  P["Periodic Prune<br/>(Deduplicate · Archive · Promote 3x -> AGENTS.md)"] -.-> L
```

### Yetone/Magpie-Style Triage Workflow

1. **Multi-channel intake:** Watches GitHub open issues & notifications, GitLab open issues & to-dos, Feishu group chats & DMs, and Twitter/X keyword searches (`opencli`).
2. **Classify (`bug_report` | `feature_request` | `other`):** General chatter, praise, and non-actionable noise are silently ignored (`other` never spams replies).
3. **Read-only codebase investigation:** Reads `LESSONS.md`, `AGENTS.md`, `README.md`, and relevant source/test files (`--tools Read,Grep,Glob` on Claude Code, `--sandbox read-only` on Codex).
4. **Decide & reply in the reporter's language:**
   - `implement`: Confirms root cause or architectural fit, replies with the analysis & plan, applies labels (`bug` / `enhancement`), and spawns an implementation ticket in a clean worktree.
   - `decline`: Explains concretely why it is out of scope or blocked by constraints (`wontfix`), grounded in codebase facts.
   - `needs_info`: States what was verified and asks 1–3 specific reproduction or design questions (`needs-info`).
   - `duplicate`: Points to the existing fix or commit (`duplicate`).
5. **Implement, verify & report:** Executes the plan in an isolated branch/worktree, runs configured `triage.verifyCommands`, cleans up & pushes the worktree, and replies back to the original GitHub/GitLab issue, Feishu thread, or tweet (≤ 260 chars on Twitter/X) with a completion summary and PR/MR link.
6. **Self-evolving `LESSONS.md`:** Records any new non-obvious trap or bumps an existing rule's `Seen N×` count after implementation. Periodically deduplicates, archives stale `Seen 1×` entries to `stateDir/lessons/archive.md`, enforces `maxLines`, and promotes `Seen >= 3×` rules to `AGENTS.md`.

---

## Quick Start

```sh
npm install -g superagent-skill
mkdir my-maintainer && cd my-maintainer
superagent init
superagent setup . github feishu twitter --allow your-handle
$EDITOR settings.yaml
superagent doctor
superagent poll . --once
```

Or run from a local checkout:

```sh
pnpm install && pnpm build
ln -sf "$PWD/bin/superagent.js" ~/.local/bin/superagent
```

Run continuously or via cron (protected by an exclusive PID lock at `stateDir/poll.lock`):

```sh
superagent poll .          # continuous loop
superagent poll . --once   # single round (waits for triage, implementation, replies, and cleanup)
```

---

## Configuration (`settings.yaml`)

```yaml
stateDir: /path/to/.superagent
checkout: /path/to/repo

github:
  enabled: true
  repository: owner/repo
  cli: gh-agent                  # dedicated bot account CLI, never personal credentials
  pollSeconds: 60
  allowed: [alice]
  pollOpenIssues: true
  ignoreLabels: [wontfix, duplicate, invalid]
  prReview:
    enabled: true
    pollOpenPrs: true
    verifyCommands: ["pnpm check"]
    autoMerge: false

feishu:
  enabled: true
  cli: lark-cli
  chats:
    - chatId: oc_xxx
      name: Team
  syncChat: oc_xxx
  directMessages: true
  observeAllMessages: true

twitter:
  enabled: true
  cli: opencli
  query: "myproject OR @mybot"
  pollSeconds: 300
  allowed: []                    # empty allows community tweets matching query into read-only triage

triage:
  enabled: true
  mode: auto                     # observe | reply | auto
  categories: [bug_report, feature_request]
  autoLabel: true
  allowCommunity: true
  verifyCommands: ["pnpm check"]
  guidelines: |
    Keep changes minimal, well-tested, and free of external runtime dependencies.

lessons:
  enabled: true
  file: LESSONS.md
  maxLines: 220
  pruneIntervalDays: 7
  staleDays: 90
  promoteThreshold: 3
  promoteTo: AGENTS.md
  recordAfterImplementation: true

executor:
  agent: claude                  # claude | codex | opencode
  maxWorkers: 2
  timeoutMinutes: 60

assess:
  agent: claude                  # claude | codex | opencode
```

> **One forge per installation:** `github.enabled` and `gitlab.enabled` cannot both be true because git credential helpers and worker shims bind to one forge account.

---

## CLI Reference

| Command | Description |
| --- | --- |
| `superagent init [dir]` | Initialize `settings.yaml` and `stateDir` |
| `superagent setup [dir] [github\|gitlab\|feishu\|twitter]` | Auto-populate Source accounts from `gh`, `glab`, `lark-cli`, and `opencli` |
| `superagent doctor [dir]` | Verify coding agents, source CLIs, lock state, triage config, and `LESSONS.md` |
| `superagent poll [dir] [--once]` | Run the maintainer loop (with PID lock protection) |
| `superagent status [dir] [--json]` | Show open/ended tickets, triage breakdown, `LESSONS.md` budget, and recent activity |
| `superagent triage [dir] [--limit N] [--json]` | List triage records |
| `superagent triage [dir] --text "..." [--source github]` | Run a read-only triage dry-run on sample text |
| `superagent lessons [dir] [stats\|list\|add\|prune]` | Inspect `LESSONS.md` health, list rules, record a rule, or prune/promote (`--dry-run`, `--agent`) |
| `superagent logs [dir] [ticketId] [--tail N]` | List tickets or tail `log.md` for a specific ticket |
| `superagent run <dir> -p <prompt>` | Run a single ad-hoc prompt on the configured coding agent |
| `superagent agents` | List supported coding agents (`claude`, `codex`, `opencode`) |

---

## Always-On Architecture

Built around the five primitives from Anthropic's [*"Building always-on agents"*](https://claude.com/resources/articles/building-always-on-agents) (Event Inbox, Timers, Memory, Permissions, Outbox):

- **Event Inbox & PID Lock:** Deduplicated intake across GitHub, GitLab, Feishu, Twitter/X, Watchers, and Timers, guarded by `poll.lock`.
- **Durable Timers & Cron Schedules:** Supports both agent-requested `followupAfterSeconds` and 5-field `cron` / `intervalMinutes` recurring schedules synced from `settings.yaml`.
- **Read-Only Autonomy & Shims:** Triage, unaddressed assessments, timers, and watchers run in read-only mode; workers use isolated git credential helpers and `worker-bin` shims.
- **Presence-Aware Outbox:** Idempotent delivery (`outbox:<id>`) with quiet-hours batching and morning digest support for proactive notices.
- **Self-Evolving Memory:** Automated lesson capture and `LESSONS.md` -> `AGENTS.md` promotion loop.

---

## Verification & Status

- **Automated checks (`pnpm check`):** TypeScript typecheck (`tsc --noEmit`), full Vitest suite (unit tests and end-to-end stand-in tests for GitHub issues/PRs/triage, GitLab issues/MRs/workflow, Feishu stream/triage, Twitter triage, `LESSONS.md` lifecycle, timers, watchers, budget, worktree cleanup, and PID locks), and `tsdown` build.
- **Live runs:** Previously verified end-to-end against a real Feishu bot and GitLab 19.4.3 (`gitlab.sitinai.com`) prior to the triage/lessons additions; live runs of the new triage and Twitter loops against production accounts have not yet been executed in this repo.
- **Opt-in live agent test:** `SUPERAGENT_LIVE=1 SUPERAGENT_AGENT=codex pnpm test` (runs real agent CLIs and consumes tokens).
