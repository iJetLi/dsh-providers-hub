/**
 * QuWork 纯函数单测：凭据解析、登录会话解析、模型目录过滤、积分组装。
 *
 * 全部离线（无网络、无浏览器），与仓库其余 provider 的纯函数用例同约定。
 */

import { describe, expect, it } from 'vitest'

import {
  buildQurworkCredential,
  isQurworkChatModel,
  parseQurworkChatSession,
  parseQurworkCredential,
  parseQurworkModels,
  parseQurworkSelf,
  qurworkDisplayName,
  qurworkHeaders,
  qurworkIdentityOf,
} from '../../src/qurwork.js'
import {
  QURWORK_FALLBACK_MODELS,
  QURWORK_MODEL_CONFIG_VERSION,
  qurworkFallbackModelOf,
} from '../../src/qurwork-product.js'
import { buildQurworkBalance } from '../../src/qurwork-credits.js'

/** 按大小写不敏感取请求头（HTTP 头名本来就不区分大小写）。 */
function headerOf(headers: Record<string, string>, name: string): string | undefined {
  return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
}

describe('QuWork 请求头', () => {
  it('默认调用（模型目录 GET）：Content-Type 与 Accept 都是 application/json', () => {
    const headers = qurworkHeaders('sk-test')
    expect(headerOf(headers, 'Content-Type')).toBe('application/json')
    expect(headerOf(headers, 'Accept')).toBe('application/json')
  })

  it('★ 对话调用：Content-Type 恒为 application/json，只有 Accept 是事件流', () => {
    const headers = qurworkHeaders('sk-test', 'text/event-stream')
    expect(headerOf(headers, 'Content-Type')).toBe('application/json')
    expect(headerOf(headers, 'Accept')).toBe('text/event-stream')
  })
})

describe('QuWork 凭据解析', () => {
  it('解析合法凭据并保留可选字段', () => {
    const parsed = parseQurworkCredential(JSON.stringify({
      llm_token: 'sk-test',
      access_token: 'jwt',
      access_expires_at: 1_900_000_000_000,
      user_id: '42',
      phone: '13800138000',
      nickname: '测试号',
    }))
    expect(parsed).toEqual({
      llm_token: 'sk-test',
      access_token: 'jwt',
      access_expires_at: 1_900_000_000_000,
      user_id: '42',
      phone: '13800138000',
      nickname: '测试号',
    })
  })

  it('缺 llm_token / 非法 JSON 一律 undefined（不伪造空凭据）', () => {
    expect(parseQurworkCredential('{}')).toBeUndefined()
    expect(parseQurworkCredential('not-json')).toBeUndefined()
    expect(parseQurworkCredential('')).toBeUndefined()
  })

  it('身份优先 user_id → phone → llm_token（token 可换发，只做最后兜底）', () => {
    expect(qurworkIdentityOf({ user_id: '1', phone: '138', llm_token: 'sk' })).toBe('1')
    expect(qurworkIdentityOf({ phone: '138', llm_token: 'sk' })).toBe('138')
    expect(qurworkIdentityOf({ llm_token: 'sk' })).toBe('sk')
  })

  it('展示名按 昵称 → 用户名 → 打码手机号 → 短哈希 回退', () => {
    expect(qurworkDisplayName({ nickname: '昵称', llm_token: 'sk' })).toBe('昵称')
    expect(qurworkDisplayName({ username: 'user', llm_token: 'sk' })).toBe('user')
    expect(qurworkDisplayName({ phone: '13800138000', llm_token: 'sk' })).toBe('138****8000')
    expect(qurworkDisplayName({ llm_token: 'sk' })).toMatch(/^QuWork-[0-9a-f]{8}$/u)
  })
})

describe('QuWork 网页登录会话', () => {
  const raw = JSON.stringify({
    version: 2,
    session: {
      accessToken: 'jwt',
      expiresAt: 1_900_000_000_000,
      llmToken: 'sk-from-login',
      user: { id: 7, phone: '13800138000', displayName: 'QuWork 用户' },
      createdAt: 1,
      updatedAt: 2,
    },
  })

  it('从 quwork-chat-auth 结构读出会话', () => {
    const session = parseQurworkChatSession(raw)
    expect(session?.llmToken).toBe('sk-from-login')
    expect(session?.accessToken).toBe('jwt')
    expect(session?.expiresAt).toBe(1_900_000_000_000)
  })

  it('llmToken 为 null（未激活账号）时不产出凭据', () => {
    const session = parseQurworkChatSession(JSON.stringify({
      version: 2,
      session: { accessToken: 'jwt', expiresAt: 1, llmToken: null, user: { id: 7 } },
    }))
    expect(session?.llmToken).toBeUndefined()
    expect(buildQurworkCredential(session!)).toBeUndefined()
  })

  it('会话 → 凭据时回填用户身份字段', () => {
    const credential = buildQurworkCredential(parseQurworkChatSession(raw)!)
    expect(credential).toEqual({
      llm_token: 'sk-from-login',
      access_token: 'jwt',
      access_expires_at: 1_900_000_000_000,
      user_id: '7',
      phone: '13800138000',
      nickname: 'QuWork 用户',
    })
  })
})

describe('QuWork 模型目录过滤', () => {
  it('保留文本 / 视觉模型，剔除出图、视频、音频、向量模型', () => {
    expect(isQurworkChatModel({ id: 'deepseek-flash', ability_tags: ['text', '视觉'] })).toBe(true)
    expect(isQurworkChatModel({ id: 'glm-4.7' })).toBe(true)
    expect(isQurworkChatModel({ id: 'Doubao-Seedream-5.0', ability_tags: ['image'] })).toBe(false)
    expect(isQurworkChatModel({ id: 'wan3.0-video', ability_tags: ['video', 'audio'] })).toBe(false)
    expect(isQurworkChatModel({ id: 'text-embedding-v4' })).toBe(false)
    expect(isQurworkChatModel({ id: 'mimo-v2.5-tts' })).toBe(false)
    expect(isQurworkChatModel({ id: '' })).toBe(false)
  })

  it('远端只给 id 时窗口/输出上限从兜底表补齐；未知模型不编造数字', () => {
    const models = parseQurworkModels({
      data: [
        { id: 'deepseek-flash', ability_tags: ['text', '视觉'] },
        { id: 'some-new-text-model', ability_tags: ['text'] },
      ],
    })
    expect(models).toHaveLength(2)
    const deepseek = models.find((m) => m.id === 'deepseek-flash')
    expect(deepseek?.contextWindow).toBe(1_000_000)
    expect(deepseek?.maxTokens).toBe(384_000)
    expect(deepseek?.supportsImage).toBe(true)
    expect(deepseek?.efforts).toEqual(['off', 'low', 'high', 'max'])
    const unknown = models.find((m) => m.id === 'some-new-text-model')
    expect(unknown?.contextWindow).toBeUndefined()
    expect(unknown?.maxTokens).toBeUndefined()
    expect(unknown?.supportsImage).toBe(false)
  })

  it('非 data 数组 / 空体返回空数组（调用方回退兜底表）', () => {
    expect(parseQurworkModels({})).toEqual([])
    expect(parseQurworkModels(null)).toEqual([])
    expect(parseQurworkModels({ data: 'x' })).toEqual([])
  })

  it('★★ 远端真的下发 context_length / context_window 时必须采用远端值（本地表不得盖过权威值）', () => {
    // ⚠️ 远端值刻意**与兜底表不同**（262_144 ≠ 表里的 1_000_000）：若取一个和表相等的
    //    数字，把映射整段删掉用例也照样绿 —— 那就成了同义反复（本条要当变异的靶子）。
    const models = parseQurworkModels({
      data: [
        { id: 'qwen4-max', ability_tags: ['text'], context_length: 262_144, max_tokens: 65_536 },
        // 表里**没有**的 id：远端给了值也必须采纳（不是「查不到就整块丢掉」）。
        { id: 'brand-new-model-xyz', ability_tags: ['text'], context_window: 131_072 },
        // 两个字段同时出现时 `context_length` 优先（同一套网关的旧/新字段名）。
        { id: 'both-fields-model', context_length: 200_000, context_window: 400_000 },
      ],
    })
    const qwen = models.find((m) => m.id === 'qwen4-max')
    expect(qwen?.contextWindow).toBe(262_144)
    expect(qwen?.maxTokens).toBe(65_536)
    expect(models.find((m) => m.id === 'brand-new-model-xyz')?.contextWindow).toBe(131_072)
    expect(models.find((m) => m.id === 'both-fields-model')?.contextWindow).toBe(200_000)
  })

  it('★★ 未收录模型不得凭空得到窗口（#206 的事故形态：静默填一个 128000）', () => {
    const [novel] = parseQurworkModels({ data: [{ id: 'unlisted-model-xyz', ability_tags: ['text'] }] })
    expect(novel?.contextWindow).toBeUndefined()
    expect(novel?.maxTokens).toBeUndefined()
    // ⚠️ 不只断「undefined」：把 #206 那几个常见魔数显式排除，防止有人用
    //    「反正有个数就行」把它改回来（那时本条与 parity 都应变红）。
    expect([128_000, 131_072, 200_000, 1_000_000]).not.toContain(novel?.contextWindow)
    // 兜底表里也**必须**查不到它（证明上面是「真的没来源」，不是映射漏了）。
    expect(qurworkFallbackModelOf('unlisted-model-xyz')).toBeUndefined()
  })

  it('★★ qwen4-max（issue #240）的窗口来自官方远程配置 v11，不是随手编的数', () => {
    // 来源：`QURWORK_MODEL_CONFIG_URL`（官方 `qurvis-desktop-model-config` v11，
    // `updatedAt: 2026-12-11`）。**版本号一起断言**：表与来源必须同步前进 ——
    // 否则下次上游上新模型，这里还是旧快照，同类切换失败必然复发。
    expect(QURWORK_MODEL_CONFIG_VERSION).toBeGreaterThanOrEqual(11)
    expect(qurworkFallbackModelOf('qwen4-max')).toEqual({
      id: 'qwen4-max',
      name: 'Qwen4-Max',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      supportsImage: false,
    })
    // 远端目录只给 id / ability_tags（网关不下发窗口）时，必须由兜底表补齐 ——
    // 「解析后仍然没有 contextWindow」正是 #240 的失败面。
    const [fromRemote] = parseQurworkModels({ data: [{ id: 'qwen4-max', ability_tags: ['text'] }] })
    expect(fromRemote?.contextWindow).toBe(1_000_000)
    expect(fromRemote?.maxTokens).toBe(128_000)
    expect(fromRemote?.supportsImage).toBe(false)
    // 同批（v11 新增）的另外两条也必须在表里：只修 issue 点名的那个，
    // 下一个用户切 `glm-5.4` / `MiniMax-M4` 会撞同一面墙。
    expect(qurworkFallbackModelOf('glm-5.4')?.contextWindow).toBe(1_000_000)
    expect(qurworkFallbackModelOf('MiniMax-M4')?.contextWindow).toBe(1_000_000)
    expect(QURWORK_FALLBACK_MODELS.some((m) => m.id === 'MiniMax-M2.5')).toBe(true)
  })
})

describe('QuWork 积分组装', () => {
  it('永久 + 限时 + 订阅三桶，差额补成「其他积分」', () => {
    const self = parseQurworkSelf({
      data: {
        id: 7,
        phone: '13800138000',
        activated: 1,
        points_entitlement: {
          total_points: '150.00',
          limited_points: '20.00',
          permanent_points: '107.58',
          active_subscription: {
            plan_name: 'Pro',
            total_points: '100',
            used_points: '80',
            remaining_points: '20',
            expires_at: '2026-12-31T00:00:00+08:00',
          },
        },
      },
    })
    const balance = buildQurworkBalance(self)
    expect(balance).not.toBeNull()
    expect(balance?.total).toBe(150)
    expect(balance?.packages.map((p) => p.name)).toEqual(['QuWork Pro', '永久积分', '限时积分', '其他积分'])
    const sum = balance!.packages.reduce((acc, p) => acc + p.remaining, 0)
    expect(sum).toBeCloseTo(150, 2)
    // 限时积分没有到期时刻 ⇒ 必须标 expiryUnknown（绝不编日期）
    expect(balance?.packages.find((p) => p.name === '限时积分')?.expiryUnknown).toBe(true)
    // 订阅池有到期时刻 ⇒ 走 deductionEndTime
    expect(balance?.packages.find((p) => p.name === 'QuWork Pro')?.deductionEndTime).toBeTypeOf('number')
  })

  it('没有 points_entitlement 时返回 null（不把「查不到」写成 0）', () => {
    expect(buildQurworkBalance(parseQurworkSelf({ data: { id: 7 } }))).toBeNull()
    expect(buildQurworkBalance(undefined)).toBeNull()
  })
})
