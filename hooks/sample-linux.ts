// Linux (and WSL): kernel files under /proc and /sys, plus `df`. CPU load is the run queue
// from /proc/stat, averaged in register.ts over a short window; /proc/loadavg seeds it and
// stands in when /proc/stat cannot be read.

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import { parseCpuList, parseLoadavg, parseMeminfo, parsePsi, parseRunQueue } from './parse'
import { emptySample, errorsOf, readDisks, readParsed } from './sample-common'

export async function takeLinuxSample($: EngineInterface, diskPaths: readonly string[]): Promise<Sample> {
  const [cpus, load, runQueue, mem, psiMemory, psiIo, disks] = await Promise.all([
    readParsed($, '/sys/devices/system/cpu/online', parseCpuList),
    readParsed($, '/proc/loadavg', parseLoadavg),
    readParsed($, '/proc/stat', parseRunQueue),
    readParsed($, '/proc/meminfo', parseMeminfo),
    readParsed($, '/proc/pressure/memory', parsePsi),
    readParsed($, '/proc/pressure/io', parsePsi),
    readDisks($, 'df', diskPaths),
  ])
  return {
    ...emptySample(),
    cpus: cpus.value,
    load1: load.value,
    instantLoad: runQueue.value,
    memTotalKiB: mem.value?.totalKiB ?? null,
    memAvailableKiB: mem.value?.availableKiB ?? null,
    psiMemory: psiMemory.value,
    psiIo: psiIo.value,
    disks: disks.value ?? [],
    errors: errorsOf([cpus, load, runQueue, mem, psiMemory, psiIo, disks]),
  }
}
