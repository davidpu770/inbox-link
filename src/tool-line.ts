// What an agent's tool call is, in a few words for the app. Only from the tool's name and input: never its output, a
// file's contents, an absolute path or a secret in a command.
import { short } from './link'

const LINE_CHARS = 80
/** Of a command, more than enough for a line. */
const COMMAND_CHARS = 2000
const HIDDEN = '•••'

export function toolLine(tool: string, input: unknown): string {
  return short(words(tool, input).replace(/[\s\p{Cc}]+/gu, ' ').trim(), LINE_CHARS)
}

function words(tool: string, input: unknown): string {
  const text = (key: string) => {
    const v = (input as Record<string, unknown> | null | undefined)?.[key]
    return typeof v === 'string' ? v : ''
  }
  const file = () => text('file_path').split(/[\\/]/).at(-1)?.trim() || 'a file'
  switch (tool) {
    case 'Bash': return `running ${safeCommand(text('command')) || 'a command'}`
    case 'Edit': case 'MultiEdit': case 'Write': return `editing ${file()}`
    case 'NotebookEdit': return `editing ${text('notebook_path').split(/[\\/]/).at(-1)?.trim() || 'a file'}`
    case 'Read': return `reading ${file()}`
    case 'Grep': case 'Glob': return 'searching the code'
    case 'WebFetch': case 'WebSearch': return 'looking on the web'
    case 'Task': case 'Agent': return 'running a subagent'
    case 'TodoWrite': case 'TaskCreate': case 'TaskUpdate': return 'updating its to-do list'
    default: return `using ${/^mcp__(.+?)__/.exec(tool)?.[1] ?? tool}`
  }
}

/** One word of a shell command, quotes and escapes included. A quote that never closes takes the rest. */
const WORD = /(?:"(?:\\.|[^"\\])*"?|'[^']*'?|\\.|[^\s"'\\;|&])+/y
/** A name and what comes before its value: `NAME=`, `--flag `, `"key": `. */
const NAMED = /(?<![\w.-])([\w.-]+)(["']?\s*[:=]\s*|\s+)/g
/** The same without a dash, as in SQL or `aws configure set …_secret_access_key x`: here only when the whole name says it. */
const SECRET_WORD = /(?:^|[_-])(?:password|passwd|passphrase|pwd|secret|token|key|credentials?)$/i
const VALUE = String.raw`(?:"(?:\\.|[^"\\])*"?|'[^']*'?|\\.|[^\s"'\\])+`
/** `-u name:value`, also at the end of short flags in one: `-su`. */
const USER = new RegExp(String.raw`(?<=\s)(-[A-Za-z]*[uU]|--user|--proxy-user)(\s+|=)?(${VALUE})`, 'g')
/** Flags whose name doesn't tell, of commands where they are a password. */
const OF_COMMAND = new RegExp(
  String.raw`\b((?:openssl\b[^|;&]*?\s-k|redis-cli\b[^|;&]*?\s-a|gh\s+secret\s+set\b[^|;&]*?\s(?:--body|-b))(?:\s+|=)|(?:(?:un)?zip\b[^|;&]*?\s-P|ldap\w+\b[^|;&]*?\s-w)\s*|identified\s+by\s+)${VALUE}`,
  'gi',
)
const SECRET = /pass|pwd|token|secret|key|credential|auth|cookie|signature/i

/** The first line of a command, its secrets hidden. When in doubt too much is hidden. */
function safeCommand(command: string): string {
  let text = command.slice(0, COMMAND_CHARS)
  if (text.length < command.length) text = text.replace(/\S*$/, '') // half a secret isn't recognised as one
  const line = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? ''
  const hidden = line
    .replace(/\\$/, '')
    .replace(/([a-z][\w+.-]*:\/\/)[^\s"']*@/gi, `$1${HIDDEN}@`)
    .replace(/\bbearer\s+[^\s"']+/gi, `Bearer ${HIDDEN}`)
    .replace(/\b(authorization|cookie)(["']?\s*[:=]\s*["']?)[^"']*/gi, `$1$2${HIDDEN}`)
    .replace(OF_COMMAND, `$1${HIDDEN}`)
    .replace(USER, (all, flag, gap = '', who: string) => (who.includes(':') ? `${flag}${gap}${HIDDEN}` : all))
  const named = hideNamed(hidden).replace(/(?<=\s)-p(?![\s=])(?:"[^"]*"?|'[^']*'?|[^\s"'])+/g, `-p${HIDDEN}`) // `-pvalue`
  return withoutPaths(named).replace(/[A-Za-z0-9+/=_-]{24,}/g, HIDDEN)
}

/** Hides every value that is assigned (`NAME=value`) or whose name tells that it is a secret. */
function hideNamed(line: string): string {
  let out = ''
  let from = 0
  const quote = quotes(line)
  NAMED.lastIndex = 0
  for (let m = NAMED.exec(line); m; m = NAMED.exec(line)) {
    const [, name, gap] = m
    const secret = name === '-p' || SECRET.test(name)
    if (/[:=]/.test(gap) ? !secret && !(gap === '=' && /^[A-Za-z_]\w*$/.test(name)) : !(name.startsWith('-') ? secret : SECRET_WORD.test(name) && line[NAMED.lastIndex] !== '-')) continue
    WORD.lastIndex = NAMED.lastIndex
    const open = quote[NAMED.lastIndex]
    if (open) {
      // the value can have spaces: all of it goes, to where the quote ends
      const end = quote.findIndex((q, i) => i > NAMED.lastIndex && q !== open)
      WORD.lastIndex = end < 0 ? line.length : end - 1
    } else if (!WORD.test(line)) continue
    out += line.slice(from, NAMED.lastIndex) + HIDDEN
    from = NAMED.lastIndex = WORD.lastIndex
  }
  return out + line.slice(from)
}

/** At each place of the line, the quote it is inside of. */
function quotes(line: string): string[] {
  const at: string[] = []
  let open = ''
  for (let i = 0; i < line.length; i++) {
    at.push(open)
    if (line[i] === '\\' && open !== "'") at.push((i++, open))
    else if (line[i] === open) open = ''
    else if (!open && (line[i] === '"' || line[i] === "'")) open = line[i]
  }
  return at
}

/** Where an absolute path can begin: at a word's start, after `=`, `:` and such, or right after a flag as in `-I/x`. */
const START = String.raw`(?:(?<=^|[\s"'=:,(<>@;|&\x60])|(?<=\s-[A-Za-z]))`
const ROOT = String.raw`(?:~?/(?!/)|[A-Za-z]:[\\/](?!/))`
const QUOTED_PATH = new RegExp(String.raw`(?<=(["']))${ROOT}(?:(?!\1).)*`, 'g')
const PATH = new RegExp(String.raw`${START}${ROOT}(?:\\.|[^\s"'\x60;|&<>()])*`, 'g')
/** Each absolute path cut to its last part. */
const withoutPaths = (line: string) =>
  line.replace(/\bfile:\/\/[^\s"']+/gi, lastPart).replace(QUOTED_PATH, lastPart).replace(PATH, lastPart)
const lastPart = (path: string) => (path === '/dev/null' ? path : (path.replace(/\\ /g, ' ').split(/[\\/]/).filter(Boolean).at(-1) ?? path))
