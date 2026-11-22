/**
 * Proves the self-evolving `LESSONS.md` lifecycle:
 * - parses the real repository LESSONS.md format cleanly
 * - records new lessons and bumps Seen N× counts on duplicates
 * - promotes Seen >= 3× rules into AGENTS.md idempotently
 * - archives stale Seen 1× entries to stateDir/lessons/archive.md and enforces maxLines
 * - triggers periodic pruning inside runLoop()
 */
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { LessonsManager, parseLessons, renderLessons } from '../src/lessons.ts'
import { SettingsSchema } from '../src/settings.ts'
import { FileRepositories } from '../src/state/files.ts'
import { runLoop } from '../src/runner.ts'

const dirs: string[] = []
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

const defaultLessonsConfig = () => SettingsSchema.parse({ stateDir: '/tmp/s', checkout: '/tmp/c' }).lessons

describe('LESSONS.md parser and manager', () => {
  it('parses the repository LESSONS.md cleanly and preserves structure', async () => {
    const raw = await readFile(new URL('../LESSONS.md', import.meta.url), 'utf8')
    const doc = parseLessons(raw)
    expect(doc.reviewedThrough?.sha).toBe('969e797')
    expect(doc.sections.length).toBeGreaterThanOrEqual(4)
    const entries = doc.sections.flatMap(s => s.items.filter(i => i.kind === 'entry'))
    expect(entries.length).toBeGreaterThan(10)
    const rendered = renderLessons(doc)
    expect(rendered).toContain('<!-- reviewed-through: 969e797 (2026-11-15) -->')
    expect(rendered).toContain('## Open work these lessons name')
  })

  it('records new lessons, bumps duplicates, promotes 3x rules to AGENTS.md, and enforces maxLines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-lessons-'))
    dirs.push(root)
    const stateDir = join(root, 'state')
    await writeFile(join(root, 'AGENTS.md'), '# Working rules\n\nFollow existing checks.\n', 'utf8')

    const config = {
      ...defaultLessonsConfig(),
      maxLines: 45,
      staleDays: 30,
      promoteThreshold: 3,
      promoteTo: 'AGENTS.md',
    }
    const manager = new LessonsManager(root, stateDir, config)

    // 1. Add a new rule and bump it to 3×
    const r1 = await manager.record({
      rule: 'Verify JSON parser with empty arrays',
      why: 'Empty arrays threw TypeError.',
      evidence: 'ticket-1',
      date: '2026-11-01',
    })
    expect(r1).toEqual({ action: 'added', rule: 'Verify JSON parser with empty arrays.', seen: 1, promotedReady: false })

    const r2 = await manager.record({
      rule: 'Verify JSON parser with empty arrays.',
      why: 'Hit again on nested config.',
      evidence: 'ticket-2',
      date: '2026-11-10',
    })
    expect(r2.action).toBe('bumped')
    expect(r2.seen).toBe(2)

    const r3 = await manager.record({
      rule: 'Verify JSON parser with empty arrays',
      why: 'Third occurrence.',
      evidence: 'ticket-3',
      date: '2026-11-20',
    })
    expect(r3.seen).toBe(3)
    expect(r3.promotedReady).toBe(true)

    // 2. Add a stale singleton and several filler rules to push over maxLines
    await manager.record({ rule: 'Old stale rule', why: 'Old trap.', evidence: 'old-ticket', date: '2026-01-01' })
    for (let i = 1; i <= 12; i++) {
      await manager.record({
        rule: `Budget filler rule ${i}`,
        why: `Reason ${i} for budget test.`,
        evidence: `filler-${i}`,
        date: `2026-11-${String(10 + i).padStart(2, '0')}`,
      })
    }

    const beforeStats = await manager.stats(new Date('2026-11-22T00:00:00Z'))
    expect(beforeStats.overBudget).toBe(true)
    expect(beforeStats.promotionCandidates).toHaveLength(1)
    expect(beforeStats.staleCandidates).toHaveLength(1)

    // 3. Dry run leaves files untouched
    const dry = await manager.prune({ dryRun: true, now: new Date('2026-11-22T00:00:00Z'), headSha: 'abc1234' })
    expect(dry.promoted).toContain('Verify JSON parser with empty arrays.')
    expect(dry.pruned).toContain('Old stale rule.')
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).not.toContain('Verify JSON parser with empty arrays.')

    // 4. Real prune promotes to AGENTS.md, archives stale/excess entries, enforces maxLines, updates reviewed-through
    const report = await manager.prune({ now: new Date('2026-11-22T00:00:00Z'), headSha: 'abc1234' })
    expect(report.afterLines).toBeLessThanOrEqual(45)
    expect(report.promoted).toEqual(['Verify JSON parser with empty arrays.'])
    expect(report.reviewedThrough).toEqual({ sha: 'abc1234', date: '2026-11-22' })

    const agentsText = await readFile(join(root, 'AGENTS.md'), 'utf8')
    expect(agentsText).toContain('## Promoted lessons')
    expect(agentsText).toContain('**Verify JSON parser with empty arrays.**')

    // Prune is idempotent for AGENTS.md promotion
    await manager.prune({ now: new Date('2026-11-22T00:00:00Z'), headSha: 'abc1234' })
    const agentsTextAgain = await readFile(join(root, 'AGENTS.md'), 'utf8')
    expect(agentsTextAgain.match(/Verify JSON parser with empty arrays\./g)).toHaveLength(1)

    const archive = await readFile(join(stateDir, 'lessons', 'archive.md'), 'utf8')
    expect(archive).toContain('Old stale rule.')
  })

  it('prunes over-budget LESSONS.md automatically inside runLoop()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-lessons-loop-'))
    dirs.push(root)
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    execFileSync('git', ['-C', root, 'init', '-q'], { stdio: 'ignore' })
    execFileSync('git', ['-C', root, '-c', 'user.email=a@example.com', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-m', 'init'], { stdio: 'ignore' })

    const gh = join(bin, 'gh')
    await writeFile(gh, `#!/bin/sh
case "$1 $2" in
  "api user") echo '{"login":"bot"}' ;;
  "api notifications"*) echo '[]' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
    await chmod(gh, 0o755)

    const manager = new LessonsManager(root, join(root, 'state'), { ...defaultLessonsConfig(), maxLines: 40 })
    for (let i = 1; i <= 10; i++) {
      await manager.record({ rule: `Loop rule ${i}`, why: `Why ${i}`, evidence: `e-${i}`, date: '2026-11-01' })
    }
    expect((await readFile(join(root, 'LESSONS.md'), 'utf8')).split('\n').length).toBeGreaterThan(40)

    const settings = SettingsSchema.parse({
      stateDir: join(root, 'state'),
      checkout: root,
      github: { enabled: true, repository: 'acme/widgets', cli: gh, allowed: [], pollOpenIssues: false },
      lessons: { enabled: true, maxLines: 40, pruneIntervalDays: 7 },
      executor: { agent: 'codex', binary: join(bin, 'no-agent') },
    })
    const repo = new FileRepositories(settings.stateDir)
    await repo.open()

    const logs: string[] = []
    await runLoop({ settings, repo, signal: new AbortController().signal, log: line => logs.push(line), once: true, finish: true })

    expect((await readFile(join(root, 'LESSONS.md'), 'utf8')).split('\n').length).toBeLessThanOrEqual(40)
    expect(logs.some(line => line.includes('Pruned LESSONS.md'))).toBe(true)
    expect(repo.getMeta<string>('lessons:lastPrunedAt')).toBeTruthy()
  }, 30_000)
})
