// Pure parsers for /proc, /sys and `df -kP` text. Each returns null on input it cannot read.

import type { Disk, Psi } from './assess'

export const parseLoadavg = (text: string): number | null => {
  const load1 = Number.parseFloat(text.trim().split(/\s+/)[0] ?? '')
  return Number.isFinite(load1) ? load1 : null
}

/**
 * `/proc/stat`: tasks running or waiting on I/O right now, the quantity the load average
 * averages. The process reading the file is itself running, so it is not counted.
 */
export const parseRunQueue = (text: string): number | null => {
  const field = (name: string): number | null => {
    const m = new RegExp(`^${name}\\s+(\\d+)$`, 'm').exec(text)
    return m?.[1] === undefined ? null : Number(m[1])
  }
  const running = field('procs_running')
  return running === null ? null : Math.max(0, running - 1 + (field('procs_blocked') ?? 0))
}

/** `/proc/vmstat`: processes the kernel has killed for lack of memory since boot. Kernels before 4.13 have no such line. */
export const parseOomKills = (text: string): number | null => {
  const m = /^oom_kill\s+(\d+)$/m.exec(text)
  return m?.[1] === undefined ? null : Number(m[1])
}

/** `/sys/devices/system/cpu/online`, e.g. "0-15" or "0,2-3". */
export const parseCpuList = (text: string): number | null => {
  const ranges = text.trim().split(',').filter(r => r !== '')
  if (ranges.length === 0) return null
  const counts = ranges.map(rangeSize)
  return counts.some(c => c === null) ? null : counts.reduce<number>((a, b) => a + (b ?? 0), 0)
}

/** "7" -> 1, "2-5" -> 4; anything else (reversed, non-integer, empty part) -> null. */
const rangeSize = (range: string): number | null => {
  const parts = range.split('-')
  const isIndex = (p: string): boolean => /^\d+$/.test(p)
  if (!parts.every(isIndex)) return null
  if (parts.length === 1) return 1
  const [lo, hi] = parts.map(Number)
  if (parts.length !== 2 || lo === undefined || hi === undefined || hi < lo) return null
  return hi - lo + 1
}

export const parseMeminfo = (text: string): { totalKiB: number; availableKiB: number } | null => {
  const field = (name: string): number | null => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm').exec(text)
    return m?.[1] === undefined ? null : Number(m[1])
  }
  const totalKiB = field('MemTotal')
  const availableKiB = field('MemAvailable')
  return totalKiB === null || availableKiB === null || totalKiB === 0 ? null : { totalKiB, availableKiB }
}

/** `/proc/pressure/<cpu|memory|io>`. The cpu file's "full" line may be absent or zero. */
export const parsePsi = (text: string): Psi | null => {
  const avg10 = (kind: string): number | null => {
    const m = new RegExp(`^${kind}\\s+avg10=([\\d.]+)`, 'm').exec(text)
    return m?.[1] === undefined ? null : Number.parseFloat(m[1])
  }
  const someAvg10 = avg10('some')
  return someAvg10 === null ? null : { someAvg10, fullAvg10: avg10('full') ?? 0 }
}

const KIB = 1024

/**
 * POSIX `df -kP` output, run with LC_ALL=C. Columns:
 * Filesystem 1024-blocks Used Available Capacity Mounted-on (mount may contain spaces).
 * Deduplicates by mount point: df names the filesystem a path lives on, so / and /home on
 * one filesystem both report "/". Not by device: every tmpfs or overlay shares one name.
 */
export type DfResult = { disks: Disk[]; unparsed: string[] }

export const parseDf = (text: string): DfResult => {
  const rows = text.trim().split('\n').slice(1).filter(line => line.trim() !== '')
  const parsed = rows.map(line => {
    const m = /^(\S+)\s+\d+\s+\d+\s+(-?\d+)\s+(\d+)%\s+(.+)$/.exec(line.trim())
    const [, device, avail, used, mount] = m ?? []
    if (device === undefined || avail === undefined || used === undefined || mount === undefined) return line.trim()
    return { device, freeBytes: Number(avail) * KIB, usedPercent: Number(used), mount }
  })
  const seen = new Set<string>()
  const disks = parsed
    .filter((d): d is Disk => typeof d !== 'string')
    .filter(d => (seen.has(d.mount) ? false : (seen.add(d.mount), true)))
  return { disks, unparsed: parsed.filter((d): d is string => typeof d === 'string') }
}
