import { atom, update } from 'claude-code'
import type { EngineInterface, HookFailure, Register, Timer } from 'claude-code'

import { assess, bandItems, modelNote, signature } from './assess'
import type { Assessment } from './assess'
import type { BandItem } from '../types'
import { registerBand } from './band'
import { readConfig } from './config'
import type { Config } from './config'
import { decide } from './notify'
import type { Told } from './notify'
import { LOAD_WINDOW_MS, MIN_INTERVAL_SECONDS, resolveDiskPaths, toPlatform } from './platform'
import type { Platform } from './platform'
import { guard } from './protect'
import { takeSample } from './sample'
import { smoothLoad } from './smooth'
import { recoverySamples, stabilise } from './stabilise'
import type { Stable } from './stabilise'

const MAIN_LOOP = 'main'

/** The band's items; band.tsx draws them from the same key. */
const bandAtom = atom({ plugin: 'backpressure', key: 'band' } as const, [] as BandItem[])
const MS_PER_SECOND = 1000

/** Per-session working state; a reload starts it over, which at most re-sends one note. */
type Monitor = {
  config: Config
  /** Resolved at session start, when `$.session.info()` can be asked. */
  platform: Platform
  diskPaths: readonly string[]
  intervalMs: number
  /** The averaged load where the platform gives an instantaneous reading. */
  smoothedLoad: number | null
  stable: Stable | null
  lastErrors: string
  told: Map<string, Told>
  timer: Timer | null
  isSampling: boolean
  /** The band's items as last written, serialised; '' before the first write. */
  lastBand: string
}

const latest = (m: Monitor): Assessment | null => m.stable?.assessment ?? null

async function refresh($: EngineInterface, m: Monitor): Promise<void> {
  const raw = await takeSample($, m.platform, m.diskPaths)
  // The kernel's 1-minute average, where there is one, seeds the average, so a session does not start on one noisy reading.
  // A sample without an instantaneous reading falls back to that average but keeps the running one for the next.
  if (raw.instantLoad !== null) {
    m.smoothedLoad = smoothLoad(m.smoothedLoad ?? raw.load1, raw.instantLoad, m.intervalMs, LOAD_WINDOW_MS[m.platform])
  }
  const sample = raw.instantLoad === null || m.smoothedLoad === null ? raw : { ...raw, load1: m.smoothedLoad }
  const errors = sample.errors.join('; ')
  if (errors !== m.lastErrors && errors !== '') $.ui.log(`backpressure: some sensors unavailable: ${errors}`)
  m.lastErrors = errors

  const previous = latest(m)
  m.stable = stabilise(m.stable, assess(sample, m.config.thresholds), recoverySamples(m.intervalMs))
  const current = m.stable.assessment
  const items = bandItems(current)
  const key = JSON.stringify(items)
  if (key !== m.lastBand) await update($, bandAtom, () => items)
  m.lastBand = key
  if (current.level === 'crit' && previous?.level !== 'crit') $.ui.toast(`backpressure: ${current.summary}`)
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

async function noteFor($: EngineInterface, m: Monitor, loop: string): Promise<string | null> {
  const current = latest(m)
  if (current === null) return null
  const now = await $.clock.now()
  const d = decide(m.told.get(loop), { signature: signature(current), level: current.level }, now, m.config.remindMs)
  if (d.told === undefined) m.told.delete(loop)
  else m.told.set(loop, d.told)
  return d.send ? modelNote(current) : null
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
async function safeNoteFor($: EngineInterface, m: Monitor, loop: string, event: string): Promise<string | null> {
  try {
    return await noteFor($, m, loop)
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
    lastErrors: '',
    told: new Map(),
    timer: null,
    isSampling: false,
    lastBand: '',
  }

  on('session.start', async ($, e, next) => {
    for (const warning of m.config.warnings) $.ui.log(`backpressure: config: ${warning}`)
    // The band replaced the plain status line; clear one an earlier version pinned.
    $.ui.status(undefined)
    await resolvePlatform($, m)
    // Not awaited: a hung df must not hold up the session's start.
    void refreshLogged($, m)
    m.timer?.cancel()
    m.timer = $.clock.every(m.intervalMs, () => {
      void refreshLogged($, m)
    })
    return next(e)
  })

  on('session.end', ($, e, next) => {
    if (e.reason === 'clear') m.told.delete(MAIN_LOOP)
    return next(e)
  })

  // A compaction summarises earlier notes away, so that loop is told the current state again.
  // A precompute installs nothing and a skipped compaction keeps the conversation as it was.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.trigger !== 'precompute' && result.skip === undefined) m.told.delete(e.agentId ?? MAIN_LOOP)
    return result
  }).catch(($, e, next) => {
    logFailure($, 'session.compact', next.error, next.called)
    return next(e)
  })

  // A finished subagent no longer needs its record; a resumed one is told afresh.
  on('agent.report', ($, e, next) => {
    m.told.delete(e.agentId)
    return next(e)
  }).catch(($, e, next) => {
    logFailure($, 'agent.report', next.error, next.called)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const note = await safeNoteFor($, m, MAIN_LOOP, 'prompt.submit')
    return note === null ? next(e) : next({ ...e, context: [...(e.context ?? []), note] })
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
    const result = await next(e)
    if (result.deny !== undefined) return result
    const note = await safeNoteFor($, m, e.agentId ?? MAIN_LOOP, 'tool.call')
    return note === null ? result : { ...result, context: [...(result.context ?? []), note] }
  }).catch(($, e, next) => {
    logFailure($, 'tool.call', next.error, next.called)
    return next(e)
  })
}
