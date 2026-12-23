import { afterEach, assert, describe, test } from 'orca/testing'
import { Commands } from './commands'
import { FakeApp, json, reply, tick, until } from './fake-app'
import { appUrl, Refused, startLink, type LinkHandlers } from './link'
import type { OrcaCommand, OrcaJobReport, OrcaResultBody } from './protocol'

const URL = 'http://localhost:9253'
const HELLO = { protocol: 1, pluginVersion: '1.0.0', orcaVersion: '1', platform: 'darwin' }
const open = (id: string, jobId = 'j1'): OrcaCommand => ({ id, kind: 'open', jobId })
const start = (id: string, jobId = 'j1'): OrcaCommand => ({ id, kind: 'start', jobId, projectId: 'p', name: 'n', mode: 'execute', prompt: 'SECRET PROMPT' })
const report = (o: Partial<OrcaJobReport> = {}): OrcaJobReport => ({ jobId: 'j1', agent: 'idle', live: true, since: '2026-12-22T10:00:00.000Z', message: null, question: null, pr: null, ...o })

/** Plugin storage; it outlives a "restart". */
class Store {
  data: Record<string, any> = {}
  failing = false
  async get(key: string) {
    return structuredClone(this.data[key] ?? null)
  }
  async set(key: string, value: unknown) {
    if (this.failing) throw new Error('disk full')
    this.data[key] = structuredClone(value)
  }
}

let stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops) stop()
  stops = []
})

function setup(o: { app?: FakeApp; tokens?: string[]; store?: Store; commands?: Commands; run?: LinkHandlers['run']; onHello?: LinkHandlers['onHello'] } = {}) {
  const app = o.app ?? new FakeApp()
  const store = o.store ?? new Store()
  const logs: string[] = []
  const commands = o.commands ?? new Commands(store, (l) => logs.push(l))
  const waits: number[] = []
  const states: { connected: boolean; appName: string | null; why: string | null }[] = []
  const hellos: { app: string; token: string }[] = []
  const ran: string[] = []
  let go: () => void = () => undefined
  const link = startLink({
    url: URL, tokens: o.tokens ?? ['good'], fetch: app.fetch, commands,
    wait: (ms, signal) => new Promise<void>((r) => {
      waits.push(ms)
      go = r
      signal.addEventListener('abort', () => r())
    }),
    handlers: {
      hello: () => HELLO,
      onHello: async (r, token) => {
        hellos.push({ app: r.app.id, token })
        await o.onHello?.(r, token)
      },
      run: async (c) => {
        ran.push(c.id)
        return o.run ? o.run(c) : { ok: true }
      },
      onState: (s) => states.push(s),
    },
  })
  stops.push(() => link.stop())
  /** Ends the wait before the next try. */
  const next = async (count: number) => {
    await until(() => waits.length === count)
    go()
  }
  return { app, store, commands, link, waits, states, hellos, ran, logs, next }
}

describe('the address', () => {
  test('only this computer, with a port and nothing else', () => {
    for (const ok of ['http://localhost:9253', 'http://127.0.0.1:80', ' http://localhost:9253/ ', 'HTTP://LocalHost:9253']) assert.ok(appUrl(ok), ok)
    assert.equal(appUrl(' HTTP://LocalHost:9253/ '), URL)
    for (const bad of [
      '', 'localhost:9253', 'https://evil', 'http://192.168.1.5:9253', 'http://localhost.evil.com', 'http://localhost.evil.com:9253', 'https://localhost:9253', 'http://localhost',
      'http://[::1]:9253', 'http://127.1:9253', 'http://user@localhost:9253', 'http://localhost@evil:9253', 'http://localhost:9253/api', 'http://localhost:9253?x', 'http://localhost:9253#x',
      'http://localhost:0', 'http://localhost:65536', 'http://localhost:9253\nx', 'file:///etc/passwd',
    ]) assert.equal(appUrl(bad), null, bad)
  })
})

describe('connecting', () => {
  test('no key: no request', async () => {
    const t = setup({ tokens: [] })
    await tick(5)
    assert.deepEqual(t.app.calls, [])
  })

  test('says hello with the key and no Origin, then polls', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    const [hello, poll] = t.app.calls
    assert.equal(hello.url, `${URL}/api/orca-link/hello`)
    assert.deepEqual([hello.method, hello.key, hello.body], ['POST', 'good', HELLO])
    assert.equal('origin' in hello.headers, false)
    assert.deepEqual([poll.method, poll.path, poll.key], ['GET', 'commands?wait=25', 'good'])
    assert.deepEqual(t.states, [{ connected: true, appName: 'Inbox', why: null }])
  })

  test('uses the first key that is not refused, so two apps can be paired', async () => {
    const t = setup({ app: new FakeApp({ b: reply({ app: { id: 'app-2', name: 'Other' } }) }), tokens: ['a', 'b'] })
    await until(() => t.app.polling === 1)
    assert.deepEqual(t.app.of('hello').map((c) => c.key), ['a', 'b'])
    assert.deepEqual(t.hellos, [{ app: 'app-2', token: 'b' }])
    assert.equal(t.states.at(-1)?.appName, 'Other')
  })

  test('every key refused: not connected, tried again every 30 s', async () => {
    const t = setup({ app: new FakeApp({}), tokens: ['a', 'b'] })
    await t.next(1)
    await t.next(2)
    await until(() => t.waits.length === 3)
    assert.deepEqual(t.waits, [30_000, 30_000, 30_000])
    assert.deepEqual(t.states, [{ connected: false, appName: null, why: 'refused' }])
    assert.equal(t.app.of('hello').length, 6)
  })

  test('an app that speaks another version gets no poll and no onHello', async () => {
    const t = setup({ app: new FakeApp({ good: reply({ protocol: 2 }) }) })
    await until(() => t.waits.length === 1)
    assert.deepEqual(t.waits, [30_000])
    assert.deepEqual(t.states, [{ connected: false, appName: 'Inbox', why: 'version' }])
    assert.deepEqual(t.hellos, [])
    assert.equal(t.app.calls.length, 1)
  })

  test('403 too moves on to the next key', async () => {
    const app = new FakeApp({ a: reply(), b: reply() })
    app.on.hello = (c) => (c.key === 'a' ? json({}, 403) : json(reply()))
    const t = setup({ app, tokens: ['a', 'b'] })
    await until(() => app.polling === 1)
    assert.deepEqual(t.hellos, [{ app: 'app-1', token: 'b' }])
  })

  for (const [what, answer] of [['a page', () => new Response('<html>')], ['404', () => json({}, 404)], ['500', () => json({}, 500)], ['other JSON', () => json({ ok: true })]] as const) {
    test(`something else on that port (${what}) never gets the other keys, and is tried again soon`, async () => {
      const app = new FakeApp({ a: reply(), b: reply() })
      app.on.hello = answer
      const t = setup({ app, tokens: ['a', 'b'] })
      await t.next(1)
      await until(() => t.waits.length === 2)
      assert.deepEqual(app.calls.map((c) => c.key), ['a', 'a'])
      assert.deepEqual(t.waits, [1000, 2000])
      assert.deepEqual(t.states, [{ connected: false, appName: null, why: 'unreachable' }])
    })
  }

  test('lets go of answers it does not read', async () => {
    let open = 0
    const unread = (status: number) => {
      open++
      return new Response(new ReadableStream({ cancel: () => void open-- }), { status })
    }
    const app = new FakeApp({ a: reply(), b: reply() })
    app.on.hello = (c) => (c.key === 'a' ? unread(401) : json(reply()))
    const t = setup({ app, tokens: ['a', 'b'] })
    await app.answer(unread(500))
    await until(() => t.waits.length === 1)
    app.on.hello = () => unread(500)
    await t.next(1)
    await until(() => t.waits.length === 2)
    assert.equal(open, 0)
  })

  test('a dropped connection: hello again after 1, 2, 5, then every 10 s', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    t.app.down = true
    await t.app.drop()
    for (let i = 1; i <= 4; i++) await t.next(i)
    await until(() => t.waits.length === 5)
    assert.deepEqual(t.waits, [1000, 2000, 5000, 10_000, 10_000])
    assert.deepEqual(t.states.at(-1), { connected: false, appName: null, why: 'unreachable' })
    t.app.down = false
    await t.next(5)
    await until(() => t.app.polling === 1)
    assert.equal(t.hellos.length, 2)
    await t.app.deliver() // a poll that worked: the next drop starts from 1 s
    await t.app.drop()
    await until(() => t.waits.length === 6)
    assert.equal(t.waits[5], 1000)
  })

  for (const [what, answer] of [['an error', () => json({}, 500)], ['409', () => json({}, 409)], ['a page', () => new Response('<html>')], ['no list', () => json({})]] as const) {
    test(`a poll answered with ${what}: hello before the next one`, async () => {
      const t = setup()
      await t.app.answer(answer())
      await t.next(1)
      await until(() => t.app.polling === 1)
      assert.deepEqual(t.app.calls.map((c) => c.path), ['hello', 'commands?wait=25', 'hello', 'commands?wait=25'])
    })
  }

  test('a failing onHello does not end the link', async () => {
    const t = setup({ onHello: async () => { throw new Error('x') } })
    await until(() => t.app.polling === 1)
  })

  test('stop ends the poll and nothing follows', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    t.link.stop()
    await tick(5)
    assert.equal(t.app.polling, 0)
    assert.equal(t.app.calls.length, 2)
    assert.deepEqual(t.waits, [])
    assert.equal(t.states.length, 1)
    await assert.rejects(t.link.postProjects([]))
  })
})

describe('commands', () => {
  test('runs one and posts its result, and polls meanwhile', async () => {
    let end: (r: OrcaResultBody) => void = () => undefined
    const t = setup({ run: () => new Promise((r) => (end = r)) })
    await t.app.deliver(start('c1'))
    await until(() => t.ran.length === 1 && t.app.polling === 1)
    assert.deepEqual(t.app.results(), [])
    end({ ok: true, workspaceId: 'w' })
    await until(() => t.app.results().length === 1)
    assert.deepEqual(t.app.results(), [{ id: 'c1', body: { ok: true, workspaceId: 'w' } }])
  })

  test('is stored as accepted before it runs', async () => {
    const store = new Store()
    let stored: unknown
    const t = setup({ store, run: async () => { stored = structuredClone(store.data.commands); return { ok: true } } })
    await t.app.deliver(start('c1'))
    await until(() => t.ran.length === 1)
    assert.deepEqual(stored, [{ id: 'c1', result: null }])
    assert.equal(JSON.stringify(store.data).includes('SECRET'), false)
  })

  test('one that cannot be stored is not run, and says so', async () => {
    const store = new Store()
    const t = setup({ store })
    store.failing = true
    await t.app.deliver(start('c1'))
    await until(() => t.app.results().length === 1)
    assert.equal(t.app.results()[0].body.code, 'failed')
    assert.deepEqual(t.ran, [])
  })

  test('a repeat of one still running is ignored; of a finished one, its result goes out again', async () => {
    let end: (r: OrcaResultBody) => void = () => undefined
    const t = setup({ run: () => new Promise((r) => (end = r)) })
    await t.app.deliver(start('c1'), start('c1'))
    await t.app.deliver(start('c1'))
    await until(() => t.app.polling === 1)
    end({ ok: true, workspaceId: 'w' })
    await until(() => t.app.results().length === 1)
    await t.app.deliver(start('c1'))
    await until(() => t.app.results().length === 2)
    assert.deepEqual(t.app.results()[1], { id: 'c1', body: { ok: true, workspaceId: 'w' } })
    assert.deepEqual(t.ran, ['c1'])
  })

  test('a finished one is not run again after a restart', async () => {
    const store = new Store()
    const a = setup({ store })
    await a.app.deliver(start('c1'))
    await until(() => store.data.commands?.[0]?.result)
    a.link.stop()
    const b = setup({ store })
    await b.app.deliver(start('c1'))
    await until(() => b.app.results().length === 1)
    assert.deepEqual([b.app.results(), b.ran], [[{ id: 'c1', body: { ok: true } }], []])
  })

  test('one cut off by a restart is neither run again nor answered: the app must take it as unknown', async () => {
    const store = new Store()
    const a = setup({ store, run: () => new Promise(() => undefined) })
    await a.app.deliver(start('c1'))
    await until(() => a.ran.length === 1)
    a.link.stop()
    const b = setup({ store })
    await b.app.deliver(start('c1'), open('c2'))
    await until(() => b.app.results().length === 1)
    await tick(5)
    assert.deepEqual([b.ran, b.app.results().map((r) => r.id)], [['c2'], ['c2']])
  })

  test('one that throws has an unknown outcome: no answer, and nothing of it in the log', async () => {
    const t = setup({ run: async () => { throw new Error('SECRET PROMPT') } })
    await t.app.deliver(start('c1'))
    await until(() => t.logs.length === 1)
    await t.app.deliver(start('c1'))
    await until(() => t.app.polling === 1)
    assert.deepEqual([t.ran, t.app.results()], [['c1'], []])
    assert.equal(t.logs.join().includes('SECRET'), false)
  })

  test('keeps the last 200, and never drops one that is running', async () => {
    const store = new Store()
    const t = setup({ store, run: (c) => (c.id === 'slow' ? new Promise(() => undefined) : Promise.resolve({ ok: true })) })
    await t.app.deliver(start('slow', 'slow'))
    for (let i = 0; i < 3; i++) await t.app.deliver(...Array.from({ length: 100 }, (_, n) => open(`c${i * 100 + n}`, `j${n}`)))
    await until(() => t.app.results().length === 300)
    const ids = store.data.commands.map((e: { id: string }) => e.id)
    assert.deepEqual([ids.length, ids[0], ids[1], ids.at(-1)], [200, 'slow', 'c101', 'c299'])
  })

  test('when what was seen before cannot be read, nothing runs until a later try can', async () => {
    const store = new Store()
    const read = store.get.bind(store)
    store.get = async () => { throw new Error('unavailable') }
    const t = setup({ store })
    await t.app.deliver(start('c1'))
    await until(() => t.waits.length === 1)
    assert.deepEqual([t.ran, t.app.results()], [[], []])
    store.get = read
    await t.next(1)
    await t.app.deliver(start('c1')) // the app sends it again after the hello
    await until(() => t.app.results().length === 1)
    assert.deepEqual(t.ran, ['c1'])
  })

  test('two first deliveries at once do not run one id twice', async () => {
    const store = new Store()
    const commands = new Commands(store, () => undefined)
    let load: () => void = () => undefined
    const loaded = new Promise<void>((r) => (load = r))
    store.get = async () => { await loaded; return null }
    const ran: string[] = []
    const run = async (c: OrcaCommand): Promise<OrcaResultBody> => { ran.push(c.id); return { ok: true } }
    const both = [commands.take('app-1', [start('c1')], run), commands.take('app-1', [start('c1')], run)]
    load()
    await Promise.all(both)
    await tick(5)
    assert.deepEqual([ran, store.data.commands], [['c1'], [{ id: 'c1', result: { ok: true } }]])
  })

  test('after close, one that waited for its turn does not start', async () => {
    let end: (r: OrcaResultBody) => void = () => undefined
    const t = setup({ run: () => new Promise((r) => (end = r)) })
    await t.app.deliver(start('a1'), open('a2'))
    await until(() => t.ran.length === 1)
    t.commands.close()
    end({ ok: true })
    await tick(5)
    assert.deepEqual([t.ran, t.app.results()], [['a1'], []])
  })

  test('another job is not held up; the same job goes in order', async () => {
    const ends: Record<string, () => void> = {}
    const t = setup({ run: (c) => new Promise((r) => (ends[c.id] = () => r({ ok: true }))) })
    await t.app.deliver(start('a1', 'a'), open('a2', 'a'), open('b1', 'b'))
    await until(() => t.ran.length === 2)
    await tick(5)
    assert.deepEqual(t.ran, ['a1', 'b1'])
    ends.a1()
    await until(() => t.ran.length === 3)
    assert.deepEqual(t.ran, ['a1', 'b1', 'a2'])
  })

  test('a result that could not be posted goes out after the next hello', async () => {
    const app = new FakeApp()
    app.on['commands/c1/result'] = () => { throw new TypeError('fetch failed') }
    const t = setup({ app })
    await app.deliver(start('c1'))
    await until(() => app.results().length === 1)
    delete app.on['commands/c1/result']
    await app.drop()
    await t.next(1)
    await until(() => app.results().length === 2)
    await app.drop()
    await t.next(2)
    await until(() => app.polling === 1)
    assert.equal(app.results().length, 2) // once taken, never again by itself
  })

  test('a result goes only to the app that asked, also when the link was restarted meanwhile', async () => {
    let end: (r: OrcaResultBody) => void = () => undefined
    const a = setup({ run: () => new Promise((r) => (end = r)) })
    await a.app.deliver(start('c1'))
    await until(() => a.ran.length === 1)
    a.link.stop()
    const other = setup({ commands: a.commands, app: new FakeApp({ good: reply({ app: { id: 'app-2', name: 'Other' } }) }) })
    await until(() => other.app.polling === 1)
    end({ ok: true })
    await tick(5)
    assert.deepEqual(other.app.results(), [])
    other.link.stop()
    const back = setup({ commands: a.commands })
    await until(() => back.app.results().length === 1)
    assert.equal(back.app.results()[0].id, 'c1')
  })
})

describe('reports', () => {
  test('at most 20 jobs a request, each with reconnect, adopted only in the first', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    const adopted = [{ jobId: 'j1', workspaceId: 'w', terminalId: null }]
    await t.link.postJobs(Array.from({ length: 45 }, (_, i) => report({ jobId: `j${i}` })), { reconnect: true, adopted })
    const bodies = t.app.of('jobs').map((c) => c.body)
    assert.deepEqual(bodies.map((b) => [b.jobs.length, b.reconnect, b.adopted]), [[20, true, adopted], [20, true, undefined], [5, true, undefined]])
    assert.equal(bodies[2].jobs[4].jobId, 'j44')
  })

  test('adopted is sent even when empty and without jobs; nothing at all is not sent', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    await t.link.postJobs([], { reconnect: false })
    assert.equal(t.app.of('jobs').length, 0)
    await t.link.postJobs([], { reconnect: true, adopted: [] })
    assert.deepEqual(t.app.of('jobs').map((c) => c.body), [{ jobs: [], reconnect: true, adopted: [] }])
  })

  test('cuts a message to 8000 characters, never through an emoji', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    await t.link.postJobs([report({ message: 'x'.repeat(9000) }), report({ message: `${'x'.repeat(7999)}😀` }), report({ message: `${'x'.repeat(7998)}😀y` })], { reconnect: false })
    const [a, b, c] = t.app.of('jobs')[0].body.jobs.map((j: OrcaJobReport) => j.message)
    assert.deepEqual([a.length, b, c], [8000, 'x'.repeat(7999), `${'x'.repeat(7998)}😀`])
  })

  test('cuts a question and its options, marked, and keeps their numbers; 20 of the longest jobs fit in the 1 MB the app takes', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    const long = 'ש'.repeat(9000)
    const q = (options: string[]) => ({ id: 'q', text: long, options })
    await t.link.postJobs([report({ agent: 'waiting', question: q([long, 'short', `${'x'.repeat(198)}😀yy`]) })], { reconnect: false })
    const { question } = t.app.of('jobs')[0].body.jobs[0]
    assert.deepEqual([question.id, question.text.length, question.text.at(-1)], ['q', 2000, '…'])
    assert.deepEqual(question.options, [`${'ש'.repeat(199)}…`, 'short', `${'x'.repeat(198)}…`])
    const wide = '語'.repeat(9000) // three bytes each
    await t.link.postJobs(Array.from({ length: 20 }, () => report({ message: wide, question: { id: 'q', text: wide, options: Array(30).fill(wide) } })), { reconnect: false })
    assert.ok(new TextEncoder().encode(JSON.stringify(t.app.of('jobs')[1].body)).length < 1024 * 1024)
  })

  test('one post at a time, in order; a refused one rejects and does not stop the next', async () => {
    const app = new FakeApp()
    const t = setup({ app })
    await until(() => app.polling === 1)
    let answer: (r: Response) => void = () => undefined
    app.on.jobs = () => new Promise((r) => (answer = r))
    const first = t.link.postJobs([report()], { reconnect: false })
    const second = t.link.postJobs([report({ agent: 'working' })], { reconnect: false })
    await until(() => app.of('jobs').length === 1)
    await tick(5)
    assert.equal(app.of('jobs').length, 1)
    delete app.on.jobs
    answer(json({}, 500))
    await assert.rejects(first)
    await second
    assert.equal(app.of('jobs')[1].body.jobs[0].agent, 'working')
  })

  test('projects', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    const projects = [{ id: 'p', name: 'web', path: '/code/web' }]
    await t.link.postProjects(projects)
    assert.deepEqual(t.app.of('projects').map((c) => c.body), [{ projects }])
  })

  test('what a working job is doing goes out beside the reports; a refusal has its status', async () => {
    const t = setup()
    await until(() => t.app.polling === 1)
    const a = { jobId: 'j1', line: 'running pnpm test', at: '2026-12-22T10:00:00.000Z' }
    await t.link.postActivity([a])
    assert.deepEqual(t.app.of('activity').map((c) => c.body), [{ activity: [a] }])
    t.app.on.activity = () => json({}, 403)
    const e = await t.link.postActivity([a]).then(() => null, (x) => x)
    assert.deepEqual([e instanceof Refused, e?.status], [true, 403])
  })

  test('not connected: rejects, and nothing is sent', async () => {
    const t = setup({ app: new FakeApp({}) })
    await until(() => t.waits.length === 1)
    await assert.rejects(t.link.postJobs([report()], { reconnect: false }))
    assert.equal(t.app.of('jobs').length, 0)
  })
})
