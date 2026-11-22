/**
 * Durable timers engine for proactive and autonomous agent runs.
 *
 * Implements the "Timers" primitive from Anthropic's "Building always-on agents":
 * 1) Follow-ups: Short-term checkpoints scheduled by the agent or tickets (e.g. check CI in 15m).
 * 2) Schedules: Recurring cron/interval-based jobs (e.g. daily standup, repo hygiene).
 *
 * Expired timers generate synthetic events for the Event Inbox, allowing the agent to sleep between runs.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Timer {
  id: string
  kind: 'followup' | 'schedule'
  dueAt: string // ISO timestamp
  ticketId?: string
  cron?: string
  intervalMinutes?: number
  prompt: string
  createdAt: string
  lastRunAt?: string
}

export class TimerStore {
  constructor(private readonly dir: string) {}

  private timersDir(): string {
    return join(this.dir, 'timers')
  }

  async init(): Promise<void> {
    await mkdir(this.timersDir(), { recursive: true })
  }

  async list(): Promise<Timer[]> {
    await this.init()
    const entries = await readdir(this.timersDir()).catch(() => [])
    const timers: Timer[] = []
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      try {
        const raw = await readFile(join(this.timersDir(), entry), 'utf8')
        timers.push(JSON.parse(raw) as Timer)
      } catch { /* skip corrupted file */ }
    }
    return timers.sort((a, b) => a.dueAt.localeCompare(b.dueAt))
  }

  async save(timer: Timer): Promise<void> {
    await this.init()
    const path = join(this.timersDir(), `${timer.id}.json`)
    await writeFile(path, JSON.stringify(timer, null, 2), 'utf8')
  }

  async remove(id: string): Promise<void> {
    await this.init()
    await rm(join(this.timersDir(), `${id}.json`), { force: true })
  }

  async getDue(now = new Date()): Promise<Timer[]> {
    const all = await this.list()
    const nowIso = now.toISOString()
    return all.filter(timer => timer.dueAt <= nowIso)
  }

  /**
   * Advances a recurring schedule timer or removes a one-shot follow-up timer.
   */
  async processDue(timer: Timer, now = new Date()): Promise<void> {
    if (timer.kind === 'schedule' && timer.cron) {
      const nextDue = nextCronDate(timer.cron, now).toISOString()
      const updated: Timer = {
        ...timer,
        dueAt: nextDue,
        lastRunAt: now.toISOString(),
      }
      await this.save(updated)
    } else if (timer.kind === 'schedule' && timer.intervalMinutes && timer.intervalMinutes > 0) {
      const nextDue = new Date(now.getTime() + timer.intervalMinutes * 60_000).toISOString()
      const updated: Timer = {
        ...timer,
        dueAt: nextDue,
        lastRunAt: now.toISOString(),
      }
      await this.save(updated)
    } else {
      // One-shot timer: clean up after firing
      await this.remove(timer.id)
    }
  }

  /**
   * Synchronizes configured recurring schedules from `settings.timers.schedules` into `timers/`,
   * preserving existing `dueAt` / `lastRunAt` for unchanged schedules and leaving `followup` timers untouched.
   */
  async syncSchedules(
    schedules: readonly { id: string; cron?: string; intervalMinutes?: number; prompt: string }[],
    now = new Date(),
  ): Promise<void> {
    const existing = await this.list()
    const byId = new Map(existing.map(item => [item.id, item]))
    const configuredIds = new Set(schedules.map(s => `schedule-${s.id}`))

    for (const timer of existing) {
      if (timer.kind === 'schedule' && timer.id.startsWith('schedule-') && !configuredIds.has(timer.id)) {
        await this.remove(timer.id)
      }
    }

    for (const schedule of schedules) {
      const id = `schedule-${schedule.id}`
      const prev = byId.get(id)
      if (!schedule.cron && (!schedule.intervalMinutes || schedule.intervalMinutes <= 0)) continue

      const sameSpec = prev
        && prev.cron === schedule.cron
        && prev.intervalMinutes === schedule.intervalMinutes
        && prev.prompt === schedule.prompt
      if (sameSpec) continue

      const dueAt = schedule.cron
        ? nextCronDate(schedule.cron, now).toISOString()
        : new Date(now.getTime() + schedule.intervalMinutes! * 60_000).toISOString()

      await this.save({
        id,
        kind: 'schedule',
        ...schedule.cron ? { cron: schedule.cron } : {},
        ...schedule.intervalMinutes ? { intervalMinutes: schedule.intervalMinutes } : {},
        dueAt: prev?.dueAt ?? dueAt,
        prompt: schedule.prompt,
        createdAt: prev?.createdAt ?? now.toISOString(),
        ...prev?.lastRunAt ? { lastRunAt: prev.lastRunAt } : {},
      })
    }
  }
}

function parseCronField(expr: string, min: number, max: number, mapValue?: (n: number) => number): Set<number> {
  const values = new Set<number>()
  for (const rawPart of expr.split(',')) {
    const part = rawPart.trim()
    if (!part) throw new Error(`Invalid cron field: ${expr}`)
    const [rangePart, stepStr] = part.split('/')
    const step = stepStr ? Number(stepStr) : 1
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid cron step: ${expr}`)

    let start = min
    let end = max
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const [aStr, bStr] = rangePart!.split('-')
        start = Number(aStr)
        end = Number(bStr)
      } else {
        start = Number(rangePart)
        end = stepStr ? max : start
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid cron range: ${expr}`)
      }
    }

    for (let v = start; v <= end; v += step) {
      const mapped = mapValue ? mapValue(v) : v
      if (mapped < min || mapped > max) throw new Error(`Cron value ${v} out of range [${min}, ${max}]`)
      values.add(mapped)
    }
  }
  return values
}

/** Computes the next wall-clock timestamp matching a standard 5-field cron expression after `after`. */
export function nextCronDate(expression: string, after = new Date()): Date {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`Expected 5-field cron expression, got: ${expression}`)
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields as [string, string, string, string, string]

  const minutes = parseCronField(minExpr, 0, 59)
  const hours = parseCronField(hourExpr, 0, 23)
  const doms = parseCronField(domExpr, 1, 31)
  const months = parseCronField(monExpr, 1, 12)
  const dows = parseCronField(dowExpr, 0, 6, v => (v === 7 ? 0 : v))
  const domWildcard = domExpr.trim() === '*'
  const dowWildcard = dowExpr.trim() === '*'

  const candidate = new Date(after.getTime())
  candidate.setSeconds(0, 0)
  candidate.setMinutes(candidate.getMinutes() + 1)

  const limit = 366 * 24 * 60
  for (let i = 0; i < limit; i++) {
    const mon = candidate.getMonth() + 1
    const dom = candidate.getDate()
    const dow = candidate.getDay()
    const hr = candidate.getHours()
    const min = candidate.getMinutes()

    const dayMatches = domWildcard && dowWildcard
      ? true
      : domWildcard
        ? dows.has(dow)
        : dowWildcard
          ? doms.has(dom)
          : (doms.has(dom) || dows.has(dow))

    if (months.has(mon) && dayMatches && hours.has(hr) && minutes.has(min)) {
      return candidate
    }
    candidate.setMinutes(candidate.getMinutes() + 1)
  }
  throw new Error(`Could not find next cron run within 1 year for: ${expression}`)
}
