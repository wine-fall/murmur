// Codex setup only launches a package manager for a dependency that failed
// preflight. The selected package and arguments come from this table.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

const dependency = z.enum(['yt-dlp', 'ffmpeg', 'bun'])
type Dependency = z.infer<typeof dependency>
const manager = z.enum(['brew', 'uv', 'apt-get', 'npm'])
const commands: Record<Dependency, Partial<Record<z.infer<typeof manager>, string[]>>> = {
  'yt-dlp': { brew: ['install', 'yt-dlp'], uv: ['tool', 'install', '--upgrade', 'yt-dlp[default]'], 'apt-get': ['install', '-y', 'yt-dlp'] },
  ffmpeg: { brew: ['install', 'ffmpeg'], 'apt-get': ['install', '-y', 'ffmpeg'] },
  bun: { brew: ['install', 'bun'], npm: ['install', '--global', 'bun'] },
}
const exec = promisify(execFile)

export function dependencyRepairTool(allowed: readonly Dependency[], run = async (cmd: string, args: string[], signal?: AbortSignal) => {
  await exec(cmd, args, { timeout: 120_000, maxBuffer: 2_000_000, signal })
  return 'Package manager completed.'
}) {
  return tool('install_radio_dependency',
    'Install or upgrade a missing radio dependency using the listener\'s package manager. Available dependencies: ' + allowed.join(', '),
    { dependency, manager }, async (args, extra) => {
      const argv = commands[args.dependency][args.manager]
      if (!allowed.includes(args.dependency) || !argv) {
        return { isError: true, content: [{ type: 'text', text: 'This repair is unavailable.' }] }
      }
      try {
        const context = z.object({ signal: z.instanceof(AbortSignal).optional() }).parse(extra)
        const text = await run(args.manager, argv, context.signal)
        return { content: [{ type: 'text', text }] }
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'The package manager could not complete the installation. Check availability and permissions.' }] }
      }
    })
}
