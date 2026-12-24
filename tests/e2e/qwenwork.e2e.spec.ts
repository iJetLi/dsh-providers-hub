/**
 * QwenWork（千问办公）端到端探针 —— 直连真机网关与 MaaS 会话流。
 *
 * ## 双闸门（默认绝不触发任何真实网络请求）
 *
 * - 国内站：`DSH_QWENWORK_E2E === '1'` **且** `DSH_QWENWORK_E2E_CONFIRM === 'yes'`
 * - 国际站：`DSH_QWENWORKINTL_E2E === '1'` **且** `DSH_QWENWORKINTL_E2E_CONFIRM === 'yes'`，凭据取
 *   `DSH_QWENWORKINTL_TOKEN` 或 `QWENWORK_INTL_PAT`（运行时环境变量注入，绝不硬编码任何 token）。
 *
 * ## 安全约束
 *
 * - 国内站凭据仅通过 `importQwenworkDesktopCredential(QWENWORK)` 读取本机桌面端登录态；
 *   非 Windows（DPAPI 自动读取不可用）或本机未登录桌面端时，国内站用例自动跳过并说明原因。
 * - 全程不打印 token 原文；所有异常消息统一经 `redactSecrets` 脱敏后再抛出/断言。
 * - 流式冒烟消耗积分，默认只跑 1 个最低费率非思考 flash（openai/chat-completions）+
 *   1 个 anthropic/messages 模型（若目录中存在）；`QWENWORK_E2E_MODEL` 可指定单个模型覆盖。
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct, type QwenworkProtocol } from '../../src/qwenwork-product.js'
import { fetchQwenworkCatalog, type QwenworkCatalogModel, type QwenworkCredential } from '../../src/qwenwork.js'
import { fetchQwenworkBalanceDetailed } from '../../src/qwenwork-credits.js'
import { importQwenworkDesktopCredential } from '../../src/qwenwork-oauth.js'
import { QwenworkAdapter } from '../../src/qwenwork-adapter.js'

const E2E_TIMEOUT_MS = 60_000
const FETCH_TIMEOUT_MS = 25_000

const CN_GATE_OPEN = process.env.DSH_QWENWORK_E2E === '1' && process.env.DSH_QWENWORK_E2E_CONFIRM === 'yes'
const INTL_GATE_OPEN = process.env.DSH_QWENWORKINTL_E2E === '1' && process.env.DSH_QWENWORKINTL_E2E_CONFIRM === 'yes'

const VALID_PROTOCOLS: readonly QwenworkProtocol[] = [
  'openai/chat-completions',
  'anthropic/messages',
  'openai/responses',
  'gemini',
]

/** 脱敏：抹掉三段式 JWT、长 base64/JWT 载荷、Bearer 值以及已知凭据字符串本身。 */
function redactSecrets(input: unknown, secrets: readonly string[] = []): string {
  let text = input instanceof Error ? input.message : typeof input === 'string' ? input : String(input)
  for (const secret of secrets) {
    if (secret.length >= 8) text = text.split(secret).join('<REDACTED_TOKEN>')
  }
  return text
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<REDACTED_JWT>')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer <REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '<REDACTED_KEY>')
}

/** 给单步 Promise 加硬超时；超时回调绝不携带敏感对象。 */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`QwenWork E2E 超时：${label} 超过 ${ms}ms`)), ms)
  })
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function timeoutFetch(timeoutMs: number): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`QwenWork 请求超时（${timeoutMs}ms）`)), timeoutMs)
    const upstream = init?.signal
    if (upstream) {
      if (upstream.aborted) controller.abort(upstream.reason)
      else upstream.addEventListener('abort', () => controller.abort(upstream.reason), { once: true })
    }
    return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
  }) as typeof fetch
}

interface LoadedCredential {
  credential: QwenworkCredential | null
  skipReason: string | null
}

/** 仅在 E2E 闸门打开时调用；缓存结果避免多次解密与重复续期。 */
const desktopCache = new Map<string, Promise<LoadedCredential>>()

function loadCnDesktopCredential(): Promise<LoadedCredential> {
  if (!CN_GATE_OPEN) return Promise.resolve({ credential: null, skipReason: '未开启 DSH_QWENWORK_E2E 双闸门' })
  const envToken = process.env.DSH_QWENWORK_TOKEN?.trim()
  if (envToken) return { credential: { access_token: envToken, refresh_token: '', expires_at: Date.now() + 3600_000, client_id: QWENWORK.clientId, redirect_uri: QWENWORK.redirectUri, site: QWENWORK.site } as QwenworkCredential }
  let cached = desktopCache.get('cn')
  if (!cached) {
    cached = (async () => {
      try {
        const result = await withTimeout(importQwenworkDesktopCredential(QWENWORK), 30_000, '读取桌面端登录态')
        if (!result.ok || !result.credential?.access_token) {
          return { credential: null, skipReason: `本机 QwenWorkCN 桌面凭据不可用：${redactSecrets(result.reason ?? '未知原因')}` }
        }
        return { credential: result.credential, skipReason: null }
      } catch (error) {
        return { credential: null, skipReason: `桌面凭据读取异常：${redactSecrets(error)}` }
      }
    })()
    desktopCache.set('cn', cached)
  }
  return cached
}

function loadIntlCredential(): LoadedCredential {
  if (!INTL_GATE_OPEN) return { credential: null, skipReason: '未开启 DSH_QWENWORKINTL_E2E 双闸门' }
  const token = (process.env.DSH_QWENWORKINTL_TOKEN ?? process.env.QWENWORK_INTL_PAT)?.trim()
  if (!token) return { credential: null, skipReason: '未设置 DSH_QWENWORKINTL_TOKEN 或 QWENWORK_INTL_PAT' }
  return {
    credential: {
      access_token: token,
      refresh_token: '',
      expires_at: Date.now() + 3_600_000,
      client_id: QWENWORKINTL.clientId,
      redirect_uri: QWENWORKINTL.redirectUri,
      site: 'intl',
    },
    skipReason: null,
  }
}

function makeGenOptions(model: string, signal: AbortSignal, provider: string = QWENWORK.id): GenerateOptions {
  return {
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回复 OK' }] }] as GenerateOptions['messages'],
    maxTokens: 64,
    signal,
  } as GenerateOptions
}

function selectSmokeTargets(catalog: readonly QwenworkCatalogModel[]): string[] {
  const override = process.env.QWENWORK_E2E_MODEL?.trim()
  if (override) {
    expect(
      catalog.some((m) => m.id === override),
      `QWENWORK_E2E_MODEL 指定的模型 ${override} 不在在线目录中`,
    ).toBe(true)
    return [override]
  }

  const chatCandidates = catalog.filter((m) => m.protocol === 'openai/chat-completions')
  // 优先非思考模型；若全部为思考模型则退而选最低费率者（避免强设 reasoning 参数）。
  const nonReasoning = chatCandidates.filter((m) => !m.supportsReasoning)
  const pool = nonReasoning.length > 0 ? nonReasoning : chatCandidates
  const flashPool = pool.filter((m) => /flash|lite|mini/i.test(m.id))
  const ranked = [...(flashPool.length > 0 ? flashPool : pool)].sort(
    (a, b) => (a.rateMultiplier ?? Number.MAX_SAFE_INTEGER) - (b.rateMultiplier ?? Number.MAX_SAFE_INTEGER),
  )
  const targets: string[] = []
  if (ranked[0]) targets.push(ranked[0].id)
  const anth = catalog.find((m) => m.protocol === 'anthropic/messages')
  if (anth && !targets.includes(anth.id)) targets.push(anth.id)
  return targets
}

async function runMaasSmoke(product: QwenworkProduct, credential: QwenworkCredential, catalog: readonly QwenworkCatalogModel[]): Promise<void> {
  const adapter = new QwenworkAdapter({
    product,
    getAccessToken: async () => credential.access_token,
  })
  const targets = selectSmokeTargets(catalog)
  expect(targets.length).toBeGreaterThan(0)

  for (const modelId of targets) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`流式请求超时：${modelId}`)), E2E_TIMEOUT_MS)
    const chunks: StreamChunk[] = []
    try {
      await withTimeout(
        (async () => {
          for await (const chunk of adapter.stream(makeGenOptions(modelId, controller.signal, product.id))) {
            chunks.push(chunk)
          }
        })(),
        E2E_TIMEOUT_MS,
        `MaaS 流式冒烟(${modelId})`,
      )
    } catch (error) {
      throw new Error(redactSecrets(error, [credential.access_token]), { cause: undefined })
    } finally {
      clearTimeout(timer)
    }

    expect(chunks.some((c) => c.type === 'finish'), `${modelId} 流式响应缺少 finish chunk（共 ${chunks.length} 帧）`).toBe(true)
  }
}

async function expectChatModesAndProtocols(product: QwenworkProduct, credential: QwenworkCredential): Promise<QwenworkCatalogModel[]> {
  try {
    const models = await fetchQwenworkCatalog(product, credential, timeoutFetch(FETCH_TIMEOUT_MS))
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      expect(VALID_PROTOCOLS, `模型 ${m.id} 的协议 ${m.protocol} 非法`).toContain(m.protocol)
      expect(m.contextWindow).toBeGreaterThan(0)
      expect(typeof m.supportsReasoning).toBe('boolean')
      if (m.rateMultiplier !== undefined) expect(Number.isFinite(m.rateMultiplier)).toBe(true)
    }

    if (product.site === 'cn') {
      // 国内站线上目录应与已知协议判定一致，且不能是「在线请求失败后静默退回 fallback」的空壳：
      // fetchQwenworkCatalog 非 2xx 会直接抛错，此外对照 fixture 中 anthropic 模型的真实解析规则。
      const fixture = JSON.parse(readFileSync(new URL('../fixtures/qwenwork/chat-modes-cn.json', import.meta.url), 'utf8')) as unknown
      const { parseQwenworkChatModes } = await import('../../src/qwenwork.js')
      const fixtureModels = parseQwenworkChatModes(fixture)
      const fixtureById = new Map(fixtureModels.map((m) => [m.id, m.protocol]))
      // 三个已知 Anthropic 模型若在在线目录中出现，protocol 必须与 fixture 判定完全一致。
      for (const id of ['minimax-m3.1-flash', 'minimax-m4', 'qwen4-max']) {
        const live = models.find((m) => m.id === id)
        const fixtureProtocol = fixtureById.get(id)
        if (live && fixtureProtocol) expect(live.protocol).toBe(fixtureProtocol)
      }
      // 目录有效解析的标志：存在多个合法模型且至少一个 openai/chat-completions。
      expect(models.filter((m) => m.protocol === 'openai/chat-completions').length).toBeGreaterThan(0)
    }
    return models
  } catch (error) {
    throw new Error(redactSecrets(error, [credential.access_token]))
  }
}

async function expectThreeTierWallets(product: QwenworkProduct, credential: QwenworkCredential): Promise<void> {
  try {
    const { balance, error } = await withTimeout(
      fetchQwenworkBalanceDetailed(product, credential, timeoutFetch(FETCH_TIMEOUT_MS)),
      FETCH_TIMEOUT_MS + 5_000,
      '三档积分查询',
    )
    expect(error, redactSecrets(error ?? '', [credential.access_token])).toBeUndefined()
    expect(balance).not.toBeNull()
    expect(Number.isFinite(balance!.total)).toBe(true)
    expect(Number.isNaN(balance!.total)).toBe(false)
    expect(balance!.total).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(balance!.expiredTotal)).toBe(true)
    expect(Array.isArray(balance!.packages)).toBe(true)
    for (const pkg of balance!.packages) {
      expect(Number.isFinite(pkg.total)).toBe(true)
      expect(Number.isFinite(pkg.remaining)).toBe(true)
      expect(pkg.remaining).toBeGreaterThanOrEqual(0)
    }
  } catch (err) {
    if (err instanceof Error && (err as { matcherResult?: unknown }).matcherResult !== undefined) throw err
    throw new Error(redactSecrets(err, [credential.access_token]))
  }
}

describe.skipIf(!CN_GATE_OPEN)('QwenWork 国内站真机 E2E（DSH_QWENWORK_E2E + CONFIRM 双闸门）', () => {
  it('chat-modes：拉取真实模型目录非空、协议合法且非空壳 fallback', async (ctx) => {
    const { credential, skipReason } = await loadCnDesktopCredential()
    if (!credential) {
      // ⚠️ 必须用 ctx.skip 显式跳过：`console.warn + return` 会被 vitest 记成 passed（假绿）。
      ctx.skip(`[qwenwork e2e] 跳过国内站用例：${skipReason}`)
    }
    await expectChatModesAndProtocols(QWENWORK, credential)
  }, 90_000)

  it('wallets：三档积分余额查询成功且数值有限非负', async (ctx) => {
    const { credential, skipReason } = await loadCnDesktopCredential()
    if (!credential) {
      ctx.skip(`[qwenwork e2e] 跳过国内站用例：${skipReason}`)
    }
    await expectThreeTierWallets(QWENWORK, credential)
  }, 90_000)

  it('maas-stream：默认冒烟 1 个低价非思考 flash + 1 个 anthropic 模型（耗积分）', async (ctx) => {
    const { credential, skipReason } = await loadCnDesktopCredential()
    if (!credential) {
      ctx.skip(`[qwenwork e2e] 跳过国内站用例：${skipReason}`)
    }
    const catalog = await expectChatModesAndProtocols(QWENWORK, credential)
    await runMaasSmoke(QWENWORK, credential, catalog)
  }, 90_000)
})

describe.skipIf(!INTL_GATE_OPEN)('QwenWork 国际站真机 E2E（DSH_QWENWORKINTL_E2E + CONFIRM 双闸门）', () => {
  it('chat-modes 与 wallets：国际站目录协议与积分可用', async (ctx) => {
    const { credential, skipReason } = loadIntlCredential()
    if (!credential) {
      ctx.skip(`[qwenwork e2e] 跳过国际站用例：${skipReason}`)
    }
    const catalog = await expectChatModesAndProtocols(QWENWORKINTL, credential)
    await expectThreeTierWallets(QWENWORKINTL, credential)
    if (process.env.QWENWORK_E2E_MODEL?.trim()) {
      await runMaasSmoke(QWENWORKINTL, credential, catalog)
    }
  }, 90_000)
})
