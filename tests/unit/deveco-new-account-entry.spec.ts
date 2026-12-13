/**
 * DevEco Code「+ 新建账号」入口的守卫（2026-12-12）。
 *
 * ## 缺陷
 *
 * DevEco Code 接进宿主（`account.create` 的 deveco 分支）之后，客户端
 * `createAccount` 里**没有它的早退分支** ⇒ 请求落到通用路径，而通用载荷
 * （`buildCreateAccountPayload`）对 deveco 只产出 `{ provider }`、不带 `mode`
 * ⇒ 宿主的 deveco 分支判据不成立，一路落到链尾的「未识别 provider」分支。
 * 用户在面板上点「+ 新建账号」看到的是 `unknown provider: deveco`。
 *
 * ## 本文件的两道闸
 *
 * | 组 | 判据 | 防的是什么 |
 * |---|---|---|
 * | ① 行为级 | 真渲染 DevEco 面板 → 真点「新建账号」→ 断言打出去的 RPC 载荷 | 分支被删 / 判据写错 / 载荷漏 `mode` / 客户端多开一个窗口 |
 * | ② 反向派生 | 从**宿主**源码抽出所有「某家 + `mode: 'browser'`」分支 → 逐家断言客户端有对应入口 | **下一家**接入时再漏一次客户端入口 |
 *
 * ## 为什么 ② 的名单必须从宿主源码派生（而不是手写四家）
 *
 * 本仓库记过太多次「守卫只覆盖前一家、后一家从此不设防」。把名单写死成
 * `['marvis','baizhi','qurwork','deveco']` 的话，下一个接入宿主的 provider
 * 漏了客户端入口时，这份名单里根本没有它 ⇒ 守卫照绿、缺陷照发。
 * 从宿主源码派生之后：宿主每多一条 browser 分支，这里就多一家要查，
 * 漏了立刻红，并且**点名**是哪一家。
 *
 * ## 为什么 ② 允许两种落点
 *
 * 「+ 新建账号」在客户端有两种合法接法，既有四家各占其一，不能只认一种
 * （否则 marvis / baizhi 会误红）：
 *
 * - **`createAccount` 内早退**：点按钮直接发 `account.create`（qurwork / deveco）；
 * - **自绘弹窗 + 独立提交函数**：点按钮先弹选择窗（QQ / 微信、登录说明），
 *   由弹窗回调发 `account.create`（marvis 的 `submitMarvisLogin`、
 *   baizhi 的 `submitBaizhiBrowserLogin`）。
 *
 * ⚠️ 两种落点都要求同一个硬条件：那个函数体里**真的有**一条
 * `account.create` 调用，其载荷字面量带 `provider: '<该家 id>'` 与
 * `mode: 'browser'`。
 *
 * ## 判据一律打在剥掉注释的代码上
 *
 * 本仓库的注释会引用被替换掉的旧写法。对整份源码做 `indexOf` 会被注释喂绿
 * （见 `new-account-dialog.spec.ts` 文件头的告诫）。故文本断言先过
 * `stripComments`，结构断言走 TypeScript AST（只认真正的语法节点）。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __setLoginAutoOpenForTest } from '../../plugin-src/client/login-preferences-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const read = (relative: string): string => readFileSync(resolve(ROOT, relative), 'utf8')

const clientSource = read('plugin-src/client/jet-hub.js')
const rpcSource = read('src/jet-hub-rpc.ts')

/** 剥掉注释，只留可执行代码（源码级断言一律用它，别被注释喂绿）。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

// ── 组 ①：行为级（真渲染 → 真点 → 看打出去的 RPC） ─────────────────────

/** hook 槽位：每次「渲染」重置，模拟一次组件挂载。 */
let hooks: unknown[] = []
let cursor = 0
/** 本次渲染期间被 `useState` setter 写过的值（按写入顺序）。 */
let writes: Array<{ index: number, value: unknown }> = []
/** 本次渲染产出的 React 元素（只留 props：`onClick` 之类挂在这里）。 */
let elements: Array<{ type: unknown, props: unknown, children?: unknown[] }> = []

function slot<T>(initial: T | (() => T)): { v: T } {
  const key = cursor++
  if (!(key in hooks)) {
    hooks[key] = { v: typeof initial === 'function' ? (initial as () => T)() : initial }
  }
  return hooks[key] as { v: T }
}

/**
 * React 替身（与 `jet-hub-panel-wiring.spec.ts` 同款）。
 *
 * ⚠️ `useEffect` 是空实现 ⇒ `mounted.current` 恒为初始值 `true`（无人把它置 false），
 * 而 `startLoginPoll` 的第一拍在 `setInterval` 里（本用例不推进真实时间）⇒
 * 轮询不会真的发 `login.poll`，也就不会污染「`account.create` 恰好一次」的计数。
 */
const reactStub = {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const s = slot(initial)
    const index = cursor - 1
    return [
      s.v,
      (next) => {
        s.v = typeof next === 'function' ? (next as (prev: T) => T)(s.v) : next
        writes.push({ index, value: s.v })
      },
    ]
  },
  useRef<T>(initial: T) {
    const s = slot(initial) as { v: T; current?: T }
    if (!('current' in s)) s.current = s.v
    return s as unknown as { current: T }
  },
  useEffect() {},
  useLayoutEffect() {},
  useCallback<T>(fn: T): T { return fn },
  useMemo<T>(fn: () => T): T { return fn() },
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => {
    elements.push({ type, props, children }); return null
  },
  Fragment: 'Fragment',
  StrictMode: 'StrictMode',
  Component: class {},
}

vi.mock('react', () => reactStub)

/** 一次「渲染」：重置槽位与写入记录。 */
function resetRender(): void {
  elements = []
  hooks = []
  cursor = 0
  writes = []
}

type RpcCall = (method: string, payload?: unknown) => Promise<unknown>

interface ClickOutcome {
  /** 客户端 `createAccount` 期间的 state 写入（按顺序）。 */
  writes: Array<{ index: number, value: unknown }>
  /** 客户端调 `window.open` 的次数（宿主已开窗，这里必须是 0）。 */
  opened: unknown[][]
}

/**
 * 渲染 DevEco 面板并点「新建账号」。
 *
 * ⚠️ `window.open` 记录在**返回值**里（而不是模块级变量）：同一个用例里
 * 先渲染后点击，模块级变量会跨用例残留，读到的就不是「这一次」的记录。
 */
async function clickNewAccount(rpcCall: RpcCall): Promise<ClickOutcome> {
  resetRender()
  const host = globalThis as unknown as { window?: unknown, confirm?: unknown, alert?: unknown }
  const previousWindow = host.window
  const previousConfirm = host.confirm
  const previousAlert = host.alert
  const opened: unknown[][] = []
  // ⚠️ 客户端若又开一个窗口，这里就会多出一条（宿主已经开过 ⇒ 两个登录页）。
  host.window = {
    open: (...args: unknown[]) => { opened.push(args); return { closed: false } },
    confirm: () => false,
  }
  host.confirm = () => false
  host.alert = () => {}
  try {
    const mod = await import('../../plugin-src/client/jet-hub.js')
    const panel = (mod as unknown as {
      __providersPanelForTest?: (props: unknown) => unknown
    }).__providersPanelForTest
    if (typeof panel !== 'function') {
      throw new Error('__providersPanelForTest 未导出：接线层无法被行为级守卫覆盖')
    }
    panel({ provider: 'deveco', rpcCall })
    const button = elements.find((element) => {
      if (element.type !== 'button') return false
      const props = element.props as Record<string, unknown> | null | undefined
      return props?.['aria-label'] === '新建账号'
    })
    const onClick = (button?.props as Record<string, unknown> | null | undefined)?.['onClick']
    if (typeof onClick !== 'function') {
      throw new Error('DevEco 面板没有「新建账号」按钮（或它没有 onClick）')
    }
    await onClick()
    // 让 `createAccount` 里的 `await rpcCall(...)` 与其后的写入跑完。
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { writes, opened }
  } finally {
    host.window = previousWindow
    host.confirm = previousConfirm
    host.alert = previousAlert
  }
}

/** 从 state 写入里取出所有**提示对象**（`{ tone, text, details }`）。 */
function noticeTexts(
  writes: Array<{ index: number, value: unknown }>,
): Array<{ tone: string, text: string, details: unknown }> {
  const out: Array<{ tone: string, text: string, details: unknown }> = []
  for (const entry of writes) {
    const value = entry.value as { tone?: unknown, text?: unknown, details?: unknown } | null | undefined
    if (value === null || typeof value !== 'object') continue
    if (typeof value.tone !== 'string' || typeof value.text !== 'string') continue
    out.push({ tone: value.tone, text: value.text, details: value.details })
  }
  return out
}

/** 与 `jet-hub-panel-wiring.spec.ts` 同款：把 `navigator.clipboard.writeText` 换成记录器。 */
function withClipboard<T>(copied: string[], run: () => Promise<T>): Promise<T> {
  const writeText = async (value: string): Promise<void> => { copied.push(value) }
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  return run().finally(() => vi.unstubAllGlobals())
}

/**
 * 从 state 写入里找出**字符串**值里等于 `needle` 的那一条（找不到返回 `undefined`）。
 *
 * ⚠️ 不按槽位号找（`ProviderPanel` 的 `useState` 顺序会随功能增减而变），按值找。
 */
function stringWriteIndex(
  writes: Array<{ index: number, value: unknown }>,
  needle: string,
): number | undefined {
  return writes.find((entry) => entry.value === needle)?.index
}

describe('★★ 关闭「自动打开浏览器」时，deveco 必须把授权链接交给用户（2026-12-13 独立评审 R2）', () => {
  // 与组 ① 同款：登记并清理 `startLoginPoll` 起的轮询句柄。
  const intervals: Array<ReturnType<typeof setInterval>> = []
  let realSetInterval: typeof globalThis.setInterval
  const LOGIN_URL = 'https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=50912&appid=1008&code=SPEC'

  beforeEach(() => {
    realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
      const id = realSetInterval(fn, ms, ...args)
      intervals.push(id)
      return id
    }) as typeof globalThis.setInterval
  })

  afterEach(() => {
    for (const id of intervals.splice(0)) clearInterval(id)
    globalThis.setInterval = realSetInterval
    // ⚠️ 开关是进程内状态：本组把它拨到「关」，必须复位，否则会串到别的 spec。
    __setLoginAutoOpenForTest(true)
    vi.unstubAllGlobals()
  })

  /**
   * 为什么这条是「必须修」而不是体验优化：deveco 的授权页由**宿主侧**打开，
   * 而宿主的 `openDevecoBrowser` 遇到这道面板闸门时只把地址写进宿主日志。
   * 客户端若把 `loginUrl` 丢掉，用户在面板上**没有任何办法**完成登录
   * （qurwork / marvis / baizhi 没有地址可给，故不存在这个问题）。
   */
  it('★★★ 关闭态：不开窗、授权链接自动进剪贴板并写进面板 state', async () => {
    __setLoginAutoOpenForTest(false)
    const copied: string[] = []
    const r = await withClipboard(copied, () => clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-manual', loginUrl: LOGIN_URL }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    }))
    // ① 开关关闭的含义就是「不要替我开窗」。
    expect(r.opened, '关闭「自动打开浏览器」后客户端仍开了窗').toHaveLength(0)
    // ② 用户此刻唯一的动作就是「粘贴到浏览器」⇒ 链接必须已自动进剪贴板。
    expect(copied, '授权链接没有自动进剪贴板').toEqual([LOGIN_URL])
    // ③ 还要能在面板上看到并再复制一次（剪贴板可能被后续操作覆盖）。
    expect(
      stringWriteIndex(r.writes, LOGIN_URL),
      '授权链接没有写进面板 state ⇒ 用户既没有窗口、也看不到可点的链接',
    ).not.toBeUndefined()
    // `loginManualMode` 必须同时置真：手动链接区块靠它决定文案（「已复制」而不是「弹窗被拦截」）。
    const slot = stringWriteIndex(r.writes, LOGIN_URL)
    const manualModeWrites = r.writes.filter((entry) => entry.index !== slot && typeof entry.value === 'boolean')
    expect(
      manualModeWrites.some((entry) => entry.value === true),
      '没有进入手动模式 ⇒ 链接区块会显示成「登录窗口被浏览器拦截」',
    ).toBe(true)
    // 提示文案要说清楚「窗口没有自动打开、链接已复制」，不能还写「登录窗口已打开」。
    const notice = noticeTexts(r.writes).find((hit) => hit.text.includes('华为账号'))
    expect(notice?.text, '关闭态下的提示仍声称「登录窗口已打开」⇒ 与事实相反').toContain('已关闭「自动打开浏览器」')
    expect(notice?.text).not.toContain('登录窗口已打开')
    // 轮询照常启动（登录完成后的收口仍靠它）。
    expect(intervals.length, '关闭态下没有起登录轮询 ⇒ 登录完成后面板永远不会更新').toBeGreaterThan(0)
  })

  /** 反向：开关打开（默认）时宿主已开窗，不该再进入手动模式（否则面板上多出一条多余的链接）。 */
  it('★ 打开态（默认）：不进入手动模式，提示仍为「登录窗口已打开」', async () => {
    const copied: string[] = []
    const r = await withClipboard(copied, () => clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-auto', loginUrl: LOGIN_URL }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    }))
    expect(copied, '开关打开（宿主已开窗）时不应再往剪贴板写链接').toEqual([])
    expect(stringWriteIndex(r.writes, LOGIN_URL), '开关打开时不该把链接写进面板 state').toBeUndefined()
    expect(r.opened).toHaveLength(0)
    expect(noticeTexts(r.writes).some((hit) => hit.text.includes('登录窗口已打开'))).toBe(true)
  })

  // ── 无痕独立窗口（2026-12-13：与其余浏览器登录渠道同款）────────────────
  //
  // 宿主现在在 `account.create` 的返回值里带 `incognitoOpened`，面板据它分四种去向。
  // 下面四条**互斥**地各守一格；顺序也有讲究（① 必须排在最前，见第 4 条）。

  /**
   * 变异：把面板分支里的 `created.incognitoOpened === false` 写成 `!== true`
   * ⇒ 宿主回报「已开窗」时也会被当成「没开成」⇒ 面板再开一个普通窗口
   * ⇒ 用户同时面对**两个登录页**。本用例红在「不得再开窗」。
   */
  it('★★ 宿主已拉起无痕独立窗口（incognitoOpened:true）⇒ 面板不再开任何窗口', async () => {
    const r = await clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-incognito', loginUrl: LOGIN_URL, incognitoOpened: true }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    })
    expect(r.opened, '宿主已开无痕窗，面板再开一个 ⇒ 两个登录页').toHaveLength(0)
    expect(stringWriteIndex(r.writes, LOGIN_URL), '已开窗时不该进入手动模式').toBeUndefined()
    expect(noticeTexts(r.writes).some((hit) => hit.text.includes('登录窗口已打开'))).toBe(true)
    expect(intervals.length, '登录轮询必须照常启动').toBeGreaterThan(0)
  })

  /**
   * 变异：删掉面板分支里回退到 `window.open` 的那一句 ⇒ 宿主拉不起无痕窗
   * （读不到默认浏览器 / spawn 失败）时**没有任何登录窗口**，用户只能干等到超时。
   * 本用例红在「必须回退打开一个普通窗口」。
   */
  it('★★ 宿主明确回报没拉起来（incognitoOpened:false）⇒ 面板回退打开一个普通窗口', async () => {
    const r = await clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-fallback', loginUrl: LOGIN_URL, incognitoOpened: false }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    })
    // 记账形态是 `[url, target, features]` 一组 ⇒ 只比「开过几个、各开的哪个地址」。
    expect(r.opened.map((call) => call[0]), '宿主没开成，面板又不回退 ⇒ 没有任何登录窗口').toEqual([LOGIN_URL])
    expect(stringWriteIndex(r.writes, LOGIN_URL), '已回退开窗时不该再进手动模式').toBeUndefined()
    const notice = noticeTexts(r.writes).find((hit) => hit.text.includes('华为账号'))
    expect(notice?.text, '回退时必须如实说明「独立窗口没开成、改用了普通窗口」').toContain('未能打开独立登录窗口')
    expect(intervals.length).toBeGreaterThan(0)
  })

  /**
   * ★ 这一条守的是 2026-12-13 实现过程中**真的写错过一次**的逻辑：
   * 先判 `incognitoOpened`、再判开关 ⇒ 开关关闭时宿主回的是 `false`，
   * 被当成「没开成、回退开窗」，**手动链接那一格被吞掉** —— 而手动链接是
   * 关闭态下用户完成登录的**唯一**途径。
   *
   * 变异（**实测过、会红**）：把回退分支从 `else if (fallbackWindowOpened)` 改成
   * 独立的 `if (…)` ⇒ 开关关闭时「交出链接」与「回退开窗」**同时发生** ⇒ 本用例
   * 红在「不得开窗」。
   * ⚠️ 只改 `fallbackWindowOpened` 的定义、去掉其中的 `!manualMode` **不会红**：
   *    `manualMode` 为真时控制流根本走不到 `else if`，那一处是**冗余的保险**，
   *    行为上无法区分 —— 不要把它当成测试失效。
   */
  it('★★★ 开关关闭 + 宿主回报 false：仍然只交出链接，绝不回退开窗（优先级不得被吞）', async () => {
    __setLoginAutoOpenForTest(false)
    const copied: string[] = []
    const r = await withClipboard(copied, () => clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-off', loginUrl: LOGIN_URL, incognitoOpened: false }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    }))
    expect(r.opened, '开关关闭的含义是「不要替我开窗」，回退分支不得绕过它').toHaveLength(0)
    expect(copied, '关闭态下链接必须进剪贴板（用户唯一的登录途径）').toEqual([LOGIN_URL])
    expect(stringWriteIndex(r.writes, LOGIN_URL), '链接必须写进面板 state').not.toBeUndefined()
    const notice = noticeTexts(r.writes).find((hit) => hit.text.includes('华为账号'))
    expect(notice?.text).toContain('已关闭「自动打开浏览器」')
    expect(notice?.text, '关闭态下不得提示「已改用普通浏览器窗口」（根本没有开窗）').not.toContain('已改用普通浏览器窗口')
  })

  /**
   * 老版本宿主不返回 `incognitoOpened`（`undefined`）：它自己已经开过系统浏览器
   * ⇒ 面板**不得**再开窗。这条就是上面「打开态」那条老用例的显式对照，
   * 写明了它为什么必须继续绿：`=== false` 精确匹配，`undefined` 不算「没开成」。
   */
  it('★★ 老版本宿主（不返回 incognitoOpened）⇒ 视为宿主已开窗，面板不开窗、不进手动模式', async () => {
    const r = await clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-legacy', loginUrl: LOGIN_URL, incognitoOpened: undefined }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    })
    expect(r.opened, 'undefined 被当成「没开成」⇒ 多开一个登录页').toHaveLength(0)
    expect(stringWriteIndex(r.writes, LOGIN_URL)).toBeUndefined()
    expect(noticeTexts(r.writes).some((hit) => hit.text.includes('登录窗口已打开'))).toBe(true)
  })

  /** 宿主没回 `loginUrl`（异常响应）时不能进入手动模式：否则面板显示一个空链接。 */
  it('★ 关闭态但宿主没回 loginUrl ⇒ 不进入手动模式，提示不谎称「已复制」', async () => {
    __setLoginAutoOpenForTest(false)
    const copied: string[] = []
    const r = await withClipboard(copied, () => clickNewAccount(async (method) => {
      if (method === 'account.create') return { accountId: 'deveco-spec-nourl' }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    }))
    expect(copied).toEqual([])
    expect(
      noticeTexts(r.writes).some((hit) => hit.text.includes('已关闭「自动打开浏览器」')),
      '没有链接却提示「链接已复制」⇒ 用户去粘贴得到空内容',
    ).toBe(false)
    expect(intervals.length).toBeGreaterThan(0)
  })
})

describe('① DevEco Code「+ 新建账号」的行为级接线', () => {
  // 轮询句柄登记：`startLoginPoll` 会起一个 1 秒一拍的 `setInterval`，
  // 用例结束必须清掉，否则 vitest 进程会被它拖住（或把 `login.poll` 打到下一个用例的桩上）。
  const intervals: Array<ReturnType<typeof setInterval>> = []
  let realSetInterval: typeof globalThis.setInterval

  beforeEach(() => {
    realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
      const id = realSetInterval(fn, ms, ...args)
      intervals.push(id)
      return id
    }) as typeof globalThis.setInterval
  })

  afterEach(() => {
    for (const id of intervals.splice(0)) clearInterval(id)
    globalThis.setInterval = realSetInterval
    // ⚠️ 开关是**进程内**状态：本文件有用例把它拨到「关」，必须复位，否则会串到别的 spec。
    __setLoginAutoOpenForTest(true)
    vi.unstubAllGlobals()
  })

  const createOk = (accountId: string): RpcCall => async (method) => {
    if (method === 'account.create') {
      // 与真实宿主同形：`account.create` 经 `rpcCall` 解包后就是 `{ accountId, loginUrl }`。
      return { accountId, loginUrl: 'http://127.0.0.1:50912/deveco/callback?state=SPEC' }
    }
    return { ok: true, order: [], statuses: {}, accounts: [] }
  }

  it('★★ 点「新建账号」⇒ account.create 恰好一次，载荷是 { provider: deveco, mode: browser }', async () => {
    const calls: Array<{ method: string, payload: unknown }> = []
    const r = await clickNewAccount(async (method, payload) => {
      calls.push({ method, payload })
      return createOk('deveco-spec-1')(method)
    })
    const create = calls.filter((call) => call.method === 'account.create')
    expect(create, '没有打 account.create ⇒ 点了没反应（或抛错，见下一条用例）').toHaveLength(1)
    // ⚠️ 用 `toEqual`（不是 `toMatchObject`）：多带一个字段就说明载荷走错了构造器
    //    （通用路径的 `buildCreateAccountPayload` 不带 `mode`，宿主会回 unknown provider）。
    expect(create[0]?.payload, '载荷必须是字面量 { provider, mode }，不带任何多余字段').toEqual({
      provider: 'deveco',
      mode: 'browser',
    })
  })

  it('★★ 客户端不得再开第二个登录窗口（宿主 startDevecoLogin 已开系统浏览器）', async () => {
    // 判据打在**行为**上：`window.open` 被调了几次。分支若退回通用路径，
    // 就会带着 loginUrl 再开一个窗口（用户同时看到两个登录页）。
    const r = await clickNewAccount(createOk('deveco-spec-2'))
    expect(r.opened, '客户端又开了一个登录窗口 ⇒ 用户会同时看到两个登录页').toHaveLength(0)
  })

  it('★★ 拿到 accountId 后必须给用户「去浏览器里用华为账号登录」的提示（对象形状）', async () => {
    const r = await clickNewAccount(createOk('deveco-spec-3'))
    const hit = noticeTexts(r.writes).find((notice) => notice.text.includes('华为账号'))
    expect(hit, '提交后没有任何提示 ⇒ 用户不知道要去浏览器里完成登录').toBeDefined()
    expect(hit?.tone).toBe('ok')
    // ⚠️ 提示必须是**对象**形状：`details` 缺失会让渲染端读 `.length` 时抛 TypeError
    //    ⇒ 整个设置页白屏（2026-10-22 事故）。`setProbeNotice` 已在写入端归一化，
    //    这里锁的是「确实带了 `details` 这一项」。
    expect(hit?.details, '提示对象缺 details').toEqual([])
  })

  it('★★ 宿主未返回 accountId ⇒ 错误提示，且不得进入登录轮询', async () => {
    const r = await clickNewAccount(async (method) => {
      if (method === 'account.create') return { ok: true, loginUrl: 'http://127.0.0.1:50912/x' }
      return { ok: true, order: [], statuses: {}, accounts: [] }
    })
    expect(
      noticeTexts(r.writes).some((notice) => notice.tone === 'error' && notice.text.includes('宿主未返回账号 id')),
      '宿主没给 accountId 时没有任何错误提示 ⇒ 用户对着转不动的按钮发懵',
    ).toBe(true)
    // 没有 accountId 就没有可轮询的条目：进入轮询只会得到永不出结果的 `login.poll`。
    expect(intervals.length, '没有 accountId 却起了登录轮询').toBe(0)
  })

  it('★★ account.create 抛错 ⇒ 宿主的失败原因上屏，且「新建中」状态复位', async () => {
    const r = await clickNewAccount(async (method) => {
      if (method === 'account.create') throw new Error('本地回调端口被占用')
      return { ok: true, order: [], statuses: {}, accounts: [] }
    })
    expect(
      noticeTexts(r.writes).some((notice) => notice.tone === 'error' && notice.text.includes('本地回调端口被占用')),
      '宿主的失败原因没有上屏',
    ).toBe(true)
    // `creating` 的写入序列必须是 true → false（finally 复位）；停在 true 则按钮永久禁用。
    const creatingWrites = creatingSequence(r.writes)
    expect(creatingWrites[0], '点击后没有进入「新建中」').toBe(true)
    expect(creatingWrites.at(-1), '失败后「新建中」没有复位 ⇒ 按钮永久点不动').toBe(false)
  })
})

/**
 * 从 state 写入里抽出 `creating` 这一个槽位的写入序列。
 *
 * ⚠️ 槽位号不写死：`ProviderPanel` 的 `useState` 顺序会随功能增减而变。
 * 这里按「值恰为布尔、且本轮先写 true 后写 false」的槽位找 —— `creating` 是
 * 本路径上唯一被写过的布尔槽位（`strictOrderReadFailed` 等在本路径上不写）。
 */
function creatingSequence(writes: Array<{ index: number, value: unknown }>): boolean[] {
  const bySlot = new Map<number, unknown[]>()
  for (const entry of writes) {
    if (typeof entry.value !== 'boolean') continue
    const list = bySlot.get(entry.index) ?? []
    list.push(entry.value)
    bySlot.set(entry.index, list)
  }
  for (const list of bySlot.values()) {
    if (list[0] === true && list.at(-1) === false) return list as boolean[]
  }
  return []
}

// ── 组 ②：反向派生（宿主每条 browser 分支 ⟹ 客户端必须有入口） ───────────

/** 宿主某条 browser 分支对应的 product 常量名（如 `DEVECO`）。 */
interface BrowserBranch {
  /** 常量名（`src/jet-hub-rpc.ts` 里 `provider === XXX.id` 的 `XXX`）。 */
  readonly constant: string
  /** 该常量的 provider id（从对应 product 文件里读 `id: '…'`）。 */
  readonly id: string
}

/**
 * 从宿主源码抽出全部「`provider === XXX.id && req.mode === 'browser'`」分支。
 *
 * ⚠️ 先剥注释：宿主分支头注释里就写着判据片段本身，不剥会被喂出重复项。
 */
function hostBrowserBranches(): BrowserBranch[] {
  const code = stripComments(rpcSource)
  const branches: BrowserBranch[] = []
  const pattern = /provider === ([A-Z_0-9]+)\.id && req\.mode === 'browser'/g
  const seen = new Set<string>()
  for (const match of code.matchAll(pattern)) {
    const constant = match[1]!
    if (seen.has(constant)) continue
    seen.add(constant)
    branches.push({ constant, id: productIdOf(constant) })
  }
  return branches
}

/**
 * 读 product 常量对应的 provider id（不硬编码）。
 *
 * 常量 → 文件的映射从宿主的 `import { XXX } from './xxx-product.js'` 行**真读**，
 * 再去那个文件里找 `export const XXX … { id: '…' }`。
 * 这样将来新增一家时，这里不需要任何改动。
 */
function productIdOf(constant: string): string {
  const importPattern = new RegExp(`import \\{ ${constant} \\} from '\\./([a-z0-9-]+)\\.js'`)
  const file = importPattern.exec(rpcSource)?.[1]
  if (file === undefined) {
    throw new Error(`宿主源码里找不到 ${constant} 的 import 行（命名惯例变了？请同步本守卫的解析方式）`)
  }
  const source = read(`src/${file}.ts`)
  const idPattern = new RegExp(`export const ${constant}\\b[\\s\\S]{0,400}?\\bid: '([a-z0-9]+)'`)
  const id = idPattern.exec(source)?.[1]
  if (id === undefined) {
    throw new Error(`src/${file}.ts 里读不到 ${constant} 的 id 字面量`)
  }
  return id
}

/** 取出箭头函数 / 普通函数的块体；没有块体的返回 `undefined`。 */
function blockBodyOf(fn: ts.FunctionLikeDeclaration): ts.Block | undefined {
  return ts.isBlock(fn.body) ? fn.body : undefined
}

/**
 * 在某个函数体里找「带 `provider: '<id>'` 与 `mode: 'browser'` 的 `account.create` 调用」。
 *
 * 只认 `rpcCall('account.create', { …字面量… })` 这一形态：
 * - 方法名必须是字符串字面量 `'account.create'`（不是变量）；
 * - 载荷必须是**对象字面量**，其 `provider` / `mode` 两个属性都是字符串字面量。
 *   （`{ provider, mode }` 这种简写形态拿不到字面值 ⇒ 不算 —— 本判据要的就是
 *   「这一家被明确点名」；简写形态由各提交函数自己的守卫覆盖。）
 */
function hasBrowserCreateCall(body: ts.Node, id: string): boolean {
  let found = false
  const walk = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node)) {
      // 被调用方只要求「名字是 rpcCall」：写成标识符 `rpcCall(…)` 或属性访问
      // `this.rpcCall(…)` 都认 —— 判据要抓的是「发了一次 account.create」，
      // 不是调用语法。只认属性访问会把真实代码（标识符形态）全部漏成「无入口」。
      const callee = node.expression
      const isRpc = ts.isIdentifier(callee) ? callee.text === 'rpcCall'
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'rpcCall'
      // ⚠️ 实参可能不足（无参调用时 `arguments[0]` 是 `undefined`）⇒ 先判存在再交给
      //    `ts.isStringLiteral`（它内部直接读 `.kind`，喂 `undefined` 会抛错 ——
      //    守卫自己崩溃等于没有守卫）。
      const method = node.arguments[0]
      const isCreate = method !== undefined
        && ts.isStringLiteral(method)
        && method.text === 'account.create'
      const payload = node.arguments[1]
      if (isRpc && isCreate && payload !== undefined && ts.isObjectLiteralExpression(payload)) {
        let providerOk = false
        let modeOk = false
        for (const property of payload.properties) {
          if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue
          if (!ts.isStringLiteral(property.initializer)) continue
          if (property.name.text === 'provider') providerOk = property.initializer.text === id
          if (property.name.text === 'mode') modeOk = property.initializer.text === 'browser'
        }
        if (providerOk && modeOk) found = true
      }
    }
    if (!found) ts.forEachChild(node, walk)
  }
  walk(body)
  return found
}

/** 某函数体内是否有 `if (provider === '<id>') { … return; }` 形态的早退分支（块体在顶层语句里）。 */
function hasProviderEarlyReturn(body: ts.Block, id: string): boolean {
  for (const statement of body.statements) {
    if (!ts.isIfStatement(statement) || !ts.isBinaryExpression(statement.expression)) continue
    const condition = statement.expression
    /**
     * ⚠️ 判据必须是 `provider === '<id>'` **本身**，不允许再被 `&&` / `||` 包一层。
     *
     * 变异实测（2026-12-12）：把分支写成 `if (false && provider === 'deveco') { … }`
     * 时，分支体（带 browser 载荷的 `account.create`）**文本还在**、AST 照样
     * 命中 ⇒ 只判「`===` 的两侧」会让这条守卫对死分支**没有牙**（行为级用例
     * 抓得住，但反向派生这一条抓不住）。故要求 `===` 就是这条 `if` 的最外层
     * 表达式：多包一层逻辑运算，最外层就成了 `&&` / `||`，不再匹配。
     */
    const isMatch = ts.isBinaryExpression(condition)
      && condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      && ts.isIdentifier(condition.left) && condition.left.text === 'provider'
      && ts.isStringLiteral(condition.right) && condition.right.text === id
    if (!isMatch) continue
    if (!ts.isBlock(statement.thenStatement)) continue
    // 该分支体里必须真的有 `return`，且带 browser 载荷的 account.create（或交给弹窗）。
    const returns = statement.thenStatement.statements.some((inner) => ts.isReturnStatement(inner))
    if (returns) return true
  }
  return false
}

describe('② 宿主的每一条 browser 登录分支，客户端都必须有对应入口（反向派生）', () => {
  it('（探针自检）宿主至少有四家 browser 分支，且名单不是空壳', () => {
    // ⚠️ 解析失配时得到的是空数组，而「对空数组逐家断言」**照样全绿** ——
    //    那是最危险的一种假绿。故先钉数量下限，并点名 deveco 必在其中。
    const branches = hostBrowserBranches()
    expect(branches.length, '宿主 browser 分支解析成 0 家 ⇒ 本组全部断言已退化成空转').toBeGreaterThanOrEqual(4)
    expect(branches.map((branch) => branch.id)).toContain('deveco')
  })

  it('★★ 逐家：客户端存在「点名该家 + mode: browser」的 account.create 入口', () => {
    const branches = hostBrowserBranches()
    const { bodies, createAccountBody } = clientFunctionBodies()

    const missing: string[] = []
    const via: string[] = []
    for (const { id } of branches) {
      const entry = clientEntryOf(bodies, createAccountBody, id)
      if (entry === undefined) missing.push(id)
      else via.push(`${id}=${entry === 'early-return' ? 'createAccount 早退' : '独立提交函数'}`)
    }

    expect(
      missing,
      `宿主有这些家的 browser 登录分支，但客户端没有对应入口（用户点「+ 新建账号」会看到 unknown provider）：`
      + `${missing.join(', ')}。落点说明：${via.join('，') || '无'}`,
    ).toEqual([])
  })

  it('★★ deveco 必须走「createAccount 内早退」这一种落点（点按钮即发，不经过别的弹窗）', () => {
    const { bodies, createAccountBody } = clientFunctionBodies()
    expect(createAccountBody, '找不到 createAccount（或它没有块体）').toBeDefined()
    expect(hasProviderEarlyReturn(createAccountBody!, 'deveco'), 'createAccount 里没有 `provider === \'deveco\'` 的早退分支').toBe(true)
    expect(hasBrowserCreateCall(createAccountBody!, 'deveco'), '该分支没有带 { provider: deveco, mode: browser } 的 account.create').toBe(true)
    // ⚠️ 还要钉住「**只有这一种**落点」：若另有人给 deveco 加一个独立提交函数，
    //    而 createAccount 的早退分支是死的，上面两条照样绿（函数体文本都在）。
    expect(
      clientEntryOf(bodies, createAccountBody, 'deveco'),
      'deveco 的 browser 入口只剩死分支（判据被 `&&` / `||` 包住或永假）⇒ 点按钮实际走不到它',
    ).toBe('early-return')
  })
})

/**
 * 客户端全部函数体，外加 `createAccount` 自己的那一个（按引用区分）。
 *
 * ⚠️ `createAccount` 必须单独拿出来：它既是「落点 A」的宿主，又**不能**被当成
 * 「落点 B（独立提交函数）」—— 否则它的早退分支哪怕判据永假，函数体里那条带
 * 载荷的调用仍会让落点 B 命中，「逐家」断言对死分支就没有牙（变异实测于 2026-12-12）。
 */
function clientFunctionBodies(): { bodies: ts.Block[], createAccountBody: ts.Block | undefined } {
  const sf = ts.createSourceFile('jet-hub.js', clientSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const bodies: ts.Block[] = []
  const collect = (node: ts.Node): void => {
    if (ts.isArrowFunction(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
      if (node.body !== undefined && ts.isBlock(node.body)) bodies.push(node.body)
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)
  const createAccount = findCreateAccount(sf)
  const createAccountBody = createAccount === undefined ? undefined : blockBodyOf(createAccount)
  return {
    bodies: bodies.filter((body) => body !== createAccountBody),
    createAccountBody,
  }
}

/**
 * 某家在客户端的入口落点；`undefined` = 没有入口。
 *
 * - `'early-return'`：`createAccount` 里有判据为 `provider === '<id>'` 的**活**分支
 *   （判据不被逻辑运算包裹），且该函数体内有带 browser 载荷的 `account.create`；
 * - `'submit-function'`：`createAccount` **之外**的某个函数体内有带 browser 载荷的调用。
 */
function clientEntryOf(
  bodies: ts.Block[],
  createAccountBody: ts.Block | undefined,
  id: string,
): 'early-return' | 'submit-function' | undefined {
  if (createAccountBody !== undefined
    && hasProviderEarlyReturn(createAccountBody, id)
    && hasBrowserCreateCall(createAccountBody, id)) {
    return 'early-return'
  }
  if (bodies.some((body) => hasBrowserCreateCall(body, id))) return 'submit-function'
  return undefined
}

/** 找 `const createAccount = async () => { … }` 的箭头函数（本仓库既有 AST 守卫的同款遍历）。 */
function findCreateAccount(sf: ts.SourceFile): ts.ArrowFunction | undefined {
  let found: ts.ArrowFunction | undefined
  const walk = (node: ts.Node): void => {
    if (found !== undefined) return
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'createAccount'
      && node.initializer !== undefined
      && ts.isArrowFunction(node.initializer)
    ) {
      found = node.initializer
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return found
}
