import { readFileSync } from 'node:fs'
/** Proves `superagent --version`, `status --json`, `lessons`, `triage`, and `logs` CLI commands. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { main, VERSION } from '../src/cli.ts'

const dirs: string[] = []
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

const shipped = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

/** Runs one command with both streams captured, so a version flag does not write into the test output. */
async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => { out.push(String(chunk)); return true })
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { err.push(String(chunk)); return true })
  try { return { code: await main(argv), out: out.join(''), err: err.join('') } }
  finally { stdout.mockRestore(); stderr.mockRestore() }
}

describe('the version', () => {
  it('is the one package.json ships, not a copy in the source', () => {
    expect(VERSION).toBe(shipped)
  })

  it.each([['--version'], ['-v'], ['version']])('prints it for %s', async flag => {
    const result = await run([flag])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    expect(result.out).toBe(`superagent ${shipped}\n`)
  })

  it('is named in the usage', async () => {
    const result = await run(['--help'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('superagent --version')
    expect(result.out).toContain('superagent triage')
    expect(result.out).toContain('superagent lessons')
  })
})

describe('status, triage, lessons, and logs commands', () => {
  it('initializes an installation, manages LESSONS.md, and reports JSON status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superagent-cli-'))
    dirs.push(root)

    expect((await run(['init', root])).code).toBe(0)
    expect((await run(['lessons', root, 'add', '--rule', 'Never skip tests', '--why', 'Catches regressions', '--evidence', 'test-1'])).code).toBe(0)

    const statsRes = await run(['lessons', root, 'stats'])
    expect(statsRes.code).toBe(0)
    expect(statsRes.out).toContain('Rules: 1')

    const pruneRes = await run(['lessons', root, 'prune', '--dry-run'])
    expect(pruneRes.code).toBe(0)
    expect(pruneRes.out).toContain('dry-run')

    const statusRes = await run(['status', root, '--json'])
    expect(statusRes.code).toBe(0)
    const parsed = JSON.parse(statusRes.out)
    expect(parsed.exists).toBe(true)
    expect(parsed.lessons.entryCount).toBe(1)

    const triageRes = await run(['triage', root, '--json'])
    expect(triageRes.code).toBe(0)
    expect(JSON.parse(triageRes.out).records).toEqual([])

    const logsRes = await run(['logs', root])
    expect(logsRes.code).toBe(0)
    expect(logsRes.out).toContain('No tickets yet.')

    expect(await readFile(join(root, 'LESSONS.md'), 'utf8')).toContain('Never skip tests.')
  })
})
