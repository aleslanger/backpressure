// Windows: one PowerShell start reads CPU busy %, the run queue, memory and fixed drives.
// There is no load average and no stall metric; load is estimated (see parse-windows.ts).

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import { WINDOWS_SCRIPT, parseWindows } from './parse-windows'
import { describe, emptySample } from './sample-common'

/** PowerShell and CIM can take seconds to start on a busy machine. */
const POWERSHELL_TIMEOUT_MS = 20_000

// No -ExecutionPolicy: it governs script files, not -Command text.
const POWERSHELL_ARGV = ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command']

export async function takeWindowsSample($: EngineInterface, drives: readonly string[]): Promise<Sample> {
  try {
    const ran = await $.process.run([...POWERSHELL_ARGV, WINDOWS_SCRIPT], { timeoutMs: POWERSHELL_TIMEOUT_MS })
    const parsed = parseWindows(ran.stdout)
    if (parsed === null) {
      return { ...emptySample(), errors: [`powershell exited ${ran.exitCode}, unrecognised output: ${ran.stderr.trim()}`] }
    }
    const wanted = new Set(drives)
    return {
      ...emptySample(),
      cpus: parsed.cpus,
      instantLoad: parsed.loadEstimate,
      isLoadEstimate: true,
      memTotalKiB: parsed.memTotalKiB,
      memAvailableKiB: parsed.memAvailableKiB,
      disks: wanted.size === 0 ? parsed.disks : parsed.disks.filter(d => wanted.has(d.mount)),
    }
  } catch (e) {
    return { ...emptySample(), errors: [`powershell: ${describe(e)}`] }
  }
}
