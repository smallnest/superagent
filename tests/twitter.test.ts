import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { searchTweets, tweetTrigger, twitterAccount, type TwitterTweet } from '../src/sources/twitter.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function stubCli(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-twitter-test-'))
  dirs.push(dir)
  const cli = join(dir, 'opencli')
  writeFileSync(cli, `#!/usr/bin/env node\n${scriptBody}\n`)
  chmodSync(cli, 0o755)
  return cli
}

describe('the twitter source', () => {
  it('turns a tweet into a trigger with channel and thread', () => {
    const tweet: TwitterTweet = {
      id: '1856789012345678901',
      author: 'alice',
      text: 'Found a bug in superagent CLI: json parser fails on empty arrays.',
      created_at: '2026-11-15T05:20:00.000Z',
      url: 'https://x.com/alice/status/1856789012345678901',
    }

    const trigger = tweetTrigger(tweet, 'smallnest')
    expect(trigger.source).toBe('twitter')
    expect(trigger.actor.id).toBe('alice')
    expect(trigger.threads[0]?.id).toBe('1856789012345678901')
    expect(trigger.channel?.address).toEqual({
      tweetUrl: 'https://x.com/alice/status/1856789012345678901',
      tweetId: '1856789012345678901',
    })
    expect(trigger.human).toBe(true)
    expect(trigger.addressed).toBeUndefined()
  })

  it('marks mention when tweet addresses the bot account', () => {
    const tweet: TwitterTweet = {
      id: '1856789012345678902',
      author: 'bob',
      text: '@smallnest please add twitter keyword monitoring to superagent!',
      created_at: '2026-11-15T05:21:00.000Z',
      url: 'https://x.com/bob/status/1856789012345678902',
    }

    const trigger = tweetTrigger(tweet, 'smallnest')
    expect(trigger.addressed).toBe('mention')
  })

  it('unwraps opencli json envelope in searchTweets, preserves timestamps, and skips agentLogin', async () => {
    const cli = stubCli(`
      const cmd = process.argv[3]
      if (cmd === 'search') {
        console.log(JSON.stringify({
          ok: true,
          data: [
            {
              id: '2001',
              author: '@smallnest',
              text: 'self post should be skipped',
              created_at: 'Sun Nov 22 02:00:00 +0000 2026',
              url: 'https://x.com/smallnest/status/2001',
            },
            {
              id: '2002',
              author: '@alice',
              text: 'Bug report for @smallnest on macOS',
              created_at: 'Sun Nov 22 02:00:00 +0000 2026',
              url: 'https://x.com/alice/status/2002',
            },
          ],
        }))
      }
    `)

    const seen = new Set<string>()
    const triggers = await searchTweets(cli, 'hyla', {
      agentLogin: 'smallnest',
      seen: id => seen.has(id),
      mark: id => seen.add(id),
    })

    expect(triggers).toHaveLength(1)
    expect(triggers[0]?.threads[0]?.id).toBe('2002')
    expect(triggers[0]?.at).toBe('Sun Nov 22 02:00:00 +0000 2026')
    expect(triggers[0]?.addressed).toBe('mention')
    expect(seen.has('2002')).toBe(true)
    expect(seen.has('2001')).toBe(false)
  })

  it('unwraps opencli json envelope and bare object in twitterAccount and bare array in searchTweets', async () => {
    const cli = stubCli(`
      const cmd = process.argv[3]
      if (cmd === 'whoami') {
        console.log(JSON.stringify({ ok: true, data: { username: '@smallnest' } }))
      } else if (cmd === 'search') {
        console.log(JSON.stringify([
          {
            id: '2003',
            author: 'carol',
            text: 'bare array format',
            created_at: '2026-11-22T02:00:00.000Z',
            url: 'https://x.com/carol/status/2003',
          },
        ]))
      }
    `)

    expect(await twitterAccount(cli)).toBe('smallnest')
    const triggers = await searchTweets(cli, 'hyla', { agentLogin: 'smallnest' })
    expect(triggers).toHaveLength(1)
    expect(triggers[0]?.actor.id).toBe('carol')

    const bareCli = stubCli(`console.log(JSON.stringify({ username: 'smallnest' }))`)
    expect(await twitterAccount(bareCli)).toBe('smallnest')
  })

  it('surfaces opencli stdout JSON error when stderr is empty and exit code is 1', async () => {
    const cli = stubCli(`
      console.log(JSON.stringify({
        ok: false,
        error: {
          code: 'COMMAND_EXEC',
          message: 'HTTP 429: SearchTimeline fetch failed — rate-limited by Twitter (session quota); retry after cooldown (typically 15-30 min)',
          exitCode: 1,
        },
      }))
      process.exit(1)
    `)

    await expect(searchTweets(cli, 'hyla AND @smallnest')).rejects.toThrow(
      /HTTP 429: SearchTimeline fetch failed — rate-limited by Twitter/,
    )
  })
})
