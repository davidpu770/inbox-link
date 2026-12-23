import type { OrcaWorkerApi } from 'orca/worker'
import { Activity } from './activity'
import { Commands } from './commands'
import { isOwn, JobTracker, realClock } from './jobs'
import { appUrl, retryMs, sleep, startLink, type Link, type LinkState } from './link'
import { cliPath, orcaCli } from './orca-cli'
import { ORCA_PROTOCOL } from './protocol'

/** The manifest's version. */
const VERSION = '1.1.0'
/** Orca has no event for a new project. */
const PROJECTS_EVERY_MS = 60_000
/** The secret with the pasted keys (a JSON list, newest first) whose app isn't known yet; then a key is kept under its app's id. */
const WAITING = 'waiting-keys'
const MAX_WAITING = 5
/** Orca waits no longer for `deactivate`. */
const STOP_MS = 2000
/** In storage: the ids of the paired apps, since the secrets can't be listed. */
const APPS = 'apps'
const APP_NAME_CHARS = 40

const HOW_TO_PAIR = 'In your inbox app, open the settings of its Orca jobs and copy the pairing key. Then paste it in the Pairing key setting of this plugin.'
const WHY = {
  unreachable: "The inbox app isn't running at the plugin's address",
  refused: "The inbox app doesn't take the pairing key, or its Orca jobs are off",
  version: 'The inbox app and this plugin are of different versions: update the older one',
}

const OFF: LinkState = { connected: false, appName: null, why: null }

let stop: (() => Promise<void>) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const commands = new Commands(orca.storage, (line) => orca.log(line))
  let link: Link | null = null
  let state = OFF
  let sentProjects = ''
  const tracker = new JobTracker({
    host: orca.host,
    cli: orcaCli(cliPath(process.resourcesPath ?? '', process.platform)),
    store: orca.storage,
    log: (line) => orca.log(line),
    post: async (reports, o) => {
      if (!link) throw new Error('not connected')
      await link.postJobs(reports, o)
    },
    onPosted: () => activity.flush(),
  })
  const activity: Activity = new Activity({
    jobOf: (e) => tracker.jobOf(e),
    workingSince: (jobId) => tracker.workingSince(jobId),
    waits: (jobId) => tracker.waits(jobId),
    post: async (a) => {
      if (!link) throw new Error('not connected')
      await link.postActivity(a)
    },
    clock: realClock,
  })
  /** The connect that counts: a newer one, or the end, aborts it. */
  let attempt: AbortController | null = null
  let ended = false

  const show = (s: LinkState, tooltip: string) => {
    state = s
    const name = s.appName?.slice(0, APP_NAME_CHARS)
    orca.host
      .call('statusBar.update', { id: 'link', text: s.connected ? `● ${name} connected` : 'Not connected', tone: s.connected ? 'success' : 'neutral', tooltip })
      .catch(() => undefined) // an Orca without a status bar
  }

  /** One change of the keys at a time. */
  let keyWork: Promise<unknown> = Promise.resolve()
  const withKeys = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = keyWork.then(fn)
    keyWork = next.catch(() => undefined)
    return next
  }
  /** What can't be read counts as none: a key that is pasted again replaces it. */
  const waitingKeys = async (): Promise<string[]> => {
    const kept = (await orca.secrets.get(WAITING)) ?? '[]'
    try {
      const keys: unknown = JSON.parse(kept)
      return Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : []
    } catch {
      return []
    }
  }
  const appIds = async () => {
    const ids = await orca.storage.get(APPS)
    return Array.isArray(ids) ? ids.map(String) : []
  }

  /** Moves a pasted key out of the settings, which aren't encrypted. */
  const takePastedKey = async () => {
    const read = async () => String((await orca.settings.get('pairingKey')) ?? '').trim()
    const pasted = await read()
    if (!pasted) return
    if (!/^[\w-]{32,}$/.test(pasted)) return orca.log("the text in the Pairing key setting isn't a pairing key")
    const waiting = await waitingKeys()
    try {
      await orca.secrets.set(WAITING, JSON.stringify([pasted, ...waiting.filter((k) => k !== pasted)].slice(0, MAX_WAITING)))
    } catch (e) {
      if ((await orca.host.call('secrets.protection')).status !== 'unavailable') throw e // it may work the next time
      return orca.log('this computer has no encrypted storage for the pairing key, so it was not used')
    }
    if ((await read()) === pasted) await orca.settings.set('pairingKey', '') // else a newer one, taken next
  }

  /** `key` opened the app `id`: when it was waiting for its app, it replaces the app's earlier key. */
  const keepKey = async (id: string, key: string) => {
    const waiting = await waitingKeys()
    if (!waiting.includes(key)) return
    await orca.secrets.set(id, key)
    const ids = await appIds()
    if (!ids.includes(id)) await orca.storage.set(APPS, [...ids, id])
    const left = waiting.filter((k) => k !== key)
    await (left.length ? orca.secrets.set(WAITING, JSON.stringify(left)) : orca.secrets.delete(WAITING))
  }

  const sendProjects = async () => {
    const to = link
    if (!to || !state.connected) return
    const { projects, truncated } = await orca.host.call('project.list')
    const own = projects.filter(isOwn).map(({ id, name, path }) => ({ id, name, path }))
    const now = JSON.stringify(own)
    if (now === sentProjects) return
    if (truncated) orca.log(`Orca listed only the first ${projects.length} projects; the app gets no others`) // the call has no pages
    await to.postProjects(own)
    sentProjects = now
  }
  const tryProjects = () => sendProjects().catch(() => orca.log("could not send the list of projects; it's tried again in a minute"))

  /** Throws when Orca doesn't answer. `signal`: another connect took over. */
  const connect = async (signal: AbortSignal) => {
    await withKeys(takePastedKey)
    const url = appUrl(String((await orca.settings.get('address')) ?? ''))
    const tokens = await withKeys(async () => {
      const kept = await Promise.all((await appIds()).map((id) => orca.secrets.get(id)))
      return [...new Set([...(await waitingKeys()), ...kept.filter((k) => k !== null)])]
    })
    if (signal.aborted) return
    if (!url) return show(OFF, 'The address must be http://localhost or http://127.0.0.1, with a port')
    if (!tokens.length) return show(OFF, 'Not paired yet')
    link = startLink({
      url,
      tokens,
      fetch: globalThis.fetch,
      commands,
      handlers: {
        // Orca doesn't tell a plugin its version, only that of the plugin API
        hello: () => ({ protocol: ORCA_PROTOCOL, pluginVersion: VERSION, orcaVersion: `plugin API ${orca.api.major}.${orca.api.minor}`, platform: process.platform }),
        onHello: async (reply, key) => {
          sentProjects = ''
          activity.reset()
          void tracker.hello(reply) // first: from now on the link posts to this app, so the jobs must be its own
          await withKeys(() => keepKey(reply.app.id, key)).catch(() => orca.log('could not store the pairing key under its app; it still works'))
          await tryProjects()
        },
        run: (c) => tracker.run(c),
        onState: (s) => show(s, s.why ? WHY[s.why] : `Connected to ${url}`),
      },
    })
  }

  const disconnect = () => {
    attempt?.abort()
    link?.stop()
    link = null
  }
  /** Starts over; tries until Orca lets it read what it needs. There is never a second link: only the newest attempt makes one. */
  const reconnect = async () => {
    if (ended) return
    disconnect()
    const { signal } = (attempt = new AbortController())
    show(OFF, 'Connecting…')
    for (let failures = 0; !signal.aborted; failures++) {
      try {
        return await connect(signal)
      } catch {
        if (signal.aborted) return
        if (!failures) orca.log("could not read the plugin's settings and keys; trying again")
        show(OFF, "Orca didn't give the plugin its settings; trying again")
      }
      await sleep(retryMs(failures), signal)
    }
  }

  orca.commands.register('pair', () => {
    if (link && state.connected) return `Connected to ${state.appName}. To pair another app, paste its key in the Pairing key setting of this plugin.`
    void reconnect() // now, not at the next try
    return HOW_TO_PAIR
  })
  const changes = orca.settings.onDidChange(({ key }) => {
    if (key === 'address') void reconnect()
    // emptied by takePastedKey: nothing new
    if (key === 'pairingKey') void orca.settings.get(key).then((v) => v !== '', () => true).then((pasted) => (pasted ? reconnect() : undefined))
  })
  const events = [
    orca.events.on('agent.status.changed', (e) => tracker.onEvent(e)),
    orca.events.on('workspace.changed', (e) => tracker.onWorkspaceChanged(e)),
    orca.events.on('workspace.removed', (e) => tracker.onRemoved(e)),
  ]
  // Claude waits for this answer at every tool call: it is given at once and changes nothing. What the call is of comes after.
  // An Orca without hooks still has its jobs followed.
  const hook = orca.hooks?.on('agent.tool.before', (e, next) => {
    setTimeout(() => activity.onTool(e), 0)
    return next()
  })
  const timer = setInterval(tryProjects, PROJECTS_EVERY_MS)
  stop = async () => {
    ended = true
    clearInterval(timer)
    changes.dispose()
    hook?.dispose()
    activity.stop()
    for (const e of events) e.dispose()
    tracker.stop()
    commands.close()
    disconnect()
    const saved = new AbortController()
    void commands.saved().then(() => saved.abort())
    await sleep(STOP_MS, saved.signal) // a result not stored would leave its command's outcome unknown
  }
  void reconnect()
}

/** Orca awaits it before an update, a disable or a quit. */
export async function deactivate(): Promise<void> {
  const end = stop
  stop = null
  await end?.()
}
