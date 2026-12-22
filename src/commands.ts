import type { OrcaCommand, OrcaResultBody } from './protocol'

const KEY = 'commands'
const KEEP = 200
const ERROR_CHARS = 1000

/** `result: null`: accepted, and running or cut off before it ended. Never holds a prompt or a reply. */
interface Entry { id: string; result: OrcaResultBody | null }
export interface CommandStore { get(key: string): Promise<unknown>; set(key: string, value: any): Promise<void> }
type Post = (id: string, result: OrcaResultBody) => Promise<void>

/**
 * The app's commands: each id runs once, also over a lost connection, another link or a restart of the plugin. One per
 * worker, shared by the links it makes, so a slow command can end after its link did.
 *
 * A command with an unknown outcome gets no answer: cut off by a restart, or its run threw. The protocol has no word for
 * it: the app takes `ok: false` for "nothing started" and would start a second agent without asking. Without an answer its
 * own timeout says "may have started".
 */
export class Commands {
  private entries: Entry[] | null = null
  private loading: Promise<Entry[]> | null = null
  private readonly running = new Set<string>()
  /** Results the app hasn't taken yet, with the app that asked. */
  private readonly owed = new Map<string, { app: string; result: OrcaResultBody }>()
  /** Per job, the end of its commands: they run in order. */
  private readonly tails = new Map<string, Promise<void>>()
  private saves: Promise<unknown> = Promise.resolve()
  private to: { app: string; post: Post } | null = null
  private closed = false

  constructor(
    private readonly store: CommandStore,
    private readonly log: (line: string) => void,
  ) {}

  /** The app `app` is connected: results go to it with `post`, first those it is still owed. */
  online(app: string, post: Post): void {
    this.to = { app, post }
    for (const id of this.owed.keys()) this.send(id)
  }

  offline(): void {
    this.to = null
  }

  /** Nothing starts any more. */
  close(): void {
    this.closed = true
    this.to = null
  }

  /** Accepts what a poll brought and returns once that is stored; they run on. Throws, and runs nothing, when it can't tell which were seen before. */
  async take(app: string, commands: OrcaCommand[], run: (c: OrcaCommand) => Promise<OrcaResultBody>): Promise<void> {
    const all = await this.load()
    const fresh: OrcaCommand[] = []
    for (const c of commands) {
      const seen = all.find((e) => e.id === c.id)
      if (!seen) {
        all.push({ id: c.id, result: null })
        this.running.add(c.id)
        fresh.push(c)
      } else if (seen.result) this.owe(app, c.id, seen.result)
    }
    if (!fresh.length) return
    this.trim()
    const stored = await this.save().then(() => true, () => false)
    for (const c of fresh) {
      if (stored) this.queue(app, c, run)
      else this.end(app, c.id, { ok: false, code: 'failed', error: 'The plugin could not save the command, so it did nothing' })
    }
  }

  /** Once what is on its way to the store is there. */
  async saved(): Promise<void> {
    await this.saves
  }

  /** One load for all: a second would forget what was accepted since the first. A failed one is tried again. */
  private load(): Promise<Entry[]> {
    this.loading ??= this.store.get(KEY).then(
      (v) => (this.entries = read(v)),
      (e) => {
        this.loading = null
        throw e
      },
    )
    return this.loading
  }

  private queue(app: string, c: OrcaCommand, run: (c: OrcaCommand) => Promise<OrcaResultBody>): void {
    const line = c.kind === 'track' ? 'track' : `job:${c.jobId}`
    const tail = (this.tails.get(line) ?? Promise.resolve()).then(async () => {
      if (this.closed) return
      try {
        this.end(app, c.id, await run(c))
      } catch {
        this.running.delete(c.id)
        this.log(`a "${c.kind}" command failed and may have been carried out`) // the error could quote its text
      }
    })
    this.tails.set(line, tail)
    void tail.then(() => this.tails.get(line) === tail && this.tails.delete(line))
  }

  private end(app: string, id: string, r: OrcaResultBody): void {
    const result = r.ok ? r : { ...r, error: r.error.slice(0, ERROR_CHARS) }
    const entry = this.entries?.find((e) => e.id === id)
    if (entry) entry.result = result
    this.running.delete(id)
    this.save().catch(() => this.log('could not save the result of a command'))
    this.owe(app, id, result)
  }

  private owe(app: string, id: string, result: OrcaResultBody): void {
    this.owed.set(id, { app, result })
    this.send(id)
  }

  /** Posts an owed result when its app is connected; one that fails stays owed until the next hello. */
  private send(id: string): void {
    const o = this.owed.get(id)
    if (!o || this.to?.app !== o.app) return
    this.to.post(id, o.result).then(
      () => this.owed.delete(id),
      () => undefined,
    )
  }

  /** Forgets the oldest over the limit, never one that is running. */
  private trim(): void {
    const all = this.entries!
    for (let i = 0; all.length > KEEP && i < all.length; ) {
      if (this.running.has(all[i].id)) i++
      else this.owed.delete(all.splice(i, 1)[0].id)
    }
  }

  private save(): Promise<void> {
    const next = this.saves.then(() => this.store.set(KEY, this.entries!))
    this.saves = next.catch(() => undefined)
    return next
  }
}

const read = (v: unknown): Entry[] => (Array.isArray(v) ? v.filter((e) => typeof e?.id === 'string') : [])
