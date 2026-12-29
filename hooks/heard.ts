// Pure: what each loop has been told, and the form of that record in $.state, where it is
// kept with the conversation. A resume, a rewind or a plugin reload brings the record back,
// so a loop is neither told twice nor left holding a warning that has ended.

import { signatureOf } from './assess'
import type { Level, ToldLevels } from './assess'
import type { Told } from './notify'
import type { HeardLevel, HeardLoop, HeardRecord } from '../types'

/** What one loop has been told. */
export type Heard = {
  /** The pressure it was last told and may still hold; none while its last word was a calm machine. */
  told: Told | undefined
  /** The kernel's kill count when it was last told a kill. Not kept: the count starts over at boot. */
  killCount: number | undefined
  /** It was sent a pressure note in this conversation: only then can it hold a stale one. */
  isWarned: boolean
  /** Warned and compacted since its last note: told the current state next, calm or not. */
  isStale: boolean
}

export const UNHEARD: Heard = { told: undefined, killCount: undefined, isWarned: false, isStale: false }

/** A loop whose entry gave way to others: it may hold a warning, so it is told the current state next, calm or not. */
export const CROWDED_OUT: Heard = { ...UNHEARD, isWarned: true, isStale: true }

/** A workflow's agents and teammates are never reported as done, so their entries would only add up. */
export const MAX_LOOPS = 200

const isBlank = (h: Heard): boolean => h.told === undefined && h.killCount === undefined && !h.isWarned && !h.isStale

/**
 * Sets what `loop` has heard, in place. A loop with nothing left to remember is dropped. Past
 * MAX_LOOPS the other loop that heard something longest ago gives way, never `keep`, and is returned.
 */
export function remember(loops: Map<string, Heard>, loop: string, heard: Heard, keep: string): string | null {
  // Deleted first, so that the map's order is that of the last change.
  loops.delete(loop)
  if (isBlank(heard)) return null
  loops.set(loop, heard)
  if (loops.size <= MAX_LOOPS) return null
  const oldest = [...loops.keys()].find(other => other !== keep && other !== loop)
  if (oldest === undefined) return null
  loops.delete(oldest)
  return oldest
}

const isHeardLevel = (level: unknown): level is HeardLevel => level === 'warn' || level === 'crit'

const toHeardLoop = (h: Heard): HeardLoop => ({
  levels: h.told === undefined ? null : Object.fromEntries([...h.told.levels].filter((pair): pair is [string, HeardLevel] => isHeardLevel(pair[1]))),
  at: h.told?.at ?? 0,
  isWarned: h.isWarned,
  isStale: h.isStale,
})

/** The record as $.state keeps it: every loop with something to bring back, under the conversation's id. */
export const toRecord = (sessionId: string, loops: ReadonlyMap<string, Heard>): HeardRecord => ({
  sessionId,
  loops: Object.fromEntries([...loops].filter(([, h]) => !isBlank({ ...h, killCount: undefined })).map(([loop, h]) => [loop, toHeardLoop(h)])),
})

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const worstOf = (levels: ToldLevels): Level => ([...levels.values()].includes('crit') ? 'crit' : 'warn')

const toTold = (levels: Record<string, unknown>, at: number): Told | null => {
  const pairs = Object.entries(levels)
  if (pairs.length === 0 || !pairs.every((pair): pair is [string, HeardLevel] => isHeardLevel(pair[1]))) return null
  const told: ToldLevels = new Map(pairs)
  return { signature: signatureOf(told), level: worstOf(told), levels: told, at }
}

const toHeard = (entry: unknown): Heard | null => {
  if (!isObject(entry)) return null
  const { levels, at, isWarned, isStale } = entry
  if (typeof at !== 'number' || !Number.isFinite(at) || typeof isWarned !== 'boolean' || typeof isStale !== 'boolean') return null
  if (levels === null) return { told: undefined, killCount: undefined, isWarned, isStale }
  const told = isObject(levels) ? toTold(levels, at) : null
  return told === null ? null : { told, killCount: undefined, isWarned, isStale }
}

/**
 * Reads a kept record back. The value comes from the transcript file, which others can edit:
 * an entry that is not what `toRecord` writes is left out. With a `sessionId`, a record under
 * another id is not taken; null takes it whatever id it bears.
 */
export const fromRecord = (value: unknown, sessionId: string | null): Map<string, Heard> => {
  const loops = new Map<string, Heard>()
  if (!isObject(value) || !isObject(value['loops'])) return loops
  if (sessionId !== null && value['sessionId'] !== sessionId) return loops
  for (const [loop, entry] of Object.entries(value['loops']).slice(0, MAX_LOOPS)) {
    const heard = toHeard(entry)
    if (heard !== null) loops.set(loop, heard)
  }
  return loops
}
