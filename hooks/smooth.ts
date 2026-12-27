// Pure smoothing for an instantaneous load reading, so one spike does not alert every
// agent at once. Same shape as the kernel's load averages, an exponential moving average,
// but with one time constant for a rise and another for a fall (see LOAD_WINDOW_MS in
// platform.ts): a short rise lets an overload show within seconds, a longer fall keeps
// the alert through the short pauses of bursty work instead of retelling it each burst.

export type LoadWindow = { riseMs: number; fallMs: number }

export const smoothLoad = (previous: number | null, current: number, intervalMs: number, window: LoadWindow): number => {
  if (previous === null) return current
  const windowMs = current > previous ? window.riseMs : window.fallMs
  const weight = 1 - Math.exp(-intervalMs / windowMs)
  return previous + weight * (current - previous)
}
