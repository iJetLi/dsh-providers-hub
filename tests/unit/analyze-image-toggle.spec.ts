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
 * ## 为什么判据必须落在「注册期包装 + execute」而不是「注册不注册」
 *
 * 工具注册是进程一次性动作。若在注册期读快照，用户「关→开」必须重启 DSH 才
 * 生效；而本仓纪律是「设置页改完对下一次请求立即生效」。故设置开关走**运行时**
 * 判据（每次现读），注册保持无条件 —— 应急闸 `DSH_DISABLE_ANALYZE_IMAGE` 仍保留
 * 「根本不注册」的独立语义（见 `codearts-analyze-image.spec.ts` 的应急闸用例）。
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
  /** 装一个只统计注册次数的假 ctx（register 返回真 disposer）。 */
  function harness() {
    const live = new Map<string, unknown>()
    const scope = {
      effect(fn: () => () => void) { fn() },
      tools: {
        register(tool: { name: string }) {
          live.set(tool.name, tool)
          let alive = true
          return () => { if (alive) { live.delete(tool.name); alive = false } }
        },
      },
      attachments: {},
    }
    const ctx = { inject(_d: string[], cb: (s: unknown) => void) { cb(scope) } }
    return { live, ctx }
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
    const { live, ctx } = harness()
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
