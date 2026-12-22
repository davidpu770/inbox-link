// The inbox app's side of the link, for the tests: a fetch that answers as the app does.
import type { OrcaCommand, OrcaHelloReply } from './protocol'

export interface Call { method: string; url: string; path: string; key: string; headers: Record<string, string>; body: any }
type Poll = { answer(r: Response): void; fail(e: Error): void }

export const reply = (o: Partial<OrcaHelloReply> = {}): OrcaHelloReply => ({ app: { id: 'app-1', name: 'Inbox' }, protocol: 1, tracked: [], adopt: [], ...o })
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

export class FakeApp {
  readonly calls: Call[] = []
  /** Which app each key opens; any other key is refused. */
  keys: Record<string, OrcaHelloReply>
  /** Nothing answers at the address. */
  down = false
  /** Answers one path in its own way. */
  on: Record<string, (c: Call) => Response | Promise<Response>> = {}
  private polls: Poll[] = []

  constructor(keys: Record<string, OrcaHelloReply> = { good: reply() }) {
    this.keys = keys
  }

  readonly fetch = (async (input: string, init: RequestInit = {}) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init.headers))
    const c: Call = {
      method: init.method ?? 'GET', url, path: url.replace(/^.*\/api\/orca-link\//, ''), key: (headers.authorization ?? '').replace('Bearer ', ''),
      headers, body: init.body ? JSON.parse(String(init.body)) : undefined,
    }
    this.calls.push(c)
    init.signal?.throwIfAborted()
    if (this.down) throw new TypeError('fetch failed')
    if (!this.keys[c.key]) return json({}, 401)
    const own = this.on[c.path]
    if (own) return own(c)
    if (c.path === 'hello') return json(this.keys[c.key])
    if (!c.path.startsWith('commands?')) return json({ ok: true })
    return new Promise<Response>((answer, fail) => {
      const poll = { answer, fail }
      this.polls.push(poll)
      init.signal?.addEventListener('abort', () => {
        this.polls = this.polls.filter((p) => p !== poll)
        fail(new DOMException('aborted', 'AbortError'))
      })
    })
  }) as typeof fetch

  get polling(): number {
    return this.polls.length
  }
  of(path: string): Call[] {
    return this.calls.filter((c) => c.path === path)
  }
  results(): { id: string; body: any }[] {
    return this.calls.flatMap((c) => {
      const id = /^commands\/(.+)\/result$/.exec(c.path)?.[1]
      return id ? [{ id, body: c.body }] : []
    })
  }
  async deliver(...commands: OrcaCommand[]): Promise<void> {
    await this.answer(json(commands))
  }
  async answer(r: Response): Promise<void> {
    await until(() => this.polls.length > 0)
    this.polls.shift()!.answer(r)
  }
  async drop(): Promise<void> {
    await until(() => this.polls.length > 0)
    this.polls.shift()!.fail(new TypeError('terminated'))
  }
}

export async function until(ok: () => boolean, tries = 1000): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (ok()) return
    await tick()
  }
  throw new Error('waited too long')
}
/** Long enough for everything already on its way to happen. */
export const tick = (ms = 1) => new Promise<void>((r) => setTimeout(r, ms))
