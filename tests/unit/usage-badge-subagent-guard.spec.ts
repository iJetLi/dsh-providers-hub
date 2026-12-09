/**
 * 用量徽标的 `resolveDirectory` 必须在 **addressed subagent 会话**下避开
 * `directory.load()`（真机事故 2026-12：进入 subagent 会话即刷
 * `[jet-hub usage] 目录 load() 失败：Error: model selection is unavailable for
 * addressed subagent sessions`）。
 *
 * ## 根因
 *
 * DSH 的 `ModelDirectory.assertAvailable()`（`dsh-client-ui-model-selection` 的
 * `directory.ts`）在 `sessions.subagentAddress(sessionId) !== undefined`（addressed
 * subagent）时**恒抛** `model selection is unavailable for addressed subagent
 * sessions`，而 `load()` / `select()` 第一行都会调它。官方在 `conversation.input.model`
 * 位置先用 `available = subagentAddress(sessionId) === undefined` 守卫；本插件漏了这条，
 * `resolveDirectory()` **无条件** `load: () => directory.load()` ⇒ `usage-badge.js` 的
 * `tryResolve` 拿到 load 后调用必 reject ⇒ 每次渲染刷一条 warn。
 *
 * ## 判据为什么是**行为级**
 *
 * 本文件真 import `index.js`、用 mock 的 `ctx` + mock 的 `modelDirectories` /
 * `sessions` 真跑 `apply()`，驱动 `conversation.input.right` 的 `inject` 回调，
 * 再**直接调用** `resolveDirectory()` —— 断言 `directory.load` 被/不被调用、
 * 以及是否产生 `console.warn`。字符串断言挡不住「守卫把功能全关了」这种新 bug。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

// 与 index-entry-wiring.spec.ts 同款：index.js 依赖链 import 了 react（宿主 external）。
vi.mock('react', () => ({
  createElement: () => null,
  Component: class {},
  Fragment: 'Fragment',
  StrictMode: 'StrictMode',
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useRef: (v) => ({ current: v }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}))

vi.mock('../../plugin-src/client/panel-entry.js', () => ({
  registerJetHubPanelEntries: () => {},
}))

vi.mock('../../plugin-src/client/settings-card.js', () => ({
  JetHubPanelEntryCard: function JetHubPanelEntryCard() { return null },
}))

vi.mock('../../plugin-src/client/usage-badge.js', () => ({
  UsageBadge: function UsageBadge() { return null },
}))

vi.mock('../../plugin-src/client/jet-hub-styles.js', () => ({
  installJetHubStyles: () => () => {},
}))

vi.mock('../../plugin-src/client/jet-hub.js', () => ({
  JET_HUB_RPC_CHANNEL: 'jet-hub',
  providerLabel: () => 'x',
  JetHubPage: function JetHubPage() { return null },
}))

vi.mock('../../plugin-src/client/zcode-carrier.js', () => ({
  startCarrierContribution: () => () => {},
}))

vi.mock('../../plugin-src/management-rpc.mjs', () => ({
  callManagementRpc: async () => ({ ok: true }),
  unwrapRpcResult: (raw) => raw,
}))

const { apply } = await import('../../plugin-src/client/index.js')

/**
 * 造一个最小 `ctx`。`sessions.subagentAddress` 的返回值由用例控制：
 * 传地址对象 = addressed subagent；传 undefined = 普通会话；传 null = 无 sessions 服务。
 */
function makeCtx({ subagentAddressMode, loadImpl }) {
  /** 目录实例：`load` 是 spy，`store` 有个可辨认的标记对象。 */
  const store = { current: null, status: 'idle' }
  const directoryLoad = vi.fn(loadImpl)
  const directoryFor = vi.fn(() => ({ store, load: directoryLoad }))

  const injections = []
  const specs = []
  const ctx = {
    connection: { send: async () => ({}) },
    effect(callback) {
      const stop = callback()
      return typeof stop === 'function' ? stop : () => {}
    },
    inject(deps, callback) {
      const stop = callback({})
      return typeof stop === 'function' ? stop : () => {}
    },
    modelDirectories: { directoryFor },
    slots: {
      inject(slot, callback) {
        injections.push({ slot, callback })
        return () => {}
      },
      // 宿主签名为 `register(spec, Component)`：spec 上带着 `inject(sessionId)`
      // 回调，由宿主渲染时求值 ⇒ 这里把 spec 记下来供用例驱动。
      register(spec) {
        specs.push(spec)
        return () => {}
      },
    },
  }
  if (subagentAddressMode === 'subagent') {
    ctx.sessions = { subagentAddress: () => ({ kind: 'address', id: 'a-1' }) }
  } else if (subagentAddressMode === 'normal') {
    ctx.sessions = { subagentAddress: () => undefined }
  }
  // 'missing' 模式：ctx.sessions 完全不存在（其它宿主 / 测试环境）

  return { ctx, injections, specs, directoryFor, directoryLoad, store }
}

/** 跑 apply()，取到 `conversation.input.right` 槽 spec 并求值它的 inject 回调。 */
function resolveProps(harness, sessionId = 's-1') {
  apply(harness.ctx)
  // slots.inject 注册时**不立即**求值：宿主只在渲染该槽位时才调用 callback()
  // ⇒ 先驱动一次注入回调（它内部调 register，spec 落到 specs 里）。
  for (const { slot, callback } of harness.injections) {
    if (slot === 'conversation.input.right') callback()
  }
  const spec = harness.specs.find((s) => s?.name === 'conversation.input.right')
  expect(spec, 'conversation.input.right 槽未被 register').toBeTruthy()
  return spec.inject(sessionId)
}

/** 收集 console.warn 文本。 */
function captureWarn() {
  const calls = []
  const spy = vi.spyOn(console, 'warn').mockImplementation((...args) => {
    calls.push(args.map((a) => String(a)).join(' '))
  })
  return { calls, spy }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('用量徽标 resolveDirectory：addressed subagent 契约守卫', () => {
  it('★★ subagent 会话：绝不调用 directory.load，且无 console.warn', async () => {
    const harness = makeCtx({ subagentAddressMode: 'subagent', loadImpl: async () => {} })
    const props = resolveProps(harness)
    const { calls, spy } = captureWarn()

    const resolved = props.resolveDirectory()

    // directoryFor 不应被求值（惰性 getter 在 subagent 也会踩 remote.session）
    expect(harness.directoryFor, 'subagent 会话不应调用 directoryFor').not.toHaveBeenCalled()
    // 占位对象的 store 必须是 undefined（usage-badge 据此走「不渲染」分支）
    expect(resolved.store).toBeUndefined()
    // load 是合法函数但绝不能碰 directory.load
    expect(typeof resolved.load).toBe('function')
    await resolved.load()
    expect(harness.directoryLoad, 'subagent 会话绝不能调用 directory.load').not.toHaveBeenCalled()

    spy.mockRestore()
    expect(calls, `subagent 会话不应产生 warn：${calls.join(' | ')}`).toHaveLength(0)
  })

  it('★★ 普通会话：必须调用 load（守卫不得把功能全关了）', async () => {
    const harness = makeCtx({ subagentAddressMode: 'normal', loadImpl: async () => {} })
    const props = resolveProps(harness)

    const resolved = props.resolveDirectory()

    expect(harness.directoryFor, '普通会话必须求值 directoryFor').toHaveBeenCalledTimes(1)
    expect(resolved.store, '普通会话必须交出真实 store').toBe(harness.store)
    expect(typeof resolved.load).toBe('function')
    await resolved.load()
    expect(harness.directoryLoad, '普通会话必须真正加载目录').toHaveBeenCalledTimes(1)
  })

  it('防御式：ctx.sessions 缺失时按可用处理（走 directoryFor，不禁用徽标）', async () => {
    const harness = makeCtx({ subagentAddressMode: 'missing', loadImpl: async () => {} })
    const props = resolveProps(harness)

    const resolved = props.resolveDirectory()

    expect(harness.directoryFor, '拿不到 sessions 时应按可用处理').toHaveBeenCalledTimes(1)
    expect(resolved.store).toBe(harness.store)
    await resolved.load()
    expect(harness.directoryLoad).toHaveBeenCalledTimes(1)
  })
})
