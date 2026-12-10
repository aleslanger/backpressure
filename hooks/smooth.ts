// Pure smoothing for an instantaneous load reading (Windows), so one spike does not
// alert every agent at once. Same shape as the kernel's 1-minute load average:
// an exponential moving average with a 60 s time constant.

const LOAD_WINDOW_MS = 60_000

export const smoothLoad = (previous: number | null, current: number, intervalMs: number): number => {
  if (previous === null) return current
  const weight = 1 - Math.exp(-intervalMs / LOAD_WINDOW_MS)
  return previous + weight * (current - previous)
}
