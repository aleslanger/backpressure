// Pieces every sampler shares: reading one value, running `df`, and an empty sample.

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import { parseDf } from './parse'

const DF_TIMEOUT_MS = 5000

export type Read<T> = { value: T | null; error: string | null }

export const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Every sensor absent; a sampler fills in what it reads. */
export const emptySample = (): Sample => ({
  cpus: null,
  load1: null,
  instantLoad: null,
  isLoadEstimate: false,
  cpuBusyPercent: null,
  oomKills: null,
  memTotalKiB: null,
  memAvailableKiB: null,
  psiMemory: null,
  memPressure: null,
  psiIo: null,
  disks: [],
  errors: [],
})

export const errorsOf = (reads: readonly Read<unknown>[]): string[] =>
  reads.map(r => r.error).filter((e): e is string => e !== null)

export async function readParsed<T>($: EngineInterface, path: string, parse: (t: string) => T | null): Promise<Read<T>> {
  try {
    const value = parse(await $.fs.read(path))
    return value === null ? { value: null, error: `${path}: unrecognised format` } : { value, error: null }
  } catch (e) {
    return { value: null, error: `${path}: ${describe(e)}` }
  }
}

/** POSIX `df -kP` (Linux and macOS); `df` names the binary, absolute where PATH may be thin. */
export async function readDisks($: EngineInterface, df: string, paths: readonly string[]): Promise<Read<Sample['disks']>> {
  if (paths.length === 0) return { value: [], error: null }
  try {
    const ran = await $.process.run([df, '-kP', ...paths], { env: { LC_ALL: 'C' }, timeoutMs: DF_TIMEOUT_MS })
    const { disks, unparsed } = parseDf(ran.stdout)
    const problems = [
      ran.exitCode === 0 ? null : `df exited ${ran.exitCode}: ${ran.stderr.trim()}`,
      unparsed.length === 0 ? null : `df: unrecognised rows: ${unparsed.join(' | ')}`,
    ].filter((p): p is string => p !== null)
    return { value: disks, error: problems.length === 0 ? null : problems.join('; ') }
  } catch (e) {
    return { value: [], error: `df: ${describe(e)}` }
  }
}
