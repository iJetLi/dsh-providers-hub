import { expect, it } from 'vitest'
import type { BuddyCredential } from '../../src/buddy.js'
import { exerciseFlashAccounts } from '../buddy-flash-conversation.js'

function credential(name: string): BuddyCredential {
  // 只读显式配置的两个凭据。解析失败时不能让 JSON.parse 的异常回显输入片段。
  let value
  try {
    value = JSON.parse(process.env[name] ?? '')
  } catch {
    throw new Error(`请设置有效的 ${name}`)
  }
  if (typeof value?.access_token !== 'string' || typeof value.user_id !== 'string') {
    throw new Error(`${name} 需要 access_token 和 user_id`)
  }
  return { access_token: value.access_token.trim(), user_id: value.user_id.trim(), refresh_token: '' }
}

// 31 次付费请求。固定 Flash 4.1，不受通用探针 DSH_BUDDY_E2E_MODEL 影响。
it.runIf(process.env.DSH_BUDDY_E2E === '1')('Flash 同一会话各连续发送 15 次并切回首个账号', async () => {
  if (process.env.DSH_BUDDY_E2E_CONFIRM !== 'yes') throw new Error('付费实测需设置 DSH_BUDDY_E2E_CONFIRM=yes')
  if (process.env.BUDDY_STABLE_CONV === '0') throw new Error('请先解除 BUDDY_STABLE_CONV=0')
  const a = credential('DSH_BUDDY_CREDENTIAL_JSON')
  const b = credential('DSH_BUDDY_SECOND_CREDENTIAL_JSON')
  expect(await exerciseFlashAccounts(a, b, fetch)).toEqual({ requests: 31, conversations: 2 })
}, 600_000)
