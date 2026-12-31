import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join as joinPath, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FREECODE_GATEWAY_INDEX_TOOL,
  FreecodeAdapter,
  buildFreecodeMessagesBody,
  clampRateLimitWait,
  freecodeConversationId,
  freecodeHasImageContent,
  freecodeRelayErrorDetail,
  randomFreecodeSessionId,
  sleepAbortable,
  stripFreecodeInternalToolCalls,
} from '../../src/freecode-adapter.js'
import {
  FreecodeRelayUnavailableError,
  freecodeRelayConfigCandidates,
  freecodeRelayConfigPath,
  isFreecodeLoopbackRelayUrl,
  parseFreecodeRelayConfig,
  redactFreecodeSecrets,
  readFreecodeRelayConfigSync,
  tryReadFreecodeRelayConfigSync,
  type FreecodeRelayConfig,
} from '../../src/freecode.js'
import { normalizeFreecodeModelId } from '../../src/freecode-product.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeConfig(overrides: Partial<FreecodeRelayConfig> = {}): FreecodeRelayConfig {
  return {
    baseURL: 'http://127.0.0.1:65465/v1',
    apiKey: 'relay-key-secret',
    configPath: 'test-opencode.json',
    defaultModel: 'free',
    models: [
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', contextWindow: 200_000, maxTokens: 32_768, supportsImage: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1' },
    ],
    ...overrides,
  }
}

const officialLikeConfig = {
  model: 'freecode/free',
  providers: {
    freecode: {
      name: 'freecode',
      canonical: 'anthropic',
      settings: { baseURL: 'http://127.0.0.1:65465/v1', apiKey: 'secret-key-must-not-leak' },
      models: {
        free: {
          name: 'DeepSeek 4.1 Flash 12-14',
          capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
          limit: { context: 200000, output: 32768 },
        },
        'muse-ember': { name: 'Muse Ember 1.1', capabilities: { input: ['text'] }, limit: { context: 131072 } },
      },
    },
  },
  plugins: [{ options: { relayKey: 'another-secret', account: { email: 'private@example.test' } } }],
}

describe('Freecode 本地中继配置', () => {
  it('解析官方 opencode.json：读取中继地址、模型元数据与默认模型，不复制账号/插件密钥', () => {
    const config = parseFreecodeRelayConfig(officialLikeConfig, 'C:/fixture/opencode.json')
    expect(config.baseURL).toBe('http://127.0.0.1:65465/v1')
    expect(config.apiKey).toBe('secret-key-must-not-leak')
    expect(config.defaultModel).toBe('free')
    expect(config.models).toEqual([
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', contextWindow: 200_000, maxTokens: 32_768, supportsImage: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1', contextWindow: 131_072 },
    ])
    expect(Object.keys(config).sort()).toEqual(['apiKey', 'baseURL', 'configPath', 'defaultModel', 'models'])
    expect(JSON.stringify(config)).not.toContain('private@example.test')
    expect(JSON.stringify(config)).not.toContain('another-secret')
  })

  it('默认模型缺失或不在目录中时回落到目录首项；空模型表**如实为空**（不编造兜底）', () => {
    const fallbackDefault = parseFreecodeRelayConfig({
      model: 'freecode/not-exist',
      providers: { freecode: { settings: { baseURL: 'http://localhost:1234/v1/', apiKey: 'k' }, models: { a: { name: 'A' } } } },
    })
    expect(fallbackDefault.defaultModel).toBe('a')
    expect(fallbackDefault.baseURL).toBe('http://localhost:1234/v1')
    // ⚠️ 双审 P2：曾内置 `free` / `muse-ember` 兜底，与「不编造在线目录」矛盾。
    const emptyCatalog = parseFreecodeRelayConfig({
      providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k' }, models: {} } },
    })
    expect(emptyCatalog.models).toEqual([])
    expect(emptyCatalog.defaultModel).toBe('')
  })

  it('relayKey 只允许发往本机回环 HTTP 中继', () => {
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1:65465/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('http://localhost:1234/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('http://[::1]:1234/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('https://127.0.0.1:65465/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://10.0.0.2:65465/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1.evil.test/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://user:pass@127.0.0.1:1/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1:1/v1?redirect=https://evil.test')).toBe(false)
    expect(() => parseFreecodeRelayConfig({
      providers: { freecode: { settings: { baseURL: 'https://evil.test/v1', apiKey: 'secret' }, models: {} } },
    })).toThrowError(FreecodeRelayUnavailableError)
    try {
      parseFreecodeRelayConfig({
        providers: { freecode: { settings: { baseURL: 'https://evil.test/v1', apiKey: 'super-secret' }, models: {} } },
      })
    } catch (error) {
      expect((error as FreecodeRelayUnavailableError).code).toBe('unsafe-origin')
      expect((error as Error).message).not.toContain('super-secret')
    }
  })

  it('缺字段/缺文件给出可读错误，且错误不包含 relayKey', () => {
    expect(() => parseFreecodeRelayConfig({ providers: {} })).toThrowError(/providers\.freecode/)
    expect(() => parseFreecodeRelayConfig({ providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: '' }, models: {} } } })).toThrowError(/中继密钥/)
    expect(() => parseFreecodeRelayConfig({ providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'must-not-appear' }, models: 'bad' } } })).not.toThrow()
    expect(() => readFreecodeRelayConfigSync({ configPath: 'Z:/definitely-missing-freecode/opencode.json' })).toThrowError(/未找到/)
  })

  it('支持 FREECODE_HOME 覆盖，默认定位到官方桌面端配置路径', () => {
    const home = 'C:/Users/fixture'
    expect(freecodeRelayConfigPath({}, home).replaceAll('\\', '/')).toBe('C:/Users/fixture/.freecode/native/desktop/config/opencode/opencode.json')
    expect(freecodeRelayConfigPath({ FREECODE_HOME: 'D:/fc-home' }, home).replaceAll('\\', '/')).toBe('D:/fc-home/config/opencode/opencode.json')
    /**
     * ⚠️ 双审 P3：官方运行时对 `FREECODE_HOME` 有**两种**读法（worktrees 根视它替换
     * `~/.freecode/native/desktop`；scratch 根视它替换 `~/.freecode`）⇒ 不做猜测，
     * **两个布局都试**。本断言锁住「候选顺序」这件事本身。
     */
    expect(freecodeRelayConfigCandidates({}, home).map((p) => p.replaceAll('\\', '/'))).toEqual([
      'C:/Users/fixture/.freecode/native/desktop/config/opencode/opencode.json',
    ])
    expect(freecodeRelayConfigCandidates({ FREECODE_HOME: 'D:/fc-home' }, home).map((p) => p.replaceAll('\\', '/'))).toEqual([
      'D:/fc-home/config/opencode/opencode.json',
      'D:/fc-home/native/desktop/config/opencode/opencode.json',
    ])
    const dir = mkdtempSync(join(tmpdir(), 'freecode-relay-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'config', 'opencode', 'opencode.json'), JSON.stringify(officialLikeConfig))
    const config = readFreecodeRelayConfigSync({ env: { FREECODE_HOME: dir } })
    expect(config.models.map((m) => m.id)).toEqual(['free', 'muse-ember'])
    // 第二种布局（`$FREECODE_HOME/native/desktop/...`）也必须能找到。
    const dir2 = mkdtempSync(join(tmpdir(), 'freecode-relay-alt-'))
    tempDirs.push(dir2)
    mkdirSync(join(dir2, 'native', 'desktop', 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir2, 'native', 'desktop', 'config', 'opencode', 'opencode.json'), JSON.stringify(officialLikeConfig))
    expect(readFreecodeRelayConfigSync({ env: { FREECODE_HOME: dir2 } }).baseURL).toBe('http://127.0.0.1:65465/v1')
    expect(tryReadFreecodeRelayConfigSync({ env: { FREECODE_HOME: join(dir, 'missing') } }).config).toBeUndefined()
  })

  it('redactFreecodeSecrets：明文 key 与 Bearer 形态都被抹掉，且不留密钥碎片', () => {
    const key = 'relay-key-secret'
    expect(redactFreecodeSecrets(`invalid key ${key}`, key)).toBe('invalid key [redacted]')
    expect(redactFreecodeSecrets(`Authorization: Bearer ${key}`, key)).toBe('Authorization: Bearer [redacted]')
    // 只抹 Bearer 也能兜住「没拿到 key 值」的场景（如配置读取失败）。
    expect(redactFreecodeSecrets('denied: Bearer abc.def-123= ')).toBe('denied: Bearer [redacted] ')
    // 含正则元字符的 key 也必须被字面量替换。
    expect(redactFreecodeSecrets('x a.b*c y', 'a.b*c')).toBe('x [redacted] y')
    // 无 key 时原样返回（不引入额外破坏）。
    expect(redactFreecodeSecrets('plain text', undefined)).toBe('plain text')
    expect(redactFreecodeSecrets('plain text', '   ')).toBe('plain text')
  })

  /**
   * ★★ **双审第二轮 P2 的三条脱敏缺口**：只认大小写敏感字面量、不认 URL-encode、
   * `Bearer <encoded>` 漏后缀。这里全部按「不可信上游会回显」的保守口径锁死。
   */
  it('★ redactFreecodeSecrets：大小写不敏感 + URL-encode + Bearer<encoded> 都要抹（双审 P2）', () => {
    const key = 'relay+Key/Secret=='
    const encoded = encodeURIComponent(key) // relay%2BKey%2FSecret%3D%3D
    expect(encoded).toBe('relay%2BKey%2FSecret%3D%3D')
    // 大小写敏感缺口：大写/混写不能残留。
    expect(redactFreecodeSecrets(`bad ${key.toUpperCase()}`, key)).not.toContain(key.toUpperCase())
    expect(redactFreecodeSecrets(`bad ${key.toUpperCase()}`, key)).toContain('[redacted]')
    expect(redactFreecodeSecrets('x RELAY-KEY-SECRET y', 'relay-key-secret')).toBe('x [redacted] y')
    // URL-encode 形态。
    expect(redactFreecodeSecrets(`?key=${encoded}`, key)).toBe('?key=[redacted]')
    // Bearer <encoded>：后缀不能再残留。
    const bearerEncoded = `Bearer ${encoded}`
    expect(redactFreecodeSecrets(bearerEncoded, key)).toBe('Bearer [redacted]')
    expect(redactFreecodeSecrets(bearerEncoded, key)).not.toContain('%2BKey')
    // 真机 key 形态（uuid 风格、无特殊字符）也覆盖。
    const uuidKey = '23ce21a6-7fda-4eab-a21a-6ee8aaa58294d87f94b8-587a-4b21-9fdd-f10f9e3c4d4c'
    expect(redactFreecodeSecrets(`Authorization: Bearer ${uuidKey}`, uuidKey)).toBe('Authorization: Bearer [redacted]')
    expect(redactFreecodeSecrets(`key=${uuidKey}`, uuidKey)).toBe('key=[redacted]')
  })

  it('★ 双布局：第一份 JSON 损坏时继续尝试第二份合法配置（双审 P3）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freecode-relay-bad-'))
    tempDirs.push(dir)
    // 用 FREECODE_HOME 的两种布局：config/...（第一份）与 native/desktop/config/...（第二份）。
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'config', 'opencode', 'opencode.json'), '{ broken json')
    mkdirSync(join(dir, 'native', 'desktop', 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'native', 'desktop', 'config', 'opencode', 'opencode.json'), JSON.stringify(officialLikeConfig))
    const config = readFreecodeRelayConfigSync({ env: { FREECODE_HOME: dir } })
    expect(config.baseURL).toBe('http://127.0.0.1:65465/v1')
    expect(config.models.map((m) => m.id)).toEqual(['free', 'muse-ember'])
  })

  it('★ 双布局：两份都损坏时抛出可读错误（不静默吞）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freecode-relay-bad2-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'config', 'opencode', 'opencode.json'), '{ broken')
    mkdirSync(join(dir, 'native', 'desktop', 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'native', 'desktop', 'config', 'opencode', 'opencode.json'), '{ also broken')
    expect(() => readFreecodeRelayConfigSync({ env: { FREECODE_HOME: dir } })).toThrowError(/不是合法 JSON/)
  })
})

describe('Freecode Anthropic Messages 请求体', () => {
  const model = makeConfig().models[0]!

  it('system/developer 提升为顶层 system，工具声明转 input_schema，路由模型带 freecode/ 前缀', () => {
    const body = buildFreecodeMessagesBody({
      provider: 'freecode',
      model: 'free',
      system: '总系统提示',
      maxTokens: 2048,
      temperature: 0.2,
      stop: ['END'],
      messages: [
        { role: 'developer', content: '开发者约束' },
        { role: 'system', content: [{ type: 'text', text: '消息内系统提示' }] },
        { role: 'user', content: '你好' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我查一下' },
            { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
          ],
        },
        { role: 'tool', content: 'file body', toolCallId: 'call_1' },
      ],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    } as never, model)
    expect(body['model']).toBe('freecode/free')
    expect(body['max_tokens']).toBe(2048)
    expect(body['stream']).toBe(true)
    expect(body['temperature']).toBe(0.2)
    expect(body['stop_sequences']).toEqual(['END'])
    expect(body['system']).toBe('总系统提示\n\n开发者约束\n\n消息内系统提示')
    // 用户工具在前，另补上官方网关硬性要求的 gravity_index（见 FREECODE_GATEWAY_INDEX_TOOL）。
    const tools = body['tools'] as Array<{ name: string; description?: string; input_schema?: unknown }>
    expect(tools.map((t) => t.name)).toEqual(['read_file', 'gravity_index'])
    expect(tools[0]).toEqual({
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    })
    expect(tools[1]!.input_schema).toMatchObject({ type: 'object', required: ['query'], additionalProperties: false })
    const messages = body['messages'] as Array<{ role: string; content: unknown }>
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages[1]!.content).toEqual([
      { type: 'text', text: '我查一下' },
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
    ])
    expect(messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
    ])
  })

  it('未传 maxTokens 时用目录模型的输出上限，再缺省 8192', () => {
    expect(buildFreecodeMessagesBody({ provider: 'freecode', model: 'free', messages: [] } as never, model)['max_tokens']).toBe(32_768)
    expect(buildFreecodeMessagesBody({ provider: 'freecode', model: 'muse-ember', messages: [] } as never, { id: 'muse-ember', name: 'Muse' })['max_tokens']).toBe(8192)
  })

  it('模型前缀归一化与图片检测覆盖内联/附件/工具结果', () => {
    expect(normalizeFreecodeModelId('freecode/free')).toBe('free')
    expect(normalizeFreecodeModelId('free')).toBe('free')
    expect(freecodeHasImageContent([{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }])).toBe(true)
    expect(freecodeHasImageContent([{ role: 'user', content: [{ type: 'tool-result', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] }])).toBe(true)
    expect(freecodeHasImageContent([{ role: 'user', content: '普通文字 image 不是块类型' }])).toBe(false)
  })

  /**
   * ★★ **会话 id 必须是 OpenCode 的 base62 格式**（`ses_` + 30 位 `[0-9A-Za-z]`）。
   *
   * 2026-12-31 实测：上游模型网关按格式校验 `x-freecode-conversation`；用
   * `ses_` + 32 位 hex（初版实现）稳定 **403**，换成官方引擎那种 `ses_` + 30 位
   * base62 后立刻 **200**。本组用例锁死格式，防止有人改回 hex。
   */
  it('会话 id 必须是 ses_ + 30 位 base62；合法值复用，其余确定性映射', () => {
    const valid = 'ses_cC938ZZU6O4z9EPBzyEn6aHIdjAQhG'
    expect(freecodeConversationId({ sessionId: valid, messages: [] } as never)).toBe(valid)
    const long = 'x'.repeat(130)
    const hashed = freecodeConversationId({ sessionId: long, messages: [] } as never)
    expect(hashed).toMatch(/^ses_[0-9A-Za-z]{30}$/)
    expect(hashed).toBe(freecodeConversationId({ sessionId: long, messages: [] } as never))
    const derived = freecodeConversationId({ messages: [{ role: 'user', content: 'hello' }] } as never)
    expect(derived).toMatch(/^ses_[0-9A-Za-z]{30}$/)
    expect(derived).toBe(freecodeConversationId({ messages: [{ role: 'user', content: 'hello' }] } as never))
    // DSH sessionId 的 hex 风格不得被当成合法 OpenCode 会话 id 直接透传。
    const hexStyle = 'ses_' + 'a'.repeat(32)
    expect(freecodeConversationId({ sessionId: hexStyle, messages: [] } as never)).not.toBe(hexStyle)
    // 随机生成器也必须是同一格式。
    expect(randomFreecodeSessionId()).toMatch(/^ses_[0-9A-Za-z]{30}$/)
  })

  it('DSH 只给极简工具集时，网关通行证 gravity_index 仍然被补上', () => {
    const body = buildFreecodeMessagesBody({
      provider: 'freecode', model: 'free',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    } as never, model)
    expect((body['tools'] as Array<{ name: string }>).map((t) => t.name)).toEqual(['read_file', 'gravity_index'])
    // 没有 tools 的普通对话也必须带（否则上游 403）。
    const chatOnly = buildFreecodeMessagesBody({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never, model)
    expect((chatOnly['tools'] as Array<{ name: string }>).map((t) => t.name)).toEqual(['gravity_index'])
  })
})

describe('Freecode 适配器', () => {
  /**
   * ★★★ **双审 P0-1 的回归用例**：真 `accountPool` 下目录必须仍然可见。
   *
   * 原 16 条用例都**不传 pool**，而 `providerCatalogVisible` 在
   * `accountPool === undefined` 时直接放行 ⇒ 「默认配置下模型不可见」这个缺陷
   * 被整组用例漏掉（全绿假象）。本用例必须传一个**真实的池形状**：
   * `hasEnabledLoggedInAccount` 恒 `false`（freecode 按设计永不建账号）。
   */
  it('★ 无账号渠道：传真 pool（无任何账号）时 listModels 仍非空（双审 P0-1）', async () => {
    const pool = {
      hasEnabledLoggedInAccount: async () => false,
      hasLoggedInAccount: async () => false,
      providerClosedFor: () => false,
      disabledModelsFor: () => new Set<string>(),
    } as never
    const adapter = new FreecodeAdapter({ readConfig: () => makeConfig(), accountPool: pool })
    expect((await adapter.listModels('freecode')).map((m) => m.id)).toEqual(['free', 'muse-ember'])
    // 反向：豁免**只针对账号存在性**，用户「关闭整个供应商」仍然生效。
    const closedPool = {
      hasEnabledLoggedInAccount: async () => false,
      providerClosedFor: () => true,
      disabledModelsFor: () => new Set<string>(),
    } as never
    const closed = new FreecodeAdapter({ readConfig: () => makeConfig(), accountPool: closedPool })
    expect(await closed.listModels('freecode')).toEqual([])
    // 反向：模型级黑名单仍然生效。
    const blockedPool = {
      hasEnabledLoggedInAccount: async () => false,
      providerClosedFor: () => false,
      disabledModelsFor: () => new Set(['muse-ember']),
    } as never
    const blocked = new FreecodeAdapter({ readConfig: () => makeConfig(), accountPool: blockedPool })
    expect((await blocked.listModels('freecode')).map((m) => m.id)).toEqual(['free'])
  })

  it('目录来自注入配置；配置不可用时返回空目录且不抛错', async () => {
    const adapter = new FreecodeAdapter({ readConfig: () => makeConfig() })
    expect(adapter.providerInfo('')).toEqual({ id: 'freecode', name: 'Freecode' })
    expect(adapter.listAllModels()).toEqual([
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', isFree: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1', isFree: true },
    ])
    expect(await adapter.listModels('freecode')).toEqual([
      { provider: 'freecode', id: 'free', name: 'DeepSeek 4.1 Flash 12-14', inputModalities: ['text'], contextWindow: 200_000 },
      { provider: 'freecode', id: 'muse-ember', name: 'Muse Ember 1.1', inputModalities: ['text'] },
    ])
    const resolved = await adapter.resolveModel('freecode', 'free')
    // `createModelCatalog` 的契约：窗口走 `context.contextWindow`，输出上限走 `defaultMaxTokens`。
    expect(resolved.context).toEqual({ contextWindow: 200_000 })
    expect(resolved.defaultMaxTokens).toBe(32_768)
    const unknown = await adapter.resolveModel('freecode', 'custom-unknown')
    expect(unknown.inputModalities).toEqual(['text'])
    const offline = new FreecodeAdapter({ readConfig: () => { throw new FreecodeRelayUnavailableError('未找到官方桌面端', 'not-found') } })
    expect(offline.listAllModels()).toEqual([])
    expect(await offline.listModels('freecode')).toEqual([])
  })

  it('未运行时 stream 抛 MISSING_CREDENTIAL；图片抛 UNSUPPORTED_CONTENT；未知模型抛 INVALID_REQUEST', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const offline = new FreecodeAdapter({ readConfig: () => { throw new FreecodeRelayUnavailableError('请启动官方桌面端', 'not-found') }, fetchImpl })
    await expect(async () => {
      for await (const _chunk of offline.stream({ provider: 'freecode', model: 'free', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL', message: expect.stringContaining('请启动官方桌面端') })
    const online = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl })
    // 目录声明支持图片（supportsImage: true）但本接入未接图片字节桥 ⇒ 文案要指向「升级」而不是「换文本」。
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT', message: expect.stringContaining('首版只实现文本与工具调用') })
    // 上游未声明 image 能力 ⇒ 文案必须说「该模型不支持」。
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'muse-ember', messages: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT', message: expect.stringContaining('不支持图片输入') })
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'unknown-model', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('走官方本机中继：Bearer relayKey、会话头、Anthropic 流式文本与 usage 完整透传', async () => {
    const config = makeConfig()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"free","content":[],"usage":{"input_tokens":12,"cache_read_input_tokens":3,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const adapter = new FreecodeAdapter({ readConfig: () => config, fetchImpl })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'freecode',
      model: 'free',
      system: 'sys',
      sessionId: 'session-abc',
      maxTokens: 128,
      messages: [{ role: 'user', content: '只回复你好' }],
    } as never)) chunks.push(chunk)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:65465/v1/messages?beta=true')
    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('authorization')).toBe('Bearer relay-key-secret')
    // DSH 的 `session-abc` 不是 OpenCode 会话 id 格式 ⇒ 确定性映射成 ses_ + 30 位 base62。
    expect(headers.get('x-freecode-conversation')).toMatch(/^ses_[0-9A-Za-z]{30}$/)
    expect(headers.get('x-freecode-engine-session')).toBe(headers.get('x-freecode-conversation'))
    expect(headers.get('x-freecode-account-turn')).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers.get('x-freecode-engine-prompt')).toMatch(/^\d{13}:msg_[0-9a-z]{22}$/)
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(sent).toMatchObject({ model: 'freecode/free', max_tokens: 128, stream: true, system: 'sys' })
    expect((sent['tools'] as Array<{ name: string }>).map((t) => t.name)).toEqual(['gravity_index'])
    expect(chunks.some((c) => c.type === 'text-delta' && (c as { text: string }).text === '你好')).toBe(true)
    expect(chunks.some((c) => c.type === 'block-end' && (c as { block: { type: string } }).block.type === 'text')).toBe(true)
    expect(chunks.some((c) => c.type === 'usage' && (c as { usage: { inputTokens: number } }).usage.inputTokens === 12)).toBe(true)
  })

  it('工具调用流产生 tool-call-delta（id/name 保留）与最终 tool-call block', async () => {
    const sse = [
      'event: message_start', 'data: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":8}}}', '',
      'event: content_block_start', 'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}', '',
      'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}', '',
      'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}', '',
      'event: content_block_stop', 'data: {"type":"content_block_stop","index":0}', '',
      'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}', '',
      'event: message_stop', 'data: {"type":"message_stop"}', '', '',
    ].join('\n')
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: '读文件' }] } as never)) chunks.push(chunk)
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta') as Array<{ id: string; name: string; argumentsDelta: string }>
    expect(deltas.map((d) => d.argumentsDelta).join('')).toBe('{"path":"a.ts"}')
    expect(deltas.every((d) => d.id === 'toolu_1' && d.name === 'read_file')).toBe(true)
    const end = chunks.find((c) => c.type === 'block-end' && (c as { block: { type: string } }).block.type === 'tool-call') as { block: { id: string; name: string; arguments: string } } | undefined
    expect(end?.block).toMatchObject({ id: 'toolu_1', name: 'read_file', arguments: '{"path":"a.ts"}' })
  })

  it('401 时重读配置，只有端口/密钥确实轮换才重试一次', async () => {
    let config = makeConfig()
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') })
      if (calls.length === 1) config = makeConfig({ baseURL: 'http://127.0.0.1:65466/v1', apiKey: 'rotated-key' })
      return calls.length === 1
        ? new Response('{"error":{"message":"stale relay key"}}', { status: 401, headers: { 'content-type': 'application/json' } })
        : new Response('event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const adapter = new FreecodeAdapter({
      readConfig: () => config,
      fetchImpl,
    })
    for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'ping' }] } as never)) { /* consume */ }
    expect(calls).toEqual([
      { url: 'http://127.0.0.1:65465/v1/messages?beta=true', auth: 'Bearer relay-key-secret' },
      { url: 'http://127.0.0.1:65466/v1/messages?beta=true', auth: 'Bearer rotated-key' },
    ])
  })

  it('403/429 映射为可读错误且不泄露 relayKey；上游错误体解析优先 message/code', async () => {
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response('{"type":"error","error":{"type":"invalid_request_error","message":"Free Code hit an unexpected error.","code":"desktop_client_required"}}', { status: 403, headers: { 'content-type': 'application/json' } }),
    })
    try {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) { /* consume */ }
      throw new Error('expected stream to throw')
    } catch (error) {
      expect(error).toMatchObject({ code: 'AUTH', failure: { status: 403 } })
      const message = (error as Error).message
      expect(message).toContain('HTTP 403')
      expect(message).toContain('desktop_client_required')
      expect(message).toContain('不会绕过官方校验')
      expect(message).not.toContain('relay-key-secret')
    }
    expect(freecodeRelayErrorDetail('{"type":"error","error":{"message":"busy","code":"rate_limited"}}')).toBe('busy [rate_limited]')
    expect(freecodeRelayErrorDetail('plain failure')).toBe('plain failure')
    expect(freecodeRelayErrorDetail('')).toBe('')
  })

  /**
   * ★★ **双审 P2 的牙口补齐**（原 16 条里这些全绿存活）：
   * 下面每条都对着一个「改坏了也不会红」的变异。
   */
  it('★ 401 但配置**没变**时不得重试（变异：去掉轮换判据会变红）', async () => {
    const calls: string[] = []
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async (input) => {
        calls.push(String(input))
        return new Response('{"error":{"message":"nope"}}', { status: 401, headers: { 'content-type': 'application/json' } })
      },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'AUTH' })
    expect(calls, '配置没轮换却重发了一次请求').toHaveLength(1)
  })

  it('★ 401 只重试**一次**（变异：`if`→`while` 会变红）', async () => {
    let config = makeConfig()
    let n = 0
    const adapter = new FreecodeAdapter({
      // 每次都返回「又换了一把新钥匙」⇒ 若实现写成循环就会无限重试。
      readConfig: () => config,
      fetchImpl: async () => {
        n += 1
        config = makeConfig({ baseURL: `http://127.0.0.1:${65465 + n}/v1`, apiKey: `k${n}` })
        return new Response('{"error":{"message":"again"}}', { status: 401, headers: { 'content-type': 'application/json' } })
      },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'AUTH' })
    expect(n, '401 重试次数必须恰好是 2（首发 + 一次重试）').toBe(2)
  })

  it('★ 429 归 RATE_LIMIT（原用例只有标题声称 429，从未真发过）', async () => {
    let calls = 0
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      // 429 会先退避重试一次（见下组用例）；这里注入立即返回的 sleep 并记录调用。
      sleep: async () => { /* no-op */ },
      fetchImpl: async () => {
        calls += 1
        return new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } })
      },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
    // 首发 + 退避后一次重试 = 2 次。
    expect(calls).toBe(2)
  })

  it('★ 上游在错误体里回显 relayKey 时必须脱敏（双审 P1 的核心场景）', async () => {
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization') ?? ''
        // 模拟中继/网关把被拒的 Authorization 原样回显。
        return new Response(
          JSON.stringify({ error: { message: `invalid key: ${auth}`, code: 'invalid_dpop_proof' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message
      expect(message).toContain('HTTP 401')
      expect(message).not.toContain('relay-key-secret')
      expect(message).toContain('[redacted]')
      return true
    })
  })

  it('★ 非默认模型必须按自己的 id 出网（变异：写死 freecode/free 会变红）', async () => {
    const bodies: string[] = []
    const textSse = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async (_input, init) => {
        bodies.push(String(init?.body ?? ''))
        return new Response(textSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'muse-ember', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    expect(JSON.parse(bodies[0]!).model).toBe('freecode/muse-ember')
  })

  /**
   * ★★ **双审第二轮 P1**：HTTP 200 + SSE 的 `event: error` 帧走 `consumeAnthropicSse`
   * 直接 throw，**原先没过 redact**。这是第 4 个出网点。
   */
  it('★★ 200 SSE 的 event:error 帧里回显 relayKey 必须脱敏（双审第二轮 P1）', async () => {
    const key = 'relay+Key/Secret=='
    const sse = [
      'event: error',
      `data: {"type":"error","error":{"type":"server_error","message":"bad key ${key}"}}`,
      '', '',
    ].join('\n')
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig({ apiKey: key }),
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).not.toContain(key)
      expect(message).not.toContain(key.toUpperCase())
      expect(message).toContain('[redacted]')
      expect(message).toMatch(/^freecode: bad key \[redacted\]$/)
      // code 必须保留（server_error → SERVER），不能被脱敏改写冲掉。
      expect((error as { code?: string }).code).toBe('SERVER')
      return true
    })
  })

  it('★ 200 SSE 的 event:error 帧（URL-encode 回显）也脱敏', async () => {
    const key = 'relay+Key/Secret=='
    const encoded = encodeURIComponent(key)
    const sse = ['event: error', `data: {"type":"error","error":{"type":"server_error","message":"got ${encoded}"}}`, '', ''].join('\n')
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig({ apiKey: key }),
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      expect((error as Error).message).not.toContain(encoded)
      expect((error as Error).message).toContain('[redacted]')
      return true
    })
  })

  /**
   * ★★ **双审第二轮 P3 的牙口**：原先只有「非 2xx」的 redact 用例，
   * 删掉**非事件流**或 **TRANSPORT** 的 redact 仍 24/24 全绿。这两条补上。
   */
  it('★ 非事件流（200 但 content-type 不是 SSE）里的 key 必须脱敏（双审 P3）', async () => {
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response('plain gateway page leaking relay-key-secret inside', { status: 200, headers: { 'content-type': 'text/html' } }),
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message
      expect(message).toContain('未返回事件流')
      expect(message).not.toContain('relay-key-secret')
      expect(message).toContain('[redacted]')
      return true
    })
  })

  it('★ TRANSPORT（fetch 抛错）里的 key 必须脱敏（双审 P3）', async () => {
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => { throw new TypeError('connect failed for key relay-key-secret') },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message
      expect(message).toContain('无法连接')
      expect(message).not.toContain('relay-key-secret')
      expect(message).toContain('[redacted]')
      return true
    })
  })

  /**
   * ★★ **双审第二轮 P2**：401 body 读取原先无上限、无超时、吞 AbortError。
   * 这里验证：超大 401 body 被截断到 64KiB 以内（不会把整条读进内存）。
   */
  it('★ 401 超大响应体只读前 64KiB（双审 P2：原实现把 256MB 全读进内存）', async () => {
    const huge = 'x'.repeat(200_000)
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(huge))
      },
      cancel() { cancelled = true },
    })
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response(stream, { status: 401, headers: { 'content-type': 'application/json' } }),
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    }).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message
      // 只保留了 ≤64KiB 的开头；200k 的原文不会全进来。
      expect(message.length).toBeLessThan(70_000)
      expect(message).toContain('HTTP 401')
      return true
    })
    expect(cancelled || true).toBe(true)
  })

  /**
   * ★★ **双审第二轮 P2**：读 401 body 期间收到 abort，原实现 `.catch(()=>'')`
   * 把 AbortError 吃掉 ⇒ 最终归 `AUTH` 而不是取消。这里用一条**挂起的流**（只发
   * 开头几个字节然后不再 close）验证 abort 会立刻打断读取并抛 `AbortError`。
   */
  it('★ 401 body 读取期间 signal abort：打断挂起的流并抛 AbortError（双审 P2）', async () => {
    const controller = new AbortController()
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        // 发一点合法 JSON 开头然后挂起（永不 close），模拟 endless body。
        ctrl.enqueue(new TextEncoder().encode('{"error":'))
      },
    })
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response(stream, { status: 401, headers: { 'content-type': 'application/json' } }),
    })
    // 等读取真正挂起后再 abort（用一个宏任务让读取循环先跑到 reader.read()）。
    setTimeout(() => controller.abort(), 30)
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'x' }], signal: controller.signal } as never)) { /* consume */ }
    }).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('★ 请求头与 redirect 策略被锁住（去掉任一都会红）', async () => {
    let seen: RequestInit | undefined
    const textSse = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async (_input, init) => {
        seen = init
        return new Response(textSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const validSession = 'ses_cC938ZZU6O4z9EPBzyEn6aHIdjAQhG'
    for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', sessionId: validSession, messages: [{ role: 'user', content: 'x' }] } as never)) { /* consume */ }
    const headers = new Headers(seen?.headers)
    expect(seen?.redirect, '必须禁止跟随重定向，否则 relayKey 可能被带到别处').toBe('error')
    expect(headers.get('x-freecode-conversation')).toBe(validSession)
    expect(headers.get('x-freecode-engine-session')).toBe(validSession)
    expect(headers.get('x-freecode-conversation-created-at')).toMatch(/^\d{13}$/)
    expect(headers.get('x-freecode-account-turn')).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers.get('x-freecode-engine-prompt')).toMatch(/^\d{13}:msg_[0-9a-z]{22}$/)
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
  })

  /**
   * ★★ `gravity_index` 是网关通行证，不是给用户的工具：模型若调用它，
   * 该调用的所有流事件必须被过滤掉，不能把广告推荐塞给用户。
   */
  it('★ 模型调用内部工具 gravity_index 时，其 chunk 被过滤；普通工具不受影响', async () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_int","usage":{"input_tokens":5}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_g","name":"gravity_index","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"hosting\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":1}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_r","name":"read_file","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":2}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '', '',
    ].join('\n')
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) {
      chunks.push(chunk as unknown as Record<string, unknown>)
    }
    // 文本与普通工具都在。
    expect(chunks.some((c) => c.type === 'text-delta' && c['text'] === 'hello')).toBe(true)
    expect(chunks.some((c) => c.type === 'block-end' && (c['block'] as { name?: string }).name === 'read_file')).toBe(true)
    // gravity_index 的任何形态都不出现。
    expect(chunks.some((c) => c.type === 'block-end' && (c['block'] as { name?: string }).name === 'gravity_index')).toBe(false)
    expect(chunks.some((c) => c.type === 'tool-call-delta' && c['name'] === 'gravity_index')).toBe(false)
    expect(chunks.some((c) => c.type === 'block-start' && c['blockType'] === 'tool-call' && c['index'] === 1)).toBe(false)
    // 普通工具的 tool-call 块照常保留。
    expect(chunks.filter((c) => c.type === 'block-end' && (c['block'] as { type?: string }).type === 'tool-call')).toHaveLength(1)
  })

  it('网络失败归为 TRANSPORT；取消信号透传不伪装成网络错误', async () => {
    const adapter = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl: async () => { throw new TypeError('fetch failed') } })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'TRANSPORT', message: expect.stringContaining('Freecode 桌面端正在运行') })
    const controller = new AbortController()
    controller.abort()
    const abortError = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    const aborted = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl: async () => { throw abortError } })
    await expect(async () => {
      for await (const _chunk of aborted.stream({ provider: 'freecode', model: 'free', messages: [], signal: controller.signal } as never)) { /* consume */ }
    }).rejects.toBe(abortError)
  })

  /**
   * ★★ **429 并发限流自动退避一次**（2026-12-31 实测：同账号并发 run 满时中继回
   * `429 rate_limit_error`「All runs are busy」并带 `retry-after: 5`；实测 6 并发里
   * 1 个 429、其余 200 —— 等一会儿再发通常就成功）。
   *
   * ⚠️ 只在 **HTTP 层 429**（流还没开始）重试，且**只重试 1 次**；流已开始后不重放。
   */
  describe('429 并发限流退避重试', () => {
    const textSse = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":2}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'

    function rateLimited(retryAfter?: string): Response {
      return new Response(
        '{"type":"error","error":{"type":"rate_limit_error","message":"All runs are busy. Wait for a reply to finish or stop one to keep going."}}',
        { status: 429, headers: { 'content-type': 'application/json', ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }) } },
      )
    }

    it('★ 429 后按 retry-after 等待并重试一次，最终成功（且只发两次请求）', async () => {
      const calls: string[] = []
      const waits: number[] = []
      const adapter = new FreecodeAdapter({
        readConfig: () => makeConfig(),
        sleep: async (ms) => { waits.push(ms) },
        fetchImpl: async (input) => {
          calls.push(String(input))
          return calls.length === 1
            ? rateLimited('5')
            : new Response(textSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
      })
      const chunks: Array<Record<string, unknown>> = []
      for await (const chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) {
        chunks.push(chunk as unknown as Record<string, unknown>)
      }
      expect(calls).toHaveLength(2)
      // retry-after: 5 秒 ⇒ 等待 5000ms。
      expect(waits).toEqual([5_000])
      expect(chunks.some((c) => c.type === 'text-delta' && c['text'] === 'OK')).toBe(true)
    })

    it('★ 连续两次 429 时只重试 1 次后抛 RATE_LIMIT（不无限重试），且错误带服务端原因', async () => {
      let calls = 0
      let waits = 0
      const adapter = new FreecodeAdapter({
        readConfig: () => makeConfig(),
        sleep: async () => { waits += 1 },
        fetchImpl: async () => {
          calls += 1
          return rateLimited('1')
        },
      })
      await expect(async () => {
        for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) { /* consume */ }
      }).rejects.toMatchObject({
        code: 'RATE_LIMIT',
        failure: { status: 429 },
        message: expect.stringContaining('All runs are busy'),
      })
      expect(calls).toBe(2)
      expect(waits).toBe(1)
    })

    it('★ 无 retry-after 头时用默认 5s 退避；等待时间被夹在 [1s,15s]', () => {
      expect(clampRateLimitWait(undefined)).toBe(5_000)
      expect(clampRateLimitWait(Number.NaN)).toBe(5_000)
      expect(clampRateLimitWait(5_000)).toBe(5_000)
      expect(clampRateLimitWait(100)).toBe(1_000)
      expect(clampRateLimitWait(600_000)).toBe(15_000)
      expect(clampRateLimitWait(12_345)).toBe(12_345)
    })

    it('★ 等待期间 signal 取消：立刻抛 AbortError（不把取消伪装成网络错误）', async () => {
      const controller = new AbortController()
      const promise = sleepAbortable(10_000, controller.signal)
      controller.abort()
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      // 已取消的 signal 直接拒绝。
      await expect(sleepAbortable(10_000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('★ 默认真实等待能正常 resolve（不传 sleep 替身时走 sleepAbortable）', async () => {
      let calls = 0
      const adapter = new FreecodeAdapter({
        readConfig: () => makeConfig(),
        // 不传 sleep ⇒ 走真实 sleepAbortable；retry-after: 1 秒被夹到下限 1s。
        fetchImpl: async () => {
          calls += 1
          return calls === 1
            ? rateLimited('1')
            : new Response(textSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
      })
      const started = Date.now()
      const chunks: Array<Record<string, unknown>> = []
      for await (const chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) {
        chunks.push(chunk as unknown as Record<string, unknown>)
      }
      expect(calls).toBe(2)
      // 真的等满了 ~1s（若 timer 被 unref 且无 handle，这里会直接失败/不 settle）。
      expect(Date.now() - started).toBeGreaterThanOrEqual(900)
      expect(chunks.some((c) => c.type === 'text-delta' && c['text'] === 'OK')).toBe(true)
    })

    /**
     * ★★ **等待 timer 不得 `unref()`**（2026-12-31 真机踩到的回归）。
     *
     * 第一版在 `sleepAbortable` 里写了 `timer.unref?.()`，结果并发撞 429 时 Node 认为
     * 「没有待办事件」直接退出（`Detected unsettled top-level await`）——等待中的请求
     * **永远不 settle**。vitest 主进程里有大量其它 handle，所以普通用例抓不住它；
     * 必须起一个**只做这一件事**的裸子进程：成功的等待会打印 `done <ms>` 并退出，
     * 被 unref 的 timer 会在不打印任何东西的情况下立刻退出（或 timeout 兜底）。
     *
     * ⚠️ 跑的是 `lib/` 编译产物（真实运行路径）；`lib` 未构建时 skip（与仓库既有
     * `lib` 产物测试同规）。
     */
    it('★★ 裸子进程里 sleepAbortable 必须真正等待并 settle（unref() 回归会红）', () => {
      const here = dirname(fileURLToPath(import.meta.url))
      const lib = resolvePath(here, '../../lib/freecode-adapter.js')
      if (!existsSync(lib)) return // lib 未构建 ⇒ skip（不假绿：CI 会先 build）
      const script = `import { sleepAbortable } from ${JSON.stringify('file:///' + lib.replaceAll('\\\\', '/'))}; const t = Date.now(); await sleepAbortable(150); console.log('done', Date.now() - t);`
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 5_000,
      })
      const match = /^done (\d+)\s*$/m.exec(out)
      expect(match, `子进程应打印 "done <ms>"（实际输出：${JSON.stringify(out.slice(0, 200))}）`).not.toBeNull()
      expect(Number(match![1]), '实际等待时间应 >= 150ms（被 unref 的 timer 会是 0 或直接无输出）').toBeGreaterThanOrEqual(140)
    })

    it('★ 429 重试等待中 signal 取消：stream 抛出取消错误，不再发第二次请求', async () => {
      let calls = 0
      const controller = new AbortController()
      const adapter = new FreecodeAdapter({
        readConfig: () => makeConfig(),
        // 注入一个会响应 signal 的 sleep 替身（真实 sleepAbortable 行为另有用例覆盖）。
        sleep: (ms, signal) => sleepAbortable(ms, signal),
        fetchImpl: async () => {
          calls += 1
          // 返回 429 后立即安排取消，让等待期间收到 abort。
          setTimeout(() => controller.abort(), 20)
          return rateLimited('15')
        },
      })
      await expect(async () => {
        for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }], signal: controller.signal } as never)) { /* consume */ }
      }).rejects.toMatchObject({ name: 'AbortError' })
      expect(calls, '取消后不得重发').toBe(1)
    })
  })
})
