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

/** 只带一帧 usage 的最小流。 */
function usageFrame(usage: Record<string, unknown>): Array<Record<string, unknown>> {
  return [
    { choices: [{ delta: { content: 'ok' } }] },
    { choices: [], usage },
  ]
}

/**
 * Issue #288 / PR #289：`openai-compat` 是 20+ 家网关共用的 SSE 消费实现。
 *
 * DSH `normalizeUsage` 在 `totalTokens` 缺席且 `cacheReadTokens` / `cacheWriteTokens`
 * 任一未定义时会整条丢弃 usage。这里锁住：
 * 1. 即使上游完全没有缓存明细，也必须给出 `totalTokens`；
 * 2. 上游下发 `prompt_tokens_details.cache_write_tokens` 时必须透传并计入总数；
 * 3. `prompt_tokens` 是**含缓存读 + 缓存写**的总输入，`inputTokens` 必须把两者都扣掉
 *    （`prompt_tokens_details` 是 prompt 的 breakdown，不是额外附加量）；
 * 4. `cacheWriteTokens` 只在 > 0 时出现（0 / 负数 / 未上报一律省略），
 *    但 0 仍被扣在 input 计算里（减去 0 无影响）。
 */
describe('openai-compat usage → DSH totalTokens（#288 / PR #289）', () => {
  it('上游无缓存明细时仍输出 totalTokens', async () => {
    const usage = await collectUsage(usageFrame({ prompt_tokens: 1000, completion_tokens: 10 }))
    expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010 })
    expect(usage).not.toHaveProperty('cacheReadTokens')
    expect(usage).not.toHaveProperty('cacheWriteTokens')
  })

  it('透传 cache_write_tokens 并计入 totalTokens，同时从 input 扣除', async () => {
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 5 },
    }))
    expect(usage).toEqual({
      inputTokens: 195,
      outputTokens: 10,
      cacheReadTokens: 800,
      cacheWriteTokens: 5,
      totalTokens: 1010,
    })
  })

  it('不变量：input + cacheRead + cacheWrite === prompt，total === prompt + output（不钳位时）', async () => {
    const cases = [
      { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 5 } },
      { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cache_write_tokens: 5 } },
      { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } },
      { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
      { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 800 },
    ]
    for (const raw of cases) {
      const usage = await collectUsage(usageFrame(raw as Record<string, unknown>))
      expect(usage).toBeDefined()
      expect(usage!.inputTokens + (usage!.cacheReadTokens ?? 0) + (usage!.cacheWriteTokens ?? 0)).toBe(raw.prompt_tokens)
      expect(usage!.totalTokens).toBe(raw.prompt_tokens + raw.completion_tokens)
    }
  })

  it('只有 write 没有 read 时仍读到 write 并扣除', async () => {
    // 守卫 X8：读 cache_write_tokens 不得以 cached_tokens !== undefined 为前提。
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_tokens_details: { cache_write_tokens: 5 },
    }))
    expect(usage).toEqual({
      inputTokens: 995,
      outputTokens: 10,
      cacheWriteTokens: 5,
      totalTokens: 1010,
    })
    expect(usage).not.toHaveProperty('cacheReadTokens')
  })

  it('prompt_cache_hit_tokens 是 cached_tokens 缺席时的 read 回退来源', async () => {
    // 守卫 X1：删掉这个回退会让 read 恒缺失。
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_cache_hit_tokens: 800,
    }))
    expect(usage).toEqual({
      inputTokens: 200,
      outputTokens: 10,
      cacheReadTokens: 800,
      totalTokens: 1010,
    })
  })

  it.each([
    ['cached 存在', { cached_tokens: 800, cache_write_tokens: 0 }, 200, 800],
    ['cached 缺席', { cache_write_tokens: 0 }, 1000, undefined],
  ])('cache_write_tokens: 0（%s）不得输出 cacheWriteTokens 键', async (_label, details, expectedInput, expectedRead) => {
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_tokens_details: details,
    }))
    expect(usage).not.toHaveProperty('cacheWriteTokens')
    expect(usage).toMatchObject({ inputTokens: expectedInput, outputTokens: 10, totalTokens: 1010 })
    if (expectedRead === undefined) expect(usage).not.toHaveProperty('cacheReadTokens')
    else expect(usage).toHaveProperty('cacheReadTokens', expectedRead)
  })

  it('负数 cache_write_tokens 视为未上报：不扣减、不输出', async () => {
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: -5 },
    }))
    expect(usage).toEqual({ inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, totalTokens: 1010 })
  })

  it('read + write > prompt 时 input 钳到 0，total 仍按钳位后 input 计算', async () => {
    const usage = await collectUsage(usageFrame({
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 50 },
    }))
    expect(usage).toEqual({
      inputTokens: 0,
      outputTokens: 10,
      cacheReadTokens: 80,
      cacheWriteTokens: 50,
      totalTokens: 140,
    })
  })
})
