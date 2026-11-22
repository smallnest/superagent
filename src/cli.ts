/**
 * `superagent` command line: create an installation, inspect it, triage requests, manage `LESSONS.md`, and run rounds.
 *
 * The command prints Markdown by default because people and agents both read it (and `--json` for scripts).
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { AGENT_NAMES, installed, reportInstructions, runnerFor, type AgentName } from './agents/index.ts'
import { readState, FileRepositories } from './state/files.ts'
import { runLoop } from './runner.ts'
import { key, reasonText, type Trigger } from './core/index.ts'
import { defaultSettings, readSettings, SETTINGS_FILE, writeSettings } from './settings.ts'
import { names, setup } from './setup.ts'
import { acquireLock, isProcessAlive, LockError, readLock } from './infra/lock.ts'
import { run } from './infra/commands.ts'
import { LessonsManager, parseLessons } from './lessons.ts'
import { composeTriagePrompt, formatTriageReply, runTriageAgent, TriageStore } from './triage.ts'
import { triageRules } from './prompts.ts'

/** The version this build ships, read from the `package.json` beside it rather than copied into the source. */
function packageVersion(): string {
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch { return 'unknown' }
}

export const VERSION = packageVersion()

const USAGE = `superagent — an always-on maintainer agent for GitHub, GitLab, Feishu and Twitter/X

  superagent --version                      print the version
  superagent init [dir]                     create ${SETTINGS_FILE} and the state directory in dir (default: .)
  superagent setup [dir] [what…]            fill the Source settings from the configured CLIs
  superagent status [dir] [--json]          print open tickets, triage summary, LESSONS.md health, and recent activity
  superagent doctor [dir]                   check coding agents, source CLIs, lock status, triage, and LESSONS.md
  superagent agents                         list the coding agents a configuration may name
  superagent run <dir> -p <text>            run one prompt on the configured agent, in a directory it names
  superagent poll [dir] [--once]            poll the Sources, triage, implement, reply, and evolve LESSONS.md
  superagent triage [dir] [options]         list triage verdicts or dry-run triage (--text "..." [--source github])
  superagent lessons [dir] [subcmd]         manage LESSONS.md: stats | list | add | prune [--dry-run] [--agent]
  superagent logs [dir] [ticketId] [--tail] list ticket logs or inspect one ticket's log.md

superagent setup asks the CLIs that already know the answers, so a person does not copy ids out of a web page:

  --allow <names>              logins, GitLab usernames, Feishu user names, or Twitter handles (comma separated)
  --chat <id|name>             the Feishu chat the bot listens to
  github, feishu, gitlab, twitter   set up only one or more of them (default: GitHub and Feishu)

Every command that reads an installation takes the directory that holds ${SETTINGS_FILE}.`

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true } catch { return false }
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] && !args[index + 1]!.startsWith('--') ? args[index + 1] : undefined
}

/** The state directory a settings file names, or the default when there is no settings file. */
async function stateDirOf(dir: string): Promise<string> {
  try { return (await readSettings(join(dir, SETTINGS_FILE))).stateDir } catch { return join(dir, 'state') }
}

async function init(dir: string): Promise<number> {
  const path = join(dir, SETTINGS_FILE)
  // A second run in the same directory keeps the state it already has.
  if (await exists(path)) {
    const current = await readSettings(path)
    await mkdir(current.stateDir, { recursive: true })
    await new FileRepositories(current.stateDir).open()
    process.stdout.write(`${path} already exists; kept its settings and state at ${current.stateDir}.\n`)
    return 0
  }
  const settings = defaultSettings(resolve(dir), homedir())
  await writeSettings(path, settings)
  await mkdir(settings.stateDir, { recursive: true })
  await new FileRepositories(settings.stateDir).open()
  process.stdout.write([
    `Created ${path}.`,
    '',
    `State lives in ${settings.stateDir}.`,
    '',
    'Next: set `github.repository` or `gitlab.project`, fill its allowed list, choose `executor.agent`, then run `superagent doctor`.',
    '',
  ].join('\n'))
  return 0
}

/** Fills the Source settings from GitHub, GitLab, Feishu and Twitter; the options are read here so setup stays focused on CLIs. */
async function setupSources(dir: string, rest: readonly string[]): Promise<number> {
  const flag = (name: string): string | undefined => { const index = rest.indexOf(name); return index < 0 ? undefined : rest[index + 1] }
  const targets = rest.filter(item => item === 'github' || item === 'feishu' || item === 'gitlab' || item === 'twitter') as Array<'github' | 'feishu' | 'gitlab' | 'twitter'>
  let settings
  try { settings = await readSettings(join(dir, SETTINGS_FILE)) } catch (error) { process.stderr.write(`${(error as Error).message}\n`); return 1 }
  return setup({
    dir,
    targets: [...new Set(targets)],
    allow: names(flag('--allow')),
    chat: flag('--chat'),
    stateDir: await exists(settings.stateDir) ? settings.stateDir : undefined,
    log: line => process.stdout.write(`${line}\n`),
  })
}

async function status(dir: string, rest: readonly string[]): Promise<number> {
  const asJson = rest.includes('--json')
  const settings = await readSettings(join(dir, SETTINGS_FILE)).catch(() => undefined)
  const stateDir = settings?.stateDir ?? await stateDirOf(dir)
  const { tickets, threads, decisions, triggers: all, exists: found } = await readState(stateDir)
  const triggers = new Map(all.map(trigger => [trigger.id, trigger]))
  if (!found) {
    if (asJson) process.stdout.write(`${JSON.stringify({ exists: false, stateDir })}\n`)
    else process.stdout.write(`No state directory yet. Run \`superagent init\` first.\n`)
    return 1
  }

  const triageStore = new TriageStore(stateDir)
  const triageRecords = await triageStore.list()
  const triageStats = await triageStore.stats()
  const lessonsConfig = settings?.lessons ?? defaultSettings(dir, homedir()).lessons
  const lessonsManager = new LessonsManager(settings?.checkout ?? dir, stateDir, lessonsConfig)
  const lessonsStats = await lessonsManager.stats()
  const lock = await readLock(stateDir)
  const open = tickets.filter(ticket => ticket.ended === undefined)
  const done = tickets.filter(ticket => ticket.ended !== undefined)
  const judged = decisions.filter(decision => decision.strength === 'inferred').sort((a, b) => a.at.localeCompare(b.at)).slice(-10)

  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      exists: true,
      stateDir,
      lock: lock ? { ...lock, alive: isProcessAlive(lock.pid) } : null,
      tickets: { open, ended: done.slice(-20), totalOpen: open.length, totalEnded: done.length },
      threadsCount: threads.length,
      triage: { stats: triageStats, recent: triageRecords.slice(0, 20) },
      lessons: lessonsStats,
      unaddressed: judged,
    }, null, 2)}\n`)
    return 0
  }

  const lines = [
    '# Superagent status',
    '',
    `Open tickets: ${open.length} · Ended: ${done.length} · Threads: ${threads.length} · Triaged: ${triageStats.total} · Lessons: ${lessonsStats.entryCount}`,
    '',
  ]
  if (lock) {
    lines.push(`Poll lock: pid ${lock.pid} (${isProcessAlive(lock.pid) ? 'active' : 'stale'}, started ${lock.startedAt})`, '')
  }
  if (open.length) {
    lines.push('## Open', '')
    for (const ticket of open) {
      const latest = ticket.assignments.at(-1)
      const state = latest ? latest.state : 'no assignment'
      const question = ticket.attention ? ` — waiting on: ${ticket.attention.question}` : ''
      lines.push(`- \`${ticket.id}\` **${ticket.title}** (${state})${question}`)
    }
    lines.push('')
  }
  if (done.length) {
    lines.push('## Ended', '')
    for (const ticket of done.slice(-10)) lines.push(`- \`${ticket.id}\` ${ticket.title} — ${ticket.ended?.outcome} by ${ticket.ended?.by}`)
    lines.push('')
  }
  if (!tickets.length) lines.push('No tickets yet.', '')
  if (triageRecords.length) {
    lines.push('## Triage', '')
    lines.push(
      `Categories: bug_report=${triageStats.byCategory.bug_report ?? 0}, feature_request=${triageStats.byCategory.feature_request ?? 0}, other=${triageStats.byCategory.other ?? 0} · `
      + `Decisions: implement=${triageStats.byDecision.implement ?? 0}, decline=${triageStats.byDecision.decline ?? 0}, needs_info=${triageStats.byDecision.needs_info ?? 0}, duplicate=${triageStats.byDecision.duplicate ?? 0}, ignore=${triageStats.byDecision.ignore ?? 0}`,
      '',
    )
    for (const rec of triageRecords.slice(0, 10)) {
      const label = rec.verdict.title || rec.triggerId
      lines.push(`- ${rec.at} [${rec.source}] **${rec.verdict.category} → ${rec.verdict.decision}** ${label}${rec.replied ? ' (replied)' : ''}${rec.ticketId ? ` -> \`${rec.ticketId}\`` : ''}`)
    }
    lines.push('')
  }
  if (lessonsStats.exists) {
    lines.push('## Lessons', '')
    lines.push(
      `\`${lessonsStats.filePath}\`: ${lessonsStats.totalLines}/${lessonsStats.maxLines} lines${lessonsStats.overBudget ? ' (**over budget**)' : ''} · `
      + `${lessonsStats.entryCount} rules · ${lessonsStats.promotionCandidates.length} ready to promote · ${lessonsStats.staleCandidates.length} stale`,
      '',
    )
  }
  // An unaddressed message is assessed in every mode; `observe` records what `auto` would accept here, so a person can
  // read the judgements before any of them starts work.
  if (judged.length) {
    lines.push('## Unaddressed messages', '')
    for (const decision of judged) {
      const message = decision.triggerIds.map(id => triggers.get(id)?.text ?? '').join(' ')
      const what = decision.ticketId ? `ticket \`${decision.ticketId}\`` : decision.kind
      lines.push(`- ${decision.at} **${what}** — ${reasonText(decision.reason)}${message ? ` — “${message.replace(/\s+/g, ' ').slice(0, 80)}”` : ''}`)
    }
    lines.push('')
  }
  process.stdout.write(lines.join('\n'))
  return 0
}

async function cliAvailable(cli: string): Promise<boolean> {
  try {
    await run(cli, ['--version'], { timeoutMs: 5_000 })
    return true
  } catch {
    return false
  }
}

async function doctor(dir: string): Promise<number> {
  let settings
  try { settings = await readSettings(join(dir, SETTINGS_FILE)) } catch (error) { process.stderr.write(`${(error as Error).message}\n`); return 1 }
  const found = await installed()
  const lines = ['# Superagent doctor', '', '| Agent | Installed |', '| --- | --- |']
  for (const name of AGENT_NAMES) lines.push(`| ${name} | ${found[name] ? 'yes' : 'no'} |`)
  const chosen = settings.executor.agent as AgentName
  const assessor = settings.assess.agent as AgentName
  lines.push('', `Selected: **${chosen}**${found[chosen] ? '' : ' — not installed'} · Assessor: **${assessor}**${found[assessor] ? '' : ' — not installed'}`, '')
  if (settings.github) lines.push(`Repository: \`${settings.github.repository}\`, allowed logins: ${settings.github.allowed.join(', ') || '(none)'}`, '')
  if (settings.gitlab) lines.push(`GitLab project: \`${settings.gitlab.project}\` on \`${settings.gitlab.host}\`, allowed users: ${settings.gitlab.allowed.join(', ') || '(none)'}`, '')
  if (settings.twitter) lines.push(`Twitter query: \`${settings.twitter.query}\`, pollSeconds: ${settings.twitter.pollSeconds}`, '')

  const sourceClis: Array<[string, string]> = []
  if (settings.github?.enabled) sourceClis.push(['GitHub CLI', settings.github.cli])
  if (settings.gitlab?.enabled) sourceClis.push(['GitLab CLI', settings.gitlab.cli])
  if (settings.feishu?.enabled) sourceClis.push(['Feishu CLI', settings.feishu.cli])
  if (settings.twitter?.enabled) sourceClis.push(['Twitter CLI', settings.twitter.cli])
  if (sourceClis.length) {
    lines.push('| Source CLI | Binary | Available |', '| --- | --- | --- |')
    for (const [label, bin] of sourceClis) {
      lines.push(`| ${label} | \`${bin}\` | ${await cliAvailable(bin) ? 'yes' : 'no'} |`)
    }
    lines.push('')
  }

  lines.push(`Triage: ${settings.triage.enabled ? `enabled (${settings.triage.mode})` : 'disabled'} · Categories: ${settings.triage.categories.join(', ')}`, '')
  const lessonsStats = await new LessonsManager(settings.checkout, settings.stateDir, settings.lessons).stats()
  lines.push(`Lessons (\`${settings.lessons.file}\`): ${lessonsStats.exists ? `${lessonsStats.totalLines}/${lessonsStats.maxLines} lines, ${lessonsStats.entryCount} rules` : 'not created yet'}`, '')
  const lock = await readLock(settings.stateDir)
  if (lock) lines.push(`Poll lock: pid ${lock.pid} (${isProcessAlive(lock.pid) ? 'active' : 'stale'})`, '')

  const stateFound = await exists(settings.stateDir)
  lines.push(`State directory: \`${settings.stateDir}\`${stateFound ? '' : ' — missing, run `superagent init`'}`, '')
  process.stdout.write(lines.join('\n'))
  return found[chosen] ? 0 : 1
}

/** Runs one prompt on the configured agent and prints the report, which is how a person tests an installation. */
async function runOne(dir: string, prompt: string): Promise<number> {
  const settings = await readSettings(join(dir, SETTINGS_FILE))
  const runner = runnerFor(settings.executor.agent as AgentName, settings.executor.binary)
  const controller = new AbortController()
  process.on('SIGINT', () => controller.abort())
  const result = await runner.run({
    prompt: `${prompt}\n${reportInstructions()}`,
    cwd: resolve(dir),
    env: { ...process.env as Record<string, string> },
    signal: controller.signal,
    timeoutMs: settings.executor.timeoutMinutes * 60_000,
  })
  process.stdout.write(`${result.report?.summary ?? result.finalText}\n`)
  if (!result.ok) process.stderr.write(`The agent exited ${result.exitCode}.\n`)
  return result.ok ? 0 : 1
}

/** Runs the loop for one round or until interrupted, holding the state directory's lock for the whole run. */
async function poll(dir: string, once: boolean): Promise<number> {
  let settings
  try { settings = await readSettings(join(dir, SETTINGS_FILE)) } catch (error) { process.stderr.write(`${(error as Error).message}\n`); return 1 }
  let lock
  try {
    lock = await acquireLock(settings.stateDir)
  } catch (error) {
    if (error instanceof LockError) {
      process.stderr.write(`${error.message}\n`)
      return 1
    }
    throw error
  }
  const repo = new FileRepositories(settings.stateDir)
  await repo.open()
  const controller = new AbortController()
  process.on('SIGINT', () => controller.abort())
  const log = (line: string): void => { process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`) }
  try {
    await runLoop({ settings, repo, signal: controller.signal, log, ...once ? { once: true, finish: true } : {} })
    return 0
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 1
  } finally {
    await repo.flush()
    await lock.release()
  }
}

async function triageCmd(dir: string, rest: readonly string[]): Promise<number> {
  const asJson = rest.includes('--json')
  const sampleText = flagValue(rest, '--text')
  const settings = await readSettings(join(dir, SETTINGS_FILE)).catch(() => undefined)
  const stateDir = settings?.stateDir ?? await stateDirOf(dir)

  if (sampleText) {
    if (!settings) {
      process.stderr.write(`No configuration at ${join(dir, SETTINGS_FILE)}; run \`superagent init\` first.\n`)
      return 1
    }
    const source = (flagValue(rest, '--source') ?? 'github') as 'github' | 'gitlab' | 'feishu' | 'twitter'
    const trigger: Trigger = {
      id: key('dry-run', source, String(Date.now())),
      source,
      threads: [{ source, id: 'dry-run' }],
      actor: { source, id: 'cli-dry-run' },
      human: true,
      at: new Date().toISOString(),
      text: sampleText,
      meta: { triageCandidate: true },
    }
    const lessons = settings.lessons.enabled ? await new LessonsManager(settings.checkout, settings.stateDir, settings.lessons).summaryForPrompt() : []
    const prompt = composeTriagePrompt({ trigger, settings, standingTriage: await triageRules(), lessons })
    const verdict = await runTriageAgent(settings, prompt)
    const formattedReply = formatTriageReply(verdict, source)
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ verdict, formattedReply }, null, 2)}\n`)
    } else {
      process.stdout.write([
        `# Triage dry-run (${source})`,
        '',
        `- Category: **${verdict.category}**`,
        `- Decision: **${verdict.decision}**`,
        ...verdict.title ? [`- Title: ${verdict.title}`] : [],
        `- Priority: ${verdict.priority} · Confidence: ${verdict.confidence}`,
        ...verdict.analysis ? ['', '## Analysis', '', verdict.analysis] : [],
        ...verdict.plan ? ['', '## Plan', '', verdict.plan] : [],
        ...formattedReply ? ['', '## Reply preview', '', formattedReply] : [],
        '',
      ].join('\n'))
    }
    return 0
  }

  const limit = Number(flagValue(rest, '--limit') ?? 20)
  const store = new TriageStore(stateDir)
  const records = await store.list()
  const stats = await store.stats()
  const sliced = records.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 20)
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ stats, records: sliced }, null, 2)}\n`)
    return 0
  }
  const lines = [
    '# Superagent triage',
    '',
    `Total: ${stats.total} · Replied: ${stats.replied} · Implemented: ${stats.implemented}`,
    '',
  ]
  if (!sliced.length) {
    lines.push('No triage records yet.', '')
  } else {
    for (const rec of sliced) {
      lines.push(`- ${rec.at} [${rec.source}] **${rec.verdict.category} → ${rec.verdict.decision}** — ${rec.verdict.title || rec.verdict.reason || rec.triggerId}${rec.url ? ` (${rec.url})` : ''}`)
    }
    lines.push('')
  }
  process.stdout.write(lines.join('\n'))
  return 0
}

async function lessonsCmd(dir: string, rest: readonly string[]): Promise<number> {
  const settings = await readSettings(join(dir, SETTINGS_FILE)).catch(() => undefined)
  const lessonsConfig = settings?.lessons ?? defaultSettings(dir, homedir()).lessons
  const stateDir = settings?.stateDir ?? join(dir, '.superagent')
  const checkout = settings?.checkout ?? dir
  const manager = new LessonsManager(checkout, stateDir, lessonsConfig)
  const sub = rest.find(item => ['stats', 'list', 'add', 'prune'].includes(item)) ?? 'stats'
  const asJson = rest.includes('--json')

  if (sub === 'stats') {
    const st = await manager.stats()
    if (asJson) {
      process.stdout.write(`${JSON.stringify(st, null, 2)}\n`)
      return 0
    }
    const lines = [
      '# Superagent lessons',
      '',
      `- File: \`${st.filePath}\`${st.exists ? '' : ' (not created yet)'}`,
      `- Lines: ${st.totalLines}/${st.maxLines}${st.overBudget ? ' (**over budget**)' : ''}`,
      `- Rules: ${st.entryCount}`,
      ...st.reviewedThrough ? [`- Reviewed through: \`${st.reviewedThrough.sha}\`${st.reviewedThrough.date ? ` (${st.reviewedThrough.date})` : ''}`] : [],
      `- Ready to promote (>= ${lessonsConfig.promoteThreshold}×): ${st.promotionCandidates.length}`,
      `- Stale (>= ${lessonsConfig.staleDays}d at 1×): ${st.staleCandidates.length}`,
      '',
    ]
    process.stdout.write(lines.join('\n'))
    return 0
  }

  if (sub === 'list') {
    const raw = await manager.readRaw()
    if (!raw) {
      process.stdout.write(`No lessons file at ${manager.filePath()}.\n`)
      return 0
    }
    const doc = parseLessons(raw)
    const lines = [`# Rules in \`${lessonsConfig.file}\``, '']
    for (const section of doc.sections) {
      const entries = section.items.flatMap(item => item.kind === 'entry' ? [item.entry] : [])
      if (!entries.length) continue
      lines.push(`## ${section.heading}`, '')
      for (const entry of entries) {
        lines.push(`- [${entry.seen}×${entry.lastSeenAt ? ` ${entry.lastSeenAt}` : ''}] **${entry.title}**`)
      }
      lines.push('')
    }
    process.stdout.write(lines.join('\n'))
    return 0
  }

  if (sub === 'add') {
    const rule = flagValue(rest, '--rule')
    const why = flagValue(rest, '--why')
    const evidence = flagValue(rest, '--evidence')
    const section = flagValue(rest, '--section')
    if (!rule || !why) {
      process.stderr.write('Usage: superagent lessons [dir] add --rule "<rule>" --why "<reason>" [--evidence "<ref>"] [--section "<heading>"]\n')
      return 2
    }
    const res = await manager.record({ rule, why, ...evidence ? { evidence } : {}, ...section ? { section } : {} })
    process.stdout.write(`${res.action === 'bumped' ? 'Bumped' : 'Added'} "${res.rule}" (Seen ${res.seen}×)${res.promotedReady ? ' — ready for promotion' : ''}\n`)
    return 0
  }

  // sub === 'prune'
  if (rest.includes('--agent')) {
    if (!settings) {
      process.stderr.write(`No configuration at ${join(dir, SETTINGS_FILE)}; run \`superagent init\` first.\n`)
      return 1
    }
    const runner = runnerFor(settings.executor.agent as AgentName, settings.executor.binary)
    const res = await manager.pruneWithAgent(runner, { model: settings.executor.model })
    process.stdout.write(`${res.summary}\nLines: ${res.stats.totalLines}/${res.stats.maxLines}, Rules: ${res.stats.entryCount}\n`)
    return res.ran ? 0 : 1
  }

  const dryRun = rest.includes('--dry-run')
  const report = await manager.prune({ dryRun })
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ dryRun, ...report }, null, 2)}\n`)
    return 0
  }
  process.stdout.write([
    `# LESSONS.md prune${dryRun ? ' (dry-run)' : ''}`,
    '',
    `- Lines: ${report.beforeLines} -> ${report.afterLines}`,
    `- Merged duplicates: ${report.mergedCount}`,
    `- Promoted (${report.promoted.length}): ${report.promoted.join('; ') || 'none'}`,
    `- Archived/pruned (${report.pruned.length}): ${report.pruned.join('; ') || 'none'}`,
    ...report.reviewedThrough ? [`- Reviewed through: \`${report.reviewedThrough.sha}\` (${report.reviewedThrough.date})`] : [],
    '',
  ].join('\n'))
  return 0
}

async function logsCmd(rawArgs: readonly string[]): Promise<number> {
  let dir = process.cwd()
  let ticketId: string | undefined
  const firstPositional = rawArgs.find(item => !item.startsWith('-'))
  if (firstPositional) {
    const candidate = resolve(firstPositional)
    const isDir = await stat(candidate).then(s => s.isDirectory(), () => false)
    if (isDir) {
      dir = candidate
      const idx = rawArgs.indexOf(firstPositional)
      ticketId = rawArgs.slice(idx + 1).find(item => !item.startsWith('-'))
    } else {
      ticketId = firstPositional
    }
  }
  const stateDir = await stateDirOf(dir)
  const { tickets, exists: found } = await readState(stateDir)
  if (!found) {
    process.stdout.write(`No state directory yet. Run \`superagent init\` first.\n`)
    return 1
  }
  const tailLines = Number(flagValue(rawArgs, '--tail') ?? 80)

  if (ticketId) {
    const logPath = join(stateDir, 'tickets', ticketId, 'log.md')
    try {
      const content = await readFile(logPath, 'utf8')
      const lines = content.split('\n')
      const limit = Number.isFinite(tailLines) && tailLines > 0 ? tailLines : 80
      process.stdout.write(`${lines.slice(-limit).join('\n')}\n`)
      return 0
    } catch {
      process.stderr.write(`No log found for ticket ${ticketId} at ${logPath}.\n`)
      return 1
    }
  }

  const lines = ['# Superagent ticket logs', '']
  for (const ticket of [...tickets].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 20)) {
    const logPath = join(stateDir, 'tickets', ticket.id, 'log.md')
    const hasLog = await exists(logPath)
    const state = ticket.ended ? ticket.ended.outcome : (ticket.assignments.at(-1)?.state ?? 'open')
    lines.push(`- \`${ticket.id}\` (${state}) **${ticket.title}**${hasLog ? ` — \`${logPath}\`` : ' — (no log)'}`)
  }
  if (!tickets.length) lines.push('No tickets yet.')
  lines.push('')
  process.stdout.write(lines.join('\n'))
  return 0
}

const NON_DIR_WORDS = new Set(['stats', 'list', 'add', 'prune', 'github', 'gitlab', 'feishu', 'twitter'])

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv
  const dirOf = (index: number): string => rest[index] && !rest[index]!.startsWith('-') && !NON_DIR_WORDS.has(rest[index]!)
    ? resolve(rest[index]!)
    : process.cwd()
  switch (command) {
    case '--version': case '-v': case 'version':
      process.stdout.write(`superagent ${VERSION}\n`)
      return 0
    case 'init': return init(rest[0] ? resolve(rest[0]) : process.cwd())
    case 'setup': return setupSources(dirOf(0), rest)
    case 'status': return status(dirOf(0), rest)
    case 'doctor': return doctor(dirOf(0))
    case 'agents': process.stdout.write(`${AGENT_NAMES.join('\n')}\n`); return 0
    case 'poll': return poll(dirOf(0), rest.includes('--once'))
    case 'triage': return triageCmd(dirOf(0), rest)
    case 'lessons': return lessonsCmd(dirOf(0), rest)
    case 'logs': return logsCmd(rest)
    case 'run': {
      const index = rest.indexOf('-p')
      if (index < 0 || !rest[index + 1]) { process.stderr.write(USAGE + '\n'); return 2 }
      return runOne(dirOf(0), rest[index + 1]!)
    }
    case undefined: case '-h': case '--help': case 'help': process.stdout.write(USAGE + '\n'); return command ? 0 : 2
    default: process.stderr.write(`Unknown command: ${command}\n\n${USAGE}\n`); return 2
  }
}
