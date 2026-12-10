// Pure text meters for the resource row: block characters, eighths for the last cell.

import type { BandItem } from '../types'

export const METER_CELLS = 6

const FULL = '█'
const TRACK = '░'
/** U+258F..U+2589: one to seven eighths of a cell, left aligned. */
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'] as const
const EIGHTHS_PER_CELL = 8

/** The filled part and the empty track of a meter `cells` wide. */
export const meter = (fraction: number, cells: number): { filled: string; track: string } => {
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0
  const eighths = Math.round(clamped * cells * EIGHTHS_PER_CELL)
  const whole = Math.floor(eighths / EIGHTHS_PER_CELL)
  const partial = EIGHTHS[eighths % EIGHTHS_PER_CELL] ?? ''
  const used = whole + (partial === '' ? 0 : 1)
  return { filled: FULL.repeat(whole) + partial, track: TRACK.repeat(cells - used) }
}

export const SEPARATOR = ' │ '

/** ⚠ and ⛔ draw two cells wide in most terminals, plus the space after them. */
const MARK_WIDTH = 3

const itemWidth = (item: BandItem, withMeter: boolean): number =>
  (item.level === 'ok' ? 0 : MARK_WIDTH) +
  item.label.length +
  1 +
  (withMeter && item.fraction !== null ? METER_CELLS + 1 : 0) +
  item.value.length

/** Columns the row takes, with or without its meters. */
export const rowWidth = (items: readonly BandItem[], withMeters: boolean): number =>
  items.reduce((sum, item) => sum + itemWidth(item, withMeters), 0) + SEPARATOR.length * Math.max(0, items.length - 1)

/** A run of text on the row: `level` colours it, `dim` greys it, neither leaves the theme's text colour. */
export type Run = { text: string; tone: BandItem['level'] | 'dim' | 'plain' }

const MARK: Readonly<Record<BandItem['level'], string>> = { ok: '', warn: '⚠ ', crit: '⛔ ' }

const itemRuns = (item: BandItem, withMeter: boolean): Run[] => {
  const bar = withMeter && item.fraction !== null ? meter(item.fraction, METER_CELLS) : null
  const runs: Run[] = [
    ...(item.level === 'ok' ? [] : [{ text: MARK[item.level], tone: item.level }]),
    { text: `${item.label} `, tone: 'plain' },
    ...(bar === null ? [] : [{ text: bar.filled, tone: item.level }, { text: `${bar.track} `, tone: 'dim' as const }]),
    { text: item.value, tone: item.level },
  ]
  return runs.filter(run => run.text !== '')
}

const SEPARATOR_RUN: Run = { text: SEPARATOR, tone: 'dim' }

/** Whole items packed greedily into lines no wider than `columns`; an item wider than that gets a line alone. */
const pack = (items: readonly BandItem[], columns: number, withMeters: boolean): BandItem[][] =>
  items.reduce<BandItem[][]>((lines, item) => {
    const last = lines.at(-1)
    if (last === undefined || rowWidth([...last, item], withMeters) > columns) return [...lines, [item]]
    return [...lines.slice(0, -1), [...last, item]]
  }, [])

/** At most `maxLines` lines: the overflow joins the last. */
const fold = (lines: readonly BandItem[][], maxLines: number): BandItem[][] =>
  lines.length <= maxLines ? [...lines] : [...lines.slice(0, maxLines - 1), lines.slice(maxLines - 1).flat()]

const lineRuns = (line: readonly BandItem[], withMeters: boolean): Run[] =>
  line.flatMap((item, i) => [...(i === 0 ? [] : [SEPARATOR_RUN]), ...itemRuns(item, withMeters)])

/**
 * The row as lines of runs. With meters it wraps whole items onto as many lines as `maxLines`
 * allows; where that is not enough the meters go, and what still does not fit joins the last
 * line, for the surface to cut at its edge rather than drop an item unseen.
 */
export const rowLines = (items: readonly BandItem[], columns: number, maxLines: number): Run[][] => {
  const withMeters = pack(items, columns, true)
  const isWithMeters = withMeters.length <= maxLines
  const lines = isWithMeters ? withMeters : fold(pack(items, columns, false), maxLines)
  return lines.map(line => lineRuns(line, isWithMeters))
}
