import { execFile } from 'node:child_process'

const TIMEOUT_MS = 20_000
/** Removing stops the worktree's terminals and deletes its files. */
const REMOVE_TIMEOUT_MS = 120_000
/** Orca's words for unsaved files; it adds to them for submodules. */
const UNSAVED = 'Worktree has uncommitted or untracked changes'
/**
 * Unsaved files as Orca really answers them: `git status --porcelain` after the path, its first line trimmed. So one
 * letter and one space is a trimmed line; not A, as an English sentence can start so.
 */
const UNSAVED_ENTRY = /^(\?\?|[MTADRCU]{2}|[MTADRCU] |[MTDRC]) /
const MAX_OUTPUT = 64 * 1024 * 1024
const PS_LIMIT = 500
/** Windows takes 32,767 characters for a whole command line; the rest is for the path and the other arguments. The app cuts its prompts to fit (HANDOFF_TYPED_MAX). */
const WINDOWS_TEXT_CHARS = 30_000
/** Elsewhere, in bytes. Linux takes 128 KB per argument. */
const TEXT_BYTES = 100_000
/** Under Orca's resources folder. Windows: Orca's docs name orca.exe for message text, never the .cmd file; not checked on a real PC yet. */
const CLI = { win32: '\\bin\\orca.exe', other: '/bin/orca' }

/** Orca did nothing. Any other error of a call that acts means: it may have. `unclear`: Orca said only that it failed. */
export class NotDone extends Error {
  readonly unclear: boolean
  constructor(message: string, unclear = false) {
    super(message)
    this.unclear = unclear
  }
}

export interface PsAgent {
  /** The terminal's id. A running agent can be without one, and it may be another after a restart of Orca. */
  address?: string
  orcaSessionId?: string
  /** Set for an agent another one started. */
  parentPaneKey?: string | null
  state: 'working' | 'waiting' | 'blocked' | 'done'
  agentType: string
  toolName?: string | null
  toolInput?: string | null
  /** What it was last asked, on one line and cut to 200 characters; '' before its first prompt. */
  prompt?: string
  lastAssistantMessage?: string | null
  hasLivePty?: boolean
  mainAgent?: { state: string; stateStartedAt: number; outcome?: string; failure?: { error?: string; message?: string } }
  stateStartedAt: number
  programStatus?: { state: string; kind?: string; message?: string } | null
}
/** With `state: 'unknown'` only the number is there. */
export interface PsPr {
  number: number
  state: string
  url?: string
  checksStatus?: string
  checksSummary?: { passed: number; failed: number; cancelled: number; pending: number }
}
export interface PsWorktree {
  worktreeId: string
  identity?: { key?: string }
  displayName: string
  /** The project's id. */
  repoId?: string
  /** The project's name. */
  repo: string
  path: string
  linkedPR: PsPr | null
  /** The terminals in which something runs, a shell too. */
  liveTerminalCount?: number
  /** Those of which Orca can't tell. */
  unverifiableTerminalCount?: number
  agents: PsAgent[]
}
/** `truncated`: a missing row says nothing. */
export interface Ps { worktrees: PsWorktree[]; truncated: boolean }
/** 'shell': no agent was there, so the text ran as a command. */
export type Sent = 'ok' | 'blocked' | 'shell'

export interface OrcaCli {
  /** Every workspace with its agents. Rejects with NotDone. */
  ps(): Promise<Ps>
  /** Whether `send` can take the text. */
  fits(text: string): boolean
  /** Types `text`, once. Rejects with NotDone when nothing was typed. Only right after `ps` showed an agent there. */
  send(terminalId: string, text: string, enter: boolean): Promise<Sent>
  /** The lines the terminal draws now, [] when Orca can't tell. Rejects with NotDone. */
  screen(terminalId: string): Promise<string[]>
  /** Removes the worktree, and its branch when Orca proves it merged. 'dirty': it has unsaved files and `force` is off. 'gone': Orca doesn't have it any more. Rejects with NotDone when the command didn't start, else it may have removed it. */
  remove(worktreeId: string, force: boolean): Promise<'ok' | 'dirty' | 'gone' | { refused: string }>
}

export type Exec = (file: string, args: string[], timeoutMs?: number) => Promise<{ stdout: string; error: (Error & { code?: unknown; syscall?: string }) | null }>

/** The `orca` command inside the running app: it isn't on a worker's PATH. */
export const cliPath = (resourcesPath: string, platform: string): string => resourcesPath + (platform === 'win32' ? CLI.win32 : CLI.other)

/** No shell: each argument arrives as it is. */
export const run: Exec = (file, args, timeoutMs = TIMEOUT_MS) =>
  new Promise((resolve, reject) => {
    try {
      execFile(file, args, { shell: false, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, windowsHide: true }, (error, stdout) => resolve({ stdout, error }))
    } catch {
      reject(new NotDone("Orca's command can't take this text")) // such as one with a NUL
    }
  })

/** The most a text can take on a Windows command line: a quote, and a backslash before one, is escaped with a backslash. */
const quotedLength = (text: string) => text.length + (text.match(/["\\]/g)?.length ?? 0)

export function orcaCli(file: string, exec: Exec = run, platform: string = process.platform): OrcaCli {
  /** The result, or the error Orca answered with. The thrown errors never hold a text that was sent. */
  const call = async (args: string[], timeoutMs?: number): Promise<{ result?: any; error?: { code?: string; message?: string; data?: { effectsApplied?: boolean } } }> => {
    const { stdout, error } = await exec(file, args, timeoutMs)
    if (error?.syscall?.startsWith('spawn')) throw new NotDone("Orca's command didn't start")
    try {
      const r = JSON.parse(stdout)
      if (r?.ok === true && r.result) return { result: r.result }
      if (r?.ok === false && r.error) return { error: r.error }
    } catch {
      // no answer
    }
    throw new Error("Orca's command gave no answer")
  }
  const read = async (args: string[]): Promise<any> => {
    const { result } = await call(args).catch(() => ({ result: null }))
    if (!result) throw new NotDone("Orca didn't answer")
    return result
  }

  return {
    async ps() {
      const { worktrees, truncated, totalCount } = await read(['worktree', 'ps', '--limit', String(PS_LIMIT), '--json'])
      if (!Array.isArray(worktrees)) throw new NotDone("Orca didn't answer")
      return { worktrees, truncated: truncated === true || totalCount > worktrees.length }
    },
    fits: (text) => (platform === 'win32' ? quotedLength(text) <= WINDOWS_TEXT_CHARS : new TextEncoder().encode(text).length <= TEXT_BYTES),
    async send(terminalId, text, enter) {
      // `--text=`: a text that starts with -- stays a text
      const { result, error } = await call(['terminal', 'send', '--terminal', terminalId, `--text=${text}`, ...(enter ? ['--enter'] : []), '--json'])
      if (error?.code === 'agent_prompt_blocked') return 'blocked'
      if (error?.data?.effectsApplied === false || result?.send?.accepted === false) throw new NotDone("Orca didn't type it")
      if (result?.send?.accepted !== true) throw new Error("Orca didn't say whether it typed the text")
      return result.send.prompt?.provider === 'unsupported' ? 'shell' : 'ok'
    },
    async screen(terminalId) {
      const { terminal } = await read(['terminal', 'read', '--terminal', terminalId, '--screen', '--json'])
      const drawn = terminal?.source === undefined || terminal.source === 'screen'
      return drawn && Array.isArray(terminal?.tail) ? terminal.tail : []
    },
    async remove(worktreeId, force) {
      // never --run-hooks: the repo's own script would run
      const { result, error } = await call(['worktree', 'rm', '--worktree', `id:${worktreeId}`, '--delete-branch', ...(force ? ['--force'] : []), '--json'], REMOVE_TIMEOUT_MS)
      if (error) {
        if (error.code === 'selector_not_found') return 'gone'
        const message = String(error.message ?? error.code)
        // the path can hold '. ' too, so it is cut by the id's own; else up to the first one
        const own = `Failed to delete worktree at ${worktreeId.slice(worktreeId.indexOf('::') + 2)}. `
        const detail = message.startsWith(own) ? message.slice(own.length) : message.replace(/^Failed to delete worktree at .*?\. /, '')
        const unsaved = message.includes(UNSAVED) || (detail !== message && UNSAVED_ENTRY.test(detail))
        if (!unsaved) return { refused: detail.split('\n')[0] }
        // forced already: 'dirty' would have the app offer to force again
        return force ? { refused: 'Orca refused, naming uncommitted or untracked files' } : 'dirty'
      }
      // removing: Orca answers first when the caller is inside the worktree
      if (result.removed === true || result.removing === true) return 'ok'
      throw new Error("Orca didn't say whether it removed the worktree")
    },
  }
}
