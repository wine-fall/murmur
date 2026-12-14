// Codex app-server v2 speaks newline-delimited JSON-RPC over the child's
// private stdio. Each invocation owns one ephemeral thread and its tool set.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'

import type { GuideRequest } from '../contracts.ts'
import { toolDetail, type UsageSink } from './brain.ts'
import { codexToolset } from './codex-tools.ts'

const packet = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
})
const started = z.object({
  thread: z.object({ id: z.string(), ephemeral: z.literal(true) }),
  model: z.string(), approvalPolicy: z.literal('never'), instructionSources: z.array(z.string()).length(0),
})
const toolCall = z.object({
  tool: z.string(), callId: z.string(), arguments: z.record(z.string(), z.unknown()),
})
const turnState = z.object({ turn: z.object({
  id: z.string(), status: z.string(), error: z.object({ message: z.string() }).nullish(),
}) })
const agentText = z.object({ item: z.object({ type: z.literal('agentMessage'), text: z.string() }) })
const usageFields = z.object({ inputTokens: z.number(), outputTokens: z.number(),
  cachedInputTokens: z.number(), cacheWriteInputTokens: z.number().optional() })
const responseUsage = z.object({ usage: usageFields.nullish() })

type Session = GuideRequest & {
  webSearch?: boolean
  lowEffort?: boolean
  signal?: AbortSignal
  finished?: () => boolean
  onUsage?: UsageSink | undefined
}

// The CLI settings layer merges tables. Explicitly disable any configured
// MCP server by name before the thread is constructed.
const configuredServers = z.object({ config: z.object({
  mcp_servers: z.record(z.string(), z.unknown()).nullish(),
}) })

export async function codexSession(req: Session): Promise<string> {
  req.signal?.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'murmur-codex-'))
  try {
    return await runThread(req, cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function runThread(req: Session, cwd: string): Promise<string> {
  const tools = codexToolset(req.tools ?? [])
  const flags = ['mcp_servers={}', 'project_doc_max_bytes=0', 'skills.include_instructions=false',
    'features.shell_tool=false', 'features.hooks=false', 'features.apps=false', 'features.plugins=false',
    'agents.enabled=false', 'features.multi_agent_v2=false', 'features.browser_use=false',
    'features.memories=false', 'features.code_mode=false', 'features.shell_snapshot=false', 'notify=[]']
  const child = spawn('codex', ['app-server', ...flags.flatMap((flag) => ['-c', flag])], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  const controller = new AbortController()
  let spawnError: Error | undefined
  let failure = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    for (const line of chunk.split('\n')) if (line.startsWith('Error:')) failure = line.slice(0, 400)
  })
  child.on('error', (err) => { spawnError = err })
  // A CLI that fails to start can close the pipe before initialize is written.
  child.stdin.on('error', () => {})
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let turnController = new AbortController()
  let interrupted = Promise.withResolvers<null>()
  const cancelTurn = () => { turnController.abort(); interrupted.resolve(null) }
  const stop = () => { controller.abort(); cancelTurn(); child.kill() }
  req.signal?.addEventListener('abort', stop, { once: true })
  if (req.signal?.aborted) stop()
  const left = req.interrupt?.then(() => { stop(); return null })
  let seq = 0
  const send = (message: object) => {
    if (!controller.signal.aborted && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n')
  }
  const request = (method: string, params: object) => {
    const id = ++seq
    send({ id, method, params })
    return id
  }
  const init = request('initialize', { clientInfo: { name: 'murmur', version: '1' }, capabilities: { experimentalApi: true } })
  let readConfig = -1, start = -1, startTurn = -1
  let threadId = '', turnId = '', model = req.model
  let replies = 0, rounds = 0, calls = 0
  const parts: string[] = []
  const turn = (prompt: string) => {
    turnId = ''
    turnController = new AbortController()
    interrupted = Promise.withResolvers<null>()
    startTurn = request('turn/start', { threadId, input: [{ type: 'text', text: prompt }],
      ...(req.lowEffort && { effort: 'low' }) })
  }
  const cut = () => {
    cancelTurn()
    if (turnId) request('turn/interrupt', { threadId, turnId })
  }
  try {
    const messages = lines[Symbol.asyncIterator]()
    while (true) {
      const line = await messages.next()
      if (line.done) {
        req.signal?.throwIfAborted()
        if (controller.signal.aborted) break
        if (spawnError) throw new Error('Cannot start Codex CLI. Install codex and run codex login.', { cause: spawnError })
        throw new Error(failure || 'Codex CLI closed the session. Check codex login and network access.')
      }
      const msg = packet.parse(JSON.parse(line.value))
      if (msg.error) throw new Error('Codex: ' + msg.error.message)
      if (!msg.method && msg.id === init) {
        const agent = z.object({ userAgent: z.string() }).parse(msg.result).userAgent
        const version = /^(?:[^/]+)\/(\d+)\.(\d+)/.exec(agent)
        if (!version || (Number(version[1]) === 0 && Number(version[2]) < 172)) {
          throw new Error('murmur needs Codex CLI 0.172 or newer. Update codex and retry.')
        }
        send({ method: 'initialized' })
        readConfig = request('config/read', { cwd, includeLayers: false })
      } else if (!msg.method && msg.id === readConfig) {
        const servers = configuredServers.parse(msg.result).config.mcp_servers ?? {}
        const disabled = Object.fromEntries(Object.keys(servers).map((name) => [name, { enabled: false }]))
        start = request('thread/start', {
          cwd, ephemeral: true, environments: [], selectedCapabilityRoots: [],
          sandbox: 'read-only', approvalPolicy: 'never', baseInstructions: req.systemPrompt, developerInstructions: '',
          experimentalRawEvents: true, dynamicTools: tools.specs,
          config: { mcp_servers: disabled, web_search: req.webSearch ? 'live' : 'disabled' },
          ...(req.model !== 'default' && { model: req.model }),
        })
      } else if (!msg.method && msg.id === start) {
        const ready = started.parse(msg.result)
        threadId = ready.thread.id
        model = ready.model
        turn(req.prompt)
        req.onSession?.({ interruptTurn: async () => cut() })
      } else if (!msg.method && msg.id === startTurn) {
        turnId = z.object({ turn: z.object({ id: z.string() }) }).parse(msg.result).turn.id
        if (turnController.signal.aborted) cut()
      } else if (msg.method === 'item/tool/call' && msg.id !== undefined) {
        if (++calls > req.maxTurns) break
        const call = toolCall.parse(msg.params)
        const result = await Promise.race([dispatch(call, tools, req, turnController.signal), interrupted.promise])
        if (!result) continue
        req.onToolResult?.(result.contentItems.map((item) => item.text).join('\n'), !result.success, call.callId)
        if (req.finished?.() || rounds >= req.maxTurns) break
        send({ id: msg.id, result })
      } else if (msg.method === 'item/completed') {
        const item = agentText.safeParse(msg.params)
        if (item.success && item.data.item.text) {
          parts.push(item.data.item.text)
          req.onText?.(item.data.item.text)
        }
      } else if (msg.method === 'rawResponse/completed') {
        // The CLI reports spend before dispatching this response's dynamic calls.
        const usage = responseUsage.parse(msg.params).usage
        if (usage) req.onUsage?.({
          category: req.category, model, input: usage.inputTokens - usage.cachedInputTokens,
          output: usage.outputTokens, cacheRead: usage.cachedInputTokens, cacheWrite: usage.cacheWriteInputTokens ?? 0,
        })
        if (++rounds > req.maxTurns) break
      } else if (msg.method === 'turn/completed') {
        const state = turnState.parse(msg.params).turn
        if (state.status === 'failed') throw new Error('Codex: ' + (state.error?.message ?? 'turn failed'))
        if (!req.nextUserInput || ++replies >= req.maxTurns || rounds >= req.maxTurns) break
        const input = req.nextUserInput()
        const next = left ? await Promise.race([input, left]) : await input
        if (next === null || controller.signal.aborted) break
        turn(next)
      } else if (msg.method && msg.id !== undefined) {
        // Native approvals and tools are outside this radio thread's surface.
        send({ id: msg.id, error: { code: -32601, message: 'Request unavailable in murmur.' } })
      }
    }
    req.signal?.throwIfAborted()
    return parts.join('\n').trim()
  } finally {
    req.signal?.removeEventListener('abort', stop)
    stop()
    lines.close()
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 1000)
    try { await closed } finally { clearTimeout(kill) }
  }
}

async function dispatch(call: z.infer<typeof toolCall>, tools: ReturnType<typeof codexToolset>,
  req: Session, signal: AbortSignal) {
  const denied = (text: string) => ({ success: false, contentItems: [{ type: 'inputText', text }] })
  if (!tools.specs.some((spec) => spec.name === call.tool)) return denied('Tool unavailable.')
  const name = 'mcp__murmur__' + call.tool
  req.onToolUse?.(name, toolDetail(call.arguments), call.callId)
  const decision = await req.canUseTool?.(name, call.arguments, { signal, toolUseID: call.callId, requestId: call.callId })
  if (decision?.behavior === 'deny') return denied(decision.message)
  if (signal.aborted) return denied('Turn interrupted.')
  return tools.call(call.tool, decision?.updatedInput ?? call.arguments, signal)
}
