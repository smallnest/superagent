/** Runs the Source CLIs (`gh`, `lark-cli`) and reads their JSON. Every call is bounded and never prompts. */
import { execFile } from 'node:child_process'

export interface RunOptions {
  cwd?: string | undefined
  env?: Record<string, string> | undefined
  signal?: AbortSignal | undefined
  stdin?: string | undefined
  timeoutMs?: number | undefined
}

export class CliError extends Error {
  constructor(program: string, message: string, readonly stdout: string, readonly stderr: string) {
    super(message)
    this.name = 'CliError'
  }
}

/** Extracts `error.message` and optional `error.hint` from a CLI JSON error payload printed on stdout or stderr. */
export function extractJsonError(text: string): string | undefined {
  const end = text.lastIndexOf('}')
  if (end < 0) return undefined
  for (let start = text.indexOf('{'); start >= 0 && start < end; start = text.indexOf('{', start + 1)) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as {
        error?: string | { message?: unknown; hint?: unknown }
      }
      if (!parsed || typeof parsed !== 'object' || !('error' in parsed) || parsed.error == null) continue
      if (typeof parsed.error === 'string') return parsed.error.trim() || undefined
      if (typeof parsed.error === 'object') {
        const msg = typeof parsed.error.message === 'string' ? parsed.error.message.trim() : ''
        const hint = typeof parsed.error.hint === 'string' ? parsed.error.hint.trim() : ''
        if (msg && hint) return `${msg} — ${hint}`
        return msg || hint || undefined
      }
    } catch { /* try next opening brace when log prefixes precede the JSON payload */ }
  }
  return undefined
}

/** Runs a program and returns its standard output; a non-zero exit throws a `CliError` that keeps both streams. */
export function run(program: string, argv: string[], options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(program, argv, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 64 << 20,
      ...options.signal ? { signal: options.signal } : {},
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = extractJsonError(stderr)
          || stderr.trim()
          || extractJsonError(stdout)
          || stdout.trim().slice(0, 400)
          || error.message
        reject(new CliError(program, `${program} ${argv.join(' ')} failed: ${detail}`, stdout, stderr))
      } else {
        resolve(stdout)
      }
    })
    if (options.stdin !== undefined) child.stdin?.end(options.stdin)
    else child.stdin?.end()
  })
}

/** Runs a program and parses its JSON output; accepts the plain shape and the `{ok, data}` envelope `lark-cli` uses. */
export async function runJson<T>(program: string, argv: string[], options: RunOptions = {}): Promise<T> {
  const text = await run(program, argv, options)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new CliError(program, `${program} ${argv.join(' ')} did not print JSON: ${text.slice(0, 200)}`, text, '') }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed && (parsed as { ok: unknown }).ok === false) {
    const error = (parsed as { error?: { message?: string } }).error
    throw new CliError(program, `${program} ${argv.join(' ')}: ${error?.message ?? 'failed'}`, text, '')
  }
  // `lark-cli` and `opencli` answer with `{code, data}` or `{ok, data}` envelopes; `gh api` never does.
  if (parsed && typeof parsed === 'object' && ('code' in parsed || 'ok' in parsed) && 'data' in parsed) return (parsed as { data: T }).data
  return parsed as T
}
