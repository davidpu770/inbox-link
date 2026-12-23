// What the agents of working jobs are doing now, told to the app. No `ps` and no storage: it runs for every tool call.
import type { PluginHooks } from 'orca/worker'
import { Refused } from './link'
import type { Clock } from './jobs'
import type { OrcaActivity } from './protocol'
import { toolLine } from './tool-line'

/** Between two posts of one job. */
const EVERY_MS = 2000
/** 403: also an app that is older than this. */
const NOT_TAKEN = [401, 403, 404]
/** Over once the owner answered: nothing of it runs after that. */
const DIALOGS = ['AskUserQuestion', 'ExitPlanMode']

export type ToolCall = PluginHooks['agent.tool.before']['event']

export interface ActivityOptions {
  /** The job whose agent makes the call, or null. */
  jobOf(e: ToolCall): string | null
  /** Since when the app has the job as working, in ms; null: it doesn't, so it takes no line of it. */
  workingSince(jobId: string): number | null
  /** The app has the job as waiting for its owner. */
  waits(jobId: string): boolean
  post(a: OrcaActivity[]): Promise<void>
  clock: Clock
}

interface Said { line: string; at: number; dialog: boolean }
interface Told {
  /** The newest call that isn't posted: its time hasn't come, or the app doesn't know yet that the job works. */
  next: Said | null
  /** The last one posted, and the turn it was of. */
  last: (Said & { since: number }) | null
  /** The job waits for its owner since the last call, who may approve it: then it runs. */
  asked: boolean
  /** Set for EVERY_MS after a post. */
  cancel: (() => void) | null
}

export class Activity {
  private readonly jobs = new Map<string, Told>()
  /** The app takes none; it may after its next hello. */
  private refused = false
  private stopped = false

  constructor(private readonly o: ActivityOptions) {}

  /** Never throws. */
  onTool(e: ToolCall): void {
    if (this.stopped || this.refused) return
    try {
      const id = e.agent === 'claude' ? this.o.jobOf(e) : null
      if (id === null) return
      const next = { line: toolLine(e.tool, e.input), at: this.o.clock.now(), dialog: DIALOGS.includes(e.tool) }
      const told = this.jobs.get(id) ?? { next, last: null, asked: false, cancel: null }
      told.next = next
      this.jobs.set(id, told)
      this.send(id, told)
    } catch {
      // a call without a line
    }
  }

  /** The app has new reports: a job may be known to work now. */
  flush(): void {
    for (const [id, told] of this.jobs) {
      const since = this.o.workingSince(id)
      if (since !== null && told.asked) {
        // no new call comes for one that was approved
        const said = told.next ?? told.last
        if (said && !said.dialog) told.next = { ...said, at: Math.max(said.at, since) }
      }
      told.asked = this.o.waits(id)
      if (since === null && !told.asked) told.last = null // its turn is over
      this.send(id, told)
    }
  }

  /** The app connected: it may be another version, and it forgot every line. Calls can still be running. */
  reset(): void {
    this.refused = false
    for (const told of this.jobs.values()) {
      told.next ??= told.last
      told.last = null
    }
  }

  stop(): void {
    this.stopped = true
    this.forget()
  }

  private forget(): void {
    for (const told of this.jobs.values()) told.cancel?.()
    this.jobs.clear()
  }

  private send(id: string, told: Told): void {
    const { next, last } = told
    if (!next || told.cancel) return
    const since = this.o.workingSince(id)
    if (since === null) return
    told.next = null
    if (next.at < since || (last?.line === next.line && last.since === since)) return
    told.last = { ...next, since }
    told.cancel = this.o.clock.after(EVERY_MS, () => {
      told.cancel = null
      this.send(id, told)
    })
    this.o.post([{ jobId: id, line: next.line, at: new Date(next.at).toISOString() }]).catch((e) => {
      told.last = null
      if (!(e instanceof Refused) || !NOT_TAKEN.includes(e.status)) return
      this.refused = true
      this.forget()
    })
  }
}
