// What a row of `orca worktree ps` says about a job. No calls: only reading.
import { createHash } from 'node:crypto'
import type { PsAgent, PsPr, PsWorktree } from './orca-cli'
import type { OrcaAgentState, OrcaPr } from './protocol'

/** Both ids Orca gives a workspace: `ps` rows and events use the first, `workspace.create` and `workspace.list` the second. */
export const isWorkspace = (w: PsWorktree, id: string) => w.worktreeId === id || (!!w.identity?.key && workspaceId(w) === id)
/** The one that stays the same when the folder moves, and is short enough for the app. */
export const workspaceId = (w: PsWorktree) => (w.identity?.key ? `identity:${w.identity.key}` : w.worktreeId)

const isClaude = (a: PsAgent) => a.agentType === 'claude' && !a.parentPaneKey
/** Claude's row for the terminal. Only with `hasLivePty` is Claude running there. */
export const claudeIn = (w: PsWorktree | undefined, terminalId: string | null) => (terminalId ? w?.agents.find((a) => isClaude(a) && a.address === terminalId) : undefined)
/** The only Claude running in the workspace; undefined with none or several. */
export const onlyClaude = (w: PsWorktree) => one(w.agents.filter((a) => isClaude(a) && a.hasLivePty))
/** Every row of a Claude in the workspace, running or not. */
export const claudesIn = (w: PsWorktree) => w.agents.filter(isClaude)
const one = <T>(all: T[]): T | undefined => (all.length === 1 ? all[0] : undefined)

/** Claude's row of a job: in its terminal, or with the same session when the terminal's id is another now. */
export function claudeOf(w: PsWorktree | undefined, j: { terminalId: string | null; session: string | null }): PsAgent | undefined {
  const there = claudeIn(w, j.terminalId)
  if (there?.hasLivePty || !w || !j.session) return there
  const same = w.agents.filter((a) => isClaude(a) && a.orcaSessionId === j.session)
  const live = same.filter((a) => a.hasLivePty)
  return one(live.length ? live : same) ?? there
}

export function stateOf(a: PsAgent): Exclude<OrcaAgentState, 'gone'> {
  if (a.state === 'working') return 'working'
  if (a.state !== 'done') return 'waiting'
  return a.mainAgent?.outcome === 'failure' ? 'stopped' : 'idle'
}
/** When the agent itself got into its state, in ms: its terminal's row can change later. */
export const sinceOf = (a: PsAgent) => a.mainAgent?.stateStartedAt ?? a.stateStartedAt
export const messageOf = (a: PsAgent) => (stateOf(a) === 'stopped' && a.mainAgent?.failure?.message) || a.lastAssistantMessage || null

/** What Orca calls the permission to write the file of a plan: `approve Updated plan: /…/plans/<name>.md`, perhaps shortened or with a note after it. */
const PLAN_FILE = /^approve (?:\w+ )?plan: (?:[/~\\.…]|[A-Za-z]:[/\\]|[\w.-]+[/\\])[^\n]*?(?:\.md|…|\.\.\.)(?:\s|$)/
/** What the dialog of `a` says, for the owner: Orca's exact words, as it can be a command to approve. Only the two dialogs of plan mode, whose words tell nothing, are put in others. */
export function asked(a: PsAgent, text: string): string {
  if (a.programStatus?.kind !== 'permission') return text
  if (PLAN_FILE.test(text)) return 'Claude wants to save its plan. Allow it in Orca.'
  // both: the tool's name can be the last one's while another prompt shows
  return a.toolName === 'ExitPlanMode' && text.trim() === 'approve plan' ? 'The plan is ready. Read and approve it in Orca.' : text
}

/** The open dialog; null when Orca doesn't say what it asks. `since`: as reported. The id is of Orca's own text: another plan is another question. */
export function questionOf(a: PsAgent, since: number): { id: string; text: string } | null {
  const said = a.programStatus?.message
  const text = (a.programStatus?.kind === 'permission' ? said : a.toolInput || said) || ''
  return text ? { id: createHash('sha256').update(JSON.stringify([a.orcaSessionId, since, text])).digest('hex').slice(0, 32), text: asked(a, text) } : null
}

/** One question, which its numbers can answer. With several, `toolInput` has them all and the message only the first. */
export function isOneQuestion(a: PsAgent): boolean {
  if (stateOf(a) !== 'waiting' || a.programStatus?.kind !== 'question') return false
  const all = a.toolInput ?? ''
  const first = (a.programStatus.message ?? '').replace(/^answer: /, '')
  let same = 0
  while (same < all.length && all[same] === first[same]) same++
  return !(all.startsWith(', ', same) && first.startsWith(' (', same))
}

const OPTION = /^(\s*(?:❯\s*)?)(\d+)\.\s+(\S.*?)\s*$/
/**
 * The labels of the question's numbered options, read upwards from the last one, "Type something…", which Claude adds
 * itself. [] unless they are surely all there: then the person answers in Orca.
 */
export function optionsOn(screen: string[]): string[] {
  // several questions: a row of tabs that ends in Submit
  if (screen.some((l) => /\bSubmit\s*→?\s*$/.test(l))) return []
  const rows = screen.map((l) => OPTION.exec(l)).filter((m) => m !== null)
  const last = rows.map((m) => m[3].startsWith('Type something')).lastIndexOf(true)
  if (last < 0) return []
  const options: string[] = []
  for (let i = last - 1, n = Number(rows[last][2]) - 1; n > 0; i--) {
    if (i < 0) return []
    if (rows[i][1].length !== rows[last][1].length) continue // a number in a description
    if (Number(rows[i][2]) !== n--) return []
    options.unshift(rows[i][3])
  }
  return options.some((o) => /^(\[.?\]|[☐☑☒◯◉])/.test(o)) ? [] : options // boxes to tick: a number doesn't answer it
}

/** `last`: kept while Orca hasn't fetched the PR. */
export function prOf(p: PsPr | null, last: OrcaPr | null): OrcaPr | null {
  if (!p) return null
  const open = p.state === 'open' || p.state === 'draft'
  if (!open && p.state !== 'merged' && p.state !== 'closed') return last
  return { number: p.number, url: p.url ?? '', state: open ? 'open' : (p.state as 'merged' | 'closed'), checks: checksOf(p), ...(p.state === 'draft' && { draft: true as const }) }
}

function checksOf({ checksSummary: s, checksStatus }: PsPr): OrcaPr['checks'] {
  // Orca can leave the counts out
  if (!s) return ({ failure: 'failed', pending: 'running', success: 'passed' } as const)[checksStatus ?? ''] ?? 'none'
  return s.failed || s.cancelled ? 'failed' : s.pending ? 'running' : s.passed ? 'passed' : 'none'
}
