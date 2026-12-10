// Pure parser for the JSON the Windows sampler's PowerShell script prints. Null on anything else.

import type { Disk } from './assess'

const PERCENT = 100

/** Reads CPU, memory and every local fixed drive in one PowerShell start. */
export const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$os = Get-CimInstance Win32_OperatingSystem',
  '$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
  // Perf counters can be disabled or broken; the run queue is optional, the rest is not.
  'try { $queue = (Get-CimInstance Win32_PerfFormattedData_PerfOS_System).ProcessorQueueLength } catch { $queue = $null }',
  "$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ id = $_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } })",
  '@{ cpus = [Environment]::ProcessorCount; cpuPercent = [double]$cpu; queue = $queue;',
  '   memTotalKiB = [double]$os.TotalVisibleMemorySize; memFreeKiB = [double]$os.FreePhysicalMemory;',
  '   disks = $disks } | ConvertTo-Json -Compress -Depth 3',
].join('\n')

export type WindowsSample = {
  cpus: number
  /** Busy cores plus threads waiting to run: an instantaneous stand-in for the load average. */
  loadEstimate: number
  memTotalKiB: number
  memAvailableKiB: number
  disks: Disk[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

const toDisk = (v: unknown): Disk | null => {
  if (!isRecord(v) || typeof v.id !== 'string') return null
  const size = finite(v.size)
  const free = finite(v.free)
  if (size === null || free === null || size === 0) return null
  return { mount: v.id, device: v.id, freeBytes: free, usedPercent: Math.round(((size - free) / size) * PERCENT) }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    // Not JSON: the caller reports the sample as unreadable, which is the error path.
    return null
  }
}

export const parseWindows = (text: string): WindowsSample | null => {
  const raw = parseJson(text.trim())
  if (!isRecord(raw)) return null
  const cpus = finite(raw.cpus)
  const cpuPercent = finite(raw.cpuPercent)
  const queue = finite(raw.queue) ?? 0
  const memTotalKiB = finite(raw.memTotalKiB)
  const memFreeKiB = finite(raw.memFreeKiB)
  if (cpus === null || cpus === 0 || cpuPercent === null || memTotalKiB === null || memFreeKiB === null) return null
  // ConvertTo-Json writes a one-element array as a bare object on older PowerShell.
  const diskList: unknown[] = Array.isArray(raw.disks) ? raw.disks : raw.disks === undefined ? [] : [raw.disks]
  return {
    cpus,
    loadEstimate: (cpuPercent / PERCENT) * cpus + queue,
    memTotalKiB,
    memAvailableKiB: memFreeKiB,
    disks: diskList.map(toDisk).filter((d): d is Disk => d !== null),
  }
}
