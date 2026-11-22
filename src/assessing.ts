/**
 * The bridge between the Engine and an assessor: the model's judgement comes back asynchronously, and a round records it
 * as a Decision.
 *
 * An addressed request never reaches the model: a person named the agent, so nothing is in doubt, and an installation
 * with no assessor still runs the requests people make of it.
 */
import type { Assessment, Assessor, Candidate, Outcome } from './core/index.ts'
import { assessmentOutcome, UNASKED_RULE } from './policy.ts'
import type { Settings } from './settings.ts'

/** An assessment's verdict, which a round records as a Decision on the Trigger it judged. */
export type Decided = { triggerId: string; outcome: Outcome }

/** The name an addressed request gives its ticket: its first line without the mentions, short enough for a branch. */
export function named(candidate: Candidate): { title: string } {
  const text = candidate.triggers[0]?.text ?? ''
  return { title: text.split('\n')[0]!.replace(/@[\w-]+/g, '').trim().slice(0, 60) || 'Request' }
}

/**
 * The Assessor a loop installs: it judges each candidate in one model call, in flight beside the rounds.
 *
 * The call is asynchronous so a slow assessment never holds up a Source. Its outcome is a decision the loop makes: the
 * loop keeps one Engine across rounds, and a command run from this callback would see a Thread the round in flight is in
 * the middle of changing. A verdict for an Eval that ended meanwhile is dropped, and its requeued Triggers get a fresh one.
 */
export function assessing(options: {
  settings: () => Settings
  next: (candidate: Candidate) => Promise<Assessment>
  triage?: (candidate: Candidate) => Promise<Outcome>
  decided: { push(item: Decided): void }
  log: (line: string) => void
}): Assessor & { idle: () => Promise<void> } {
  const running = new Map<string, Candidate>()
  const inFlight = new Set<Promise<void>>()
  const idleWaiters = new Set<() => void>()
  const checkIdle = (): void => {
    if (inFlight.size === 0) {
      for (const resolve of [...idleWaiters]) {
        idleWaiters.delete(resolve)
        resolve()
      }
    }
  }
  return {
    request(candidate) {
      running.set(candidate.evalId, candidate)
      const explicit = candidate.strength === 'explicit'
      const work = (async () => {
        let outcome: Outcome
        try {
          const settings = options.settings()
          const trigger = candidate.triggers[0]
          const isAutonomousTrigger = trigger?.source === 'timer' || trigger?.source === 'watcher'
          const reviewOn = trigger?.source === 'gitlab' ? settings.gitlab?.mrReview?.enabled
            : trigger?.source === 'github' ? settings.github?.prReview?.enabled : false
          const isPrReview = Boolean(trigger?.meta?.isPr) && Boolean(reviewOn)
          if (isAutonomousTrigger) {
            outcome = {
              kind: 'accept',
              title: trigger?.text.split('\n')[0]?.slice(0, 60) || 'Autonomous Task',
              scope: 'autonomous',
              reason: `Autonomous trigger from ${trigger?.source}`,
            }
          } else if (isPrReview) {
            const prNum = trigger?.meta?.number
            const rawTitle = trigger?.text.split('\n')[0]?.replace(/^#\s*(?:Pull|Merge) Request Review:\s*/i, '').trim() || `PR #${prNum}`
            outcome = {
              kind: 'accept',
              title: `Review ${trigger?.source === 'gitlab' ? 'MR !' : 'PR #'}${prNum}: ${rawTitle}`.slice(0, 60),
              scope: 'pr_review',
              reason: `Pull request review for #${prNum}`,
            }
          } else if (explicit) {
            outcome = { kind: 'accept', ...named(candidate), scope: '', reason: 'A person addressed the agent' }
          } else if (settings.triage.enabled && options.triage) {
            outcome = await options.triage(candidate)
          } else {
            outcome = assessmentOutcome(await options.next(candidate), settings, candidate.strength)
            // The `unasked` rule is what lets an unaddressed message start work; without it an accept has no authority.
            if (outcome.kind === 'accept' && !settings.policy.rules.some(rule => rule.id === UNASKED_RULE)) {
              outcome = { kind: 'ignore', reason: 'The assessment accepts, but no `unasked` rule is enabled' }
            }
          }
        } catch (error) {
          // A failed assessment is visible as `unavailable`, which a person can re-run, rather than as a quiet ignore.
          outcome = { kind: 'unavailable', reason: `The assessment could not run: ${(error as Error).message}` }
        }
        if (!running.has(candidate.evalId)) return
        running.delete(candidate.evalId)
        const triggerId = candidate.triggers[0]?.id
        if (triggerId) options.decided.push({ triggerId, outcome: { ...outcome, evalId: candidate.evalId } })
      })().catch(error => { options.log(`The assessment of ${candidate.evalId} failed: ${(error as Error).message}`) })
      inFlight.add(work)
      void work.finally(() => {
        inFlight.delete(work)
        checkIdle()
      })
    },
    release(evalId) { running.delete(evalId) },
    idle() {
      if (inFlight.size === 0) return Promise.resolve()
      return new Promise<void>(resolve => { idleWaiters.add(resolve) })
    },
  }
}
