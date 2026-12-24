import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { asked, claudeIn, claudeOf, claudesIn, isOneQuestion, isWorkspace, messageOf, onlyClaude, optionsOn, prOf, questionOf, sinceOf, stateOf, workspaceId } from './agent-state'
import { cut } from './link'
import { NotDone, type OrcaCli, type Ps, type PsAgent, type PsWorktree } from './orca-cli'
import type { OrcaCommand, OrcaHelloReply, OrcaJobReport, OrcaQuestion, OrcaResultBody, OrcaTracked, OrcaUsage } from './protocol'

/** Events come in bursts: one look for all within this time. */
const SETTLE_MS = 300
/** Between the end of a look and the next one that only a working agent asks for: such an agent has many events. */
const CALM_MS = 2000
/** A PR's checks change, and a session ends, without an event. */
const REFRESH_MS = 60_000
/** How long after a start whatever `ps` shows can be from before its agent. */
const APPEAR_MS = 60_000
/** How long a job that was just started counts as working before its agent shows: the setup of the project runs first. */
const START_MS = 10 * 60_000
/** A prompt this long that begins as the job's does is the job's. Orca shows 200 characters. */
const ASKED_CHARS = 100
/** A workspace missing in two looks at least this far apart is gone. */
const GONE_MS = 10_000
/** A worktree with an agent that changed state more recently than this is still in use. */
const QUIET_MS = 24 * 60 * 60_000
/** How long the agent of a workspace that shows, for the first time or again, may take to show too. */
const BACK_MS = 60_000
/** How long to look for the agent of a start that failed: it may still be on its way. */
const FAILED_START_MS = 10_000
/** Between two reads of what a job used: Orca answers the same for that long. */
const USAGE_MS = 30_000
/** The same after Orca refused. */
const USAGE_REFUSED_MS = 10 * 60_000
/** The most sessions Orca lists. */
const MAX_SESSIONS = 200
const READY_MS = 30_000
const POLL_MS = 500
const PLAN_MODE = 'claude --permission-mode plan'

const NOT_RUNNING = "Claude isn't running in this session any more"
const MOVED_ON = 'The agent moved on'
const IN_ORCA = 'Answer this one in Orca'
const TOO_LONG = 'The text is too long to send to Claude'
const NOT_FOLLOWED = "The plugin doesn't follow this job"

/**
 * The codes with which Orca refuses a call or says that it failed. After any other, such as a timeout, it may have acted.
 * 'action_failed' is also Orca's word for every error it has no other for: a start of an agent isn't sure even then.
 */
const REFUSED = ['invalid_request', 'invalid_params', 'unknown_method', 'capability_denied', 'consent_required', 'not_permitted', 'rate_limited', 'action_failed', 'conflict', 'too_large']

export type AgentStatusEvent = PluginEvents['agent.status.changed']
type Removed = PluginEvents['workspace.removed']
type WorkspaceChanged = PluginEvents['workspace.changed']
type Start = Extract<OrcaCommand, { kind: 'start' }>
type Failure = Extract<OrcaResultBody, { ok: false }>
/** The workspace of a start; named also when the start failed after it was made. */
type Place = { workspaceId: string; worktree?: string }

export interface JobStore {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}
export interface Clock { now(): number; after(ms: number, fn: () => void): () => void }
export interface TrackerOptions {
  host: OrcaWorkerApi['host']
  cli: OrcaCli
  store: JobStore
  log(line: string): void
  /** Rejects unless the app took everything. */
  post(reports: OrcaJobReport[], o: { reconnect: boolean; adopted?: OrcaTracked[] }): Promise<void>
  /** The app took reports. */
  onPosted?(): void
  clock?: Clock
}

/**
 * `at`: when the command came; `made`: when Orca had made the workspace or the terminal, which can take minutes.
 * `seen`: Claude ran there before the start ended.
 * `unnamed`: Orca started the agent itself, with this prompt, and didn't say in which terminal. Until a Claude shows there, or START_MS.
 * `maybe`: the session of the Claude that showed first, late and before it had a prompt; that prompt tells whether it is the job's.
 */
interface Started { at: number; made: number; seen?: boolean; unnamed?: { prompt: string }; maybe?: { session: string; prompt: string } }
/** What the storage has of a job. */
interface Kept { report: OrcaJobReport | null; session: string | null; goneSince?: string; usage?: OrcaUsage }

interface Job extends OrcaTracked {
  /** The last one while its workspace was there, posted or not; null while nothing is known. */
  report: OrcaJobReport | null
  /** Since when its workspace is gone; null while it is there. It may show again: a drive comes back, or Orca was still loading. */
  goneSince: string | null
  /** The look, counted, that was the last to begin when it went: an older answer doesn't bring it back. */
  goneAt: number
  /** The id `ps` gives its workspace, as last seen. */
  worktreeId: string | null
  /** Claude's session as last seen: it tells the job when its terminal has another id. */
  session: string | null
  /** This plugin started it. */
  start: Started | null
  /** Until its agent was seen, or was given up on. */
  starting: boolean
  /** Since when its workspace is missing in every look. */
  missingSince: number | null
  /** When it showed again; null once its agent did. */
  backAt: number | null
  /** Since when every look shows its workspace without a Claude, while nothing else is known of the job. */
  noneSince: number | null
  /** What it used, as last read. */
  usage: OrcaUsage | null
  /** When that was asked last, when it may be again, and when the job was last seen working. */
  usageAt: number
  usageNext: number
  workedAt: number
  /** `report`, `session`, `goneSince` and `usage` were looked up in the storage. */
  recalled: boolean
}

export const realClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  },
}

/** A Git project on this computer. */
export const isOwn = (p: { kind: string; hostId: string | null }) => p.kind === 'git' && (p.hostId === null || p.hostId === 'local')

/**
 * Follows the jobs the app named, and only those, and carries out its commands. Their last reports are kept in the
 * plugin's storage, since what a missing agent means depends on what it did before.
 */
export class JobTracker {
  private jobs = new Map<string, Job>()
  /** The app the jobs are of. */
  private app = ''
  /** Changes with the set of jobs: a look that began before is dropped. */
  private round = 0
  /** What the app has, per job. */
  private posted = new Map<string, string>()
  /** What the storage has, per key. */
  private readonly stored = new Map<string, string>()
  /** The set of jobs for which the storage was cleaned up. */
  private tidied = 0
  private readonly started = new Map<string, Started>()
  /** The next post catches up on what was missed. */
  private reconnect = false
  /** The offered jobs, until a full look. */
  private adopt: OrcaHelloReply['adopt'] = []
  /** Those of them that were found, until the app took them. */
  private adopted: OrcaTracked[] | null = null
  private work: Promise<unknown> = Promise.resolve()
  /** The next look an event asked for. `calm`: only a working agent did. */
  private soon: { calm: boolean; cancel(): void } | null = null
  /** The looks at every workspace so far, and the time the last one ended; null while one is going on. */
  private looks = 0
  private lookedAt: number | null = -Infinity
  private cancelRefresh: () => void = () => undefined
  private stopped = false
  private readonly clock: Clock

  constructor(private readonly o: TrackerOptions) {
    this.clock = o.clock ?? realClock
    this.everyMinute()
  }

  stop(): void {
    this.stopped = true
    this.soon?.cancel()
    this.cancelRefresh()
  }

  /** The app is connected: follows its jobs, looks for those it offers, and reports them all. */
  hello(r: OrcaHelloReply): Promise<void> {
    this.app = r.app.id
    this.adopt = r.adopt
    this.adopted = null
    this.reconnect = true
    this.track(r.tracked)
    return this.publish()
  }

  /** Replaces the whole set. Each job counts as not reported yet. */
  track(tracked: OrcaTracked[]): void {
    this.round++
    this.posted.clear()
    const before = this.jobs
    this.jobs = new Map(tracked.map((t) => [t.jobId, this.job(t, before.get(t.jobId))]))
  }

  onEvent(e: AgentStatusEvent): void {
    const of = this.in(e)
    // the same turn goes on: nothing that is reported changed
    const same = (j: Job) => e.state === 'working' && !j.goneSince && j.report?.agent === 'working' && e.mainAgent?.stateStartedAt === Date.parse(j.report.since)
    if (of.some((j) => !same(j))) this.lookSoon(e.state === 'working')
  }

  /** The terminals of the workspace in front changed: one with a session may have closed. */
  onWorkspaceChanged({ context }: WorkspaceChanged): void {
    if (context?.workspaceId && this.in({ workspaceId: context.workspaceId }).length) this.lookSoon()
  }

  onRemoved(e: Removed): void {
    const of = this.in(e)
    for (const j of of) this.setGone(j)
    if (of.length) void this.publish({ look: false })
  }

  /** The job of an agent's tool call: by its terminal, else by its workspace, where another job may have been before. */
  jobOf(e: { workspaceId: string | null; terminalId?: string }): string | null {
    const jobs = [...this.jobs.values()]
    const there = jobs.filter((j) => e.workspaceId !== null && (j.workspaceId === e.workspaceId || j.worktreeId === e.workspaceId))
    const j = jobs.find((x) => x.terminalId !== null && x.terminalId === e.terminalId) ?? there.find((x) => x.report?.agent === 'working') ?? there[0]
    return j?.jobId ?? null
  }

  /** Since when the app has the job as working, in ms; null when that isn't what it was told last. */
  workingSince(jobId: string): number | null {
    const r = this.told(jobId)
    return r?.agent === 'working' ? Date.parse(r.since) : null
  }

  /** The app has the job as waiting for its owner. */
  waits(jobId: string): boolean {
    return this.told(jobId)?.agent === 'waiting'
  }

  private told(jobId: string): OrcaJobReport | null {
    return JSON.parse(this.posted.get(jobId) ?? 'null')
  }

  /** A fresh report of every job; one about which nothing is known yet is left out. Rejects when Orca can't be read. */
  refresh(): Promise<OrcaJobReport[]> {
    return this.serial(async () => {
      await this.update(await this.lookAround())
      return this.reports()
    })
  }

  /** Throws when it can't tell whether the command was carried out. */
  async run(c: OrcaCommand): Promise<OrcaResultBody> {
    try {
      switch (c.kind) {
        case 'track':
          this.track(c.tracked)
          await this.publish()
          return { ok: true }
        case 'start': return await this.start(c)
        case 'resume': return await this.resume(c)
        case 'reply': return await this.reply(c)
        case 'answer': return await this.answer(c)
        case 'open': return await this.open(c.jobId)
        case 'remove': return await this.remove(c)
        default: return fail('failed', "This version of the plugin doesn't know this command")
      }
    } catch (e) {
      if (e instanceof NotDone) return fail('failed', e.message)
      throw e
    }
  }

  // --- following

  private job(t: OrcaTracked, old?: Job): Job {
    const start = this.started.get(t.jobId) ?? null
    this.started.delete(t.jobId)
    // started again: another Claude, in another terminal
    if (old && start) return { ...old, ...t, session: null, start, starting: true, missingSince: null, backAt: null, goneSince: null }
    if (old) return { ...old, ...t, terminalId: old.terminalId ?? t.terminalId } // the app has the one it was started in
    return { ...t, report: null, goneSince: null, goneAt: 0, worktreeId: null, session: null, start, starting: !!start, missingSince: null, backAt: null, noneSince: null, usage: null, usageAt: -Infinity, usageNext: -Infinity, workedAt: -Infinity, recalled: false }
  }

  private in(e: { workspaceId: string | null; workspaceListId?: string }): Job[] {
    return [...this.jobs.values()].filter((j) => j.workspaceId === e.workspaceId || j.workspaceId === e.workspaceListId)
  }

  /** `calm`: it can wait for CALM_MS after the last look. Any other look doesn't, also when a calm one is planned. */
  private lookSoon(calm = false): void {
    if (this.stopped || (this.soon && (calm || !this.soon.calm))) return
    this.soon?.cancel()
    const plan = (ms: number) => {
      const cancel = this.clock.after(ms, () => {
        this.soon = null
        const rest = this.lookedAt === null ? CALM_MS : this.lookedAt + CALM_MS - this.clock.now()
        if (calm && rest > 0) plan(rest)
        else void this.publish()
      })
      this.soon = { calm, cancel }
    }
    plan(SETTLE_MS)
  }

  private everyMinute(): void {
    this.cancelRefresh = this.clock.after(REFRESH_MS, () => {
      this.everyMinute()
      void this.publish()
    })
  }

  /**
   * Looks at Orca, unless nothing is left to look for, and posts what the app doesn't have. Never rejects: what fails is
   * tried again at the next look.
   */
  private publish({ look = true } = {}): Promise<void> {
    const round = this.round
    const isOld = () => this.stopped || round !== this.round
    return this.serial(async () => {
      if (isOld()) return
      if (look) await this.lookNow(isOld)
      await this.keep()
      if (isOld()) return
      const reports = this.reports().filter((r) => this.reconnect || this.posted.get(r.jobId) !== JSON.stringify(r))
      const { adopted } = this
      if (!reports.length && !adopted) return
      await this.o.post(reports, { reconnect: this.reconnect || !!adopted, ...(adopted && { adopted }) })
      if (this.adopted === adopted) this.adopted = null
      if (isOld()) return
      for (const r of reports) this.posted.set(r.jobId, JSON.stringify(r))
      this.reconnect = false
      this.o.onPosted?.()
    }).catch(() => undefined)
  }

  /** `ps`, counted and timed. */
  private async lookAround(): Promise<Ps> {
    this.looks++
    this.lookedAt = null
    try {
      return await this.o.cli.ps()
    } finally {
      this.lookedAt = this.clock.now()
    }
  }

  /** Brings the reports up to date, and looks for the offered jobs. */
  private async lookNow(isOld: () => boolean): Promise<void> {
    if (!this.adopt.length && !this.adopted && !this.jobs.size) return
    const ps = await this.lookAround()
    if (isOld()) return
    if (this.adopt.length && !ps.truncated) {
      this.adopted = this.adopt.flatMap((a) => find(ps, a) ?? [])
      this.adopt = []
    }
    // the app's own list has them only once it took them
    for (const t of this.adopted ?? []) if (!this.jobs.has(t.jobId)) this.jobs.set(t.jobId, this.job(t))
    await this.update(ps)
  }

  private reports(): OrcaJobReport[] {
    return [...this.jobs.values()].flatMap((j) => {
      const r = j.goneSince ? { jobId: j.jobId, message: null, pr: null, ...j.report, agent: 'gone' as const, live: false, since: j.goneSince, question: null } : j.report
      return r ? { ...r, ...(j.usage && { usage: j.usage }) } : []
    })
  }

  private async update(ps: Ps): Promise<void> {
    const jobs = [...this.jobs.values()]
    await this.recall(jobs)
    for (const j of jobs) {
      await this.look(j, ps)
      this.askUsage(j)
    }
  }

  /**
   * Asks Orca what the job used, when it is time: while it works, and until an answer that surely has its last turn.
   * Nothing waits for the answer; it is posted when it comes.
   */
  private askUsage({ jobId, workspaceId, goneSince, report }: Job): void {
    const { host } = this.o
    const j = this.jobs.get(jobId)
    if (!j || !report || goneSince || !host.has('agent.listSessions')) return
    const now = this.clock.now()
    if (report.agent === 'working') j.workedAt = now
    if (now < j.usageNext || (j.usageAt > -Infinity && j.usageAt - j.workedAt >= USAGE_MS)) return
    j.usageNext = now + USAGE_MS
    // the set of jobs can be another by the time Orca answers
    const set = (o: Partial<Job>) => Object.assign(this.jobs.get(jobId) ?? {}, o)
    void host.call('agent.listSessions', { workspaceId, limit: MAX_SESSIONS }).then(
      ({ sessions }) => {
        const own = sessions.filter((s) => s.agent === 'claude')
        const sum = (of: 'messageCount' | 'totalTokens') => own.reduce((n, s) => n + s[of], 0)
        set({ usageAt: now, ...(own.length && { usage: { messages: sum('messageCount'), tokens: sum('totalTokens') } }) })
        return this.publish({ look: false })
      },
      () => void set({ usageNext: now + USAGE_REFUSED_MS }),
    )
  }

  private async look(j: Job, ps: Ps): Promise<void> {
    const now = this.clock.now()
    const w = ps.worktrees.find((x) => isWorkspace(x, j.workspaceId))
    if (!w) {
      if (ps.truncated || j.goneSince) return
      j.noneSince = null
      j.missingSince ??= now
      if (now - j.missingSince >= GONE_MS) this.setGone(j)
      return
    }
    if (j.goneSince && this.looks <= j.goneAt) return // read before it went
    if (j.goneSince || j.missingSince !== null) j.backAt = now
    j.goneSince = null
    j.missingSince = null
    j.worktreeId = w.worktreeId
    const age = j.start ? now - j.start.made : Infinity
    const first = j.start && firstOf(j.start, claudesIn(w), age)
    const own = claudeOf(w, j) ?? first
    if (own) {
      j.session = own.orcaSessionId ?? j.session
      j.terminalId = own.address ?? j.terminalId
    }
    // never seen as its own: the only Claude there tells how it goes, but isn't surely the job's
    const a = own ?? (j.session ? undefined : onlyClaude(w))
    const last = j.report
    const pr = prOf(w.linkedPR, last?.pr ?? null)
    if (a?.hasLivePty) {
      j.starting = false
      j.backAt = null
      const since = this.sinceFor(j, a)
      const live = !!own?.address // only then can it be typed into
      const agent = stateOf(a)
      const said = messageOf(a)
      const message = agent === 'waiting' && said ? asked(a, said) : said // it can be what the dialog says
      const report = { jobId: j.jobId, agent, live, since: iso(since), message, question: null, pr }
      const question = agent === 'waiting' ? await this.question(a, since, live, last?.question) : null
      j.report = { ...report, question }
      return
    }
    // Claude isn't running there
    const rest = { jobId: j.jobId, live: false, message: last?.message ?? null, question: null, pr }
    const ended = !!a || j.start?.seen || (w.liveTerminalCount === 0 && !w.unverifiableTerminalCount)
    if (j.start && j.starting && age < (ended ? APPEAR_MS : START_MS)) j.report = { ...rest, agent: 'working', since: iso(Math.max(j.start.at, last ? Date.parse(last.since) : 0)) }
    else if (a && (stateOf(a) === 'idle' || stateOf(a) === 'stopped')) j.report = { ...rest, agent: stateOf(a), since: iso(this.sinceFor(j, a)), message: messageOf(a) }
    else if (last && (last.agent === 'working' || last.agent === 'waiting') && j.backAt !== null && now - j.backAt < BACK_MS) {
      // Orca shows a workspace before what runs in it
      j.report = { ...last, live: false, question: last.question && { ...last.question, options: [] }, pr }
    } else if (a || j.starting || last?.agent === 'working' || last?.agent === 'waiting') {
      j.report = last?.agent === 'stopped' ? { ...last, ...rest } : { ...rest, agent: 'stopped', since: iso(now) }
      j.starting = false
    } else {
      const over = pr && pr.state !== 'closed' // its pull request tells how it goes
      const noAgent = (!last || last.noAgent) && !j.start && !j.session && !over && !claudesIn(w).length
      if (noAgent && !last) {
        j.noneSince ??= now
        if (now - j.noneSince < BACK_MS) return // nothing is known yet
      }
      j.report = { ...rest, agent: last?.agent ?? 'idle', since: last?.since ?? iso(now), ...(noAgent && { noAgent }) }
    }
  }

  /** The agent's own start of its state, but never before what was reported: the app takes no older report. */
  private sinceFor(j: Job, a: PsAgent): number {
    return Math.max(sinceOf(a), j.report ? Date.parse(j.report.since) : 0)
  }

  /** `last`: its options are kept while it is the same question. Options are only for one that can be answered here. */
  private async question(a: PsAgent, since: number, live: boolean, last?: OrcaQuestion | null): Promise<OrcaQuestion | null> {
    const q = questionOf(a, since)
    if (!q) return null
    if (!live) return { ...q, options: [] }
    if (last?.id === q.id && last.options.length) return last
    const options = isOneQuestion(a) ? optionsOn(await this.o.cli.screen(a.address!).catch(() => [])) : []
    return { ...q, options }
  }

  private setGone(j: Job): void {
    if (!j.goneSince) j.goneSince = iso(this.clock.now())
    j.goneAt = this.looks
    j.noneSince = null
  }

  // --- remembering

  private key(jobId = ''): string {
    return `job:${this.app}:${jobId}`
  }

  private async recall(jobs: Job[]): Promise<void> {
    for (const j of jobs) {
      if (j.recalled) continue
      const kept = (await this.o.store.get(this.key(j.jobId))) as Kept | null
      if (kept) {
        j.report ??= kept.report
        j.usage ??= kept.usage ?? null
        if (!j.start) { // a job started again has another session, in a workspace that is there
          j.session ??= kept.session
          j.goneSince ??= kept.goneSince ?? null
        }
      }
      j.recalled = true
    }
  }

  /** Stores the reports that changed and drops those of jobs that aren't followed any more. */
  private async keep(): Promise<void> {
    const round = this.round
    const { store } = this.o
    const { stored } = this
    for (const { jobId, report, session, goneSince, usage } of [...this.jobs.values()]) {
      if (!report && !goneSince) continue
      const key = this.key(jobId)
      const kept: Kept = { report: report && { ...report, message: report.message && cut(report.message) }, session, ...(goneSince && { goneSince }), ...(usage && { usage }) }
      const text = JSON.stringify(kept)
      if (stored.get(key) !== text) await store.set(key, kept).then(() => stored.set(key, text), () => undefined) // tried again at the next look
    }
    if (this.tidied === round) return
    const keys = await store.keys().catch(() => null)
    if (!keys || round !== this.round) return
    const kept = new Set([...this.jobs.keys()].map((id) => this.key(id)))
    for (const key of keys.filter((k) => k.startsWith(this.key()) && !kept.has(k))) {
      stored.delete(key)
      await store.delete(key).catch(() => undefined)
    }
    this.tidied = round
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.work.then(fn)
    this.work = next.catch(() => undefined)
    return next
  }

  // --- commands

  private async start(c: Start): Promise<OrcaResultBody> {
    if (c.mode === 'discuss' && !this.o.cli.fits(c.prompt)) return fail('failed', TOO_LONG) // Orca itself starts the other mode
    const at = this.clock.now()
    const { projects } = await this.o.host.call('project.list').catch(() => {
      throw new NotDone("Orca didn't list its projects")
    })
    const project = projects.find((p) => p.id === c.projectId && isOwn(p))
    if (!project) return fail('failed', 'Project not found in Orca')
    // the base branch and the setup are Orca's own choice
    const place = { projectId: project.id, ...(project.hostId && { hostId: project.hostId }), name: c.name, open: false }
    if (c.mode === 'discuss') {
      const { workspaceId } = await refusable(this.o.host.call('workspace.create', place))
      return this.discuss(c.jobId, c.prompt, at, await this.where(workspaceId))
    }
    const before = await this.o.cli.ps().catch(() => null)
    try {
      const r = await refusable(this.o.host.call('workspace.create', { ...place, agent: 'claude', prompt: c.prompt }))
      this.started.set(c.jobId, { at, made: this.clock.now(), ...(!r.terminalId && { unnamed: { prompt: oneLine(c.prompt).slice(0, 300) } }) })
      return { ok: true, terminalId: r.terminalId ?? null, ...(await this.where(r.workspaceId)) }
    } catch (e) {
      if (!(e instanceof NotDone)) throw e
      const made = /workspace was created: (.+)$/s.exec(e.message)?.[1] // Orca's words when it made the workspace and then failed
      const isNew = (w: PsWorktree) => (w.repoId === project.id || w.repo === project.name) && isNamed(w, c.name) && !before?.worktrees.some((b) => b.worktreeId === w.worktreeId)
      const left = e.unclear || made ? await this.leftBy(made ? (w) => isWorkspace(w, made) : isNew, !!made, !!made || before?.truncated === false) : undefined
      return fail('failed', e.message, left)
    }
  }

  /**
   * The workspace a failed start left without an agent, or undefined when it left none. Throws when an agent is in it, as
   * Orca can fail after it started one, and when that can't be told. `named`: Orca said that it made one, so there is one even when `ps` doesn't show it.
   * `sure`: what `is` matches can't be an older one.
   */
  private async leftBy(is: (w: PsWorktree) => boolean, named: boolean, sure: boolean): Promise<Place | undefined> {
    const unknown = () => new Error('the start failed, but an agent may be running')
    const until = this.clock.now() + FAILED_START_MS
    for (;;) {
      const ps = await this.o.cli.ps().catch(() => null)
      if (!ps || ps.truncated || this.stopped) throw unknown()
      const of = ps.worktrees.filter(is)
      if (!of.length && !named) return undefined
      if (of.length > 1 || !sure || of[0]?.agents.length) throw unknown()
      if (this.clock.now() >= until) {
        if (!of.length) throw unknown()
        return { workspaceId: workspaceId(of[0]), worktree: of[0].displayName }
      }
      await this.wait(POLL_MS)
    }
  }

  /** Removes the worktree of a job, which needn't be followed: the app is done with a merged one. */
  private async remove(c: Extract<OrcaCommand, { kind: 'remove' }>): Promise<OrcaResultBody> {
    const look = async () => {
      const ps = await this.o.cli.ps()
      const w = ps.worktrees.find((x) => isWorkspace(x, c.workspaceId))
      if (!w && ps.truncated) throw new NotDone("Orca didn't list every workspace")
      return w
    }
    let w = await look()
    if (!w) {
      await this.wait(GONE_MS)
      w = await look()
    }
    const gone = () => fail('not-found', "The workspace isn't in Orca any more")
    if (!w) return gone()
    if (c.onlyIdle && !isAtRest(w, c.onlyIdle.pr, this.clock.now())) return fail('busy', 'The worktree is still in use')
    const removed = await this.o.cli.remove(w.worktreeId, c.force)
    if (removed === 'ok') return { ok: true }
    if (removed === 'gone') return gone() // between the look and the removal
    if (removed === 'dirty') return fail('dirty', 'The worktree has uncommitted or untracked files')
    return fail('failed', removed.refused)
  }

  private async resume(c: Extract<OrcaCommand, { kind: 'resume' }>): Promise<OrcaResultBody> {
    if (!this.o.cli.fits(c.prompt)) return fail('failed', TOO_LONG)
    const at = this.clock.now()
    const ps = await this.o.cli.ps()
    const w = ps.worktrees.find((x) => isWorkspace(x, c.workspaceId))
    if (!w && !ps.truncated) return fail('not-found', "The workspace isn't in Orca any more")
    return this.discuss(c.jobId, c.prompt, at, { workspaceId: c.workspaceId, ...(w && { worktree: w.displayName }) })
  }

  /** Claude in plan mode in a new terminal, and the prompt once it is ready for one. Until the prompt is sent, every failure is certain. */
  private async discuss(jobId: string, prompt: string, at: number, where: Place): Promise<OrcaResultBody> {
    let terminalId: string
    try {
      terminalId = (await this.o.host.call('terminal.create', { workspaceId: where.workspaceId, command: PLAN_MODE })).terminalId
    } catch (e) {
      return fail('failed', `Orca didn't open a terminal: ${(e as Error).message}`, where)
    }
    const made = this.clock.now()
    const until = made + READY_MS
    for (;;) {
      const a = await this.running(where.workspaceId, terminalId).catch(() => null)
      if (a && stateOf(a) === 'idle') break
      if (this.stopped || this.clock.now() >= until) return fail('failed', "Claude didn't get ready in plan mode", where)
      await this.wait(POLL_MS)
    }
    const failed = await this.type(terminalId, prompt, true, where)
    if (failed) return failed
    this.started.set(jobId, { at, made, seen: true })
    return { ok: true, terminalId, ...where }
  }

  private async reply(c: Extract<OrcaCommand, { kind: 'reply' }>): Promise<OrcaResultBody> {
    const j = this.jobs.get(c.jobId)
    if (!j) return fail('not-found', NOT_FOLLOWED)
    const a = await this.runningOf(j)
    if (!a) return fail('failed', NOT_RUNNING)
    const state = stateOf(a)
    if ((state !== 'idle' && state !== 'stopped') || this.sinceFor(j, a) !== Date.parse(c.since)) return fail('stale', MOVED_ON)
    return (await this.type(a.address!, c.text, true)) ?? { ok: true }
  }

  private async answer(c: Extract<OrcaCommand, { kind: 'answer' }>): Promise<OrcaResultBody> {
    const j = this.jobs.get(c.jobId)
    if (!j) return fail('not-found', NOT_FOLLOWED)
    const terminalId = (await this.runningOf(j))?.address
    if (!terminalId) return fail('failed', NOT_RUNNING)
    // the screen before the last look, so that nothing is between that look and typing; the question's id tells whether the screen was of it
    const options = optionsOn(await this.o.cli.screen(terminalId).catch(() => []))
    const a = await this.runningOf(j)
    if (!a) return fail('failed', NOT_RUNNING)
    if (a.address !== terminalId || stateOf(a) !== 'waiting' || questionOf(a, this.sinceFor(j, a))?.id !== c.questionId) return fail('stale', MOVED_ON)
    if (!isOneQuestion(a) || !options.length) return fail('blocked', IN_ORCA)
    if (!Number.isInteger(c.option) || c.option < 1 || c.option > options.length) return fail('failed', 'The question has no such option')
    return (await this.type(a.address!, String(c.option), false)) ?? { ok: true } // the digit alone picks it
  }

  private async open(jobId: string): Promise<OrcaResultBody> {
    const j = this.jobs.get(jobId)
    if (!j) return fail('not-found', NOT_FOLLOWED)
    await refusable(this.o.host.call('workspace.open', { workspaceId: j.workspaceId }))
    if (j.terminalId) await this.o.host.call('terminal.focus', { terminalId: j.terminalId }).catch(() => undefined) // it may be closed
    return { ok: true }
  }

  /** Types once, never again. Only right after `running` or `runningOf` found Claude there: in a shell the text would run as a command. Returns what went wrong. */
  private async type(terminalId: string, text: string, enter: boolean, where?: Place): Promise<Failure | null> {
    try {
      const sent = await this.o.cli.send(terminalId, text, enter)
      if (sent === 'ok') return null
      if (sent === 'blocked') return fail('blocked', IN_ORCA, where)
      this.o.log('a text was typed into a terminal in which Claude had just ended, so a shell got it')
      return fail('failed', NOT_RUNNING, where)
    } catch (e) {
      if (e instanceof NotDone) return fail('failed', e.message, where)
      throw e
    }
  }

  /** Claude in that terminal as it is now, or null when it isn't running there. */
  private async running(id: string, terminalId: string): Promise<PsAgent | null> {
    const { worktrees } = await this.o.cli.ps()
    const a = claudeIn(worktrees.find((w) => isWorkspace(w, id)), terminalId)
    return a?.hasLivePty ? a : null
  }

  /** The job's own Claude as it is now, in whatever terminal; null when it isn't running or has no terminal to type into. */
  private async runningOf(j: Job): Promise<PsAgent | null> {
    await this.recall([j]).catch(() => {
      throw new NotDone("Orca didn't give the plugin its storage")
    })
    const { worktrees } = await this.o.cli.ps()
    const a = claudeOf(worktrees.find((w) => isWorkspace(w, j.workspaceId)), j)
    return a?.hasLivePty && a.address ? a : null
  }

  private wait(ms: number): Promise<void> {
    return new Promise((r) => void this.clock.after(ms, r))
  }

  /** With the name Orca shows, left out when it can't be read: Orca changes a name that is taken. */
  private async where(workspaceId: string): Promise<Place> {
    const ps = await this.o.cli.ps().catch(() => null)
    const w = ps?.worktrees.find((x) => isWorkspace(x, workspaceId))
    return { workspaceId, ...(w && { worktree: w.displayName }) }
  }
}

/**
 * The Claude of a start for which Orca named no terminal, once: only the first to show can be it, and only when it is
 * alone. In the first minute that is enough. Later the owner may have opened it by hand, so it must have been asked what
 * the job asks.
 */
function firstOf(s: Started, claudes: PsAgent[], age: number): PsAgent | undefined {
  if (s.unnamed && (claudes.length || age >= START_MS)) {
    const [first] = claudes
    const { prompt } = s.unnamed
    s.unnamed = undefined
    if (claudes.length !== 1 || age >= START_MS) return undefined
    if (age < APPEAR_MS) return first
    if (first.orcaSessionId) s.maybe = { session: first.orcaSessionId, prompt }
  }
  if (!s.maybe) return undefined
  const { session, prompt } = s.maybe
  const a = claudes.find((c) => c.orcaSessionId === session)
  if (a?.prompt === '') return undefined // not asked yet
  s.maybe = undefined
  const asked = oneLine(a?.prompt ?? '')
  return asked === prompt || (asked.length >= ASKED_CHARS && prompt.startsWith(asked)) ? a : undefined
}
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** A call that acts: rejects with NotDone when Orca says that it did nothing. */
async function refusable<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } catch (e) {
    const { code, message } = e as { code?: string; message: string }
    throw code && REFUSED.includes(code) ? new NotDone(message, code === 'action_failed') : e
  }
}

/** The one workspace of that name and project, or null. */
function find(ps: Ps, a: OrcaHelloReply['adopt'][number]): OrcaTracked | null {
  const of = ps.worktrees.filter((w) => w.repo === a.project && (w.displayName === a.worktree || lastPart(w) === a.worktree))
  return of.length === 1 ? { jobId: a.jobId, workspaceId: workspaceId(of[0]), terminalId: onlyClaude(of[0])?.address ?? null } : null
}
/** Called so, or as Orca calls it when the name is taken: with a number. */
const isNamed = (w: PsWorktree, name: string) => {
  const folder = lastPart(w) ?? ''
  return w.displayName === name || folder === name || (folder.startsWith(`${name}-`) && /^\d+$/.test(folder.slice(name.length + 1)))
}
const lastPart = (w: PsWorktree) => w.path.split(/[\\/]/).filter(Boolean).at(-1)

/**
 * Its pull request `pr` is merged, and nobody is at work there: any agent counts, not only the job's or a Claude.
 * A terminal Orca can't tell about, and an agent whose time is unknown, count as at work.
 */
function isAtRest(w: PsWorktree, pr: number, now: number): boolean {
  const linked = prOf(w.linkedPR, null)
  if (linked?.number !== pr || linked.state !== 'merged' || w.unverifiableTerminalCount) return false
  // not `sinceOf`: the row can change long after its main agent did
  const old = (at: number) => Number.isFinite(at) && now - at >= QUIET_MS
  return w.agents.every(({ state, stateStartedAt, mainAgent: main }) => state === 'done' && old(stateStartedAt) && (!main || (main.state === 'done' && old(main.stateStartedAt))))
}
const iso = (ms: number) => new Date(ms).toISOString()
const fail = (code: Failure['code'], error: string, where?: Place): Failure => ({ ok: false, code, error, ...where })
