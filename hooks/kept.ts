// What each loop has heard, as this session holds it, and its copy in $.state. The copy is
// kept with the conversation (`lasts: 'transcript'`): a resume or a rewind brings back the
// record of that conversation, and a plugin reload finds the one it left. The session's own
// copy decides; it is read from $.state only when the conversation may have changed under it.

import type { EngineInterface } from 'claude-code'

import { CROWDED_OUT, UNHEARD, fromRecord, remember, toRecord } from './heard'
import type { Heard } from './heard'

/** How many loops that gave way are still known by id; far more than the entries, as an id is all they take. */
const MAX_CROWDED_OUT = 5_000

/**
 * What is owed before the record is used. `start`: a session started, and the engine had put
 * this conversation's record in $.state before that; a fork's still bears its parent's id.
 * `switch`: the conversation changed within the process, and until the engine has put the new
 * one's record back $.state may hold the old one's, so the id decides. `id`: only the new id.
 */
type Owed = 'start' | 'switch' | 'id'

const HEARD = { plugin: 'backpressure', key: 'heard' } as const

export type Kept = {
  loops: Map<string, Heard>
  /** Loops whose entry gave way past the cap, oldest first. Not kept in $.state. */
  crowdedOut: Set<string>
  /** The conversation the record is of; null while that is not known, and then nothing is written. */
  sessionId: string | null
  owed: Owed | null
  /** The work on what is owed, while it runs: calls that arrive meanwhile wait for the same one. */
  refreshing: Promise<void> | null
  /** Counts the changes of conversation, so work that began before one does not land after it. */
  generation: number
  /** The record as last written to $.state, serialised; '' while none was. */
  lastWritten: string
}

export const emptyKept = (): Kept => ({ loops: new Map(), crowdedOut: new Set(), sessionId: null, owed: 'start', refreshing: null, generation: 0, lastWritten: '' })

/**
 * Another conversation takes this one's place (a session that starts, a resume, a rewind):
 * what its loops have heard is in its own record, read before the next use.
 */
export function invalidate(kept: Kept, owed: 'start' | 'switch'): void {
  kept.loops = new Map()
  kept.crowdedOut = new Set()
  kept.sessionId = null
  kept.owed = owed
  kept.refreshing = null
  kept.generation += 1
  kept.lastWritten = ''
}

/**
 * A `/clear`: the conversation starts over under another id and `mainLoop` holds no note.
 * The other loops run on, so their entries stay and move to the new conversation's record.
 */
export function startOver(kept: Kept, mainLoop: string): void {
  forget(kept, mainLoop)
  kept.sessionId = null
  kept.owed ??= 'id'
  kept.refreshing = null
  kept.generation += 1
}

export const heardBy = (kept: Kept, loop: string): Heard =>
  kept.loops.get(loop) ?? (kept.crowdedOut.has(loop) ? CROWDED_OUT : UNHEARD)

/** Sets what `loop` has heard. A loop that gives way to it is remembered by id, so a warning it holds is still ended. */
export function hear(kept: Kept, loop: string, heard: Heard, mainLoop: string): void {
  kept.crowdedOut.delete(loop)
  const gaveWay = remember(kept.loops, loop, heard, mainLoop)
  if (gaveWay === null) return
  kept.crowdedOut.add(gaveWay)
  if (kept.crowdedOut.size <= MAX_CROWDED_OUT) return
  const [oldest] = kept.crowdedOut
  if (oldest !== undefined) kept.crowdedOut.delete(oldest)
}

export function forget(kept: Kept, loop: string): void {
  kept.loops.delete(loop)
  kept.crowdedOut.delete(loop)
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err))

async function catchUp($: EngineInterface, kept: Kept, owed: Owed, generation: number): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const stored = owed === 'id' ? undefined : (await $.state.get(HEARD)).value
    const loops = owed === 'id' ? kept.loops : fromRecord(stored, owed === 'start' ? null : sessionId)
    if (kept.generation !== generation) return
    kept.sessionId = sessionId
    kept.loops = loops
    // As it stands in $.state, so that a record under another id is written again under this one.
    if (owed !== 'id') kept.lastWritten = JSON.stringify(stored ?? toRecord(sessionId, loops))
  } catch (err) {
    // Without the record every loop counts as new: pressure is told once more, a recovery may go unsaid.
    $.ui.log(`backpressure: what agents were told earlier could not be read: ${describe(err)}`)
  } finally {
    // Settled either way, so a failed read is not tried again at every tool call.
    if (kept.generation === generation) {
      kept.owed = null
      kept.refreshing = null
    }
  }
}

/** Makes the record this conversation's before it is used; goes round again if the conversation changed meanwhile. */
export async function ensureCurrent($: EngineInterface, kept: Kept): Promise<void> {
  while (kept.owed !== null) {
    kept.refreshing ??= catchUp($, kept, kept.owed, kept.generation)
    await kept.refreshing
  }
}

/** Writes the record to $.state where it changed. Nothing is written while the conversation is not known. */
export async function keep($: EngineInterface, kept: Kept): Promise<void> {
  if (kept.sessionId === null) return
  const record = toRecord(kept.sessionId, kept.loops)
  const written = JSON.stringify(record)
  if (written === kept.lastWritten) return
  kept.lastWritten = written
  try {
    await $.state.set(HEARD, record, { lasts: 'transcript' })
  } catch (err) {
    // Tried again with the next note, unless a later write has settled it.
    if (kept.lastWritten === written) kept.lastWritten = ''
    $.ui.log(`backpressure: what agents were told could not be kept: ${describe(err)}`)
  }
}
