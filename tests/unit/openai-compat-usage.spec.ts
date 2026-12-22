import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { consumeOpenAiSse } from '../../src/openai-compat.js'

async function collectUsage(frames: Array<Record<string, unknown>>): Promise<Record<string, any> | undefined> {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
  const chunks: StreamChunk[] = []
  for await (const chunk of consumeOpenAiSse(new Response(body), {}, {
    label: 'test',
    firstTokenTimeoutMs: 5_000,
    chunkTimeoutMs: 5_000,
  })) {
    chunks.push(chunk)
  }
  return chunks.find((chunk) => chunk.type === 'usage')?.usage as Record<string, any> | undefined
}

/**
 * Issue #288：`openai-compat` 是 20+ 家网关共用的 SSE 消费实现。
 *
 * DSH `normalizeUsage` 在 `totalTokens` 缺席且 `cacheReadTokens` / `cacheWriteTokens`
 * 任一未定义时会整条丢弃 usage。这里锁住两件事：
 * 1. 即使上游完全没有缓存明细，也必须给出 `totalTokens`；
 * 2. 上游下发 `prompt_tokens_details.cache_write_tokens` 时必须透传并计入总数。
 */
describe('openai-compat usage → DSH totalTokens（#288）', () => {
  it('上游无缓存明细时仍输出 totalTokens', async () => {
    const usage = await collectUsage([
      { choices: [{ delta: { content: 'ok' } }] },
      { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10 } },
    ])
    expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010 })
    expect(usage).not.toHaveProperty('cacheReadTokens')
    expect(usage).not.toHaveProperty('cacheWriteTokens')
  })

  it('透传 cache_write_tokens 并计入 totalTokens', async () => {
    const usage = await collectUsage([
      { choices: [{ delta: { content: 'ok' } }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 5 },
        },
      },
    ])
    expect(usage).toMatchObject({
      inputTokens: 200,
      outputTokens: 10,
      cacheReadTokens: 800,
      cacheWriteTokens: 5,
      totalTokens: 1015,
    })
  })
})