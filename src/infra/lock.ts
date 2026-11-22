/**
 * Exclusive file-based process lock for `superagent poll` (both continuous and `--once` cron runs).
 *
 * Uses atomic `O_CREAT | O_EXCL` (`wx`) creation storing `{ pid, startedAt }`, detects and recovers
 * stale locks whose PID no longer exists, and verifies ownership before removing on release.
 */
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

export class LockError extends Error {
  constructor(message: string, readonly pid?: number, readonly lockPath?: string) {
    super(message)
    this.name = 'LockError'
  }
}

export interface LockInfo {
  pid: number
  startedAt: string
}

export interface LockHandle {
  path: string
  release: () => Promise<void>
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // EPERM means the process exists under another user; ESRCH means no such process.
    return code === 'EPERM'
  }
}

export async function readLock(stateDir: string, name = 'poll.lock'): Promise<LockInfo | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(stateDir, name), 'utf8')) as Partial<LockInfo>
    if (typeof parsed.pid === 'number' && typeof parsed.startedAt === 'string') {
      return { pid: parsed.pid, startedAt: parsed.startedAt }
    }
    return undefined
  } catch {
    return undefined
  }
}

export async function acquireLock(stateDir: string, name = 'poll.lock'): Promise<LockHandle> {
  await mkdir(stateDir, { recursive: true })
  const lockPath = join(stateDir, name)
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2)

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(`${payload}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      let released = false
      return {
        path: lockPath,
        release: async () => {
          if (released) return
          released = true
          const current = await readLock(stateDir, name)
          if (!current || current.pid === process.pid) {
            await rm(lockPath, { force: true })
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = await readLock(stateDir, name)
      if (existing && isProcessAlive(existing.pid)) {
        throw new LockError(
          `Another superagent poll process (pid ${existing.pid}, started ${existing.startedAt}) already holds ${lockPath}.`,
          existing.pid,
          lockPath,
        )
      }
      // If unreadable/corrupt, only treat as stale once slightly older than a concurrent writer's open->write gap.
      if (!existing) {
        const info = await stat(lockPath).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs < 5000) {
          throw new LockError(`Another superagent poll process is initializing ${lockPath}.`, undefined, lockPath)
        }
      }
      await rm(lockPath, { force: true })
    }
  }

  throw new LockError(`Could not acquire lock at ${lockPath}.`, undefined, lockPath)
}
