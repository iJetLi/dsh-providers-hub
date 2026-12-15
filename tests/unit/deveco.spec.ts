/**
 * DevEco 纯函数单测：产品配置、凭据解析、ID 形状、请求头、URL、模型目录、
 * 错误归一、思维链切分、输出预算夹取。
 *
 * 全部离线（无网络、无浏览器、不读任何本机凭据落盘），与仓库其余 provider 的纯函数用例同约定。
 * 权威依据：`docs/agent-notes/providers-deveco.md`（2026-12-12 本机真机实测的沉淀记录）。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  DEVECO,
  DEVECO_FALLBACK_MODELS,
  DEVECO_MIN_THINKING_MAX_TOKENS,
  devecoFallbackModelOf,
} from '../../src/deveco-product.js'
import {
  DEVECO_DEFAULT_MAX_OUTPUT_TOKENS,
  DEVECO_MIN_MAX_TOKENS,
  DEVECO_REASONING_EFFORT_VALUES,
  DEVECO_TOOL_CHOICE_VALUES,
  buildDevecoCredential,
  clampDevecoMaxTokens,
  credentialExpiresAtMs,
  devecoAuthHeaders,
  devecoChatId,
  devecoChatUrl,
  devecoErrorStatus,
  devecoExposedModels,
  devecoHeaders,
  devecoJwtCheckHeaders,
  devecoJwtCheckUrl,
  devecoLoginUrl,
  devecoMessageId,
  devecoModelConfigUrl,
  devecoNoStreamChatUrl,
  devecoReasoningEffortsOf,
  devecoSessionId,
  devecoTempTokenCheckUrl,
  isDevecoAuthError,
  isDevecoCredential,
  isDevecoCredentialExpired,
  isDevecoCredentialRefreshable,
  isDevecoModelExposed,
  normalizeDevecoError,
  normalizeDevecoReasoningEffort,
  normalizeDevecoToolChoice,
  parseDevecoCatalog,
  parseDevecoCredential,
  splitDevecoThinking,
  type DevecoCredential,
} from '../../src/deveco.js'

/**
 * 目录 fixture：形状逐字照抄 2026-12-12 实测的 `GET /codeGenie/modelConfig`
 * （同样是 3 个模型 / 目录版本 19 /
 * blacklist 命中 Qwen）。⚠️ 别改成「更干净」的形状 —— 这组字段名与取值
 * 正是实测产物，改了就失去回归价值。
 */
const MODEL_CONFIG_FIXTURE = {
  code: 200,
  success: true,
  body: {
    version: 19,
    inner_models: [
      {
        protocol: 'openai',
        group_name: 'mep',
        group_name_cn: 'mep',
        model_configs: [
          {
            id: 0,
            output: 131_072,
            model_id: 'DeepSeek-V4.1-Flash-1017',
            thinking_mode: 'on',
            input_modalities: ['text', 'image', 'video'],
            context_window: 1_048_576,
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
            tool_choice: 'required',
            tool_call_mode: 'tool_calls',
          },
          {
            id: 1,
            output: 32_000,
            model_id: 'GLM-5.3',
            thinking_mode: 'on',
            input_modalities: ['text'],
            context_window: 170_000,
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
            tool_choice: 'required',
            tool_call_mode: 'tool_calls',
          },
          {
            id: 2,
            output: 8_192,
            model_id: 'Qwen3_5_397B_A17B_w8a8_single',
            thinking_mode: 'configurable',
            input_modalities: ['text', 'image'],
            context_window: 32_768,
            tool_choice: 'none',
            tool_call_mode: 'none',
          },
        ],
        task_default_model_map: {
          ui_verification: 'Qwen3_5_397B_A17B_w8a8_single',
          blacklist: 'Qwen3_5_397B_A17B_w8a8_single',
          small_model: 'DeepSeek-V4.1-Flash-1017',
        },
      },
    ],
    outer_models: [],
  },
}

/**
 * 最小合法凭据（可选字段用 override 补）。
 *
 * ⚠️ `access_token` 的占位值刻意**保持简短**：本仓库的 `repo-pii-guard.spec.ts`
 *    会把「凭据字段名 + 16 位以上的值」判成疑似真实凭据（按形状判定，不看内容）。
 *    这里的值没有任何测试按内容断言，短一点不损失任何覆盖。
 */
function credentialOf(overrides: Partial<DevecoCredential> = {}): DevecoCredential {
  return { access_token: 'access-136', ...overrides }
}

/** 按大小写不敏感取请求头（HTTP 头名本来就不区分大小写）。 */
function headerOf(headers: Record<string, string>, name: string): string | undefined {
  return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
}

describe('Deveco 产品配置', () => {
  it('id 必须是纯小写字母（它同时是 cordis 服务名、LLM 路由名与客户端 key）', () => {
    expect(DEVECO.id).toBe('deveco')
    expect(DEVECO.id).toMatch(/^[a-z]+$/u)
  })

  it('端点与登录入口取自实测值（拉起页是 DevEcoIDE、收尾页是 DevEcoCode）', () => {
    expect(DEVECO.apiBase).toBe('https://cn.devecostudio.huawei.com')
    expect(DEVECO.loginApplyPath).toBe('/console/DevEcoIDE/apply')
    expect(DEVECO.callbackPath).toBe('/callback')
    expect(DEVECO.loginSuccessPath).toBe('/console/DevEcoCode/loginSuccess')
    expect(DEVECO.loginFailedPath).toBe('/console/DevEcoCode/loginFailed')
    expect(DEVECO.appId).toBe('1008')
  })

  it('凭据 ref 的默认名与前缀一致（不一致会让 state.json 缺失时账号静默消失）', () => {
    expect(DEVECO.refPrefix).toBe('DEVECO')
    expect(DEVECO.defaultCredentialRef.startsWith(`${DEVECO.refPrefix}_`)).toBe(true)
    // POSIX 标识符：refPrefix 必须是 `[A-Z][A-Z0-9_]*` 形态（`ctx.credentials` 的 ref 规范）。
    expect(DEVECO.refPrefix).toMatch(/^[A-Z][A-Z0-9_]*$/u)
  })

  it('请求头字面量与目录 query 的版本值取自实测', () => {
    expect(DEVECO.userAgent).toBe('deveco/0.2.0')
    expect(DEVECO.xDevecoClient).toBe('cli')
    expect(DEVECO.xDevecoProject).toBe('global')
    expect(DEVECO.pluginVersion).toBe('CLI.0.2.0')
    // 换证链必须用浏览器 UA，且**不能**与推理 UA 混用（实测两者分工不同）。
    expect(DEVECO.browserUserAgent).toContain('Mozilla/5.0')
    expect(DEVECO.browserUserAgent).not.toBe(DEVECO.userAgent)
  })

  it('会话策略：30 min 复用 TTL、12 s 最小新建间隔（≈5 次新会话/分钟）', () => {
    expect(DEVECO.sessionTtlMs).toBe(30 * 60 * 1000)
    expect(DEVECO.newSessionMinGapMs).toBe(12_000)
    // 12 s ⇒ 一分钟最多 5 次新会话，正好贴着实测闸门（5 次/分钟）。
    expect(60_000 / DEVECO.newSessionMinGapMs).toBe(5)
  })

  it('兜底表 = 2026-12-12 实测暴露的两个模型，且每条都声明正整数窗口/输出', () => {
    expect(DEVECO_FALLBACK_MODELS.map((model) => model.id)).toEqual([
      'DeepSeek-V4.1-Flash-1017',
      'GLM-5.3',
    ])
    for (const model of DEVECO_FALLBACK_MODELS) {
      expect(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0).toBe(true)
      expect(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0).toBe(true)
      expect(model.thinking).toBe(true)
    }
    // 逐值照抄实测目录（不是取整后的近似值）。
    expect(devecoFallbackModelOf('DeepSeek-V4.1-Flash-1017')).toEqual({
      id: 'DeepSeek-V4.1-Flash-1017',
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      thinking: true,
    })
    expect(devecoFallbackModelOf('GLM-5.3')?.contextWindow).toBe(170_000)
    expect(devecoFallbackModelOf('GLM-5.3')?.maxTokens).toBe(32_000)
    // 被 blacklist 排除的模型**不进**兜底表（它是冷启动可见列表）。
    expect(devecoFallbackModelOf('Qwen3_5_397B_A17B_w8a8_single')).toBeUndefined()
    // 大小写敏感：上游 model id 是精确串。
    expect(devecoFallbackModelOf('glm-5.3')).toBeUndefined()
  })

  it('结构化思考门限是正值且高于 max_tokens 地板（适配器据此决定要不要开 thinking）', () => {
    expect(DEVECO_MIN_THINKING_MAX_TOKENS).toBe(512)
    expect(DEVECO_MIN_THINKING_MAX_TOKENS).toBeGreaterThan(DEVECO_MIN_MAX_TOKENS)
  })

  it('★ deveco-product.ts 必须零 import（它要被客户端一起打包）', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/deveco-product.ts', import.meta.url)),
      'utf8',
    )
    // 先切片（剥掉注释行）再断言：只对「代码行」检查 import 指令。
    const codeLines = source.split('\n').filter((line) => {
      const text = line.trim()
      if (text.length === 0) return false
      return !text.startsWith('*') && !text.startsWith('/**') && !text.startsWith('*/')
    })
    const importLines = codeLines.filter((line) => /^\s*import\b/u.test(line))
    expect(importLines).toEqual([])
  })
})

describe('Deveco 凭据', () => {
  it('build → parse 往返保留全部可选字段', () => {
    const built = buildDevecoCredential({
      accessToken: 'access-136',
      jwt: 'jwt-token',
      refreshToken: 'refresh',
      expiresAt: 1_900_000_000_000,
      userId: '100000000000000000',
      userName: 'demo****',
      realName: 'false',
      siteId: '1',
    })
    expect(built).toEqual({
      access_token: 'access-136',
      jwt: 'jwt-token',
      refresh_token: 'refresh',
      expires_at: 1_900_000_000_000,
      user_id: '100000000000000000',
      user_name: 'demo****',
      real_name: false,
      site_id: '1',
    })
    expect(parseDevecoCredential(JSON.stringify(built))).toEqual(built)
  })

  it('缺 access_token / 非法 JSON / 空白串一律 undefined（不伪造空凭据）', () => {
    expect(buildDevecoCredential({ accessToken: '' })).toBeUndefined()
    expect(buildDevecoCredential({ accessToken: '   ' })).toBeUndefined()
    expect(parseDevecoCredential('{}')).toBeUndefined()
    expect(parseDevecoCredential('{"access_token":""}')).toBeUndefined()
    expect(parseDevecoCredential('not-json')).toBeUndefined()
    expect(parseDevecoCredential('')).toBeUndefined()
    expect(parseDevecoCredential(null)).toBeUndefined()
  })

  it('isDevecoCredential 只认非空 access_token', () => {
    expect(isDevecoCredential({ access_token: 'a' })).toBe(true)
    expect(isDevecoCredential({ access_token: '  ' })).toBe(false)
    expect(isDevecoCredential({ token: 'a' })).toBe(false)
    expect(isDevecoCredential(null)).toBe(false)
    expect(isDevecoCredential('access_token')).toBe(false)
  })

  it('expires_at 秒/毫秒双认：秒级 ×1000，>1e12 视为已是毫秒不再乘', () => {
    // 秒级（10 位）→ 毫秒。
    expect(credentialExpiresAtMs(credentialOf({ expires_at: 1_700_000_000 }))).toBe(
      1_700_000_000_000,
    )
    // 毫秒级（13 位）→ 原样。
    expect(credentialExpiresAtMs(credentialOf({ expires_at: 1_797_000_000_000 }))).toBe(
      1_797_000_000_000,
    )
    // 分界 \(> 1e12\)：再乘 1000 会变成 3000 年后，必须挡住。
    expect(credentialExpiresAtMs(credentialOf({ expires_at: 1_000_000_000_001 }))).toBe(
      1_000_000_000_001,
    )
    expect(credentialExpiresAtMs(credentialOf({ expires_at: 999_999_999_999 }))).toBe(
      999_999_999_999_000,
    )
    // 缺失 / 非法。
    expect(credentialExpiresAtMs(credentialOf())).toBeUndefined()
    expect(credentialExpiresAtMs(credentialOf({ expires_at: 0 }))).toBeUndefined()
    expect(credentialExpiresAtMs(undefined)).toBeUndefined()
  })

  it('过期判定边界：恰到期判已过期，早 1 ms 判未过期，缺 expires_at 恒不过期', () => {
    const now = 1_800_000_000_000
    expect(isDevecoCredentialExpired(credentialOf({ expires_at: now }), now)).toBe(true)
    expect(isDevecoCredentialExpired(credentialOf({ expires_at: now + 1 }), now)).toBe(false)
    expect(isDevecoCredentialExpired(credentialOf({ expires_at: now - 1 }), now)).toBe(true)
    // 「读不到」不等于「已过期」（否则每张卡片都会显示红色已过期）。
    expect(isDevecoCredentialExpired(credentialOf(), now)).toBe(false)
  })

  it('skew 提前量：expiresAt - skew <= now 即判过期（供「快到期就续」）', () => {
    const now = 1_800_000_000_000
    const credential = credentialOf({ expires_at: now + 30_000 })
    expect(isDevecoCredentialExpired(credential, now)).toBe(false)
    expect(isDevecoCredentialExpired(credential, now, 30_000)).toBe(true)
  })

  it('refreshable = 有非空长期 jwt；access_token 不能当续期材料', () => {
    expect(isDevecoCredentialRefreshable(credentialOf())).toBe(false)
    expect(isDevecoCredentialRefreshable(credentialOf({ jwt: '' }))).toBe(false)
    expect(isDevecoCredentialRefreshable(credentialOf({ jwt: '   ' }))).toBe(false)
    expect(isDevecoCredentialRefreshable(credentialOf({ jwt: 'jwt' }))).toBe(true)
    expect(isDevecoCredentialRefreshable(undefined)).toBe(false)
  })
})

describe('Deveco ID 形状', () => {
  it('devecoChatId 是 32 位小写 hex（两次不同）', () => {
    const first = devecoChatId()
    const second = devecoChatId()
    expect(first).toMatch(/^[0-9a-f]{32}$/u)
    expect(first).toHaveLength(32)
    expect(first).not.toBe(second)
  })

  it('devecoSessionId = ses_ + 26 位（12 位 hex 时间戳 + 14 位 base62），总长 30', () => {
    const id = devecoSessionId()
    expect(id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
    expect(id).toHaveLength(30)
    expect(id.slice(0, 4)).toBe('ses_')
    // 时间戳段是 48 bit 的 hex（12 位 = 6 字节），后 14 位是 base62 随机段。
    expect(id.slice(4, 16)).toMatch(/^[0-9a-f]{12}$/u)
    expect(id.slice(16)).toMatch(/^[0-9A-Za-z]{14}$/u)
  })

  it('devecoMessageId = msg_ + 26 位，总长 30', () => {
    const id = devecoMessageId()
    expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
    expect(id).toHaveLength(30)
    expect(id.slice(0, 4)).toBe('msg_')
  })

  it('连发 50 个会话 ID / 消息 ID 全部唯一且形状恒定（同毫秒内有自增计数）', () => {
    const sessions = new Set<string>()
    const messages = new Set<string>()
    for (let index = 0; index < 50; index += 1) {
      const session = devecoSessionId()
      const message = devecoMessageId()
      expect(session).toMatch(/^ses_[0-9A-Za-z]{26}$/u)
      expect(message).toMatch(/^msg_[0-9A-Za-z]{26}$/u)
      sessions.add(session)
      messages.add(message)
    }
    expect(sessions.size).toBe(50)
    expect(messages.size).toBe(50)
  })
})

describe('Deveco 请求头', () => {
  const ids = {
    sessionId: 'ses_0123456789abABCDEFGHIJKL',
    chatId: '0123456789abcdef0123456789abcdef',
    messageId: 'msg_0123456789abABCDEFGHIJKL',
  }

  it('对话头：头名逐字（含大小写敏感的自定义头），共 11 个', () => {
    const headers = devecoHeaders(credentialOf(), ids)
    expect(Object.keys(headers).sort()).toEqual([
      'Accept',
      'Authorization',
      'Chat-Id',
      'Content-Type',
      'Session-Id',
      'User-Agent',
      'lang',
      'x-deveco-client',
      'x-deveco-project',
      'x-deveco-request',
      'x-deveco-session',
    ])
  })

  it('Chat-Id / Session-Id / x-deveco-request 三者都出现且来自入参', () => {
    const headers = devecoHeaders(credentialOf(), ids)
    expect(headers['Chat-Id']).toBe(ids.chatId)
    expect(headers['Session-Id']).toBe(ids.sessionId)
    expect(headers['x-deveco-request']).toBe(ids.messageId)
    // 1 Session-Id : 1 Chat-Id : N x-deveco-request；x-deveco-session 必须与 Session-Id 同值。
    expect(headers['x-deveco-session']).toBe(ids.sessionId)
  })

  it('Authorization 是 Bearer access_token；client/project/UA/lang/Accept 逐字取自产品配置', () => {
    const headers = devecoHeaders(credentialOf({ access_token: 'access-136' }), ids)
    expect(headerOf(headers, 'Authorization')).toBe('Bearer access-136')
    expect(headerOf(headers, 'Content-Type')).toBe('application/json')
    expect(headers['x-deveco-client']).toBe(DEVECO.xDevecoClient)
    expect(headers['x-deveco-project']).toBe(DEVECO.xDevecoProject)
    expect(headerOf(headers, 'User-Agent')).toBe(DEVECO.userAgent)
    expect(headers.lang).toBe('en')
    // ⚠️ 请求体是 JSON，Accept 才是流语义的声明位置；Content-Type 绝不能写成事件流。
    expect(headerOf(headers, 'Accept')).toBe('*/*')
  })

  it('目录头不需要 Chat-Id / Session-Id（Bearer + JSON 即可）', () => {
    const headers = devecoAuthHeaders(credentialOf({ access_token: 'access-136' }))
    expect(Object.keys(headers).sort()).toEqual([
      'Accept',
      'Authorization',
      'Content-Type',
      'User-Agent',
    ])
    expect(headerOf(headers, 'Authorization')).toBe('Bearer access-136')
    expect(headers['Chat-Id']).toBeUndefined()
    expect(headers['Session-Id']).toBeUndefined()
  })

  it('换证头：JWT 走自定义头 jwtToken，refresh 用字符串 "false"/"true"', () => {
    const first = devecoJwtCheckHeaders('jwt-token')
    expect(first.refresh).toBe('false')
    expect(first.jwtToken).toBe('jwt-token')
    expect(first['User-Agent']).toBe(DEVECO.browserUserAgent)
    expect(first['Accept-Language']).toBe('zh-CN')
    expect(devecoJwtCheckHeaders('jwt-token', { refresh: true }).refresh).toBe('true')
    // ⚠️ 不能把 JWT 塞进 Authorization（换证端点认的是 jwtToken 头）。
    expect(first.Authorization).toBeUndefined()
  })
})

describe('Deveco URL', () => {
  it('登录 URL：?port&appid&code 三个 query 齐全（缺任一都会让回调失败）', () => {
    expect(devecoLoginUrl(10_101, 'deadbeef')).toBe(
      'https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=10101&appid=1008&code=deadbeef',
    )
  })

  it('tempToken URL：site/version/appid 固定，tempToken 必须 URL 编码（可能带 & 尾巴）', () => {
    const url = devecoTempTokenCheckUrl('abc&def=1')
    expect(url.startsWith('https://cn.devecostudio.huawei.com/authrouter/auth/api/temptoken/check?')).toBe(
      true,
    )
    const query = new URL(url).searchParams
    expect(query.get('tempToken')).toBe('abc&def=1')
    expect(query.get('site')).toBe('CN')
    expect(query.get('version')).toBe('1.0.0')
    expect(query.get('appid')).toBe('1008')
    expect(url).toContain('tempToken=abc%26def%3D1')
  })

  it('jwToken check 无 query（JWT 与 refresh 都走请求头）', () => {
    expect(devecoJwtCheckUrl()).toBe(
      'https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check',
    )
  })

  it('目录 URL：localVersion 恒为 0，pluginVersion 取自产品配置', () => {
    const url = devecoModelConfigUrl()
    const query = new URL(url).searchParams
    expect(url.startsWith('https://cn.devecostudio.huawei.com/codeGenie/modelConfig?')).toBe(true)
    expect(query.get('localVersion')).toBe('0')
    expect(query.get('pluginVersion')).toBe('CLI.0.2.0')
  })

  it('对话是两条独立路径：流式与非流式（不是同路径加参数）', () => {
    expect(devecoChatUrl()).toBe(
      'https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions',
    )
    expect(devecoNoStreamChatUrl()).toBe(
      'https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/no-stream/chat/completions',
    )
  })
})

describe('Deveco 模型目录解析', () => {
  it('真实 payload：目录版本 19、3 个模型、blacklist 命中 Qwen', () => {
    const catalog = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)
    expect(catalog).toBeDefined()
    expect(catalog?.version).toBe(19)
    expect(catalog?.models.map((model) => model.id)).toEqual([
      'DeepSeek-V4.1-Flash-1017',
      'GLM-5.3',
      'Qwen3_5_397B_A17B_w8a8_single',
    ])
    expect(catalog?.blacklist).toEqual(['Qwen3_5_397B_A17B_w8a8_single'])
  })

  it('字段解析：窗口/输出/思考/工具/模态/思考档位逐值对齐实测目录', () => {
    const catalog = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)
    const deepseek = catalog?.models.find((model) => model.id === 'DeepSeek-V4.1-Flash-1017')
    expect(deepseek?.contextWindow).toBe(1_048_576)
    expect(deepseek?.maxOutputTokens).toBe(131_072)
    expect(deepseek?.thinking).toBe(true)
    expect(deepseek?.toolCalls).toBe(true)
    expect(deepseek?.toolChoice).toBe('required')
    expect(deepseek?.inputModalities).toEqual(['text', 'image', 'video'])
    expect(deepseek?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(deepseek?.reasoningDefaultEffort).toBe('high')
    const glm = catalog?.models.find((model) => model.id === 'GLM-5.3')
    expect(glm?.contextWindow).toBe(170_000)
    expect(glm?.maxOutputTokens).toBe(32_000)
    // 纯文本模型：只声明 text（带图会被上游以「not a multimodal model」拒掉）。
    expect(glm?.inputModalities).toEqual(['text'])
  })

  it('暴露列表 = 全部 − blacklist，恰好 2 个（被排除的仍留在目录里供 UI 展示）', () => {
    const catalog = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)
    expect(catalog).toBeDefined()
    const exposed = devecoExposedModels(catalog!)
    expect(exposed.map((model) => model.id)).toEqual([
      'DeepSeek-V4.1-Flash-1017',
      'GLM-5.3',
    ])
    // 兜底表必须与实测暴露列表一致（不一致 = 冷启动会放出已被隐藏的模型）。
    expect(exposed.map((model) => model.id)).toEqual(
      DEVECO_FALLBACK_MODELS.map((model) => model.id),
    )
  })

  it('isDevecoModelExposed：精确匹配、大小写敏感、blacklist 优先', () => {
    const catalog = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)!
    expect(isDevecoModelExposed(catalog, 'DeepSeek-V4.1-Flash-1017')).toBe(true)
    expect(isDevecoModelExposed(catalog, 'GLM-5.3')).toBe(true)
    expect(isDevecoModelExposed(catalog, 'Qwen3_5_397B_A17B_w8a8_single')).toBe(false)
    expect(isDevecoModelExposed(catalog, 'deepseek-v4.1-flash-1017')).toBe(false)
    expect(isDevecoModelExposed(catalog, '不存在的模型')).toBe(false)
  })

  it('reasoning_effort 两种形态（JSON 字符串 / 数组值）都能解析，缺省不编档位', () => {
    const catalog = parseDevecoCatalog({
      body: {
        inner_models: [
          {
            model_configs: [
              // 新形态：JSON 字符串里带 level 数组。
              { model_id: 'json-string', reasoning_effort: '{"level":["low","high"],"default":"low"}' },
              // 旧形态：直接在字段里给数组。
              { model_id: 'plain-array', reasoning_effort: ['minimal', 'max'] },
              // JSON 字符串里直接是数组（第三种可容忍形态）。
              { model_id: 'json-array', reasoning_effort: '["medium","xhigh"]' },
              // 缺省：不声明档位。
              { model_id: 'no-effort' },
              // 垃圾值：解析失败就不给档位，绝不编。
              { model_id: '垃圾', reasoning_effort: 'not-json' },
            ],
          },
        ],
      },
    })
    const byId = (id: string) => catalog?.models.find((model) => model.id === id)
    expect(byId('json-string')?.reasoningEfforts).toEqual(['low', 'high'])
    expect(byId('json-string')?.reasoningDefaultEffort).toBe('low')
    expect(byId('plain-array')?.reasoningEfforts).toEqual(['minimal', 'max'])
    expect(byId('json-array')?.reasoningEfforts).toEqual(['medium', 'xhigh'])
    expect(byId('no-effort')?.reasoningEfforts).toBeUndefined()
    expect(byId('垃圾')?.reasoningEfforts).toBeUndefined()
  })

  it('缺字段容错：只给 model_id 时窗口/输出/档位一律 undefined，绝不编数字', () => {
    const catalog = parseDevecoCatalog({
      body: { inner_models: [{ model_configs: [{ model_id: 'brand-new-model' }] }] },
    })
    const model = catalog?.models[0]
    expect(model?.id).toBe('brand-new-model')
    expect(model?.contextWindow).toBeUndefined()
    expect(model?.maxOutputTokens).toBeUndefined()
    expect(model?.thinking).toBeUndefined()
    expect(model?.toolCalls).toBeUndefined()
    expect(model?.inputModalities).toBeUndefined()
    expect(model?.reasoningEfforts).toBeUndefined()
    // ⚠️ 不只断 undefined：把常见魔数显式排除，防止有人用「反正有个数就行」把它补回来。
    expect([32_768, 128_000, 170_000, 1_048_576]).not.toContain(model?.contextWindow)
  })

  it('thinking_mode / tool_call_mode 的新枚举值记「未知」，不写成否定', () => {
    const catalog = parseDevecoCatalog({
      body: {
        inner_models: [
          {
            model_configs: [
              // `configurable` = 可切换思考 ⇒ 视为思考模型。
              { model_id: 'configurable', thinking_mode: 'configurable' },
              { model_id: 'off', thinking_mode: 'off' },
              // 目录将来出现新枚举值：如实记未知（不能猜成 false）。
              { model_id: 'unknown-mode', thinking_mode: 'sometimes', tool_call_mode: 'tools' },
            ],
          },
        ],
      },
    })
    const byId = (id: string) => catalog?.models.find((model) => model.id === id)
    expect(byId('configurable')?.thinking).toBe(true)
    expect(byId('off')?.thinking).toBe(false)
    expect(byId('unknown-mode')?.thinking).toBeUndefined()
    expect(byId('unknown-mode')?.toolCalls).toBeUndefined()
  })

  it('残缺 envelope 返回 undefined（调用方据此回退兜底表）', () => {
    expect(parseDevecoCatalog({})).toBeUndefined()
    expect(parseDevecoCatalog(null)).toBeUndefined()
    expect(parseDevecoCatalog({ body: {} })).toBeUndefined()
    expect(parseDevecoCatalog({ body: { inner_models: 'x' } })).toBeUndefined()
    expect(parseDevecoCatalog({ code: 500 })).toBeUndefined()
  })

  it('目录里没有可用模型时返回空 models（而不是 undefined —— 结构合法只是没模型）', () => {
    const catalog = parseDevecoCatalog({ body: { inner_models: [] } })
    expect(catalog?.models).toEqual([])
    expect(catalog?.blacklist).toEqual([])
    expect(devecoExposedModels(catalog!)).toEqual([])
  })
})

describe('Deveco 错误归一', () => {
  it('形态 1（HTTP 4xx + error 对象）：param.originalMessage 必须并进文案', () => {
    // 实测 P0 缺 Chat-Id 的报文。
    const error = normalizeDevecoError(
      { error: { type: 'BadRequest', param: { originalMessage: 'SSE request missing header:Chat-Id' } } },
      400,
    )
    expect(error?.type).toBe('BadRequest')
    expect(error?.message).toContain('SSE request missing header:Chat-Id')
    expect(devecoErrorStatus(error)).toBe(400)
    expect(isDevecoAuthError(error)).toBe(false)
  })

  it('形态 2（HTTP 200 + 裸 errorCode:4016）→ 502 且标认证类', () => {
    // 实测：access 失效/伪造时的报文（没有 error 对象、不是 HTTP 401）。
    const error = normalizeDevecoError({
      errorCode: 4016,
      errorMsg: 'invalid accessToken.',
      session: {},
      id: '8d7e',
    })
    expect(error?.message).toBe('invalid accessToken.')
    expect(error?.code).toBe('4016')
    // 4016 不在 400–599 里 ⇒ 502（上游语义不明按网关错处理），但必须标认证类。
    expect(devecoErrorStatus(error)).toBe(502)
    expect(isDevecoAuthError(error)).toBe(true)
  })

  it('★★ 形态 3（HTTP 200 + SSE error）：UserSessionLimitExceeded 必须映射 429', () => {
    const error = normalizeDevecoError({
      error: {
        message: 'New session request rate exceeded. Please retry later or set up a custom model.',
        type: 'UserSessionLimitExceeded',
        code: '403',
      },
    })
    expect(error?.type).toBe('UserSessionLimitExceeded')
    // ⚠️ 反向断言：上游 code 是字符串 "403"，**按 code 映射会得到 403**（认证/无权限），
    //    语义完全错（正确是限流 429，退避后重试）。先判 type 才有这个结果。
    expect(error?.code).toBe('403')
    expect(Number(error?.code)).toBe(403)
    expect(devecoErrorStatus(error)).toBe(429)
    expect(devecoErrorStatus(error)).not.toBe(403)
    expect(isDevecoAuthError(error)).toBe(false)
  })

  it('★★ InvalidModel（未知/已下线模型）→ 400，且不是认证类（code 同样是 "403"）', () => {
    // 2026-12-12 第二轮实测：未知 model 不再静默回落，回 HTTP 200 + 这条 SSE error。
    const error = normalizeDevecoError({
      error: {
        message: 'The current model request failed or has been retired. Please update or restart the application and switch to another model to retry.',
        type: 'InvalidModel',
        code: '403',
      },
    })
    expect(error?.type).toBe('InvalidModel')
    expect(devecoErrorStatus(error)).toBe(400)
    expect(devecoErrorStatus(error)).not.toBe(403)
    // 不能当认证：把它当认证会触发换号/重登，而正确动作是让用户重新选模型。
    expect(isDevecoAuthError(error)).toBe(false)
  })

  it('★ 多模态不匹配：真实原因在 param.originalMessage，不能只剩通用话术', () => {
    // 实测：GLM 带图回 200 + SSE error（不是二手材料说的 403 ModelServiceError）。
    const error = normalizeDevecoError({
      error: {
        message: 'Request failed. Please switch models and retry, or contact technical support for assistance.',
        type: 'BadRequest',
        param: { originalMessage: 'GLM_5_3_w8a8c8-1.0.0 is not a multimodal model' },
        code: '400',
      },
    })
    expect(error?.message).toContain('not a multimodal model')
    expect(error?.message).toContain('Request failed.')
    expect(devecoErrorStatus(error)).toBe(400)
  })

  it('★ reasoning_effort=off：BadRequest + 合法枚举提示并入文案（HTTP 200 + 流内错误）', () => {
    const error = normalizeDevecoError({
      error: {
        message: 'Request failed. Please switch models and retry, or contact technical support for assistance.',
        type: 'BadRequest',
        param: {
          originalMessage:
            "[{'type': 'literal_error', 'loc': ('body', 'reasoning_effort'), 'msg': \"Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh' or 'max'\", 'input': 'off'}]",
        },
        code: '400',
      },
    })
    expect(error?.type).toBe('BadRequest')
    expect(error?.message).toContain('Input should be')
    expect(error?.message).toContain('reasoning_effort')
    expect(devecoErrorStatus(error)).toBe(400)
  })

  it('形态 4（HTTP 400 + 顶层 message，无 error 键）：靠 httpStatus 兜底 code', () => {
    // 实测：tool_choice 传对象形态时是 Java 反序列化报错（content-type: application/json）。
    const error = normalizeDevecoError(
      {
        message:
          'Parameter is not valid for operation [CodeGenieCentralService.SSEController.chatCompletions]. Parameter is [chatCompletion].',
      },
      400,
    )
    expect(error?.message).toContain('Parameter is not valid')
    expect(error?.code).toBe('400')
    expect(error?.type).toBeUndefined()
    expect(devecoErrorStatus(error)).toBe(400)
    // 没传 httpStatus 时它没有 code ⇒ 只能落 502（调用方应把状态码传进来）。
    expect(devecoErrorStatus(normalizeDevecoError({ message: 'x' }))).toBe(502)
  })

  it('纯文本错误体也能归一（非 JSON 响应）；无法识别 / 空输入返回 undefined', () => {
    const text = normalizeDevecoError('Bad Gateway', 502)
    expect(text?.message).toBe('Bad Gateway')
    expect(text?.code).toBe('502')
    expect(devecoErrorStatus(text)).toBe(502)
    expect(normalizeDevecoError({})).toBeUndefined()
    expect(normalizeDevecoError('   ')).toBeUndefined()
    expect(normalizeDevecoError(null)).toBeUndefined()
    expect(devecoErrorStatus(undefined)).toBe(502)
  })

  it('isDevecoAuthError：4016 / invalid accessToken / AUTH 类 / 401 认，403 本身不认', () => {
    expect(isDevecoAuthError({ message: 'x', code: '4016' })).toBe(true)
    expect(isDevecoAuthError({ message: 'invalid accessToken.' })).toBe(true)
    expect(isDevecoAuthError({ message: 'token expired', type: 'AUTH_EXPIRED' })).toBe(true)
    expect(isDevecoAuthError({ message: 'unauthorized', code: '401' })).toBe(true)
    // ⚠️ 403 在本上游承载过限流与未知模型，不能当认证。
    expect(isDevecoAuthError({ message: 'x', code: '403' })).toBe(false)
    expect(isDevecoAuthError(undefined)).toBe(false)
  })
})

describe('Deveco 思维链切分', () => {
  it('形态 1：有 </think>（实测 GLM 泄漏形态）→ 前段推理、后段正文', () => {
    // 2026-12-12 实测原文片段（不传 thinking，GLM-5.3 的 content）。
    const split = splitDevecoThinking(
      'Compare 9.11 vs 9.9: 9.9 > 9.11.</think>## 推理过程\n\n比较 9.11 和 9.9。',
    )
    expect(split.hasTag).toBe(true)
    expect(split.reasoning).toBe('Compare 9.11 vs 9.9: 9.9 > 9.11.')
    expect(split.text).toBe('## 推理过程\n\n比较 9.11 和 9.9。')
  })

  it('形态 1b：完整 <think>…</think> 时 reasoning 不带标签本身', () => {
    const split = splitDevecoThinking('<think>内心推理</think>正文')
    expect(split.reasoning).toBe('内心推理')
    expect(split.text).toBe('正文')
    expect(split.hasTag).toBe(true)
  })

  it('形态 2：只有未闭合 <think> → 之前是正文、之后是推理', () => {
    const split = splitDevecoThinking('正文开头<think>还在心里想')
    expect(split.hasTag).toBe(true)
    expect(split.text).toBe('正文开头')
    expect(split.reasoning).toBe('还在心里想')
  })

  it('形态 3：无标签整段按正文（零修剪，不改坏正常回答）', () => {
    const content = '  你好，这是正文。\n'
    const split = splitDevecoThinking(content)
    expect(split.hasTag).toBe(false)
    expect(split.text).toBe(content)
    expect(split.reasoning).toBe('')
    // ⚠️ 已知局限：不传 thinking 且模型把推理裸写进 content、又没有标签时，
    //    这里只能整段当正文（实测 A1 形态：整段英文内心推理、finish=length）。
    //    没有任何可检测标记 ⇒ 宁可不剥，也不丢内容。
    const leak = 'The user is asking in Chinese. Let me think carefully.'
    expect(splitDevecoThinking(leak).text).toBe(leak)
  })

  it('空串：三段皆空且 hasTag=false', () => {
    expect(splitDevecoThinking('')).toEqual({ reasoning: '', text: '', hasTag: false })
  })

  it('形态 4：结构化 reasoning + 内联并存时由调用方丢弃内联（本函数只如实切分）', () => {
    // 本函数看不到结构化 reasoning_content，故它只返回切分结果；
    // 下面按调用方约定组合一次，验证「丢弃内联」不会把正文也丢掉。
    const split = splitDevecoThinking('内联推理</think>真正的正文')
    const structured = '结构化推理'
    const merged = {
      reasoning: structured,
      text: split.text,
    }
    expect(merged.reasoning).toBe('结构化推理')
    expect(merged.text).toBe('真正的正文')
    // 同时证明：若无结构化推理，调用方应使用切分出的内联推理。
    expect(split.reasoning).toBe('内联推理')
  })
})

describe('Deveco 输出预算夹取', () => {
  it('★ 请求值超过目录上限时被上限夹住（不能写成 Math.max(请求值,128,min(上限,8192))）', () => {
    // 二手 TS 实现的 Math.max(requests,128,min(cap,8192)) 会把大请求抬回去，
    // 反而突破目录上限；正确形状是「先取小、再抬到地板」。
    expect(clampDevecoMaxTokens(200_000, 131_072)).toBe(131_072)
    expect(clampDevecoMaxTokens(200_000, 131_072)).not.toBe(200_000)
    // 目录上限 131072 也不能被「硬顶 8192」压下来（实测 DeepSeek 的 output 就是 131072）。
    expect(clampDevecoMaxTokens(undefined, 131_072)).toBe(131_072)
    expect(clampDevecoMaxTokens(undefined, 131_072)).not.toBe(8192)
  })

  it('请求值缺省时取目录上限（超限时上游回 200 + 误导性错误，故必须本地夹取）', () => {
    expect(clampDevecoMaxTokens(undefined, 32_000)).toBe(32_000)
    expect(clampDevecoMaxTokens(4_000, 32_000)).toBe(4_000)
    expect(clampDevecoMaxTokens(32_000, 32_000)).toBe(32_000)
  })

  it('目录没给 output 时用 8192 兜底（它是兜底值，不是硬顶）', () => {
    expect(clampDevecoMaxTokens(undefined, undefined)).toBe(DEVECO_DEFAULT_MAX_OUTPUT_TOKENS)
    expect(DEVECO_DEFAULT_MAX_OUTPUT_TOKENS).toBe(8192)
    expect(clampDevecoMaxTokens(100_000, undefined)).toBe(8_192)
  })

  it('低于地板 128 时抬起；非法请求值按缺省处理', () => {
    expect(clampDevecoMaxTokens(1, 32_000)).toBe(DEVECO_MIN_MAX_TOKENS)
    expect(DEVECO_MIN_MAX_TOKENS).toBe(128)
    // 目录上限比地板还小（未见过，但规则上地板优先 —— 低于 128 上游表现更糟）。
    expect(clampDevecoMaxTokens(undefined, 64)).toBe(128)
    // 非法值：0 / 负数 / NaN / 小数都按「没给」处理。
    expect(clampDevecoMaxTokens(0, 32_000)).toBe(32_000)
    expect(clampDevecoMaxTokens(-5, 32_000)).toBe(32_000)
    expect(clampDevecoMaxTokens(Number.NaN, 32_000)).toBe(32_000)
    expect(clampDevecoMaxTokens(1.5, 32_000)).toBe(32_000)
  })
})

describe('Deveco 请求体枚举归一', () => {
  it('reasoning_effort 合法枚举恰好 7 个，且 off 不在其中（实测传 off 会被拒）', () => {
    expect(DEVECO_REASONING_EFFORT_VALUES).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(DEVECO_REASONING_EFFORT_VALUES).not.toContain('off')
  })

  it('可用档位 = 目录声明 ∩ 合法枚举（两个暴露模型都是 low/high/max）', () => {
    const catalog = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)!
    const glm = catalog.models.find((model) => model.id === 'GLM-5.3')
    expect(devecoReasoningEffortsOf(glm)).toEqual(['low', 'high', 'max'])
    // 目录没声明档位 ⇒ 空数组（不编档位）。
    expect(devecoReasoningEffortsOf({ id: 'no-declare' })).toEqual([])
    expect(devecoReasoningEffortsOf(undefined)).toEqual([])
    // 声明里夹着非法值（含 off）⇒ 只保留交集。
    expect(devecoReasoningEffortsOf({ id: 'mixed', reasoningEfforts: ['off', 'high', 'ultra'] })).toEqual([
      'high',
    ])
  })

  it('★ 未知档位 / off 一律不传该字段（绝不透传非法值）', () => {
    const glm = parseDevecoCatalog(MODEL_CONFIG_FIXTURE)!.models.find(
      (model) => model.id === 'GLM-5.3',
    )
    expect(normalizeDevecoReasoningEffort('off', glm)).toBeUndefined()
    expect(normalizeDevecoReasoningEffort('ultra', glm)).toBeUndefined()
    // 合法枚举里有、但**该模型没声明**的档位也不能硬塞（会被静默忽略）。
    expect(normalizeDevecoReasoningEffort('medium', glm)).toBeUndefined()
    expect(normalizeDevecoReasoningEffort('high', glm)).toBe('high')
    expect(normalizeDevecoReasoningEffort(' HIGH ', glm)).toBe('high')
    expect(normalizeDevecoReasoningEffort(42, glm)).toBeUndefined()
  })

  it('模型未声明档位时退回白名单判据（仍然拒绝 off）', () => {
    expect(normalizeDevecoReasoningEffort('medium')).toBe('medium')
    expect(normalizeDevecoReasoningEffort('off')).toBeUndefined()
    expect(normalizeDevecoReasoningEffort('MINIMAL')).toBe('minimal')
  })

  it('★★ tool_choice 对象形态 → required（实测对象形态会被上游 400 拒）', () => {
    // 实测报文：Cannot deserialize value of type …ToolChoiceMode from Object value。
    expect(normalizeDevecoToolChoice({ type: 'function', function: { name: 'get_weather' } })).toBe(
      'required',
    )
    expect(normalizeDevecoToolChoice({ type: 'auto' })).toBe('required')
  })

  it('tool_choice 合法字符串原样（大小写归一），未知值 → auto', () => {
    expect(DEVECO_TOOL_CHOICE_VALUES).toEqual(['none', 'auto', 'required'])
    expect(normalizeDevecoToolChoice('required')).toBe('required')
    expect(normalizeDevecoToolChoice('none')).toBe('none')
    expect(normalizeDevecoToolChoice('AUTO')).toBe('auto')
    expect(normalizeDevecoToolChoice('bogus')).toBe('auto')
    expect(normalizeDevecoToolChoice(undefined)).toBe('auto')
    expect(normalizeDevecoToolChoice(123)).toBe('auto')
  })
})
