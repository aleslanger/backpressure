// Pure evaluation: a raw sample plus thresholds -> per-resource levels and text.

import type { BandItem } from '../types'

export type Level = 'ok' | 'warn' | 'crit'

export type Psi = { someAvg10: number; fullAvg10: number }

export type Disk = { mount: string; device: string; usedPercent: number; freeBytes: number }

export type Sample = {
  cpus: number | null
  /** The kernel's 1-minute load average, where there is one. */
  load1: number | null
  /** Load right now (run queue, or Windows' estimate); averaged over the platform's window before it is judged. */
  instantLoad: number | null
  /** True where load1 is derived from CPU busy % and the run queue (Windows), not a kernel average. */
  isLoadEstimate: boolean
  /** CPU busy % measured over the last second where load is a poor stand-in for it (macOS); null elsewhere. */
  cpuBusyPercent: number | null
  /** Processes the kernel has killed for lack of memory since boot (Linux); null elsewhere. A rise is an event, shown and told by oom.ts, not judged here. */
  oomKills: number | null
  memTotalKiB: number | null
  memAvailableKiB: number | null
  psiMemory: Psi | null
  /** The kernel's own memory-pressure verdict where one exists (macOS); null elsewhere. */
  memPressure: Level | null
  psiIo: Psi | null
  disks: readonly Disk[]
  errors: readonly string[]
}

export type Thresholds = {
  loadPerCpuWarn: number
  loadPerCpuCrit: number
  memAvailablePercentWarn: number
  memAvailablePercentCrit: number
  psiWarn: number
  psiCrit: number
  diskUsedPercentWarn: number
  diskUsedPercentCrit: number
  diskFreeGiBCrit: number
}

/** How a finding shows on the resource row: a label, a meter (null: none) and a short value. */
export type Gauge = { label: string; fraction: number | null; value: string }

/** `text` is what the model reads; `gauge` is what the resource row draws. */
export type Finding = { resource: string; level: Level; text: string; gauge: Gauge }

const PERCENT = 100
const pct = (fraction: number): string => `${Math.round(fraction * PERCENT)}%`

export type Assessment = { level: Level; findings: readonly Finding[]; summary: string }

const GIB = 1024 ** 3
export const LEVEL_RANK: Readonly<Record<Level, number>> = { ok: 0, warn: 1, crit: 2 }

export const worst = (levels: readonly Level[]): Level =>
  levels.reduce<Level>((acc, l) => (LEVEL_RANK[l] > LEVEL_RANK[acc] ? l : acc), 'ok')

const above = (value: number, warn: number, crit: number): Level =>
  value >= crit ? 'crit' : value >= warn ? 'warn' : 'ok'

const below = (value: number, warn: number, crit: number): Level =>
  value <= crit ? 'crit' : value <= warn ? 'warn' : 'ok'

const psiLevel = (psi: Psi, t: Thresholds): Level =>
  psi.fullAvg10 >= t.psiCrit ? 'crit' : psi.someAvg10 >= t.psiWarn ? 'warn' : 'ok'

const fmtGiB = (bytes: number): string => `${(bytes / GIB).toFixed(1)}G`

const assessCpu = (s: Sample, t: Thresholds): Finding | null => {
  if (s.cpus === null || s.load1 === null) return null
  const perCpu = s.load1 / s.cpus
  const level = above(perCpu, t.loadPerCpuWarn, t.loadPerCpuCrit)
  const approx = s.isLoadEstimate ? '~' : ''
  return {
    resource: 'cpu',
    level,
    text: `cpu load ${approx}${s.load1.toFixed(1)}/${s.cpus} cores`,
    // The level stays on load (work queued); the meter shows how busy the CPUs are where that is measured.
    gauge:
      s.cpuBusyPercent === null
        ? { label: 'CPU', fraction: perCpu, value: `${approx}${pct(perCpu)}` }
        : { label: 'CPU', fraction: s.cpuBusyPercent / PERCENT, value: pct(s.cpuBusyPercent / PERCENT) },
  }
}

const assessMemoryAvailable = (s: Sample, t: Thresholds): Finding | null => {
  if (s.memTotalKiB === null || s.memAvailableKiB === null) return null
  const availPercent = (s.memAvailableKiB / s.memTotalKiB) * 100
  return {
    resource: 'memory:available',
    level: below(availPercent, t.memAvailablePercentWarn, t.memAvailablePercentCrit),
    text: `memory ${fmtGiB(s.memAvailableKiB * 1024)} available (${availPercent.toFixed(0)}%)`,
    gauge: { label: 'RAM', fraction: 1 - availPercent / PERCENT, value: pct(1 - availPercent / PERCENT) },
  }
}

const assessMemoryPsi = (s: Sample, t: Thresholds): Finding | null => {
  if (s.psiMemory === null) return null
  const { someAvg10, fullAvg10 } = s.psiMemory
  return {
    resource: 'memory:psi',
    level: psiLevel(s.psiMemory, t),
    text: `memory stall ${someAvg10.toFixed(0)}% some, ${fullAvg10.toFixed(0)}% full`,
    gauge: { label: 'RAM stall', fraction: someAvg10 / PERCENT, value: pct(someAvg10 / PERCENT) },
  }
}

const PRESSURE_NAME: Readonly<Record<Level, string>> = { ok: 'normal', warn: 'warning', crit: 'critical' }

const assessMemoryPressure = (s: Sample): Finding | null =>
  s.memPressure === null
    ? null
    : {
        resource: 'memory:pressure',
        level: s.memPressure,
        text: `kernel memory pressure: ${PRESSURE_NAME[s.memPressure]}`,
        gauge: { label: 'RAM pressure', fraction: null, value: PRESSURE_NAME[s.memPressure] },
      }

const assessIo = (s: Sample, t: Thresholds): Finding | null => {
  if (s.psiIo === null) return null
  const level = psiLevel(s.psiIo, t)
  const stall = s.psiIo.someAvg10 / PERCENT
  return {
    resource: 'io',
    level,
    text: `disk I/O stall ${pct(stall)}`,
    gauge: { label: 'IO stall', fraction: stall, value: pct(stall) },
  }
}

const assessDisk = (d: Disk, t: Thresholds): Finding => {
  // Percent drives warn/crit. The free-space floor only escalates a filesystem that
  // already warns, so a small filesystem (a 1 GiB tmpfs, /boot) is judged by percent alone.
  const byPercent = above(d.usedPercent, t.diskUsedPercentWarn, t.diskUsedPercentCrit)
  const isUnderFloor = d.freeBytes / GIB <= t.diskFreeGiBCrit
  const level: Level = byPercent === 'warn' && isUnderFloor ? 'crit' : byPercent
  return {
    resource: `disk:${d.mount}`,
    level,
    text: `disk ${d.mount} ${d.usedPercent}% used (${fmtGiB(d.freeBytes)} free)`,
    gauge: { label: `Disk ${d.mount}`, fraction: d.usedPercent / PERCENT, value: `${d.usedPercent}%` },
  }
}

const ADVICE: Record<string, string> = {
  cpu: 'avoid starting parallel builds/tests; prefer sequential work',
  memory: 'avoid memory-heavy jobs (large builds, many parallel processes, big datasets)',
  io: 'avoid heavy disk I/O (bulk copies, large installs, full-repo scans)',
  disk: 'avoid large downloads, builds, caches and docker images; do not delete files to free space without asking the user',
  'memory:oom': "a command that ended with 'Killed' or exit code 137 probably ran out of memory: do not rerun it unchanged, lower its parallelism or memory use first",
}

/** A resource's own advice where it has one, else its kind's (`disk:/home` -> `disk`). */
const adviceFor = (resource: string): string => ADVICE[resource] ?? ADVICE[resource.split(':')[0] ?? resource] ?? ''

/** Builds the overall level and summary from per-resource findings. */
export const fromFindings = (findings: readonly Finding[]): Assessment => {
  const level = worst(findings.map(f => f.level))
  const summary = findings.filter(f => f.level !== 'ok').map(f => `${f.text} [${f.level}]`).join('; ')
  return { level, findings, summary }
}

export const assess = (s: Sample, t: Thresholds): Assessment =>
  fromFindings(
    [assessCpu(s, t), assessMemoryAvailable(s, t), assessMemoryPsi(s, t), assessMemoryPressure(s), assessIo(s, t), ...s.disks.map(d => assessDisk(d, t))]
      .filter((f): f is Finding => f !== null),
  )

/** A stable key: changes only when some resource changes level. */
/** The resources a loop was told are under pressure, each with its level, so its next note can say what changed. */
export type ToldLevels = ReadonlyMap<string, Level>

export const pressureLevels = (a: Assessment): ToldLevels =>
  new Map(a.findings.filter(f => f.level !== 'ok').map(f => [f.resource, f.level]))

/** One string per set of resources and levels: two states a loop need not be told apart share it. */
export const signatureOf = (levels: ToldLevels): string =>
  [...levels].map(([resource, level]) => `${resource}=${level}`).sort().join(',')

export const signature = (a: Assessment): string => signatureOf(pressureLevels(a))

/** Always on the band, calm or not: CPU, memory and every watched disk. Stall sensors appear only under pressure. */
const isHeadline = (resource: string): boolean =>
  resource === 'cpu' || resource === 'memory:available' || resource === 'memory:pressure' || resource.startsWith('disk:')

/** What the band shows: the headline resources at all times, plus anything else under pressure. */
export const bandItems = (a: Assessment): BandItem[] =>
  a.findings.filter(f => f.level !== 'ok' || isHeadline(f.resource)).map(f => ({ level: f.level, ...f.gauge }))

const RECOVERED = 'back to normal'
const LIFTED = `${RECOVERED}; its earlier constraint no longer applies`
const COMPLETE = 'This list is complete: constraints from earlier notes about any other resource no longer apply.'

/** How a resource's level differs from the one its loop was last told. */
const changeOf = (level: Level, told: Level | undefined): string =>
  told === undefined ? 'new' : told === level ? 'unchanged' : `was ${told}`

/**
 * What the model reads. A loop's first note lists the resources under pressure. Given what
 * the loop was told before and may still hold (`previous`), a later note also says how each
 * one changed and names every resource that left pressure, so a constraint that ended is not
 * left standing. `isRestated` marks a note that stands in for ones a compaction may have cut:
 * with nothing to compare with, it says instead that its list is the whole state.
 */
export const modelNote = (a: Assessment, previous?: ToldLevels, isRestated = false): string => {
  if (a.level === 'ok') {
    return 'backpressure: machine resources are back to normal; resource constraints from earlier notes no longer apply.'
  }
  const bad = a.findings.filter(f => f.level !== 'ok')
  const advice = [...new Set(bad.map(f => adviceFor(f.resource)).filter(x => x !== ''))]
  const tag = (f: Finding): string =>
    previous === undefined ? f.level : `${f.level}, ${changeOf(f.level, previous.get(f.resource))}`
  const recovered = [...(previous?.keys() ?? [])].filter(resource => !bad.some(f => f.resource === resource))
  // A recovered resource still has a reading, unless its sensor went with it; then its key names it.
  const textOf = (resource: string): string => a.findings.find(f => f.resource === resource)?.text ?? resource
  // Its constraint is lifted only if no resource still under pressure gives the same advice.
  const endOf = (resource: string): string => (advice.includes(adviceFor(resource)) ? RECOVERED : LIFTED)
  return [
    `backpressure: this machine is under resource pressure (${a.level.toUpperCase()}). Other agents share it.`,
    ...bad.map(f => `- ${f.text} [${tag(f)}]`),
    ...recovered.map(resource => `- ${textOf(resource)} [${endOf(resource)}]`),
    ...(isRestated ? [COMPLETE] : []),
    `Please: ${advice.join('; ')}.`,
  ].join('\n')
}
