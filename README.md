# Inbox Link

An Orca plugin that connects Orca to an inbox app on the same computer. A job you hand off in the app becomes a new
workspace in Orca with Claude working in it, and the app shows how it is going.

You can answer Claude from the app, and open a job in Orca from there. The plugin follows only the jobs the app names.

Since 1.2.0 the app can also have the worktree of a finished job removed. The plugin removes one only when the app asks,
never on its own.

## Pair it

1. Install the plugin in Orca's Settings → Plugins, and approve what it asks for.
2. In your inbox app, open the settings of its Orca jobs, turn them on and copy the pairing key.
3. In Orca's Settings, open this plugin and paste the key in **Pairing key**. The box empties: the key moved to encrypted
   storage.

The status bar then shows `● <app name> connected`. If it says `Not connected`, hover over it to see why, or press it to
try again. The app must be running, on the address in the plugin's settings (`http://localhost:9253` unless you change it).

You can pair more than one app: paste the key of each. The plugin talks to the one that is running at the address. To
disconnect, press Disconnect in the app, which cancels the key, or disable the plugin.

## Update it

In Settings → Plugins, or with `orca plugin update davidpu770.inbox-link`. Orca may ask you to approve the plugin
again, as version 1.1.0 needs two things more: the hook on tool calls and the list of past sessions. Both are explained
below.

## What it can access, and why

Orca shows these before you approve. The plugin runs its own code on your computer with your user account's access, as
every Orca plugin with a worker does.

| Permission | What for |
|---|---|
| Its own settings, secrets and storage | The address, the pairing keys (encrypted), the last 200 command ids with their results, so nothing runs twice, and the last report and Claude session id of each job it follows |
| Read projects and workspaces | The list of projects to choose from, and the state of the jobs the app started |
| Create workspaces | A new workspace for each job |
| Start agents | Claude in that workspace |
| Agent status | To know when a job is working, waiting or done |
| The list of past agent sessions | How many messages and tokens a job used. It asks only for the workspaces of the jobs it follows, and keeps nothing but the two sums |
| Open terminals and type in them | Starting Claude in plan mode, and sending it your replies |
| Open workspaces | "Open in Orca" in the app |

It also runs Orca's own command, to read the state of jobs, to type, and to remove a job's worktree.

## Removing a worktree

Only when the app asks, the plugin removes the worktree of a job, and its branch when Orca can tell that it was merged.

- A worktree with uncommitted or untracked files stays, unless the app asks to delete it anyway.
- Files that Git ignores, such as `.env`, don't count as unsaved: they are deleted with the worktree.
- When the app asks to remove it only if it is idle, its linked pull request must be the merged one the app names.
- It then also stays while an agent in it works or waits or changed its state in the last 24 hours, and while Orca can't
  tell about one of its terminals.
- The repository's own scripts for removing a worktree are not run.

## What leaves Orca

- It connects only to `localhost` or `127.0.0.1`: never to another computer.
- The app gets the names and folders of your Git projects on this computer, and reports about the jobs it started itself.
  Your other workspaces and sessions are not reported.
- While such a job works, the app gets a few words about the tool call its agent is making: `editing JobRow.tsx`,
  `running pnpm test`. They come from the tool's name and input, never from its output. A file is named without its
  folder. Of a command, only the first line is used, with folders left out and values that may be secrets replaced by
  `•••`: passwords, tokens, keys, assigned variables and any long run of letters and digits.
- It only watches tool calls (the `agent.tool.before` hook): every call goes on at once and as it was. It never refuses
  or changes one.
- It types into a terminal only when Orca shows, right before, that Claude is running in it. A tiny gap
  remains: if Claude exits in the moment between that look and the typing (about 0.3 s), the text goes to the shell in
  that terminal. The plugin then tells the app that it failed.
- Keys, prompts and messages are never written to the plugin's log.

## Development

```
orca plugin validate .
orca plugin test .
orca plugin types .
npx -p typescript tsc --noEmit
```

The type check needs Orca's typings, which are Orca's own and so are not part of this repository: `orca plugin types .`
writes them to `.orca/types/`, where `tsconfig.json` looks for them. Running the plugin, its tests and `validate` need
none of this.

`src/protocol.ts` is a copy of the app's side of the protocol. `src/fixtures.ts` shows the data of Orca's own command, which
the plugin runs to read the state of jobs and to type.

## Licence

MIT: see [LICENSE](LICENSE).
