// Which sampler runs, and which disks it watches when the user names none. Pure.

import type { LoadWindow } from './smooth'

export type Platform = 'linux' | 'macos' | 'windows'

/** What `$.session.info()` reports; WSL is Linux, and an unknown system tries Linux's sensors. */
export const toPlatform = (reported: string | undefined): Platform =>
  reported === 'macos' ? 'macos' : reported === 'windows' ? 'windows' : 'linux'

/**
 * Disks watched when `diskPaths` is empty. macOS: the APFS data volume, since `/` is the
 * sealed system volume whose own usage stays tiny; /tmp and /Users live on the data volume.
 * Windows: every local fixed drive (empty list).
 */
const DEFAULT_DISK_PATHS: Readonly<Record<Platform, readonly string[]>> = {
  linux: ['/', '/home', '/tmp'],
  macos: ['/System/Volumes/Data'],
  windows: [],
}

/** Windows needs a PowerShell start per sample, which costs real CPU; sample it less often. */
export const MIN_INTERVAL_SECONDS: Readonly<Record<Platform, number>> = { linux: 2, macos: 2, windows: 30 }

/**
 * How long an instantaneous load reading is averaged over, rising and falling. Linux reads
 * the true run queue, so a short rise shows an overload within seconds and a 1-minute fall
 * rides out bursts. Windows' reading is a rougher estimate and keeps 1 minute both ways.
 * macOS has no instantaneous reading and judges the kernel's own average; its entry is unused.
 */
export const LOAD_WINDOW_MS: Readonly<Record<Platform, LoadWindow>> = {
  linux: { riseMs: 15_000, fallMs: 60_000 },
  macos: { riseMs: 60_000, fallMs: 60_000 },
  windows: { riseMs: 60_000, fallMs: 60_000 },
}

const isPathFor = (platform: Platform, p: string): boolean =>
  platform === 'windows' ? /^[A-Za-z]:\\?$/.test(p) : p.startsWith('/')

/** Normalises "c:" and "C:\" to "C:". */
const normalise = (platform: Platform, p: string): string =>
  platform === 'windows' ? `${p.charAt(0).toUpperCase()}:` : p

export type DiskPaths = { paths: readonly string[]; warning: string | null }

/** The user's `diskPaths` text, or the platform default when it is empty. */
export const resolveDiskPaths = (text: string, platform: Platform): DiskPaths => {
  const words = text.split(/\s+/).filter(p => p !== '')
  if (words.length === 0) return { paths: DEFAULT_DISK_PATHS[platform], warning: null }
  const dropped = words.filter(p => !isPathFor(platform, p))
  const kind = platform === 'windows' ? 'drive letters like C:' : 'absolute paths'
  return {
    paths: words.filter(p => isPathFor(platform, p)).map(p => normalise(platform, p)),
    warning: dropped.length === 0 ? null : `diskPaths: ignoring entries that are not ${kind}: ${dropped.join(' ')}`,
  }
}
