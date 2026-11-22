/**
 * Self-evolving repository lessons (`LESSONS.md`): parses rules with `Seen N× (YYYY-MM-DD)` counts,
 * records new lessons after implementations, bumps recurring traps, promotes `Seen >= threshold` rules
 * to `AGENTS.md`, archives stale singletons, and enforces `maxLines` so the rulebook stays crisp.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { AgentRunner } from './agents/types.ts'
import { run } from './infra/commands.ts'
import type { Lessons } from './settings.ts'

export interface LessonEntry {
  title: string
  bullets: string[]
  seen: number
  lastSeenAt?: string
  section: string
}

export type SectionItem =
  | { kind: 'prose'; text: string }
  | { kind: 'entry'; entry: LessonEntry }

export interface LessonSection {
  heading: string
  items: SectionItem[]
}

export interface LessonsDocument {
  reviewedThrough?: { sha: string; date: string }
  intro: string
  sections: LessonSection[]
}

export interface LessonsStats {
  exists: boolean
  filePath: string
  totalLines: number
  maxLines: number
  overBudget: boolean
  entryCount: number
  reviewedThrough?: { sha: string; date: string }
  promotionCandidates: LessonEntry[]
  staleCandidates: LessonEntry[]
  bySeenCount: Record<number, number>
}

export interface RecordLessonInput {
  rule: string
  why: string
  evidence?: string
  section?: string
  ticketId?: string
  date?: string
}

export interface RecordLessonResult {
  action: 'added' | 'bumped'
  rule: string
  seen: number
  promotedReady: boolean
}

export interface PruneReport {
  beforeLines: number
  afterLines: number
  mergedCount: number
  promoted: string[]
  pruned: string[]
  reviewedThrough?: { sha: string; date: string }
  changed: boolean
}

const REVIEWED_RE = /^<!--\s*reviewed-through:\s*(\S+)(?:\s*\(([^)]+)\))?\s*-->/i
const ENTRY_RE = /^\*\*(.+?)\*\*\s*$/
const SEEN_RE = /^-\s+Seen\s+(\d+)\s*[×x](?:\s*\((\d{4}-\d{2}-\d{2})\))?\.?\s*$/i

const DEFAULT_INTRO = [
  '# Lessons from this repository\'s work',
  '',
  'Operational rules learned from bugs, reviews, and implemented tickets. Read this before changing code.',
  '',
  '## How to use this file',
  '',
  '- Each rule is actionable, followed by why it matters and evidence.',
  '- `Seen N×` counts separate tasks. Rules seen 3+ times promote to `AGENTS.md`.',
  '- Keep this file concise and under its line budget: merge duplicates and prune stale single-occurrence notes.',
].join('\n')

function todayIso(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[`'"]/g, '')
    .replace(/[.,:;!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenJaccard(a: string, b: string): number {
  const words = (text: string) => new Set(normalizeTitle(text).split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean))
  const setA = words(a)
  const setB = words(b)
  if (setA.size < 3 || setB.size < 3) return 0
  // Rules referencing different numbers (e.g. phase/step/port numbers) must never be conflated.
  const numsA = [...setA].filter(token => /^\d+$/.test(token)).sort().join(',')
  const numsB = [...setB].filter(token => /^\d+$/.test(token)).sort().join(',')
  if (numsA !== numsB) return 0
  let intersection = 0
  for (const item of setA) if (setB.has(item)) intersection++
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

function sameRuleTitle(a: string, b: string): boolean {
  const normA = normalizeTitle(a)
  const normB = normalizeTitle(b)
  if (!normA || !normB) return false
  if (normA === normB) return true
  return tokenJaccard(a, b) >= 0.8
}

function formatBullet(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  return trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`
}

function ensurePeriod(title: string): string {
  const trimmed = title.trim().replace(/^\*\*|\*\*$/g, '').trim()
  return /[.!?。！？]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/** Parses a `LESSONS.md` document into intro, sections, prose blocks, and structured `LessonEntry` items. */
export function parseLessons(markdown: string): LessonsDocument {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let idx = 0
  let reviewedThrough: LessonsDocument['reviewedThrough']
  if (lines[0] && REVIEWED_RE.test(lines[0].trim())) {
    const match = REVIEWED_RE.exec(lines[0].trim())!
    reviewedThrough = { sha: match[1]!, date: (match[2] ?? '').trim() }
    idx = 1
  }

  const introLines: string[] = []
  while (idx < lines.length && !lines[idx]!.startsWith('## ')) {
    introLines.push(lines[idx]!)
    idx++
  }

  const sections: LessonSection[] = []
  while (idx < lines.length) {
    const headingLine = lines[idx]!
    const heading = headingLine.replace(/^##\s+/, '').trim()
    idx++
    const bodyLines: string[] = []
    while (idx < lines.length && !lines[idx]!.startsWith('## ')) {
      bodyLines.push(lines[idx]!)
      idx++
    }
    sections.push({ heading, items: parseSectionBody(heading, bodyLines) })
  }

  return {
    ...(reviewedThrough ? { reviewedThrough } : {}),
    intro: introLines.join('\n').trim(),
    sections,
  }
}

function parseSectionBody(section: string, lines: string[]): SectionItem[] {
  const items: SectionItem[] = []
  let proseBuf: string[] = []
  let i = 0

  const flushProse = (): void => {
    const text = proseBuf.join('\n').trim()
    proseBuf = []
    if (text) items.push({ kind: 'prose', text })
  }

  while (i < lines.length) {
    const line = lines[i]!
    const entryMatch = ENTRY_RE.exec(line.trim())
    if (!entryMatch) {
      proseBuf.push(line)
      i++
      continue
    }

    flushProse()
    const title = entryMatch[1]!.trim()
    const bullets: string[] = []
    let seen = 1
    let lastSeenAt: string | undefined
    let closedBySeen = false
    i++

    while (i < lines.length) {
      const current = lines[i]!
      const trimmed = current.trim()
      if (ENTRY_RE.test(trimmed)) break
      if (trimmed.startsWith('- ')) {
        if (closedBySeen) break
        const bulletLines = [current]
        i++
        while (i < lines.length) {
          const cont = lines[i]!
          const contTrimmed = cont.trim()
          if (!contTrimmed || contTrimmed.startsWith('- ') || ENTRY_RE.test(contTrimmed)) break
          if (/^\s+/.test(cont)) {
            bulletLines.push(cont)
            i++
          } else {
            break
          }
        }
        const rawBullet = bulletLines.join('\n')
        const seenMatch = SEEN_RE.exec(rawBullet.trim())
        if (seenMatch) {
          seen = Number(seenMatch[1])
          if (seenMatch[2]) lastSeenAt = seenMatch[2]
          closedBySeen = true
        } else {
          bullets.push(rawBullet)
        }
        continue
      }
      if (!trimmed) {
        // Peek past blank lines: if another `- ` bullet continues before any prose and not closed by Seen, keep going; otherwise end entry.
        let peek = i + 1
        while (peek < lines.length && !lines[peek]!.trim()) peek++
        if (!closedBySeen && peek < lines.length && lines[peek]!.trim().startsWith('- ')) {
          i = peek
          continue
        }
        i++
        break
      }
      // Non-bullet line directly inside an entry only breaks if already closed or prose starts.
      break
    }

    items.push({
      kind: 'entry',
      entry: {
        title,
        bullets,
        seen: Number.isFinite(seen) && seen > 0 ? seen : 1,
        ...(lastSeenAt ? { lastSeenAt } : {}),
        section,
      },
    })
  }

  flushProse()
  return items
}

/** Renders a parsed `LessonsDocument` back to clean markdown. */
export function renderLessons(doc: LessonsDocument): string {
  const parts: string[] = []
  if (doc.reviewedThrough) {
    const datePart = doc.reviewedThrough.date ? ` (${doc.reviewedThrough.date})` : ''
    parts.push(`<!-- reviewed-through: ${doc.reviewedThrough.sha}${datePart} -->`)
  }
  if (doc.intro) parts.push(doc.intro)

  for (const section of doc.sections) {
    if (!section.items.length) continue
    parts.push(`## ${section.heading}`)
    for (const item of section.items) {
      if (item.kind === 'prose') {
        parts.push(item.text)
      } else {
        const { entry } = item
        const seenLine = entry.lastSeenAt ? `- Seen ${entry.seen}× (${entry.lastSeenAt}).` : `- Seen ${entry.seen}×.`
        const block = [`**${entry.title}**`, ...entry.bullets, seenLine].join('\n')
        parts.push(block)
      }
    }
  }

  const out = parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return `${out}\n`
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, content, 'utf8')
  await rename(temp, path)
}

export class LessonsManager {
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly checkout: string,
    private readonly stateDir: string,
    private readonly config: Lessons,
  ) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work)
    this.writeQueue = next.catch(() => {})
    return next
  }

  filePath(): string {
    return resolve(this.checkout, this.config.file)
  }

  private historyPath(): string {
    return join(this.stateDir, 'lessons', 'history.jsonl')
  }

  private archivePath(): string {
    return join(this.stateDir, 'lessons', 'archive.md')
  }

  async readRaw(): Promise<string | undefined> {
    try {
      return await readFile(this.filePath(), 'utf8')
    } catch {
      return undefined
    }
  }

  async stats(now = new Date()): Promise<LessonsStats> {
    const path = this.filePath()
    const raw = await this.readRaw()
    if (raw === undefined) {
      return {
        exists: false,
        filePath: path,
        totalLines: 0,
        maxLines: this.config.maxLines,
        overBudget: false,
        entryCount: 0,
        promotionCandidates: [],
        staleCandidates: [],
        bySeenCount: {},
      }
    }

    const doc = parseLessons(raw)
    const entries = doc.sections.flatMap(section =>
      section.items.flatMap(item => item.kind === 'entry' ? [item.entry] : []),
    )
    const totalLines = raw.split('\n').length
    const cutoffMs = now.getTime() - this.config.staleDays * 86_400_000
    const bySeenCount: Record<number, number> = {}
    const promotionCandidates: LessonEntry[] = []
    const staleCandidates: LessonEntry[] = []

    for (const entry of entries) {
      bySeenCount[entry.seen] = (bySeenCount[entry.seen] ?? 0) + 1
      if (entry.seen >= this.config.promoteThreshold) promotionCandidates.push(entry)
      if (entry.seen === 1 && entry.lastSeenAt) {
        const seenMs = Date.parse(entry.lastSeenAt)
        if (Number.isFinite(seenMs) && seenMs < cutoffMs) staleCandidates.push(entry)
      }
    }

    return {
      exists: true,
      filePath: path,
      totalLines,
      maxLines: this.config.maxLines,
      overBudget: totalLines > this.config.maxLines,
      entryCount: entries.length,
      ...(doc.reviewedThrough ? { reviewedThrough: doc.reviewedThrough } : {}),
      promotionCandidates,
      staleCandidates,
      bySeenCount,
    }
  }

  /** Returns compact rule summaries for injection into triage and implementation prompts. */
  async summaryForPrompt(maxEntries = 20): Promise<string[]> {
    const raw = await this.readRaw()
    if (!raw) return []
    const doc = parseLessons(raw)
    const entries = doc.sections.flatMap(section =>
      section.items.flatMap(item => item.kind === 'entry' ? [item.entry] : []),
    )
    return entries
      .sort((a, b) => b.seen - a.seen || (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))
      .slice(0, maxEntries)
      .map(entry => {
        const firstReason = entry.bullets[0]?.replace(/^-\s+/, '').replace(/\s+/g, ' ').trim().slice(0, 140)
        return `- [${entry.seen}×] **${entry.title}**${firstReason ? ` — ${firstReason}` : ''}`
      })
  }

  /** Records a new lesson or bumps an existing matching rule in `LESSONS.md`. */
  async record(input: RecordLessonInput): Promise<RecordLessonResult> {
    return this.serialize(() => this.recordUnlocked(input))
  }

  private async recordUnlocked(input: RecordLessonInput): Promise<RecordLessonResult> {
    const today = input.date ?? todayIso()
    const ruleTitle = ensurePeriod(input.rule)
    const raw = await this.readRaw()
    const doc = raw !== undefined ? parseLessons(raw) : parseLessons(DEFAULT_INTRO)

    const evidenceParts = [
      input.why.trim(),
      input.evidence?.trim() ? `Evidence: ${input.evidence.trim()}` : '',
    ].filter(Boolean)
    const evidenceBullet = formatBullet(evidenceParts.join(' '))

    // Search for an existing matching entry across all sections.
    for (const section of doc.sections) {
      for (const item of section.items) {
        if (item.kind !== 'entry') continue
        if (!sameRuleTitle(item.entry.title, ruleTitle)) continue
        item.entry.seen += 1
        item.entry.lastSeenAt = today
        if (evidenceBullet) {
          const normBullet = normalizeTitle(evidenceBullet)
          const hasSimilar = item.entry.bullets.some(b => normalizeTitle(b) === normBullet || normalizeTitle(b).includes(normBullet))
          if (!hasSimilar) item.entry.bullets.push(evidenceBullet)
        }
        await atomicWrite(this.filePath(), renderLessons(doc))
        await this.appendHistory({
          at: new Date().toISOString(),
          action: 'bumped',
          rule: item.entry.title,
          seen: item.entry.seen,
          ...(input.ticketId ? { ticketId: input.ticketId } : {}),
        })
        return {
          action: 'bumped',
          rule: item.entry.title,
          seen: item.entry.seen,
          promotedReady: item.entry.seen >= this.config.promoteThreshold,
        }
      }
    }

    const sectionName = input.section?.trim() || 'Implementation lessons'
    let targetSection = doc.sections.find(s => s.heading.toLowerCase() === sectionName.toLowerCase())
    if (!targetSection) {
      targetSection = { heading: sectionName, items: [] }
      const openIdx = doc.sections.findIndex(s => s.heading.toLowerCase().startsWith('open work'))
      if (openIdx >= 0) doc.sections.splice(openIdx, 0, targetSection)
      else doc.sections.push(targetSection)
    }

    targetSection.items.push({
      kind: 'entry',
      entry: {
        title: ruleTitle,
        bullets: evidenceBullet ? [evidenceBullet] : [],
        seen: 1,
        lastSeenAt: today,
        section: targetSection.heading,
      },
    })

    await atomicWrite(this.filePath(), renderLessons(doc))
    await this.appendHistory({
      at: new Date().toISOString(),
      action: 'added',
      rule: ruleTitle,
      seen: 1,
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
    })
    return {
      action: 'added',
      rule: ruleTitle,
      seen: 1,
      promotedReady: 1 >= this.config.promoteThreshold,
    }
  }

  /** Appends an honest `no_lesson` entry to the durable history log. */
  async recordNoLesson(input: { ticketId: string; reason: string; date?: string }): Promise<void> {
    await this.appendHistory({
      at: input.date ?? new Date().toISOString(),
      action: 'no_lesson',
      ticketId: input.ticketId,
      reason: input.reason,
    })
  }

  private async appendHistory(entry: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.historyPath()), { recursive: true })
    await appendFile(this.historyPath(), `${JSON.stringify(entry)}\n`, 'utf8')
  }

  /** True when `LESSONS.md` exists and is over budget or due by `pruneIntervalDays`. */
  async dueForPrune(lastPrunedAt?: string, now = new Date()): Promise<boolean> {
    const st = await this.stats(now)
    if (!st.exists) return false
    if (st.overBudget) return true
    if (!lastPrunedAt) return true
    const lastMs = Date.parse(lastPrunedAt)
    if (!Number.isFinite(lastMs)) return true
    return now.getTime() - lastMs >= this.config.pruneIntervalDays * 86_400_000
  }

  /**
   * Deduplicates rules, promotes rules seen `>= promoteThreshold` to `promoteTo`, archives stale `Seen 1×` rules,
   * enforces `maxLines`, and updates `reviewed-through`.
   */
  async prune(options: { dryRun?: boolean; now?: Date; headSha?: string } = {}): Promise<PruneReport> {
    return this.serialize(() => this.pruneUnlocked(options))
  }

  private async pruneUnlocked(options: { dryRun?: boolean; now?: Date; headSha?: string } = {}): Promise<PruneReport> {
    const now = options.now ?? new Date()
    const today = todayIso(now)
    const raw = await this.readRaw()
    if (raw === undefined) {
      return { beforeLines: 0, afterLines: 0, mergedCount: 0, promoted: [], pruned: [], changed: false }
    }

    const beforeLines = raw.split('\n').length
    const doc = parseLessons(raw)
    let mergedCount = 0
    const promoted: string[] = []
    const pruned: string[] = []
    const archivedEntries: Array<{ entry: LessonEntry; reason: string }> = []

    // 1. Deduplicate entries across all sections, keeping the first occurrence and merging bullets + seen counts.
    const seenEntries: LessonEntry[] = []
    for (const section of doc.sections) {
      const nextItems: SectionItem[] = []
      for (const item of section.items) {
        if (item.kind !== 'entry') {
          nextItems.push(item)
          continue
        }
        const match = seenEntries.find(existing => sameRuleTitle(existing.title, item.entry.title))
        if (!match) {
          seenEntries.push(item.entry)
          nextItems.push(item)
          continue
        }
        mergedCount += 1
        match.seen += item.entry.seen
        if (item.entry.lastSeenAt && (!match.lastSeenAt || item.entry.lastSeenAt > match.lastSeenAt)) {
          match.lastSeenAt = item.entry.lastSeenAt
        }
        for (const bullet of item.entry.bullets) {
          const norm = normalizeTitle(bullet)
          if (!match.bullets.some(existing => normalizeTitle(existing) === norm)) {
            match.bullets.push(bullet)
          }
        }
      }
      section.items = nextItems
    }

    // 2. Promote entries with seen >= promoteThreshold to promoteTo (e.g. AGENTS.md).
    const promotedEntries: LessonEntry[] = []
    for (const section of doc.sections) {
      const nextItems: SectionItem[] = []
      for (const item of section.items) {
        if (item.kind === 'entry' && item.entry.seen >= this.config.promoteThreshold) {
          promotedEntries.push(item.entry)
          promoted.push(item.entry.title)
        } else {
          nextItems.push(item)
        }
      }
      section.items = nextItems
    }

    if (promotedEntries.length && this.config.promoteTo && !options.dryRun) {
      await this.promoteEntries(promotedEntries, today)
    }

    if (promotedEntries.length) {
      const promoteHeading = this.config.promoteTo ? `Promoted to ${this.config.promoteTo}` : 'Promoted rules'
      let target = doc.sections.find(s => s.heading.toLowerCase() === promoteHeading.toLowerCase())
      if (!target) {
        target = { heading: promoteHeading, items: [] }
        doc.sections.push(target)
      }
      const existingText = target.items.map(i => i.kind === 'prose' ? i.text : i.entry.title).join('\n')
      const addedLines = promotedEntries
        .filter(e => !normalizeTitle(existingText).includes(normalizeTitle(e.title)))
        .map(e => `- **${e.title}** (seen ${e.seen}×, promoted ${today})`)
      if (addedLines.length) {
        target.items.push({ kind: 'prose', text: addedLines.join('\n') })
      }
    }

    // 3. Archive stale Seen 1× entries older than staleDays.
    const cutoffMs = now.getTime() - this.config.staleDays * 86_400_000
    for (const section of doc.sections) {
      const nextItems: SectionItem[] = []
      for (const item of section.items) {
        if (item.kind === 'entry' && item.entry.seen === 1 && item.entry.lastSeenAt) {
          const seenMs = Date.parse(item.entry.lastSeenAt)
          if (Number.isFinite(seenMs) && seenMs < cutoffMs) {
            pruned.push(item.entry.title)
            archivedEntries.push({ entry: item.entry, reason: `stale (>${this.config.staleDays}d)` })
            continue
          }
        }
        nextItems.push(item)
      }
      section.items = nextItems
    }

    // Remove empty sections.
    doc.sections = doc.sections.filter(section => section.items.length > 0)

    // 4. Update reviewed-through before budget trimming so the comment itself counts toward maxLines.
    const sha = options.headSha ?? await this.currentHeadSha()
    if (sha) {
      doc.reviewedThrough = { sha, date: today }
    }

    // 5. Enforce maxLines budget.
    let rendered = renderLessons(doc)
    while (rendered.split('\n').length > this.config.maxLines) {
      // Phase A: trim extra bullets on oldest Seen 1× entries (leaving at least 1 bullet).
      const trimmable = this.collectEntries(doc)
        .filter(e => e.seen === 1 && e.bullets.length > 1)
        .sort((a, b) => (a.lastSeenAt ?? '').localeCompare(b.lastSeenAt ?? ''))[0]
      if (trimmable) {
        trimmable.bullets.pop()
        rendered = renderLessons(doc)
        continue
      }

      // Phase B: archive oldest entry with the lowest Seen count.
      const candidate = this.collectEntries(doc)
        .sort((a, b) => a.seen - b.seen || (a.lastSeenAt ?? '').localeCompare(b.lastSeenAt ?? ''))[0]
      if (!candidate) break
      this.removeEntry(doc, candidate)
      doc.sections = doc.sections.filter(section => section.items.length > 0)
      pruned.push(candidate.title)
      archivedEntries.push({ entry: candidate, reason: `line budget (>${this.config.maxLines} lines)` })
      rendered = renderLessons(doc)
    }

    const afterLines = rendered.split('\n').length
    const changed = rendered !== raw

    if (!options.dryRun) {
      if (archivedEntries.length) {
        await mkdir(dirname(this.archivePath()), { recursive: true })
        const archiveBlock = archivedEntries.map(({ entry, reason }) => {
          const seenLine = entry.lastSeenAt ? `- Seen ${entry.seen}× (${entry.lastSeenAt}).` : `- Seen ${entry.seen}×.`
          return `<!-- archived ${today}: ${reason} -->\n**${entry.title}**\n${[...entry.bullets, seenLine].join('\n')}`
        }).join('\n\n')
        await appendFile(this.archivePath(), `${archiveBlock}\n\n`, 'utf8')
      }
      if (changed) await atomicWrite(this.filePath(), rendered)
      if (mergedCount > 0 || promoted.length > 0 || pruned.length > 0) {
        await this.appendHistory({
          at: now.toISOString(),
          action: 'pruned',
          beforeLines,
          afterLines,
          mergedCount,
          promoted,
          pruned,
        })
      }
    }

    return {
      beforeLines,
      afterLines,
      mergedCount,
      promoted,
      pruned,
      ...(doc.reviewedThrough ? { reviewedThrough: doc.reviewedThrough } : {}),
      changed,
    }
  }

  /** Optionally delegates semantic deduplication & commit review to a coding agent, then enforces deterministic bounds. */
  async pruneWithAgent(
    runner: AgentRunner,
    options: { model?: string; signal?: AbortSignal } = {},
  ): Promise<{ ran: boolean; summary: string; stats: LessonsStats }> {
    const raw = await this.readRaw()
    if (!raw) return { ran: false, summary: 'No LESSONS.md file found.', stats: await this.stats() }
    const prompt = [
      `Review and clean up \`${this.config.file}\` in this repository.`,
      '',
      'Rules:',
      `- Keep \`${this.config.file}\` under ${this.config.maxLines} lines.`,
      '- Merge semantic duplicates (combining `Seen` counts and keeping concrete evidence).',
      '- Remove rules that no longer hold in the current codebase.',
      `- Move rules with \`Seen ${this.config.promoteThreshold}×\` or higher to \`${this.config.promoteTo || 'AGENTS.md'}\` and leave a 1-line pointer.`,
      '- Update the `<!-- reviewed-through: <short-sha> (YYYY-MM-DD) -->` comment at the top to the current HEAD commit.',
      '- Write `.superagent/report.json` with `{"summary": "...", "state": "ready"}`.',
    ].join('\n')
    const result = await runner.run({
      prompt,
      cwd: this.checkout,
      env: { ...process.env as Record<string, string> },
      signal: options.signal ?? AbortSignal.timeout(180_000),
      timeoutMs: 180_000,
      model: options.model,
      readOnly: false,
    })
    await this.prune({ dryRun: false })
    return {
      ran: result.ok,
      summary: result.report?.summary ?? result.finalText ?? 'Pruned LESSONS.md.',
      stats: await this.stats(),
    }
  }

  private collectEntries(doc: LessonsDocument): LessonEntry[] {
    return doc.sections.flatMap(section =>
      section.items.flatMap(item => item.kind === 'entry' ? [item.entry] : []),
    )
  }

  private removeEntry(doc: LessonsDocument, target: LessonEntry): void {
    for (const section of doc.sections) {
      section.items = section.items.filter(item => !(item.kind === 'entry' && item.entry === target))
    }
  }

  private async promoteEntries(entries: LessonEntry[], today: string): Promise<void> {
    const targetPath = resolve(this.checkout, this.config.promoteTo)
    let existing = ''
    try {
      existing = await readFile(targetPath, 'utf8')
    } catch {
      existing = '# Repository Rules\n'
    }
    const existingNorm = normalizeTitle(existing)
    const toAdd = entries.filter(entry => !existingNorm.includes(normalizeTitle(entry.title)))
    if (!toAdd.length) return

    const blocks = toAdd.map(entry => {
      const seenLine = `- Promoted from \`${this.config.file}\` after ${entry.seen}× (${today}).`
      return [`**${entry.title}**`, ...entry.bullets, seenLine].join('\n')
    })

    const heading = '## Promoted lessons'
    let updated: string
    if (existing.includes(heading)) {
      updated = `${existing.trimEnd()}\n\n${blocks.join('\n\n')}\n`
    } else {
      updated = `${existing.trimEnd()}\n\n${heading}\n\n${blocks.join('\n\n')}\n`
    }
    await atomicWrite(targetPath, updated)
  }

  private async currentHeadSha(): Promise<string | undefined> {
    try {
      const sha = await run('git', ['-C', this.checkout, 'rev-parse', '--short', 'HEAD'], { timeoutMs: 5_000 })
      return sha.trim() || undefined
    } catch {
      return undefined
    }
  }
}
