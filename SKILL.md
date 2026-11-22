---
name: superagent
description: Run an always-on maintainer agent that watches GitHub issues, GitLab to-dos/issues/MRs, Feishu chats, and Twitter/X mentions, performs yetone/magpie-style read-only triage (bug_report vs feature_request vs other), replies with analysis, implements accepted items on Claude Code / Codex / opencode, reports completion summaries, and self-evolves LESSONS.md. Use when the user wants an autonomous repo maintainer, checks triage/ticket/lesson status, or tunes settings.yaml.
---

# Superagent

Superagent listens to **GitHub**, **GitLab**, **Feishu**, and **Twitter/X**. Incoming issues, group chats, and tweets can enter **Yetone/Magpie-style read-only triage** (`triage.enabled: true`): classifying into `bug_report`, `feature_request`, or `other`, investigating the repo read-only, replying with concrete analysis and decision, and optionally implementing accepted items in isolated git worktrees before reporting a summary and recording lessons to `LESSONS.md`.

You operate an installation; you do not reimplement it. Read state with `superagent status` / `superagent triage` / `superagent lessons` or by reading `stateDir`, and change behaviour in `settings.yaml`.

## Look before acting

```sh
superagent status          # open/ended tickets, triage stats, LESSONS.md budget
superagent doctor          # installed agents, source CLIs, lock state, triage & lessons config
superagent triage          # recent triage classifications & decisions
superagent lessons stats   # LESSONS.md line count, promotion candidates, stale rules
superagent logs            # list ticket run logs
```

State lives as plain JSON/Markdown under `stateDir`:

| Path | Holds |
| --- | --- |
| `state/tickets/<id>/ticket.json` | one ticket: mandate, assignments, attention, outcome |
| `state/tickets/<id>/report.json` | rich completion details, PR links, verification output, recorded lesson |
| `state/tickets/<id>/log.md` | full agent execution log |
| `state/triage/<id>.json` | classification, analysis, decision, reply status, linked ticket |
| `state/lessons/history.jsonl` | append-only log of added, bumped, no-lesson, and pruned events |
| `state/lessons/archive.md` | archived stale or line-budget-trimmed lessons |
| `state/timers/*.json` | scheduled cron/interval jobs and follow-ups |
| `state/poll.lock` | active `superagent poll` PID lock |

## Triage & Lessons Configuration

```yaml
triage:
  enabled: true
  mode: auto                     # observe | reply | auto
  categories: [bug_report, feature_request]
  autoLabel: true
  allowCommunity: true
  verifyCommands: ["pnpm check"]
  guidelines: ""

lessons:
  enabled: true
  file: LESSONS.md
  maxLines: 220
  pruneIntervalDays: 7
  staleDays: 90
  promoteThreshold: 3
  promoteTo: AGENTS.md
  recordAfterImplementation: true
```

## Commands

| Command | Does |
| --- | --- |
| `superagent --version` | print shipped version |
| `superagent init [dir]` | create `settings.yaml` and `stateDir` |
| `superagent setup [dir] [github\|gitlab\|feishu\|twitter]` | fill Source configs from CLIs (`gh`, `glab`, `lark-cli`, `opencli`) |
| `superagent doctor [dir]` | verify coding agents, source CLIs, lock, triage, and lessons |
| `superagent status [dir] [--json]` | summarize tickets, triage, and `LESSONS.md` health |
| `superagent triage [dir] [--text "..."] [--source github]` | view triage records or dry-run triage on sample text |
| `superagent lessons [dir] [stats\|list\|add\|prune]` | inspect, append, or prune/promote `LESSONS.md` |
| `superagent logs [dir] [ticketId] [--tail N]` | view ticket logs |
| `superagent poll [dir] [--once]` | run poll/triage/implement/reply/prune loop with PID lock |
| `superagent run [dir] -p <text>` | run one ad-hoc prompt on the configured agent |

## Rules to keep

- **One forge per installation:** `github.enabled` and `gitlab.enabled` cannot both be true.
- **Start in `observe` or `reply` before `auto`:** verify triage classifications and replies match your repository taste before letting `auto` open branches/PRs.
- **Keep `LESSONS.md` tight:** only record genuine repository traps with concrete evidence; let `superagent lessons prune` promote `Seen 3×` rules to `AGENTS.md` and archive stale singletons.
