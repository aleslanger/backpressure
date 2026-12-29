import { atom, update } from 'claude-code'
import type { EngineInterface, HookFailure, Register, Timer } from 'claude-code'

import { assess, bandItems, fromFindings, modelNote, pressureLevels, signature } from './assess'
import type { Assessment, Finding, Level } from './assess'
import type { BandItem } from '../types'
import { registerBand } from './band'
import { readConfig } from './config'
import type { Config } from './config'
import { UNHEARD } from './heard'
import type { Heard } from './heard'
import { emptyKept, ensureCurrent, forget, hear, heardBy, invalidate, keep, startOver } from './kept'
import type { Kept } from './kept'
import { decide, reachesModel } from './notify'
import type { State } from './notify'
import { NO_OOM, observeOom, oomFinding, oomNews } from './oom'
import type { OomWatch } from './oom'
import { LOAD_WINDOW_MS, MIN_INTERVAL_SECONDS, resolveDiskPaths, toPlatform } from './platform'
import type { Platform } from './platform'
import { guard } from './protect'
import { takeSample } from './sample'
import { readOomKills } from './sample-linux'
import { smoothLoad } from './smooth'
import { recoverySamples, stabilise } from './stabilise'
import type { Stable } from './stabilise'

const MAIN_LOOP = 'main'

/** The band's items; band.tsx draws them from the same key. */
const bandAtom = atom({ plugin: 'backpressure', key: 'band' } as const, [] as BandItem[])
const MS_PER_SECOND = 1000
/** How many Agent calls that start a remote agent are remembered until their spawn is seen. */
const MAX_REMOTE_SPAWNS = 50

/**
 * Per-session working state; a reload starts it over, but for what each loop has heard,
 * which is kept with the conversation (`kept`).
 */
type Monitor = {
  config: Config
  /** Resolved at session start, when `$.session.info()` can be asked. */
  platform: Platform
  diskPaths: readonly string[]
  intervalMs: number
  /** The averaged load where the platform gives an instantaneous reading. */
  smoothedLoad: number | null
  stable: Stable | null
  /** Out-of-memory kills as last counted; held apart from `stable`, which knows levels, not events. */
  oom: OomWatch
  lastErrors: string
  /** What each loop has heard, by loop (`main`, or an agent's id). */
  kept: Kept
  /** The Agent calls that start their agent remotely, by tool-use id, until the spawn is seen. */
  remoteSpawns: Set<string>
  timer: Timer | null
  isSampling: boolean
  /** The band's items as last written, serialised; '' before the first write. */
  lastBand: string
  /** The overall level as last shown, so a turn to critical toasts once whoever sees it first. */
  shownLevel: Level | null
}

const withKill = (a: Assessment, kill: Finding | null): Assessment => (kill === null ? a : fromFindings([...a.findings, kill]))

/** Shows the current state, a recent out-of-memory kill included: the band where its items changed, a toast on a turn to critical. */
async function publish($: EngineInterface, m: Monitor, now: number): Promise<void> {
  if (m.stable === null) return
  const shown = withKill(m.stable.assessment, oomFinding(m.oom, now))
  // Settled before the write is awaited: the sampler and a tool call can both be here, and only one may toast.
  if (shown.level === 'crit' && m.shownLevel !== 'crit') $.ui.toast(`backpressure: ${shown.summary}`)
  m.shownLevel = shown.level
  const items = bandItems(shown)
  const key = JSON.stringify(items)
  if (key !== m.lastBand) await update($, bandAtom, () => items)
  m.lastBand = key
}

async function refresh($: EngineInterface, m: Monitor): Promise<void> {
  const raw = await takeSample($, m.platform, m.diskPaths)
  const now = await $.clock.now()
  if (raw.oomKills !== null) m.oom = observeOom(m.oom, raw.oomKills, now)
  // The kernel's 1-minute average, where there is one, seeds the average, so a session does not start on one noisy reading.
  // A sample without an instantaneous reading falls back to that average but keeps the running one for the next.
  if (raw.instantLoad !== null) {
    m.smoothedLoad = smoothLoad(m.smoothedLoad ?? raw.load1, raw.instantLoad, m.intervalMs, LOAD_WINDOW_MS[m.platform])
  }
  const sample = raw.instantLoad === null || m.smoothedLoad === null ? raw : { ...raw, load1: m.smoothedLoad }
  const errors = sample.errors.join('; ')
  if (errors !== m.lastErrors && errors !== '') $.ui.log(`backpressure: some sensors unavailable: ${errors}`)
  m.lastErrors = errors

  m.stable = stabilise(m.stable, assess(sample, m.config.thresholds), recoverySamples(m.intervalMs))
  await publish($, m, now)
}

/**
 * The kill count, read between samples and folded in; a rise is shown at once. A command the
 * kernel killed for memory returns before the next sample, and the agent's next move is to run
 * it again: so the count is read around each command, and a rise goes out with its result.
 * Null where the count cannot be read, which is the periodic sample's to report.
 */
async function readKills($: EngineInterface, m: Monitor): Promise<number | null> {
  const read = await readOomKills($)
  if (read.value === null) return null
  const now = await $.clock.now()
  const before = m.oom
  m.oom = observeOom(before, read.value, now)
  if (before.count === null || read.value <= before.count) return read.value
  try {
    await publish($, m, now)
  } catch (err) {
    // The kill is counted all the same, so its note still goes out; the next sample shows it.
    $.ui.log(`backpressure: tool.call: showing a kill failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  return read.value
}

/** One sample at a time: a tick that finds the previous one still running is skipped. */
async function refreshLogged($: EngineInterface, m: Monitor): Promise<void> {
  if (m.isSampling) return
  m.isSampling = true
  try {
    await refresh($, m)
  } catch (err) {
    $.ui.log(`backpressure: sampling failed: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    m.isSampling = false
  }
}

const stateOf = (a: Assessment): State => ({ signature: signature(a), level: a.level, levels: pressureLevels(a) })

/** A note a loop is due, and what the loop has heard once it has read it. */
type Due = { note: string; heard: Heard }

/**
 * The note due to a loop that has heard `before`, or null. The sensors' state is told as it
 * changes (`decide`); a kill is told once on top of it and is no part of that state, so its
 * passing sends nothing. `killedDuringCommand` counts the kills made while the command now
 * returning to the loop ran.
 */
const dueNote = (m: Monitor, before: Heard, now: number, killedDuringCommand = 0): Due | null => {
  if (m.stable === null) return null
  const state = m.stable.assessment
  const d = decide(before.told, stateOf(state), now, m.config.remindMs, before.isStale)
  const kill = oomNews(m.oom, before.killCount, killedDuringCommand, now)
  if (!d.send && kill === null) return null
  const current = withKill(state, kill)
  return {
    note: modelNote(current, before.told?.levels, before.isStale),
    heard: {
      told: d.told,
      killCount: kill !== null && m.oom.count !== null ? m.oom.count : before.killCount,
      isWarned: before.isWarned || current.level !== 'ok',
      isStale: false,
    },
  }
}

/** A note for a loop, already counted as heard; `undo` takes that back for a note that did not arrive. */
type Telling = { note: string; undo: () => void }

async function tell($: EngineInterface, m: Monitor, loop: string, killedDuringCommand = 0): Promise<Telling | null> {
  const now = await $.clock.now()
  if (m.stable === null) return null
  await ensureCurrent($, m.kept)
  // No await from here to the record: tool calls of one loop can return together, and one of them carries the note.
  const before = heardBy(m.kept, loop)
  const due = dueNote(m, before, now, killedDuringCommand)
  if (due === null) return null
  hear(m.kept, loop, due.heard, MAIN_LOOP)
  return {
    note: due.note,
    undo: () => {
      // Only while nothing else has happened to the loop since: a later note or a compaction stands.
      if (m.kept.loops.get(loop) === due.heard) hear(m.kept, loop, before, MAIN_LOOP)
    },
  }
}

/** Notes the Agent call as one that starts its agent remotely; the oldest gives way past the cap. */
function noteRemoteSpawn(m: Monitor, toolUseId: string): void {
  m.remoteSpawns.add(toolUseId)
  if (m.remoteSpawns.size <= MAX_REMOTE_SPAWNS) return
  const [oldest] = m.remoteSpawns
  if (oldest !== undefined) m.remoteSpawns.delete(oldest)
}

async function readPlatform($: EngineInterface): Promise<Platform> {
  try {
    return toPlatform((await $.session.info()).platform)
  } catch (err) {
    $.ui.log(`backpressure: platform unknown, using Linux sensors: ${err instanceof Error ? err.message : String(err)}`)
    return 'linux'
  }
}

/** Fixes what depends on the platform: the sampler, the default disks, the interval floor. */
async function resolvePlatform($: EngineInterface, m: Monitor): Promise<void> {
  m.platform = await readPlatform($)
  const disks = resolveDiskPaths(m.config.diskPathsText, m.platform)
  m.diskPaths = disks.paths
  if (disks.warning !== null) $.ui.log(`backpressure: config: ${disks.warning}`)
  m.intervalMs = Math.max(m.config.intervalMs, MIN_INTERVAL_SECONDS[m.platform] * MS_PER_SECOND)
}

/** The note for a loop, or null; a failure of backpressure's own work is logged and adds nothing. */
async function safeTell($: EngineInterface, m: Monitor, loop: string, event: string, killedDuringCommand = 0): Promise<Telling | null> {
  try {
    return await tell($, m, loop, killedDuringCommand)
  } catch (err) {
    $.ui.log(`backpressure: ${event}: note failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/**
 * The hooks catch their own errors, so a thrown failure after `next` was called came
 * from beneath (the tool or another plugin) and is not backpressure's to report. A timeout,
 * or a failure before `next`, is.
 */
function logFailure($: EngineInterface, event: string, error: HookFailure, isNextCalled: boolean): void {
  if (isNextCalled && error.kind === 'throw') return
  $.ui.log(`backpressure: ${event} hook failed (${error.kind}): ${error.message ?? 'no message'}`)
}

export const register: Register = (on, options) => {
  registerBand(on)

  const m: Monitor = {
    config: readConfig(options),
    platform: 'linux',
    diskPaths: [],
    intervalMs: 0,
    smoothedLoad: null,
    stable: null,
    oom: NO_OOM,
    lastErrors: '',
    kept: emptyKept(),
    remoteSpawns: new Set(),
    timer: null,
    isSampling: false,
    lastBand: '',
    shownLevel: null,
  }

  on('session.start', async ($, e, next) => {
    for (const warning of m.config.warnings) $.ui.log(`backpressure: config: ${warning}`)
    // The band replaced the plain status line; clear one an earlier version pinned.
    $.ui.status(undefined)
    // A resumed or forked conversation brings its record of what its loops have heard.
    invalidate(m.kept, 'start')
    await resolvePlatform($, m)
    // Not awaited: a hung df must not hold up the session's start.
    void refreshLogged($, m)
    m.timer?.cancel()
    m.timer = $.clock.every(m.intervalMs, () => {
      void refreshLogged($, m)
    })
    return next(e)
  })

  // The process goes on under another session id. After a `/clear` the main loop holds no
  // note; after a resume the conversation that takes over has a record of its own.
  on('session.end', ($, e, next) => {
    if (e.reason === 'clear') startOver(m.kept, MAIN_LOOP)
    if (e.reason === 'resume') invalidate(m.kept, 'switch')
    return next(e)
  })

  // A rewind puts back the conversation as it stood, and the engine the record of then.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.skip === undefined && e.id !== undefined && e.messages !== undefined) invalidate(m.kept, 'switch')
    return result
  }).catch(($, e, next) => {
    logFailure($, 'session.load', next.error, next.called)
    return next(e)
  })

  // A compaction summarises earlier notes away, so that loop is told the current state again:
  // pressure as if for the first time, and a calm machine too if the loop was ever warned.
  // A precompute installs nothing and a skipped compaction keeps the conversation as it was.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.trigger === 'precompute' || result.skip !== undefined) return result
    const loop = e.agentId ?? MAIN_LOOP
    await ensureCurrent($, m.kept)
    const heard = heardBy(m.kept, loop)
    hear(m.kept, loop, { ...heard, told: undefined, isStale: heard.isWarned }, MAIN_LOOP)
    await keep($, m.kept)
    return result
  }).catch(($, e, next) => {
    logFailure($, 'session.compact', next.error, next.called)
    return next(e)
  })

  // A finished subagent can be resumed with its transcript, long after: one that was warned
  // is then told the current state afresh, calm or not. One that never was needs no record.
  on('agent.report', async ($, e, next) => {
    await ensureCurrent($, m.kept)
    const heard = heardBy(m.kept, e.agentId)
    if (heard.isWarned) hear(m.kept, e.agentId, { ...heard, told: undefined, isStale: true }, MAIN_LOOP)
    else forget(m.kept, e.agentId)
    await keep($, m.kept)
    return next(e)
  }).catch(($, e, next) => {
    logFailure($, 'agent.report', next.error, next.called)
    return next(e)
  })

  // A new agent reads the pressure with its task, so its first command is not run blind:
  // a tool result would tell it one command too late. A resumed run's prompt cannot be
  // changed, so that agent is told with its first tool result, like any loop. So is a
  // workflow's agent, a second time: a run can keep its script's prompts from hooks, and
  // then the rewrite is not applied and nothing says so. An agent that runs remotely is
  // on another machine, and this one's pressure is not its to mind. A fork starts with its
  // parent's conversation, so it has heard what the parent has and reads only what is new.
  on('agent.spawn', async ($, e, next) => {
    if (m.remoteSpawns.delete(e.tool_use_id)) return next(e)
    if (e.resume !== undefined) return next(e)
    const now = await $.clock.now()
    await ensureCurrent($, m.kept)
    const before = e.fork ? heardBy(m.kept, e.parentAgentId ?? MAIN_LOOP) : UNHEARD
    const due = dueNote(m, before, now)
    const result = await next(due === null ? e : { ...e, prompt: `${e.prompt}\n\n${due.note}` })
    if (result.agentId === undefined || e.workflow !== undefined) return result
    const heard = due?.heard ?? before
    if (heard !== UNHEARD) hear(m.kept, result.agentId, heard, MAIN_LOOP)
    await keep($, m.kept)
    return result
  }).catch(($, e, next) => {
    logFailure($, 'agent.spawn', next.error, next.called)
    return next(e)
  })

  // The loop counts as told once the prompt is in with the note beside it: a prompt that a
  // hook beneath dropped, or let in without the note, told it nothing.
  on('prompt.submit', async ($, e, next) => {
    const telling = await safeTell($, m, MAIN_LOOP, 'prompt.submit')
    if (telling === null) return next(e)
    try {
      const result = await next({ ...e, context: [...(e.context ?? []), telling.note] })
      if (result.context?.includes(telling.note) !== true) telling.undo()
      return result
    } catch (err) {
      telling.undo()
      throw err
    } finally {
      await keep($, m.kept)
    }
  }).catch(($, e, next) => {
    logFailure($, 'prompt.submit', next.error, next.called)
    return next(e)
  })

  // A failure here must never change the tool's outcome: .catch replays what next settled.
  // Fires for tool calls in the main loop and in every subagent (e.agentId names the loop).
  on('tool.call', async ($, e, next) => {
    if (options.protectionMode === true && m.platform === 'linux' && e.tool === 'Bash') {
      const deny = guard(e.command)
      if (deny !== null) return { deny }
    }
    // Ahead of the return below: a plugin can start a remote agent with a call of its own.
    if (e.tool === 'Agent' && e.isolation === 'remote') noteRemoteSpawn(m, e.tool_use_id)
    // Another plugin's own call: its result goes back to that plugin, and no model reads a note on it.
    if (!reachesModel(next.origin, e.agentId)) return next(e)
    const isKillWatched = m.platform === 'linux' && e.tool === 'Bash'
    const killsBefore = isKillWatched ? await readKills($, m) : null
    const result = await next(e)
    if (result.deny !== undefined) return result
    const killsAfter = isKillWatched ? await readKills($, m) : null
    const killed = killsBefore === null || killsAfter === null ? 0 : Math.max(0, killsAfter - killsBefore)
    const telling = await safeTell($, m, e.agentId ?? MAIN_LOOP, 'tool.call', killed)
    if (telling === null) return result
    await keep($, m.kept)
    return { ...result, context: [...(result.context ?? []), telling.note] }
  }).catch(($, e, next) => {
    logFailure($, 'tool.call', next.error, next.called)
    return next(e)
  })
}
