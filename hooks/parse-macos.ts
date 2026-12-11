// Pure parsers for macOS `sysctl` and `vm_stat` text. Each returns null on input it cannot read.

import type { Level } from './assess'

export const SYSCTL_KEYS = ['hw.logicalcpu', 'vm.loadavg', 'hw.memsize', 'kern.memorystatus_vm_pressure_level'] as const

export type MacSysctl = {
  cpus: number | null
  load1: number | null
  memTotalBytes: number | null
  memPressure: Level | null
}

const KIB = 1024

/** `sysctl <names>` prints "name: value" per known name; an unknown one is only on stderr. */
const sysctlValues = (text: string): ReadonlyMap<string, string> =>
  new Map(
    text.split('\n').flatMap(line => {
      const m = /^([\w.]+):\s*(.*)$/.exec(line.trim())
      return m?.[1] === undefined || m[2] === undefined ? [] : [[m[1], m[2].trim()] as const]
    }),
  )

const positiveInt = (v: string | undefined): number | null => {
  const n = v === undefined || !/^\d+$/.test(v) ? Number.NaN : Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** `vm.loadavg: { 2.31 2.45 2.60 }` */
const firstLoad = (v: string | undefined): number | null => {
  const m = /^\{\s*([\d.]+)/.exec(v ?? '')
  const n = m?.[1] === undefined ? Number.NaN : Number.parseFloat(m[1])
  return Number.isFinite(n) ? n : null
}

/** kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. */
const pressureLevel = (v: string | undefined): Level | null =>
  v === '1' ? 'ok' : v === '2' ? 'warn' : v === '4' ? 'crit' : null

export const parseSysctl = (text: string): MacSysctl => {
  const v = sysctlValues(text)
  return {
    cpus: positiveInt(v.get('hw.logicalcpu')),
    load1: firstLoad(v.get('vm.loadavg')),
    memTotalBytes: positiveInt(v.get('hw.memsize')),
    memPressure: pressureLevel(v.get('kern.memorystatus_vm_pressure_level')),
  }
}

/** `top -l 2 -n 0`: the last "CPU usage: … % idle" line (the first covers time since boot), as busy %. */
export const parseTopCpuBusyPercent = (text: string): number | null => {
  const idle = [...text.matchAll(/^CPU usage:.*?([\d.]+)% idle/gm)].at(-1)?.[1]
  const n = idle === undefined ? Number.NaN : 100 - Number.parseFloat(idle)
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null
}

/**
 * An estimate of available memory in KiB, the way Activity Monitor counts "used":
 * app memory (anonymous minus purgeable) + wired + compressed. Null when a line is missing.
 */
export const parseVmStatAvailableKiB = (text: string, memTotalBytes: number): number | null => {
  const pageSize = /page size of (\d+) bytes/.exec(text)?.[1]
  const pages = (label: string): number | null => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, 'm').exec(text)
    return m?.[1] === undefined ? null : Number(m[1])
  }
  const anonymous = pages('Anonymous pages')
  const purgeable = pages('Pages purgeable')
  const wired = pages('Pages wired down')
  const compressed = pages('Pages occupied by compressor')
  if (pageSize === undefined || anonymous === null || purgeable === null || wired === null || compressed === null) {
    return null
  }
  const usedBytes = (Math.max(0, anonymous - purgeable) + wired + compressed) * Number(pageSize)
  return Math.max(0, memTotalBytes - usedBytes) / KIB
}
