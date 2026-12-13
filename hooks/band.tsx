// The coloured resource row. On the terminal it sits under the prompt, right above the
// person's own status line; elsewhere (the desktop has no status line site) above the prompt.
// Where the width runs out it wraps whole items onto further lines, as rows allow.

import { atom, read } from 'claude-code'
import type { On } from 'claude-code'

import type { BandItem } from '../types'
import { rowLines } from './meter'
import type { Run } from './meter'

// The state scan needs the atom written in each file that reads or writes it; register.ts has its twin.
const bandItems = atom({ plugin: 'backpressure', key: 'band' } as const, [] as BandItem[])

/** Theme colours, so the row suits light and dark themes alike. */
const COLOR = { ok: 'success', warn: 'warning', crit: 'error' } as const

/** Text props for a run: a level's colour, dim, or the theme's own text colour. */
const style = (run: Run): { color?: (typeof COLOR)[keyof typeof COLOR]; dimColor?: boolean } =>
  run.tone === 'dim' ? { dimColor: true } : run.tone === 'plain' ? {} : { color: COLOR[run.tone] }

/** Rows the person's own status line output takes. */
const textRows = (text: string | null): number => (text === null || text === '' ? 0 : text.split('\n').length)

export const registerBand = (on: On): void => {
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const items = await read($, bandItems)
    if (items.length === 0 || e.props.maxRows < 1) return next(e)

    const spare = e.props.maxRows - textRows(e.props.text)
    const lines = rowLines(items, e.props.columns, Math.max(1, spare))
    // A blank row parts the resource row from the status line where one is left over.
    const hasGap = spare > lines.length
    const gap = hasGap ? { marginBottom: 1 } : {}
    // A wrapped row is also set off from above, when a row is left for it.
    const top = lines.length > 1 && spare > lines.length + (hasGap ? 1 : 0) ? { marginTop: 1 } : {}
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Box flexDirection="column" {...gap} {...top}>
          {lines.map(line => (
            <Box>
              {line.map(run => (
                <Text {...style(run)}>{run.text}</Text>
              ))}
            </Box>
          ))}
        </Box>
        {await next(e)}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // The terminal shows the row with its status line instead.
    if (e.surface === 'terminal' || e.props.hasSurvey) return next(e)
    const items = await read($, bandItems)
    if (items.length === 0) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const lines = rowLines(items, e.props.bodyColumns, Math.max(1, e.props.maxRows))
    const top = lines.length > 1 && e.props.maxRows > lines.length ? { marginTop: 1 } : {}
    return (
      <Box flexDirection="column" {...top}>
        {lines.map(line => (
          <Box>
            {line.map(run => (
              <Text {...style(run)}>{run.text}</Text>
            ))}
          </Box>
        ))}
      </Box>
    )
  })
}
