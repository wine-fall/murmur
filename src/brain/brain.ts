// Brain implementations (spec 01 §3.2) behind the Brain contract.
//
// StubBrain — canned, dependency-free text: the fake for the fast test layer
// and offline runs. ClaudeBrain — the real Brain on
// @anthropic-ai/claude-agent-sdk: stateless one-shot query() per call, persona
// as the system prompt, the compact transcript re-sent each time (master §6),
// fully isolated from the user's local Claude Code environment (spec 01 §3.2).
// Batched talk generation rides the in-process MCP tool seam (spec 03-01):
// the model answers by calling emit_talk_beats, so the result arrives as
// schema-validated args, never scraped free text.

import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  createSdkMcpServer,
  query,
  type HookCallback,
  type McpSdkServerConfigWithInstance,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import type {
  Brain,
  ContextPack,
  FetchedTopic,
  FetchTopicsRequest,
  GuideCapable,
  GuideRequest,
  Harness,
  SeedAnswer,
  TalkBeat,
  Task,
  Turn,
  UsageCategory,
} from '../contracts.ts'
import { buildSeedPersonaPrompt, DEFAULT_PERSONA_PATH, hostSystemPrompt, SEED_PERSONA_SYSTEM_PROMPT } from '../prompts/persona.ts'
import { buildCompactionPrompt, COMPACTION_SYSTEM_PROMPT } from '../prompts/profile.ts'
import { buildRespondPrompt } from '../prompts/reply.ts'
import { buildNextTalkPrompt, buildNextTalksPrompt } from '../prompts/talk.ts'
import { renderPersona } from './persona.ts'
import { fetchTopicsTask } from './rwt.ts'
import { emitTalkBeatsTool } from './talk-tools.ts'

// Canned English fake output so the loop looks realistic with no network. The
// stub's language is irrelevant to the product: the real radio's language is
// produced by the model from the persona prompt (DESIGN §0).
const STUB_SEGMENTS = [
  "It's late, and it's just you and me on the air tonight. Let's talk about nothing in particular.",
  'A thought drifted past just now -- the older we get, the more we swallow the things we meant to say.',
  "I'm half in the mood to drop a song here, but music's still a little ways off. Voice will keep you company for now.",
  "Nothing's stirring outside. This kind of quiet is actually nice -- like the world set you down gently.",
  'I keep thinking company is really just this: a voice that stays, that does not rush you or ask anything of you.',
] as const

export class StubBrain implements Brain {
  private i = 0

  private next(): string {
    const text = STUB_SEGMENTS[this.i % STUB_SEGMENTS.length]!
    this.i++
    return text
  }

  async nextTalks(_ctx: ContextPack, count: number): Promise<TalkBeat[]> {
    return Array.from({ length: count }, () => ({ text: this.next() }))
  }

  async respond(userText: string, _ctx: ContextPack): Promise<string> {
    return `Mm -- you said "${userText}". I heard you. Let's follow that thread a little.`
  }

  async compactProfile(profile: string, _transcript: readonly Turn[]): Promise<string> {
    // Offline: leave the profile unchanged so a stub run's canned chatter never
    // rewrites it (spec 05 §2.4 — compaction is a no-op on the stub).
    return profile
  }

  async seedPersona(_answers: readonly SeedAnswer[], language: string): Promise<string> {
    // Offline: hand back the bundled seed, so a stub onboarding is inert and
    // still produces a loadable persona (spec 06 §2.2) — with its language slot
    // filled, since what this returns is written to the listener's home.
    return renderPersona(readFileSync(DEFAULT_PERSONA_PATH, 'utf-8').trim(), language)
  }

  async fetchTopics(_req: FetchTopicsRequest): Promise<FetchedTopic[]> {
    // Offline: an empty pool never offers, so a stub run is its pre-spec-13 self.
    return []
  }
}

// Full isolation from the user's local Claude Code environment: no CLAUDE.md /
// settings / plugins / hooks (settingSources: []), no tools, no skills, no MCP,
// no slash commands. Subscription OAuth is inherited from the local Claude Code
// login by the SDK. Factored out so the isolation invariant is unit-testable
// without any network call (mirrors the Python build verified against the SDK
// init payload).
export function isolatedOptions(systemPrompt: string, model: string): Options {
  return {
    systemPrompt,
    model,
    settingSources: [],
    allowedTools: [],
    tools: [],
    mcpServers: {},
    skills: [],
    maxTurns: 1,
    includePartialMessages: true, // the final usage rides the stream (UsageMeter)
    extraArgs: { 'disable-slash-commands': null },
  }
}

// Options for an agentic task over murmur's OWN in-process MCP tools (spec
// 03-01 §2.1): same isolation, but the allowlist is exactly murmur's tools.
// `builtins` (spec 13 §2.2) are the SDK's own tools a task may use beside
// murmur's: on `tools` so they are the whole built-in surface, and on
// `allowedTools` so the run never stops to ask. Default none.
// `thinking` is the task's own call (Task.thinking): omitted, the SDK default
// stands.
export function agenticOptions(
  systemPrompt: string,
  model: string,
  server: McpSdkServerConfigWithInstance,
  toolNames: string[],
  maxTurns: number,
  builtins: readonly string[] = [],
  thinking?: 'disabled',
): Options {
  return {
    systemPrompt,
    model,
    settingSources: [],
    strictMcpConfig: true,
    tools: [...builtins],
    allowedTools: [...toolNames, ...builtins],
    mcpServers: { murmur: server },
    skills: [],
    maxTurns,
    includePartialMessages: true,
    ...(thinking === 'disabled' && { thinking: { type: 'disabled' as const } }),
    extraArgs: { 'disable-slash-commands': null },
  }
}

// Built-in Claude Code tools the guide harness may use to diagnose + repair
// the environment. A curated set (no network fetch tools) — the bounded
// surface a setup/repair task needs, in contrast to the tool-less find-music
// task (per-task tool surface, spec 03-03 §3).
// WebFetch is here so the guide can read a provider's CURRENT terms instead of
// repeating a free-tier date from training (spec 03-03 §7.2); it is strictly
// narrower than the Bash already on the list.
export const GUIDE_BUILTINS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch'] as const

// Where a credential lives (spec 03-03 §7.2: voice.json holds the api key,
// .env* the remote-voice creds, $MURMUR_HOME under ~/.murmur, the process
// environment): any tool input referencing these is refused. Tested against
// the WHOLE input, so a Grep path or a glob hits it too.
export const SECRET_PATH = /\.env\b|voice\.json|sources\.json|\.murmur\b|\benviron\b/i

// Bash-only atoms: a secret-shaped name, an environment dump (bare `env` is a
// dump, `/usr/bin/env <program>` is a launcher), or a parameter expansion —
// the guard cannot tell $HOME from $SOME_KEY, and a denied `$HOME` is cheap
// to rephrase as a literal path. URLs are stripped before the name test: the
// voice walkthrough legitimately opens .../app/api-keys pages.
export const SECRET_NAME = /api[_-]?key|secret|password|credential|token/i
const ENV_DUMP = /\bprintenv\b|\benv\b\s*(?:$|[|;&)])|\b(?:set|export|declare|typeset)\b/
const EXPANSION = /\$(?![?(])/

// This guard is a tripwire against ACCIDENTAL credential ingestion, not a
// sandbox: the model is shaped by the prompt, not adversarial, and a regex
// cannot enumerate every read of every secret. It refuses the shapes a
// diagnosis plausibly wanders into; the deny reason teaches the model why.
export function isSecretBearing(toolName: string, input: unknown): boolean {
  // murmur-owned tools are exempt — their handlers own the secret channel
  // (write_voice_config reads the key at the keyboard, never the transcript).
  if (toolName.startsWith('mcp__murmur__')) return false
  if (SECRET_PATH.test(JSON.stringify(input))) return true
  if (toolName !== 'Bash') return false
  const command = z.object({ command: z.string() }).safeParse(input)
  if (!command.success) return false
  const cmd = command.data.command.replace(/https?:\/\/\S+/g, '')
  return SECRET_NAME.test(cmd) || ENV_DUMP.test(cmd) || EXPANSION.test(cmd)
}

export const SECRET_DENY_MESSAGE =
  'murmur never lets a session read credential-bearing files or variables: ' +
  'the result would be kept in the session transcript. Secrets reach murmur ' +
  'only through its own tools (write_voice_config asks at the keyboard).'

// The transcript-protection red line, enforced where EVERY tool use passes:
// the SDK consults canUseTool only when its own policy would ask, and Read /
// safe Bash commands never ask — so the permission callback alone cannot keep
// a credential out of the transcript (smoke-proven: a Read of .env sailed
// straight through it). A PreToolUse hook fires unconditionally.
const secretGuard: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse') return {}
  if (isSecretBearing(input.tool_name, input.tool_input)) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: SECRET_DENY_MESSAGE,
      },
    }
  }
  return {}
}

// Options for the guide harness (spec 03-03): same isolation as the other
// harnesses (no user settings/skills/MCP), but the curated BUILT-IN tools are
// enabled. The surface is bounded via `tools` — NOT `allowedTools`, which
// only pre-approves and does not bound what exists. Factored out so the
// isolation, the bounded surface, and the secret-guard hook are unit-testable
// without a network call. murmur-owned tools ride the same `tools` allowlist
// as the built-ins (spec 03-03 §7.2's write_voice_config).
export function guideOptions(req: GuideRequest): Options {
  const extra = req.tools ?? []
  const server = extra.length > 0 ? createSdkMcpServer({ name: 'murmur', tools: [...extra] }) : null
  return {
    systemPrompt: req.systemPrompt,
    model: req.model,
    settingSources: [],
    strictMcpConfig: true,
    tools: [...GUIDE_BUILTINS, ...extra.map((t) => `mcp__murmur__${t.name}`)],
    mcpServers: server === null ? {} : { murmur: server },
    skills: [],
    permissionMode: req.permissionMode ?? 'default',
    hooks: { PreToolUse: [{ hooks: [secretGuard] }] },
    ...(req.canUseTool !== undefined && { canUseTool: req.canUseTool }),
    maxTurns: req.maxTurns,
    includePartialMessages: true,
    extraArgs: { 'disable-slash-commands': null },
  }
}

// What one Claude call spent, from the SDK's per-API-call usage (DESIGN §7
// row 3). Report only: nothing reads it back to cap or steer.
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type UsageRecord = Usage & { category: UsageCategory; model: string }
export type UsageSink = (record: UsageRecord) => void

const UsageFieldsSchema = z.object({
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation_input_tokens: z.number().nullish(),
})

// Sums usage over one query, one entry per API call. The partial stream is
// the authority: message_start opens a call with its input and cache counts,
// and message_delta carries the final output — the assistant messages only
// ever hold the usage as of message_start, so their output reads near zero.
// Read off the stream rather than the result, because a task breaks the
// moment its tool finishes and never sees a result. Every field merges at its
// largest, so the assistant message for the same call never undercounts it.
export class UsageMeter {
  private calls = new Map<string, Usage>()
  private open: string | null = null

  observe(message: SDKMessage): void {
    if (message.type === 'stream_event') {
      const event = message.event
      if (event.type === 'message_start') {
        this.open = event.message.id
        this.merge(this.open, event.message.usage)
      } else if (event.type === 'message_delta' && this.open !== null) {
        this.merge(this.open, event.usage)
      } else if (event.type === 'message_stop') {
        this.open = null
      }
      return
    }
    if (message.type === 'assistant') this.merge(message.message.id ?? `call-${this.calls.size}`, message.message.usage)
  }

  private merge(id: string, raw: unknown): void {
    const fields = UsageFieldsSchema.safeParse(raw)
    if (!fields.success) return
    const f = fields.data
    const prev = this.calls.get(id)
    const max = (a: number | null | undefined, b: number | undefined) => Math.max(a ?? 0, b ?? 0)
    this.calls.set(id, {
      input: max(f.input_tokens, prev?.input),
      output: max(f.output_tokens, prev?.output),
      cacheRead: max(f.cache_read_input_tokens, prev?.cacheRead),
      cacheWrite: max(f.cache_creation_input_tokens, prev?.cacheWrite),
    })
  }

  // No API call is mid-stream: the last one opened has closed, so its final
  // usage is in. Always true on a query without partial messages.
  settled(): boolean {
    return this.open === null
  }

  // The total since the last drain, or null when no call was seen.
  drain(): Usage | null {
    if (this.calls.size === 0) return null
    const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const u of this.calls.values()) {
      total.input += u.input
      total.output += u.output
      total.cacheRead += u.cacheRead
      total.cacheWrite += u.cacheWrite
    }
    this.calls.clear()
    return total
  }
}

export function formatUsage(r: UsageRecord): string {
  return `usage category=${r.category} model=${r.model} in=${r.input} out=${r.output} cache_read=${r.cacheRead} cache_write=${r.cacheWrite}`
}

type OnUsage = (usage: Usage) => void

// How long a finished task waits for its call's final usage before it hands
// the result over anyway (measured: the delta trails the tool call by well
// under a second).
const USAGE_TAIL_MS = 2_000

type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>
  options?: Options
}) => AsyncIterable<SDKMessage> & { interrupt?: () => Promise<unknown> }

const userMessage = (text: string): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: text },
  parent_tool_use_id: null,
})

// The guide conversation loop (spec 03-03 §2), factored over an injectable
// query so the deterministic machinery is unit-testable against a fake SDK.
// Always streaming input: the multi-turn reply loop needs it, and the
// permission callback only works in that mode (the seam that bit the Python
// build as a unit-green regression).
export async function runGuideSession(queryFn: QueryFn, req: GuideRequest, onUsage?: OnUsage): Promise<string> {
  const meter = new UsageMeter()
  const report = (): void => {
    const usage = meter.drain()
    if (usage !== null) onUsage?.(usage)
  }
  // Turn-end coordination between the two async flows: the message loop fires
  // when a turn's result arrives; the input stream then pulls the user's reply.
  const waiters: (() => void)[] = []
  let fired = 0
  const turnEnded = {
    fire(): void {
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter()
      else fired++
    },
    wait(): Promise<void> {
      if (fired > 0) {
        fired--
        return Promise.resolve()
      }
      return new Promise((resolve) => waiters.push(resolve))
    },
  }

  async function* input(): AsyncGenerator<SDKUserMessage> {
    yield userMessage(req.prompt)
    if (req.nextUserInput === undefined) return // single-shot: end after one turn
    while (true) {
      await turnEnded.wait()
      const reply = await req.nextUserInput()
      if (reply === null) return // user done -> the SDK closes the session
      yield userMessage(reply)
    }
  }

  const parts: string[] = []
  // The message loop, raced against the interrupt: a /quit must not wait for
  // the agent to finish the turn in flight. However the loop exits — done,
  // interrupted, or a thrown handler — the finally closes the SDK subprocess
  // (the guarantee breaking a for-await gave), without awaiting it: the exit
  // must not hang on a slow subprocess teardown.
  const INTERRUPTED = 'interrupted' as const
  const interrupted = req.interrupt?.then(() => INTERRUPTED)
  const query = queryFn({ prompt: input(), options: guideOptions(req) })
  // The live handle (Esc's seam): interruptTurn asks the SDK to end the turn
  // in flight — it answers with that turn's result, so the reply loop below
  // keeps running. Best-effort by design: a query without interrupt support
  // no-ops, and a failure must not surface through a keypress.
  req.onSession?.({
    interruptTurn: async () => {
      await Promise.resolve(query.interrupt?.()).catch(() => {})
    },
  })
  const iterator = query[Symbol.asyncIterator]()
  try {
    while (true) {
      const step =
        interrupted === undefined
          ? await iterator.next()
          : await Promise.race([iterator.next(), interrupted])
      if (step === INTERRUPTED) break
      if (step.done === true) break
      const message = step.value
      meter.observe(message)
      if (message.type === 'assistant') {
        for (const block of message.message.content) {
          if (block.type === 'text' && block.text) {
            parts.push(block.text)
            req.onText?.(block.text) // stream out as it arrives
          } else if (block.type === 'tool_use') {
            req.onToolUse?.(block.name, toolDetail(block.input), block.id)
          }
        }
      } else if (message.type === 'user') {
        // Tool results come back as synthesized user messages. Typed replies
        // are string content (or text blocks) and never match `tool_result`.
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result') {
              req.onToolResult?.(toolResultText(block.content), block.is_error === true, block.tool_use_id)
            }
          }
        }
      } else if (message.type === 'result') {
        report()
        turnEnded.fire()
      }
    }
  } finally {
    report() // a turn cut by /quit still spent what it spent
    void iterator.return?.().catch(() => {})
  }
  return parts.join('\n').trim()
}

// One line naming what a tool is about to do: a Bash command reads best as
// itself; every other input reads as compact JSON.
export function toolDetail(input: unknown): string {
  const command = z.object({ command: z.string() }).safeParse(input)
  return command.success ? command.data.command : JSON.stringify(input)
}

function toolResultText(content: string | { type: string; text?: string }[] | undefined): string {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

// The harness (spec 03-01 §2.1): a bounded tool-use loop over murmur's OWN
// in-process tools, capability-agnostic — music discovery and brain cadence
// ride the same entry point. The task ends as soon as a tool calls `finish`;
// breaking the iteration closes the query subprocess. The SDK runs a tool as
// its tool_use block closes, ahead of the message_delta carrying the call's
// final usage, so the break waits for that call to close. Factored over an
// injectable query like the guide loop.
export async function runHarnessTask<T>(
  queryFn: QueryFn,
  task: Task<T>,
  onUsage?: OnUsage,
  tailMs = USAGE_TAIL_MS,
): Promise<T | null> {
  let captured: T | null = null
  const tools = task.tools((value) => (captured = value))
  const server = createSdkMcpServer({ name: 'murmur', tools })
  const allowed = tools.map((t) => `mcp__murmur__${t.name}`)
  const meter = new UsageMeter()
  const q = queryFn({
    prompt: task.prompt,
    options: agenticOptions(task.systemPrompt, task.model, server, allowed, task.maxTurns, task.builtins, task.thinking),
  })
  const iterator = q[Symbol.asyncIterator]()
  // Once the result is in, the usage tail is best-effort: bounded by a
  // deadline, and a stream that dies in it never costs the result.
  let deadline: Promise<'late'> | null = null
  try {
    while (true) {
      if (captured !== null && deadline === null) deadline = sleep(tailMs, 'late' as const, { ref: false })
      const step = deadline === null ? await iterator.next() : await Promise.race([iterator.next(), deadline])
      if (step === 'late' || step.done === true) break
      meter.observe(step.value)
      if (captured !== null && meter.settled()) break
    }
  } catch (err) {
    if (captured === null) throw err
  } finally {
    void iterator.return?.().catch(() => {})
    const usage = meter.drain()
    if (usage !== null) onUsage?.(usage)
  }
  return captured
}

// Both online providers use the same radio prompts, fallbacks and terminal tools.
export abstract class RadioBrain implements Brain, Harness, GuideCapable {
  readonly model: string
  protected readonly onUsage: UsageSink | undefined

  constructor(model: string, onUsage?: UsageSink) {
    this.model = model
    this.onUsage = onUsage
  }

  abstract runTask<T>(task: Task<T>): Promise<T | null>
  abstract runGuide(req: GuideRequest): Promise<string>
  protected abstract generate(category: UsageCategory, persona: string, prompt: string, signal?: AbortSignal): Promise<string>

  async nextTalks(ctx: ContextPack, count: number): Promise<TalkBeat[]> {
    const beats = await this.runTask<TalkBeat[]>({
      category: 'beat',
      systemPrompt: hostSystemPrompt(ctx.persona),
      prompt: buildNextTalksPrompt(ctx, count),
      model: this.model,
      maxTurns: 2,
      tools: (finish) => [emitTalkBeatsTool(count, finish)],
    })
    if (beats !== null) return beats
    // The model never made the terminal call. Degrade to one plain-text beat
    // rather than skip the segment into dead air (spec 04 §3.2).
    return [{ text: await this.generate('beat', hostSystemPrompt(ctx.persona), buildNextTalkPrompt(ctx)) }]
  }

  async respond(userText: string, ctx: ContextPack): Promise<string> {
    return this.generate('reply', hostSystemPrompt(ctx.persona), buildRespondPrompt(userText, ctx))
  }

  // A plain tool-less generation under a neutral system framing — bookkeeping,
  // not the host speaking. The Compactor runs this off the live loop.
  async compactProfile(profile: string, transcript: readonly Turn[]): Promise<string> {
    return this.generate('compact', COMPACTION_SYSTEM_PROMPT, buildCompactionPrompt(profile, transcript))
  }

  // One tool-less fold of the onboarding answers into a persona, on the good
  // tier: it happens once per install and every later beat inherits it (spec
  // 06 §3.3).
  async seedPersona(answers: readonly SeedAnswer[], language: string, signal?: AbortSignal): Promise<string> {
    return this.generate('seed', SEED_PERSONA_SYSTEM_PROMPT, buildSeedPersonaPrompt(answers, language), signal)
  }

  // The real-world fetch (spec 13 §2.2): the same bounded loop, with WebSearch
  // let in and the cheap tier driving. null (budget out, no terminal call)
  // reads as "nothing this round".
  async fetchTopics(req: FetchTopicsRequest): Promise<FetchedTopic[]> {
    return (await this.runTask(fetchTopicsTask(req, this.model))) ?? []
  }

}

export class ClaudeBrain extends RadioBrain {
  private tap(category: UsageCategory, model: string): OnUsage {
    return (usage) => this.onUsage?.({ category, model, ...usage })
  }

  runTask<T>(task: Task<T>): Promise<T | null> {
    return runHarnessTask(query, task, this.tap(task.category, task.model))
  }

  runGuide(req: GuideRequest): Promise<string> {
    return runGuideSession(query, req, this.tap(req.category, req.model))
  }

  protected generate(category: UsageCategory, persona: string, prompt: string, signal?: AbortSignal): Promise<string> {
    return generateText(query, persona, prompt, this.model, signal, this.tap(category, this.model))
  }
}

// One tool-less generation, factored over an injectable query like the guide
// loop. `signal` aborts the SDK subprocess; the stream then simply ends, so
// the abort is re-raised here rather than read as a short answer.
export async function generateText(
  queryFn: QueryFn,
  persona: string,
  prompt: string,
  model: string,
  signal?: AbortSignal,
  onUsage?: OnUsage,
): Promise<string> {
  const aborted = () => (signal?.reason instanceof Error ? signal.reason : new Error('generation aborted'))
  // A signal already cut before the call: no listener would ever fire, so
  // refuse here rather than start a subprocess nobody is waiting for.
  if (signal?.aborted) throw aborted()
  const abortController = new AbortController()
  signal?.addEventListener('abort', () => abortController.abort(signal.reason), { once: true })
  const parts: string[] = []
  const meter = new UsageMeter()
  try {
    for await (const message of queryFn({ prompt, options: { ...isolatedOptions(persona, model), abortController } })) {
      meter.observe(message)
      if (message.type !== 'assistant') continue
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text) parts.push(block.text)
      }
    }
  } finally {
    // A call that failed or was cut still spent what it spent.
    const usage = meter.drain()
    if (usage !== null) onUsage?.(usage)
  }
  if (signal?.aborted) throw aborted()
  const text = parts.join('').trim()
  if (!text) throw new Error('ClaudeBrain produced no text (check Claude Code login / network)')
  return text
}
