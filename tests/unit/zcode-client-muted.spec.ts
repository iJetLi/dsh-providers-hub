/**
 * ZCode「有 note 的空额度」的**客户端行为级守卫**（PR #286 双审 F5 / F7）：
 *
 * - `CreditBalanceRow`：zcode + balance:null + 无 error + zcodeQuotaNote ⇒
 *   `data-tone="muted"`、文案=note、标签「额度」；error 有值 ⇒ warn + error
 *   （note 不得抢文案）；非 zcode 不因 note 变 muted。
 * - `AccountCard`：把 `credits?.extra?.zcodeQuotaNote` 透传给 CreditBalanceRow。
 * - `UsageBadgeActive`：真实渲染（替身 React 跑 hooks/effects）后，逐账号行的
 *   `data-tone` 与文案/tooltip 符合 muted/warn 规则。
 * - CSS：`.dim-jh-badgeValue[data-tone="muted"]` 规则存在。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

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
    const set = (next: unknown) => {
      const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[i]) : next
      if (!Object.is(value, slots[i])) {
        slots[i] = value
        dirty = true
      }
    }
    return [slots[i], set]
  },
  useRef(initial: unknown) {
    const i = cursor++
    if (!(i in slots)) slots[i] = { current: initial }
    return slots[i] as { current: unknown }
  },
  useMemo: useMemoImpl,
  useCallback<T>(fn: T, deps: readonly unknown[] | undefined): T {
    return useMemoImpl(() => fn, deps)
  },
  useEffect(fn: () => unknown, deps?: readonly unknown[]) {
    const i = cursor++
    const prev = slots[i] as EffectSlot | undefined
    if (prev !== undefined && !depsChanged(prev.deps, deps)) return
    slots[i] = { deps, cleanup: prev?.cleanup, fn }
    pending.push(i)
  },
  useLayoutEffect(fn: () => unknown, deps?: readonly unknown[]) {
    reactStub.useEffect(fn, deps)
  },
  createElement(type: unknown, props: unknown, ...children: unknown[]): El {
    return {
      type,
      props: (props ?? {}) as Record<string, unknown>,
      children: children.flat(Infinity),
    }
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
  if (typeof node === 'object' && 'children' in (node as El)) {
    return textOf((node as El).children)
  }
  return ''
}

function findAll(node: unknown, predicate: (el: El) => boolean, out: El[] = []): El[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  const el = node as El
  if (el.props !== undefined && predicate(el)) out.push(el)
  if (Array.isArray(el.children)) for (const child of el.children) findAll(child, predicate, out)
  return out
}

const here = dirname(fileURLToPath(import.meta.url))
const readSource = (rel: string) => readFileSync(resolve(here, '../..', rel), 'utf8')
const codeOf = (text: string) => text
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '')

let hub: typeof import('../../plugin-src/client/jet-hub.js')

beforeAll(async () => {
  hub = await import('../../plugin-src/client/jet-hub.js')
})

const NOTE = '暂无可用额度，可在 ZCode 查看编程套餐'

function rowTree(props: Record<string, unknown>): El {
  const Row = hub.__creditBalanceRowForTest as unknown as (p: Record<string, unknown>) => El
  return Row({ loading: false, windowDays: 15, ...props })
}

function ddOf(tree: El): El {
  const dds = findAll(tree, (el) => el.type === 'dd')
  expect(dds.length, '必须渲染出 <dd>').toBe(1)
  return dds[0]!
}

function dtOf(tree: El): El {
  const dts = findAll(tree, (el) => el.type === 'dt')
  expect(dts.length, '必须渲染出 <dt>').toBe(1)
  return dts[0]!
}

describe('CreditBalanceRow：zcode muted / warn 行为（F5 / M17 / M18）', () => {
  it('★★ zcode + balance:null + 无 error + note ⇒ data-tone="muted" + 文案=note + 标签「额度」', () => {
    const tree = rowTree({ provider: 'zcode', balance: null, error: undefined, zcodeQuotaNote: NOTE })
    const dd = ddOf(tree)
    expect(dd.props['data-tone']).toBe('muted')
    expect(textOf(dd)).toBe(NOTE)
    expect(textOf(dtOf(tree))).toBe('额度')
  })

  it('★★ error 有值 + note ⇒ warn 且文案=error（note 不得抢文案、不得被 muted）', () => {
    const tree = rowTree({
      provider: 'zcode', balance: null, error: '可领取计划查询失败（HTTP 401）', zcodeQuotaNote: NOTE,
    })
    const dd = ddOf(tree)
    expect(dd.props['data-tone']).toBe('warn')
    expect(textOf(dd)).toBe('可领取计划查询失败（HTTP 401）')
    expect(textOf(dd)).not.toContain(NOTE)
  })

  it('★ 有 balance ⇒ 正常渲染（不是 muted，也不是 warn）', () => {
    const balance = { total: 100, packages: [{ unit: 'token', remaining: 100, total: 100, active: true }] }
    const tree = rowTree({ provider: 'zcode', balance, error: undefined, zcodeQuotaNote: NOTE })
    const dd = ddOf(tree)
    expect(dd.props['data-tone']).not.toBe('muted')
    expect(dd.props['data-tone']).not.toBe('warn')
    expect(textOf(dd)).not.toContain(NOTE)
  })

  it('★ 非 zcode + note ⇒ 不因 note 变 muted（仍走旧的警告路径）', () => {
    const tree = rowTree({ provider: 'buddy', balance: null, error: undefined, zcodeQuotaNote: NOTE })
    const dd = ddOf(tree)
    expect(dd.props['data-tone']).toBe('warn')
    expect(textOf(dd)).not.toContain(NOTE)
  })
})

describe('AccountCard：透传 credits?.extra?.zcodeQuotaNote（F5 / M19）', () => {
  function renderAccountCard(extra: Record<string, unknown> | undefined): El {
    const Card = hub.__accountCardForTest as unknown as (p: Record<string, unknown>) => El
    return Card({
      account: {
        id: 'z1', provider: 'zcode', nickname: 'zcode-1', enabled: true,
        credentialRef: 'ZCODE_ACCOUNT_Z1', createdAt: 1, refreshable: false,
      },
      provider: 'zcode',
      index: 0,
      order: [],
      credits: { balance: null, error: undefined, extra },
      creditsLoading: false,
      showCredits: true,
      windowDays: 15,
      onToggle: () => {}, onDelete: () => {}, onRetest: () => {}, onReset: () => {},
    })
  }

  it('★★ credits.extra.zcodeQuotaNote 必须出现在 CreditBalanceRow 的 props 里', () => {
    const tree = renderAccountCard({ zcodeQuotaNote: NOTE })
    const rows = findAll(tree, (el) => el.props.zcodeQuotaNote !== undefined || el.type === hub.__creditBalanceRowForTest)
    // AccountCard 用 CreditBalanceRow 组件引用创建元素（type 为函数），找出它并断言 props
    const balanceRows = findAll(tree, (el) => el.type === hub.__creditBalanceRowForTest)
    expect(balanceRows.length, 'AccountCard 必须渲染 CreditBalanceRow').toBe(1)
    expect(balanceRows[0]!.props.zcodeQuotaNote).toBe(NOTE)
    void rows
  })

  it('对照：extra 无 note ⇒ 透传 undefined', () => {
    const tree = renderAccountCard({ accountTier: { label: 'Pro' } })
    const balanceRows = findAll(tree, (el) => el.type === hub.__creditBalanceRowForTest)
    expect(balanceRows.length).toBe(1)
    expect(balanceRows[0]!.props.zcodeQuotaNote).toBeUndefined()
  })
})

/* ───────────── UsageBadgeActive 真实渲染（替身 React 跑 hooks） ───────────── */

async function renderBadge(value: Record<string, unknown>): Promise<El> {
  const mod = await import('../../plugin-src/client/usage-badge.js')
  const Active = mod.__usageBadgeActiveForTest as unknown as (p: Record<string, unknown>) => El
  const readBadge = async () => value
  const props = {
    provider: 'zcode',
    providerLabel: () => 'ZCode',
    readBadge,
    writePreference: async () => {},
    setAutoCheckin: async () => {},
    dismissAutoCheckin: async () => {},
    claimCredits: async () => ({ ok: true }),
    readCheckinTargets: async () => ({ targets: [] }),
    sessionId: 'session-1',
    readRotation: async () => undefined,
    writeRotation: async () => {},
    readStrictManualOrder: async () => false,
  }
  slots = []
  cursor = 0
  pending = []
  dirty = false
  const origSetInterval = globalThis.setInterval
  ;(globalThis as unknown as { setInterval: unknown }).setInterval = () => 0
  try {
    let tree: El | undefined
    for (let round = 0; round < 30; round++) {
      cursor = 0
      pending = []
      dirty = false
      tree = Active(props)
      const run = [...pending]
      pending = []
      for (const i of run) {
        const slot = slots[i] as EffectSlot
        if (typeof slot.cleanup === 'function') (slot.cleanup as () => void)()
        slot.cleanup = slot.fn()
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) break
    }
    // 点开胶囊（button 的 onClick 切换 open）
    const btn = findAll(tree, (el) => el.props.className === 'dim-jh-badgeBtn')[0]
    expect(btn, '必须渲染胶囊按钮').toBeDefined()
    ;(btn!.props.onClick as () => void)()
    // 重新渲染出弹层
    for (let round = 0; round < 10; round++) {
      cursor = 0
      pending = []
      dirty = false
      tree = Active(props)
      const run = [...pending]
      pending = []
      for (const i of run) {
        const slot = slots[i] as EffectSlot
        if (typeof slot.cleanup === 'function') (slot.cleanup as () => void)()
        slot.cleanup = slot.fn()
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) break
    }
    return tree!
  } finally {
    ;(globalThis as unknown as { setInterval: unknown }).setInterval = origSetInterval
  }
}

function badgeRowOf(tree: El): El {
  const rows = findAll(tree, (el) => el.props.className === 'dim-jh-badgeRow dim-jh-badgeRowInline')
  expect(rows.length, '弹层必须渲染账号行').toBeGreaterThan(0)
  const value = findAll(rows[0]!, (el) => el.props.className === 'dim-jh-badgeValue')
  expect(value.length, '账号行必须有 dim-jh-badgeValue').toBe(1)
  return value[0]!
}

describe('UsageBadgeActive：逐账号读数 muted / warn（F5 / M20 / M21）', () => {
  const originalDocument = (globalThis as { document?: unknown }).document
  const originalWindow = (globalThis as { window?: unknown }).window

  beforeAll(() => {
    ;(globalThis as { document?: unknown }).document = {
      visibilityState: 'visible',
      head: { querySelector: () => ({}) },
      body: {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    ;(globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ position: 'absolute' }),
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    void originalDocument
    void originalWindow
  })

  it('★★ balance:null + extra.zcodeQuotaNote + 无 error ⇒ data-tone="muted"，文案与 tooltip=note', async () => {
    const tree = await renderBadge({
      provider: 'zcode',
      accounts: [{
        accountId: 'z1', nickname: 'zcode-1', balance: null, error: undefined,
        extra: { zcodeQuotaNote: NOTE },
      }],
      generatedAt: Date.now(),
    })
    const value = badgeRowOf(tree)
    expect(value.props['data-tone']).toBe('muted')
    expect(textOf(value)).toBe(NOTE)
    expect(value.props.title).toBe(NOTE)
  })

  it('★★ 有 error（即使有 note）⇒ warn + 文案/tooltip=error（note 不得抢）', async () => {
    const error = '可领取计划查询失败（HTTP 401）'
    const tree = await renderBadge({
      provider: 'zcode',
      accounts: [{
        accountId: 'z1', nickname: 'zcode-1', balance: null, error,
        extra: { zcodeQuotaNote: NOTE },
      }],
      generatedAt: Date.now(),
    })
    const value = badgeRowOf(tree)
    expect(value.props['data-tone']).toBe('warn')
    expect(textOf(value)).toBe(error)
    expect(value.props.title).toBe(error)
  })

  it('★★ 无 note + 无 error ⇒ 旧的「查询失败」warn 文案不变', async () => {
    const tree = await renderBadge({
      provider: 'zcode',
      accounts: [{ accountId: 'z1', nickname: 'zcode-1', balance: null, error: undefined }],
      generatedAt: Date.now(),
    })
    const value = badgeRowOf(tree)
    expect(value.props['data-tone']).toBe('warn')
    expect(textOf(value)).toBe('查询失败')
    expect(value.props.title).toBe('查询失败')
  })
})

describe('CSS：badge value 的 muted 规则存在（F7）', () => {
  it('★ .dim-jh-badgeValue[data-tone="muted"] 有颜色与字重（源码剥注释后）', () => {
    const styles = codeOf(readSource('plugin-src/client/jet-hub-styles.js'))
    expect(styles).toMatch(
      /\.dim-jh-badgeValue\[data-tone="muted"\]\s*\{[^}]*color:\s*var\(--dsw-alias-label-tertiary[^}]*font-weight:\s*500/,
    )
  })
})
