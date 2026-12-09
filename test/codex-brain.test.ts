import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { parseCli } from '../src/config.ts'
import { buildMemory, setupTargets } from '../src/app.ts'
import { PersistentMemoryStore } from '../src/memory/memory.ts'
import { setupOfferText } from '../src/setup/guide.ts'
import { codexToolset } from '../src/brain/codex-tools.ts'
import { CodexBrain } from '../src/brain/codex-brain.ts'
import { codexSession } from '../src/brain/codex-session.ts'
import { dependencyRepairTool } from '../src/setup/codex-repair.ts'

describe('Codex selection', () => {
  it('uses the selected provider for a normal broadcast and explicit setup', () => {
    const { config } = parseCli(['--setup'], { MURMUR_BRAIN: 'codex', MURMUR_HOME: mkdtempSync(join(tmpdir(), 'radio-codex-')) })
    expect(config.brain).toBe('codex')
    expect(config.model).not.toContain('claude')
    expect(buildMemory(config)).toBeInstanceOf(PersistentMemoryStore)
    const targets = setupTargets(config)
    expect(targets.model).toBe(config.model)
    expect(setupOfferText(targets, [])).toContain('codex')
    expect(parseCli(['--brain', 'claude'], { MURMUR_BRAIN: 'codex' }).config.model).toBe('claude-opus-5-5')
    expect(parseCli(['--brain', 'codex', '--model', 'test-model'], {}).config.model).toBe('test-model')
    expect(parseCli([], {}).config.brain).toBe('claude')
  })
})

describe('Codex dynamic tools', () => {
  it('advertises the existing schema and validates dispatch before calling the handler', async () => {
    const handle = vi.fn(async ({ count }: { count: number }) => ({ content: [{ type: 'text' as const, text: String(count) }] }))
    const tools = codexToolset([tool('pick', 'Choose a track', { count: z.number().int().positive() }, handle)])
    expect(tools.specs[0]).toMatchObject({ name: 'pick', inputSchema: { properties: { count: { type: 'integer' } } } })
    expect((await tools.call('other', {})).success).toBe(false)
    expect((await tools.call('pick', { count: -1 })).success).toBe(false)
    expect(handle).not.toHaveBeenCalled()
    expect(await tools.call('pick', { count: 3 })).toEqual({ success: true, contentItems: [{ type: 'inputText', text: '3' }] })
  })
})

describe('Codex v2 stdio session', () => {
  const brain = new CodexBrain('default')
  beforeEach(() => vi.stubEnv('PATH', join(import.meta.dirname, 'fixtures/codex') + delimiter + process.env.PATH))
  afterEach(() => vi.unstubAllEnvs())

  it('records spend and accepts a terminal tool on the last model round', async () => {
    const usage = vi.fn()
    const value = await new CodexBrain('default', usage).runTask<number>({
      category: 'plan', model: 'default', maxTurns: 1, systemPrompt: 'Plan a program.', prompt: 'pick',
      tools: (finish) => [tool('pick', 'Choose a count', { count: z.number() }, async ({ count }) => {
        finish(count)
        return { content: [] }
      })],
    })
    expect(value).toBe(7)
    expect(usage).toHaveBeenCalledWith({ category: 'plan', model: 'default-test', input: 3, output: 3, cacheRead: 2, cacheWrite: 0 })
  })

  it('does not use prose as a terminal result', async () => {
    expect(await brain.runTask({ category: 'plan', model: 'default', maxTurns: 1,
      systemPrompt: 'Plan.', prompt: 'pick', tools: () => [] })).toBeNull()
  })

  it('routes permissions, tool results and listener replies within one guide thread', async () => {
    const handle = vi.fn(async () => ({ content: [] }))
    const onText = vi.fn()
    const onToolResult = vi.fn()
    const result = await brain.runGuide({ category: 'guide', model: 'default', maxTurns: 4,
      systemPrompt: 'Guide.', prompt: 'pick', tools: [tool('pick', 'Pick', { count: z.number() }, handle)],
      canUseTool: async () => ({ behavior: 'deny', message: 'declined' }), onText, onToolResult,
      nextUserInput: vi.fn().mockResolvedValueOnce('follow up').mockResolvedValue(null),
    })
    expect(handle).not.toHaveBeenCalled()
    expect(onToolResult).toHaveBeenCalledWith('declined', true, 'pick-1')
    expect(onText.mock.calls.flat()).toEqual(['denied', 'reply 2'])
    expect(result).toContain('reply 2')
  })

  it('cuts a turn with Esc, then accepts another listener reply', async () => {
    const text = await brain.runGuide({ category: 'guide', model: 'default', maxTurns: 3,
      systemPrompt: 'Guide.', prompt: 'wait', onSession: (session) => void session.interruptTurn(),
      nextUserInput: vi.fn().mockResolvedValueOnce('continue').mockResolvedValue(null) })
    expect(text).toBe('reply 2')
  })

  it('closes on quit while a guide turn is waiting for the model', async () => {
    const quit = Promise.withResolvers<void>()
    const text = await brain.runGuide({ category: 'guide', model: 'default', maxTurns: 3,
      systemPrompt: 'Guide.', prompt: 'wait', onSession: () => quit.resolve(), interrupt: quit.promise })
    expect(text).toBe('')
  })

  it('returns when the listener quits during a pending permission decision', async () => {
    const quit = Promise.withResolvers<void>()
    const handle = vi.fn(async () => ({ content: [] }))
    await brain.runGuide({ category: 'guide', model: 'default', maxTurns: 3,
      systemPrompt: 'Guide.', prompt: 'pick', tools: [tool('pick', 'Pick', { count: z.number() }, handle)],
      interrupt: quit.promise,
      canUseTool: () => { quit.resolve(); return new Promise(() => {}) } })
    expect(handle).not.toHaveBeenCalled()
  })

  it('aborts an in-flight one-shot generation', async () => {
    const controller = new AbortController()
    await expect(codexSession({ category: 'seed', model: 'default', maxTurns: 1,
      systemPrompt: 'Seed.', prompt: 'wait', signal: controller.signal,
      onSession: () => controller.abort(new Error('listener left')) })).rejects.toThrow('listener left')
    await expect(brain.seedPersona([], 'English', controller.signal)).rejects.toThrow('listener left')
  })
})

describe('Codex setup repairs', () => {
  it('limits execution to the package named by a detected gap and a supported manager', async () => {
    const run = vi.fn().mockResolvedValue('installed')
    const repair = dependencyRepairTool(['bun'], run)
    const tools = codexToolset([repair])
    expect((await tools.call(repair.name, { dependency: 'ffmpeg', manager: 'brew' })).success).toBe(false)
    expect((await tools.call(repair.name, { dependency: 'bun', manager: 'uv' })).success).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect((await tools.call(repair.name, { dependency: 'bun', manager: 'npm' })).success).toBe(true)
    expect(run).toHaveBeenCalledWith('npm', ['install', '--global', 'bun'], undefined)
  })
})
