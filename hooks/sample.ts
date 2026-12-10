// Side-effecting sampler: picks the platform's way of reading the machine.

import type { EngineInterface } from 'claude-code'

import type { Sample } from './assess'
import type { Platform } from './platform'
import { takeLinuxSample } from './sample-linux'
import { takeMacSample } from './sample-macos'
import { takeWindowsSample } from './sample-windows'

export async function takeSample($: EngineInterface, platform: Platform, diskPaths: readonly string[]): Promise<Sample> {
  if (platform === 'macos') return takeMacSample($, diskPaths)
  if (platform === 'windows') return takeWindowsSample($, diskPaths)
  return takeLinuxSample($, diskPaths)
}
