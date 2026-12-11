import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FIBER_STATE_DISPOSED,
  FIBER_STATE_FAILED,
  FIBER_STATE_UNLOADING,
  isInactiveFiberState,
  MultiAccountRefreshScheduler,
} from '../../src/refresh-scheduler.js'

/**
 * 多账号续期调度的**武装时机**回归（Gitee issue IKJOZB）。
 *
 * ## 被修的缺陷
 *
 * 原先的武装逻辑写在 `src/index.ts` 里，形态是：
 *
 * ```ts
 * pool.listAllAccounts().then(accounts => {
 *   if (accounts.length === 0) return          // ← 空池直接返回
 *   void refreshAllCredentials()
 *   const refreshTimer = setInterval(...)
 * })
 * ```
 *
 * 冷启动时账号池为空是很常见的情形（新用户、或用户刚删光账号），此时**整个
 * 调度器不被创建**；而 `addAccount` 之后**没有任何重新武装的路径** ——
 * 登录成功的账号在本会话内**永远不会被主动续期**，只剩「请求内按需续期」。
 * 更糟的是这条 `return` 分支一句话都不记，用户与日志都看不到。
 *
 * ## 本文件锁的四件事
 *
 * 1. **无条件武装**：池为空也必须创建定时器（空池是「等待首账号入库」的正常态，
 *    不是「不需要调度」）；
 * 2. **首轮立即跑**：不依赖第一轮定时器（issue !IKIRTT 的既有约定）；
 * 3. **空池下轮重试**：即使某个极端路径让定时器在空池下空转，也不能静默放弃；
 * 4. **入库即武装**：`notifyAccountAdded()` 能从「未武装」变「已武装」——
 *    这正是 issue 里「之后没有重新武装的路径」那一条。
 */

/** 记录每一次 refresh 调用时刻的替身。 */
function makeRefreshLog(): { calls: number; refresh: () => Promise<void> } {
  const box = { calls: 0, refresh: async (): Promise<void> => { box.calls += 1 } }
  return box
}

describe('MultiAccountRefreshScheduler：冷启动空池也必须武装（issue IKJOZB）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('池为空时依然武装定时器（无限条件 return 这条路径）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => true,
    })
    await scheduler.start()

    expect(scheduler.isArmed()).toBe(true)
    // 首轮即使池为空也要跑一次：那一轮的作用是「对账」，且它是唯一能发现
    // 「池刚被填充」的时机之一（另一处是 notifyAccountAdded）。
    await vi.advanceTimersByTimeAsync(1)
    expect(log.calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(log.calls).toBe(2)

    scheduler.stop()
  })

  it('启动时立刻跑一轮，不等第一个周期（issue !IKIRTT 的既有约定）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    // 不推进任何时间：首轮是 start() 内直接发起的。
    await vi.advanceTimersByTimeAsync(0)
    expect(log.calls).toBe(1)
    scheduler.stop()
  })

  it('未武装时 notifyAccountAdded 会武装（冷启动后登录的账号因此能被续期）', async () => {
    const log = makeRefreshLog()
    let empty = true
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => empty,
    })
    // 先 stop 掉，模拟「启动时因某种原因没武装」的起点。
    await scheduler.start()
    scheduler.stop()
    expect(scheduler.isArmed()).toBe(false)

    // 用户登录 → 账号入库。
    empty = false
    scheduler.notifyAccountAdded()
    await vi.advanceTimersByTimeAsync(0)

    expect(scheduler.isArmed()).toBe(true)
    expect(log.calls).toBeGreaterThanOrEqual(1)
    scheduler.stop()
  })

  it('已武装时 notifyAccountAdded 不会重复武装（不叠加定时器）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    const afterStart = log.calls

    scheduler.notifyAccountAdded()
    scheduler.notifyAccountAdded()
    // 已武装时不做事：定时器本来就在跑，重复武装会叠加出多个 interval，
    // 让所有账号的续期频率随登录次数一起翻倍。
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(log.calls).toBe(afterStart + 1)
    scheduler.stop()
  })

  it('定时器内的空池检查不会阻止下一轮（不在空池时自毁）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => true,
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    const afterInitial = log.calls
    await vi.advanceTimersByTimeAsync(3000)
    // 三轮都应发生：空池只影响日志措辞，不影响周期本身。
    expect(log.calls).toBe(afterInitial + 3)
    expect(scheduler.isArmed()).toBe(true)
    scheduler.stop()
  })

  it('stop() 之后不再有任何续期调用，且可重新 start()', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    const before = log.calls
    scheduler.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(log.calls).toBe(before)
    expect(scheduler.isArmed()).toBe(false)

    await scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(log.calls).toBe(before + 1)
    scheduler.stop()
  })

  it('refresh 抛错不会打死调度器（下一轮照常）', async () => {
    let calls = 0
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: async () => { calls += 1; throw new Error('boom') },
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      warn: () => {},
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    const afterInitial = calls
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls).toBe(afterInitial + 2)
    expect(scheduler.isArmed()).toBe(true)
    scheduler.stop()
  })

  it('isPoolEmpty 抛错也照常继续（不让一次存储异常终止续期）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => { throw new Error('store down') },
      warn: () => {},
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    const afterInitial = log.calls
    await vi.advanceTimersByTimeAsync(2000)
    expect(log.calls).toBe(afterInitial + 2)
    scheduler.stop()
  })
})

describe('MultiAccountRefreshScheduler：武装判据不依赖池内布尔（issue !IKIRTT 既有铁律）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('池非空时**不**因任何账号布尔而拒绝续期（判据只有「有没有账号」）', async () => {
    // 防止有人把 issue !IKIRTT 的循环依赖改回来：「用可能被误标的 refreshable
    // 决定要不要修正误标」。本类**看不到**账号条目，只看 isPoolEmpty 的布尔，
    // 故这条用例锁的是「续期调用确实发生了」，而不是「实现里没有某个词」。
    const log = makeRefreshLog()
    let probeCalls = 0
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      // 池里「有账号」但那些账号的 refreshable=false —— 也必须照常续期。
      isPoolEmpty: async () => { probeCalls += 1; return false },
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(probeCalls).toBeGreaterThanOrEqual(1)
    expect(log.calls).toBe(2)
    scheduler.stop()
  })
})

describe('MultiAccountRefreshScheduler：上下文失活后不得继续续期（fiber 重启竞态）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('★ 失活后的下一轮直接停表：不再调用 refresh，也不留 interval', async () => {
    const log = makeRefreshLog()
    const infos: string[] = []
    const warns: string[] = []
    let inactive = false
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      isContextInactive: () => inactive,
      info: (message) => infos.push(message),
      warn: (message) => warns.push(message),
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    const before = log.calls
    expect(before).toBeGreaterThanOrEqual(1)

    // 模拟宿主 fiber 重启交错时旧 context 进入 UNLOADING/DISPOSED。
    inactive = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(
      log.calls,
      'context 已失活但仍调用 refresh ⇒ 旧调度器没有停表',
    ).toBe(before)
    expect(scheduler.isArmed()).toBe(false)
    // ⚠️ 必须留痕：否则只会表现为“续期突然不跑”，日志无痕。
    expect(infos.some((m) => m.includes('插件上下文已失活'))).toBe(true)
    scheduler.stop()
  })

  /**
   * ★★ **失活时 `notifyAccountAdded` 不得走「补武装」那条腿**（P2-2，独立对抗审计）。
   *
   * ## 旧用例为什么没有区分力（变异实测）
   *
   * 原用例只断言**终态**：`isArmed() === false` + `refresh` 一次都没调。
   * 而终态由**两道**守卫共同决定：
   *
   * | 变异 | 结果 |
   * |---|---|
   * | 删掉 `notifyAccountAdded` 的守卫 | **0 红**（`start()` 起来后 `onTick` 的守卫又把它停掉 ⇒ 终态一模一样） |
   * | 只关 `onTick` 的守卫 | 原用例**仍绿**（`notify` 的守卫先返回了） |
   *
   * ⇒ 两个守卫**任删其一**都能满足它。那条用例对这条守卫零区分力。
   *
   * ## 修法：断言**行为路径**（这条腿有没有被走过），而不是终态
   *
   * 失活时的正确行为是**根本不进补武装分支**：`start()` 不被调用、也不打
   * 「正在补武装」那条 info。删掉守卫 ⇒ `start()` 立刻被调用 + info 立刻打印
   * ⇒ **本条用例红**（而 `onTick` 的守卫照旧会兜住终态，所以只有路径断言能红）。
   */
  it('★ 失活时通知必须**不进补武装分支**（断言 start() 未被调用 + 无补武装日志）', async () => {
    const log = makeRefreshLog()
    const infos: string[] = []
    let inactive = true
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      isContextInactive: () => inactive,
      info: (message) => infos.push(message),
    })
    // ⚠️ spy 必须在 `notifyAccountAdded()` **之前**装上：它断言的就是「这条腿
    //    有没有被走过」，而走没走过由这一次调用决定。
    const startSpy = vi.spyOn(scheduler, 'start')

    scheduler.notifyAccountAdded()
    await vi.advanceTimersByTimeAsync(0)
    expect(
      startSpy.mock.calls.length,
      '★ 失活实例被「补武装」了 ⇒ 热重载后旧实例会带着死 ctx 复活，'
      + '与新实例并发轮换同一批一次性 RT',
    ).toBe(0)
    expect(
      infos.some((m) => m.includes('正在补武装')),
      '★ 补武装分支被走进去了（日志已打出）—— 即使 onTick 的守卫随后把它停掉，'
      + '这条路径本身就是缺陷',
    ).toBe(false)
    // 终态照旧（这一半是旧用例的原文，保留但**不再是**唯一判据）。
    expect(scheduler.isArmed()).toBe(false)
    expect(log.calls).toBe(0)
    inactive = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(log.calls).toBe(0)
    startSpy.mockRestore()
  })

  it('对照：未失活时该通知**必须**补武装（守卫不得把正常路径一起关掉）', async () => {
    const log = makeRefreshLog()
    const infos: string[] = []
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      isContextInactive: () => false,
      info: (message) => infos.push(message),
    })
    scheduler.notifyAccountAdded()
    await vi.advanceTimersByTimeAsync(0)
    expect(scheduler.isArmed(), '未失活却没补武装 ⇒ issue IKJOZB 那条路径又断了').toBe(true)
    expect(infos.some((m) => m.includes('正在补武装'))).toBe(true)
    expect(log.calls).toBe(1)
    scheduler.stop()
  })

  it('缺省不传探测时保持既有行为（旧的直接 apply / root fiber 路径不回归）', async () => {
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(log.calls).toBe(1)
    scheduler.stop()
  })
})

/**
 * issue #20：首轮延迟（生产 15s）。
 *
 * 宿主启动时立即对全量账号续期会和启动路径抢网络/存储；延迟只作用于首轮，
 * 周期定时器仍须立刻武装，且延迟期间 `stop()` 必须能取消。
 */
describe('MultiAccountRefreshScheduler：首轮延迟（issue #20）', () => {
  afterEach(() => { vi.useRealTimers() })

  it('★★ initialDelayMs 之前不跑首轮，之后跑一轮，周期照常', async () => {
    vi.useFakeTimers()
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      initialDelayMs: 500,
    })
    await scheduler.start()
    expect(scheduler.isArmed()).toBe(true)
    await vi.advanceTimersByTimeAsync(499)
    expect(log.calls).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(log.calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(log.calls).toBe(2)
    scheduler.stop()
    vi.useRealTimers()
  })

  it('★★ 延迟期间 stop() 取消首轮（不留幽灵定时器）', async () => {
    vi.useFakeTimers()
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      initialDelayMs: 500,
    })
    await scheduler.start()
    scheduler.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(log.calls).toBe(0)
    expect(scheduler.isArmed()).toBe(false)
    vi.useRealTimers()
  })

  it('默认（不传 initialDelayMs）仍是立即跑首轮——既有 IKIRTT 契约不变', async () => {
    vi.useFakeTimers()
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(log.calls).toBe(1)
    scheduler.stop()
    vi.useRealTimers()
  })
  it('★★ 延迟期间重复 start() 仍只跑一次首轮（幂等）', async () => {
    vi.useFakeTimers()
    const log = makeRefreshLog()
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: log.refresh,
      intervalMs: 1000,
      isPoolEmpty: async () => false,
      initialDelayMs: 500,
    })
    await scheduler.start()
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(500)
    expect(log.calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(log.calls).toBe(2)
    scheduler.stop()
  })
})

describe('空池留痕（issue IKJOZB 的另一半）', () => {
  afterEach(() => { vi.useRealTimers() })

  it('★★ 空池也要记一条 info（否则调度坏了用户完全没有线索）', async () => {
    vi.useFakeTimers()
    const infos: string[] = []
    const scheduler = new MultiAccountRefreshScheduler({
      refresh: async () => {},
      intervalMs: 1000,
      isPoolEmpty: async () => true,
      info: (message) => infos.push(message),
    })
    await scheduler.start()
    expect(infos.some((m) => m.includes('账号池为空'))).toBe(true)
    scheduler.stop()
  })
})

/**
 * ★★ **在飞的那一轮必须能被叫停**（AGENTS.md §4.6 的显式要求）。
 *
 * ## 缺陷（真 fiber 探针实测）
 *
 * `stop()` 原先只清定时器。可一轮 `refreshAllCredentials()` 是**逐 provider 串行
 * 发网络请求**（真实可达数十秒），`stop()` 往往落在「某一家还在飞」的时候。
 * 探针：首轮卡在 `codearts.refreshAll` 上 → `fiber.dispose()` → 放行 ⇒
 * 仍然跑完了 `["codearts:end","buddy","buddy","trae"]` —— **四个条目全部在卸载
 * 之后**才被调用，每一个都在拿已失活的 ctx 读 `ctx.credentials`。
 *
 * ## 判据为什么是「后续条目一个都没被调」
 *
 * 只断言「当前这一项收尾了」是**同义反复**（它本来就卡在 `await` 里）。
 * 有区分力的是**后面那些条目**：叫停生效 ⇒ 循环在**下一个条目之前** `break`；
 * 没生效 ⇒ 它们会照旧被逐个调用（正是探针里那串 `buddy` / `trae`）。
 */
describe('★★ §4.6：在飞的那一轮必须能在条目之间被叫停', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /** 与生产同构的一轮：**每个条目之前**查一次 `shouldContinue()`。 */
  function makeGatedRound(
    scheduler: { shouldContinue(): boolean },
    log: string[],
    gate: Promise<void>,
  ): () => Promise<void> {
    return async () => {
      for (const tag of ['a', 'b', 'c']) {
        if (!scheduler.shouldContinue()) {
          log.push(`切在:${tag}`)
          break
        }
        log.push(tag)
        // 第一个条目卡住：`stop()` 就落在这个窗口里（与探针的 codearts 同构）。
        if (tag === 'a') await gate
      }
    }
  }

  it('★★ 卡在第一个条目时 stop() ⇒ 放行后**后续条目一个都不许被调**', async () => {
    const log: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let scheduler!: MultiAccountRefreshScheduler
    scheduler = new MultiAccountRefreshScheduler({
      // ⚠️ 转发而非直接引用（`scheduler` 在构造参数里还没赋值）。
      refresh: () => makeGatedRound(scheduler, log, gate)(),
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    // ⚠️ **不能 `await start()`**：首轮会卡在 gate 上，await 会挂到用例超时。
    void scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(log, '首轮没跑到第一个条目（用例前提不成立）').toEqual(['a'])

    // 卸载：`ctx.effect` 的回收函数会调它（此时 `a` 仍在飞）。
    scheduler.stop()
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(
      log,
      '★ stop() 只清定时器是不够的 —— 在飞的那一轮继续把 b/c 做完，'
      + '真机上就是拿已失活的 ctx 打满 inactive context',
    ).toEqual(['a', '切在:b'])
    expect(scheduler.isArmed()).toBe(false)
  })

  it('★★ stop() 之后**重新武装**，新一轮必须完整跑完（防「一次 stop 永久停」）', async () => {
    const log: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let scheduler!: MultiAccountRefreshScheduler
    scheduler = new MultiAccountRefreshScheduler({
      refresh: () => makeGatedRound(scheduler, log, gate)(),
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    void scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    scheduler.stop()
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(log, '叫停未生效（前提不成立）').toEqual(['a', '切在:b'])

    // 再次武装：`stopped` 必须已在上一轮的 `finally` 里复位。
    void scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(
      log,
      '★ 一次 stop() 把之后的每一轮都停死了（标志没在 finally 复位）⇒ '
      + '调度器「已武装」却什么都不刷，日志里只有常规输出',
    ).toEqual(['a', '切在:b', 'a', 'b', 'c'])
    scheduler.stop()
  })

  it('对照：不 stop() 时一轮必须**完整跑完**（既有语义不得被本次修复改变）', async () => {
    const log: string[] = []
    let scheduler!: MultiAccountRefreshScheduler
    scheduler = new MultiAccountRefreshScheduler({
      refresh: () => makeGatedRound(scheduler, log, Promise.resolve())(),
      intervalMs: 1000,
      isPoolEmpty: async () => false,
    })
    await scheduler.start()
    expect(log).toEqual(['a', 'b', 'c'])
    scheduler.stop()
  })
})

/**
 * ★★ **`FiberState` 的编译期对账**（P2-3，独立对抗审计）。
 *
 * ## 缺陷形态（变异实测：全量 **60 条全绿**）
 *
 * 接线层原先把失活态写成裸字面量 `state === 3 || state === 4 || state === 5`：
 *
 * | 变异 | 后果 | 全量 |
 * |---|---|---|
 * | `state !== 2`（把 ACTIVE 当失活的反面） | 启动首轮就停表、整会话不续期 | 绿 60 |
 * | `3` 写成 `0`（判据落到 `PENDING`） | 同上 | 绿 60 |
 *
 * ⇒ **用例看不见「判据与上游枚举对不对得上」**，只有编译器能看见，
 * 故真正的守卫是 `refresh-scheduler.ts` 里 `const X: FiberState = 3` 那几个
 * **赋值断言**（把 `3` 改成 `2` ⇒ `tsc` 当场 TS2322）。
 *
 * 本段的真值表是**行为侧**的补充：它锁住「哪些状态算失活」这个**语义**，
 * 防止有人为了「让编译过」把常量改成别的合法成员（那是编译期查不出来的）。
 */
describe('★★ FiberState 对账：失活态只认 FAILED / DISPOSED / UNLOADING', () => {
  /** 上游枚举（`@deepseek-ai/cordis` 的 `FiberState`，const enum ⇒ 运行时无值，故写死）。 */
  const STATES: ReadonlyArray<readonly [string, number, boolean]> = [
    ['PENDING', 0, false],
    ['LOADING', 1, false],
    ['ACTIVE', 2, false],
    ['FAILED', 3, true],
    ['DISPOSED', 4, true],
    ['UNLOADING', 5, true],
  ]

  it.each(STATES)('★ %s(%i) ⇒ 失活 = %s', (_name, state, inactive) => {
    expect(
      isInactiveFiberState(state as Parameters<typeof isInactiveFiberState>[0]),
      'ACTIVE/PENDING/LOADING 被判成失活 ⇒ **启动首轮**永远不跑（issue !IKIRTT 的主修法失效）；'
      + '反过来漏认失活态 ⇒ 旧 fiber 每 30 分钟拿死 ctx 打一轮 inactive context',
    ).toBe(inactive)
  })

  it('★ 三个常量必须与上游枚举逐位对齐（这是 tsc 报错之外的最后一道显式旁证）', () => {
    // 这四条断言**故意**用裸数字：它们记录的是「上游此刻的真值」。
    // 上游漂移时 tsc 会先报错（常量标注成 FiberState），本断言是第二道旁证。
    expect(FIBER_STATE_FAILED).toBe(3)
    expect(FIBER_STATE_DISPOSED).toBe(4)
    expect(FIBER_STATE_UNLOADING).toBe(5)
  })
})
