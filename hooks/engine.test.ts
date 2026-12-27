import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { recoverySamples } from './stabilise'

/** `/proc/stat` with this many tasks running besides the reader itself. */
function procStat(runQueue: number): string {
  return `cpu  1 2 3 4\nprocs_running ${runQueue + 1}\nprocs_blocked 0\n`
}

const FILES: Record<string, string> = {
  '/sys/devices/system/cpu/online': '0-15\n',
  '/proc/loadavg': '2.00 2.00 2.00 1/100 1\n',
  '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:   16777216 kB\n',
  '/proc/pressure/memory': 'some avg10=0.00 avg60=0 avg300=0 total=0\nfull avg10=0.00 avg60=0 avg300=0 total=0\n',
  '/proc/pressure/io': 'some avg10=0.00 avg60=0 avg300=0 total=0\nfull avg10=0.00 avg60=0 avg300=0 total=0\n',
  '/proc/stat': procStat(2),
}

const DF_HEADER = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
const DF_FULL = `${DF_HEADER}/dev/a 475588584 466000000 9000000 98% /\n`
const DF_CALM = `${DF_HEADER}/dev/a 475588584 237000000 238000000 50% /\n`

type DfResult = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean }

type FakeOptions = {
  /** What `df` prints; may wait, to stand for a slow filesystem. */
  df: () => string | Promise<string>
  statuses?: (string | undefined)[]
  logs?: string[]
  /** The tool beneath the mod throws instead of answering. */
  isToolBroken?: boolean
  /** The tool beneath the mod refuses the call. */
  isToolDenied?: boolean
  dfExitCode?: number
  /** What `$.session.info()` reports; Linux when not given. */
  platform?: 'linux' | 'macos' | 'windows' | 'wsl'
  /** Answers commands other than `df` (macOS sysctl/vm_stat, Windows PowerShell). */
  run?: (argv: readonly string[]) => string
  /** Every argv the mod ran. */
  ran?: (readonly string[])[]
  /** Files read instead of the calm machine's, by path. */
  files?: () => Record<string, string>
}

/** Stands for the engine beneath the mod: a fake machine, a status line, a tool that answers. */
const fakeEngine = (on: On, options: FakeOptions): ReturnType<typeof mock.clock> => {
  const clock = mock.clock(on)
  on('fs.read', (_, e) => {
    // A Windows host hands Linux paths back as `C:\proc\loadavg`; read them as `/proc/loadavg`.
    const path = e.path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    const text = options.files?.()[path] ?? FILES[path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('session.info', () => ({ value: { transcriptPath: '/t.jsonl', platform: options.platform ?? 'linux' } }))
  on('process.run', async (_, e) => {
    options.ran?.push(e.argv)
    const isDf = e.argv[0]?.endsWith('df') === true
    if (!isDf && options.run !== undefined) {
      const value: DfResult = { exitCode: 0, stdout: options.run(e.argv), stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      return { value }
    }
    const exitCode = options.dfExitCode ?? 0
    const stderr = exitCode === 0 ? '' : 'df: /nope: No such file or directory'
    const value: DfResult = { exitCode, stdout: await options.df(), stderr, isStdoutTruncated: false, isStderrTruncated: false }
    return { value }
  })
  on('ui.status', (_, e) => {
    options.statuses?.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', (_, e) => {
    options.logs?.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.compact', (_, e) => (e.trigger === 'manual' && e.instructions === 'skip' ? { skip: 'blocked' } : { messages: [SUMMARY] }))
  on('tool.call', () => {
    if (options.isToolBroken === true) throw new Error('tool broke')
    return options.isToolDenied === true ? { deny: 'refused' } : { result: {} }
  })
  return clock
}

const SUMMARY = { role: 'user' as const, text: 'summary', toolUses: [] }

const BAND = { plugin: 'backpressure', component: 'AbovePrompt', props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

/** The terminal's status line site; `text` is the person's own statusLine command output. */
const STATUS_LINE = {
  plugin: 'backpressure',
  component: 'StatusLine',
  surface: 'terminal',
  props: { text: 'my status', isManaged: false, isWorking: false, maxRows: 3, columns: 120 },
} as const

const SAMPLE_INTERVAL_MS = 5_000
const WINDOWS_INTERVAL_MS = 30_000
const REMIND_MS = 10 * 60_000

test('a full disk reaches the main loop and a subagent once each, and the band shows it in red', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const main1 = await $.tool.call({ tool: 'Bash', command: 'ls' })
  const main2 = await $.tool.call({ tool: 'Bash', command: 'ls' })
  const sub1 = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' })

  expect(main1.context?.join('\n')).toContain('disk / 98% used')
  expect(main2.context).toBe(undefined)
  expect(sub1.context?.join('\n')).toContain('CRIT')
  // The terminal draws the row above the status line, the desktop above the prompt.
  for (const ui of [await $.ui.mount(STATUS_LINE), await $.ui.mount({ ...BAND, surface: 'desktop' })]) {
    expect((await ui.find({ type: 'Text', text: /^98%$/ }))?.props.color).toBe('error')
    expect((await ui.find({ type: 'Text', text: /⛔/ }))?.props.color).toBe('error')
    expect((await ui.find({ type: 'Text', text: /^13%$/ }))?.props.color).toBe('success')
    await ui.unmount()
  }
})

test('a calm machine adds nothing to the model; the band shows CPU, memory and disk in green and clears the old status line', async ($, on) => {
  const statuses: (string | undefined)[] = []
  fakeEngine(on, { df: () => DF_CALM, statuses })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Read', file_path: '/x' })

  expect(result.context).toBe(undefined)
  expect(statuses).toEqual([undefined])
  const ui = await $.ui.mount(STATUS_LINE)
  expect((await ui.find({ type: 'Text', text: /RAM/ }))?.text).toBe('RAM ')
  expect((await ui.find({ type: 'Text', text: /Disk/ }))?.text).toBe('Disk / ')
  expect((await ui.find({ type: 'Text', text: /^50%$/ }))?.props.color).toBe('success')
  expect(await ui.find({ type: 'Text', text: /⚠|⛔/ })).toBe(undefined)
  await ui.unmount()
})

test('the band stays out of the way of a survey', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, hasSurvey: true } })
  expect(await ui.find({ type: 'Text', text: /CPU/ })).toBe(undefined)
  await ui.unmount()
})

test('recovery is told on the next sample; a steady critical state is re-told after the reminder', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeDefined()

  await clock.advance(REMIND_MS)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('CRIT')

  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * (recoverySamples(SAMPLE_INTERVAL_MS) - 1))
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
  await clock.advance(SAMPLE_INTERVAL_MS)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('back to normal')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
})

test('Linux: a sudden CPU overload reaches the agents within two samples, not after the 1-minute average', async ($, on) => {
  let runQueue = 2
  const clock = fakeEngine(on, { df: () => DF_CALM, files: () => ({ '/proc/stat': procStat(runQueue) }) })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
  runQueue = 40
  await clock.advance(SAMPLE_INTERVAL_MS * 2)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('cpu load')
})

// The fall is averaged over a minute so bursts do not flap, so recovery stays near the
// old 1-minute load average's (about a minute to fall back, plus the 30 s recovery hold).
test('Linux: CPU recovery is told within two minutes once the overload ends', async ($, on) => {
  let runQueue = 40
  const clock = fakeEngine(on, { df: () => DF_CALM, files: () => ({ '/proc/stat': procStat(runQueue) }) })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS * 4)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('cpu load')
  runQueue = 2
  await clock.advance(120_000)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('back to normal')
})

// Twice the cores tips the average into critical; one and a half only into warning.
for (const peak of [40, 24]) {
  test(`Linux: bursty CPU load (${peak} tasks on 16 cores) does not flood an agent with notes`, async ($, on) => {
    const BURST_MS = 20_000
    const MINUTES = 4
    let runQueue = 2
    const clock = fakeEngine(on, { df: () => DF_CALM, files: () => ({ '/proc/stat': procStat(runQueue) }) })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    let notes = 0
    for (let t = 0; t < MINUTES * 60_000; t += SAMPLE_INTERVAL_MS) {
      runQueue = Math.floor(t / BURST_MS) % 2 === 0 ? peak : 2
      await clock.advance(SAMPLE_INTERVAL_MS)
      if ((await $.tool.call({ tool: 'Bash', command: 'ls' })).context !== undefined) notes += 1
    }

    // A warning and its easing in every 40 s cycle would be 12; hold it to two a minute.
    expect(notes).toBeLessThanOrEqual(MINUTES * 2)
  })
}

test('Linux: a sample without /proc/stat does not restart the run-queue average from the lagging load average', async ($, on) => {
  let isStatReadable = true
  const files = (): Record<string, string> => ({ '/proc/stat': isStatReadable ? procStat(40) : 'unreadable\n' })
  const clock = fakeEngine(on, { df: () => DF_CALM, files })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS * 8)
  isStatReadable = false
  await clock.advance(SAMPLE_INTERVAL_MS)
  isStatReadable = true
  await clock.advance(SAMPLE_INTERVAL_MS)

  // Restarting from the 1-minute load of 2 would put it near 80%; carrying on keeps it over 200%.
  const ui = await $.ui.mount(STATUS_LINE)
  expect((await ui.find({ type: 'Text', text: /^2\d\d%$/ }))?.props.color).toBe('error')
  await ui.unmount()
})

test('a prompt to the main loop carries the note', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    seen.push(e.context)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'hello', wait: true, origin: { kind: 'composer' } })

  expect(seen.at(-1)?.join('\n')).toContain('disk / 98% used')
})

test('a second session.start does not leave two timers running', async ($, on) => {
  let dfRuns = 0
  const clock = fakeEngine(on, {
    df: () => {
      dfRuns += 1
      return DF_CALM
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const afterStarts = dfRuns
  await clock.advance(SAMPLE_INTERVAL_MS)

  expect(dfRuns - afterStarts).toBe(1)
})

test('a tick while a sample is still running is skipped', async ($, on) => {
  let dfRuns = 0
  let release: () => void = () => undefined
  const clock = fakeEngine(on, {
    df: async () => {
      dfRuns += 1
      if (dfRuns > 1) await new Promise<void>(resolve => { release = resolve })
      return DF_CALM
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS)
  await clock.advance(SAMPLE_INTERVAL_MS)
  await clock.advance(SAMPLE_INTERVAL_MS)
  release()

  expect(dfRuns).toBe(2)
})

test('a finished subagent is forgotten, so a resumed one is told again', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  on('agent.report', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' })).context).toBeDefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' })).context).toBe(undefined)

  await $.agent.report({ agentId: 'sub-1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'done' })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' })).context).toBeDefined()
})

test('a failing tool is not reported as a backpressure failure, and its error goes through', async ($, on) => {
  const logs: string[] = []
  fakeEngine(on, { df: () => DF_FULL, logs, isToolBroken: true })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const outcome = await $.tool.call({ tool: 'Bash', command: 'ls' }).then(() => 'answered', () => 'rejected')

  expect(outcome).toBe('rejected')
  expect(logs.join('\n')).not.toContain('hook failed')
})

test('a denied tool call gets no note', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL, isToolDenied: true })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(result.deny).toBe('refused')
  expect(result.context).toBe(undefined)
})

test('after /clear the main loop is told again', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeDefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeDefined()
})

test('a failing df is logged once, and the disk it covered is kept as last read', async ($, on) => {
  const logs: string[] = []
  let df = DF_FULL
  let exitCode = 0
  const clock = fakeEngine(on, { df: () => df, logs, get dfExitCode() { return exitCode } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  df = DF_HEADER
  exitCode = 1
  await clock.advance(SAMPLE_INTERVAL_MS)
  await clock.advance(SAMPLE_INTERVAL_MS)

  expect(logs.filter(l => l.includes('df exited 1'))).toHaveLength(1)
  const note = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')
  expect(note).toContain('sensor unavailable')
})

test('an unchanged band is not written again', async ($, on) => {
  const clock = fakeEngine(on, { df: () => DF_FULL })
  let writes = 0
  on('state.set', (_, e, next) => {
    writes += 1
    return next(e)
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS)
  await clock.advance(SAMPLE_INTERVAL_MS)

  expect(writes).toBe(1)
})

// Platform outputs below are written from documented formats, not captured on macOS or Windows.
const MAC_SYSCTL = 'hw.logicalcpu: 10\nvm.loadavg: { 1.00 1.00 1.00 }\nhw.memsize: 17179869184\nkern.memorystatus_vm_pressure_level: 4\n'
const MAC_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages wired down: 100000.',
  'Pages purgeable: 0.',
  'Anonymous pages: 200000.',
  'Pages occupied by compressor: 0.',
].join('\n')
const MAC_TOP = 'CPU usage: 50.0% user, 10.0% sys, 40.0% idle \nCPU usage: 10.0% user, 10.0% sys, 80.0% idle \n'

test('macOS: sysctl, top, vm_stat and /bin/df on the data volume; kernel pressure reaches the model', async ($, on) => {
  const ran: (readonly string[])[] = []
  const logs: string[] = []
  fakeEngine(on, {
    platform: 'macos',
    ran,
    logs,
    df: () => `${DF_HEADER}/dev/disk3s5 970000000 400000000 570000000 42% /System/Volumes/Data\n`,
    run: argv => (argv[0] === '/usr/sbin/sysctl' ? MAC_SYSCTL : argv[0] === '/usr/bin/top' ? MAC_TOP : MAC_VM_STAT),
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const note = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  expect(ran.map(a => a[0])).toEqual(expect.arrayContaining(['/usr/sbin/sysctl', '/usr/bin/top', '/usr/bin/vm_stat', '/bin/df']))
  expect(ran.find(a => a[0] === '/bin/df')).toEqual(['/bin/df', '-kP', '/System/Volumes/Data'])
  expect(note).toContain('kernel memory pressure: critical')
  expect(logs.join('\n')).not.toContain('/proc')
  expect(logs.join('\n')).not.toContain('unavailable')
})

test('Windows: one PowerShell sample, a full drive reaches the model, the load is an estimate', async ($, on) => {
  const ran: (readonly string[])[] = []
  const json = JSON.stringify({
    cpus: 8, cpuPercent: 10, queue: 0, memTotalKiB: 16777216, memFreeKiB: 8388608,
    disks: [{ id: 'C:', size: 100 * 1024 ** 3, free: 1 * 1024 ** 3 }],
  })
  fakeEngine(on, { platform: 'windows', ran, df: () => '', run: () => json })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const note = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  expect(ran.map(a => a[0])).toEqual(['powershell.exe'])
  expect(note).toContain('disk C: 99% used')
})

test('Windows samples no more often than every 30 s', async ($, on) => {
  const ran: (readonly string[])[] = []
  const json = JSON.stringify({ cpus: 8, cpuPercent: 10, queue: 0, memTotalKiB: 100, memFreeKiB: 90, disks: [] })
  const clock = fakeEngine(on, { platform: 'windows', ran, df: () => '', run: () => json })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(WINDOWS_INTERVAL_MS - SAMPLE_INTERVAL_MS)
  expect(ran).toHaveLength(1)
  await clock.advance(SAMPLE_INTERVAL_MS)
  expect(ran).toHaveLength(2)
})

test('Windows: a single CPU spike is smoothed and does not alert the agents', async ($, on) => {
  const reading = (cpuPercent: number): string =>
    JSON.stringify({ cpus: 8, cpuPercent, queue: 0, memTotalKiB: 100, memFreeKiB: 90, disks: [] })
  let cpuPercent = 10
  const clock = fakeEngine(on, { platform: 'windows', df: () => '', run: () => reading(cpuPercent) })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  cpuPercent = 100
  await clock.advance(30_000)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
})

test('after a compaction the compacted loop is told again; a precompute or a skip changes nothing', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const isTold = async (agentId?: string): Promise<boolean> =>
    (await $.tool.call({ tool: 'Bash', command: 'ls', ...(agentId === undefined ? {} : { agentId }) })).context !== undefined

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await isTold()).toBe(true)
  expect(await isTold('sub-1')).toBe(true)

  await $.session.compact({ trigger: 'precompute', messages: [SUMMARY] })
  await $.session.compact({ trigger: 'manual', instructions: 'skip', messages: [SUMMARY] })
  expect(await isTold()).toBe(false)

  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  expect(await isTold()).toBe(true)
  expect(await isTold('sub-1')).toBe(false)

  await $.session.compact({ trigger: 'auto', agentId: 'sub-1', messages: [SUMMARY] })
  expect(await isTold('sub-1')).toBe(true)
})

test('terminal: the row sits above the person\'s own status line, not above the prompt', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The first sample runs unawaited at start; a tool call lets it settle.
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  const status = await $.ui.mount(STATUS_LINE)
  const drawn = JSON.stringify(await status.drawn())
  expect(drawn.indexOf('"CPU "')).toBeGreaterThan(-1)
  expect(drawn.indexOf('"type":"engine"')).toBeGreaterThan(drawn.indexOf('"CPU "'))
  await status.unmount()

  const above = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await above.find({ type: 'Text', text: /CPU/ })).toBe(undefined)
  await above.unmount()
})

test('terminal: with no row to spare the status line is left as it is', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The first sample runs unawaited at start; a tool call lets it settle.
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  const status = await $.ui.mount({ ...STATUS_LINE, props: { ...STATUS_LINE.props, maxRows: 0 } })
  expect(await status.find({ type: 'Text', text: /CPU/ })).toBe(undefined)
  await status.unmount()
})

test('terminal: one blank row separates the resource row from the status line when there is room', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  const roomy = await $.ui.mount(STATUS_LINE)
  expect(JSON.stringify(await roomy.drawn())).toContain('"marginBottom":1')
  await roomy.unmount()

  const tight = await $.ui.mount({ ...STATUS_LINE, props: { ...STATUS_LINE.props, maxRows: 1 } })
  const drawn = JSON.stringify(await tight.drawn())
  expect(drawn).toContain('"CPU "')
  expect(drawn).not.toContain('marginBottom')
  await tight.unmount()
})

test('terminal: a narrow footer wraps the row onto more lines above the status line', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  const ui = await $.ui.mount({ ...STATUS_LINE, props: { ...STATUS_LINE.props, maxRows: 5, columns: 30 } })
  const drawn = JSON.stringify(await ui.drawn())
  // Each wrapped line is its own Box; every meter survives the wrap.
  expect(drawn.match(/"(CPU|RAM|Disk \/) "/g)?.length).toBe(3)
  expect(drawn.match(/░/g)?.length).toBeGreaterThan(0)
  expect(drawn).not.toContain(' │ ')
  await ui.unmount()
})
