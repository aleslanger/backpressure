// Pure: the kernel's count of out-of-memory kills -> what is shown and told after one.
// A kill is an event, not a level: memory can read normal again by the next sample. So a
// rise of the count is shown for a fixed time, and told to each loop once.

import type { Finding } from './assess'

const OOM_HOLD_MINUTES = 2
/** How long a kill is shown, and told to loops whose own command it did not interrupt. */
export const OOM_HOLD_MS = OOM_HOLD_MINUTES * 60_000

/**
 * `count` is the kernel's count as last read, at `readAt`. `recent` counts the kills of the
 * current run; `lastAt` is the earliest the latest of them can have happened: the reading
 * before the one that saw it. The hold counts from there, so "in the last 2 minutes" is true
 * however far apart the readings are; kills found after a longer gap are not called recent.
 */
export type OomWatch = { count: number | null; recent: number; lastAt: number | null; readAt: number | null }

export const NO_OOM: OomWatch = { count: null, recent: 0, lastAt: null, readAt: null }

const isHeld = (watch: OomWatch, now: number): boolean => watch.lastAt !== null && now - watch.lastAt < OOM_HOLD_MS

/**
 * Folds a reading of the count in. The first is a baseline, so kills from before the session
 * are not told. Only a rise counts: the sampler and a tool call both read, their readings can
 * land out of order, and a lower one must not make the next rise count the same kill twice.
 */
export const observeOom = (prev: OomWatch, count: number, now: number): OomWatch => {
  if (prev.count === null) return { ...prev, count, readAt: now }
  if (count < prev.count) return prev
  if (count === prev.count) return { ...prev, readAt: now }
  return { count, recent: (isHeld(prev, now) ? prev.recent : 0) + count - prev.count, lastAt: prev.readAt ?? now, readAt: now }
}

const SPAN = `in the last ${OOM_HOLD_MINUTES} minutes`

const killFinding = (killed: number, when: string): Finding => ({
  resource: 'memory:oom',
  level: 'crit',
  text: `out of memory: the kernel killed ${killed === 1 ? '1 process' : `${killed} processes`}${when}`,
  gauge: { label: 'OOM', fraction: null, value: `${killed} killed` },
})

/** For the band and the toast: critical while a kill is recent; null otherwise, and where the kernel gives no count. */
export const oomFinding = (watch: OomWatch, now: number): Finding | null => {
  if (!isHeld(watch, now)) return null
  // Each kill of a run restarts the hold, so only the latest is sure to be inside the span.
  return killFinding(watch.recent, watch.recent === 1 ? ` ${SPAN}` : `, the latest ${SPAN}`)
}

/**
 * The kill one loop is told with its next note, or null. No later note takes it back: its
 * advice is about the command that was killed, not about a state of the machine that passes.
 * - Kills made while the loop's own command ran go with that command's result, however long
 *   it ran, unless the loop has heard of them since (two commands at once, say).
 * - Any other recent kill is told once per run of kills, so a neighbour that is killed over
 *   and over is one piece of news.
 * `toldCount` is the kernel's count when the loop was last told a kill.
 */
export const oomNews = (watch: OomWatch, toldCount: number | undefined, killedDuringCommand: number, now: number): Finding | null => {
  if (watch.count === null) return null
  if (killedDuringCommand > 0) return toldCount === watch.count ? null : killFinding(killedDuringCommand, ' while this command ran')
  const isRunTold = toldCount !== undefined && toldCount > watch.count - watch.recent
  return isRunTold ? null : oomFinding(watch, now)
}
