import type { OrcaWorkerApi } from 'orca/worker'
import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test, type MockHostOptions, type TestWorker } from 'orca/testing'
import { FakeApp, reply, tick, until } from './fake-app'
import { idle, TERM, working, WORKSPACE, WORKTREE, worktree } from './fixtures'
import * as main from './worker'

const KEY = 'k'.repeat(43)
const OLD = 'o'.repeat(43)
const WS = { kind: 'git', hostId: 'local' }
const PROJECTS = { projects: [{ id: 'p1', name: 'web', path: '/code/web', ...WS }, { id: 'p2', name: 'notes', path: '/notes', kind: 'folder', hostId: 'local' }, { id: 'p3', name: 'far', path: '/far', kind: 'git', hostId: 'ssh:x' }], truncated: false }

const realFetch = globalThis.fetch
let app: FakeApp
let worker: TestWorker | undefined
/** What the worker got: to change a setting as the person does. */
let orca: OrcaWorkerApi
/** The next so many reads of the settings fail, as when Orca is busy. */
let failReads = 0
/** The same for the writes of secrets. */
let failSecrets = 0
/** An older Orca. */
let noHooks = false
/** Reads of the settings wait for it. */
let held: Promise<void> | undefined
/** The waits before another try; `go` ends one. */
let waits: { ms: number; go(): void; cancelled: boolean }[] = []
const realSet = globalThis.setTimeout
const realClear = globalThis.clearTimeout
beforeEach(() => {
  app = new FakeApp({ [KEY]: reply() })
  globalThis.fetch = app.fetch
  failReads = 0
  failSecrets = 0
  noHooks = false
  held = undefined
  waits = []
  globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) => {
    if (![1000, 2000, 5000, 10_000].includes(ms)) return (realSet as any)(fn, ms, ...rest)
    const w = { ms, go: fn, cancelled: false }
    waits.push(w)
    return w
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((t: any) => {
    if (waits.includes(t)) t.cancelled = true
    else realClear(t)
  }) as typeof clearTimeout
})
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  globalThis.fetch = realFetch
  globalThis.setTimeout = realSet
  globalThis.clearTimeout = realClear
})
const flaky = (o: OrcaWorkerApi): OrcaWorkerApi => ({
  ...o,
  ...(noHooks && { hooks: undefined as unknown as OrcaWorkerApi['hooks'] }),
  settings: {
    ...o.settings,
    get: (async (key: string) => {
      if (failReads > 0 && failReads--) throw new Error('timeout')
      await held
      return o.settings.get(key)
    }) as OrcaWorkerApi['settings']['get'],
  },
  secrets: {
    ...o.secrets,
    set: async (key, value) => {
      if (failSecrets > 0 && failSecrets--) throw new Error('rate_limited')
      return o.secrets.set(key, value)
    },
  },
})
const boot = async (o: MockHostOptions = {}) => {
  // Orca fills in the manifest's defaults, its test host doesn't
  const settings = { address: 'http://localhost:9253', pairingKey: '', ...o.settings }
  worker = await mountWorker({ ...main, default: (w) => main.default((orca = flaky(w))) }, { host: mockHost({ results: { 'project.list': PROJECTS }, ...o, settings }) })
  return worker
}
const paired = { secrets: { 'app-1': KEY }, storage: { apps: ['app-1'] } }
const texts = (w: TestWorker) => w.host.callsOf('statusBar.update').map((p) => (p as { text?: string }).text)

test('without a key it asks nothing and shows Not connected', async () => {
  const w = await boot()
  await until(() => texts(w).length > 0)
  await tick(5)
  assert.deepEqual([app.calls, [...new Set(texts(w))]], [[], ['Not connected']])
  assert.match(String(await w.command('pair')), /Pairing key/)
  assert.deepEqual(w.refusals, [])
})

test('a pasted key moves to the secrets, under the app it opens, and the setting is cleared', async () => {
  const w = await boot({ settings: { pairingKey: ` ${KEY} ` } })
  await until(() => app.polling === 1)
  const d = w.host.data()
  assert.deepEqual([d.settings.pairingKey, d.secrets, d.storage.apps], ['', { 'app-1': KEY }, ['app-1']])
  assert.equal(texts(w).at(-1), '● Inbox connected')
  assert.equal(await w.command('pair'), 'Connected to Inbox. To pair another app, paste its key in the Pairing key setting of this plugin.')
  assert.equal(JSON.stringify([d.storage, w.logs]).includes(KEY), false)
  assert.deepEqual(w.refusals, [])
})

test('a new key replaces the old one of that app; the key of another app stays', async () => {
  const w = await boot({ settings: { pairingKey: KEY }, secrets: { 'app-1': OLD, 'app-2': 'z'.repeat(43) }, storage: { apps: ['app-1', 'app-2'] } })
  await until(() => app.polling === 1)
  assert.deepEqual(w.host.data().secrets, { 'app-1': KEY, 'app-2': 'z'.repeat(43) })
  assert.deepEqual(w.host.data().storage.apps, ['app-1', 'app-2'])
})

test('a key of an app that is not running now waits in the secrets, not in the settings', async () => {
  app.keys = {}
  const w = await boot({ settings: { pairingKey: KEY } })
  await until(() => app.calls.length === 1)
  assert.equal(w.host.data().settings.pairingKey, '')
  assert.equal(JSON.stringify(w.host.data().secrets).includes(KEY), true)
})

test('a key pasted while it runs connects', async () => {
  const w = await boot()
  await until(() => texts(w).length > 0)
  await orca.settings.set('pairingKey', KEY)
  await until(() => app.polling === 1)
  await tick(5)
  assert.deepEqual([app.of('hello').length, w.host.data().secrets], [1, { 'app-1': KEY }])
})

test('a second pasted key does not push out a first one that still waits for its app', async () => {
  const other = 'w'.repeat(43)
  app.keys = {}
  const w = await boot({ settings: { pairingKey: KEY } })
  await until(() => app.calls.length === 1)
  app.keys = { [other]: reply({ app: { id: 'app-2', name: 'Other' } }) }
  await orca.settings.set('pairingKey', other)
  await until(() => app.polling === 1)
  assert.equal(w.host.data().secrets['app-2'], other)
  app.keys = { [KEY]: reply() } // now the first app runs there
  await app.drop()
  await until(() => waits.length === 1)
  waits[0].go()
  await until(() => app.polling === 1)
  assert.deepEqual([w.host.data().secrets['app-1'], w.host.data().storage.apps], [KEY, ['app-2', 'app-1']])
  assert.deepEqual(Object.keys(w.host.data().secrets).sort(), ['app-1', 'app-2']) // none waits any more
})

test('a failed read after a settings change: not connected at once, then it tries again', async () => {
  const w = await boot(paired)
  await until(() => app.polling === 1)
  failReads = 2
  await orca.settings.set('address', 'http://127.0.0.1:9300')
  await until(() => waits.length === 1)
  assert.deepEqual([texts(w).at(-1), app.polling], ['Not connected', 0])
  waits[0].go()
  await until(() => waits.length === 2)
  assert.deepEqual(waits.map((x) => x.ms), [1000, 2000])
  waits[1].go()
  await until(() => app.polling === 1)
  assert.equal(app.calls.at(-1)!.url.startsWith('http://127.0.0.1:9300/'), true)
  assert.equal(texts(w).at(-1), '● Inbox connected')
})

test('a failed read at startup is tried again, after 1, 2, 5, then every 10 s', async () => {
  failReads = 5
  await boot(paired)
  for (let i = 0; i < 5; i++) {
    await until(() => waits.length === i + 1)
    waits[i].go()
  }
  await until(() => app.polling === 1)
  assert.deepEqual(waits.map((x) => x.ms), [1000, 2000, 5000, 10_000, 10_000])
})

test('pair makes an attempt at once when a failed one waits, and replaces it', async () => {
  failReads = 1
  const w = await boot(paired)
  await until(() => waits.length === 1)
  assert.match(String(await w.command('pair')), /Pairing key/)
  await until(() => app.polling === 1)
  assert.equal(waits[0].cancelled, true)
  waits[0].go()
  await tick(5)
  assert.deepEqual([app.polling, app.of('hello').length], [1, 1])
})

test('deactivate while a try waits: nothing follows', async () => {
  failReads = 1
  const w = await boot(paired)
  await until(() => waits.length === 1)
  await w.deactivate()
  assert.equal(waits[0].cancelled, true)
  waits[0].go()
  await tick(5)
  assert.deepEqual(app.calls, [])
})

test('a setting changed just before the end starts nothing after it', async () => {
  const w = await boot(paired)
  await until(() => app.polling === 1)
  let release: () => void = () => undefined
  held = new Promise((r) => (release = r))
  await orca.settings.set('pairingKey', KEY)
  await tick(5)
  const ended = w.deactivate()
  release()
  await ended
  const calls = app.calls.length
  await tick(10)
  assert.deepEqual([app.polling, app.calls.length], [0, calls])
})

test('a pasted key that could not be stored just now is tried again', async () => {
  failSecrets = 1
  const w = await boot({ settings: { pairingKey: KEY }, results: { 'project.list': PROJECTS, 'secrets.protection': { status: 'os-keyring' } } })
  await until(() => waits.length === 1)
  assert.equal(w.host.data().settings.pairingKey, KEY)
  waits[0].go()
  await until(() => app.polling === 1)
  assert.equal(w.host.data().settings.pairingKey, '')
})

test('without encrypted storage a pasted key is not used', async () => {
  failSecrets = 1
  const w = await boot({ settings: { pairingKey: KEY }, results: { 'secrets.protection': { status: 'unavailable' } } })
  await until(() => w.logs.length > 0)
  await tick(5)
  assert.deepEqual([w.logs, app.calls, waits], [['this computer has no encrypted storage for the pairing key, so it was not used'], [], []])
})

for (const how of ['stored', 'given up on after 2 s'] as const) {
  test(`deactivate waits until the result of a finished command is ${how}`, async () => {
    let save: () => void = () => undefined
    let saves = 0
    await boot({ ...paired, results: { 'project.list': PROJECTS, 'storage.set': () => (++saves === 2 ? new Promise((r) => (save = () => r({ ok: true }))) : { ok: true }) } })
    await app.deliver({ id: 'c1', kind: 'open', jobId: 'j1' })
    await until(() => saves === 2)
    let done = false
    void Promise.resolve(main.deactivate()).then(() => { done = true })
    await tick(10)
    assert.equal(done, false)
    if (how === 'stored') save()
    else waits.find((w) => w.ms === 2000)!.go()
    await until(() => done)
    save()
  })
}

test('a list of projects Orca cut short is sent, with one line in the log', async () => {
  const w = await boot({ ...paired, results: { 'project.list': { ...PROJECTS, truncated: true } } })
  await until(() => app.of('projects').length === 1)
  assert.deepEqual(w.logs, ['Orca listed only the first 3 projects; the app gets no others'])
})

test('text that is no key stays in its box and is never sent', async () => {
  const w = await boot({ settings: { pairingKey: 'hello there' } })
  await until(() => texts(w).length > 0)
  assert.deepEqual([app.calls, w.host.data().settings.pairingKey], [[], 'hello there'])
})

test('sends the Git projects of this computer, and nothing else', async () => {
  await boot(paired)
  await until(() => app.of('projects').length === 1)
  assert.deepEqual(app.of('projects')[0].body, { projects: [{ id: 'p1', name: 'web', path: '/code/web' }] })
  assert.equal(app.of('jobs').length, 0) // it follows none, and none was offered
})

test('an address that is not this computer gets no request', async () => {
  const w = await boot({ ...paired, settings: { address: 'http://evil.example:9253' } })
  await until(() => texts(w).length > 0)
  assert.deepEqual([app.calls, [...new Set(texts(w))]], [[], ['Not connected']])
})

test('a changed address restarts the one poll', async () => {
  await boot(paired)
  await until(() => app.polling === 1)
  await orca.settings.set('address', 'http://127.0.0.1:9300')
  await until(() => app.calls.at(-1)!.url.startsWith('http://127.0.0.1:9300/') && app.polling === 1)
  await tick(5)
  assert.equal(app.polling, 1)
})

test('deactivate ends the poll', async () => {
  const w = await boot(paired)
  await until(() => app.polling === 1)
  await w.deactivate()
  const calls = app.calls.length
  await tick(5)
  assert.deepEqual([app.polling, app.calls.length], [0, calls])
})

test('the version it reports is the one of the manifest', async () => {
  const { readFile } = await import('node:fs/promises' as string)
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  await boot(paired)
  await until(() => app.of('hello').length === 1)
  assert.equal(app.of('hello')[0].body.pluginVersion, manifest.version)
})

test('stored waiting keys that can not be read count as none', async () => {
  for (const kept of ['{oops', '"text"', 'null', '[1, {}]']) {
    const w = await boot({ settings: { pairingKey: KEY }, secrets: { 'waiting-keys': kept } })
    await until(() => app.polling === 1)
    assert.deepEqual(w.host.data().secrets, { 'app-1': KEY })
    await w.deactivate()
  }
})

/** Puts a stand-in for Orca's bundled command where the plugin looks for it; it answers `ps` with `rows` and writes down what it was asked. */
const bundled = async (rows: object[]) => {
  const load = (name: string) => import(name as string)
  const fs = await load('node:fs/promises')
  const dir = await fs.mkdtemp(`${(await load('node:os')).tmpdir()}/inbox-link-`)
  await fs.mkdir(`${dir}/bin`)
  await fs.writeFile(`${dir}/bin/orca`, `#!/usr/bin/env node
const args = process.argv.slice(2)
require('fs').appendFileSync(${JSON.stringify(dir)} + '/asked', args.slice(0, 2).join(' ') + '\\n')
console.log(JSON.stringify({ ok: true, result: args[1] === 'ps' ? { worktrees: ${JSON.stringify(rows)}, truncated: false } : { send: { accepted: true, prompt: { provider: 'claude' } } } }))`, { mode: 0o755 })
  const proc = process as { resourcesPath?: string }
  const before = proc.resourcesPath
  proc.resourcesPath = dir
  return {
    asked: async (): Promise<string[]> => (await fs.readFile(`${dir}/asked`, 'utf8').catch(() => '')).split('\n').filter(Boolean),
    async end() {
      proc.resourcesPath = before
      await fs.rm(dir, { recursive: true })
    },
  }
}

test('follows the jobs of the app, on Orca\'s events too, and carries out its commands', async () => {
  const cli = await bundled([worktree([idle])])
  try {
    app.keys = { [KEY]: reply({ tracked: [{ jobId: 'j1', workspaceId: WORKSPACE, terminalId: TERM }] }) }
    const w = await boot(paired)
    await until(() => app.polling === 1)
    await until(() => app.of('jobs').length === 1, 5000)
    const { jobs, ...rest } = app.of('jobs')[0].body
    assert.deepEqual([jobs.map((j: { jobId: string; agent: string }) => [j.jobId, j.agent]), rest], [[['j1', 'idle']], { reconnect: true }])

    await app.deliver({ id: 'c1', kind: 'reply', jobId: 'j1', text: 'go on', since: jobs[0].since })
    await until(() => app.results().length === 1, 5000)
    assert.deepEqual([app.results(), (await cli.asked()).slice(-2)], [[{ id: 'c1', body: { ok: true } }], ['worktree ps', 'terminal send']])

    const looks = (await cli.asked()).length
    await w.emit('agent.status.changed', { workspaceId: WORKTREE, workspaceListId: WORKSPACE, paneKey: 'p', terminalId: TERM, state: 'done', receivedAt: 1 })
    await tick(900)
    assert.equal((await cli.asked()).length, looks + 1)
    await w.emit('workspace.changed', { context: { workspaceId: WORKSPACE, branch: 'b', displayName: 'd', terminals: [] } })
    await tick(900)
    assert.equal((await cli.asked()).length, looks + 2)
    await w.emit('workspace.removed', { workspaceId: WORKTREE, workspaceListId: WORKSPACE, kind: 'worktree', path: '/x' })
    await until(() => app.of('jobs').length === 2, 5000)
    assert.equal(app.of('jobs')[1].body.jobs[0].agent, 'gone')
    assert.deepEqual(w.refusals, [])
  } finally {
    await worker?.deactivate()
    await cli.end()
  }
})

describe('the tool hook only watches', () => {
  const event = { agent: 'claude', workspaceId: WORKTREE, terminalId: TERM, tool: 'Bash', input: { command: 'pnpm test' } }
  const unchanged = { kind: 'continue', event }

  test('a call of a working job is told to the app, and goes on as it was', async () => {
    const cli = await bundled([worktree([working])])
    try {
      app.keys = { [KEY]: reply({ tracked: [{ jobId: 'j1', workspaceId: WORKSPACE, terminalId: TERM }] }) }
      app.on.activity = () => new Promise(() => undefined) // an app that hangs holds nobody up
      const w = await boot(paired)
      await until(() => app.of('jobs').length === 1, 5000)
      await tick(5)
      const asked = (await cli.asked()).length
      const stored = JSON.stringify(w.host.data().storage)
      assert.deepEqual(await w.hooks.fire('agent.tool.before', event), unchanged)
      await until(() => app.of('activity').length === 1)
      assert.deepEqual(app.of('activity')[0].body, { activity: [{ jobId: 'j1', line: 'running pnpm test', at: app.of('activity')[0].body.activity[0].at }] })
      assert.deepEqual([(await cli.asked()).length, JSON.stringify(w.host.data().storage)], [asked, stored]) // no ps, no storage write
      assert.deepEqual(await w.hooks.fire('agent.tool.before', { ...event, input: { command: 'pnpm build' } }), { kind: 'continue', event: { ...event, input: { command: 'pnpm build' } } })
      assert.deepEqual([w.logs, w.refusals], [[], []])
    } finally {
      await cli.end()
    }
  })

  test('an Orca without hooks still has its jobs followed', async () => {
    noHooks = true
    await boot(paired)
    await until(() => app.polling > 0)
  })

  test('so does every other call: no job, no app, an odd input', async () => {
    app.down = true
    const w = await boot(paired)
    for (const e of [event, { ...event, input: null }, { ...event, agent: 'codex', workspaceId: null, terminalId: undefined, input: [1] }]) {
      const { kind, event: after } = (await w.hooks.fire('agent.tool.before', e)) as { kind: string; event: { input: unknown } }
      assert.deepEqual([kind, after.input], ['continue', e.input])
    }
    await tick(5)
    assert.deepEqual([app.of('activity').length, w.logs], [0, []])
  })
})
