/**
 * Proves exclusive file lock protection for `superagent poll`:
 * prevents overlapping processes, releases cleanly, and recovers stale dead-PID locks.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireLock, LockError, readLock } from '../src/infra/lock.ts'

const dirs: string[] = []
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

describe('poll process lock', () => {
  it('acquires exclusively, rejects concurrent acquirers, and releases cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'superagent-lock-'))
    dirs.push(dir)

    const handle = await acquireLock(dir)
    const info = await readLock(dir)
    expect(info?.pid).toBe(process.pid)

    await expect(acquireLock(dir)).rejects.toBeInstanceOf(LockError)

    await handle.release()
    expect(await readLock(dir)).toBeUndefined()

    const reacquired = await acquireLock(dir)
    expect(await readFile(reacquired.path, 'utf8')).toContain(String(process.pid))
    await reacquired.release()
  })

  it('recovers a stale lock left by a dead process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'superagent-lock-stale-'))
    dirs.push(dir)

    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
      const pid = child.pid
      child.on('error', reject)
      child.on('exit', () => resolve(pid!))
    })

    await writeFile(join(dir, 'poll.lock'), JSON.stringify({ pid: deadPid, startedAt: '2026-01-01T00:00:00Z' }), 'utf8')
    const handle = await acquireLock(dir)
    expect((await readLock(dir))?.pid).toBe(process.pid)
    await handle.release()
  })
})
