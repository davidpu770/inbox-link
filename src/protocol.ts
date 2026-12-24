// The protocol types of the inbox app, copied verbatim: change them in the app first, then copy the block here.

// protocol:start
// The plugin keeps a verbatim copy of this block: keep it in one piece, with no imports.

/** 'gone' = the worktree was removed. */
export type OrcaAgentState = 'working' | 'waiting' | 'idle' | 'stopped' | 'gone';
/** draft: open, but it can't be merged yet. */
export interface OrcaPr { number: number; url: string; state: 'open' | 'merged' | 'closed'; checks: 'passed' | 'failed' | 'running' | 'none'; draft?: true }
/** options [] = answer only in Orca. */
export interface OrcaQuestion { id: string; text: string; options: string[] }
/** Orca's own count over the Claude sessions of the job's worktree. Not a cost. */
export interface OrcaUsage { messages: number; tokens: number }
/** live = Claude is running in the job's terminal. noAgent: the worktree has no Claude, not even an ended one, and the plugin never saw one there. */
export interface OrcaJobReport { jobId: string; agent: OrcaAgentState; live: boolean; since: string; message: string | null; question: OrcaQuestion | null; pr: OrcaPr | null; noAgent?: true; usage?: OrcaUsage }
/** What the agent of a working job is doing, for `POST activity`. `at`: when that tool call was about to run. */
export interface OrcaActivity { jobId: string; line: string; at: string }

export const ORCA_PROTOCOL = 1;
export interface OrcaHello { protocol: number; pluginVersion: string; orcaVersion: string; platform: string }
export interface OrcaTracked { jobId: string; workspaceId: string; terminalId: string | null }
export interface OrcaHelloReply { app: { id: string; name: string }; protocol: number; tracked: OrcaTracked[]; adopt: { jobId: string; worktree: string; project: string }[] }
export type OrcaCommand =
  | { id: string; kind: 'start'; jobId: string; projectId: string; name: string; mode: 'execute' | 'discuss'; prompt: string }
  | { id: string; kind: 'resume'; jobId: string; workspaceId: string; prompt: string }
  | { id: string; kind: 'reply'; jobId: string; text: string; since: string }
  | { id: string; kind: 'answer'; jobId: string; questionId: string; option: number } // 1-based
  | { id: string; kind: 'open'; jobId: string }
  | { id: string; kind: 'remove'; jobId: string; workspaceId: string; force: boolean; onlyIdle: { pr: number } | null } // deletes the worktree
  | { id: string; kind: 'track'; tracked: OrcaTracked[] }; // the full set
type WithoutId<C> = C extends unknown ? Omit<C, 'id'> : never; // member by member
export type OrcaCommandBody = WithoutId<OrcaCommand>;
export type OrcaResultBody =
  | { ok: true; workspaceId?: string; terminalId?: string | null; worktree?: string }
  | { ok: false; code: 'stale' | 'blocked' | 'not-found' | 'failed' | 'dirty' | 'busy'; error: string; workspaceId?: string; worktree?: string };
export interface OrcaProjectInfo { id: string; name: string; path: string }
// protocol:end
