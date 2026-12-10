// The mod's $.state contract: what the band above the prompt draws.

export type BandLevel = 'ok' | 'warn' | 'crit'

/**
 * One resource on the row: its level picks the colour, `fraction` (0..1) fills its meter
 * where it has one, `value` is the short reading after it.
 */
export type BandItem = { level: BandLevel; label: string; fraction: number | null; value: string }

declare module 'claude-code' {
  interface PluginState {
    backpressure: { band: BandItem[] }
  }
}
