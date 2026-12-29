// Pure decision: should this agent loop get a note now, given what it was last told?

import type { Level, ToldLevels } from './assess'

/** A machine state as a loop is told it: `levels` is what its next note is compared with. */
export type State = { signature: string; level: Level; levels: ToldLevels }

export type Told = State & { at: number }

export type Decision = { send: boolean; told: Told | undefined }

/**
 * Whether what a hook adds to this tool call's result is read by a model. The loop's own calls
 * are, also in an agent that a plugin spawned: those bear the plugin's name but no `pluginId`.
 * A call a plugin made through `$` returns to that plugin's code, and the engine attaches no
 * context to it: a note there would count as told and never be read.
 */
export const reachesModel = (origin: { plugin: string; pluginId?: string }, agentId: string | undefined): boolean =>
  origin.plugin === 'engine' || (agentId !== undefined && origin.pluginId === undefined)

/**
 * - First contact with a loop: tell it only when the machine is not ok. A loop whose
 *   conversation was compacted after a warning (`isStale`) is told a calm machine too:
 *   the summary may have kept the warning and dropped the note that ended it.
 * - Any change of the set of resources/levels: tell it (recovery to ok included).
 * - Unchanged but critical: remind every `remindMs`.
 */
export const decide = (
  prev: Told | undefined,
  current: State,
  now: number,
  remindMs: number,
  isStale = false,
): Decision => {
  const next: Told = { ...current, at: now }
  if (prev === undefined) {
    return current.level === 'ok' ? { send: isStale, told: undefined } : { send: true, told: next }
  }
  if (prev.signature !== current.signature) {
    return { send: true, told: current.level === 'ok' ? undefined : next }
  }
  if (current.level === 'crit' && now - prev.at >= remindMs) {
    return { send: true, told: next }
  }
  return { send: false, told: prev }
}
