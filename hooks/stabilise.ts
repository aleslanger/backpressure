// Pure hysteresis: a resource's level rises at once but falls only after it has
// stayed lower for several samples in a row, so a value hovering around a
// threshold does not send a warning and a recovery note on every flip.

import { fromFindings } from './assess'
import type { Assessment, Finding } from './assess'

export const RECOVERY_SAMPLES = 3

type Held = { finding: Finding; belowCriticalStreak: number; normalStreak: number }

/** What the previous samples established, per resource. */
export type Stable = { held: ReadonlyMap<string, Held>; assessment: Assessment }

const hold = (prev: Held | undefined, raw: Finding): Held => {
  const previousLevel = prev?.finding.level ?? 'ok'
  const belowCriticalStreak = raw.level === 'crit' ? 0 : (prev?.belowCriticalStreak ?? 0) + 1
  const normalStreak = raw.level === 'ok' ? (prev?.normalStreak ?? 0) + 1 : 0
  let level = raw.level
  if (previousLevel === 'crit' && belowCriticalStreak < RECOVERY_SAMPLES) level = 'crit'
  else if (previousLevel !== 'ok' && raw.level === 'ok' && normalStreak < RECOVERY_SAMPLES) level = 'warn'
  return { finding: { ...raw, level }, belowCriticalStreak, normalStreak }
}

/**
 * A missing reading interrupts recovery. Keep the last reading for resources
 * under pressure until fresh samples confirm they have recovered.
 */
export const stabilise = (prev: Stable | null, raw: Assessment): Stable => {
  const held = new Map(raw.findings.map(f => [f.resource, hold(prev?.held.get(f.resource), f)]))
  const findings = [...held.values()].map(({ finding }) => finding)
  for (const [resource, { finding }] of prev?.held ?? []) {
    if (held.has(resource) || finding.level === 'ok') continue
    held.set(resource, { finding, belowCriticalStreak: 0, normalStreak: 0 })
    findings.push({ ...finding, text: `${finding.text} (sensor unavailable, last reading)`, gauge: { ...finding.gauge, value: `${finding.gauge.value} (stale)` } })
  }
  return { held, assessment: fromFindings(findings) }
}
