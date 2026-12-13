import { randomUUID } from 'node:crypto'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { BuddyAdapter } from '../src/buddy-adapter.js'
import type { BuddyCredential } from '../src/buddy.js'

export const flash = 'deepseek-v4.1-flash'

/** #234 同一适配器、同一会话，显式切换凭据，不读写本机账号池。 */
export async function exerciseFlashAccounts(a: BuddyCredential, b: BuddyCredential, transport: typeof fetch) {
  if (!a.user_id?.trim() || !b.user_id?.trim() || a.user_id.trim() === b.user_id.trim()
    || !a.access_token.trim() || !b.access_token.trim() || a.access_token.trim() === b.access_token.trim()) {
    throw new Error('需要两个 user_id 和 access_token 均不同的 CodeBuddy 账号')
  }

  const sessionId = randomUUID() as GenerateOptions['sessionId']
  const ids = new Map<string, string>()
  const requests = new Set<string>()
  let selected = a
  let label = 'A'
  let round = 0
  const adapter = new BuddyAdapter({
    credentialRef: credentialRef('BUDDY_ACCESS_TOKEN'),
    resolveCredential: async () => selected,
    refresh: async () => { throw new Error('实测不自动刷新凭据') },
    fetchImpl: async (url, init) => {
      const where = `账号 ${label}，第 ${round} 次发送`
      const headers = new Headers(init?.headers)
      // 避免断言库在 CI 失败输出中打印令牌或完整请求。
      if (headers.get('Authorization') !== `Bearer ${selected.access_token}`) {
        throw new Error(`${where} 未使用选定的凭据`)
      }
      const id = headers.get('X-Conversation-ID')
      const request = headers.get('X-Conversation-Request-ID')
      if (!id || !request || request === id || requests.has(request) || request !== headers.get('X-Conversation-Message-ID')) {
        throw new Error(`${where} 会话、请求或消息头异常`)
      }
      if (ids.has(label) ? ids.get(label) !== id : [...ids.values()].includes(id)) {
        throw new Error(`${where} 同账号会话头发生变化或跨账号复用`)
      }
      if (JSON.parse(String(init?.body)).prompt_cache_key !== sessionId || requests.size !== round - 1) {
        throw new Error(`${where} 缓存键异常或出现额外发送`)
      }
      ids.set(label, id)
      requests.add(request)
      const response = await transport(url, { ...init, redirect: 'error' })
      // 首次拒绝即停止，避免重试或自动换号掩盖上游首次拒绝的轮次。
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error(`${where} HTTP ${response.status}`)
      }
      return response
    },
  })

  for (const [account, credential, count] of [['A', a, 15], ['B', b, 15], ['A', a, 1]] as const) {
    label = account
    selected = credential
    for (let i = 0; i < count; i++) {
      round++
      let finished = false
      for await (const chunk of adapter.stream({
        provider: 'buddy', model: flash, sessionId, maxTokens: 128,
        messages: [{ role: 'user', content: [{ type: 'text', text: `第 ${round} 轮，请只回答 OK。` }] }],
        signal: AbortSignal.timeout(60_000),
      })) {
        if (chunk.type === 'finish') finished = chunk.reason.kind === 'stop'
      }
      if (!finished || requests.size !== round) throw new Error(`账号 ${label}，第 ${round} 次推理未正常结束`)
    }
  }
  return { requests: requests.size, conversations: ids.size }
}
