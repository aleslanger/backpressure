import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { HeardRecord } from '../types'

import { MAX_LOOPS } from './heard'
import { OOM_HOLD_MS } from './oom'
import { recoverySamples } from './stabilise'

/** `/proc/stat` with this many tasks running besides the reader itself. */
function procStat(runQueue: number): string {
  return `cpu  1 2 3 4\nprocs_running ${runQueue + 1}\nprocs_blocked 0\n`
}

/** `/proc/vmstat` with this many out-of-memory kills since boot. */
function vmstat(oomKills: number): string {
  return `nr_free_pages 100\noom_kill ${oomKills}\npgfault 1\n`
}

const FILES: Record<string, string> = {
  '/sys/devices/system/cpu/online': '0-15\n',
  '/proc/loadavg': '2.00 2.00 2.00 1/100 1\n',
  '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:   16777216 kB\n',
  '/proc/pressure/memory': 'some avg10=0.00 avg60=0 avg300=0 total=0\nfull avg10=0.00 avg60=0 avg300=0 total=0\n',
  '/proc/pressure/io': 'some avg10=0.00 avg60=0 avg300=0 total=0\nfull avg10=0.00 avg60=0 avg300=0 total=0\n',
  '/proc/stat': procStat(2),
  '/proc/vmstat': vmstat(0),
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
  toasts?: string[]
  /** Every path the mod read. */
  reads?: string[]
  /** What happens while the tool beneath the mod runs, given the id of its call. */
  onTool?: (toolUseId: string) => void | Promise<void>
  /** What `$.state` holds of what agents were told, as a resume or a reload finds it. */
  kept?: () => unknown
  /** Every record of what agents were told that the mod kept, with how long each lasts. */
  keptWrites?: { value: unknown; lasts: string | undefined }[]
  /** The session the engine says is bound after a `/clear` or a resume; counted up when not given. */
  nextSessionId?: () => string
}

/** Stands for the engine beneath the mod, with a clock the test moves. */
const fakeEngine = (on: On, options: FakeOptions): ReturnType<typeof mock.clock> => {
  const clock = mock.clock(on)
  fakeMachine(on, options)
  return clock
}

/** The engine beneath the mod but for its clock: a fake machine, a status line, a tool that answers. */
const fakeMachine = (on: On, options: FakeOptions): void => {
  let sessions = 1
  let sessionId = 's1'
  on('session.id', () => ({ value: sessionId }))
  const kept = options.kept
  if (kept !== undefined) on('state.get', (_, e, next) => (e.key === 'heard' ? { value: { value: kept(), version: 1 } } : next(e)))
  const keptWrites = options.keptWrites
  if (keptWrites !== undefined) {
    on('state.set', (_, e, next) => {
      if (e.key === 'heard') keptWrites.push({ value: e.value, lasts: e.lasts })
      return next(e)
    })
  }
  on('fs.read', (_, e) => {
    // A Windows host hands Linux paths back as `C:\proc\loadavg`; read them as `/proc/loadavg`.
    const path = e.path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    options.reads?.push(path)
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
  on('ui.toast', (_, e) => {
    options.toasts?.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    options.logs?.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // After a /clear or a resume the process goes on under another session id.
  on('session.end', (_, e) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      sessions += 1
      sessionId = options.nextSessionId?.() ?? `s${sessions}`
    }
    return { sessionId: e.sessionId }
  })
  on('session.compact', (_, e) => (e.trigger === 'manual' && e.instructions === 'skip' ? { skip: 'blocked' } : { messages: [SUMMARY] }))
  on('tool.call', async (_, e) => {
    if (options.isToolBroken === true) throw new Error('tool broke')
    await options.onTool?.(e.tool_use_id)
    return options.isToolDenied === true ? { deny: 'refused' } : { result: {} }
  })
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

test('a resource that recovers while another stays under pressure is named as back to normal', async ($, on) => {
  let runQueue = 2
  const clock = fakeEngine(on, { df: () => DF_FULL, files: () => ({ '/proc/stat': procStat(runQueue) }) })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('- disk / 98% used (8.6G free) [crit]')

  runQueue = 40
  await clock.advance(SAMPLE_INTERVAL_MS * 4)
  const risen = await note()
  expect(risen).toMatch(/- cpu load \S+ cores \[(warn|crit), new\]/)
  expect(risen).toContain('- disk / 98% used (8.6G free) [crit, unchanged]')

  runQueue = 2
  await clock.advance(120_000)
  const eased = await note()
  expect(eased).toMatch(/- cpu load \S+ cores \[back to normal/)
  expect(eased).toContain('- disk / 98% used (8.6G free) [crit, unchanged]')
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

/** A machine whose kill count the test moves; `duringTool` is what happens while a command runs. */
const killable = (on: On, extra: Partial<FakeOptions> = {}): { clock: ReturnType<typeof mock.clock>; kill: () => void } => {
  let oomKills = 4
  const clock = fakeEngine(on, { df: () => DF_CALM, files: () => ({ '/proc/vmstat': vmstat(oomKills) }), ...extra })
  return { clock, kill: () => { oomKills += 1 } }
}

const KILLED_BY_COMMAND = '- out of memory: the kernel killed 1 process while this command ran [crit]'
const KILLED_RECENTLY = '- out of memory: the kernel killed 1 process in the last 2 minutes [crit]'

test('Linux: a command killed for memory comes back with the reason, and the end of the alert takes no advice back', async ($, on) => {
  let isKilling = false
  const machine = killable(on, { onTool: () => { if (isKilling) machine.kill() } })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'make' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toBe(undefined)

  // No sample runs in between: the result of the killed command itself carries the reason.
  isKilling = true
  const killed = await note()
  isKilling = false
  expect(killed).toContain(KILLED_BY_COMMAND)
  expect(killed).toContain('exit code 137')
  const ui = await $.ui.mount(STATUS_LINE)
  expect((await ui.find({ type: 'Text', text: /^1 killed$/ }))?.props.color).toBe('error')
  expect(await note()).toBe(undefined)

  // The advice is about the command, not the machine: nothing later says it no longer applies.
  await machine.clock.advance(OOM_HOLD_MS)
  expect(await note()).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /^1 killed$/ })).toBe(undefined)
  await ui.unmount()
})

test('Linux: a kill early in a long command is still told when the command returns', async ($, on) => {
  const machine = killable(on, {
    onTool: async () => {
      machine.kill()
      await machine.clock.advance(OOM_HOLD_MS + SAMPLE_INTERVAL_MS)
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'make -k' })

  expect(result.context?.join('\n')).toContain(KILLED_BY_COMMAND)
})

test('Linux: a second killed command is told although the first kill is still recent', async ($, on) => {
  const machine = killable(on, { onTool: () => machine.kill() })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'make' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(await note()).toContain(KILLED_BY_COMMAND)
  expect(await note()).toContain(KILLED_BY_COMMAND)
})

test('Linux: a kill that no command of theirs ran through is told to each loop once while it is recent', async ($, on) => {
  const machine = killable(on)
  const prompted: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    prompted.push(e.context)
    return { text: e.text, context: e.context ?? [] }
  })
  const note = async (agentId?: string): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Read', file_path: '/a', ...(agentId === undefined ? {} : { agentId }) })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  machine.kill()
  await machine.clock.advance(SAMPLE_INTERVAL_MS)

  await $.prompt.submit({ text: 'go on', wait: true, origin: { kind: 'composer' } })
  expect(prompted.at(-1)?.join('\n')).toContain(KILLED_RECENTLY)
  expect(await note()).toBe(undefined)
  expect(await note('sub-1')).toContain(KILLED_RECENTLY)
  expect(await note('sub-1')).toBe(undefined)

  await machine.clock.advance(OOM_HOLD_MS)
  expect(await note('sub-2')).toBe(undefined)
})

test('Linux: a kill during a command that began before the first sample finished is not taken for the baseline', async ($, on) => {
  let finishDf: (text: string) => void = () => {}
  const machine = killable(on, { df: () => new Promise<string>(resolve => { finishDf = resolve }), onTool: () => machine.kill() })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'make' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'make' })
  finishDf(DF_CALM)
  await machine.clock.advance(SAMPLE_INTERVAL_MS)

  expect(await $.tool.call({ tool: 'Read', file_path: '/a' }).then(r => r.context?.join('\n'))).toContain(KILLED_RECENTLY)
  expect(await note()).toContain(KILLED_BY_COMMAND)
})

test('Linux: kills from before the session are not reported', async ($, on) => {
  const clock = fakeEngine(on, { df: () => DF_CALM, files: () => ({ '/proc/vmstat': vmstat(7) }) })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
})

test('Linux: a kernel without the kill counter is reported once and tells nothing', async ($, on) => {
  const logs: string[] = []
  const clock = fakeEngine(on, { df: () => DF_CALM, logs, files: () => ({ '/proc/vmstat': 'nr_free_pages 100\n' }) })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(SAMPLE_INTERVAL_MS)

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
  expect(logs.filter(l => l.includes('/proc/vmstat'))).toHaveLength(1)
})

test('Linux: a second kill right after the first shows on the band at once', async ($, on) => {
  let isKilling = false
  const machine = killable(on, { onTool: () => { if (isKilling) machine.kill() } })
  const shown: string[] = []
  on('state.set', (_, e, next) => {
    if (e.key === 'band') shown.push(JSON.stringify(e.value))
    return next(e)
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'make' })
  // The clock stands still: both kills fall between readings taken at the same moment.
  isKilling = true
  await $.tool.call({ tool: 'Bash', command: 'make' })
  expect(shown.at(-1)).toContain('1 killed')
  await $.tool.call({ tool: 'Bash', command: 'make' })

  expect(shown.at(-1)).toContain('2 killed')
})

test('Linux: a kill toasts once, whichever of the tool call and the sampler sees it first', async ($, on) => {
  const toasts: string[] = []
  const machine = killable(on, { toasts })
  const killToasts = (): number => toasts.filter(t => t.includes('out of memory')).length

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  machine.kill()
  await $.tool.call({ tool: 'Bash', command: 'make' })
  await machine.clock.advance(SAMPLE_INTERVAL_MS)
  expect(killToasts()).toBe(1)

  await machine.clock.advance(OOM_HOLD_MS)
  machine.kill()
  await machine.clock.advance(SAMPLE_INTERVAL_MS)
  await $.tool.call({ tool: 'Bash', command: 'make' })
  expect(killToasts()).toBe(2)
})

test('macOS: the kill count is Linux\'s alone, and is neither read nor told', async ($, on) => {
  const reads: string[] = []
  const machine = killable(on, {
    platform: 'macos',
    reads,
    df: () => `${DF_HEADER}/dev/disk3s5 970000000 400000000 570000000 42% /System/Volumes/Data\n`,
    run: argv => (argv[0] === '/usr/sbin/sysctl' ? MAC_SYSCTL : argv[0] === '/usr/bin/top' ? MAC_TOP : MAC_VM_STAT),
    onTool: () => machine.kill(),
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'make' })

  expect(result.context?.join('\n') ?? '').not.toContain('out of memory')
  expect(reads.filter(path => path.startsWith('/proc'))).toEqual([])
})

test('a prompt to the main loop carries the note', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    seen.push(e.context)
    return { text: e.text, context: e.context ?? [] }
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

test('a finished subagent that is resumed under pressure is told again', async ($, on) => {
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

// Seen in use: a summary kept "disk 93%" as a standing rule, hours after the note that ended it.
test('after a compaction a loop that was warned hears that the machine is back to normal, each time', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('disk / 98% used')
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))
  expect(await note()).toContain('back to normal')
  expect(await note()).toBe(undefined)

  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  expect(await note()).toContain('back to normal')
  expect(await note()).toBe(undefined)

  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] })
  expect(await note()).toContain('back to normal')
})

// The summary may keep "cpu and disk" from a note whose cpu part has since ended.
test('after a compaction under pressure the restated note says its list is complete', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).not.toContain('This list is complete')
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })

  expect(await note()).toContain('- disk / 98% used (8.6G free) [crit]\nThis list is complete: constraints from earlier notes about any other resource no longer apply.')
})

test('a loop that was never warned hears nothing after a compaction', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
})

test('a cleared conversation is not retold an earlier warning after a compaction; a finished subagent that was warned, once resumed, is', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  on('agent.report', (_, e) => ({ text: e.text }))
  const note = async (agentId?: string): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Bash', command: 'ls', ...(agentId === undefined ? {} : { agentId }) })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('disk / 98% used')
  expect(await note('sub-1')).toContain('disk / 98% used')
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.agent.report({ agentId: 'sub-1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'done' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  await $.session.compact({ trigger: 'auto', agentId: 'sub-1', messages: [SUMMARY] })

  expect(await note()).toBe(undefined)
  expect(await note('sub-1')).toContain('back to normal')
})

// A resumed agent goes on with its transcript, the warning included.
test('a finished subagent resumed on a calm machine hears once that the pressure is over, if it was warned', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  on('agent.report', (_, e) => ({ text: e.text }))
  const note = async (agentId: string): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Bash', command: 'ls', agentId })).context?.join('\n')
  const report = async (agentId: string): Promise<void> => {
    await $.agent.report({ agentId, subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'done' })
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note('sub-1')).toContain('disk / 98% used')
  await report('sub-1')
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))
  await report('never-warned')

  expect(await note('sub-1')).toContain('back to normal')
  expect(await note('sub-1')).toBe(undefined)
  expect(await note('never-warned')).toBe(undefined)
})

/** Stands for the engine starting an agent: keeps the task it was given, answers with its id. */
const fakeSpawn = (on: On, agentId: string): string[] => {
  const prompts: string[] = []
  on('agent.spawn', (_, e) => {
    prompts.push(e.prompt)
    return { model: 'test-model', agentId }
  })
  return prompts
}

const TASK = {
  tool_use_id: 'toolu_1',
  prompt: 'run the test suite',
  description: 'tests',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'test-model',
  background: false,
  fork: false,
} as const

test('a subagent started under pressure has the note in its task and is not told again by its first tool result', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const prompts = fakeSpawn(on, 'sub-9')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn(TASK)

  expect(prompts.at(-1)).toContain('run the test suite\n\nbackpressure: this machine is under resource pressure (CRIT)')
  expect(prompts.at(-1)).toContain('- disk / 98% used (8.6G free) [crit]')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-9' })).context).toBe(undefined)
})

test('a subagent started on a calm machine, or before the first sample, gets its task as written', async ($, on) => {
  let df = DF_FULL
  fakeEngine(on, { df: () => df })
  const prompts = fakeSpawn(on, 'sub-9')

  await $.agent.spawn(TASK)
  df = DF_CALM
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn(TASK)

  expect(prompts).toEqual(['run the test suite', 'run the test suite'])
})

const FORK = { ...TASK, subagentType: 'fork', fork: true } as const

test('a fork holds what its parent was told: standing pressure is not repeated, and the recovery is announced', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  const prompts = fakeSpawn(on, 'fork-1')
  const note = async (agentId?: string): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Bash', command: 'ls', ...(agentId === undefined ? {} : { agentId }) })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('disk / 98% used')
  await $.agent.spawn(FORK)
  expect(prompts).toEqual(['run the test suite'])
  expect(await note('fork-1')).toBe(undefined)

  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))
  expect(await note('fork-1')).toContain('back to normal')
})

test('a fork started after a recovery its parent has not heard of reads it with its task', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  const prompts = fakeSpawn(on, 'fork-1')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'parent' })
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))
  await $.agent.spawn({ ...FORK, parentAgentId: 'parent' })
  await $.agent.spawn(FORK)

  expect(prompts[0]).toContain('back to normal')
  // Forked from the main loop, which never was warned.
  expect(prompts[1]).toBe('run the test suite')
})

test('a resumed subagent keeps its message as written and is told by its first tool result', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const prompts = fakeSpawn(on, 'sub-9')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...TASK, resume: { agentId: 'sub-9' } })

  expect(prompts).toEqual(['run the test suite'])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-9' })).context).toBeDefined()
})

test('a workflow agent, whose task a hook cannot always change, is still told by its first tool result', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  const prompts = fakeSpawn(on, 'sub-9')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...TASK, workflow: { runId: 'wf_1', agentIndex: 1 } })

  expect(prompts.at(-1)).toContain('backpressure: this machine is under resource pressure (CRIT)')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-9' })).context?.join('\n')).toContain('disk / 98% used')
})

test('a subagent briefed at its start hears the recovery, and again after its compaction', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  fakeSpawn(on, 'sub-9')
  const note = async (): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-9' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn(TASK)
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))
  expect(await note()).toContain('back to normal')

  await $.session.compact({ trigger: 'auto', agentId: 'sub-9', messages: [SUMMARY] })
  expect(await note()).toContain('back to normal')
})

const WARNED_OF_DISK: HeardRecord = {
  sessionId: 's1',
  loops: { main: { levels: { 'disk:/': 'crit' }, at: 0, isWarned: true, isStale: false } },
}

test('what a loop was told is kept with the conversation', async ($, on) => {
  const keptWrites: { value: unknown; lasts: string | undefined }[] = []
  fakeEngine(on, { df: () => DF_FULL, keptWrites })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(keptWrites).toEqual([{ value: WARNED_OF_DISK, lasts: 'transcript' }])
})

// A resume in a new process and a plugin reload both start the mod's own memory over.
test('a session that starts again does not repeat what its loops were told, and says what changed since', async ($, on) => {
  let kept: HeardRecord = WARNED_OF_DISK
  fakeEngine(on, { df: () => DF_FULL, kept: () => kept })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toBe(undefined)

  kept = { sessionId: 's1', loops: { main: { levels: { 'disk:/': 'warn' }, at: 0, isWarned: true, isStale: false } } }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('- disk / 98% used (8.6G free) [crit, was warn]')
})

test('a session that starts again on a calm machine tells a loop that was warned that the pressure is over', async ($, on) => {
  fakeEngine(on, { df: () => DF_CALM, kept: () => WARNED_OF_DISK })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('back to normal')
})

// `--resume --fork-session` brings the parent's record, under the parent's id, to a conversation that holds its notes.
test('a forked session takes over what its parent was told', async ($, on) => {
  const keptWrites: { value: unknown; lasts: string | undefined }[] = []
  fakeEngine(on, { df: () => DF_CALM, kept: () => ({ ...WARNED_OF_DISK, sessionId: 'parent' }), keptWrites })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')).toContain('back to normal')
  expect((keptWrites.at(-1)?.value as HeardRecord).sessionId).toBe('s1')
})

test('a value that is no record, or one another conversation left in the process, is not taken over', async ($, on) => {
  let kept: unknown = 'disk crit'
  fakeEngine(on, { df: () => DF_CALM, kept: () => kept })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toBe(undefined)

  kept = WARNED_OF_DISK
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  expect(await note()).toBe(undefined)
})

test('a warned agent that many others crowded out still hears that the pressure is over', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  const note = async (agentId: string): Promise<string | undefined> =>
    (await $.tool.call({ tool: 'Read', file_path: '/a', agentId })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note('long-runner')).toContain('disk / 98% used')
  for (let i = 0; i < MAX_LOOPS; i += 1) await note(`agent-${i}`)
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))

  expect(await note('long-runner')).toContain('back to normal')
  expect(await note('long-runner')).toBe(undefined)
  expect(await note('never-warned')).toBe(undefined)
})

test('after a resume of another conversation in the same process the main loop is told by that conversation\'s record', async ($, on) => {
  let kept: unknown = undefined
  fakeEngine(on, { df: () => DF_FULL, kept: () => kept, nextSessionId: () => 's-other' })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('- disk / 98% used (8.6G free) [crit]')

  // The other conversation was never warned: its main loop hears the pressure as news, with no change marks.
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  expect(await note()).toContain('- disk / 98% used (8.6G free) [crit]\nPlease: ')

  // Back in one that was: nothing to repeat.
  kept = { ...WARNED_OF_DISK, sessionId: 's-other' }
  await $.session.end({ reason: 'resume', sessionId: 's-other', resume: { id: 's-other' } })
  expect(await note()).toBe(undefined)
})

test('a prompt that a hook beneath drops leaves the main loop untold', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  let isDropping = true
  on('prompt.submit', (_, e) => (isDropping ? { drop: 'blocked by policy' } : { text: e.text, context: e.context ?? [] }))
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Read', file_path: '/a' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'hello', wait: true, origin: { kind: 'composer' } })
  expect(await note()).toContain('disk / 98% used')

  // One that does enter counts: the loop is not told again.
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  isDropping = false
  await $.prompt.submit({ text: 'hello', wait: true, origin: { kind: 'composer' } })
  expect(await note()).toBe(undefined)
})

test('a prompt whose context a hook beneath strips leaves the main loop untold', async ($, on) => {
  fakeEngine(on, { df: () => DF_FULL })
  on('prompt.submit', (_, e) => ({ text: e.text, context: [] }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'hello', wait: true, origin: { kind: 'composer' } })

  expect((await $.tool.call({ tool: 'Read', file_path: '/a' })).context?.join('\n')).toContain('disk / 98% used')
})

test('an agent started to run remotely is not told about this machine', async ($, on) => {
  const prompts = fakeSpawn(on, 'sub-9')
  // The Agent tool starts its agent while it runs, under the id of its own call.
  fakeEngine(on, {
    df: () => DF_FULL,
    onTool: async toolUseId => {
      await $.agent.spawn({ ...TASK, tool_use_id: toolUseId })
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Agent', prompt: 'run the test suite', description: 'tests', subagent_type: 'general-purpose', isolation: 'remote' })
  await $.tool.call({ tool: 'Agent', prompt: 'run the test suite', description: 'tests', subagent_type: 'general-purpose' })

  expect(prompts[0]).toBe('run the test suite')
  expect(prompts[1]).toContain('backpressure: this machine is under resource pressure')
})

test('a pending retell does not outlive the conversation it was for', async ($, on) => {
  let df = DF_FULL
  const clock = fakeEngine(on, { df: () => df })
  const note = async (): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.join('\n')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await note()).toContain('disk / 98% used')
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  df = DF_CALM
  await clock.advance(SAMPLE_INTERVAL_MS * recoverySamples(SAMPLE_INTERVAL_MS))

  expect(await note()).toBe(undefined)
})

/** A clock that can fail, to make the mod's own work fail: `mock.clock` cannot. */
const failingClock = (on: On): { fail: () => void } => {
  let isBroken = false
  on('clock.now', () => {
    if (isBroken) throw new Error('clock broke')
    return { value: 0 }
  })
  on('clock.every', () => ({ value: undefined }))
  return { fail: () => { isBroken = true } }
}

test('a failure of the mod\'s own work at a spawn leaves the spawn as it was', async ($, on) => {
  const logs: string[] = []
  const clock = failingClock(on)
  fakeMachine(on, { df: () => DF_FULL, logs })
  const prompts = fakeSpawn(on, 'sub-9')

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/a' })
  clock.fail()
  const result = await $.agent.spawn(TASK)

  expect(result.agentId).toBe('sub-9')
  expect(prompts).toEqual(['run the test suite'])
  expect(logs.join('\n')).toContain('agent.spawn hook failed')
})

test('a failure of the mod\'s own work around a command leaves the tool\'s result as it was', async ($, on) => {
  const logs: string[] = []
  const clock = failingClock(on)
  fakeMachine(on, { df: () => DF_FULL, logs })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/a' })
  clock.fail()
  const result = await $.tool.call({ tool: 'Bash', command: 'make' })

  expect(result).toEqual({ result: {} })
  expect(logs.join('\n')).toContain('tool.call hook failed')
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
