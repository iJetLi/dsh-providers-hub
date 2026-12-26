import { describe, expect, it } from 'vitest'
import { QWENWORK, QWENWORKINTL } from '../../src/qwenwork-product.js'
import { parseQwenworkCredential } from '../../src/qwenwork.js'

describe('QWENWORKINTL 国际站兜底模型与凭据解析', () => {
  it('QWENWORKINTL.fallbackModels 精确等于真机 10 模型 id 与对应协议', () => {
    const expected = [
      ['qwen3.8-flash', 'openai/chat-completions'],
      ['glm-5.3', 'openai/chat-completions'],
      ['gpt-6.1-sol', 'openai/chat-completions'],
      ['qwen3.8-max', 'openai/chat-completions'],
      ['deepseek-flash', 'openai/chat-completions'],
      ['glm-5.3-flash', 'openai/chat-completions'],
      ['kimi-k3.1-pro', 'openai/chat-completions'],
      ['qwen4-max', 'anthropic/messages'],
      ['minimax-m4', 'anthropic/messages'],
      ['minimax-m3.1-flash', 'anthropic/messages'],
    ] as const
    expect(QWENWORKINTL.fallbackModels.map(m => [m.id, m.protocol])).toEqual(expected)
    expect(QWENWORKINTL.fallbackModels).toHaveLength(10)
  })

  it('parseQwenworkCredential 在 site=intl 且缺 client_id 时回退国际站 clientId 而非国内站', () => {
    const intl = parseQwenworkCredential(JSON.stringify({ access_token: 'at-i', expires_at: Date.now() + 60_000, site: 'intl' }))
    expect(intl?.client_id).toBe(QWENWORKINTL.clientId)
    expect(intl?.client_id).not.toBe(QWENWORK.clientId)
    expect(intl?.redirect_uri).toBe(QWENWORKINTL.redirectUri)

    const cn = parseQwenworkCredential(JSON.stringify({ access_token: 'at-c', expires_at: Date.now() + 60_000, site: 'cn' }))
    expect(cn?.client_id).toBe(QWENWORK.clientId)
  })
})
