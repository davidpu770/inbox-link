// Orca's data as `orca worktree ps` and `orca terminal read --screen` gave it (Orca 1.4.315), with invented names and texts.
import type { Ps, PsAgent, PsWorktree } from './orca-cli'

export const T0 = Date.UTC(2026, 11, 22, 10)
export const at = (ms: number) => new Date(ms).toISOString()
export const TERM = 'term_0001'
export const WORKTREE = 'repo-1::/code/web/ai-fix-login-abc123'
/** The same workspace as the plugin API names it. */
export const WORKSPACE = 'identity:wt2:local:0001'

export const agent = (o: Partial<PsAgent> = {}): PsAgent => ({
  address: TERM, orcaSessionId: 'session-1', parentPaneKey: null, state: 'done', agentType: 'claude', toolName: null, toolInput: null,
  lastAssistantMessage: 'All done.', hasLivePty: true, mainAgent: { state: 'done', stateStartedAt: T0 }, stateStartedAt: T0, programStatus: { state: 'idle' }, ...o,
})
const main = (state: string, o: Partial<PsAgent['mainAgent']> = {}) => ({ state, stateStartedAt: T0, ...o })

export const working = agent({ state: 'working', mainAgent: main('working'), programStatus: { state: 'working' }, lastAssistantMessage: 'Looking at it.' })
export const idle = agent()
export const started = agent({ lastAssistantMessage: null })
export const asking = agent({
  state: 'waiting', mainAgent: main('waiting'), toolName: 'AskUserQuestion', toolInput: 'Which fruit?', lastAssistantMessage: null,
  programStatus: { state: 'blocked', kind: 'question', message: 'answer: Which fruit? (Apple · Pear)' },
})
export const askingTwo = agent({
  ...asking, toolInput: 'Color?, Sizes?', programStatus: { state: 'blocked', kind: 'question', message: 'answer: Color? (Red · Blue)' },
})
export const permission = agent({
  state: 'waiting', mainAgent: main('waiting'), toolName: 'Bash', toolInput: 'mkdir demo', lastAssistantMessage: null,
  programStatus: { state: 'blocked', kind: 'permission', message: 'approve Bash: mkdir demo' },
})
const PLANS = '/u/dana/Library/Application Support/orca/claude-profiles/00000000-0000-4000-8000-000000000001/profile/plans'
/** Plan mode, first dialog: Claude asks to write the file of its plan. */
export const planFile = agent({
  state: 'waiting', mainAgent: main('waiting'), toolName: 'Write', toolInput: `${PLANS}/fix-the-lo`, lastAssistantMessage: null,
  programStatus: { state: 'blocked', kind: 'permission', message: `approve Updated plan: ${PLANS}/fix-the-login-calm-fox.md` },
})
/** The second one: the plan waits for approval. */
export const planReady = agent({
  state: 'waiting', mainAgent: main('waiting'), toolName: 'ExitPlanMode', toolInput: null, lastAssistantMessage: null,
  programStatus: { state: 'blocked', kind: 'permission', message: 'approve plan' },
})
export const failed = agent({
  mainAgent: main('done', { outcome: 'failure', failure: { error: 'server_error', message: 'API Error: 500' } }), programStatus: { state: 'error', message: 'API Error: 500' },
})
export const interrupted = agent({ mainAgent: main('done', { outcome: 'cancellation' }), lastAssistantMessage: null })

const sum = (o: object) => ({ state: 'x', total: 2, passed: 0, failed: 0, cancelled: 0, pending: 0, neutral: 0, ...o })
export const pr = (state: string, checks: object | null = { passed: 2 }) => ({
  number: 7, state, title: 'Fix the login', url: 'https://github.com/acme/web/pull/7', checksStatus: 'success', ...(checks && { checksSummary: sum(checks) }),
})

export const worktree = (agents: PsAgent[], o: Partial<PsWorktree> = {}): PsWorktree => ({
  worktreeId: WORKTREE, identity: { key: 'wt2:local:0001' }, displayName: 'ai-fix-login-abc123', repoId: 'p1', repo: 'web', path: '/code/web/ai-fix-login-abc123', linkedPR: null, agents, ...o,
})
export const ps = (...worktrees: PsWorktree[]): Ps => ({ worktrees, truncated: false })

export const FRUIT_SCREEN = [
  '❯ Ask me which fruit I like.', '', '  Ask · Fruit', '', '  Which fruit?', '', '  ❯ 1. Apple', '       Pick Apple', '    2. Pear', '       Pick Pear', '    3. Type something else', '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
]
export const TWO_SCREEN = ['  Ask  Color   Sizes   Submit', '', '  Color?', '', '  ❯ 1. Red', '       Choose red', '    2. Blue', '       Choose blue', '    3. Type something else', '']
