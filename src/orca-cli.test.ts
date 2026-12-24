import { afterEach, assert, describe, test } from 'orca/testing'
import { asking, FRUIT_SCREEN, TERM, worktree, WORKTREE } from './fixtures'
import { cliPath, NotDone, orcaCli, run, type Exec } from './orca-cli'

const answer = (result: object) => JSON.stringify({ id: 'x', ok: true, result })
const refusal = (code: string, data?: object) => ({ stdout: JSON.stringify({ id: 'x', ok: false, error: { code, message: code, ...(data && { data }) } }), error: Object.assign(new Error('exit 1'), { code: 1 }) })
const setup = (r: Awaited<ReturnType<Exec>>) => {
  const calls: string[][] = []
  return { calls, cli: orcaCli('/x/orca', async (_file, args) => (calls.push(args), r)) }
}
const rejects = async (p: Promise<unknown>, notDone: boolean) => {
  const e = await p.then(() => null, (x) => x)
  assert.ok(e instanceof Error)
  assert.equal(e instanceof NotDone, notDone)
  return (e as Error).message
}

describe('the bundled command', () => {
  test('where it is', () => {
    assert.equal(cliPath('/Applications/Orca.app/Contents/Resources', 'darwin'), '/Applications/Orca.app/Contents/Resources/bin/orca')
    assert.equal(cliPath('C:\\Orca\\resources', 'win32'), 'C:\\Orca\\resources\\bin\\orca.exe')
  })
})

describe('a text that is too long for one command', () => {
  const fits = (platform: string, text: string) => orcaCli('/x/orca', undefined, platform).fits(text)
  test('Windows: by its length on the command line, quotes and backslashes twice', () => {
    assert.deepEqual([30_000, 30_001].map((n) => fits('win32', 'ש'.repeat(n))), [true, false])
    for (const c of ['"', '\\']) assert.deepEqual([15_000, 15_001].map((n) => fits('win32', c.repeat(n))), [true, false])
  })
  test('elsewhere: by its bytes', () => {
    assert.deepEqual([50_000, 50_001].map((n) => fits('darwin', 'ש'.repeat(n))), [true, false])
    assert.equal(fits('darwin', 'x'.repeat(100_000)), true)
  })
})

describe('ps', () => {
  test('asks for 500 and gives the rows', async () => {
    const row = worktree([asking])
    const { cli, calls } = setup({ stdout: answer({ worktrees: [row], totalCount: 1, truncated: false }), error: null })
    assert.deepEqual(await cli.ps(), { worktrees: [row], truncated: false })
    assert.deepEqual(calls, [['worktree', 'ps', '--limit', '500', '--json']])
  })

  test('says when rows are missing', async () => {
    assert.equal((await setup({ stdout: answer({ worktrees: [], totalCount: 501, truncated: true }), error: null }).cli.ps()).truncated, true)
    assert.equal((await setup({ stdout: answer({ worktrees: [], totalCount: 501 }), error: null }).cli.ps()).truncated, true)
  })

  test('a failure, a timeout and nonsense reject; reading does nothing', async () => {
    for (const r of [refusal('runtime_unavailable'), { stdout: '', error: new Error('timed out') }, { stdout: 'hello', error: null }, { stdout: answer({}), error: null }]) await rejects(setup(r).cli.ps(), true)
  })
})

describe('screen', () => {
  const read = (terminal: object) => setup({ stdout: answer({ terminal }), error: null })
  test('gives the lines drawn now', async () => {
    const { cli, calls } = read({ tail: FRUIT_SCREEN, source: 'screen' })
    assert.deepEqual(await cli.screen(TERM), FRUIT_SCREEN)
    assert.deepEqual(calls, [['terminal', 'read', '--terminal', TERM, '--screen', '--json']])
  })
  test('collected output is not a screen', async () => {
    assert.deepEqual(await read({ tail: FRUIT_SCREEN, source: 'screen-unavailable' }).cli.screen(TERM), [])
  })
})

describe('send', () => {
  const sent = (send: object) => setup({ stdout: answer({ send: { accepted: true, ...send } }), error: null })
  const prompt = (provider: string) => ({ prompt: { provider, stages: ['input_accepted'] } })

  test('with and without Enter', async () => {
    const a = sent(prompt('claude'))
    assert.equal(await a.cli.send(TERM, 'go on', true), 'ok')
    assert.deepEqual(a.calls, [['terminal', 'send', '--terminal', TERM, '--text=go on', '--enter', '--json']])
    const b = sent({})
    assert.equal(await b.cli.send(TERM, '2', false), 'ok')
    assert.deepEqual(b.calls, [['terminal', 'send', '--terminal', TERM, '--text=2', '--json']])
  })

  test('tells a dialog and a shell apart', async () => {
    assert.equal(await setup(refusal('agent_prompt_blocked')).cli.send(TERM, 'x', true), 'blocked')
    assert.equal(await sent(prompt('unsupported')).cli.send(TERM, 'x', true), 'shell')
  })

  test('nothing was typed: a closed terminal, not accepted, no command to run', async () => {
    await rejects(setup(refusal('terminal_not_writable', { effectsApplied: false })).cli.send(TERM, 'x', true), true)
    await rejects(sent({ accepted: false }).cli.send(TERM, 'x', true), true)
    await rejects(setup({ stdout: '', error: Object.assign(new Error('spawn /x/orca ENOENT'), { code: 'ENOENT', syscall: 'spawn /x/orca' }) }).cli.send(TERM, 'x', true), true)
  })

  test('it may have been typed: a timeout, another error, an answer that says nothing', async () => {
    for (const r of [{ stdout: '', error: new Error('killed') }, refusal('timeout'), refusal('terminal_exited', { effectsApplied: true }), { stdout: '{', error: null }, { stdout: answer({}), error: null }]) {
      const message = await rejects(setup(r).cli.send(TERM, 'SECRET', true), false)
      assert.equal(message.includes('SECRET'), false)
    }
  })
})

describe('remove', () => {
  const removed = (result: object) => setup({ stdout: answer(result), error: null })
  const refused = (message: string) => setup({ stdout: JSON.stringify({ id: 'x', ok: false, error: { code: 'runtime_error', message } }), error: Object.assign(new Error('exit 1'), { code: 1 }) })
  const args = (...force: string[]) => ['worktree', 'rm', '--worktree', `id:${WORKTREE}`, '--delete-branch', ...force, '--json']

  test('deletes the branch too, and forces only when asked', async () => {
    const { cli, calls } = removed({ removed: true })
    await cli.remove(WORKTREE, false)
    await cli.remove(WORKTREE, true)
    assert.deepEqual(calls, [args(), args('--force')])
  })

  test('gives Orca two minutes', async () => {
    const timeouts: (number | undefined)[] = []
    await orcaCli('/x/orca', async (_file, _args, timeoutMs) => (timeouts.push(timeoutMs), { stdout: answer({ removed: true }), error: null })).remove(WORKTREE, false)
    assert.deepEqual(timeouts, [120_000])
  })

  test('removed, and still removing, are both ok', async () => {
    for (const result of [{ removed: true }, { removed: false, removing: true }]) assert.equal(await removed(result).cli.remove(WORKTREE, false), 'ok')
  })

  /** As Orca words a failed removal. */
  const failed = (detail: string, path = '/code/web/ai-fix-login-abc123') => refused(`Failed to delete worktree at ${path}. ${detail}`)

  test("unsaved files: git's list of them after the path", async () => {
    // Orca trims the whole answer, so the first line can lack its leading space
    for (const list of ['?? unsaved.txt', 'M README.md', 'M  README.md', 'M  README.md\n?? "a b.txt"\n?? ש.txt', 'D README.md', 'AM x', 'R  a -> b', 'MM x', 'UU x', 'A  x', 'T x', 'R x', 'C x']) {
      assert.equal(await failed(list).cli.remove(WORKTREE, false), 'dirty', list)
    }
  })

  test('unsaved files in a folder with a dot and a space in its name', async () => {
    const path = '/code/my. web/v1.2 fix'
    assert.equal(await failed('?? unsaved.txt', path).cli.remove(`repo-1::${path}`, false), 'dirty')
  })

  test('unsaved files, in the sentence Orca uses for submodules', async () => {
    const dirty = 'Worktree has uncommitted or untracked changes, including in submodules.'
    for (const r of [refused(dirty), refused(`Removal refused: ${dirty}`), failed(dirty)]) assert.equal(await r.cli.remove(WORKTREE, false), 'dirty')
  })

  test('another refusal: its first line, without the path', async () => {
    const locked = 'Worktree is locked by Git. Run git worktree unlock <worktree-path> from its repository, then retry deletion.'
    assert.deepEqual(await failed(locked).cli.remove(WORKTREE, false), { refused: locked })
    // a path Orca writes another way than the id does
    assert.deepEqual(await failed(locked, 'C:\\code\\web').cli.remove(WORKTREE, false), { refused: locked })
    assert.deepEqual(await failed("A worktree can't be removed now").cli.remove(WORKTREE, false), { refused: "A worktree can't be removed now" })
    assert.deepEqual(await refused('Terminals are still running\nStop them first.').cli.remove(WORKTREE, false), { refused: 'Terminals are still running' })
    // a list of files only counts after the path
    assert.deepEqual(await refused('M README.md').cli.remove(WORKTREE, false), { refused: 'M README.md' })
  })

  test("forced, and Orca still names unsaved files: not 'dirty', as there is nothing left to force", async () => {
    const refusal = { refused: 'Orca refused, naming uncommitted or untracked files' }
    for (const r of [failed('?? unsaved.txt'), refused('Worktree has uncommitted or untracked changes')]) assert.deepEqual(await r.cli.remove(WORKTREE, true), refusal)
    assert.deepEqual(await failed('Worktree is locked by Git.').cli.remove(WORKTREE, true), { refused: 'Worktree is locked by Git.' })
  })

  test('the worktree went meanwhile', async () => {
    for (const force of [false, true]) assert.equal(await setup(refusal('selector_not_found', {})).cli.remove(WORKTREE, force), 'gone')
  })

  test('no answer: it may have been removed', async () => {
    for (const r of [{ stdout: '', error: new Error('killed') }, { stdout: 'hello', error: null }]) await rejects(setup(r).cli.remove(WORKTREE, false), false)
    for (const result of [{}, { removed: false }]) await rejects(removed(result).cli.remove(WORKTREE, false), false)
  })

  test('the command did not start: nothing was done', async () => {
    await rejects(setup({ stdout: '', error: Object.assign(new Error('spawn /x/orca ENOENT'), { code: 'ENOENT', syscall: 'spawn /x/orca' }) }).cli.remove(WORKTREE, false), true)
  })
})

describe('the real process', () => {
  const load = (name: string) => import(name as string)
  let dir = ''
  afterEach(async () => {
    if (dir) await (await load('node:fs/promises')).rm(dir, { recursive: true })
    dir = ''
  })
  /** A stand-in for the bundled command, in a folder with a space. */
  const script = async (body: string) => {
    const fs = await load('node:fs/promises')
    dir = await fs.mkdtemp(`${(await load('node:os')).tmpdir()}/inbox link `)
    await fs.writeFile(`${dir}/orca`, `#!/usr/bin/env node\n${body}`, { mode: 0o755 })
    return `${dir}/orca`
  }

  test('a text arrives unchanged, as one value', async () => {
    const file = await script(`require('fs').writeFileSync(__dirname + '/args', JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ ok: true, result: { send: { accepted: true } } }))`)
    const text = '--enter "double" \'single\' $(touch pwned) `id` $HOME %PATH% \\n\nשלום עולם\n'
    assert.equal(await orcaCli(file).send(TERM, text, true), 'ok')
    const args = JSON.parse(await (await load('node:fs/promises')).readFile(`${dir}/args`, 'utf8'))
    assert.deepEqual(args, ['terminal', 'send', '--terminal', TERM, `--text=${text}`, '--enter', '--json'])
  })

  test('reads the reason of a failed run from its output', async () => {
    const file = await script(`console.log(JSON.stringify({ ok: false, error: { code: 'agent_prompt_blocked', message: 'x' } })); process.exitCode = 1`)
    assert.equal(await orcaCli(file).send(TERM, 'x', true), 'blocked')
  })

  test('a run is stopped after the time it is given', async () => {
    const file = await script(`setTimeout(() => {}, 10_000)`)
    const started = Date.now()
    const { error } = await run(file, [], 200)
    assert.ok(error)
    assert.ok(Date.now() - started < 5_000)
  })

  test('a text or a path that can not be run is not done', async () => {
    await rejects(orcaCli('/nowhere/orca').send(TERM, 'x', true), true)
    await rejects(orcaCli('/nowhere/orca').send(TERM, 'a\0b', true), true)
  })
})
