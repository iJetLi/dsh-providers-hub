/**
 * buddy 账号守护的客户端行为级守卫：
 * - 纯逻辑（`buddy-guard-ui.js`）：视图归一化 / 间隔输入校验 / 摘要与倒计时文案；
 * - 真实渲染 `BuddyGuardPanel`：RPC 读写、成功以后端返回的视图为准、失败可见、解锁有确认且只调解锁 RPC；
 * - 接线：`AccountCard` 的「可轮换」勾选仅 buddy 传入；账号启停被拒时提示走归一化后的 probeNotice（不是裸字符串）。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as ui from '../../plugin-src/client/buddy-guard-ui.js'

interface El {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: readonly unknown[]
}
type EffectSlot = { deps: readonly unknown[] | undefined; cleanup?: unknown; fn: () => unknown }

let slots: unknown[] = []
let cursor = 0
let pending: number[] = []
let dirty = false

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true
  if (prev.length !== next.length) return true
  return next.some((dep, i) => !Object.is(dep, prev[i]))
}
function useMemoImpl<T>(fn: () => T, deps: readonly unknown[] | undefined): T {
  const i = cursor++
  const prev = slots[i] as { value: T; deps: readonly unknown[] | undefined } | undefined
  if (prev !== undefined && !depsChanged(prev.deps, deps)) return prev.value
  const value = fn()
  slots[i] = { value, deps }
  return value
}

const reactStub = {
  useState(initial: unknown): [unknown, (next: unknown) => void] {
    const i = cursor++
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[i], (next: unknown) => {
      const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[i]) : next
      if (!Object.is(value, slots[i])) { slots[i] = value; dirty = true }
    }]
  },
  useRef(initial: unknown) {
    const i = cursor++
    if (!(i in slots)) slots[i] = { current: initial }
    return slots[i] as { current: unknown }
  },
  useMemo: useMemoImpl,
  useCallback<T>(fn: T, deps: readonly unknown[] | undefined): T { return useMemoImpl(() => fn, deps) },
  useEffect(fn: () => unknown, deps?: readonly unknown[]) {
    const i = cursor++
    const prev = slots[i] as EffectSlot | undefined
    if (prev !== undefined && !depsChanged(prev.deps, deps)) return
    slots[i] = { deps, cleanup: prev?.cleanup, fn }
    pending.push(i)
  },
  useLayoutEffect(fn: () => unknown, deps?: readonly unknown[]) { reactStub.useEffect(fn, deps) },
  createElement(type: unknown, props: unknown, ...children: unknown[]): El {
    return { type, props: (props ?? {}) as Record<string, unknown>, children: children.flat(Infinity) }
  },
  Fragment: 'Fragment',
  StrictMode: 'StrictMode',
}
vi.mock('react', () => reactStub)
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && 'children' in (node as El)) return textOf((node as El).children)
  return ''
}
function findAll(node: unknown, predicate: (el: El) => boolean, out: El[] = []): El[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const c of node) findAll(c, predicate, out); return out }
  const el = node as El
  if (el.props !== undefined && predicate(el)) out.push(el)
  if (Array.isArray(el.children)) for (const c of el.children) findAll(c, predicate, out)
  return out
}

let hub: typeof import('../../plugin-src/client/jet-hub.js')
beforeAll(async () => { hub = await import('../../plugin-src/client/jet-hub.js') })

const origSetInterval = globalThis.setInterval
afterEach(() => {
  ;(globalThis as unknown as { setInterval: unknown }).setInterval = origSetInterval
})

/** 真实渲染一个组件：跑 hooks/effects，直到没有新的 state 写入。 */
async function renderLoop(Component: (props: Record<string, unknown>) => El, props: Record<string, unknown>): Promise<El> {
  cursor = 0; pending = []; dirty = false
  let tree: El | undefined
  for (let round = 0; round < 30; round += 1) {
    cursor = 0; pending = []; dirty = false
    tree = Component(props)
    const run = [...pending]; pending = []
    for (const i of run) {
      const slot = slots[i] as EffectSlot
      if (typeof slot.cleanup === 'function') (slot.cleanup as () => void)()
      slot.cleanup = slot.fn()
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!dirty) break
  }
  return tree!
}
/** 首次挂载：清空 hook 槽位。 */
async function mount(Component: (props: Record<string, unknown>) => El, props: Record<string, unknown>): Promise<El> {
  slots = []
  return renderLoop(Component, props)
}
/** 更新渲染：保留 hook 槽位（state / ref / effects 延续）。 */
const update = renderLoop

const baseView = {
  mode: 'off', gapMs: 60_000, rotatable: [], manualHold: [], riskLock: null, pending: null, lastAutoEnableAtMs: null, lastDisableAtMs: null,
}
const rpcReturning = (views: unknown[] | ((method: string, payload: unknown) => unknown)) => {
  const calls: Array<{ method: string; payload: unknown }> = []
  const rpc = async (method: string, payload: unknown) => {
    calls.push({ method, payload })
    if (typeof views === 'function') return views(method, payload)
    const next = views.length > 1 ? views.shift() : views[0]
    return next
  }
  return { rpc, calls }
}

describe('buddy-guard-ui 纯逻辑', () => {
  it('normalizeBuddyGuardView：缺字段/未知模式/非对象一律 null（不当成「关闭」）', () => {
    expect(ui.normalizeBuddyGuardView(undefined)).toBeNull()
    expect(ui.normalizeBuddyGuardView({})).toBeNull()
    expect(ui.normalizeBuddyGuardView({ guard: { mode: 'turbo', gapMs: 60000 } })).toBeNull()
    expect(ui.normalizeBuddyGuardView({ guard: { mode: 'off' } })).toBeNull()
    expect(ui.normalizeBuddyGuardView({ guard: { mode: 'off', gapMs: 0 } })).toBeNull()
    const view = ui.normalizeBuddyGuardView({ guard: { ...baseView, mode: 'conservative', riskLock: { atMs: 123, reason: '6004 限流', accountId: 'a' }, pending: { atMs: 456, targetCount: 1 } } })
    expect(view).toMatchObject({ mode: 'conservative', gapMs: 60_000, riskLock: { atMs: 123, reason: '6004 限流', accountId: 'a' }, pending: { atMs: 456, targetCount: 1 } })
  })

  it('间隔输入：只接受 1–600 的整数秒；非法给可读原因，不静默钳制', () => {
    expect(ui.parseGapSecondsInput('60')).toEqual({ gapMs: 60_000, seconds: 60 })
    expect(ui.parseGapSecondsInput(' 1 ')).toEqual({ gapMs: 1_000, seconds: 1 })
    expect(ui.parseGapSecondsInput('600')).toEqual({ gapMs: 600_000, seconds: 600 })
    for (const bad of ['601', '-5', '1.5', '1e2', 'abc', '', '60s']) {
      expect(ui.parseGapSecondsInput(bad).error, bad).toMatch(/1–600 秒之间的整数/)
    }
    expect(ui.parseGapSecondsInput('0').error).toMatch(/1–600 秒之间的整数/)
    expect(ui.gapMsToSeconds(60_000)).toBe(60)
    expect(ui.gapMsToSeconds(undefined)).toBe(60)
  })

  it('摘要行与倒计时：锁定时显示原因并提示手动解锁；pending 显示剩余秒数；无可轮换账号给提示', () => {
    const lock = { atMs: 1, reason: '6004 频率限制（HTTP 400）', accountId: 'a', model: 'hy4.1-flash' }
    const locked = ui.normalizeBuddyGuardView({ guard: { ...baseView, mode: 'passion', riskLock: lock } })!
    const lines = ui.buddyGuardSummaryLines(locked, 1000)
    expect(lines[0]).toBe('激情模式 · 最多同时启用 2 个账号')
    expect(lines[1]).toMatch(/风控锁定/)
    expect(lines[1]).toMatch(/6004 频率限制/)
    expect(lines[1]).toMatch(/解锁不会自动启用/)
    expect(ui.buddyGuardLockText(lock)).toContain('账号 a · 模型 hy4.1-flash')
    const waiting = ui.normalizeBuddyGuardView({ guard: { ...baseView, mode: 'conservative', pending: { atMs: 60_500, targetCount: 1 } } })!
    expect(ui.buddyGuardSummaryLines(waiting, 1000).join('\n')).toMatch(/60s 后自动启用下一个「可轮换」账号/)
    expect(ui.buddyGuardPendingSeconds(waiting.pending, 60_500)).toBe(0)
    expect(ui.buddyGuardPendingSeconds(waiting.pending, 2_000)).toBe(59)
    expect(ui.buddyGuardModeOption('passion').label).toBe('激情模式')
    expect(ui.buddyGuardRotatableTitle(true)).toMatch(/可按面板顺序自动启用/)
    expect(ui.buddyGuardRotatableTitle(false)).toMatch(/永远不会自动启用/)
    expect(ui.buddyGuardActionError('切换守护模式', new Error('磁盘只读'))).toBe('切换守护模式失败：磁盘只读')
    expect(ui.buddyGuardActionError('切换守护模式', undefined)).toBe('切换守护模式失败：未知错误')
  })
})

describe('BuddyGuardPanel 真实渲染', () => {
  const Panel = () => hub.__buddyGuardPanelForTest as unknown as (p: Record<string, unknown>) => El

  it('加载后显示模式/间隔；三种模式按钮带当前态 aria-pressed；切换调用 setMode 并以返回视图更新', async () => {
    const { rpc, calls } = rpcReturning([
      { guard: { ...baseView } },
      { guard: { ...baseView, mode: 'conservative' } },
    ])
    let tree = await mount(Panel(), { rpcCall: rpc, onGuardChanged: () => {} })
    expect(calls.map((c) => c.method)).toEqual(['buddyGuard.get'])
    const buttons = findAll(tree, (el) => typeof el.props['data-guard-mode'] === 'string')
    expect(buttons.map((b) => b.props['data-guard-mode'])).toEqual(['off', 'conservative', 'passion'])
    expect(buttons[0]!.props['aria-pressed']).toBe('true')
    expect(textOf(buttons[0])).toBe('关闭守护')
    expect(findAll(tree, (el) => el.type === 'input')[0]!.props.value).toBe('60')
    // 点「保守模式」
    ;(buttons[1]!.props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = await update(Panel(), { rpcCall: rpc, onGuardChanged: () => {} })
    expect(calls[1]).toEqual({ method: 'buddyGuard.setMode', payload: { mode: 'conservative' } })
    const after = findAll(tree, (el) => typeof el.props['data-guard-mode'] === 'string')
    expect(after[1]!.props['aria-pressed']).toBe('true')
    expect(textOf(tree)).toMatch(/已切换为保守模式/)
  })

  it('切换到当前模式不重复发请求；间隔非法在本地拒绝并显示原因、不发 RPC；合法则调用 setGapMs 毫秒值', async () => {
    const { rpc, calls } = rpcReturning([
      { guard: { ...baseView, mode: 'conservative', gapMs: 60_000 } },
      { guard: { ...baseView, mode: 'conservative', gapMs: 30_000 } },
    ])
    let tree = await mount(Panel(), { rpcCall: rpc })
    const btn = findAll(tree, (el) => el.props['data-guard-mode'] === 'conservative')[0]!
    ;(btn.props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls.filter((c) => c.method === 'buddyGuard.setMode')).toHaveLength(0)
    // 非法间隔：编辑输入框本身不发请求；点「保存间隔」时在本地拒绝并显示原因，不发 RPC。
    const input = () => findAll(tree, (el) => el.type === 'input')[0]!
    const saveBtn = () => findAll(tree, (el) => el.type === 'button' && textOf(el) === '保存间隔')[0]!
    ;(input().props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '601' } })
    tree = await update(Panel(), { rpcCall: rpc })
    ;(saveBtn().props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = await update(Panel(), { rpcCall: rpc })
    expect(textOf(tree)).toMatch(/轮换间隔必须是 1–600 秒之间的整数/)
    expect(calls.filter((c) => c.method === 'buddyGuard.setGapMs')).toHaveLength(0)
    // 合法：30 秒 → 30000ms
    ;(input().props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '30' } })
    tree = await update(Panel(), { rpcCall: rpc })
    ;(saveBtn().props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = await update(Panel(), { rpcCall: rpc })
    expect(calls.find((c) => c.method === 'buddyGuard.setGapMs')).toEqual({ method: 'buddyGuard.setGapMs', payload: { gapMs: 30_000 } })
    expect(textOf(tree)).toMatch(/已保存轮换间隔：30 秒/)
    expect(findAll(tree, (el) => el.type === 'input')[0]!.props.value).toBe('30')
  })

  it('RPC 拒绝时显示用户可见错误且不假装已切换（不做乐观更新）', async () => {
    const rpc = async (method: string) => {
      if (method === 'buddyGuard.get') return { guard: { ...baseView } }
      throw new Error('磁盘只读，无法保存守护模式')
    }
    let tree = await mount(Panel(), { rpcCall: rpc })
    const btn = findAll(tree, (el) => el.props['data-guard-mode'] === 'passion')[0]!
    ;(btn.props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = await update(Panel(), { rpcCall: rpc })
    expect(textOf(tree)).toContain('切换守护模式失败：磁盘只读，无法保存守护模式')
    expect(findAll(tree, (el) => el.props['data-guard-mode'] === 'off')[0]!.props['aria-pressed']).toBe('true')
  })

  it('锁定态：红色横幅含原因；「解除风控锁定」必须先确认，取消不发 RPC；确认只调 unlockRisk 且不调用 setMode/setRotatable', async () => {
    const locked = { ...baseView, mode: 'passion', riskLock: { atMs: 1, reason: '6004 限流/频率控制（HTTP 429）', accountId: 'a', model: 'hy4.1-flash' } }
    const { rpc, calls } = rpcReturning([{ guard: locked }, { guard: { ...locked, riskLock: null } }])
    const originalConfirm = (globalThis as { confirm?: unknown }).confirm
    try {
      ;(globalThis as { confirm?: unknown }).confirm = () => false
      let tree = await mount(Panel(), { rpcCall: rpc })
      expect(textOf(tree)).toMatch(/风控锁定：6004 限流\/频率控制（HTTP 429）/)
      expect(findAll(tree, (el) => el.props['data-locked'] === 'true')).toHaveLength(1)
      const unlockButton = () => findAll(tree, (el) => el.type === 'button' && textOf(el) === '解除风控锁定')[0]!
      ;(unlockButton().props.onClick as () => void)()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(calls.map((c) => c.method)).toEqual(['buddyGuard.get'])
      // 确认后只调 unlockRisk
      ;(globalThis as { confirm?: unknown }).confirm = () => true
      ;(unlockButton().props.onClick as () => void)()
      await new Promise((resolve) => setTimeout(resolve, 0))
      tree = await update(Panel(), { rpcCall: rpc })
      expect(calls.map((c) => c.method)).toEqual(['buddyGuard.get', 'buddyGuard.unlockRisk'])
      expect(textOf(tree)).toMatch(/已解除风控锁定；所有账号保持停用/)
      expect(findAll(tree, (el) => el.type === 'button' && textOf(el) === '解除风控锁定')).toHaveLength(0)
    } finally {
      ;(globalThis as { confirm?: unknown }).confirm = originalConfirm
    }
  })

  it('读取失败显示错误与「重试读取」，重试成功后显示面板', async () => {
    let fail = true
    const rpc = async () => {
      if (fail) throw new Error('连接已断开')
      return { guard: { ...baseView } }
    }
    let tree = await mount(Panel(), { rpcCall: rpc })
    expect(textOf(tree)).toContain('读取 buddy 账号守护状态失败：连接已断开')
    const retry = findAll(tree, (el) => el.type === 'button' && textOf(el) === '重试读取')[0]!
    fail = false
    ;(retry.props.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = await update(Panel(), { rpcCall: rpc })
    expect(findAll(tree, (el) => typeof el.props['data-guard-mode'] === 'string')).toHaveLength(3)
  })

  it('有待执行补位时显示倒计时与目标数', async () => {
    const future = Date.now() + 45_000
    const rpc = async () => ({ guard: { ...baseView, mode: 'passion', pending: { atMs: future, targetCount: 2, modelId: 'hy4.1-flash' } } })
    ;(globalThis as unknown as { setInterval: unknown }).setInterval = () => 0
    const tree = await mount(Panel(), { rpcCall: rpc })
    expect(textOf(tree)).toMatch(/45s 后自动启用下一个「可轮换」账号（目标同时启用 2 个）/)
    expect(textOf(tree)).toMatch(/自动启用倒计时：\d+s/)
  })

  it('外部错误（可轮换保存失败 / 启停被拒）在面板内可见', async () => {
    const rpc = async () => ({ guard: { ...baseView, mode: 'conservative' } })
    const tree = await mount(Panel(), { rpcCall: rpc, externalError: '启用账号失败：保守模式最多同时启用 1 个 buddy 账号' })
    expect(textOf(tree)).toContain('启用账号失败：保守模式最多同时启用 1 个 buddy 账号')
  })
})

describe('AccountCard 的「可轮换」勾选（仅 buddy 传入才渲染）', () => {
  const Card = () => hub.__accountCardForTest as unknown as (p: Record<string, unknown>) => El
  const baseAccount = { id: 'b1', provider: 'buddy', nickname: 'buddy-1', enabled: true, credentialRef: 'REF_1', createdAt: 1, refreshable: true }
  const baseProps = (account: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    account, provider: 'buddy', index: 0, order: [account.id], credits: undefined, creditsLoading: false, showCredits: false,
    windowDays: 15, onToggle: () => {}, onDelete: () => {}, onRetest: () => {}, onReset: () => {},
    ...extra,
  })

  it('已勾选 ⇒ checkbox checked；点击触发 onToggleRotatable(accountId, 取反)', async () => {
    const seen: unknown[] = []
    const tree = await mount(Card(), baseProps({ ...baseAccount, rotatable: true }, { onToggleRotatable: (id: string, next: boolean) => seen.push([id, next]) }))
    const box = findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox')[0]!
    expect(box.props.checked).toBe(true)
    ;(box.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } })
    expect(seen).toEqual([['b1', false]])
    const label = findAll(tree, (el) => el.props.className === 'dim-jh-buddyRotatable')[0]!
    expect(label.props['data-checked']).toBe('true')
    expect(textOf(label)).toBe('可轮换')
  })

  it('未标可轮换 ⇒ 未勾选，点击回调传 true；未传 onToggleRotatable（非 buddy 卡片）⇒ 不渲染勾选框', async () => {
    const seen: unknown[] = []
    let tree = await mount(Card(), baseProps({ ...baseAccount }, { onToggleRotatable: (id: string, next: boolean) => seen.push([id, next]) }))
    let box = findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox')[0]!
    expect(box.props.checked).toBe(false)
    ;(box.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } })
    expect(seen).toEqual([['b1', true]])
    tree = await update(Card(), baseProps({ ...baseAccount }))
    expect(findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox')).toHaveLength(0)
    expect(findAll(tree, (el) => el.props.className === 'dim-jh-buddyRotatable')).toHaveLength(0)
  })

  it('锁定状态在勾选 tooltip 里有说明', async () => {
    const tree = await mount(Card(), baseProps({ ...baseAccount, rotatable: false }, { buddyGuardRiskLocked: true, onToggleRotatable: () => {} }))
    const label = findAll(tree, (el) => el.props.className === 'dim-jh-buddyRotatable')[0]!
    expect(String(label.props.title)).toMatch(/当前渠道处于风控锁定/)
  })
})
