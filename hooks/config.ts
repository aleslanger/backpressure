// userConfig options -> validated runtime config. Pure.

import type { PluginOptions } from 'claude-code'

import type { Thresholds } from './assess'

const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60 * MS_PER_SECOND
const MIN_INTERVAL_SECONDS = 2
const MIN_REMIND_MINUTES = 1

export const DEFAULTS = {
  intervalSeconds: 15,
  remindMinutes: 10,
  /** Empty: the platform's default disks (see platform.ts). */
  diskPaths: '',
  loadPerCpuWarn: 1.0,
  loadPerCpuCrit: 2.0,
  memAvailablePercentWarn: 15,
  memAvailablePercentCrit: 7,
  psiWarn: 20,
  psiCrit: 20,
  diskUsedPercentWarn: 90,
  diskUsedPercentCrit: 97,
  diskFreeGiBCrit: 2,
} as const

type NumericKey = { [K in keyof typeof DEFAULTS]: (typeof DEFAULTS)[K] extends number ? K : never }[keyof typeof DEFAULTS]

export type Config = {
  intervalMs: number
  remindMs: number
  /** The raw option; resolved per platform at session start (platform.ts). */
  diskPathsText: string
  thresholds: Thresholds
  /** Problems with the given options, each already resolved to a safe value. */
  warnings: readonly string[]
}

const num = (o: PluginOptions, key: NumericKey): number => {
  const v = o[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULTS[key]
}

type Checked = { value: number; warning: string | null }

/** A number with a lower bound; below it, `fallback` is used and a warning says so. */
const atLeast = (o: PluginOptions, key: NumericKey, min: number, fallback: number): Checked => {
  const value = num(o, key)
  return value >= min ? { value, warning: null } : { value: fallback, warning: `${key}=${value} is below ${min}; using ${fallback}` }
}

/** A threshold: negative values make no sense for any of them and fall back to the default. */
const threshold = (o: PluginOptions, key: NumericKey): Checked => atLeast(o, key, 0, DEFAULTS[key])

/** A warn/crit pair whose warn must come before crit (psi warn/crit read different metrics). */
type Pair = { warn: NumericKey; crit: NumericKey; rising: boolean }
type PairValue = { warn: number; crit: number; warnings: (string | null)[] }

const isOrdered = (warn: number, crit: number, rising: boolean): boolean => (rising ? warn <= crit : warn >= crit)

/** Reads a warn/crit pair; one out of order falls back to both defaults. */
const readPair = (o: PluginOptions, p: Pair): PairValue => {
  const warn = threshold(o, p.warn)
  const crit = threshold(o, p.crit)
  if (isOrdered(warn.value, crit.value, p.rising)) {
    return { warn: warn.value, crit: crit.value, warnings: [warn.warning, crit.warning] }
  }
  return {
    warn: DEFAULTS[p.warn],
    crit: DEFAULTS[p.crit],
    warnings: [
      warn.warning,
      crit.warning,
      `${p.warn}=${warn.value} and ${p.crit}=${crit.value} are out of order; using defaults ${DEFAULTS[p.warn]}/${DEFAULTS[p.crit]}`,
    ],
  }
}

export const readConfig = (o: PluginOptions): Config => {
  const load = readPair(o, { warn: 'loadPerCpuWarn', crit: 'loadPerCpuCrit', rising: true })
  const mem = readPair(o, { warn: 'memAvailablePercentWarn', crit: 'memAvailablePercentCrit', rising: false })
  const disk = readPair(o, { warn: 'diskUsedPercentWarn', crit: 'diskUsedPercentCrit', rising: true })
  const interval = atLeast(o, 'intervalSeconds', MIN_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS)
  const remind = atLeast(o, 'remindMinutes', MIN_REMIND_MINUTES, MIN_REMIND_MINUTES)
  const psiWarn = threshold(o, 'psiWarn')
  const psiCrit = threshold(o, 'psiCrit')
  const diskFloor = threshold(o, 'diskFreeGiBCrit')
  return {
    intervalMs: interval.value * MS_PER_SECOND,
    remindMs: remind.value * MS_PER_MINUTE,
    diskPathsText: typeof o.diskPaths === 'string' ? o.diskPaths : DEFAULTS.diskPaths,
    thresholds: {
      loadPerCpuWarn: load.warn,
      loadPerCpuCrit: load.crit,
      memAvailablePercentWarn: mem.warn,
      memAvailablePercentCrit: mem.crit,
      psiWarn: psiWarn.value,
      psiCrit: psiCrit.value,
      diskUsedPercentWarn: disk.warn,
      diskUsedPercentCrit: disk.crit,
      diskFreeGiBCrit: diskFloor.value,
    },
    warnings: [
      interval.warning,
      remind.warning,
      psiWarn.warning,
      psiCrit.warning,
      diskFloor.warning,
      ...load.warnings,
      ...mem.warnings,
      ...disk.warnings,
    ].filter((w): w is string => w !== null),
  }
}
