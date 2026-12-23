import type { Commands } from './commands'
import { ORCA_PROTOCOL, type OrcaActivity, type OrcaCommand, type OrcaHello, type OrcaHelloReply, type OrcaJobReport, type OrcaProjectInfo, type OrcaQuestion, type OrcaResultBody, type OrcaTracked } from './protocol'

/** How long the app may hold a poll. */
const POLL_S = 25
const POLL_TIMEOUT_MS = 40_000
const TIMEOUT_MS = 15_000
/** Before the next try after a lost connection; the last one repeats. */
const RETRY_MS = [1000, 2000, 5000, 10_000]
/** The app refused, or is of another version: only the owner can change that. */
const REFUSED_RETRY_MS = 30_000
const JOBS_PER_POST = 20
const MESSAGE_CHARS = 8000
// the app takes 1 MB per post, and a character can be 3 bytes
const QUESTION_CHARS = 2000
const OPTION_CHARS = 200
const MAX_OPTIONS = 20

/** Why there is no connection. 'refused': no key opens the app at the address, or its switch is off. */
export type LinkProblem = 'unreachable' | 'refused' | 'version'
export interface LinkState { connected: boolean; appName: string | null; why: LinkProblem | null }

export interface LinkHandlers {
  hello(): OrcaHello
  /** After every connect, before the first poll. `token`: the key that opened the app. */
  onHello(r: OrcaHelloReply, token: string): Promise<void>
  /** Throws when it can't tell whether the command was carried out. */
  run(c: OrcaCommand): Promise<OrcaResultBody>
  onState(s: LinkState): void
}

export interface LinkOptions {
  /** From `appUrl`. */
  url: string
  /** The keys to try, one per app this Orca is paired with. */
  tokens: string[]
  fetch: typeof fetch
  handlers: LinkHandlers
  commands: Commands
  /** For the tests: waits before the next try, or until `signal` aborts. */
  wait?(ms: number, signal: AbortSignal): Promise<void>
}

/** The app answered a post with an error. */
export class Refused extends Error {
  readonly status: number
  constructor(status: number) {
    super(`the app answered ${status}`)
    this.status = status
  }
}

/** Every post rejects unless the app took everything. */
export interface Link {
  stop(): void
  /** `reconnect`: catches up on what was missed. `adopted`: the jobs found of those the hello offered; the app takes it once, also when empty. */
  postJobs(reports: OrcaJobReport[], o: { reconnect: boolean; adopted?: OrcaTracked[] }): Promise<void>
  postProjects(projects: OrcaProjectInfo[]): Promise<void>
  postActivity(activity: OrcaActivity[]): Promise<void>
}

/** How long to wait after `failures` failed tries before this one. */
export const retryMs = (failures: number) => RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]

/** The app's address, or null unless it is this computer by a name the app accepts: no path, no credentials. */
export function appUrl(raw: string): string | null {
  const m = /^http:\/\/(localhost|127\.0\.0\.1):(\d{1,5})\/?$/i.exec(raw.trim())
  const port = Number(m?.[2])
  return m && port > 0 && port < 65_536 ? `http://${m[1].toLowerCase()}:${port}` : null
}

/** Keeps one connection to the app: hello, then one poll after another, and hello again after anything that broke. */
export function startLink(o: LinkOptions): Link {
  const { handlers, commands } = o
  const stopped = new AbortController()
  const wait = o.wait ?? sleep
  let token: string | null = null
  let shown = ''
  let posts: Promise<unknown> = Promise.resolve()

  const request = (method: 'GET' | 'POST', path: string, key: string, body?: unknown, timeoutMs = TIMEOUT_MS) =>
    o.fetch(`${o.url}/api/orca-link/${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: 'error', // the key stays on this address
      signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]),
    })
  const post = async (path: string, key: string | null, body: unknown) => {
    if (!key) throw new Error('not connected')
    const r = await request('POST', path, key, body)
    await r.body?.cancel()
    if (!r.ok) throw new Refused(r.status)
  }

  const show = (s: LinkState) => {
    if (stopped.signal.aborted || shown === JSON.stringify(s)) return
    shown = JSON.stringify(s)
    handlers.onState(s)
  }

  /**
   * Tries each key; the first the app takes wins. Only a refusal (401 or 403) moves on to the next. A refusal doesn't say
   * whose it is: another program on that port that answers so gets every key.
   */
  const greet = async (): Promise<{ reply: OrcaHelloReply; key: string } | LinkProblem> => {
    for (const key of o.tokens) {
      try {
        const r = await request('POST', 'hello', key, handlers.hello())
        const reply = r.ok ? helloReply(await r.text()) : null
        if (reply) return { reply, key }
        if (!r.ok) await r.body?.cancel()
        if (r.status !== 401 && r.status !== 403) return 'unreachable'
      } catch {
        return 'unreachable'
      }
    }
    return 'refused'
  }

  /** One poll; false when it broke. */
  const poll = async (app: string, key: string): Promise<boolean> => {
    try {
      const r = await request('GET', `commands?wait=${POLL_S}`, key, undefined, POLL_TIMEOUT_MS)
      if (!r.ok) {
        await r.body?.cancel()
        return false
      }
      const list: unknown = await r.json()
      if (!Array.isArray(list)) return false
      await commands.take(app, list.filter(isCommand), (c) => handlers.run(c))
      return !stopped.signal.aborted
    } catch {
      return false
    }
  }

  const loop = async () => {
    let failures = 0
    while (!stopped.signal.aborted) {
      const met = await greet()
      if (stopped.signal.aborted) return
      const problem = typeof met === 'string' ? met : met.reply.protocol !== ORCA_PROTOCOL ? 'version' : null
      if (typeof met !== 'string' && !problem) {
        const { reply, key } = met
        token = key
        show({ connected: true, appName: reply.app.name, why: null })
        commands.online(reply.app.id, (id, result) => post(`commands/${encodeURIComponent(id)}/result`, key, result))
        await handlers.onHello(reply, key).catch(() => undefined) // what it couldn't send, it sends later
        while (!stopped.signal.aborted && (await poll(reply.app.id, key))) failures = 0
        if (stopped.signal.aborted) return
        token = null
        commands.offline()
      }
      show({ connected: false, appName: typeof met === 'string' ? null : problem && met.reply.app.name, why: problem ?? 'unreachable' })
      if (problem === 'refused' || problem === 'version') {
        failures = 0
        await wait(REFUSED_RETRY_MS, stopped.signal)
      } else await wait(retryMs(failures++), stopped.signal)
    }
  }
  if (o.tokens.length) void loop()

  return {
    stop() {
      if (stopped.signal.aborted) return
      stopped.abort()
      token = null
      commands.offline()
    },
    postJobs(reports, { reconnect, adopted }) {
      const key = token // of the app these jobs are of: another app refuses it
      const send = async () => {
        for (let i = 0; i < reports.length || (i === 0 && adopted); i += JOBS_PER_POST) {
          const jobs = reports.slice(i, i + JOBS_PER_POST).map((j) => ({ ...j, message: j.message && cut(j.message), question: j.question && shortQuestion(j.question) }))
          await post('jobs', key, { jobs, reconnect, ...(i === 0 && adopted && { adopted }) })
        }
      }
      const sent = posts.then(send) // one at a time: an older report never lands after a newer one
      posts = sent.catch(() => undefined)
      return sent
    },
    postProjects: (projects) => post('projects', token, { projects }),
    postActivity: (activity) => post('activity', token, { activity }),
  }
}

/** The first `max` characters, one less when that would halve an emoji. */
export function cut(text: string, max = MESSAGE_CHARS): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last < 0xdc00 ? max - 1 : max)
}
export const short = (text: string, max: number) => (text.length <= max ? text : `${cut(text, max - 1)}…`)
/** Its options keep their places: one is answered by its number. */
const shortQuestion = (q: OrcaQuestion): OrcaQuestion => ({ id: q.id, text: short(q.text, QUESTION_CHARS), options: q.options.slice(0, MAX_OPTIONS).map((o) => short(o, OPTION_CHARS)) })

/** The answer to a hello; null when it isn't one, as from another program on that port. */
function helloReply(text: string): OrcaHelloReply | null {
  try {
    const r = JSON.parse(text)
    const ok = typeof r.app.id === 'string' && r.app.id && typeof r.app.name === 'string' && Number.isInteger(r.protocol) && Array.isArray(r.tracked) && Array.isArray(r.adopt)
    return ok ? r : null
  } catch {
    return null
  }
}

const isCommand = (c: any): c is OrcaCommand => typeof c?.id === 'string' && typeof c.kind === 'string'

/** Ends early when `signal` aborts. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const end = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', end)
      resolve()
    }
    const timer = setTimeout(end, ms)
    signal.addEventListener('abort', end)
  })
