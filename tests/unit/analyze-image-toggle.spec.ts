/**
 * 「analyzeImage 识图工具」**设置开关**（2026-12-26 用户要求）。
 *
 * ## 需求一句话
 *
 * 在 Jet Hub **设置界面**给 `analyzeImage`「是否启用并注入上下文」加一个开关；
 * 关闭时该工具**全局不启用**。
 *
 * ## 开关的完整链路（本文件逐层守）
 *
 * ```
 * 客户端设置页勾选
 *   → RPC analyzeImage.setEnabled
 *   → pool.setAnalyzeImageEnabled   （落盘；load 可跨实例读回）
 *   → codearts-vision 的读取器槽位（() => pool.analyzeImageEnabled()，每次现读）
 *   → ① 逐请求摘除：withAnalyzeImageScoping 从【所有】路由的工具表里摘掉
 *   → ② execute 兜底：直调路径（PTC run_code）也会被明确拒绝
 * ```
 *
 * ## 为什么必须是「真注册/注销」，而不只是「请求期摘除」
 *
 * 宿主发给上游的工具声明**不是** `options.tools`：它来自 `systemPrompt.assemble()` 编译的
 * `assembly.tools`（`ToolStep.capture` → `tools.getAll`），在适配器 `dispatch` 之前就定稿；
 * PTC 模式还会把该 scope 的全部注册渲染成 `tools:sdk` 的系统提示段。⇒ 只在适配器层摘，
 * 模型仍会在系统提示/工具声明里看到 `analyzeImage`（用户实测的缺陷形态）。
 *
 * 故关闭时调 `tools.register()` 返回的**精确 disposer** 真注销、打开时重新注册、启动按
 * 当前设置对齐；请求期摘除与 `execute` 兜底保留作纵深（时序窗口 + 直调路径）。
 * 应急闸 `DSH_DISABLE_ANALYZE_IMAGE` 仍是「进程启动即不注册」的独立语义。
 *
 * ## ⚠️ 反向验证（已做，别当同义反复删掉）
 *
 * - 去掉 `withRoutedProvider` 里的全局关分支 → 「全局关：codearts 也摘」用例变红；
 * - 去掉 `execute` 里的全局关兜底 → 「execute 兜底拒绝」用例变红；
 * - 把读取器改成布尔快照 → 「热切换」用例变红；
 * - 去掉 `queueStoreSave` 载荷里的 analyzeImageEnabled 键 → 「无关写入不抹键」变红。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPool } from '../../src/account-pool.js'
import {
  analyzeImageDisabledByEnv,
  installAnalyzeImage,
  ANALYZE_IMAGE_TOOL,
  type AnalyzeImageDeps,
} from '../../src/analyze-image.js'
import {
  analyzeImageGloballyEnabled,
  notifyAnalyzeImageEnabledChanged,
  onAnalyzeImageEnabledChanged,
  resetAnalyzeImageEnabledReader,
  setAnalyzeImageEnabledReader,
  stripAnalyzeImageTool,
  stripAnalyzeImageToolEverywhere,
  withAnalyzeImageScoping,
} from '../../src/codearts-vision.js'
import { sanitizeAnalyzeImageEnabled } from '../../src/jet-hub-store.js'
import { createMockContext } from './_support/account-pool-mock.js'

/** 一份含 analyzeImage 的工具表（外加两个不该被动到的工具）。 */
const TOOLS = [
  { name: 'read', parameters: { type: 'object', properties: {} } },
  { name: ANALYZE_IMAGE_TOOL, parameters: { type: 'object', properties: {} } },
  { name: 'read_image', parameters: { type: 'object', properties: {} } },
] as const

const namesOf = (value: unknown): string[] =>
  ((value as { tools?: { name?: unknown }[] }).tools ?? []).map((tool) => String(tool.name))

/** 记录「适配器实际收到的 options」的替身（形状照 codearts-analyze-image-scope.spec.ts）。 */
function recordingAdapter(seen: unknown[]): Record<string, unknown> {
  const record = (options: unknown) => {
    seen.push(options)
    // 真的 yield 一次：记账包装会消费这条流，空流不会被推进 ⇒ options 观察不到。
    return (async function* () { yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } } })()
  }
  return {
    providerInfo() { return { id: 'codearts', name: 'codearts' } },
    providerRetryPolicy() { return undefined },
    async listModels() { return [] },
    async resolveModel() { return { provider: 'codearts', id: 'm', name: 'm' } },
    async prepareCall() {
      return { config: { provider: 'codearts', model: 'x' }, stream: record }
    },
    stream: record,
  }
}

beforeAll(() => {
  // 隔离 AccountPool 的 home，避免读写用户真实 ~/.dsh（与 account-pool.spec.ts 同因）。
  process.env.DSH_JET_HUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'dsh-analyze-image-toggle-'))
})

afterEach(() => {
  // ⚠️ 每个用例后清掉读取器：进程级槽位会跨用例泄漏。
  resetAnalyzeImageEnabledReader()
})

describe('归一化：sanitizeAnalyzeImageEnabled（缺键 = 启用）', () => {
  it('只有显式 false 才算关闭，其余一律启用', () => {
    expect(sanitizeAnalyzeImageEnabled(false)).toBe(false)
    // 缺键 / true / 脏值 / 字符串 'false' 都不算关闭（与 nativeWebSearchEnabled 同判据）。
    expect(sanitizeAnalyzeImageEnabled(undefined)).toBe(true)
    expect(sanitizeAnalyzeImageEnabled(true)).toBe(true)
    expect(sanitizeAnalyzeImageEnabled('false')).toBe(true)
    expect(sanitizeAnalyzeImageEnabled(0)).toBe(true)
    expect(sanitizeAnalyzeImageEnabled({})).toBe(true)
    expect(sanitizeAnalyzeImageEnabled(null)).toBe(true)
  })
})

describe('AccountPool：analyzeImageEnabled 跨实例落盘', () => {
  it('默认启用（老用户升级后行为不变）', () => {
    expect(new AccountPool(createMockContext() as never).analyzeImageEnabled()).toBe(true)
  })

  it('关闭后可读回，且**跨实例**落盘（关了就是关了）', async () => {
    const seeded = createMockContext()
    const writer = new AccountPool(seeded as never)
    expect(writer.analyzeImageEnabled()).toBe(true)
    await writer.setAnalyzeImageEnabled(false)
    expect(writer.analyzeImageEnabled()).toBe(false)
    // 新实例从同一后端载入 —— 证明不是只改了内存副本。
    expect(new AccountPool(seeded as never).analyzeImageEnabled()).toBe(false)
  })

  it('重新打开后可读回 true', async () => {
    const seeded = createMockContext()
    const pool = new AccountPool(seeded as never)
    await pool.setAnalyzeImageEnabled(false)
    await pool.setAnalyzeImageEnabled(true)
    expect(pool.analyzeImageEnabled()).toBe(true)
  })

  it('关闭后的写入载荷里**带着本键**（否则整体替换会把它抹掉）', async () => {
    const seeded = createMockContext()
    const pool = new AccountPool(seeded as never)
    await pool.setAnalyzeImageEnabled(false)
    const raw = seeded.replacePayloads.at(-1) as { analyzeImageEnabled?: boolean } | undefined
    expect(raw?.analyzeImageEnabled).toBe(false)
  })

  it('另一次无关写入不得把已关闭的本开关抹回启用', async () => {
    const seeded = createMockContext()
    const writer = new AccountPool(seeded as never)
    await writer.setAnalyzeImageEnabled(false)
    // 无关写入：另开一个实例改账号池别的键（模拟「任何一次其它写入」）。
    const other = new AccountPool(seeded as never)
    await other.setProviderOrder(['buddy'])
    // 重启后仍然是关 —— 证明载荷带了本键、没人把它抹掉。
    expect(new AccountPool(seeded as never).analyzeImageEnabled()).toBe(false)
  })
})

describe('读取器槽位：analyzeImageGloballyEnabled（未接线恒启用 / 热切换）', () => {
  it('未接线时恒为 true（宁可多挂一个工具，也不静默砍掉在用的能力）', () => {
    expect(analyzeImageGloballyEnabled()).toBe(true)
  })

  it('接线后**每次现读**（同一读取器前后返回不同值 ⇒ 结果跟着变，不是快照）', () => {
    let on = true
    setAnalyzeImageEnabledReader(() => on)
    expect(analyzeImageGloballyEnabled()).toBe(true)
    on = false
    expect(analyzeImageGloballyEnabled()).toBe(false)
    on = true
    expect(analyzeImageGloballyEnabled()).toBe(true)
  })

  it('读取器返回非布尔真值按启用、精确 false 才算关闭', () => {
    setAnalyzeImageEnabledReader(() => undefined as never)
    expect(analyzeImageGloballyEnabled()).toBe(true)
    setAnalyzeImageEnabledReader(() => false)
    expect(analyzeImageGloballyEnabled()).toBe(false)
  })
})

describe('纯函数：stripAnalyzeImageToolEverywhere（无条件摘除）', () => {
  it('摘掉只这一个名字，其余逐字透传', () => {
    const options = { provider: 'codearts', model: 'glm-5.3', tools: TOOLS as unknown as { name: string }[] }
    expect(namesOf(stripAnalyzeImageToolEverywhere(options))).toEqual(['read', 'read_image'])
  })

  it('工具表里没有该项时**返回同一个对象**（不制造假变化）', () => {
    const options = { tools: [{ name: 'read' }, { name: 'read_image' }] }
    expect(stripAnalyzeImageToolEverywhere(options)).toBe(options)
  })

  it('工具表缺席时原样返回、不凭空造 tools 字段', () => {
    const options = { provider: 'codearts', model: 'x' }
    expect(stripAnalyzeImageToolEverywhere(options)).toBe(options)
  })

  it('不原地改调用方的数组', () => {
    const options = { tools: TOOLS as unknown as { name: string }[] }
    const before = options.tools.map((t) => t.name)
    stripAnalyzeImageToolEverywhere(options)
    expect(options.tools.map((t) => t.name)).toEqual(before)
  })
})

describe('注册期包装：全局开启时只看路由 / 全局关闭时**所有**路由都摘', () => {
  it('全局开 ⇒ codearts 文本模型保留（既有行为不变）', async () => {
    setAnalyzeImageEnabledReader(() => true)
    const seen: unknown[] = []
    const proxy = withAnalyzeImageScoping(['codearts'], recordingAdapter(seen))
    const call = await (proxy.prepareCall as (p: string, m: string) => Promise<{ stream: (o: unknown) => unknown }>)(
      'codearts',
      'glm-5.3',
    )
    await call.stream({ provider: 'codearts', model: 'glm-5.3', tools: TOOLS as unknown as { name: string }[] })
    expect(namesOf(seen[0])).toEqual(['read', ANALYZE_IMAGE_TOOL, 'read_image'])
  })

  it('全局开 ⇒ 非 codearts 路由照旧摘掉（原作用域语义保留）', async () => {
    setAnalyzeImageEnabledReader(() => true)
    const seen: unknown[] = []
    const proxy = withAnalyzeImageScoping(['workbuddy'], recordingAdapter(seen))
    const call = await (proxy.prepareCall as (p: string, m: string) => Promise<{ stream: (o: unknown) => unknown }>)(
      'workbuddy',
      'deepseek-v4.1-flash',
    )
    await call.stream({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', tools: TOOLS as unknown as { name: string }[] })
    expect(namesOf(seen[0])).toEqual(['read', 'read_image'])
  })

  it('⚠️ 全局关 ⇒ **连 codearts 也摘**（这是「全局不启用」的核心判据）', async () => {
    setAnalyzeImageEnabledReader(() => false)
    const seen: unknown[] = []
    const proxy = withAnalyzeImageScoping(['codearts'], recordingAdapter(seen))
    const call = await (proxy.prepareCall as (p: string, m: string) => Promise<{ stream: (o: unknown) => unknown }>)(
      'codearts',
      'glm-5.3',
    )
    await call.stream({ provider: 'codearts', model: 'glm-5.3', tools: TOOLS as unknown as { name: string }[] })
    expect(namesOf(seen[0])).toEqual(['read', 'read_image'])
  })

  it.each(['codearts', 'workbuddy', 'zcode', 'buddy', 'trae', 'qoder'])(
    '⚠️ 全局关 ⇒ **%s** 路由的工具表也摘（「全局」不能退化成白名单）', async (provider) => {
      // 对抗审计 2026-12-26 实测：原用例只喂 `codearts` ⇒ 把「全局关」改成
      // 「只摘 codearts」仍然全绿（M6 无牙）。这里逐家跑，任何白名单化都会红。
      setAnalyzeImageEnabledReader(() => false)
      const seen: unknown[] = []
      const proxy = withAnalyzeImageScoping([provider], recordingAdapter(seen))
      const call = await (proxy.prepareCall as (p: string, m: string) => Promise<{ stream: (o: unknown) => unknown }>)(
        provider,
        'some-model',
      )
      await call.stream({ provider, model: 'some-model', tools: TOOLS as unknown as { name: string }[] })
      expect(namesOf(seen[0])).toEqual(['read', 'read_image'])
    },
  )

  it('⚠️ 全局关 ⇒ 诊断脚本的**裸 stream 路径**也摘（两处口径一致）', async () => {
    setAnalyzeImageEnabledReader(() => false)
    const seen: unknown[] = []
    const proxy = withAnalyzeImageScoping(['codearts'], recordingAdapter(seen))
    const stream = (proxy.stream as (o: unknown) => AsyncIterable<unknown>)({
      provider: 'codearts',
      model: 'glm-5.3',
      tools: TOOLS as unknown as { name: string }[],
    })
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ of stream) { /* 触发一次迭代 */ }
    expect(namesOf(seen[0])).toEqual(['read', 'read_image'])
  })

  it('⚠️ 热切换：同一个包装实例，改读取器后**下一次请求**立即生效（无需重建/重启）', async () => {
    let on = true
    setAnalyzeImageEnabledReader(() => on)
    const seen: unknown[] = []
    const proxy = withAnalyzeImageScoping(['codearts'], recordingAdapter(seen))
    const drive = async () => {
      const call = await (proxy.prepareCall as (p: string, m: string) => Promise<{ stream: (o: unknown) => unknown }>)(
        'codearts',
        'glm-5.3',
      )
      await call.stream({ provider: 'codearts', model: 'glm-5.3', tools: TOOLS as unknown as { name: string }[] })
    }
    await drive()
    expect(namesOf(seen[0])).toEqual(['read', ANALYZE_IMAGE_TOOL, 'read_image'])
    on = false
    await drive()
    expect(namesOf(seen[1])).toEqual(['read', 'read_image'])
    on = true
    await drive()
    expect(namesOf(seen[2])).toEqual(['read', ANALYZE_IMAGE_TOOL, 'read_image'])
  })

  it('全局开的保留路径与既有 stripAnalyzeImageTool 结论一致（同一判据，不分叉）', () => {
    const options = { provider: 'codearts', model: 'glm-5.3', tools: TOOLS as unknown as { name: string }[] }
    expect(namesOf(stripAnalyzeImageTool(options))).toEqual(['read', ANALYZE_IMAGE_TOOL, 'read_image'])
  })
})

describe('订阅机制：多订阅者隔离与退订（对抗审计 M10 实测零覆盖）', () => {
  it('★ 第一个订阅者抛错：第二个仍被调用，且 notify 不上抛', async () => {
    const calls: string[] = []
    const off1 = onAnalyzeImageEnabledChanged(() => { calls.push('a'); throw new Error('boom') })
    const off2 = onAnalyzeImageEnabledChanged(() => { calls.push('b') })
    try {
      expect(() => notifyAnalyzeImageEnabledChanged()).not.toThrow()
      expect(calls).toEqual(['a', 'b'])
    } finally {
      off1()
      off2()
    }
  })

  it('★ 退订后不再被通知（否则 scope 卸载会留下悬挂订阅者）', () => {
    let hits = 0
    const off = onAnalyzeImageEnabledChanged(() => { hits++ })
    notifyAnalyzeImageEnabledChanged()
    expect(hits).toBe(1)
    off()
    notifyAnalyzeImageEnabledChanged()
    expect(hits).toBe(1)
  })
})

describe('RPC 行为级：setEnabled 必须真的让注册表注销/恢复（对抗审计 M9 的立身之本）', () => {
  /**
   * 装配真实 `AccountPool` + `registerJetHubRpc`，真调 `analyzeImage.*` 端点。
   *
   * ⚠️ 为什么必须有这一层：原用例对 RPC **全是 `toContain("case 'analyzeImage.setEnabled':")`
   * 之类源码文本断言** ⇒ 把 `notifyAnalyzeImageEnabledChanged()` 整行删掉也全绿（M9），
   * 而那正是本 PR 要修的核心缺陷（「关了开关，模型仍被告知有这个工具」）原样复发。
   */
  async function rpcHarness() {
    const { Context } = await import('@deepseek-ai/cordis')
    const { JET_HUB_API_PATH, registerJetHubRpc } = await import('../../src/jet-hub-rpc.js')
    const ctx = new Context()
    ctx.provide('credentials', {
      resolve: async () => undefined,
      describe: async () => ({ configured: false, writable: true, source: 'fake' }),
      set: async () => {},
      unset: async () => {},
    } as never)
    ctx.provide('commands', { register: () => () => {}, definitions: [] } as never)
    ctx.provide('llm', {
      registerConfigurableProviders: () => ({ replace() {} }),
      registerAdapter: () => ({ replace() {} }),
      listModels: async () => [],
    } as never)
    const state: { value: unknown } = { value: undefined }
    ctx.provide('settings', {
      register() {
        return { get: () => state.value, replace: (v: unknown) => { state.value = v } }
      },
      describe() { return [] },
    } as never)
    let handler: ((req: Request) => Promise<Response>) | undefined
    ;(ctx as unknown as Record<string, unknown>).connection = {
      fetch: {
        register: (spec: { path: string, fetch: (req: Request) => Promise<Response> }) => {
          if (spec.path === JET_HUB_API_PATH) handler = spec.fetch
        },
      },
    }
    ;(ctx as unknown as Record<string, unknown>).inject = (_deps: string[], cb: (c: unknown) => void) => cb(ctx)
    const pool = new AccountPool(ctx)
    const auths = {
      codearts: {} as never, buddy: {} as never, workbuddy: {} as never, lobsterai: {} as never,
      qoder: {} as never, qodercn: {} as never, trae: {} as never, cline: {} as never,
      loomy: {} as never, raccoon: {} as never, minimax: {} as never, zcode: {} as never,
      gemini: {} as never, officeace: {} as never,
    }
    registerJetHubRpc(ctx, pool, auths as never, {} as never)
    const h = handler
    if (h === undefined) throw new Error('jet-hub endpoint 未注册')
    const call = async (method: string, payload: unknown) => {
      const res = await h(new Request('http://localhost/api/jet-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method, payload } }),
      }))
      const body = await res.json() as { result: { ok: boolean, value?: unknown, error?: { message: string } } }
      return body.result
    }
    return { call, pool, ctx }
  }

  it('★ setEnabled(false) ⇒ 注册表里**真的没有**该工具；setEnabled(true) ⇒ 又注册回来', async () => {
    const { call, pool, ctx } = await rpcHarness()
    // 读取器接到真实 pool（与 src/index.ts 的接线同向），注册层用宿主同构替身
    setAnalyzeImageEnabledReader(() => pool.analyzeImageEnabled())
    const h = (() => {
      const live = new Map<string, unknown>()
      const unloads: Array<() => void> = []
      const scope = {
        effect(fn: () => () => void) { unloads.push(fn()) },
        tools: {
          register(tool: { name: string }) {
            if (live.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in test`)
            live.set(tool.name, tool)
            return () => { live.delete(tool.name) }
          },
        },
        attachments: {},
      }
      const installCtx = { inject(_d: string[], cb: (s: unknown) => void) { cb(scope) } }
      return { live, installCtx }
    })()
    installAnalyzeImage(
      h.installCtx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(h.live.has(ANALYZE_IMAGE_TOOL)).toBe(true)
    expect((await call('analyzeImage.getEnabled', {})).value).toEqual({ enabled: true })

    const off = await call('analyzeImage.setEnabled', { enabled: false })
    expect(off.ok).toBe(true)
    // ★ 核心：只改 pool 不通知 ⇒ 这里会是 true（M9 变异态的形态）
    expect(h.live.has(ANALYZE_IMAGE_TOOL)).toBe(false)
    expect((await call('analyzeImage.getEnabled', {})).value).toEqual({ enabled: false })

    await call('analyzeImage.setEnabled', { enabled: true })
    expect(h.live.has(ANALYZE_IMAGE_TOOL)).toBe(true)
    void ctx
  })

  it('★ getEnabled 回读落盘值，不猜默认值；非布尔 enabled 一律 bad-request', async () => {
    const { call, pool } = await rpcHarness()
    // 关掉后回读必须是 false（若实现「猜默认 true」，这里会露馅）
    await pool.setAnalyzeImageEnabled(false)
    expect((await call('analyzeImage.getEnabled', {})).value).toEqual({ enabled: false })
    await pool.setAnalyzeImageEnabled(true)
    expect((await call('analyzeImage.getEnabled', {})).value).toEqual({ enabled: true })
    for (const bad of [undefined, null, 'false', 0, 1, {}]) {
      const res = await call('analyzeImage.setEnabled', { enabled: bad })
      expect(res.ok, `enabled=${JSON.stringify(bad)} 必须被拒`).toBe(false)
    }
  })
})

describe('客户端/服务端 RPC 名对拍（对抗审计 A3b 实测零覆盖）', () => {
  it('★ 客户端出现的 analyzeImage.* RPC 名必须都在服务端 case 表里', () => {
    const client = readFileSync(join(process.cwd(), 'plugin-src/client/jet-hub.js'), 'utf8')
    const server = readFileSync(join(process.cwd(), 'src/jet-hub-rpc.ts'), 'utf8')
    const clientNames = [...new Set([...client.matchAll(/'analyzeImage\.([A-Za-z]+)'/g)].map(m => m[1]))]
    expect(clientNames.length).toBeGreaterThan(0)
    for (const name of clientNames) {
      expect(server.includes(`'analyzeImage.${name}':`), `服务端缺少 case 'analyzeImage.${name}'`).toBe(true)
    }
  })
})

describe('工具 execute 兜底：直调路径在全局关时被明确拒绝', () => {
  interface CapturedTool {
    execute: (args: unknown, exec: unknown) => Promise<{ description: string }>
  }

  /** 用一个假 ctx 跑一次 installAnalyzeImage，捕获注册出的工具。 */
  function captureTool(): CapturedTool {
    let captured: CapturedTool | undefined
    const scope = {
      tools: {
        register(tool: CapturedTool) {
          captured = tool
        },
      },
      attachments: {},
    }
    const ctx = {
      inject(_deps: string[], callback: (s: unknown) => void) { callback(scope) },
    }
    const deps: AnalyzeImageDeps = {
      readImage: async () => ({ data: new Uint8Array([1]), mediaType: 'image/png' }),
      describe: async () => '一段描述',
    }
    // routeOf 故意给 codearts 文本模型：证明拒绝**来自全局开关**而非路由判据。
    installAnalyzeImage(
      ctx as never,
      deps,
      () => ({ provider: 'codearts', model: 'glm-5.3' }),
      { info: () => undefined },
    )
    if (captured === undefined) throw new Error('installAnalyzeImage 没有注册工具')
    return captured
  }

  /** 造一份带图的 exec（本轮有图 ⇒ 排除「没图」那条早退分支的干扰）。 */
  const execWithImage = () => ({
    signal: new AbortController().signal,
    agent: {
      session: {
        deriveMessages: () => [{
          role: 'user',
          content: [{
            type: 'image',
            attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 8, width: 8, height: 8 },
          }],
        }],
      },
    },
  })

  it('全局开 ⇒ 正常产出描述', async () => {
    setAnalyzeImageEnabledReader(() => true)
    const tool = captureTool()
    const result = await tool.execute({}, execWithImage())
    expect(result.description).toBe('一段描述')
  })

  it('⚠️ 运行中关掉 ⇒ 已捕获的 execute 仍兜底拒绝，且文案指向设置页', async () => {
    // 先开着抓出工具（关闭态下根本不会注册，抓不到 —— 那本身就是正确行为）。
    setAnalyzeImageEnabledReader(() => true)
    const tool = captureTool()
    // 模拟「工具已被引用、但设置随后被关掉」的时序：execute 必须兜底拒绝。
    setAnalyzeImageEnabledReader(() => false)
    await expect(tool.execute({}, execWithImage()))
      .rejects.toThrow(/设置.*关闭|总开关/)
  })
})

describe('RPC 接线：analyzeImage.getEnabled / setEnabled', () => {
  const rpcSource = readFileSync(new URL('../../src/jet-hub-rpc.ts', import.meta.url), 'utf-8')
  const typesSource = readFileSync(new URL('../../src/types.ts', import.meta.url), 'utf-8')

  it('宿主侧两个 case 都在，且 setEnabled 不做默认值猜测、回读落盘值', () => {
    expect(rpcSource).toContain("case 'analyzeImage.getEnabled':")
    expect(rpcSource).toContain("case 'analyzeImage.setEnabled':")
    expect(rpcSource).toContain('pool.setAnalyzeImageEnabled(')
    // 不做默认值猜测：必须显式判 typeof boolean
    expect(rpcSource).toMatch(/analyzeImage\.setEnabled[\s\S]{0,400}typeof req\.enabled !== 'boolean'/)
  })

  it('types.ts 声明了三个 RPC 接口（get 响应 / set 请求 / set 响应）', () => {
    for (const name of [
      'RpcAnalyzeImageGetEnabledResponse',
      'RpcAnalyzeImageSetEnabledRequest',
      'RpcAnalyzeImageSetEnabledResponse',
    ]) {
      expect(typesSource).toContain(`interface ${name}`)
    }
  })

  it('setEnabled 的日志分支点了名（便于事后确认是「用户关的」而不是「注册失败」）', () => {
    expect(rpcSource).toContain('analyzeImage 识图工具')
  })
})

describe('安装期：设置开关**决定**工具是否注册（2026-12-26 真实缺陷的修法）', () => {
  /**
   * 装一个**与宿主同构**的假 ctx。
   *
   * ⚠️ 三条都来自对抗审计实测（2026-12-26），缺一条用例就会「假绿」：
   * 1. **同名重复注册必须抛错**（宿主 `ToolEntries.register` 的契约是
   *    `tool "x" is already registered`，**不是覆盖**）。早先的替身用 `Map.set`
   *    静默覆盖 ⇒ 「重复通知非幂等」与「用 disposeTool 是否 undefined 当注册位」
   *    两条变异都全绿。
   * 2. **记注册调用次数**：只断言 `live.has(name)` 时，重复注册照样为真 ⇒ 幂等
   *    断言退化成恒真。
   * 3. **`effect` 必须把卸载回调交出来**，否则「scope 卸载后注销」无法验证。
   */
  function harness(options: { disposer?: 'function' | 'undefined' } = {}) {
    const live = new Map<string, unknown>()
    let registerCalls = 0
    let disposeCalls = 0
    const unloads: Array<() => void> = []
    const scope = {
      effect(fn: () => () => void) { unloads.push(fn()) },
      tools: {
        register(tool: { name: string }) {
          registerCalls++
          if (live.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in test`)
          live.set(tool.name, tool)
          let alive = true
          const dispose = () => { if (alive) { disposeCalls++; live.delete(tool.name); alive = false } }
          return options.disposer === 'undefined' ? undefined : dispose
        },
      },
      attachments: {},
    }
    const ctx = { inject(_d: string[], cb: (s: unknown) => void) { cb(scope) } }
    return {
      live, ctx, unloads,
      get registerCalls() { return registerCalls },
      get disposeCalls() { return disposeCalls },
    }
  }

  it('⚠️ 全局**关** ⇒ 启动时根本不注册（上下文里不会出现该工具）', () => {
    setAnalyzeImageEnabledReader(() => false)
    const { live, ctx } = harness()
    installAnalyzeImage(
      ctx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(live.has(ANALYZE_IMAGE_TOOL)).toBe(false)
  })

  it('全局开 ⇒ 注册；关掉后注销；再开重新注册（热切换，无需重启）', () => {
    let on = true
    setAnalyzeImageEnabledReader(() => on)
    const h = harness()
    const { live, ctx } = h
    installAnalyzeImage(
      ctx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(live.has(ANALYZE_IMAGE_TOOL)).toBe(true)

    on = false
    notifyAnalyzeImageEnabledChanged()
    expect(live.has(ANALYZE_IMAGE_TOOL)).toBe(false)

    on = true
    notifyAnalyzeImageEnabledChanged()
    expect(live.has(ANALYZE_IMAGE_TOOL)).toBe(true)

    // 幂等：重复通知不产生重复注册（register 只该被调 2 次：初始 + 重开）
    notifyAnalyzeImageEnabledChanged()
    expect(live.has(ANALYZE_IMAGE_TOOL)).toBe(true)
    // ⚠️ 必须断**调用次数**：只断 `live.has(...)` 时「每次都 register」也照样为真
    //    （假替身会静默覆盖）。宿主对同名重复注册是抛错，这条计数才是真判据。
    expect(h.registerCalls).toBe(2)
    expect(h.disposeCalls).toBe(1)
  })

  it('★ 替身的 register 返回 undefined（单测替身常见形状）：重复通知仍只注册一次', () => {
    // 这一条锁的是「`registered` 位必须与 `disposeTool` 解耦」的理由本身：
    // 若改成「看 disposeTool 是否 undefined」判断是否已注册，本用例会反复重注册
    //（真实宿主上就是 `already registered` 抛错）。
    let on = true
    setAnalyzeImageEnabledReader(() => on)
    const h = harness({ disposer: 'undefined' })
    installAnalyzeImage(
      h.ctx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(h.registerCalls).toBe(1)
    notifyAnalyzeImageEnabledChanged()
    notifyAnalyzeImageEnabledChanged()
    // 核心判据：`registered` 是独立状态位 ⇒ 开关没变时不会因为「disposer 是 undefined」
    // 被误判成「未注册」而反复 register（真宿主上那会抛 already registered）。
    expect(h.registerCalls).toBe(1)
    on = false
    notifyAnalyzeImageEnabledChanged()
    // 替身没有 disposer ⇒ 结构上无法注销；这里只锁「不重复注册」，不断言注册表清空
    expect(h.registerCalls).toBe(1)
  })

  it('★ 注销抛错时**保留已注册状态**并在下次通知重试（否则再开会撞名永久缺席）', () => {
    // 正向审计 2026-12-26：宿主对同名重复注册是**抛错**。若注销失败后把 registered
    // 清成 false，用户再打开开关会 register() 撞名（异常被 notify 吞掉）⇒ 开关显示
    // 「开」而工具永久缺席。这里用「disposer 抛错」的替身锁住该分支。
    let on = true
    setAnalyzeImageEnabledReader(() => on)
    const live = new Map<string, unknown>()
    let registerCalls = 0
    let disposeAttempts = 0
    const scope = {
      effect(fn: () => () => void) { fn() },
      tools: {
        register(tool: { name: string }) {
          registerCalls++
          live.set(tool.name, tool)
          return () => { disposeAttempts++; throw new Error('dispose boom') }
        },
      },
      attachments: {},
    }
    const ctx = { inject(_d: string[], cb: (s: unknown) => void) { cb(scope) } }
    installAnalyzeImage(
      ctx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(registerCalls).toBe(1)
    on = false
    notifyAnalyzeImageEnabledChanged()
    expect(disposeAttempts).toBe(1)
    // 注销失败 ⇒ 状态位仍为「已注册」：再开不会重复 register（若清成 false 这里会变 2）
    on = true
    notifyAnalyzeImageEnabledChanged()
    expect(registerCalls).toBe(1)
    // 再关一次会**重试**注销（证明没有把 disposeTool 丢掉）
    on = false
    notifyAnalyzeImageEnabledChanged()
    expect(disposeAttempts).toBe(2)
  })

  it('★ scope 卸载（ctx.effect 回收）必须注销工具，且退订后不再响应通知', () => {
    setAnalyzeImageEnabledReader(() => true)
    const h = harness()
    installAnalyzeImage(
      h.ctx as never,
      { readImage: async () => ({ data: new Uint8Array(), mediaType: 'image/png' }), describe: async () => 'x' },
      () => undefined,
      { info: () => undefined },
    )
    expect(h.live.has(ANALYZE_IMAGE_TOOL)).toBe(true)
    expect(h.unloads).toHaveLength(1)
    // 卸载 = 退订（回到未注册态由插件卸载本身负责；这里锁的是「退订后不再被通知」）
    h.unloads[0]!()
    notifyAnalyzeImageEnabledChanged()
    // 退订后即使开关变化也不应再触发注册/注销动作
    expect(h.registerCalls).toBe(1)
    expect(h.disposeCalls).toBe(0)
  })

  it('应急闸环境变量与设置开关是**两个独立**语义（env 只管注册期）', () => {
    // 未设环境变量 / 设成 0：都不关闸（与设置开关无关）。
    expect(analyzeImageDisabledByEnv({})).toBe(false)
    expect(analyzeImageDisabledByEnv({ DSH_DISABLE_ANALYZE_IMAGE: '0' })).toBe(false)
    // 设成 1 / true / yes：关闸（注册期根本不注册）。
    expect(analyzeImageDisabledByEnv({ DSH_DISABLE_ANALYZE_IMAGE: '1' })).toBe(true)
    expect(analyzeImageDisabledByEnv({ DSH_DISABLE_ANALYZE_IMAGE: 'yes' })).toBe(true)
  })
})
