import { z } from 'zod'

import type { TaskTool } from '../contracts.ts'

const rawShape = z.record(z.string(), z.instanceof(z.ZodType))

export function codexToolset(tools: readonly TaskTool[]) {
  const entries = tools.map((tool) => ({ tool, schema: z.object(rawShape.parse(tool.inputSchema)) }))
  const specs = entries.map(({ tool, schema }) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(schema, { io: 'input' }),
  }))
  const result = (success: boolean, text: string) => ({ success, contentItems: [{ type: 'inputText' as const, text }] })
  return {
    specs,
    async call(name: string, args: unknown, signal?: AbortSignal) {
      const entry = entries.find(({ tool }) => tool.name === name)
      if (!entry) return result(false, 'Tool unavailable in this session.')
      const parsed = entry.schema.safeParse(args)
      if (!parsed.success) return result(false, parsed.error.message)
      const output = await entry.tool.handler(parsed.data, { signal }).catch(() => null)
      if (!output) return result(false, 'The radio tool failed.')
      const text = output.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
      return result(!output.isError, text)
    },
  }
}
