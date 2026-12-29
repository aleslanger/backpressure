import { guard } from './protect'
import { describe, expect, test } from 'claude-code/testing'

import { assess, bandItems, fromFindings, modelNote, pressureLevels, signature } from './assess'
import type { Sample } from './assess'
import { DEFAULTS, readConfig } from './config'
import type { EngineInterface } from 'claude-code'

import { MAX_LOOPS, UNHEARD, fromRecord, remember, toRecord } from './heard'
import type { Heard } from './heard'
import { emptyKept, hear, keep } from './kept'
import { decide, reachesModel } from './notify'
import { NO_OOM, OOM_HOLD_MS, observeOom, oomFinding, oomNews } from './oom'
import { parseCpuList, parseDf, parseLoadavg, parseMeminfo, parseOomKills, parsePsi, parseRunQueue } from './parse'
import { parseSysctl, parseTopCpuBusyPercent, parseVmStatAvailableKiB } from './parse-macos'
import { parseWindows } from './parse-windows'
import { LOAD_WINDOW_MS, MIN_INTERVAL_SECONDS, resolveDiskPaths, toPlatform } from './platform'
import { METER_CELLS, meter, rowLines, rowWidth } from './meter'
import { smoothLoad } from './smooth'
import { RECOVERY_MS, RECOVERY_SAMPLES, recoverySamples, stabilise } from './stabilise'
import type { Stable } from './stabilise'

const GIB_KIB = 1024 * 1024
const THRESHOLDS = readConfig({}).thresholds

const calmSample = (over: Partial<Sample> = {}): Sample => ({
  cpus: 16,
  load1: 2,
  instantLoad: null,
  isLoadEstimate: false,
  cpuBusyPercent: null,
  oomKills: null,
  memTotalKiB: 32 * GIB_KIB,
  memAvailableKiB: 16 * GIB_KIB,
  psiMemory: { someAvg10: 0, fullAvg10: 0 },
  memPressure: null,
  psiIo: { someAvg10: 0, fullAvg10: 0 },
  disks: [{ mount: '/', device: '/dev/a', usedPercent: 50, freeBytes: 200 * 1024 ** 3 }],
  errors: [],
  ...over,
})

describe('parse', () => {
  test('parseOomKills reads the count of out-of-memory kills; a kernel without one gives null', () => {
    expect(parseOomKills('nr_free_pages 12\noom_kill 3\npgfault 9\n')).toBe(3)
    expect(parseOomKills('nr_free_pages 12\npgfault 9\n')).toBe(null)
  })

  test('reads 1-minute load', () => {
    expect(parseLoadavg('3.52 2.10 1.00 2/900 1234\n')).toBe(3.52)
  })

  test('counts CPUs from ranges and singles', () => {
    expect(parseCpuList('0-15\n')).toBe(16)
    expect(parseCpuList('0,2-3')).toBe(3)
    expect(parseCpuList('')).toBe(null)
  })

  test('rejects reversed or malformed CPU ranges', () => {
    expect(parseCpuList('5-2')).toBe(null)
    expect(parseCpuList('0-15,5-2')).toBe(null)
    expect(parseCpuList('0-x')).toBe(null)
    expect(parseCpuList('1.5')).toBe(null)
    expect(parseCpuList('0-1-2')).toBe(null)
  })

  test('reads the run queue from /proc/stat, without the reader itself', () => {
    const stat = 'cpu  1 2 3 4\nctxt 99\nprocs_running 9\nprocs_blocked 2\n'
    expect(parseRunQueue(stat)).toBe(10)
  })

  test('an idle run queue holding only the reader is zero', () => {
    expect(parseRunQueue('procs_running 1\nprocs_blocked 0\n')).toBe(0)
  })

  test('a /proc/stat without procs_running is unreadable', () => {
    expect(parseRunQueue('cpu  1 2 3 4\n')).toBe(null)
  })

  test('reads MemTotal and MemAvailable', () => {
    const text = 'MemTotal:       32473188 kB\nMemFree:         1772528 kB\nMemAvailable:   11237868 kB\n'
    expect(parseMeminfo(text)).toEqual({ totalKiB: 32473188, availableKiB: 11237868 })
    expect(parseMeminfo('MemTotal: 1 kB\n')).toBe(null)
  })

  test('reads PSI some/full avg10', () => {
    const text = 'some avg10=12.50 avg60=1.00 avg300=0.00 total=1\nfull avg10=3.25 avg60=0.00 avg300=0.00 total=1\n'
    expect(parsePsi(text)).toEqual({ someAvg10: 12.5, fullAvg10: 3.25 })
    expect(parsePsi('garbage')).toBe(null)
  })

  test('parses df -kP and deduplicates one filesystem mounted twice', () => {
    const text = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      '/dev/nvme0n1p7  475588584 431955536  19400960      96% /',
      '/dev/nvme0n1p7  475588584 431955536  19400960      96% /',
      'tmpfs            16236596   5650176  10586420      35% /mnt/my disk',
    ].join('\n')
    expect(parseDf(text)).toEqual({
      disks: [
        { device: '/dev/nvme0n1p7', freeBytes: 19400960 * 1024, usedPercent: 96, mount: '/' },
        { device: 'tmpfs', freeBytes: 10586420 * 1024, usedPercent: 35, mount: '/mnt/my disk' },
      ],
      unparsed: [],
    })
  })

  test('reports df rows it cannot read instead of dropping them silently', () => {
    const text = [
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      'proc 0 0 0 - /proc',
      '/dev/a 100 50 50 50% /',
    ].join('\n')
    const result = parseDf(text)
    expect(result.disks.map(d => d.mount)).toEqual(['/'])
    expect(result.unparsed).toEqual(['proc 0 0 0 - /proc'])
  })

  test('keeps separate tmpfs mounts that share the device name', () => {
    const text = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      'tmpfs            16236596   5741956  10494640      36% /tmp',
      'tmpfs            16236592      5264  16231328       1% /dev/shm',
    ].join('\n')
    expect(parseDf(text).disks.map(d => d.mount)).toEqual(['/tmp', '/dev/shm'])
  })

  test('keeps a filesystem with negative available blocks', () => {
    const text = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 100000 99000 -4000 105% /\n'
    const { disks } = parseDf(text)
    expect(disks).toEqual([{ device: '/dev/a', freeBytes: -4000 * 1024, usedPercent: 105, mount: '/' }])
    expect(assess(calmSample({ disks }), THRESHOLDS).level).toBe('crit')
  })
})

describe('assess', () => {
  test('a calm machine is ok and its band shows CPU, memory and disks', () => {
    const a = assess(calmSample(), THRESHOLDS)
    expect(a.level).toBe('ok')
    expect(bandItems(a)).toEqual([
      { level: 'ok', label: 'CPU', fraction: 2 / 16, value: '13%' },
      { level: 'ok', label: 'RAM', fraction: 0.5, value: '50%' },
      { level: 'ok', label: 'Disk /', fraction: 0.5, value: '50%' },
    ])
    expect(signature(a)).toBe('')
  })


  test('the band marks each resource under pressure by its level', () => {
    const disk = { mount: '/', device: '/dev/a', usedPercent: 98, freeBytes: 18 * 1024 ** 3 }
    const a = assess(calmSample({ load1: 20, disks: [disk] }), THRESHOLDS)
    expect(bandItems(a)).toEqual([
      { level: 'warn', label: 'CPU', fraction: 20 / 16, value: '125%' },
      { level: 'ok', label: 'RAM', fraction: 0.5, value: '50%' },
      { level: 'crit', label: 'Disk /', fraction: 0.98, value: '98%' },
    ])
  })

  test('a quiet stall sensor stays off the band; a calm disk stays on it', () => {
    const labels = bandItems(assess(calmSample(), THRESHOLDS)).map(i => i.label)
    expect(labels).not.toContain('RAM stall')
    expect(labels).not.toContain('IO stall')
    expect(labels).toContain('Disk /')
  })

  test('with no readings at all the band is empty', () => {
    const none = calmSample({ cpus: null, memTotalKiB: null, psiMemory: null, psiIo: null, disks: [] })
    expect(bandItems(assess(none, THRESHOLDS))).toEqual([])
  })

  test('disk at 96% warns, at 98% is critical', () => {
    const warnDisk = { mount: '/', device: '/dev/a', usedPercent: 96, freeBytes: 18 * 1024 ** 3 }
    expect(assess(calmSample({ disks: [warnDisk] }), THRESHOLDS).level).toBe('warn')
    const critDisk = { ...warnDisk, usedPercent: 98 }
    expect(assess(calmSample({ disks: [critDisk] }), THRESHOLDS).level).toBe('crit')
  })

  test('a small, nearly empty filesystem stays quiet despite little free space', () => {
    const tmpfs = { mount: '/tmp', device: 'tmpfs', usedPercent: 1, freeBytes: 1 * 1024 ** 3 }
    expect(assess(calmSample({ disks: [tmpfs] }), THRESHOLDS).level).toBe('ok')
  })

  test('free space under the floor turns a warning disk critical', () => {
    const disk = { mount: '/data', device: '/dev/b', usedPercent: 92, freeBytes: 1 * 1024 ** 3 }
    expect(assess(calmSample({ disks: [disk] }), THRESHOLDS).level).toBe('crit')
    const roomy = { ...disk, freeBytes: 40 * 1024 ** 3 }
    expect(assess(calmSample({ disks: [roomy] }), THRESHOLDS).level).toBe('warn')
  })

  test('load per CPU drives the cpu level', () => {
    expect(assess(calmSample({ load1: 20 }), THRESHOLDS).level).toBe('warn')
    expect(assess(calmSample({ load1: 40 }), THRESHOLDS).level).toBe('crit')
  })

  test('memory: low MemAvailable or a full memory stall is critical', () => {
    expect(assess(calmSample({ memAvailableKiB: 1 * GIB_KIB }), THRESHOLDS).level).toBe('crit')
    expect(assess(calmSample({ psiMemory: { someAvg10: 30, fullAvg10: 0 } }), THRESHOLDS).level).toBe('warn')
    expect(assess(calmSample({ psiMemory: { someAvg10: 30, fullAvg10: 25 } }), THRESHOLDS).level).toBe('crit')
  })

  test('memory PSI still reports pressure when meminfo is unavailable', () => {
    const a = assess(calmSample({
      memTotalKiB: null,
      memAvailableKiB: null,
      psiMemory: { someAvg10: 30, fullAvg10: 25 },
    }), THRESHOLDS)
    expect(a.level).toBe('crit')
    expect(modelNote(a)).toContain('memory-heavy jobs')
  })

  test('missing sensors are skipped, not treated as pressure', () => {
    const a = assess(calmSample({ cpus: null, psiIo: null, memTotalKiB: null, disks: [] }), THRESHOLDS)
    expect(a.level).toBe('ok')
  })

  test('the model note names the problem and advice; recovery says so', () => {
    const a = assess(calmSample({ load1: 40 }), THRESHOLDS)
    const note = modelNote(a)
    expect(note).toContain('CRIT')
    expect(note).toContain('cpu load 40.0/16 cores')
    expect(note).toContain('parallel builds')
    expect(modelNote(assess(calmSample(), THRESHOLDS))).toContain('back to normal')
  })

  test('pressureLevels lists only resources under pressure', () => {
    expect([...pressureLevels(assess(calmSample({ load1: 20 }), THRESHOLDS))]).toEqual([['cpu', 'warn']])
  })

  test('a note that restates the state after a compaction says its list is complete', () => {
    const a = assess(calmSample({ load1: 40 }), THRESHOLDS)
    const complete = 'This list is complete: constraints from earlier notes about any other resource no longer apply.'

    expect(modelNote(a, undefined, true)).toContain(`- cpu load 40.0/16 cores [crit]\n${complete}\nPlease: `)
    expect(modelNote(a)).not.toContain('This list is complete')
  })

  test('a first note carries no change marks', () => {
    expect(modelNote(assess(calmSample({ load1: 40 }), THRESHOLDS))).toContain('- cpu load 40.0/16 cores [crit]')
  })

  test('a later note marks what is new, worse, eased and unchanged', () => {
    const disk = (mount: string, usedPercent: number): Sample['disks'][number] =>
      ({ mount, device: '/dev/a', usedPercent, freeBytes: 200 * 1024 ** 3 })
    const before = assess(calmSample({ load1: 40, disks: [disk('/', 92), disk('/data', 92)] }), THRESHOLDS)
    const after = assess(calmSample({ load1: 20, memAvailableKiB: 1 * GIB_KIB, disks: [disk('/', 98), disk('/data', 92)] }), THRESHOLDS)

    const note = modelNote(after, pressureLevels(before))

    expect(note).toContain('- cpu load 20.0/16 cores [warn, was crit]')
    expect(note).toContain('- memory 1.0G available (3%) [crit, new]')
    expect(note).toContain('- disk / 98% used (200.0G free) [crit, was warn]')
    expect(note).toContain('- disk /data 92% used (200.0G free) [warn, unchanged]')
  })

  test('a resource that recovered while another stays is named as back to normal', () => {
    const fullDisk = { mount: '/', device: '/dev/a', usedPercent: 98, freeBytes: 18 * 1024 ** 3 }
    const before = assess(calmSample({ load1: 40, disks: [fullDisk] }), THRESHOLDS)
    const after = assess(calmSample({ disks: [fullDisk] }), THRESHOLDS)

    const note = modelNote(after, pressureLevels(before))

    expect(note).toContain('- cpu load 2.0/16 cores [back to normal; its earlier constraint no longer applies]')
    expect(note).toContain('- disk / 98% used (18.0G free) [crit, unchanged]')
    expect(note).not.toContain('parallel builds')
  })

  test('a recovered resource is not said to lift a constraint that another of its kind still gives', () => {
    const stalled = { someAvg10: 30, fullAvg10: 0 }
    const before = assess(calmSample({ memAvailableKiB: 1 * GIB_KIB, psiMemory: stalled }), THRESHOLDS)
    const after = assess(calmSample({ psiMemory: stalled }), THRESHOLDS)

    const note = modelNote(after, pressureLevels(before))

    expect(note).toMatch(/- memory \S+ available \(\d+%\) \[back to normal\]\n/)
    expect(note).toContain('avoid memory-heavy jobs')
  })

  test('a recovered resource with no reading left is named by its key', () => {
    const a = assess(calmSample({ load1: 40 }), THRESHOLDS)
    expect(modelNote(a, new Map([['disk:/gone', 'warn']]))).toContain('- disk:/gone [back to normal')
  })

  test('a reminder marks every line unchanged', () => {
    const a = assess(calmSample({ load1: 40 }), THRESHOLDS)
    expect(modelNote(a, pressureLevels(a))).toContain('- cpu load 40.0/16 cores [crit, unchanged]')
  })
})

describe('stabilise', () => {
  const run = (loads: readonly number[]): Stable | null =>
    loads.reduce<Stable | null>((prev, load1) => stabilise(prev, assess(calmSample({ load1 }), THRESHOLDS)), null)
  const WARN_LOAD = 20
  const CALM_LOAD = 2

  test('a rise shows at once', () => {
    expect(run([CALM_LOAD, WARN_LOAD])?.assessment.level).toBe('warn')
  })

  test('a fall shows only after it has lasted the recovery samples', () => {
    const calmTail = (n: number): number[] => Array.from({ length: n }, () => CALM_LOAD)
    expect(run([WARN_LOAD, ...calmTail(RECOVERY_SAMPLES - 1)])?.assessment.level).toBe('warn')
    expect(run([WARN_LOAD, ...calmTail(RECOVERY_SAMPLES)])?.assessment.level).toBe('ok')
  })

  test('warning samples count toward leaving critical, but not toward normal', () => {
    const path = [40, WARN_LOAD, WARN_LOAD, CALM_LOAD]
    expect(run(path)?.assessment.level).toBe('warn')
    expect(run([...path, CALM_LOAD])?.assessment.level).toBe('warn')
    expect(run([...path, CALM_LOAD, CALM_LOAD])?.assessment.level).toBe('ok')
  })

  test('a missing disk preserves its alert and interrupts the recovery streak', () => {
    const disk = { mount: '/', device: '/dev/a', freeBytes: 200 * 1024 ** 3 }
    const full = assess(calmSample({ disks: [{ ...disk, usedPercent: 98 }] }), THRESHOLDS)
    const calm = assess(calmSample(), THRESHOLDS)
    const missing = assess(calmSample({ disks: [] }), THRESHOLDS)
    const beforeFailure = stabilise(stabilise(stabilise(null, full), calm), calm)
    let stable = stabilise(beforeFailure, missing)
    expect(signature(stable.assessment)).toBe(signature(full))
    expect(bandItems(stable.assessment)).toContainEqual({ level: 'crit', label: 'Disk /', fraction: 0.5, value: '50% (stale)' })
    expect(modelNote(stable.assessment)).toContain('unavailable')
    for (let i = 0; i < RECOVERY_SAMPLES - 1; i++) stable = stabilise(stable, calm)
    expect(stable.assessment.level).toBe('crit')
    expect(stabilise(stable, calm).assessment.level).toBe('ok')
  })

  test('healthy PSI does not clear a low-memory alert while meminfo is missing', () => {
    const lowMemory = assess(calmSample({ memAvailableKiB: 1 }), THRESHOLDS)
    const missing = assess(calmSample({ memTotalKiB: null, memAvailableKiB: null }), THRESHOLDS)
    const stable = stabilise(stabilise(null, lowMemory), missing)
    expect(stable.assessment.level).toBe('crit')
  })

  test('the recovery hold spans the same time at any interval, never under the floor', () => {
    expect(recoverySamples(5_000) * 5_000).toBeGreaterThanOrEqual(RECOVERY_MS)
    expect(recoverySamples(15_000)).toBe(RECOVERY_SAMPLES)
    expect(recoverySamples(30_000)).toBe(RECOVERY_SAMPLES)
  })

  test('a longer hold keeps the alert through more lower samples', () => {
    const samples = RECOVERY_SAMPLES + 2
    const step = (prev: Stable | null, load1: number): Stable => stabilise(prev, assess(calmSample({ load1 }), THRESHOLDS), samples)
    const calm = Array.from({ length: samples - 1 }, () => CALM_LOAD)
    const held = calm.reduce<Stable>(step, step(null, WARN_LOAD))
    expect(held.assessment.level).toBe('warn')
    expect(step(held, CALM_LOAD).assessment.level).toBe('ok')
  })

  test('a value flapping around the threshold keeps one signature', () => {
    const flaps = [WARN_LOAD, CALM_LOAD, WARN_LOAD, CALM_LOAD, WARN_LOAD, CALM_LOAD]
    const signatures = flaps.map((_, i) => signature(run(flaps.slice(0, i + 1))?.assessment ?? assess(calmSample(), THRESHOLDS)))
    expect(new Set(signatures).size).toBe(1)
  })

  test('the stabilised finding carries the current numbers', () => {
    const text = run([WARN_LOAD, CALM_LOAD])?.assessment.findings.find(f => f.resource === 'cpu')?.text
    expect(text).toBe('cpu load 2.0/16 cores')
  })
})

describe('out-of-memory kills', () => {
  const T0 = 1_000_000
  const baseline = observeOom(NO_OOM, 7, T0)
  const killed = observeOom(baseline, 8, T0)

  test('the first reading is a baseline: kills from before are not told', () => {
    expect(oomFinding(baseline, T0)).toBe(null)
    expect(oomNews(baseline, undefined, 0, T0)).toBe(null)
  })

  test('a rise shows as critical until the hold has passed', () => {
    expect(oomFinding(killed, T0)).toEqual({
      resource: 'memory:oom',
      level: 'crit',
      text: 'out of memory: the kernel killed 1 process in the last 2 minutes',
      gauge: { label: 'OOM', fraction: null, value: '1 killed' },
    })
    expect(oomFinding(killed, T0 + OOM_HOLD_MS - 1)?.level).toBe('crit')
    expect(oomFinding(killed, T0 + OOM_HOLD_MS)).toBe(null)
  })

  test('kills inside the hold add up; one after it starts a new count', () => {
    const again = T0 + 60_000
    const twice = observeOom(killed, 10, again)
    expect(oomFinding(twice, again)?.text).toBe('out of memory: the kernel killed 3 processes, the latest in the last 2 minutes')

    const later = again + OOM_HOLD_MS
    const quiet = observeOom(twice, 10, later - 5_000)
    expect(oomFinding(observeOom(quiet, 11, later), later)?.text).toContain('killed 1 process in')
  })

  test('the hold counts from the reading before the kill, so "in the last 2 minutes" is true at any sampling interval', () => {
    const slowRead = T0 + 300_000
    const afterLongGap = observeOom(baseline, 8, slowRead)
    expect(oomFinding(afterLongGap, slowRead)).toBe(null)
    expect(oomNews(afterLongGap, undefined, 0, slowRead)).toBe(null)
    expect(oomNews(afterLongGap, undefined, 1, slowRead)?.text).toContain('while this command ran')

    const afterShortGap = observeOom(observeOom(baseline, 7, slowRead - 5_000), 8, slowRead)
    expect(oomFinding(afterShortGap, slowRead)?.level).toBe('crit')
    expect(oomFinding(afterShortGap, slowRead - 5_000 + OOM_HOLD_MS)).toBe(null)
  })

  test('a reading no higher than the last changes nothing, so a late read cannot count a kill twice', () => {
    const watch = observeOom(baseline, 9, T0)
    expect(observeOom(watch, 8, T0 + 1)).toEqual(watch)
    expect(observeOom(watch, 9, T0 + 1)).toEqual({ ...watch, readAt: T0 + 1 })
    expect(oomFinding(observeOom(observeOom(watch, 8, T0 + 1), 9, T0 + 2), T0 + 2)?.text).toContain('killed 2 processes')
  })

  test('without a counter there is nothing to show or tell', () => {
    expect(oomFinding(NO_OOM, T0)).toBe(null)
    expect(oomNews(NO_OOM, undefined, 1, T0)).toBe(null)
  })

  test('a loop is told a recent kill once, and again only when a new run of kills starts', () => {
    expect(oomNews(killed, undefined, 0, T0)?.text).toBe('out of memory: the kernel killed 1 process in the last 2 minutes')
    expect(oomNews(killed, 8, 0, T0)).toBe(null)

    // A neighbour that keeps being killed is one run: it is not told kill by kill.
    const sameRun = observeOom(killed, 9, T0 + 30_000)
    expect(oomNews(sameRun, 8, 0, T0 + 30_000)).toBe(null)

    const later = T0 + 30_000 + OOM_HOLD_MS
    expect(oomNews(sameRun, undefined, 0, later)).toBe(null)
    const quiet = observeOom(sameRun, 9, later - 5_000)
    expect(oomNews(observeOom(quiet, 10, later), 8, 0, later)?.level).toBe('crit')
  })

  test('a kill while a loop\'s own command ran is told with its result, however long ago it was', () => {
    const muchLater = T0 + OOM_HOLD_MS * 3

    expect(oomNews(killed, undefined, 1, muchLater)).toEqual({
      resource: 'memory:oom',
      level: 'crit',
      text: 'out of memory: the kernel killed 1 process while this command ran',
      gauge: { label: 'OOM', fraction: null, value: '1 killed' },
    })
    expect(oomNews(observeOom(killed, 10, T0 + 1), 8, 2, T0 + 1)?.text).toBe('out of memory: the kernel killed 2 processes while this command ran')
  })

  test('two commands of one loop that ran through the same kill tell it once', () => {
    expect(oomNews(killed, 8, 1, T0)).toBe(null)
  })

  test('the note tells an agent not to rerun the killed command unchanged', () => {
    const kill = oomNews(killed, undefined, 1, T0)
    const findings = [...assess(calmSample(), THRESHOLDS).findings, ...(kill === null ? [] : [kill])]

    const note = modelNote(fromFindings(findings))

    expect(note).toContain('CRIT')
    expect(note).toContain('exit code 137')
    expect(note).toContain('do not rerun it unchanged')
  })
})

describe('what a loop has heard', () => {
  const pressure = assess(calmSample({ load1: 40 }), THRESHOLDS)
  const told = decide(undefined, { signature: signature(pressure), level: pressure.level, levels: pressureLevels(pressure) }, 5_000, 600_000).told
  const warned: Heard = { told, killCount: 3, isWarned: true, isStale: false }
  const MAIN = 'main'

  test('is kept with the conversation and read back as it was, without the kill count', () => {
    const loops = new Map([[MAIN, warned], ['sub-1', { ...UNHEARD, isWarned: true, isStale: true }]])

    const record = toRecord('s1', loops)

    expect(record).toEqual({
      sessionId: 's1',
      loops: {
        main: { levels: { cpu: 'crit' }, at: 5_000, isWarned: true, isStale: false },
        'sub-1': { levels: null, at: 0, isWarned: true, isStale: true },
      },
    })
    // Through JSON, as a transcript holds it.
    const back = fromRecord(JSON.parse(JSON.stringify(record)), 's1')
    expect(back.get(MAIN)).toEqual({ ...warned, killCount: undefined })
    expect(back.get('sub-1')).toEqual({ ...UNHEARD, isWarned: true, isStale: true })
  })

  test('a record of another conversation, or a value that is no record, is not taken over', () => {
    const record = toRecord('s1', new Map([[MAIN, warned]]))

    expect(fromRecord(record, 's2').size).toBe(0)
    expect(fromRecord(undefined, 's1').size).toBe(0)
    expect(fromRecord('disk crit', 's1').size).toBe(0)
    expect(fromRecord({ sessionId: 's1', loops: [] }, 's1').size).toBe(0)
  })

  test('an entry the mod did not write is left out, and the rest kept', () => {
    const loops = {
      main: { levels: { cpu: 'crit' }, at: 5_000, isWarned: true, isStale: false },
      wrongLevel: { levels: { cpu: 'purple' }, at: 1, isWarned: true, isStale: false },
      wrongTime: { levels: null, at: 'soon', isWarned: true, isStale: false },
      wrongFlag: { levels: null, at: 1, isWarned: 'yes', isStale: false },
      notAnEntry: 7,
    }

    expect([...fromRecord({ sessionId: 's1', loops }, 's1').keys()]).toEqual([MAIN])
  })

  test('a loop with nothing left to remember is dropped', () => {
    const loops = new Map([['sub-1', warned]])

    remember(loops, 'sub-1', UNHEARD, MAIN)

    expect(loops.size).toBe(0)
  })

  test('a record whose conversation is not in question is taken whatever id it bears, as a fork brings it', () => {
    const record = toRecord('parent', new Map([[MAIN, warned]]))
    expect(fromRecord(record, null).get(MAIN)?.isWarned).toBe(true)
  })

  test('past the cap the loop that heard something longest ago gives way', () => {
    const loops = new Map<string, Heard>()
    for (let i = 1; i <= MAX_LOOPS; i += 1) remember(loops, `agent-${i}`, warned, MAIN)
    remember(loops, 'agent-1', { ...warned, isStale: true }, MAIN)

    expect(remember(loops, 'late', warned, MAIN)).toBe('agent-2')
    expect(loops.has('agent-1')).toBe(true)
  })

  test('past the cap the oldest loop gives way, never the main loop', () => {
    const loops = new Map<string, Heard>()
    remember(loops, MAIN, warned, MAIN)
    for (let i = 1; i <= MAX_LOOPS; i += 1) remember(loops, `agent-${i}`, warned, MAIN)

    expect(loops.size).toBe(MAX_LOOPS)
    expect(loops.has(MAIN)).toBe(true)
    expect(loops.has('agent-1')).toBe(false)
    expect(loops.has(`agent-${MAX_LOOPS}`)).toBe(true)
  })
})

describe('whose call a note may go out with', () => {
  // The origins as a real session (2.1.358) raised them.
  const engine = { plugin: 'engine', tier: 'core' }
  const pluginsOwnCall = { plugin: 'kept-probe', tier: 'user', pluginId: 'kept-probe@inline' }
  const agentThePluginSpawned = { plugin: 'kept-probe', tier: 'user' }

  test('a call of any loop is read by a model, that of an agent a plugin spawned included', () => {
    expect(reachesModel(engine, undefined)).toBe(true)
    expect(reachesModel(engine, 'sub-1')).toBe(true)
    expect(reachesModel(agentThePluginSpawned, 'sub-1')).toBe(true)
  })

  test('a call a plugin made itself goes back to that plugin, whichever loop it was made in', () => {
    expect(reachesModel(pluginsOwnCall, undefined)).toBe(false)
    expect(reachesModel(pluginsOwnCall, 'sub-1')).toBe(false)
  })
})

describe('the kept copy of what loops heard', () => {
  test('a write that failed is tried again', async () => {
    let isBroken = true
    const written: unknown[] = []
    const logs: string[] = []
    const engine = {
      state: {
        set: async (_: unknown, value: unknown) => {
          if (isBroken) throw new Error('state broke')
          written.push(value)
        },
      },
      ui: { log: (text: string) => { logs.push(text) } },
    } as unknown as EngineInterface
    const kept = { ...emptyKept(), sessionId: 's1' }
    hear(kept, 'main', { ...UNHEARD, isWarned: true }, 'main')

    await keep(engine, kept)
    isBroken = false
    await keep(engine, kept)

    expect(logs.join()).toContain('state broke')
    expect(written.length).toBe(1)
  })
})

describe('decide', () => {
  const REMIND = 600_000
  const warn = { signature: 'disk:/=warn', level: 'warn' as const, levels: new Map([['disk:/', 'warn' as const]]) }
  const crit = { signature: 'disk:/=crit', level: 'crit' as const, levels: new Map([['disk:/', 'crit' as const]]) }
  const ok = { signature: '', level: 'ok' as const, levels: new Map<string, never>() }

  test('a new loop on a calm machine hears nothing', () => {
    expect(decide(undefined, ok, 0, REMIND)).toEqual({ send: false, told: undefined })
  })

  test('a new loop under pressure is told once', () => {
    const first = decide(undefined, warn, 0, REMIND)
    expect(first.send).toBe(true)
    expect(decide(first.told, warn, 1000, REMIND).send).toBe(false)
  })

  test('a change is told, recovery included, and recovery forgets the loop', () => {
    const told = decide(undefined, warn, 0, REMIND).told
    expect(decide(told, crit, 10, REMIND).send).toBe(true)
    expect(decide(told, ok, 10, REMIND)).toEqual({ send: true, told: undefined })
  })

  test('a steady critical state is repeated after the reminder interval only', () => {
    const told = decide(undefined, crit, 0, REMIND).told
    expect(decide(told, crit, REMIND - 1, REMIND).send).toBe(false)
    expect(decide(told, crit, REMIND, REMIND).send).toBe(true)
  })

  test('a steady warning is not repeated', () => {
    const told = decide(undefined, warn, 0, REMIND).told
    expect(decide(told, warn, REMIND * 10, REMIND).send).toBe(false)
  })

  test('after a compaction a warned loop is told the state even when calm', () => {
    expect(decide(undefined, ok, 0, REMIND, true)).toEqual({ send: true, told: undefined })
  })
})

describe('config', () => {
  test('the machine is sampled every 5 s by default', () => {
    expect(readConfig({}).intervalMs).toBe(5_000)
  })

  test('defaults apply and interval has a floor, with a warning', () => {
    const c = readConfig({ intervalSeconds: 0 })
    expect(c.intervalMs).toBe(2000)
    expect(c.warnings.join('\n')).toContain('intervalSeconds=0')
    expect(c.diskPathsText).toBe('')
    expect(c.thresholds.diskUsedPercentWarn).toBe(DEFAULTS.diskUsedPercentWarn)
  })

  test('defaults give no warnings', () => {
    expect(readConfig({}).warnings).toEqual([])
  })

  test('the critical reminder has a floor of one minute', () => {
    const c = readConfig({ remindMinutes: 0 })
    expect(c.remindMs).toBe(60_000)
    expect(c.warnings.join('\n')).toContain('remindMinutes=0')
  })

  test('a warn/crit pair out of order falls back to its defaults', () => {
    const c = readConfig({ diskUsedPercentWarn: 99, diskUsedPercentCrit: 95, memAvailablePercentWarn: 5, memAvailablePercentCrit: 10 })
    expect(c.thresholds.diskUsedPercentWarn).toBe(DEFAULTS.diskUsedPercentWarn)
    expect(c.thresholds.diskUsedPercentCrit).toBe(DEFAULTS.diskUsedPercentCrit)
    expect(c.thresholds.memAvailablePercentWarn).toBe(DEFAULTS.memAvailablePercentWarn)
    expect(c.warnings).toHaveLength(2)
  })

  test('negative thresholds fall back to their defaults, with a warning', () => {
    const c = readConfig({ psiWarn: -1, diskFreeGiBCrit: -5, loadPerCpuWarn: -1 })
    expect(c.thresholds.psiWarn).toBe(DEFAULTS.psiWarn)
    expect(c.thresholds.diskFreeGiBCrit).toBe(DEFAULTS.diskFreeGiBCrit)
    expect(c.thresholds.loadPerCpuWarn).toBe(DEFAULTS.loadPerCpuWarn)
    expect(c.warnings.join('\n')).toContain('psiWarn=-1')
    expect(c.warnings.join('\n')).toContain('diskFreeGiBCrit=-5')
  })

  test('a warn/crit pair in order is kept', () => {
    const c = readConfig({ loadPerCpuWarn: 0.5, loadPerCpuCrit: 0.8 })
    expect(c.thresholds.loadPerCpuWarn).toBe(0.5)
    expect(c.thresholds.loadPerCpuCrit).toBe(0.8)
  })
})

describe('platform', () => {
  test('WSL and unknown systems use the Linux sensors', () => {
    expect(toPlatform('wsl')).toBe('linux')
    expect(toPlatform('unknown')).toBe('linux')
    expect(toPlatform(undefined)).toBe('linux')
    expect(toPlatform('macos')).toBe('macos')
    expect(toPlatform('windows')).toBe('windows')
  })

  test('an empty diskPaths picks the platform default', () => {
    expect(resolveDiskPaths('', 'linux').paths).toEqual(['/', '/home', '/tmp'])
    expect(resolveDiskPaths('  ', 'macos').paths).toEqual(['/System/Volumes/Data'])
    expect(resolveDiskPaths('', 'windows').paths).toEqual([])
  })

  test('relative paths are dropped on Linux and macOS, with a warning', () => {
    const r = resolveDiskPaths(' /  data  /srv ', 'linux')
    expect(r.paths).toEqual(['/', '/srv'])
    expect(r.warning).toContain('not absolute paths: data')
  })

  test('Windows takes drive letters and normalises them', () => {
    const r = resolveDiskPaths('c: D:\\ /tmp', 'windows')
    expect(r.paths).toEqual(['C:', 'D:'])
    expect(r.warning).toContain('not drive letters like C:: /tmp')
  })

  test('Windows samples at most every 30 s', () => {
    expect(MIN_INTERVAL_SECONDS.windows).toBe(30)
  })
})

// The macOS and Windows fixtures below are written from the tools' documented output
// formats, not captured on a real machine: they pin the parsers, not the platforms.
describe('macOS parsers', () => {
  const SYSCTL = [
    'hw.logicalcpu: 10',
    'vm.loadavg: { 2.31 2.45 2.60 }',
    'hw.memsize: 17179869184',
    'kern.memorystatus_vm_pressure_level: 2',
  ].join('\n')

  test('reads CPUs, load, memory size and the pressure level', () => {
    expect(parseSysctl(SYSCTL)).toEqual({ cpus: 10, load1: 2.31, memTotalBytes: 17179869184, memPressure: 'warn' })
  })

  test('a missing or unknown sysctl value is null, not pressure', () => {
    const r = parseSysctl('hw.logicalcpu: 8\nkern.memorystatus_vm_pressure_level: 3\n')
    expect(r).toEqual({ cpus: 8, load1: null, memTotalBytes: null, memPressure: null })
  })

  test('estimates available memory from vm_stat', () => {
    const VM_STAT = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               10000.',
      'Pages wired down:                        100000.',
      'Pages purgeable:                          10000.',
      'Anonymous pages:                         300000.',
      'Pages occupied by compressor:             50000.',
    ].join('\n')
    const total = 16 * 1024 ** 3
    const usedPages = 300000 - 10000 + 100000 + 50000
    expect(parseVmStatAvailableKiB(VM_STAT, total)).toBe((total - usedPages * 16384) / 1024)
    expect(parseVmStatAvailableKiB('Pages free: 1.', total)).toBe(null)
  })

  test('reads CPU busy % from the second top sample, not the one since boot', () => {
    const TOP = [
      'Load Avg: 4.74, 10.54, 22.28 ',
      'CPU usage: 40.0% user, 20.0% sys, 40.0% idle ',
      'Load Avg: 4.74, 10.54, 22.28 ',
      'CPU usage: 14.00% user, 10.00% sys, 76.00% idle ',
    ].join('\n')
    expect(parseTopCpuBusyPercent(TOP)).toBe(24)
    expect(parseTopCpuBusyPercent('Load Avg: 1, 1, 1')).toBe(null)
  })

  test('the CPU meter shows the measured busy %, the level still follows load', () => {
    const a = assess(calmSample({ cpus: 10, load1: 105.3, cpuBusyPercent: 100 }), THRESHOLDS)
    expect(a.level).toBe('crit')
    expect(a.summary).toContain('cpu load 105.3/10 cores')
    expect(bandItems(a)[0]?.value).toBe('100%')
    expect(bandItems(assess(calmSample({ cpuBusyPercent: 24.1 }), THRESHOLDS))[0]?.value).toBe('24%')
  })

  test('the kernel pressure level becomes a memory finding', () => {
    const a = assess(calmSample({ memPressure: 'crit' }), THRESHOLDS)
    expect(a.level).toBe('crit')
    expect(modelNote(a)).toContain('memory-heavy jobs')
  })
})

describe('Windows parser', () => {
  const JSON_OUT = JSON.stringify({
    cpus: 8,
    cpuPercent: 50,
    queue: 2,
    memTotalKiB: 16 * GIB_KIB,
    memFreeKiB: 4 * GIB_KIB,
    disks: [{ id: 'C:', size: 500 * 1024 ** 3, free: 25 * 1024 ** 3 }],
  })

  test('estimates load from busy % and the run queue, and reads drives', () => {
    expect(parseWindows(JSON_OUT)).toEqual({
      cpus: 8,
      loadEstimate: 6,
      memTotalKiB: 16 * GIB_KIB,
      memAvailableKiB: 4 * GIB_KIB,
      disks: [{ mount: 'C:', device: 'C:', freeBytes: 25 * 1024 ** 3, usedPercent: 95 }],
    })
  })

  test('a single drive written as a bare object is still read', () => {
    const single = JSON.stringify({ cpus: 4, cpuPercent: 10, queue: 0, memTotalKiB: 100, memFreeKiB: 50, disks: { id: 'D:', size: 100, free: 50 } })
    expect(parseWindows(single)?.disks.map(d => d.mount)).toEqual(['D:'])
  })

  test('a missing run queue (perf counters off) still gives a sample', () => {
    const noQueue = JSON.stringify({ cpus: 4, cpuPercent: 50, queue: null, memTotalKiB: 100, memFreeKiB: 50, disks: [] })
    expect(parseWindows(noQueue)?.loadEstimate).toBe(2)
  })

  test('anything else is unreadable, not pressure', () => {
    expect(parseWindows('')).toBe(null)
    expect(parseWindows('Get-CimInstance : Access denied')).toBe(null)
    expect(parseWindows(JSON.stringify({ cpus: 0, cpuPercent: 1, memTotalKiB: 1, memFreeKiB: 1 }))).toBe(null)
  })

  test('an estimated load is labelled as one', () => {
    const a = assess(calmSample({ load1: 40, isLoadEstimate: true }), THRESHOLDS)
    expect(a.summary).toContain('cpu load ~40.0/16 cores')
    expect(bandItems(a)[0]?.value).toBe('~250%')
  })
})

describe('smoothLoad', () => {
  const WINDOWS_WINDOW_MS = LOAD_WINDOW_MS.windows

  test('the first reading is taken as is', () => {
    expect(smoothLoad(null, 12, 30_000, WINDOWS_WINDOW_MS)).toBe(12)
  })

  test('a single spike moves the average only part of the way', () => {
    const after = smoothLoad(2, 40, 30_000, WINDOWS_WINDOW_MS)
    expect(after).toBeGreaterThan(2)
    expect(after).toBeLessThan(20)
  })

  test('Linux follows a rise sooner than Windows', () => {
    expect(smoothLoad(2, 40, 5_000, LOAD_WINDOW_MS.linux)).toBeGreaterThan(smoothLoad(2, 40, 5_000, WINDOWS_WINDOW_MS))
  })

  test('Linux lets a fall through more slowly than a rise', () => {
    const rise = smoothLoad(2, 40, 5_000, LOAD_WINDOW_MS.linux) - 2
    const fall = 40 - smoothLoad(40, 2, 5_000, LOAD_WINDOW_MS.linux)
    expect(fall).toBeLessThan(rise)
  })

  test('from idle, a sustained jump to twice the cores crosses the warning within three default samples on Linux', () => {
    const cpus = 16
    const intervalMs = DEFAULTS.intervalSeconds * 1000
    const step = (prev: number): number => smoothLoad(prev, 2 * cpus, intervalMs, LOAD_WINDOW_MS.linux)
    expect(step(step(step(0))) / cpus).toBeGreaterThanOrEqual(THRESHOLDS.loadPerCpuWarn)
  })
})

describe('meter', () => {
  test('fills whole cells, then one partial eighth, then leaves the track', () => {
    expect(meter(0, 6)).toEqual({ filled: '', track: '░░░░░░' })
    expect(meter(0.5, 6)).toEqual({ filled: '███', track: '░░░' })
    expect(meter(0.91, 6)).toEqual({ filled: '█████▌', track: '' })
    expect(meter(1, 6)).toEqual({ filled: '██████', track: '' })
  })

  test('clamps out-of-range and non-finite fractions', () => {
    expect(meter(2.5, 4)).toEqual({ filled: '████', track: '' })
    expect(meter(-1, 4)).toEqual({ filled: '', track: '░░░░' })
    expect(meter(Number.NaN, 4)).toEqual({ filled: '', track: '░░░░' })
  })

  test('meters make the row wider', () => {
    const items = [
      { level: 'ok' as const, label: 'CPU', fraction: 0.3, value: '30%' },
      { level: 'warn' as const, label: 'Disk /', fraction: 0.91, value: '91%' },
    ]
    expect(rowWidth(items, true)).toBe(rowWidth(items, false) + 2 * (METER_CELLS + 1))
  })
})

describe('rowLines', () => {
  const disk = { level: 'warn' as const, label: 'Disk /', fraction: 0.91, value: '91%' }
  const cpu = { level: 'ok' as const, label: 'CPU', fraction: 0.5, value: '50%' }

  test('a warning item: mark, plain label, coloured fill, dim track, coloured value', () => {
    expect(rowLines([cpu, disk], 200, 1)).toEqual([[
      { text: 'CPU ', tone: 'plain' },
      { text: '███', tone: 'ok' },
      { text: '░░░ ', tone: 'dim' },
      { text: '50%', tone: 'ok' },
      { text: ' │ ', tone: 'dim' },
      { text: '⚠ ', tone: 'warn' },
      { text: 'Disk / ', tone: 'plain' },
      { text: '█████▌', tone: 'warn' },
      { text: ' ', tone: 'dim' },
      { text: '91%', tone: 'warn' },
    ]])
  })

  const texts = (lines: { text: string }[][]): string[] => lines.map(line => line.map(r => r.text).join(''))

  test('a narrow row wraps whole items onto the next line, meters kept', () => {
    expect(texts(rowLines([cpu, disk], 20, 2))).toEqual(['CPU ███░░░ 50%', '⚠ Disk / █████▌ 91%'])
  })

  test('an item wider than the row still gets a line of its own', () => {
    expect(texts(rowLines([cpu, disk], 10, 2))).toEqual(['CPU ███░░░ 50%', '⚠ Disk / █████▌ 91%'])
  })

  test('with no row to wrap onto, the meters go and the numbers stay on one line', () => {
    expect(texts(rowLines([cpu, disk], 23, 1))).toEqual(['CPU 50% │ ⚠ Disk / 91%'])
  })

  test('items that fit no row join the last one, for the terminal to cut at its edge', () => {
    expect(texts(rowLines([cpu, disk, cpu], 12, 2))).toEqual(['CPU 50%', '⚠ Disk / 91% │ CPU 50%'])
  })

  test('an item without a meter shows its value only', () => {
    const pressure = { level: 'ok' as const, label: 'RAM pressure', fraction: null, value: 'normal' }
    expect(texts(rowLines([pressure], 200, 1))).toEqual(['RAM pressure normal'])
  })
})


test('protection catches common heavy commands while allowing inspection and queued jobs', () => {
  for (const cmd of ['cd app && npm test', 'CI=true go test ./...', 'docker compose up -d', 'docker compose -f tests.yml run api', 'docker run img', 'bp-run make && pytest']) {
    expect(guard(cmd)).toContain('bp-run')
  }
  for (const cmd of ['docker stats', 'docker compose logs', 'bp-run compose api', 'bp-run go test ./...', 'git status']) {
    expect(guard(cmd)).toBe(null)
  }
})
