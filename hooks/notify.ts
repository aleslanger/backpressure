// Pure decision: should this agent loop get a note now, given what it was last told?

import type { Level } from './assess'

export type Told = { signature: string; level: Level; at: number }

export type Decision = { send: boolean; told: Told | undefined }

/**
 * - First contact with a loop: tell it only when the machine is not ok.
 * - Any change of the set of resources/levels: tell it (recovery to ok included).
 * - Unchanged but critical: remind every `remindMs`.
 */
export const decide = (
  prev: Told | undefined,
  current: { signature: string; level: Level },
  now: number,
  remindMs: number,
): Decision => {
  const next: Told = { ...current, at: now }
  if (prev === undefined) {
    return current.level === 'ok' ? { send: false, told: undefined } : { send: true, told: next }
  }
  if (prev.signature !== current.signature) {
    return { send: true, told: current.level === 'ok' ? undefined : next }
  }
  if (current.level === 'crit' && now - prev.at >= remindMs) {
    return { send: true, told: next }
  }
  return { send: false, told: prev }
}
