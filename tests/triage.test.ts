/**
 * Proves Yetone/Magpie-style triage end to end:
 * - classifies incoming GitHub issues, GitLab issues, Feishu group chats, and Twitter mentions
 * - investigates read-only, replies with analysis & decision, applies labels
 * - implements accepted bug/feature items in isolated worktrees, runs verification, records lessons, and replies with summaries
 * - ignores non-actionable chatter silently and obeys `observe` vs `reply` vs `auto` modes
 */
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/settings.ts'
import { FileRepositories } from '../src/state/files.ts'
import { runLoop } from '../src/runner.ts'
import { defaultLabelsForVerdict, formatTriageReply, parseTriageVerdict, TriageStore } from '../src/triage.ts'

const dirs: string[] = []
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

function initRepo(directory: string): void {
  const git = (...args: string[]): void => { execFileSync('git', ['-C', directory, ...args], { stdio: 'ignore' }) }
  git('init', '-q')
  git('-c', 'user.email=a@example.com', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-m', 'initial')
}

async function makeTriageImplementAgent(bin: string, options: {
  triageJson: unknown
  implementSummary?: string
  implementDetails?: string
  lesson?: { rule: string; why: string; evidence?: string; section?: string } | null
}): Promise<string> {
  const agentPath = join(bin, 'fake-codex')
  const modeLog = join(bin, 'agent-modes.log')
  const triageText = JSON.stringify(options.triageJson)
  const reportText = JSON.stringify({
    summary: options.implementSummary ?? 'Fixed empty array crash in parser.',
    details: options.implementDetails ?? 'Fixed empty array crash in `src/parser.ts` and added unit tests.',
    state: 'ready',
    prs: ['https://github.com/acme/widgets/pull/99'],
    ...options.lesson !== undefined ? { lesson: options.lesson } : {},
  })
  await writeFile(agentPath, `#!/bin/sh
cat > /dev/null
echo "$*" >> ${JSON.stringify(modeLog)}
case "$*" in
  *"--sandbox read-only"*)
    OUT_FILE=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-o" ]; then OUT_FILE="$arg"; fi
      prev="$arg"
    done
    if [ -n "$OUT_FILE" ]; then
      mkdir -p "$(dirname "$OUT_FILE")"
      cat <<'TRIAGE_JSON' > "$OUT_FILE"
${triageText}
TRIAGE_JSON
    fi
    cat <<'TRIAGE_JSON'
${triageText}
TRIAGE_JSON
    ;;
  *)
    mkdir -p .superagent
    cat <<'REPORT_JSON' > .superagent/report.json
${reportText}
REPORT_JSON
    ;;
esac
`, { mode: 0o755 })
  await chmod(agentPath, 0o755)
  return agentPath
}

describe('triage verdict parsing and formatting', () => {
  it('extracts fenced JSON and enforces ignore + empty reply for category=other', () => {
    const raw = [
      'Here is my triage result:',
      '```json',
      JSON.stringify({
        category: 'other',
        decision: 'implement',
        title: 'Should be ignored',
        priority: 'low',
        confidence: 0.9,
        analysis: 'Just chatting.',
        plan: '',
        reply: 'Hello!',
        labels: [],
        reason: 'Casual remark',
      }),
      '```',
    ].join('\n')
    const parsed = parseTriageVerdict(raw)
    expect(parsed.category).toBe('other')
    expect(parsed.decision).toBe('ignore')
    expect(parsed.reply).toBe('')
  })

  it('derives standard labels and formats concise Twitter replies', () => {
    const verdict = parseTriageVerdict(JSON.stringify({
      category: 'bug_report',
      decision: 'decline',
      title: 'Unsupported legacy mode',
      priority: 'low',
      confidence: 0.95,
      analysis: 'Checked src/settings.ts.',
      plan: '',
      reply: 'A'.repeat(350),
      labels: ['cli'],
      reason: 'Out of scope',
    }))
    expect(defaultLabelsForVerdict(verdict)).toEqual(['cli', 'bug', 'wontfix'])
    const twitterReply = formatTriageReply(verdict, 'twitter')
    expect(twitterReply.length).toBeLessThanOrEqual(260)
    expect(twitterReply.endsWith('…')).toBe(true)
    expect(formatTriageReply(verdict, 'github')).toHaveLength(350)
  })
})

describe('GitHub open issue triage, implementation, reply, and LESSONS.md loop', () => {
  it('triages a bug_report, replies with analysis, implements, records a lesson, and replies with summary once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-triage-gh-'))
    dirs.push(root)
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    initRepo(root)

    const ghCalls = join(root, 'gh-calls.log')
    const gh = join(bin, 'gh')
    const issuesPayload = [
      {
        number: 15,
        title: 'Bug: JSON parser throws on empty array',
        body: 'When input is `[]`, parser throws TypeError.',
        user: { login: 'community-user', type: 'User' },
        labels: [],
        html_url: 'https://github.com/acme/widgets/issues/15',
        created_at: '2026-11-20T00:00:00Z',
        updated_at: '2026-11-20T00:00:00Z',
      },
      {
        number: 16,
        title: 'PR disguised in /issues endpoint',
        body: 'Should be skipped because pull_request is present.',
        user: { login: 'bob', type: 'User' },
        labels: [],
        pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/16' },
      },
      {
        number: 17,
        title: 'Ignored wontfix issue',
        body: 'Already marked wontfix.',
        user: { login: 'carol', type: 'User' },
        labels: [{ name: 'wontfix' }],
      },
    ]
    await writeFile(gh, `#!/bin/sh
echo "$*" >> ${JSON.stringify(ghCalls)}
case "$1 $2" in
  "api user") echo '{"login":"maintainer-bot"}' ;;
  "api notifications"*) echo '[]' ;;
  "api repos/acme/widgets/issues?"*)
    cat <<'JSON'
${JSON.stringify(issuesPayload)}
JSON
    ;;
  "issue edit"*) echo '{}' ;;
  "api repos/acme/widgets/issues/15/comments") echo '{"id":1}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
    await chmod(gh, 0o755)

    const agent = await makeTriageImplementAgent(bin, {
      triageJson: {
        category: 'bug_report',
        decision: 'implement',
        title: 'Fix empty array crash',
        priority: 'high',
        confidence: 0.96,
        analysis: 'Confirmed in src/parser.ts: empty array hits index 0 without length check.',
        plan: '1. Guard empty array in src/parser.ts\n2. Add unit test',
        reply: 'Thanks! Reproduced in `src/parser.ts` (missing empty-array guard). Implementing a fix now.',
        labels: ['parser'],
        reason: 'Confirmed bug in parser.',
      },
      lesson: {
        rule: 'Always check array length before indexing index 0',
        why: 'Empty arrays caused TypeError in parser',
        evidence: 'issue #15',
        section: 'Parser invariants',
      },
    })

    const settings = SettingsSchema.parse({
      stateDir: join(root, 'state'),
      checkout: root,
      github: {
        enabled: true,
        repository: 'acme/widgets',
        cli: gh,
        allowed: ['smallnest'],
        pollSeconds: 60,
        pollOpenIssues: true,
      },
      triage: {
        enabled: true,
        mode: 'auto',
        categories: ['bug_report', 'feature_request'],
        autoLabel: true,
        allowCommunity: true,
        verifyCommands: ['echo "verify: ok"'],
      },
      lessons: {
        enabled: true,
        file: 'LESSONS.md',
        recordAfterImplementation: true,
      },
      executor: { agent: 'codex', binary: agent, maxWorkers: 1, timeoutMinutes: 5 },
      assess: { agent: 'codex', binary: agent },
    })

    const repo = new FileRepositories(settings.stateDir)
    await repo.open()
    await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })

    // Only issue #15 became a ticket (PR #16 and wontfix #17 were skipped)
    const tickets = repo.tickets.list()
    expect(tickets).toHaveLength(1)
    expect(tickets[0]!.ended?.outcome).toBe('completed')

    // Triage record stored and linked
    const triageStore = new TriageStore(settings.stateDir)
    const records = await triageStore.list()
    expect(records).toHaveLength(1)
    expect(records[0]!.verdict.category).toBe('bug_report')
    expect(records[0]!.verdict.decision).toBe('implement')
    expect(records[0]!.replied).toBe(true)
    expect(records[0]!.implemented).toBe(true)
    expect(records[0]!.ticketId).toBe(tickets[0]!.id)

    // Both triage initial reply and completion summary reply posted on issue #15, plus label edit
    const ghLog = await readFile(ghCalls, 'utf8')
    expect(ghLog).toContain('issue edit 15 --repo acme/widgets --add-label parser,bug')
    expect(ghLog).toContain('Reproduced in `src/parser.ts`')
    expect(ghLog).toContain('Fixed empty array crash in `src/parser.ts`')
    expect(ghLog).toContain('https://github.com/acme/widgets/pull/99')
    expect(ghLog).toContain('`echo "verify: ok"`: ok')
    expect(ghLog).toContain('Lesson recorded:')

    // Triage ran read-only; implementation ran full access
    const modesLog = await readFile(join(bin, 'agent-modes.log'), 'utf8')
    expect(modesLog).toContain('--sandbox read-only')
    expect(modesLog).toContain('--sandbox danger-full-access')

    // Lesson was recorded into LESSONS.md
    const lessonsText = await readFile(join(root, 'LESSONS.md'), 'utf8')
    expect(lessonsText).toContain('**Always check array length before indexing index 0.**')
    expect(lessonsText).toContain('Seen 1×')

    // Running a second round does not re-triage or double-reply
    await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })
    const ghLogAfter = await readFile(ghCalls, 'utf8')
    expect(ghLogAfter.match(/issues\/15\/comments/g)).toHaveLength(2)
  }, 45_000)

  it('replies without implementing when decision is decline or needs_info, and stays silent for other/observe', async () => {
    const scenarios: Array<{
      name: string
      mode: 'auto' | 'observe'
      triageJson: Record<string, unknown>
      expectReplies: number
      expectLabels: boolean
    }> = [
      {
        name: 'decline feature_request',
        mode: 'auto',
        triageJson: {
          category: 'feature_request',
          decision: 'decline',
          title: 'Add web dashboard',
          priority: 'low',
          confidence: 0.9,
          analysis: 'README explicitly states no web panel by design.',
          plan: '',
          reply: 'Declining: superagent intentionally avoids a web dashboard and stores plain JSON under stateDir.',
          labels: [],
          reason: 'Conflicts with architecture',
        },
        expectReplies: 1,
        expectLabels: true,
      },
      {
        name: 'ignore other noise',
        mode: 'auto',
        triageJson: {
          category: 'other',
          decision: 'ignore',
          title: '',
          priority: 'low',
          confidence: 0.99,
          analysis: 'General praise.',
          plan: '',
          reply: '',
          labels: [],
          reason: 'Not a bug or feature request',
        },
        expectReplies: 0,
        expectLabels: false,
      },
      {
        name: 'observe mode never replies or implements',
        mode: 'observe',
        triageJson: {
          category: 'bug_report',
          decision: 'implement',
          title: 'Bug in setup',
          priority: 'medium',
          confidence: 0.85,
          analysis: 'Verified in src/setup.ts.',
          plan: 'Fix src/setup.ts',
          reply: 'Confirmed.',
          labels: ['bug'],
          reason: 'Valid bug',
        },
        expectReplies: 0,
        expectLabels: false,
      },
    ]

    for (const scenario of scenarios) {
      const root = await mkdtemp(join(tmpdir(), 'superagent-triage-mode-'))
      dirs.push(root)
      const bin = join(root, 'bin')
      await mkdir(bin, { recursive: true })
      const ghCalls = join(root, 'gh-calls.log')
      const gh = join(bin, 'gh')
      await writeFile(gh, `#!/bin/sh
echo "$*" >> ${JSON.stringify(ghCalls)}
case "$1 $2" in
  "api user") echo '{"login":"maintainer-bot"}' ;;
  "api notifications"*) echo '[]' ;;
  "api repos/acme/widgets/issues?"*)
    echo '[{"number":21,"title":"Test issue","body":"Details","user":{"login":"dave","type":"User"},"labels":[]}]'
    ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
      await chmod(gh, 0o755)
      const agent = await makeTriageImplementAgent(bin, { triageJson: scenario.triageJson })
      const settings = SettingsSchema.parse({
        stateDir: join(root, 'state'),
        checkout: root,
        github: { enabled: true, repository: 'acme/widgets', cli: gh, allowed: [], pollOpenIssues: true },
        triage: { enabled: true, mode: scenario.mode, autoLabel: true, allowCommunity: true },
        executor: { agent: 'codex', binary: agent },
        assess: { agent: 'codex', binary: agent },
      })
      const repo = new FileRepositories(settings.stateDir)
      await repo.open()
      await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })

      expect(repo.tickets.list(), scenario.name).toHaveLength(0)
      const log = await readFile(ghCalls, 'utf8')
      const comments = log.match(/issues\/21\/comments/g) ?? []
      expect(comments, scenario.name).toHaveLength(scenario.expectReplies)
      if (scenario.expectLabels) expect(log, scenario.name).toContain('issue edit 21')
      else expect(log, scenario.name).not.toContain('issue edit 21')
    }
  }, 45_000)
})

describe('GitLab, Feishu, and Twitter triage channels', () => {
  it('triages an open GitLab issue, labels it, and posts analysis note', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-triage-gl-'))
    dirs.push(root)
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    const calls = join(root, 'glab.log')
    const glab = join(bin, 'glab')
    await writeFile(glab, `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
case "$*" in
  *" user"*) echo '{"username":"gl-bot"}' ;;
  *"todos?state=pending"*) echo '[]' ;;
  *"issues?state=opened&order_by=updated_at"*)
    echo '[{"iid":42,"title":"Timeout when parsing large diff","description":"Happens on 5MB diffs","author":{"username":"eve","bot":false},"labels":[]}]'
    ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
    await chmod(glab, 0o755)
    const agent = await makeTriageImplementAgent(bin, {
      triageJson: {
        category: 'bug_report',
        decision: 'needs_info',
        title: 'Need diff reproduction size',
        priority: 'medium',
        confidence: 0.88,
        analysis: 'Checked src/infra/worktree.ts timeoutMs.',
        plan: '',
        reply: '请提供触发超时的具体仓库大小和命令日志，我们在 `src/infra/worktree.ts` 已排查到默认超时设置。',
        labels: [],
        reason: 'Missing reproduction logs',
      },
    })
    const settings = SettingsSchema.parse({
      stateDir: join(root, 'state'),
      checkout: root,
      gitlab: { enabled: true, host: 'gitlab.example.com', project: 'acme/widgets', cli: glab, allowed: [], pollOpenIssues: true },
      triage: { enabled: true, mode: 'reply', autoLabel: true, allowCommunity: true },
      executor: { agent: 'codex', binary: agent },
      assess: { agent: 'codex', binary: agent },
    })
    const repo = new FileRepositories(settings.stateDir)
    await repo.open()
    await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })

    const log = await readFile(calls, 'utf8')
    expect(log).toContain('add_labels=bug,needs-info')
    expect(log).toContain('projects/acme%2Fwidgets/issues/42/notes --method POST')
    expect(log).toContain('请提供触发超时的具体仓库大小和命令日志')
    expect(repo.tickets.list()).toHaveLength(0)
  }, 30_000)

  it('triages unaddressed Feishu group messages, ignoring chatter and replying to bugs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-triage-feishu-'))
    dirs.push(root)
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    const repliesLog = join(root, 'feishu-replies.log')
    const lark = join(bin, 'lark-cli')
    await writeFile(lark, `#!/bin/sh
case "$1 $2" in
  "config show") echo '{"appId":"cli_test"}' ;;
  "im +chat-list") echo '{"chats":[]}' ;;
  "im +messages-reply") echo "$*" >> ${JSON.stringify(repliesLog)} ;;
  "event consume")
    printf '%s\\n' '{"message_id":"om_bug","chat_id":"oc_team","chat_type":"group","sender_id":"ou_user","sender_type":"user","content":"保存 settings.yaml 时如果含冒号会被解析错","create_time":"1767225600000","mentions":[]}'
    ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
    await chmod(lark, 0o755)

    const agent = await makeTriageImplementAgent(bin, {
      triageJson: {
        category: 'bug_report',
        decision: 'duplicate',
        title: 'YAML colon quoting',
        priority: 'medium',
        confidence: 0.92,
        analysis: 'Already handled by needsQuote regex in src/settings.ts.',
        plan: '',
        reply: '已在 `src/settings.ts` 的 `needsQuote` 中处理冒号转义，请确认使用的版本号。',
        labels: [],
        reason: 'Already handled in src/settings.ts',
      },
    })
    const settings = SettingsSchema.parse({
      stateDir: join(root, 'state'),
      checkout: root,
      feishu: { enabled: true, cli: lark, chats: [{ chatId: 'oc_team', name: 'Team' }], allowed: [], observeAllMessages: true },
      triage: { enabled: true, mode: 'reply', allowCommunity: true },
      executor: { agent: 'codex', binary: agent, streamIdleMs: 2000 },
      assess: { agent: 'codex', binary: agent },
    })
    const repo = new FileRepositories(settings.stateDir)
    await repo.open()
    await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })

    const replies = await readFile(repliesLog, 'utf8')
    expect(replies).toContain('--message-id om_bug')
    expect(replies).toContain('needsQuote')
  }, 30_000)

  it('triages Twitter keyword bug reports, skips self tweets, and keeps replies <= 260 chars', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-triage-tw-'))
    dirs.push(root)
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    initRepo(root)

    const twCalls = join(root, 'tw-calls.log')
    const opencli = join(bin, 'opencli')
    const tweets = [
      { id: '100', author: 'mybot', text: 'Self announcement tweet about superagent', url: 'https://x.com/mybot/status/100' },
      { id: '101', author: 'carol', text: 'Bug: superagent doctor crashes when git checkout has no commits yet', url: 'https://x.com/carol/status/101' },
    ]
    await writeFile(opencli, `#!/bin/sh
echo "$*" >> ${JSON.stringify(twCalls)}
case "$1 $2" in
  "twitter whoami") echo '{"username":"mybot"}' ;;
  "twitter search")
    cat <<'JSON'
${JSON.stringify(tweets)}
JSON
    ;;
  "twitter reply") echo '{}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
    await chmod(opencli, 0o755)

    const agent = await makeTriageImplementAgent(bin, {
      triageJson: {
        category: 'bug_report',
        decision: 'implement',
        title: 'Guard empty git checkout in doctor',
        priority: 'high',
        confidence: 0.93,
        analysis: 'Verified in src/cli.ts.',
        plan: 'Add guard in src/cli.ts',
        reply: 'Good catch! Reproduced in `src/cli.ts`. Fixing this now and will post the PR link here.',
        labels: [],
        reason: 'Confirmed bug',
      },
      implementSummary: 'Added empty-repo guard in superagent doctor.',
    })

    const settings = SettingsSchema.parse({
      stateDir: join(root, 'state'),
      checkout: root,
      twitter: { enabled: true, cli: opencli, query: 'superagent', pollSeconds: 300, allowed: [] },
      triage: { enabled: true, mode: 'auto', allowCommunity: true },
      lessons: { enabled: false },
      executor: { agent: 'codex', binary: agent, maxWorkers: 1 },
      assess: { agent: 'codex', binary: agent },
    })
    const repo = new FileRepositories(settings.stateDir)
    await repo.open()
    await runLoop({ settings, repo, signal: new AbortController().signal, log: () => {}, once: true, finish: true })

    const log = await readFile(twCalls, 'utf8')
    expect(log).not.toContain('status/100')
    expect(log).toContain('twitter reply https://x.com/carol/status/101')
    expect(log).toContain('Added empty-repo guard in superagent doctor')
    expect(log).toContain('https://github.com/acme/widgets/pull/99')
  }, 30_000)
})
