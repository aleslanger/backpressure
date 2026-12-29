// The mod's $.state contract: what the band above the prompt draws, and what each agent has been told.

export type BandLevel = 'ok' | 'warn' | 'crit'

/**
 * One resource on the row: its level picks the colour, `fraction` (0..1) fills its meter
 * where it has one, `value` is the short reading after it.
 */
export type BandItem = { level: BandLevel; label: string; fraction: number | null; value: string }

export type HeardLevel = 'warn' | 'crit'

/**
 * What one agent loop was last told. `levels` are the resources it was told are under
 * pressure, at time `at`; null once its last word was a calm machine. `isWarned`: it was sent
 * a pressure note in this conversation. `isStale`: it was compacted since its last note.
 */
export type HeardLoop = { levels: Record<string, HeardLevel> | null; at: number; isWarned: boolean; isStale: boolean }

/**
 * What every loop of one conversation has been told, by loop (`main`, or an agent's id). Kept
 * with the conversation, so a resume, a rewind or a plugin reload brings it back.
 */
export type HeardRecord = { sessionId: string; loops: Record<string, HeardLoop> }

declare module 'claude-code' {
  interface PluginState {
    backpressure: { band: BandItem[]; heard: HeardRecord }
  }
}
