import { assert, describe, test } from 'orca/testing'
import { toolLine } from './tool-line'

const bash = (command: string) => toolLine('Bash', { command })
const HIDDEN = '•••'

describe('the line of a tool call', () => {
  test('each tool in words', () => {
    const file = { file_path: '/code/web/src/JobRow.tsx' }
    const lines: [string, unknown, string][] = [
      ['Bash', { command: 'pnpm test' }, 'running pnpm test'],
      ['Edit', file, 'editing JobRow.tsx'],
      ['MultiEdit', file, 'editing JobRow.tsx'],
      ['Write', file, 'editing JobRow.tsx'],
      ['NotebookEdit', { notebook_path: '/code/a.ipynb' }, 'editing a.ipynb'],
      ['Read', file, 'reading JobRow.tsx'],
      ['Read', { file_path: 'C:\\code\\web\\a.ts' }, 'reading a.ts'],
      ['Grep', { pattern: 'secret' }, 'searching the code'],
      ['Glob', {}, 'searching the code'],
      ['WebFetch', { url: 'https://x.y' }, 'looking on the web'],
      ['WebSearch', {}, 'looking on the web'],
      ['Task', { prompt: 'secret' }, 'running a subagent'],
      ['Agent', {}, 'running a subagent'],
      ['TodoWrite', {}, 'updating its to-do list'],
      ['TaskCreate', {}, 'updating its to-do list'],
      ['mcp__youtrack__get_issue', { id: 'secret' }, 'using youtrack'],
      ['Skill', { skill: 'secret' }, 'using Skill'],
    ]
    for (const [tool, input, line] of lines) assert.equal(toolLine(tool, input), line)
  })

  test('an input without what it needs still gives a line', () => {
    for (const input of [null, undefined, 5, 'x', [], {}, { command: 5, file_path: { a: 1 } }, { command: ' \n ', file_path: '' }]) {
      assert.deepEqual([toolLine('Bash', input), toolLine('Edit', input), toolLine('Read', input)], ['running a command', 'editing a file', 'reading a file'])
    }
  })

  test('one line of at most 80 characters, without control characters or half an emoji', () => {
    assert.equal(bash('\n# build it\npnpm build \\\n  --secret-thing\necho done'), 'running pnpm build')
    assert.equal(bash('a\u0007\tb'), 'running a b')
    const long = bash(`echo ${'ab '.repeat(60)}`)
    assert.equal(long.length, 80)
    assert.match(long, /…$/)
    assert.equal(/\p{Cs}/u.test(bash(`echo ${'😀 '.repeat(60)}`)), false)
    assert.equal(toolLine('Edit', { file_path: `/a/${'x '.repeat(90)}.ts` }).length, 80)
    assert.equal(toolLine('x'.repeat(256), {}).length, 80)
    assert.equal(toolLine('a\nb', {}), 'using a b')
  })
})

describe('a command', () => {
  test('stays readable', () => {
    for (const c of ['pnpm test', 'git commit -m "Fix login"', 'pnpm --filter=web test src/a.test.ts', 'git push origin main 2>/dev/null', 'ls /', 'curl https://x.y/a/b', 'curl -k https://x.y', 'sort -u a.txt', 'vitest run test/auth.spec.ts test/b.spec.ts', 'cd auth && ls -a src', "sed 's/a/b/' x.txt"]) assert.equal(bash(c), `running ${c}`)
  })

  test('has no absolute path, only its last part', () => {
    const paths: [string, string][] = [
      ['/code/web/run.sh --fast', 'run.sh --fast'],
      ['cd /code/web && pnpm test', 'cd web && pnpm test'],
      ['cat ~/notes/a.md', 'cat a.md'],
      ['cat "/code/My Files/a b.md"', 'cat "a b.md"'],
      ["cat '/code/My Files/a b.md'", "cat 'a b.md'"],
      ['cat /code/My\\ Files/a.md', 'cat a.md'],
      ['cat "/code/My Files/a.md', 'cat "a.md'],
      ['type C:\\code\\web\\a.ts', 'type a.ts'],
      ['tsc --project=/code/web/tsconfig.json', 'tsc --project=tsconfig.json'],
      ['cc -I/code/include a.c', 'cc -Iinclude a.c'],
      ['scp a.txt box:/srv/www/', 'scp a.txt box:www'],
      ['open file:///code/web/a.html', 'open a.html'],
      ['echo x >/code/out.txt', 'echo x >out.txt'],
    ]
    for (const [c, line] of paths) assert.equal(bash(c), `running ${line}`)
  })

  test('has none of its secrets', () => {
    const [url, scheme] = ['https:' + '//', 'Basic']
    const commands = [
      'API_KEY=hunter2 pnpm test', 'KEY="hunter2 hunter2" pnpm test', "KEY='hunter2 hunter2' pnpm test", 'export KEY=hunter2', 'KEY=a"hunter2"hunter2 x', 'env A=1 B=hunter2 x',
      'KEY="a\\"hunter2" x', 'KEY="hunter2',
      'x --password hunter2', 'x --password=hunter2', "x --token 'hunter2 hunter2'", 'x --token="hunter2 hunter2"', 'x --secret hunter2', 'x --client-secret hunter2', 'x --api-key hunter2', 'x --auth-token=hunter2',
      'x -p hunter2', 'x -phunter2', "x -p'hunter2'", 'x --pass hunter2', 'x -password hunter2',
      'curl -u me:hunter2 x', 'curl -ume:hunter2 x', 'curl --user me:hunter2 x', 'curl --user=me:hunter2 x', "curl -u 'me:hunter2 hunter2' x",
      `curl -H "Authorization: ${scheme} hunter2" x`, `curl -H 'authorization:hunter2' x`, 'curl -H "X-Auth: Bearer hunter2" x', 'x bearer hunter2', 'curl -H "X-Api-Key: hunter2" x', 'curl -H "Cookie: a=b; c=hunter2" x',
      `git clone ${url}me:hunter2@host/x`, `git clone ${url}hunter2@host/x`, `psql postgres:${'//'}me:hunt@hunter2@host/db`, `curl "${url}x.y/a?b=1&sig=hunter2"`,
      `curl -d '{"password":"hunter2"}' x`, `curl -d '{"password": "hunter2 hunter2"}' x`, `curl -d "token=hunter2" x`,
      'curl -d "password=correct hunter2 battery" x', 'echo "DB_PASSWORD=my hunter2 phrase" >> .env', 'curl -H "X-Api-Key: Token hunter2" x', `echo '{"token": "a hunter2"}'`,
      'curl -su me:hunter2 x', 'curl -ksu me:hunter2 x', 'curl -u me:pass\\ hunter2 x',
      `mysql -e "CREATE USER a IDENTIFIED BY 'hunter2'"`, `psql -c "ALTER ROLE bob PASSWORD 'hunter2'"`, 'aws configure set aws_secret_access_key hunter2',
      'openssl enc -aes256 -k hunter2 -in a', 'redis-cli -h box -a hunter2 ping', 'unzip -P hunter2 a.zip', 'zip -Phunter2 a.zip b', 'ldapsearch -x -w hunter2', 'gh secret set NAME --body "a hunter2"', 'gh secret set NAME -b hunter2',
    ]
    for (const c of commands) {
      const line = bash(c)
      assert.equal(line.includes('hunt'), false, line)
      assert.match(line, /•••/, line)
    }
    for (const run of ['aB3'.repeat(8), 'ab12-_+/'.repeat(3), 'f'.repeat(40)]) assert.equal(bash(`x ${run} y`), `running x ${HIDDEN} y`)
  })

  test('is masked before it is cut: no piece of a secret is left at the end', () => {
    for (let n = 40; n < 80; n++) assert.equal(bash(`${'a '.repeat(n / 2)}${'Z9'.repeat(20)}`).includes('Z9'), false)
  })

  test('that is huge or hostile is still quick', () => {
    const from = performance.now()
    for (const c of ['a'.repeat(1e6), '"'.repeat(1e5), 'a='.repeat(1e5), '/'.repeat(1e5), 'https://'.repeat(1e4), '\\'.repeat(1e5), 'key'.repeat(1e5), ' '.repeat(1e6)]) bash(c)
    assert.ok(performance.now() - from < 200, `${performance.now() - from} ms`)
  })
})
