import type { OrcaWorkerApi } from 'orca/worker'
import { assert, describe, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { reply, tick, until } from './fake-app'
import {
  agent, asking, askingTwo, at, failed, FRUIT_SCREEN, idle, interrupted, permission, planFile, planReady, pr, ps, started, T0, TERM, TWO_SCREEN, working, WORKSPACE, WORKTREE, worktree,
} from './fixtures'
import { JobTracker, type AgentStatusEvent } from './jobs'
import { NotDone, type OrcaCli, type Ps, type PsAgent, type PsWorktree, type Sent } from './orca-cli'
import type { OrcaCommand, OrcaHelloReply, OrcaJobReport, OrcaTracked } from './protocol'

const MIN = 60_000
const job = (o: Partial<OrcaTracked> = {}): OrcaTracked => ({ jobId: 'j1', workspaceId: WORKSPACE, terminalId: TERM, ...o })
const PROJECT = { id: 'p1', name: 'web', path: '/code/web', kind: 'git', hostId: 'local' }
const gone = "Claude isn't running in this session any more"
const event = (o: Partial<AgentStatusEvent> = {}): AgentStatusEvent => ({ workspaceId: WORKTREE, workspaceListId: WORKSPACE, paneKey: 'p', terminalId: TERM, state: 'done', receivedAt: T0, ...o })

type Posted = { reports: OrcaJobReport[]; reconnect: boolean; adopted?: OrcaTracked[] }
/** Storage that outlives a restart of the plugin. */
class Store {
  data = new Map<string, unknown>()
  async get(k: string) { return structuredClone(this.data.get(k) ?? null) }
  async set(k: string, v: unknown) { this.data.set(k, structuredClone(v)) }
  async delete(k: string) { this.data.delete(k) }
  async keys() { return [...this.data.keys()] }
}

/** `sessions`: what this Orca lists; without it, it can't. */
function setup(o: { store?: Store; now?: number; results?: Record<string, unknown>; sessions?: (params: unknown) => unknown } = {}) {
  let now = o.now ?? T0 + MIN
  let timers: { at: number; fn(): void }[] = []
  const t = {
    /** What `ps` answers; an Error fails it. */
    ps: ps(worktree([idle])) as Ps | Error,
    screen: FRUIT_SCREEN as string[] | Error,
    sent: 'ok' as Sent | Error,
    postFails: false,
    /** Every call to the command, in order. */
    cli: [] as string[],
    /** The longest text the command takes. */
    fits: Infinity,
    /** What `remove` answers; an Error fails it. */
    removal: 'ok' as Awaited<ReturnType<OrcaCli['remove']>> | Error,
    /** What `remove` was called with: the worktree and `force`. */
    removed: [] as [string, boolean][],
    typed: [] as { terminalId: string; text: string; enter: boolean }[],
    posts: [] as Posted[],
    logs: [] as string[],
    /** How often it said that reports were posted. */
    posted: 0,
    /** Runs before `ps` answers. */
    onPs: async () => undefined as void,
  }
  const cli: OrcaCli = {
    fits: (text) => text.length <= t.fits,
    async ps() {
      t.cli.push('ps')
      const answer = t.ps
      await t.onPs()
      if (answer instanceof Error) throw answer
      return structuredClone(answer)
    },
    async screen() {
      t.cli.push('screen')
      if (t.screen instanceof Error) throw t.screen
      return t.screen
    },
    async send(terminalId, text, enter) {
      t.cli.push('send')
      t.typed.push({ terminalId, text, enter })
      if (t.sent instanceof Error) throw t.sent
      return t.sent
    },
    async remove(worktreeId, force) {
      t.cli.push('remove')
      t.removed.push([worktreeId, force])
      if (t.removal instanceof Error) throw t.removal
      return t.removal
    },
  }
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'workspace:create', 'agent:launch', 'terminal:send', 'history:read'],
    results: {
      'project.list': { projects: [PROJECT], truncated: false }, 'workspace.create': { workspaceId: WORKSPACE, terminalId: TERM }, 'terminal.create': { terminalId: TERM },
      'workspace.open': { opened: true }, 'terminal.focus': { focused: true }, ...(o.sessions && { 'agent.listSessions': o.sessions }), ...o.results,
    },
  })
  // the worker's own `host`: it checks each call as Orca does
  const orca = new Promise<OrcaWorkerApi>((r) => void mountWorker({ default: r }, { host }))
  const call = async (method: string, params?: unknown) => (await orca).host.call(method as 'workspace.open', params as { workspaceId: string })
  const tracker = new JobTracker({
    host: { call, has: (method: string) => method !== 'agent.listSessions' || !!o.sessions } as unknown as OrcaWorkerApi['host'], cli, store: o.store ?? new Store(), log: (l) => t.logs.push(l),
    post: async (reports, { reconnect, adopted }) => {
      if (t.postFails) throw new Error('not connected')
      t.posts.push({ reports, reconnect, ...(adopted && { adopted }) })
    },
    onPosted: () => void t.posted++,
    clock: {
      now: () => now,
      after: (ms, fn) => {
        const timer = { at: now + ms, fn }
        timers.push(timer)
        return () => void (timers = timers.filter((x) => x !== timer))
      },
    },
  })
  /** Lets time pass, with every timer that ends in it. */
  const pass = async (ms: number) => {
    const end = now + ms
    await tick()
    for (;;) {
      const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      timers = timers.filter((x) => x !== next)
      now = next.at
      next.fn()
      await tick()
    }
    now = end
  }
  let n = 0
  const run = (c: Record<string, unknown>) => tracker.run({ id: `c${n++}`, jobId: 'j1', ...c } as unknown as OrcaCommand)
  const hello = (tracked: OrcaTracked[] = [job()], adopt: OrcaHelloReply['adopt'] = []) => tracker.hello(reply({ tracked, adopt }))
  /** Follows the job, as it is with this agent. */
  const follow = async (a: PsAgent = idle, w: Partial<PsWorktree> = {}) => {
    t.ps = ps(worktree([a], w))
    await hello()
    t.cli = []
    return t.posts.at(-1)!.reports[0]
  }
  /** How it is reported after one `ps`. */
  const reportOf = async (agents: PsAgent[], w: Partial<PsWorktree> = {}, tracked = job()) => {
    t.ps = ps(worktree(agents, w))
    tracker.track([tracked])
    return (await tracker.refresh())[0]
  }
  return Object.assign(t, { tracker, host, pass, run, hello, follow, reportOf, now: () => now, timers: () => timers.length })
}
const PLAN_READY = 'The plan is ready. Read and approve it in Orca.'
const PLAN_FILE = 'Claude wants to save its plan. Allow it in Orca.'
const base = { jobId: 'j1', live: true, since: at(T0), message: null, question: null, pr: null }

describe('a report', () => {
  test('each state', async () => {
    const t = setup()
    assert.deepEqual(await t.reportOf([working]), { ...base, agent: 'working', message: 'Looking at it.' })
    assert.deepEqual(await t.reportOf([idle]), { ...base, agent: 'idle', message: 'All done.' })
    assert.deepEqual(await t.reportOf([started]), { ...base, agent: 'idle' })
    assert.deepEqual(await t.reportOf([interrupted]), { ...base, agent: 'idle' })
    assert.deepEqual(await t.reportOf([failed]), { ...base, agent: 'stopped', message: 'API Error: 500' })
    assert.equal((await t.reportOf([{ ...permission, state: 'blocked' }])).agent, 'waiting')
  })

  test('since is when the agent itself got there, not its terminal', async () => {
    assert.equal((await setup().reportOf([agent({ stateStartedAt: T0 + 5000 })])).since, at(T0))
  })

  test('a question with its options from the screen', async () => {
    const t = setup()
    const { question, ...rest } = await t.reportOf([asking])
    assert.deepEqual(rest, { jobId: 'j1', agent: 'waiting', live: true, since: at(T0), message: null, pr: null })
    assert.deepEqual([question!.text, question!.options], ['Which fruit?', ['Apple', 'Pear']])
    assert.match(question!.id, /^[0-9a-f]{16,}$/)
    assert.deepEqual((await t.reportOf([asking])).question, question)
    for (const other of [{ toolInput: 'Which car?' }, { orcaSessionId: 'session-2' }, { mainAgent: { state: 'waiting', stateStartedAt: T0 + 1 } }]) {
      assert.equal((await t.reportOf([{ ...asking, ...other }])).question!.id === question!.id, false)
    }
  })

  test('the screen is read once per question, and again while it shows no options', async () => {
    const t = setup()
    t.screen = new NotDone('x')
    assert.deepEqual((await t.reportOf([asking])).question!.options, [])
    t.screen = FRUIT_SCREEN
    assert.deepEqual((await t.reportOf([asking])).question!.options, ['Apple', 'Pear'])
    await t.reportOf([asking])
    assert.equal(t.cli.filter((c) => c === 'screen').length, 2)
  })

  test('no options for a permission prompt, without reading the screen', async () => {
    const t = setup()
    const { question } = await t.reportOf([permission])
    assert.deepEqual([question!.text, question!.options, t.cli], ['approve Bash: mkdir demo', [], ['ps']])
  })

  test('the two dialogs of plan mode are said in words, without options; the same dialog later is another question', async () => {
    for (const [row, text] of [[planFile, PLAN_FILE], [planReady, PLAN_READY]] as const) {
      const t = setup()
      const { question, message } = await t.reportOf([row])
      assert.deepEqual([question!.text, question!.options, message], [text, [], null])
      assert.equal((await t.reportOf([{ ...row, lastAssistantMessage: row.programStatus!.message }])).message, text)
      assert.equal((await t.reportOf([{ ...row, lastAssistantMessage: 'Here is my plan.' }])).message, 'Here is my plan.')
      const again = (await t.reportOf([{ ...row, mainAgent: { state: 'waiting', stateStartedAt: T0 + 1 } }])).question!
      assert.equal(again.text, text)
      assert.ok(again.id !== question!.id)
      assert.ok(!t.cli.includes('screen'))
    }
    const t = setup()
    const other = { ...planFile.programStatus!, message: planFile.programStatus!.message!.replace('fox', 'owl') }
    assert.ok((await t.reportOf([{ ...planFile, programStatus: other }])).question!.id !== (await t.reportOf([planFile])).question!.id)
  })

  test('the file of a plan is known however its path is written; a tool that runs something never is', async () => {
    const t = setup()
    const said = async (message: string, toolName?: string, kind = 'permission') => (await t.reportOf([{ ...planFile, toolName, toolInput: null, programStatus: { state: 'blocked', kind, message } }])).question!.text
    const file = '/u/dana/.claude/plans/calm-fox.md'
    for (const text of [`approve Updated plan: ${file}\n`, `approve Updated plan: ${file} (12 lines)`, 'approve Updated plan: …/plans/calm-fox.md', 'approve Updated plan: /u/dana/.claude/pla…', 'approve Updated plan: C:\\Dana Levi\\.claude\\plans\\calm-fox.md']) {
      for (const tool of ['Write', 'Edit', undefined, 'Other']) assert.equal(await said(text, tool), PLAN_FILE, text)
    }
    for (const text of [`approve Bash: rm -rf ${file}`, `approve Write: ${file}`, `approve Bash: echo "Updated plan: ${file}"`, `approve Bash: Updated plan: ${file}`, `approve Bash:\napprove Updated plan: ${file}`, 'approve plan: rm notes.md', 'approve Updated plan: /code/run.sh']) {
      assert.equal(await said(text, 'Write'), text)
    }
    // another prompt, while the tool's name is still the last one's
    for (const text of ['approve Bash: rm -rf /code', 'approve Bash', 'approve mcp__db__drop_all', 'approve rm -rf build']) assert.equal(await said(text, 'ExitPlanMode'), text)
    assert.equal(await said('approve plan\n', 'ExitPlanMode'), PLAN_READY)
    assert.equal(await said('approve plan', undefined), 'approve plan')
    // Claude's own question
    for (const text of ['approve the plan: notes/plan.md or change it?', `approve Updated plan: ${file}`]) assert.equal(await said(text, 'AskUserQuestion', 'question'), text)
  })

  test('any other question is told exactly as Orca has it', async () => {
    const t = setup()
    const said = async (text: string) => (await t.reportOf([{ ...permission, lastAssistantMessage: text, programStatus: { state: 'blocked', kind: 'permission', message: text } }]))
    for (const text of ["approve Bash: rm -rf '/u/dana'", 'approve Bash: ls /u/dana/x', 'approve Bash: rm -rf `pwd`/x']) {
      const r = await said(text)
      assert.deepEqual([r.question!.text, r.message], [text, text])
    }
  })

  test('no options for several questions, by the data or by the screen', async () => {
    const t = setup()
    assert.deepEqual((await t.reportOf([askingTwo])).question, { ...(await t.reportOf([askingTwo])).question!, text: 'Color?, Sizes?', options: [] })
    t.screen = TWO_SCREEN
    assert.deepEqual((await t.reportOf([asking])).question!.options, [])
  })

  test('no options from a screen that is not surely the dialog', async () => {
    const line = (from: string, to: string) => FRUIT_SCREEN.map((l) => l.replace(from, to))
    for (const screen of [
      [], ['1. Apple', '2. Pear'], line('1. Apple', '1. [ ] Apple'), line('2. Pear', '4. Pear'), FRUIT_SCREEN.filter((l) => !l.includes('1. Apple')),
      FRUIT_SCREEN.filter((l) => !l.includes('Type something')),
    ]) {
      const t = setup()
      t.screen = screen
      assert.deepEqual((await t.reportOf([asking])).question!.options, [], JSON.stringify(screen))
    }
    const t = setup()
    t.screen = line('Pick Apple', '1. not an option')
    assert.deepEqual((await t.reportOf([asking])).question!.options, ['Apple', 'Pear'])
  })

  test('a pull request', async () => {
    const t = setup()
    const of = async (linkedPR: PsWorktree['linkedPR']) => (await t.reportOf([idle], { linkedPR })).pr
    const open = { number: 7, url: 'https://github.com/acme/web/pull/7', state: 'open', checks: 'passed' }
    assert.equal(await of({ number: 7, state: 'unknown' }), null)
    assert.deepEqual(await of(pr('open')), open)
    assert.deepEqual(await of({ number: 7, state: 'unknown' }), open) // the last known
    assert.deepEqual(await of(pr('draft')), { ...open, draft: true })
    assert.deepEqual(await of(pr('merged')), { ...open, state: 'merged' })
    assert.deepEqual(await of(pr('closed')), { ...open, state: 'closed' })
    for (const [sum, checks] of [
      [{ passed: 1, failed: 1, pending: 1 }, 'failed'], [{ passed: 1, cancelled: 1 }, 'failed'], [{ passed: 1, pending: 1 }, 'running'], [{ passed: 1, neutral: 1 }, 'passed'], [{ neutral: 2 }, 'none'], [{ total: 0 }, 'none'],
    ] as const) assert.equal((await of(pr('open', sum)))!.checks, checks)
    for (const [checksStatus, checks] of [['failure', 'failed'], ['pending', 'running'], ['success', 'passed'], ['neutral', 'none']] as const) {
      assert.equal((await of({ ...pr('open', null), checksStatus }))!.checks, checks) // Orca can leave the counts out
    }
    assert.equal(await of(null), null)
  })

  test('the workspace is found by either id Orca gives it, whatever it is called now', async () => {
    const t = setup()
    const other = worktree([working], { worktreeId: 'repo-1::/code/web/second', identity: { key: 'wt2:local:0002' } })
    for (const workspaceId of [WORKSPACE, WORKTREE]) {
      t.ps = ps(other, worktree([idle], { displayName: 'renamed' }))
      t.tracker.track([job({ workspaceId })])
      assert.deepEqual((await t.tracker.refresh()).map((r) => r.agent), ['idle'])
    }
  })

  test('only its own terminal counts, and only Claude in it', async () => {
    const t = setup()
    const second = { ...working, address: 'term_0002', orcaSessionId: 'session-2' }
    assert.equal((await t.reportOf([second, idle])).agent, 'idle')
    for (const agents of [[second], [{ ...working, agentType: 'codex' }], [{ ...working, hasLivePty: false }]]) assert.equal((await t.reportOf(agents)).live, false)
  })

  test('without a terminal id: the state of the only Claude there, else none', async () => {
    const t = setup()
    const none = job({ terminalId: null })
    assert.equal((await t.reportOf([idle, { ...working, address: 'term_0002' }], {}, none)).live, false)
    const { agent: state, live } = await t.reportOf([working], {}, none)
    assert.deepEqual([state, live], ['working', false]) // what it does is told, but it isn't surely the job's own
  })
})

describe('an agent that is gone', () => {
  test('after its turn: the same state, not live', async () => {
    const t = setup()
    await t.reportOf([idle])
    assert.deepEqual(await t.reportOf([]), { ...base, agent: 'idle', live: false, message: 'All done.' })
    await t.reportOf([failed])
    assert.deepEqual(await t.reportOf([]), { ...base, agent: 'stopped', live: false, message: 'API Error: 500' })
  })

  for (const [name, a] of [['working', working], ['waiting', asking]] as const) {
    test(`while ${name}: stopped, since it was noticed`, async () => {
      const t = setup()
      await t.reportOf([a])
      const now = t.now()
      const stopped = { ...base, agent: 'stopped', live: false, since: at(now), message: a.lastAssistantMessage }
      assert.deepEqual(await t.reportOf([]), stopped)
      await t.pass(MIN)
      assert.deepEqual(await t.reportOf([]), stopped)
    })
  }

  test('one that is back is never reported as older than what was said, and can be replied to', async () => {
    const t = setup()
    await t.follow(working)
    t.ps = ps(worktree([]))
    await t.pass(MIN)
    const { since } = t.posts.at(-1)!.reports[0]
    t.ps = ps(worktree([idle]))
    await t.pass(MIN)
    assert.deepEqual(t.posts.at(-1)!.reports[0], { ...base, agent: 'idle', since, message: 'All done.' })
    assert.deepEqual(await t.run({ kind: 'reply', text: 'go on', since }), { ok: true })
  })

  test('never seen here: its turn counts as ended', async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    await t.hello()
    assert.deepEqual(t.posts, []) // it may only show late
    await t.pass(2 * MIN)
    const { since, ...r } = (t.posts as Posted[])[0].reports[0]
    assert.deepEqual(r, { jobId: 'j1', live: false, message: null, question: null, pr: null, agent: 'idle', noAgent: true })
  })

  test('a session at rest that Orca still lists keeps its message', async () => {
    const t = setup()
    assert.deepEqual(await t.reportOf([{ ...idle, hasLivePty: undefined }]), { ...base, agent: 'idle', live: false, message: 'All done.' })
  })

  test('one that died at work is stopped, also while Orca still lists it', async () => {
    const t = setup()
    await t.reportOf([idle])
    const stopped = await t.reportOf([{ ...working, hasLivePty: false }])
    assert.deepEqual([stopped.agent, stopped.live, stopped.since], ['stopped', false, at(t.now())])
    await t.pass(MIN)
    assert.deepEqual(await t.reportOf([{ ...working, hasLivePty: false }]), stopped)
  })

  test('a long message is stored as it is sent', async () => {
    const store = new Store()
    await setup({ store }).follow({ ...idle, lastAssistantMessage: 'x'.repeat(7999) + '😀' })
    assert.equal((store.data.get('job:app-1:j1') as { report: OrcaJobReport }).report.message, 'x'.repeat(7999))
  })

  test('a restart of the plugin forgets nothing', async () => {
    const store = new Store()
    const before = setup({ store })
    await before.follow(working)
    before.tracker.stop()
    const t = setup({ store, now: T0 + 2 * MIN })
    t.ps = ps(worktree([]))
    await t.hello()
    assert.deepEqual(t.posts[0].reports, [{ ...base, agent: 'stopped', live: false, since: at(T0 + 2 * MIN), message: 'Looking at it.' }])
    store.data.set('job:app-2:x', {}) // of another app
    await t.run({ kind: 'track', tracked: [] })
    assert.deepEqual(await store.keys(), ['job:app-2:x'])
  })
})

describe('a terminal with another id, as after a restart of Orca', () => {
  const NEW = 'term_0009'
  const say = { kind: 'reply', text: 'go on', since: at(T0) }
  const moved = (a: PsAgent, o: Partial<PsAgent> = {}): PsAgent => ({ ...a, address: NEW, ...o })

  test('the same session is the job, and its new terminal is typed into, also after the app named the old one', async () => {
    const t = setup()
    await t.follow()
    t.ps = ps(worktree([moved(idle), { ...working, address: 'term_0002', orcaSessionId: 'session-2' }]))
    await t.run({ kind: 'track', tracked: [job()] })
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'idle', message: 'All done.' }])
    t.tracker.track([job()])
    assert.deepEqual(await t.run(say), { ok: true })
    assert.deepEqual([t.typed, t.cli.slice(-2)], [[{ terminalId: NEW, text: 'go on', enter: true }], ['ps', 'send']])
  })
  test('the session is known after a restart of the plugin, also before its first look', async () => {
    const store = new Store()
    const before = setup({ store })
    await before.follow()
    before.tracker.stop()
    const t = setup({ store })
    t.ps = ps(worktree([moved(idle)]))
    const first = t.hello()
    assert.deepEqual(await t.run(say), { ok: true })
    await first
    assert.deepEqual([t.typed[0].terminalId, t.posts[0].reports[0].live], [NEW, true])
  })
  test('an answer goes to the new terminal too', async () => {
    const t = setup()
    const { question } = await t.follow(asking)
    t.ps = ps(worktree([moved(asking)]))
    assert.deepEqual(await t.run({ kind: 'answer', questionId: question!.id, option: 1 }), { ok: true })
    assert.deepEqual([t.typed, t.cli.slice(-2)], [[{ terminalId: NEW, text: '1', enter: false }], ['ps', 'send']])
  })
  test('an answer is not typed when the terminal changed after its screen was read', async () => {
    const t = setup()
    const { question } = await t.follow(asking)
    let looks = 0
    t.onPs = async () => { if (++looks === 1) t.ps = ps(worktree([moved(asking)])) } // for the next look
    const result = await t.run({ kind: 'answer', questionId: question!.id, option: 1 })
    assert.deepEqual([result.ok, !result.ok && result.code, looks, t.typed], [false, 'stale', 2, []])
  })
  test('without a terminal id: its state is told, nothing is typed', async () => {
    const t = setup()
    await t.follow()
    for (const [a, state] of [[working, 'working'], [asking, 'waiting'], [idle, 'idle']] as const) {
      const r = await t.reportOf([moved(a, { address: undefined })])
      assert.deepEqual([r.agent, r.live, r.since, r.question?.options.length], [state, false, at(T0), state === 'waiting' ? 0 : undefined])
    }
    assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    assert.equal((await t.reportOf([moved(idle)])).live, true)
  })
  test('another session, or two rows of the same one: not the job', async () => {
    for (const agents of [[moved(idle, { orcaSessionId: 'session-2' })], [moved(idle), { ...idle, address: 'term_0008' }]]) {
      const t = setup()
      await t.follow()
      t.ps = ps(worktree(agents))
      assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    }
  })
  test('no known session: the only Claude tells the state, but is not typed into, however often it was seen', async () => {
    const t = setup()
    t.ps = ps(worktree([moved(working)]))
    await t.hello()
    assert.deepEqual(t.posts[0].reports, [{ ...base, agent: 'working', live: false, message: 'Looking at it.' }])
    t.ps = ps(worktree([moved(idle)]))
    await t.pass(2 * MIN)
    assert.deepEqual([t.posts.at(-1)!.reports[0].agent, t.posts.at(-1)!.reports[0].live], ['idle', false])
    assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    t.ps = ps(worktree([idle])) // under the id the app knows
    await t.pass(MIN)
    assert.deepEqual([await t.run(say), t.typed.length], [{ ok: true }, 1])
  })
})

describe('a job that was just started', () => {
  const begin = async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    await t.hello([])
    await t.run({ kind: 'start', projectId: 'p1', name: 'n', mode: 'execute', prompt: 'x' })
    await t.run({ kind: 'track', tracked: [job()] })
    return t
  }
  test('works until its agent shows', async () => {
    const t = await begin()
    const since = at(T0 + MIN)
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'working', live: false, since }])
    t.ps = ps(worktree([{ ...working, mainAgent: { state: 'working', stateStartedAt: T0 + MIN + 3000 } }]))
    await t.pass(MIN)
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'working', since: at(T0 + MIN + 3000), message: 'Looking at it.' }])
    t.ps = ps(worktree([]))
    await t.pass(MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
  })
  for (const mode of ['execute', 'discuss'] as const) {
    test(`${mode}: the time counts from when Orca had made it`, async () => {
      let t: ReturnType<typeof setup>
      const slow = async () => {
        await t.pass(5 * MIN) // the setup of the project
        return mode === 'execute' ? { workspaceId: WORKSPACE, terminalId: TERM } : { terminalId: TERM }
      }
      t = setup({ results: { [mode === 'execute' ? 'workspace.create' : 'terminal.create']: slow } })
      await t.hello([])
      t.ps = ps(worktree([started]))
      assert.equal((await t.run({ kind: 'start', projectId: 'p1', name: 'n', mode, prompt: 'x' })).ok, true)
      t.ps = ps(worktree([]))
      await t.run({ kind: 'track', tracked: [job()] })
      assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'working', live: false, since: at(T0 + MIN) }])
      await t.pass(mode === 'execute' ? 10 * MIN : MIN) // in plan mode Claude was seen before the prompt went out
      assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
    })
  }
  const say = { kind: 'reply', text: 'go on', since: at(T0) }
  /** An execute start for which Orca named no terminal. */
  const unnamed = async (agents: PsAgent[]) => {
    const t = setup({ results: { 'workspace.create': { workspaceId: WORKSPACE } } })
    t.ps = ps(worktree([]))
    await t.hello([])
    assert.equal((await t.run({ kind: 'start', projectId: 'p1', name: 'n', mode: 'execute', prompt: 'x' })).ok, true)
    t.ps = ps(worktree(agents))
    await t.run({ kind: 'track', tracked: [job({ terminalId: null })] })
    return t
  }
  test('its state is told by the only Claude there, but that is not typed into', async () => {
    for (const o of [{ address: 'term_0002' }, { address: undefined }]) {
      const t = await begin()
      t.ps = ps(worktree([{ ...working, ...o }]))
      await t.pass(3 * MIN)
      assert.deepEqual([t.posts.at(-1)!.reports[0].agent, t.posts.at(-1)!.reports[0].live], ['working', false])
      t.ps = ps(worktree([{ ...idle, ...o }]))
      await t.pass(MIN)
      assert.deepEqual([t.posts.at(-1)!.reports[0].agent, t.posts.at(-1)!.reports[0].live], ['idle', false])
      assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    }
  })
  test('Orca started its agent and named no terminal: the only Claude there is its own, from then on', async () => {
    const t = await unnamed([working])
    assert.deepEqual([t.posts.at(-1)!.reports[0].agent, t.posts.at(-1)!.reports[0].live], ['working', true])
    const second = { ...idle, address: 'term_0002', orcaSessionId: 'session-2' }
    t.ps = ps(worktree([{ ...idle, address: 'term_0009' }, second]))
    await t.pass(MIN)
    const { since } = t.posts.at(-1)!.reports[0]
    assert.deepEqual([await t.run({ ...say, since }), t.typed.map((x) => x.terminalId)], [{ ok: true }, ['term_0009']])
    t.ps = ps(worktree([second]))
    await t.pass(MIN)
    assert.deepEqual([await t.run({ ...say, since }), t.typed.length], [{ ok: false, code: 'failed', error: gone }, 1])
  })
  test('the same without a terminal id at first: told, and typed into once it has one', async () => {
    const t = await unnamed([{ ...idle, address: undefined }])
    assert.deepEqual([t.posts.at(-1)!.reports[0].agent, t.posts.at(-1)!.reports[0].live], ['idle', false])
    t.ps = ps(worktree([idle, { ...working, address: 'term_0002', orcaSessionId: 'session-2' }]))
    await t.pass(MIN)
    const r = t.posts.at(-1)!.reports[0]
    assert.deepEqual([r.live, await t.run({ ...say, since: r.since }), t.typed.map((x) => x.terminalId)], [true, { ok: true }, [TERM]])
  })
  test('two Claude rows there, even when one has ended: neither is surely its own', async () => {
    for (const hasLivePty of [true, false]) {
      const t = await unnamed([idle, { ...idle, address: 'term_0002', orcaSessionId: 'session-2', hasLivePty }])
      assert.equal(t.posts.at(-1)!.reports[0].live, false)
      assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    }
  })
  test('its agent did not show in the first minute: a Claude opened there later is not its own', async () => {
    for (const wait of [MIN - 1000, 60 * MIN]) { // the first look after the minute has it, or a much later one
      const t = await unnamed([])
      await t.pass(wait)
      t.ps = ps(worktree([idle]))
      await t.pass(MIN)
      const r = t.posts.at(-1)!.reports[0]
      assert.deepEqual([r.agent, r.live], ['idle', false])
      assert.deepEqual([await t.run({ ...say, since: r.since }), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
    }
  })
  test('two Claude rows at first, then one: that is not surely its own either', async () => {
    const second = { ...idle, address: 'term_0002', orcaSessionId: 'session-2' }
    const t = await unnamed([idle, second])
    t.ps = ps(worktree([second]))
    t.tracker.onEvent(event()) // still in the first minute
    await t.pass(300)
    const r = t.posts.at(-1)!.reports[0]
    assert.deepEqual([r.agent, r.live], ['idle', false])
    assert.deepEqual([await t.run({ ...say, since: r.since }), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
  })
  test('a followed job that is resumed has its minute too, and is not its old Claude any more', async () => {
    const NEW = 'term_0009'
    const t = setup({ results: { 'terminal.create': { terminalId: NEW } } })
    await t.follow()
    t.ps = ps(worktree([{ ...started, address: NEW, orcaSessionId: 'session-2' }]))
    const since = at(t.now())
    assert.equal((await t.run({ kind: 'resume', workspaceId: WORKSPACE, prompt: 'plan it' })).ok, true)
    t.ps = ps(worktree([]))
    await t.run({ kind: 'track', tracked: [job({ terminalId: NEW })] })
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'working', live: false, since, message: 'All done.' }])
    await t.run({ kind: 'track', tracked: [job({ terminalId: NEW })] }) // the same start, not a new one
    await t.pass(MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
    t.ps = ps(worktree([idle]))
    await t.pass(MIN)
    const r = t.posts.at(-1)!.reports[0]
    assert.deepEqual([r.live, await t.run({ ...say, since: r.since }), t.typed.length], [false, { ok: false, code: 'failed', error: gone }, 1])
  })
  test('works while its setup can still run, stopped when none shows for ten minutes', async () => {
    const t = await begin()
    await t.pass(9 * MIN)
    assert.deepEqual([t.posts.length, t.posts[0].reports[0].agent], [1, 'working'])
    await t.pass(MIN)
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'stopped', live: false, since: at(T0 + 11 * MIN) }])
  })
  test('stopped after the first minute when no terminal runs there any more', async () => {
    const t = await begin()
    t.ps = ps(worktree([], { liveTerminalCount: 0, unverifiableTerminalCount: 1 })) // Orca can't tell
    await t.pass(2 * MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'working')
    t.ps = ps(worktree([], { liveTerminalCount: 0, unverifiableTerminalCount: 0 }))
    await t.pass(MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
    const early = await begin()
    early.ps = t.ps
    await early.pass(MIN - 1)
    early.tracker.onEvent(event())
    await early.pass(0)
    assert.equal(early.posts.at(-1)!.reports[0].agent, 'working') // it may not have opened yet
  })
  test('its own Claude that ended before it was seen running is stopped, not at work', async () => {
    const t = await begin()
    t.ps = ps(worktree([{ ...working, hasLivePty: false }]))
    await t.pass(MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
  })

  describe('after a slow setup, with no terminal named', () => {
    const PROMPT = `You are picking up a job\n\n## How to work ${'and so on '.repeat(40)}`
    /** As Orca shows it: on one line, cut. */
    const asked = PROMPT.replace(/\s+/g, ' ').slice(0, 200)
    const slow = async (a: PsAgent) => {
      const t = setup({ results: { 'workspace.create': { workspaceId: WORKSPACE } } })
      t.ps = ps(worktree([]))
      await t.hello([])
      await t.run({ kind: 'start', projectId: 'p1', name: 'n', mode: 'execute', prompt: PROMPT })
      await t.run({ kind: 'track', tracked: [job({ terminalId: null })] })
      await t.pass(5 * MIN)
      assert.equal(t.posts.at(-1)!.reports[0].agent, 'working')
      t.ps = ps(worktree([a]))
      await t.pass(MIN)
      return t
    }
    const last = (t: Awaited<ReturnType<typeof slow>>) => t.posts.at(-1)!.reports[0]
    const answered = async (t: Awaited<ReturnType<typeof slow>>) => [(await t.run({ ...say, since: last(t).since })).ok, t.typed.length]
    test("a Claude that got the job's prompt is its own", async () => {
      const t = await slow({ ...idle, prompt: asked })
      assert.deepEqual([last(t).agent, last(t).live, await answered(t)], ['idle', true, [true, 1]])
    })
    test('one first seen before it got a prompt is its own once it has it', async () => {
      const t = await slow({ ...started, prompt: '' })
      assert.deepEqual([last(t).live, await answered(t)], [false, [false, 0]])
      t.ps = ps(worktree([{ ...idle, prompt: asked }, { ...idle, address: 'term_0002', orcaSessionId: 'session-2', prompt: '' }]))
      await t.pass(MIN)
      assert.deepEqual([last(t).live, await answered(t), t.typed[0].terminalId], [true, [true, 1], TERM])
    })
    test('one opened by hand is not: it was asked something else, or nothing yet, or came second', async () => {
      for (const prompt of ['fix the tests', 'You are picking', undefined]) assert.deepEqual(await answered(await slow({ ...idle, prompt })), [false, 0])
      const t = await slow({ ...started, prompt: '' })
      for (const prompt of ['fix the tests', asked]) { // what it was asked first counts
        t.ps = ps(worktree([{ ...idle, prompt }]))
        await t.pass(MIN)
        assert.deepEqual([last(t).live, await answered(t)], [false, [false, 0]])
      }
      const two = await slow({ ...started, prompt: '' })
      two.ps = ps(worktree([{ ...idle, address: 'term_0002', orcaSessionId: 'session-2', prompt: asked }]))
      await two.pass(MIN)
      assert.deepEqual(await answered(two), [false, 0])
    })
  })
})

describe('a workspace that is gone', () => {
  const missing = ps(worktree([idle], { worktreeId: 'other', identity: { key: 'other' } }))
  test('missing twice in a row', async () => {
    const t = setup()
    await t.follow()
    t.ps = missing
    await t.pass(MIN)
    assert.equal(t.posts.length, 1)
    await t.pass(MIN)
    assert.deepEqual(t.posts.at(-1)!.reports, [{ ...base, agent: 'gone', live: false, since: at(t.now()), message: 'All done.' }])
  })
  test('a failed, a cut or a good answer between starts the count again or changes nothing', async () => {
    const t = setup()
    await t.follow()
    for (const answer of [missing, new NotDone('x'), { ...missing, truncated: true }, ps(worktree([idle])), missing]) {
      t.ps = answer
      await t.pass(MIN)
    }
    assert.equal(t.posts.length, 1)
    await t.pass(MIN)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'gone')
  })
  test('two looks close together are not enough', async () => {
    const t = setup()
    await t.follow()
    t.ps = missing
    for (let i = 0; i < 3; i++) {
      t.tracker.onEvent(event())
      await t.pass(3000)
    }
    assert.deepEqual([t.cli.length, t.posts.length], [3, 1])
    await t.pass(2000)
    t.tracker.onEvent(event())
    await t.pass(300)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'gone')
  })
  test('at once when Orca says it was removed', async () => {
    const t = setup()
    await t.follow()
    t.tracker.onRemoved({ workspaceId: 'other', kind: 'worktree', path: '/x' })
    await t.pass(300)
    assert.equal(t.posts.length, 1)
    t.tracker.onRemoved({ workspaceId: WORKTREE, workspaceListId: WORKSPACE, kind: 'worktree', path: '/x' })
    await until(() => t.posts.length === 2)
    assert.deepEqual([t.posts[1].reports[0].agent, t.cli], ['gone', []])
    t.ps = missing
    await t.pass(5 * MIN)
    assert.deepEqual([t.posts.length, t.cli.length], [2, 5]) // looked for every minute, as it may come back
  })
  test('one that shows again is followed again, as it was: missing, removed, or found by a restarted plugin', async () => {
    for (const how of ['missing', 'removed', 'restart']) {
      const store = new Store()
      let t = setup({ store })
      await t.follow()
      const before: OrcaJobReport = t.posts[0].reports[0]
      t.ps = missing
      if (how === 'removed') t.tracker.onRemoved({ workspaceId: WORKTREE, workspaceListId: WORKSPACE, kind: 'worktree', path: '/x' })
      await t.pass(how === 'removed' ? 0 : 2 * MIN)
      await until(() => t.posts.at(-1)!.reports[0].agent === 'gone')
      if (how === 'restart') {
        t.tracker.stop()
        t = setup({ store, now: T0 + 10 * MIN })
        t.ps = missing
        await t.hello()
        assert.equal(t.posts[0].reports[0].agent, 'gone')
      }
      t.ps = ps(worktree([idle]))
      await t.pass(MIN)
      assert.deepEqual(t.posts.at(-1)!.reports, [before]) // the same `since`: nothing new to tell the owner
      assert.deepEqual(await t.run({ kind: 'reply', text: 'go on', since: before.since }), { ok: true })
    }
  })
  test('one that shows again before its agent does keeps its state for a minute, then it stopped', async () => {
    for (const [name, a] of [['working', working], ['waiting', asking]] as const) {
      for (const gone of [true, false]) { // away for good, or for one look
        const t = setup()
        const before = await t.follow(a)
        assert.equal(before.agent, name)
        t.ps = missing
        await t.pass(gone ? 2 * MIN : MIN)
        assert.equal(t.posts.at(-1)!.reports[0].agent, gone ? 'gone' : name)
        const n = t.posts.length
        t.ps = ps(worktree([]))
        await t.pass(MIN)
        const back = (await t.tracker.refresh())[0]
        assert.deepEqual([back.agent, back.since, back.live], [name, before.since, false])
        assert.equal(back.question?.id, before.question?.id) // the same alert key and question
        assert.deepEqual(back.question?.options ?? [], []) // not to be answered from here
        assert.ok(t.posts.slice(n).every((p) => p.reports.every((r) => r.agent === name)))
        await t.pass(2 * MIN)
        const end = t.posts.at(-1)!.reports[0]
        assert.equal(end.agent, 'stopped')
        assert.ok(Date.parse(end.since) >= t.now() - 2 * MIN)
      }
    }
  })
  test('and one whose agent shows in that minute goes on as it was; when it then ends, it stopped at once', async () => {
    const t = setup()
    const before = await t.follow(working)
    t.ps = missing
    await t.pass(2 * MIN)
    t.ps = ps(worktree([]))
    await t.pass(MIN)
    t.ps = ps(worktree([working]))
    t.tracker.onEvent(event())
    await t.pass(300)
    assert.deepEqual(t.posts.at(-1)!.reports, [before])
    t.ps = ps(worktree([]))
    t.tracker.onEvent(event())
    await t.pass(300)
    assert.equal(t.posts.at(-1)!.reports[0].agent, 'stopped')
  })
  test('a look that began before Orca said it was removed does not bring it back', async () => {
    const t = setup()
    await t.follow()
    let release: () => void = () => undefined
    t.onPs = () => new Promise((r) => (release = r))
    t.tracker.onEvent(event())
    await t.pass(300)
    t.tracker.onRemoved({ workspaceId: WORKTREE, workspaceListId: WORKSPACE, kind: 'worktree', path: '/x' })
    t.onPs = async () => undefined
    release()
    await t.pass(300)
    assert.deepEqual(t.posts.slice(1).flatMap((p) => p.reports.map((r) => r.agent)), ['gone'])
  })
})

describe('when it looks', () => {
  test('several events within 300 ms: one ps', async () => {
    const t = setup()
    await t.follow(working)
    t.ps = ps(worktree([idle]))
    for (let i = 0; i < 5; i++) {
      t.tracker.onEvent(event())
      await t.pass(50)
    }
    assert.deepEqual(t.cli, [])
    await t.pass(50)
    assert.deepEqual([t.cli, t.posts.length], [['ps'], 2])
  })
  test('not for another workspace, nor while the same turn goes on', async () => {
    const t = setup()
    await t.follow(working)
    t.tracker.onEvent(event({ workspaceId: 'other', workspaceListId: undefined }))
    t.tracker.onEvent(event({ workspaceId: null, workspaceListId: undefined }))
    t.tracker.onEvent(event({ state: 'working', mainAgent: { state: 'working', stateStartedAt: T0 } }))
    await t.pass(1000)
    assert.deepEqual(t.cli, [])
    t.tracker.onEvent(event({ state: 'working', mainAgent: { state: 'working', stateStartedAt: T0 + 1 } }))
    await t.pass(1000)
    assert.deepEqual(t.cli, ['ps'])
  })
  test('working events: 2 s between two looks; any other event is not held up', async () => {
    const t = setup()
    await t.follow(working)
    const turn = (n: number) => event({ state: 'working', mainAgent: { state: 'working', stateStartedAt: T0 + n } })
    await t.pass(MIN - 1000) // the look of the minute is a second away
    t.cli = []
    await t.pass(1000)
    assert.equal(t.cli.length, 1)
    for (let i = 1; i <= 19; i++) {
      t.tracker.onEvent(turn(i))
      await t.pass(100)
    }
    assert.equal(t.cli.length, 1)
    await t.pass(100)
    assert.equal(t.cli.length, 2)
    t.tracker.onEvent(turn(50))
    await t.pass(100)
    for (const state of ['waiting', 'done'] as const) {
      const before: number = t.cli.length
      t.tracker.onEvent(event({ state }))
      t.tracker.onEvent(turn(51))
      await t.pass(299)
      assert.equal(t.cli.length, before)
      await t.pass(1)
      assert.equal(t.cli.length, before + 1)
    }
  })
  test('a working event during a slow look: the next one is 2 s after its end', async () => {
    const t = setup()
    await t.follow(working)
    let release: () => void = () => undefined
    t.onPs = () => new Promise((r) => (release = r))
    t.tracker.onEvent(event())
    await t.pass(300)
    t.tracker.onEvent(event({ state: 'working' }))
    await t.pass(5000)
    t.onPs = async () => undefined
    release()
    await t.pass(1900)
    assert.equal(t.cli.length, 1)
    await t.pass(2100)
    assert.equal(t.cli.length, 2)
  })
  test('when the terminals of the workspace changed', async () => {
    const t = setup()
    await t.follow()
    t.tracker.onWorkspaceChanged({ context: { workspaceId: 'other', branch: 'b', displayName: 'd', terminals: [] } })
    t.tracker.onWorkspaceChanged({ context: null })
    await t.pass(300)
    assert.deepEqual(t.cli, [])
    t.tracker.onWorkspaceChanged({ context: { workspaceId: WORKSPACE, branch: 'b', displayName: 'd', terminals: [] } })
    await t.pass(300)
    assert.deepEqual(t.cli, ['ps'])
  })
  test('every minute while jobs are followed, never without', async () => {
    const t = setup()
    await t.hello([])
    await t.pass(5 * MIN)
    assert.deepEqual([t.cli, t.posts], [[], []])
    await t.run({ kind: 'track', tracked: [job()] })
    t.cli = []
    await t.pass(3 * MIN)
    assert.deepEqual(t.cli, ['ps', 'ps', 'ps'])
    await t.run({ kind: 'track', tracked: [] })
    await t.pass(3 * MIN)
    assert.equal(t.cli.length, 3)
  })
  test('nothing after the end', async () => {
    const t = setup()
    await t.follow()
    t.tracker.onEvent(event())
    t.tracker.stop()
    await t.pass(3 * MIN)
    assert.deepEqual([t.cli, t.timers()], [[], 0])
  })
})

describe('what it posts', () => {
  test('all jobs after a hello, as a catch-up; then only what changed', async () => {
    const t = setup()
    t.ps = ps(worktree([idle, { ...working, address: 'term_0002' }]))
    await t.hello([job(), job({ jobId: 'j2', terminalId: 'term_0002' })])
    assert.deepEqual(t.posts.map((p) => [p.reports.map((r) => r.jobId), p.reconnect, p.adopted]), [[['j1', 'j2'], true, undefined]])
    await t.pass(MIN)
    assert.equal(t.posts.length, 1)
    t.ps = ps(worktree([idle, { ...idle, address: 'term_0002' }]))
    await t.pass(MIN)
    assert.deepEqual(t.posts.slice(1).map((p) => [p.reports.map((r) => r.jobId), p.reconnect]), [[['j2'], false]])
  })
  test('a list of jobs keeps the newer terminal of a job', async () => {
    const t = setup()
    await t.follow()
    t.ps = ps(worktree([{ ...idle, address: 'term_0009' }]))
    await t.pass(MIN)
    await t.run({ kind: 'track', tracked: [job()] })
    t.ps = ps(worktree([]))
    t.tracker.track([job()])
    await t.run({ kind: 'open' })
    assert.deepEqual(t.host.callsOf('terminal.focus'), [{ terminalId: 'term_0009' }])
  })
  test('a list of jobs replaces the earlier one and is answered with a report of each', async () => {
    const t = setup()
    await t.follow()
    assert.deepEqual(await t.run({ kind: 'track', tracked: [job(), job({ jobId: 'j2' })] }), { ok: true })
    assert.deepEqual([t.posts[1].reports.map((r) => r.jobId), t.posts[1].reconnect], [['j1', 'j2'], false])
    await t.run({ kind: 'track', tracked: [job({ jobId: 'j2' })] })
    assert.deepEqual(t.posts[2].reports.map((r) => r.jobId), ['j2'])
  })
  test('what could not be read or posted goes out at the next look, still as a catch-up', async () => {
    const t = setup()
    t.ps = new NotDone('x')
    await t.hello()
    t.ps = ps(worktree([idle]))
    t.postFails = true
    await t.pass(MIN)
    t.postFails = false
    await t.pass(MIN)
    assert.deepEqual(t.posts.map((p) => [p.reports.length, p.reconnect]), [[1, true]])
  })
  test('a look that began for another set of jobs is dropped', async () => {
    const t = setup()
    await t.follow()
    let release: () => void = () => undefined
    t.onPs = () => new Promise((r) => (release = r))
    t.ps = ps(worktree([working]))
    t.tracker.onEvent(event())
    await t.pass(300)
    t.onPs = async () => undefined
    t.ps = ps(worktree([failed]))
    const next = t.tracker.hello(reply({ app: { id: 'app-2', name: 'Other' }, tracked: [job(), job({ jobId: 'other' })] }))
    release()
    await next
    assert.deepEqual(t.posts.slice(1).map((p) => p.reports.map((r) => [r.jobId, r.agent])), [[['j1', 'stopped'], ['other', 'stopped']]])
  })
})

describe('jobs from before the plugin', () => {
  const offer = (o: object = {}) => ({ jobId: 'old', worktree: 'ai-fix-login-abc123', project: 'web', ...o })
  test('one clear match is taken, by its name or its folder', async () => {
    for (const w of [{}, { displayName: 'renamed' }, { path: '/code/web/moved' }]) {
      const t = setup()
      t.ps = ps(worktree([idle], w), worktree([], { repo: 'api', worktreeId: 'x', identity: { key: 'x' } }))
      await t.hello([], [offer()])
      assert.deepEqual(t.posts, [{ reports: [{ ...base, jobId: 'old', agent: 'idle', message: 'All done.' }], reconnect: true, adopted: [{ jobId: 'old', workspaceId: WORKSPACE, terminalId: TERM }] }])
    }
  })
  test('none and two are left out, and said once', async () => {
    const t = setup()
    t.ps = ps(worktree([idle]), worktree([idle], { worktreeId: 'x', identity: { key: 'x' } }))
    await t.hello([], [offer(), offer({ jobId: 'none', worktree: 'nope' })])
    await t.pass(2 * MIN)
    assert.deepEqual(t.posts, [{ reports: [], reconnect: true, adopted: [] }])
  })
  test('its terminal is left open with two sessions, and with none', async () => {
    for (const agents of [[], [idle, { ...idle, address: 'term_0002' }]]) {
      const t = setup()
      t.ps = ps(worktree(agents))
      await t.hello([], [offer()])
      assert.equal(t.posts[0].adopted![0].terminalId, null)
    }
  })
  const none = { ...base, jobId: 'old', agent: 'idle', live: false, noAgent: true }
  const reports = (t: ReturnType<typeof setup>) => t.posts.flatMap((p) => p.reports)
  test('one with no Claude there says nothing for a minute, then that; not once one was there', async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    await t.hello([], [offer()])
    assert.deepEqual(t.posts, [{ reports: [], reconnect: true, adopted: [{ jobId: 'old', workspaceId: WORKSPACE, terminalId: null }] }])
    await t.run({ kind: 'track', tracked: [job({ jobId: 'old', terminalId: null })] })
    await t.pass(MIN - 1)
    assert.deepEqual(reports(t), [])
    await t.pass(MIN)
    assert.deepEqual(reports(t).map(({ since, ...r }) => r), [(({ since, ...r }) => r)(none)])
    t.ps = ps(worktree([idle]))
    assert.equal((await t.tracker.refresh())[0].noAgent, undefined)
    t.ps = ps(worktree([]))
    assert.equal((await t.tracker.refresh())[0].noAgent, undefined)
  })
  test('one whose Claude shows within the minute is told as it is, never as without one', async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    await t.hello([], [offer()])
    t.ps = ps(worktree([idle]))
    await t.pass(3 * MIN)
    assert.deepEqual(reports(t), [{ ...base, jobId: 'old', agent: 'idle', live: false, message: 'All done.' }]) // not surely the job's own
  })
  test('the minute runs again after a restart of the plugin, or when the workspace was away', async () => {
    const store = new Store()
    const t = setup({ store })
    t.ps = ps(worktree([]))
    await t.hello([], [offer()])
    await t.pass(MIN / 2)
    const again = setup({ store, now: t.now() + MIN })
    again.ps = ps(worktree([]))
    await again.hello([job({ jobId: 'old', terminalId: null })])
    assert.deepEqual(reports(again), [])
    again.ps = ps()
    assert.deepEqual(await again.tracker.refresh(), [])
    again.ps = ps(worktree([]))
    await again.pass(MIN)
    assert.deepEqual(reports(again), [])
    await again.pass(2 * MIN)
    assert.equal(reports(again)[0].noAgent, true)
  })
  test('one removed in that minute says so, and waits a whole one when it is back', async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    await t.hello([], [offer()])
    await t.pass(MIN / 2)
    t.ps = ps()
    t.tracker.onRemoved({ workspaceId: WORKTREE, workspaceListId: WORKSPACE } as Parameters<JobTracker['onRemoved']>[0])
    await t.pass(1000)
    assert.deepEqual(reports(t).map((r) => r.agent), ['gone'])
    t.ps = ps(worktree([]))
    await t.pass(MIN)
    assert.deepEqual(reports(t).map((r) => r.agent), ['gone'])
    await t.pass(2 * MIN)
    assert.deepEqual(reports(t).map((r) => [r.agent, r.noAgent]), [['gone', undefined], ['idle', true]])
  })
  test('one with an open or merged pull request, or with a Claude, running or not, is told at once', async () => {
    for (const [agents, w] of [[[], { linkedPR: pr('open') }], [[], { linkedPR: pr('merged') }], [[idle], {}], [[{ ...idle, hasLivePty: false }], {}], [[idle, { ...idle, address: 'term_0002' }], {}]] as [PsAgent[], Partial<PsWorktree>][]) {
      const t = setup()
      t.ps = ps(worktree(agents, w))
      await t.hello([], [offer()])
      assert.equal(t.posts[0].reports.length, 1)
      assert.equal(t.posts[0].reports[0].noAgent, undefined)
    }
  })
  test('a failed or cut look says nothing; they are looked for again at the next one', async () => {
    for (const bad of [new NotDone('x'), { ...ps(worktree([idle])), truncated: true }]) {
      const t = setup()
      t.ps = bad
      await t.hello([], [offer()])
      t.ps = ps(worktree([idle]))
      assert.deepEqual(t.posts, [])
      await t.pass(2 * MIN)
      assert.deepEqual((t.posts as Posted[]).map((p) => [p.adopted?.length, p.reports.length, p.reconnect]), [[1, 1, true]])
    }
  })
  test('what was found is said until the app took it, also when its list of jobs came between', async () => {
    const t = setup()
    t.postFails = true
    await t.hello([], [offer()])
    await t.run({ kind: 'track', tracked: [] })
    t.postFails = false
    await t.pass(2 * MIN)
    assert.deepEqual(t.posts.map((p) => [p.adopted, p.reports.map((r) => r.jobId), p.reconnect]), [[[{ jobId: 'old', workspaceId: WORKSPACE, terminalId: TERM }], ['old'], true]])
  })
})

describe('start', () => {
  const start = { kind: 'start', projectId: 'p1', name: 'ai-fix-login-abc123', mode: 'execute', prompt: '--x "$(id)"\nשלום' }
  const NAME = 'ai-fix-login-abc123'
  /** `workspace.create` fails; from then on `ps` answers `after`. */
  const failing = (e: Error, before: Ps | Error, after: Ps | Error) => {
    const t: ReturnType<typeof setup> = setup({ results: { 'workspace.create': () => { t.ps = after; throw e } } })
    t.ps = before
    return t
  }
  const outcome = async (t: ReturnType<typeof setup>) => {
    const result = t.run(start).catch(() => 'threw')
    await t.pass(15_000)
    return result
  }
  const unclear = () => hostError('action_failed', 'Orca could not complete this action')
  const createdBut = () => hostError('action_failed', `Claude didn't start; the workspace was created: ${WORKSPACE}`)
  const fails = (e: Error) => () => { throw e }

  test('execute: one new workspace with Claude and the prompt; the rest is up to Orca', async () => {
    const t = setup()
    assert.deepEqual(await t.run(start), { ok: true, workspaceId: WORKSPACE, terminalId: TERM, worktree: 'ai-fix-login-abc123' })
    assert.deepEqual(t.host.callsOf('workspace.create'), [{ projectId: 'p1', hostId: 'local', name: start.name, open: false, agent: 'claude', prompt: start.prompt }])
    assert.deepEqual([t.typed, t.host.callsOf('terminal.create')], [[], []])
  })
  test('the name is the one Orca shows, and left out when it can not be read', async () => {
    const t = setup()
    t.ps = ps(worktree([idle], { displayName: 'ai-fix-login-abc123-2' }))
    assert.deepEqual(await t.run(start), { ok: true, workspaceId: WORKSPACE, terminalId: TERM, worktree: 'ai-fix-login-abc123-2' })
    t.ps = new NotDone('x')
    assert.deepEqual(await t.run(start), { ok: true, workspaceId: WORKSPACE, terminalId: TERM })
  })
  test('a project that is not there any more', async () => {
    for (const mode of ['execute', 'discuss']) {
      const t = setup({ results: { 'project.list': { projects: [{ ...PROJECT, hostId: 'ssh:x' }], truncated: false } } })
      assert.deepEqual(await t.run({ ...start, mode }), { ok: false, code: 'failed', error: 'Project not found in Orca' })
      assert.deepEqual(t.host.callsOf('workspace.create'), [])
    }
  })
  test('refused: nothing happened', async () => {
    const t = setup({ results: { 'workspace.create': fails(hostError('action_failed', 'no such branch')) } })
    assert.deepEqual(await t.run(start), { ok: false, code: 'failed', error: 'no such branch' })
  })
  test('made, but Claude did not start: says which workspace, after 10 s', async () => {
    for (const e of [createdBut(), unclear()]) for (const w of [{}, { displayName: 'x', path: `/code/web/${NAME}-2` }]) {
      const t = failing(e, ps(), ps(worktree([], w)))
      const result = t.run(start)
      let done = false
      void result.then(() => { done = true }, () => { done = true })
      await t.pass(9000)
      assert.equal(done, false)
      await t.pass(2000)
      assert.deepEqual(await result, { ok: false, code: 'failed', error: e.message, workspaceId: WORKSPACE, worktree: worktree([], w).displayName })
    }
  })
  test('failed, but Claude is in the new workspace, at once or a little later: no result', async () => {
    for (const e of [createdBut(), unclear()]) for (const a of [working, { ...started, address: undefined }]) {
      assert.equal(await outcome(failing(e, ps(), ps(worktree([a])))), 'threw')
      const t = failing(e, ps(), ps(worktree([])))
      const result = t.run(start).catch(() => 'threw')
      await t.pass(5000)
      t.ps = ps(worktree([a]))
      await t.pass(1000)
      assert.equal(await result, 'threw')
    }
  })
  test('failed, and Orca can not tell what it made: no result', async () => {
    const one = worktree([])
    const two = worktree([], { worktreeId: 'x', identity: { key: 'x' }, path: `/code/web/${NAME}-2` })
    for (const e of [createdBut(), unclear()]) for (const after of [new NotDone('x'), { ...ps(), truncated: true }, { ...ps(one), truncated: true }]) assert.equal(await outcome(failing(e, ps(), after)), 'threw')
    assert.equal(await outcome(failing(unclear(), ps(), ps(one, two))), 'threw')
    for (const before of [new NotDone('x'), { ...ps(), truncated: true }]) assert.equal(await outcome(failing(unclear(), before, ps(one))), 'threw') // it may be an older one
  })
  test('failed, and the workspace Orca named does not show: looked for during 10 s, then no result', async () => {
    const t = failing(createdBut(), ps(), ps())
    const result = t.run(start).catch(() => 'threw')
    let done = false
    void result.then(() => { done = true })
    await t.pass(9000)
    assert.equal(done, false)
    await t.pass(2000)
    assert.equal(await result, 'threw')
    const late = failing(createdBut(), ps(), ps())
    const second = late.run(start)
    await late.pass(5000)
    late.ps = ps(worktree([]))
    await late.pass(6000)
    assert.deepEqual(await second, { ok: false, code: 'failed', error: createdBut().message, workspaceId: WORKSPACE, worktree: NAME })
  })
  test('failed, and no new workspace of that name in the project: nothing happened', async () => {
    const plain = { ok: false, code: 'failed', error: unclear().message }
    const old = worktree([working])
    const others = [worktree([], { worktreeId: 'y', identity: { key: 'y' }, repoId: 'p2', repo: 'api' }), worktree([], { worktreeId: 'z', identity: { key: 'z' }, displayName: 'other', path: `/code/web/${NAME}-new` })]
    assert.deepEqual(await outcome(failing(unclear(), ps(old), ps(old, ...others))), plain)
    assert.deepEqual(await outcome(failing(unclear(), new NotDone('x'), ps())), plain)
  })
  test('no answer: it may have started, so no result', async () => {
    for (const mode of ['execute', 'discuss']) for (const code of ['timeout', 'cancelled', 'unavailable', 'something_new']) {
      const t = setup({ results: { 'workspace.create': fails(hostError(code, 'x')) } })
      assert.equal(await t.run({ ...start, mode }).then(() => 'answered', () => 'threw'), 'threw')
    }
  })

  const discuss = { ...start, mode: 'discuss' }
  const where = { workspaceId: WORKSPACE, worktree: 'ai-fix-login-abc123' }
  test('discuss: a workspace, Claude in plan mode, and the prompt once it is ready', async () => {
    const t = setup()
    t.ps = ps(worktree([]))
    const result = t.run(discuss)
    await t.pass(1000)
    t.ps = ps(worktree([{ ...started, state: 'working' }]))
    await t.pass(1000)
    assert.deepEqual(t.typed, [])
    t.ps = ps(worktree([started]))
    await t.pass(1000)
    assert.deepEqual(await result, { ok: true, terminalId: TERM, ...where })
    assert.deepEqual(t.host.callsOf('workspace.create'), [{ projectId: 'p1', hostId: 'local', name: start.name, open: false }])
    assert.deepEqual(t.host.callsOf('terminal.create'), [{ workspaceId: WORKSPACE, command: 'claude --permission-mode plan' }])
    assert.deepEqual([t.typed, t.cli.slice(-2)], [[{ terminalId: TERM, text: start.prompt, enter: true }], ['ps', 'send']])
  })
  test('discuss: Claude never gets ready, so nothing is typed', async () => {
    for (const answer of [ps(worktree([])), ps(worktree([{ ...started, address: 'term_0002' }])), ps(worktree([{ ...started, hasLivePty: false }])), ps(worktree([permission])), new NotDone('x')]) {
      const t = setup()
      t.ps = answer
      const result = t.run(discuss)
      await t.pass(31_000)
      const r = await result
      assert.deepEqual([r.ok, r.workspaceId, t.typed], [false, WORKSPACE, []])
    }
  })
  test('discuss: what surely did not take the prompt names the workspace', async () => {
    for (const [sent, code] of [['blocked', 'blocked'], ['shell', 'failed'], [new NotDone('closed'), 'failed']] as const) {
      const t = setup()
      t.sent = sent
      const r = await t.run(discuss)
      assert.deepEqual({ ...r, error: '' }, { ok: false, code, error: '', ...where })
      assert.equal(t.typed.length, 1)
    }
    for (const code of ['action_failed', 'timeout']) {
      const t = setup({ results: { 'terminal.create': fails(hostError(code, 'x')) } })
      assert.deepEqual({ ...(await t.run(discuss)), error: '' }, { ok: false, code: 'failed', error: '', ...where })
    }
  })
  test('discuss: a prompt that may have been taken has no result', async () => {
    const t = setup()
    t.sent = new Error('no answer')
    assert.equal(await t.run(discuss).then(() => 'answered', () => 'threw'), 'threw')
  })

  const resume = { kind: 'resume', workspaceId: WORKSPACE, prompt: 'plan it' }
  test('discuss and resume: a prompt too long to type is refused before anything is made; execute types none', async () => {
    for (const c of [discuss, resume]) {
      const t = setup()
      t.fits = c.prompt.length - 1
      assert.deepEqual(await t.run(c), { ok: false, code: 'failed', error: 'The text is too long to send to Claude' })
      assert.deepEqual([t.host.callsOf('workspace.create'), t.host.callsOf('terminal.create'), t.typed], [[], [], []])
    }
    const t = setup()
    t.fits = 0
    assert.equal((await t.run(start)).ok, true)
  })
  test('resume: plan mode in the workspace that is there', async () => {
    const t = setup()
    assert.deepEqual(await t.run(resume), { ok: true, terminalId: TERM, ...where })
    assert.deepEqual([t.host.callsOf('workspace.create'), t.typed], [[], [{ terminalId: TERM, text: 'plan it', enter: true }]])
  })
  test('resume: the workspace is gone, or Orca can not be read', async () => {
    const t = setup()
    t.ps = ps()
    assert.equal(((await t.run(resume)) as { code: string }).code, 'not-found')
    t.ps = new NotDone('x')
    assert.equal(((await t.run(resume)) as { code: string }).code, 'failed')
    assert.deepEqual(t.host.callsOf('terminal.create'), [])
  })
})

describe('reply', () => {
  const say = { kind: 'reply', text: '--go "on" $(id)\nכן', since: at(T0) }
  test('typed once with Enter, right after a look', async () => {
    for (const a of [idle, failed, interrupted]) {
      const t = setup()
      await t.follow(a)
      assert.deepEqual(await t.run({ ...say, since: '2026-12-22T12:00:00.000+02:00' }), { ok: true })
      assert.deepEqual([t.cli, t.typed], [['ps', 'send'], [{ terminalId: TERM, text: say.text, enter: true }]])
    }
  })
  test('Claude is not there: failed, and never typed', async () => {
    for (const agents of [[], [{ ...idle, hasLivePty: false }], [{ ...idle, agentType: 'codex' }], [{ ...idle, address: 'term_0002', orcaSessionId: 'session-2' }]]) {
      const t = setup()
      await t.follow()
      t.ps = ps(worktree(agents))
      assert.deepEqual(await t.run(say), { ok: false, code: 'failed', error: gone })
      assert.deepEqual(t.typed, [])
    }
  })
  test('it moved on: stale, and never typed', async () => {
    for (const a of [working, asking, permission, { ...idle, state: 'working' as const }, { ...idle, mainAgent: { state: 'done', stateStartedAt: T0 + 1 } }]) {
      const t = setup()
      await t.follow()
      t.ps = ps(worktree([a]))
      assert.equal(((await t.run(say)) as { code: string }).code, 'stale')
      assert.deepEqual(t.typed, [])
    }
  })
  test('without a look nothing is typed', async () => {
    const t = setup()
    await t.follow()
    t.ps = new NotDone("Orca didn't answer")
    assert.deepEqual([await t.run(say), t.typed], [{ ok: false, code: 'failed', error: "Orca didn't answer" }, []])
  })
  test('a dialog, a shell and a closed terminal are told, once', async () => {
    for (const [sent, code] of [['blocked', 'blocked'], ['shell', 'failed'], [new NotDone('closed'), 'failed']] as const) {
      const t = setup()
      await t.follow()
      t.sent = sent
      assert.equal(((await t.run(say)) as { code: string }).code, code)
      assert.equal(t.typed.length, 1)
      assert.equal(t.logs.length, sent === 'shell' ? 1 : 0)
      assert.equal(t.logs.join().includes('go "on"'), false)
    }
  })
  test('no answer: no result, and not typed again', async () => {
    const t = setup()
    await t.follow()
    t.sent = new Error('no answer')
    assert.equal(await t.run(say).then(() => 'answered', () => 'threw'), 'threw')
    assert.equal(t.typed.length, 1)
  })
  test('a job it does not follow', async () => {
    const t = setup()
    await t.follow()
    assert.equal(((await t.run({ ...say, jobId: 'other' })) as { code: string }).code, 'not-found')
  })
})

describe('answer', () => {
  const pick = async (t: ReturnType<typeof setup>, o: object = {}) => {
    const { question } = await t.follow(asking)
    return { kind: 'answer', questionId: question!.id, option: 2, ...o }
  }
  test('types the digit only, right after a look', async () => {
    const t = setup()
    assert.deepEqual(await t.run(await pick(t)), { ok: true })
    assert.deepEqual([t.typed, t.cli.slice(-2)], [[{ terminalId: TERM, text: '2', enter: false }], ['ps', 'send']])
  })
  test('another question, or none: stale', async () => {
    for (const a of [{ ...asking, toolInput: 'Which car?' }, { ...asking, mainAgent: { state: 'waiting', stateStartedAt: T0 + 1 } }, idle, working, permission]) {
      const t = setup()
      const c = await pick(t)
      t.ps = ps(worktree([a]))
      assert.equal(((await t.run(c)) as { code: string }).code, 'stale')
      assert.deepEqual(t.typed, [])
    }
  })
  test('Claude is not there', async () => {
    const t = setup()
    const c = await pick(t)
    t.ps = ps(worktree([]))
    t.screen = new NotDone('closed')
    assert.deepEqual([await t.run(c), t.typed], [{ ok: false, code: 'failed', error: gone }, []])
  })
  test('only an option the screen shows now', async () => {
    for (const option of [0, 3, 1.5, -1, '1', 12]) {
      const t = setup()
      assert.equal((await t.run(await pick(t, { option }))).ok, false)
      assert.deepEqual(t.typed, [])
    }
    const t = setup()
    const c = await pick(t)
    t.screen = TWO_SCREEN
    assert.equal(((await t.run(c)) as { code: string }).code, 'blocked')
    assert.deepEqual(t.typed, [])
  })
})

describe('open', () => {
  test('shows the workspace and its terminal', async () => {
    const t = setup()
    await t.follow()
    assert.deepEqual(await t.run({ kind: 'open' }), { ok: true })
    assert.deepEqual([t.host.callsOf('workspace.open'), t.host.callsOf('terminal.focus')], [[{ workspaceId: WORKSPACE }], [{ terminalId: TERM }]])
  })
  test('a closed terminal still opens the workspace', async () => {
    const t = setup({ results: { 'terminal.focus': () => { throw hostError('action_failed', 'no live terminal has this id') } } })
    await t.follow()
    assert.deepEqual(await t.run({ kind: 'open' }), { ok: true })
  })
  test('refused, or not followed', async () => {
    const t = setup({ results: { 'workspace.open': () => { throw hostError('action_failed', 'no workspace has this id') } } })
    await t.follow()
    assert.deepEqual(await t.run({ kind: 'open' }), { ok: false, code: 'failed', error: 'no workspace has this id' })
    assert.equal(((await t.run({ kind: 'open', jobId: 'x' })) as { code: string }).code, 'not-found')
  })
})

test('a command it does not know does nothing', async () => {
  assert.equal((await setup().run({ kind: 'dance' })).ok, false)
})

describe('which job a tool call is of', () => {
  const calls = { byTerminal: { workspaceId: null, terminalId: TERM }, byWorkspace: { workspaceId: WORKTREE }, byListId: { workspaceId: WORKSPACE }, otherTerminal: { workspaceId: WORKTREE, terminalId: 'term_9' } }

  test('by its terminal, else by its workspace, by both its ids', async () => {
    const t = setup()
    await t.follow(working)
    for (const [how, e] of Object.entries(calls)) assert.equal(t.tracker.jobOf(e), 'j1', how)
    for (const e of [{ workspaceId: null }, { workspaceId: 'repo-1::/other' }, { workspaceId: null, terminalId: 'term_9' }]) assert.equal(t.tracker.jobOf(e), null)
  })

  test('of two jobs in one workspace, the one of that terminal, else the one that works', async () => {
    const t = setup()
    t.ps = ps(worktree([agent({ address: 'term_1', orcaSessionId: 's1' }), { ...working, address: 'term_2', orcaSessionId: 's2' }]))
    await t.hello([job({ terminalId: 'term_1' }), job({ jobId: 'j2', terminalId: 'term_2' })])
    assert.deepEqual([t.tracker.jobOf({ workspaceId: WORKTREE, terminalId: 'term_1' }), t.tracker.jobOf({ workspaceId: WORKTREE })], ['j1', 'j2'])
  })

  test('since when the app has it as working: only once the report is posted', async () => {
    const t = setup()
    assert.equal(t.tracker.workingSince('j1'), null)
    t.postFails = true
    t.ps = ps(worktree([working]))
    await t.hello()
    assert.equal(t.tracker.workingSince('j1'), null)
    t.postFails = false
    await t.pass(MIN)
    assert.deepEqual([t.tracker.workingSince('j1'), t.tracker.waits('j1')], [T0, false])
    t.ps = ps(worktree([asking]))
    await t.pass(MIN)
    assert.deepEqual([t.tracker.workingSince('j1'), t.tracker.waits('j1')], [null, true])
    t.ps = ps(worktree([idle]))
    await t.pass(MIN)
    assert.equal(t.tracker.workingSince('j1'), null)
  })

  test('says when reports were posted, and not when they were not', async () => {
    const t = setup()
    t.postFails = true
    await t.hello()
    assert.equal(t.posted, 0)
    t.postFails = false
    await t.pass(MIN)
    assert.equal(t.posted, 1)
  })
})

describe('what a job used', () => {
  const session = (messageCount: number, totalTokens: number, o: object = {}) => ({
    sessionId: `s${messageCount}`, agent: 'claude', title: 'Private words', workspaceId: WORKSPACE, hostId: 'local', branch: null, createdAt: null, updatedAt: T0, messageCount, totalTokens, running: false, ...o,
  })
  const listed = (...sessions: object[]) => ({ sessions, truncated: false })
  const usageOf = (t: ReturnType<typeof setup>) => t.posts.at(-1)!.reports[0].usage
  const reads = (t: ReturnType<typeof setup>) => t.host.callsOf('agent.listSessions').length
  /** Lets what was asked arrive and be posted. */
  const settle = async () => { for (let i = 0; i < 5; i++) await tick() }

  test('the sum of the Claude sessions of its workspace, and nothing else of them', async () => {
    const t = setup({ sessions: () => listed(session(40, 1_000_000), session(2, 200_000), session(9, 9, { agent: 'codex' })) })
    await t.follow(working)
    await settle()
    assert.deepEqual(usageOf(t), { messages: 42, tokens: 1_200_000 })
    assert.deepEqual(t.host.callsOf('agent.listSessions'), [{ workspaceId: WORKSPACE, limit: 200 }])
    assert.equal(JSON.stringify(t.posts).includes('Private'), false)
    assert.deepEqual(t.host.refusals, [])
  })

  test('is read at most every 30 s while it works', async () => {
    let n = 0
    const t = setup({ sessions: () => listed(session(++n, n)) })
    await t.follow(working)
    await settle()
    for (let i = 0; i < 9; i++) {
      t.tracker.onEvent(event({ state: 'done' }))
      await t.pass(3000)
    }
    assert.equal(reads(t), 1)
    await t.pass(MIN)
    await settle()
    assert.equal(reads(t), 2)
    assert.deepEqual(usageOf(t), { messages: 2, tokens: 2 })
  })

  test('is read again after it stopped working, until Orca surely counted its last turn, and then no more', async () => {
    const t = setup({ sessions: () => listed(session(1, 1)) })
    await t.follow(working)
    await settle()
    t.ps = ps(worktree([idle]))
    await t.pass(MIN)
    await settle()
    await t.pass(10 * MIN)
    await settle()
    assert.equal(reads(t), 2)
  })

  test('of a job that isn\'t working is read once', async () => {
    const t = setup({ sessions: () => listed(session(1, 1)) })
    await t.follow(idle)
    await settle()
    await t.pass(10 * MIN)
    await settle()
    assert.deepEqual([reads(t), usageOf(t)], [1, { messages: 1, tokens: 1 }])
  })

  test('nothing from an Orca that can\'t list sessions, or a workspace without any', async () => {
    const old = setup()
    await old.follow(working)
    await settle()
    const none = setup({ sessions: () => listed() })
    await none.follow(working)
    await settle()
    for (const t of [old, none]) assert.deepEqual([t.posts.length, 'usage' in t.posts[0].reports[0]], [1, false])
    assert.equal(reads(old), 0)
  })

  test('when Orca refuses, that job is asked about again only after 10 minutes', async () => {
    const t = setup({ sessions: () => { throw hostError('action_failed', 'no workspace has this id') } })
    await t.follow(working)
    await settle()
    for (let i = 0; i < 9; i++) await t.pass(MIN)
    assert.equal(reads(t), 1)
    await t.pass(2 * MIN)
    await settle()
    assert.equal(reads(t), 2)
  })

  test('a slow answer holds no report up, and is posted without another look', async () => {
    let answer: (v: unknown) => void = () => undefined
    const t = setup({ sessions: () => new Promise((r) => (answer = r)) })
    await t.follow(working)
    t.ps = ps(worktree([idle]))
    await t.pass(MIN)
    assert.deepEqual([t.posts.at(-1)!.reports[0].agent, usageOf(t)], ['idle', undefined])
    t.cli = []
    answer(listed(session(3, 4)))
    await settle()
    assert.deepEqual([usageOf(t), t.posts.at(-1)!.reports[0].agent, t.cli], [{ messages: 3, tokens: 4 }, 'idle', []])
  })

  test('is kept over a restart of the plugin, and told of a job whose workspace is gone', async () => {
    const store = new Store()
    const before = setup({ store, sessions: () => listed(session(3, 4)) })
    await before.follow(working)
    await settle()
    const t = setup({ store }) // it can't list them any more
    t.ps = ps(worktree([working]))
    await t.hello()
    assert.deepEqual(usageOf(t), { messages: 3, tokens: 4 })
    t.tracker.onRemoved({ workspaceId: WORKTREE, workspaceListId: WORKSPACE, kind: 'worktree', path: '/x' })
    await settle()
    assert.deepEqual([t.posts.at(-1)!.reports[0].agent, usageOf(t)], ['gone', { messages: 3, tokens: 4 }])
  })
})

describe('removing a worktree', () => {
  const HOUR = 60 * MIN
  const NOW = T0 + 25 * HOUR
  const rm = (o: object = {}) => ({ kind: 'remove', workspaceId: WORKSPACE, force: false, onlyIdle: null, ...o })
  const merged = { ...pr('merged'), number: 4 }
  const idleOnly = rm({ onlyIdle: { pr: 4 } })
  const without = { worktrees: [], truncated: false }
  const cut = { worktrees: [], truncated: true }

  test('of a job that is not followed, by the id `ps` gives it, forced only when asked', async () => {
    for (const force of [false, true]) {
      const t = setup()
      assert.deepEqual(await t.run(rm({ force })), { ok: true })
      assert.deepEqual([t.removed, t.cli], [[[WORKTREE, force]], ['ps', 'remove']])
    }
  })

  test('missing in two looks, the second one GONE_MS later: not found', async () => {
    const t = setup()
    t.ps = without
    const result = t.run(rm())
    await t.pass(9999)
    assert.deepEqual(t.cli, ['ps'])
    await t.pass(1)
    assert.deepEqual(await result, { ok: false, code: 'not-found', error: "The workspace isn't in Orca any more" })
    assert.deepEqual(t.cli, ['ps', 'ps'])
  })

  /** The command, when `ps` answers `first` and then `second`. */
  const twoLooks = async (first: Ps, second: Ps, command = rm()) => {
    const t = setup({ now: NOW })
    t.ps = first
    t.onPs = async () => void (t.ps = second)
    const result = t.run(command)
    await t.pass(10_000)
    return { result: await result, removed: t.removed }
  }

  test('there again in the second look: removed, after the same checks', async () => {
    const back = (agents: PsAgent[]) => ps(worktree(agents, { linkedPR: merged }))
    assert.deepEqual(await twoLooks(without, back([idle])), { result: { ok: true }, removed: [[WORKTREE, false]] })
    const busy = await twoLooks(without, back([working]), idleOnly)
    assert.deepEqual([busy.result.ok || busy.result.code, busy.removed], ['busy', []])
  })

  test('a look that is cut short and misses it says nothing', async () => {
    const error = { ok: false, code: 'failed', error: "Orca didn't list every workspace" }
    for (const [first, second] of [[cut, without], [without, cut]]) assert.deepEqual(await twoLooks(first, second), { result: error, removed: [] })
  })

  test('a look that fails removes nothing', async () => {
    const t = setup()
    t.ps = new NotDone("Orca didn't answer")
    assert.deepEqual(await t.run(rm()), { ok: false, code: 'failed', error: "Orca didn't answer" })
    assert.deepEqual(t.removed, [])
  })

  const run = async (agents: PsAgent[], linkedPR: PsWorktree['linkedPR'], command = idleOnly) => {
    const t = setup({ now: NOW })
    t.ps = ps(worktree(agents, { linkedPR }))
    const result = await t.run(command)
    return [result.ok || result.code, t.removed.length]
  }
  /** An agent that is as `a`, since so long ago. */
  const since = (ms: number, a = idle): PsAgent => ({ ...a, stateStartedAt: NOW - ms, mainAgent: { ...a.mainAgent!, stateStartedAt: NOW - ms } })

  test('only when idle: its PR merged, and every agent at rest for a day, or none there', async () => {
    for (const agents of [[idle], [since(24 * HOUR)], [failed], []]) assert.deepEqual(await run(agents, merged), [true, 1])
  })

  test('only when idle: else it is busy, and stays', async () => {
    const codex = { ...working, agentType: 'codex', address: 'term_0002' }
    for (const [name, agents, linkedPR] of [
      ['a working agent', [working], merged],
      ['a waiting one', [asking], merged],
      ['a second agent, not Claude, that works', [idle, codex], merged],
      ['one that works for over a day', [since(25 * HOUR, working)], merged],
      ['one at rest for 23 h', [since(23 * HOUR)], merged],
      ['one whose time is unknown', [{ ...idle, stateStartedAt: undefined as unknown as number, mainAgent: undefined }], merged],
      ['another PR', [idle], { ...merged, number: 5 }],
      ['a PR that is not merged', [idle], { ...pr('open'), number: 4 }],
      ['a PR Orca has not fetched', [idle], { number: 4, state: 'unknown' }],
      ['no PR', [idle], null],
    ] as const) assert.deepEqual(await run([...agents], linkedPR), ['busy', 0], name)
  })

  /** An idle agent whose row and main agent are as they are for so long. */
  const times = (row: number | null, main: number | null): PsAgent => ({
    ...idle, stateStartedAt: (row === null ? null : NOW - row) as number, mainAgent: { state: 'done', stateStartedAt: (main === null ? null : NOW - main) as number },
  })

  test('only when idle: the row and its main agent both at rest for a day', async () => {
    for (const [name, agent] of [
      ['a row that changed 1 h ago', times(HOUR, 30 * HOUR)],
      ['a main agent that changed 1 h ago', times(30 * HOUR, HOUR)],
      ['a main agent that is not done', { ...since(30 * HOUR), mainAgent: { state: 'working', stateStartedAt: NOW - 30 * HOUR } }],
      ['no time of the row', times(null, 30 * HOUR)],
      ['no time of the main agent', times(30 * HOUR, null)],
    ] as const) assert.deepEqual(await run([agent], merged), ['busy', 0], name)
    assert.deepEqual(await run([{ ...since(30 * HOUR), mainAgent: undefined }], merged), [true, 1])
  })

  test('only when idle: not while there are terminals Orca can not tell about', async () => {
    for (const [unverifiableTerminalCount, expected] of [[1, ['busy', 0]], [0, [true, 1]]] as const) {
      const t = setup({ now: NOW })
      t.ps = ps(worktree([], { linkedPR: merged, unverifiableTerminalCount }))
      const result = await t.run(idleOnly)
      assert.deepEqual([result.ok || result.code, t.removed.length], expected)
    }
  })

  test('without onlyIdle, also with an agent at work', async () => {
    assert.deepEqual(await run([working], null, rm()), [true, 1])
  })

  test('what Orca says is passed on', async () => {
    const t = setup()
    t.removal = 'dirty'
    assert.deepEqual(await t.run(rm()), { ok: false, code: 'dirty', error: 'The worktree has uncommitted or untracked files' })
    t.removal = 'gone'
    assert.deepEqual(await t.run(rm()), { ok: false, code: 'not-found', error: "The workspace isn't in Orca any more" })
    t.removal = { refused: 'x' }
    assert.deepEqual(await t.run(rm()), { ok: false, code: 'failed', error: 'x' })
    t.removal = new NotDone("Orca's command didn't start")
    assert.deepEqual(await t.run(rm()), { ok: false, code: 'failed', error: "Orca's command didn't start" })
  })

  test('no answer when it may or may not have been removed', async () => {
    const t = setup()
    t.removal = new Error('timed out')
    await assert.rejects(t.run(rm()), /timed out/)
  })
})
