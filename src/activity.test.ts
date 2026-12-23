import { assert, describe, test } from 'orca/testing'
import { Activity, type ToolCall } from './activity'
import { tick } from './fake-app'
import { at, T0, TERM, WORKTREE } from './fixtures'
import { Refused } from './link'
import type { OrcaActivity } from './protocol'

const call = (command: string, o: Partial<ToolCall> = {}): ToolCall => ({ agent: 'claude', workspaceId: WORKTREE, terminalId: TERM, tool: 'Bash', input: { command }, ...o })

function setup() {
  let now = T0
  let timers: { at: number; fn(): void }[] = []
  const t = {
    /** Since when the app has the job as working; null: it doesn't. */
    since: T0 as number | null,
    waits: false,
    fail: null as Error | null,
    posts: [] as OrcaActivity[][],
    jobOf: (() => 'j1') as (e: ToolCall) => string | null,
  }
  const activity = new Activity({
    jobOf: (e) => t.jobOf(e),
    workingSince: () => t.since,
    waits: () => t.waits,
    post: async (a) => {
      t.posts.push(a)
      if (t.fail) throw t.fail
    },
    clock: {
      now: () => now,
      after: (ms, fn) => {
        const timer = { at: now + ms, fn }
        timers.push(timer)
        return () => void (timers = timers.filter((x) => x !== timer))
      },
    },
  })
  const pass = async (ms: number) => {
    now += ms
    const due = timers.filter((x) => x.at <= now)
    timers = timers.filter((x) => x.at > now)
    for (const x of due) x.fn()
    await tick()
  }
  const lines = () => t.posts.map((p) => p.map((a) => a.line).join())
  return Object.assign(t, { activity, pass, lines, timers: () => timers.length })
}

describe('what a working job is doing', () => {
  test('the first call goes out at once, with its job and time', () => {
    const t = setup()
    t.activity.onTool(call('pnpm test'))
    assert.deepEqual(t.posts, [[{ jobId: 'j1', line: 'running pnpm test', at: at(T0) }]])
  })

  test('at most one post in 2 s per job: the newest call goes when they end', async () => {
    const t = setup()
    t.jobOf = (e) => e.terminalId ?? null
    for (const c of ['a', 'b', 'c']) t.activity.onTool(call(c))
    t.activity.onTool(call('other', { terminalId: 'term_2' }))
    assert.deepEqual(t.lines(), ['running a', 'running other'])
    await t.pass(1999)
    assert.equal(t.posts.length, 2)
    await t.pass(1)
    assert.deepEqual(t.lines(), ['running a', 'running other', 'running c'])
    t.activity.onTool(call('d'))
    assert.equal(t.posts.length, 3)
    await t.pass(2000)
    assert.equal(t.lines().at(-1), 'running d')
    await t.pass(2000)
    assert.deepEqual([t.posts.length, t.timers()], [4, 0])
  })

  test('the same line is not posted twice in one turn', async () => {
    const t = setup()
    t.activity.onTool(call('a'))
    await t.pass(2000)
    t.activity.onTool(call('a'))
    assert.equal(t.posts.length, 1)
    t.since = T0 + 1000 // the app dropped it between the turns
    t.activity.onTool(call('a'))
    assert.equal(t.posts.length, 2)
  })

  test('a call that came before the app knew the job works goes out once it does, unless it is of an earlier turn', async () => {
    const t = setup()
    t.since = null
    t.activity.onTool(call('a'))
    t.activity.onTool(call('b'))
    t.activity.flush()
    assert.deepEqual(t.posts, [])
    t.since = T0
    t.activity.flush()
    t.activity.flush()
    assert.deepEqual(t.lines(), ['running b'])
    t.since = null
    await t.pass(2000)
    t.activity.onTool(call('c'))
    t.since = T0 + 5000
    t.activity.flush()
    assert.deepEqual(t.lines(), ['running b'])
  })

  /** The job asks its owner, who answers `ms` later. */
  const asks = async (t: ReturnType<typeof setup>, ms: number, now: number) => {
    Object.assign(t, { since: null, waits: true })
    t.activity.flush()
    await t.pass(ms)
    Object.assign(t, { since: now + ms, waits: false })
    t.activity.flush()
  }

  test('a call the owner approved is told again: it runs only now, and the app dropped its line', async () => {
    const t = setup()
    t.activity.onTool(call('pnpm test'))
    await asks(t, 60_000, T0)
    assert.deepEqual(t.posts.slice(1), [[{ jobId: 'j1', line: 'running pnpm test', at: at(T0 + 60_000) }]])
    await t.pass(2000)
    t.activity.flush()
    assert.equal(t.posts.length, 2)
  })

  test('so is one that was still held when the job asked', async () => {
    const t = setup()
    t.activity.onTool(call('a'))
    t.activity.onTool(call('b'))
    await asks(t, 60_000, T0)
    assert.deepEqual(t.lines(), ['running a', 'running b'])
  })

  test('not after an answered question or plan, nor in a new turn', async () => {
    for (const tool of ['AskUserQuestion', 'ExitPlanMode']) {
      const t = setup()
      t.activity.onTool(call('a', { tool }))
      await asks(t, 60_000, T0)
      assert.equal(t.posts.length, 1, tool)
    }
    const t = setup()
    t.activity.onTool(call('a'))
    t.since = null
    t.waits = true
    t.activity.flush()
    t.waits = false // refused: it went idle
    t.activity.flush()
    await t.pass(60_000)
    t.since = T0 + 60_000
    t.activity.flush()
    assert.equal(t.posts.length, 1)
  })

  test('no job, or another agent: nothing', () => {
    const t = setup()
    t.activity.onTool(call('a', { agent: 'codex' }))
    t.jobOf = () => null
    t.activity.onTool(call('a'))
    assert.deepEqual(t.posts, [])
  })

  test('nothing in it can throw', () => {
    const t = setup()
    t.activity.onTool(call('a', { input: { get command(): string { throw new Error('no') } } }))
    t.jobOf = () => { throw new Error('no') }
    t.activity.onTool(call('a'))
    t.activity.onTool(null as unknown as ToolCall)
    assert.deepEqual(t.posts, [])
  })

  for (const status of [401, 403, 404]) {
    test(`an app that answers ${status} gets no more until the next hello`, async () => {
      const t = setup()
      t.fail = new Refused(status)
      t.activity.onTool(call('a'))
      await t.pass(2000)
      t.activity.onTool(call('b'))
      await t.pass(2000)
      assert.equal(t.posts.length, 1)
      t.fail = null
      t.activity.reset()
      t.activity.onTool(call('c'))
      assert.deepEqual(t.lines(), ['running a', 'running c'])
    })
  }

  test('after another failure the next call goes, the same line too', async () => {
    const t = setup()
    for (const e of [new Error('fetch failed'), new Refused(500)]) {
      t.fail = e
      t.activity.onTool(call('a'))
      await t.pass(2000)
    }
    assert.equal(t.posts.length, 2)
  })

  test('an app that connects again gets the line of a call that still runs', async () => {
    const t = setup()
    t.activity.onTool(call('pnpm test'))
    await t.pass(60_000)
    t.since = null
    t.activity.reset()
    t.since = T0
    t.activity.flush()
    assert.deepEqual(t.posts[1], t.posts[0])
  })

  test('after stop nothing goes, and no timer is left', async () => {
    const t = setup()
    t.activity.onTool(call('a'))
    t.activity.onTool(call('b'))
    t.activity.stop()
    t.activity.onTool(call('c'))
    await t.pass(5000)
    assert.deepEqual([t.posts.length, t.timers()], [1, 0])
  })
})
