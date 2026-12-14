import type { GuideRequest, Task, UsageCategory } from '../contracts.ts'
import { RadioBrain } from './brain.ts'
import { codexSession } from './codex-session.ts'

export class CodexBrain extends RadioBrain {
  async runTask<T>(task: Task<T>): Promise<T | null> {
    let result: T | null = null
    const tools = task.tools((value) => { result = value })
    await codexSession({ ...task, tools, finished: () => result !== null,
      lowEffort: task.thinking === 'disabled', webSearch: task.builtins?.includes('WebSearch') ?? false,
      onUsage: this.onUsage })
    return result
  }

  runGuide(req: GuideRequest): Promise<string> {
    return codexSession({ ...req, onUsage: this.onUsage })
  }

  protected async generate(category: UsageCategory, systemPrompt: string, prompt: string, signal?: AbortSignal) {
    const text = await codexSession({ category, model: this.model, systemPrompt, prompt, maxTurns: 1,
      ...(signal && { signal }), onUsage: this.onUsage })
    if (!text) throw new Error('Codex produced no text. Check codex login and network access.')
    return text
  }
}
