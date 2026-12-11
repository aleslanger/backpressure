// macOS: one `sysctl` for CPU, load, memory size and the kernel's memory-pressure level,
// `top` for how busy the CPUs are, `vm_stat` for an estimate of available memory, and `df`. There is no I/O stall metric.

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import { SYSCTL_KEYS, parseSysctl, parseTopCpuBusyPercent, parseVmStatAvailableKiB } from './parse-macos'
import type { MacSysctl } from './parse-macos'
import { describe, emptySample, errorsOf, readDisks } from './sample-common'
import type { Read } from './sample-common'

const TOOL_TIMEOUT_MS = 5000
const KIB = 1024

async function readSysctl($: EngineInterface): Promise<Read<MacSysctl>> {
  try {
    // An unknown name exits non-zero but the known ones are still printed, so read stdout either way.
    const ran = await $.process.run(['/usr/sbin/sysctl', ...SYSCTL_KEYS], { env: { LC_ALL: 'C' }, timeoutMs: TOOL_TIMEOUT_MS })
    const value = parseSysctl(ran.stdout)
    const fields: readonly (readonly [string, unknown])[] = [
      ['hw.logicalcpu', value.cpus],
      ['vm.loadavg', value.load1],
      ['hw.memsize', value.memTotalBytes],
      ['kern.memorystatus_vm_pressure_level', value.memPressure],
    ]
    const missing = fields.filter(([, v]) => v === null).map(([name]) => name)
    return { value, error: missing.length === 0 ? null : `sysctl: no value for ${missing.join(', ')}` }
  } catch (e) {
    return { value: null, error: `sysctl: ${describe(e)}` }
  }
}

async function readVmStat($: EngineInterface): Promise<Read<string>> {
  try {
    const ran = await $.process.run(['/usr/bin/vm_stat'], { env: { LC_ALL: 'C' }, timeoutMs: TOOL_TIMEOUT_MS })
    return ran.exitCode === 0 ? { value: ran.stdout, error: null } : { value: null, error: `vm_stat exited ${ran.exitCode}` }
  } catch (e) {
    return { value: null, error: `vm_stat: ${describe(e)}` }
  }
}

// macOS load counts runnable threads, which pile up after boot or wake far beyond what the
// CPUs are doing (1-minute load ~105 on 10 cores), so the meter needs a measured busy %.
async function readTopCpu($: EngineInterface): Promise<Read<number>> {
  try {
    // Two samples a second apart: the first one covers the time since boot.
    const ran = await $.process.run(['/usr/bin/top', '-l', '2', '-n', '0', '-s', '1'], { env: { LC_ALL: 'C' }, timeoutMs: TOOL_TIMEOUT_MS })
    const value = parseTopCpuBusyPercent(ran.stdout)
    return { value, error: value === null ? 'top: no CPU usage line' : null }
  } catch (e) {
    return { value: null, error: `top: ${describe(e)}` }
  }
}

export async function takeMacSample($: EngineInterface, diskPaths: readonly string[]): Promise<Sample> {
  const [sysctl, top, vmStat, disks] = await Promise.all([
    readSysctl($),
    readTopCpu($),
    readVmStat($),
    readDisks($, '/bin/df', diskPaths),
  ])
  const memTotalBytes = sysctl.value?.memTotalBytes ?? null
  const available = memTotalBytes === null || vmStat.value === null ? null : parseVmStatAvailableKiB(vmStat.value, memTotalBytes)
  const vmStatError = vmStat.value !== null && memTotalBytes !== null && available === null ? ['vm_stat: unrecognised format'] : []
  return {
    ...emptySample(),
    cpus: sysctl.value?.cpus ?? null,
    load1: sysctl.value?.load1 ?? null,
    cpuBusyPercent: top.value,
    memTotalKiB: memTotalBytes === null || available === null ? null : memTotalBytes / KIB,
    memAvailableKiB: available,
    memPressure: sysctl.value?.memPressure ?? null,
    disks: disks.value ?? [],
    errors: [...errorsOf([sysctl, top, vmStat, disks]), ...vmStatError],
  }
}
