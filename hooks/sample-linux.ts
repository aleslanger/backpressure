// Linux (and WSL): kernel files under /proc and /sys, plus `df`.

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import { parseCpuList, parseLoadavg, parseMeminfo, parsePsi } from './parse'
import { emptySample, errorsOf, readDisks, readParsed } from './sample-common'

export async function takeLinuxSample($: EngineInterface, diskPaths: readonly string[]): Promise<Sample> {
  const [cpus, load, mem, psiMemory, psiIo, disks] = await Promise.all([
    readParsed($, '/sys/devices/system/cpu/online', parseCpuList),
    readParsed($, '/proc/loadavg', parseLoadavg),
    readParsed($, '/proc/meminfo', parseMeminfo),
    readParsed($, '/proc/pressure/memory', parsePsi),
    readParsed($, '/proc/pressure/io', parsePsi),
    readDisks($, 'df', diskPaths),
  ])
  return {
    ...emptySample(),
    cpus: cpus.value,
    load1: load.value,
    memTotalKiB: mem.value?.totalKiB ?? null,
    memAvailableKiB: mem.value?.availableKiB ?? null,
    psiMemory: psiMemory.value,
    psiIo: psiIo.value,
    disks: disks.value ?? [],
    errors: errorsOf([cpus, load, mem, psiMemory, psiIo, disks]),
  }
}
