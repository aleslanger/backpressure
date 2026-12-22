// This is a convenience guard for common foreground commands, not a shell parser.
const heavy = /^(?:docker(?:-compose)?\s+(?:compose\s+)?(?:(?:-f|--file|-p|--project-name|--profile|--env-file)\s+\S+\s+)*(?:run|up|build|exec|start)|go\s+(?:test|build)|cargo\s+(?:test|build)|(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|build)|(?:npx\s+)?(?:vitest|jest|playwright\s+test)|(?:python3?\s+-m\s+)?pytest|make)(?=\s|$|:)/

export function guard(command: string): string | null {
  for (const piece of command.split(/[;&|\n]+/)) {
    const cmd = piece.trim().replace(/^(?:(?:env|sudo|[\w]+=[^\s]+)\s+)+/, '')
    if (!heavy.test(cmd)) continue
    return 'Backpressure protection: queue foreground tests with bp-run COMMAND. Use bp-run docker IMAGE [COMMAND] or bp-run compose SERVICE [COMMAND] for a single limited container. Do not start detached workloads.'
  }
  return null
}
