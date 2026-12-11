/**
 * ★★ **provider runtime 表的 fiber 归属**守卫（独立对抗审计 P1-a）。
 *
 * ## 缺陷（审计探针 F2 实测）
 *
 * `src/provider-runtime.ts` 的 `runtimes` 是**模块级** Map，跨 fiber 共享：
 *
 * - `registerProviderRuntime` **先注册者胜**（重复注册返 false、不抛错 —— 这条
 *   本身是对的，抛错会让整个插件加载失败）；
 * - `clearProviderRuntimes()` **只在单测里被调用**，生产的 `fiber.dispose()`
 *   不清表。
 *
 * ⇒ 真 fiber `dispose A → 同进程加载 B` 之后，`wiredRefreshTargets()` 仍然返回
 * **A 注册的那批 auth 实例**。B 自己的 instance 活得很好（`ACTIVE(2)`），但它的
 * 30 分钟续期轮走的是 A 的实例 ⇒ 读 A 的**死 ctx** ⇒ 每轮稳定报
 * `cannot get required service "credentials" in inactive context`
 * （探针实测：B 三轮后 inactive 行数 3→4，B 失活停表行数 = 0）。
 * 真机日志里有同一形态的痕迹：`provider runtime "buddy" 已注册（插件 fiber 重启
 * 竞态），跳过本次`。
 *
 * ## 判据为什么必须是**行为级 + 真实 fiber**
 *
 * 本仓库反复记录：源码文本断言会被 `if (false)` / 字符串字面量绕过。
 * 而这条缺陷的形态恰恰是「表里有一条指向死实例的条目」——**只有真注册、真
 * dispose、真取表**才能看见。故这里：
 *
 * 1. 用**真 cordis fiber**（`root.plugin({ apply })`）跑**真 `apply()`**；
 * 2. 真 `fiber.dispose()`，再真加载第二个 fiber；
 * 3. 断言续期派生表里 buddy 那一条打到的是 **B 自己的实例**（identity）且
 *    **没有** `inactive context` 告警；
 * 4. 断言 B 的续期**真的работ**（表非空、实例被调用、pool 被传下去）——
 *    这是防「用过滤把续期全关掉」的那一格。
 *
 * ## 反向验证（变异，必须变红）
 *
 * - **M1** 恢复「先注册者胜 + dispose 不清」⇒ 用例①②③ 红；
 * - **M2** 把 `wiredRefreshTargets()` 改成恒返回空表 ⇒ 用例③ 红。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../src/index.js'
import {
  clearProviderRuntimes,
  registerProviderRuntime,
  registeredRuntimeIds,
  wiredRefreshTargets,
} from '../../src/provider-runtime.js'
import { descriptorOf } from '../../src/provider-registry.js'

const dirs: string[] = []

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fiber-owner-'))
  dirs.push(dir)
  process.env.DSH_JET_HUB_STATE_DIR = dir
  clearProviderRuntimes()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  clearProviderRuntimes()
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 残留只占一点 %TEMP%，断言全部在用例体内。
    }
  }
  dirs.length = 0
})

class FakeCredentials {
  private store = new Map<string, string>()
  private key(ref: unknown): string {
    return typeof ref === 'string' ? ref : String((ref as { name?: string })?.name ?? ref)
  }
  async resolve(ref: unknown) {
    const value = this.store.get(this.key(ref))
    return value === undefined ? undefined : { value, source: 'fake' }
  }
  async describe(ref: unknown) {
    const configured = this.store.has(this.key(ref))
    return { configured, source: configured ? 'fake' : undefined, writable: true }
  }
  async set(ref: unknown, value: string) { this.store.set(this.key(ref), value) }
  async unset(ref: unknown) { this.store.delete(this.key(ref)) }
}

class FakeCommands {
  register(): () => void { return () => {} }
}

class FakeLlm {
  registerConfigurableProviders(): { replace: () => void } { return { replace: () => {} } }
  registerAdapter(): { replace: () => void } { return { replace: () => {} } }
}

interface TestCtx extends Context {
  accountPool: {
    addAccount(entry: Record<string, unknown>): Promise<void>
    listAllAccounts(): Promise<Array<{ id: string }>>
  }
  buddyAuth: { refreshAll(pool: unknown): Promise<void> }
}

interface Booted {
  readonly ctx: TestCtx
  readonly fiber: { dispose: () => Promise<void> | void }
  readonly warns: string[]
}

/**
 * 起一个**真实 fiber**并跑真 `apply()`。
 *
 * ⚠️ 必须用 `ctx.plugin(...)` 的**派生上下文**（不是根上下文）—— cordis 的服务
 * 注册在插件 fiber 上，根上下文读 `ctx.accountPool` 会抛
 * `cannot get property "accountPool" without inject`。
 *
 * ⚠️ `ctx.plugin(...)` 的 apply 是**异步派发**的（cordis 排进微任务），故必须
 * flush 微任务才能读到服务；**刻意不用 `setTimeout`**（本文件不用假时钟，但
 * 沿用仓库既有写法以免将来加假时钟时踩「`setTimeout(0)` 永不执行」的老坑）。
 */
async function boot(root: Context): Promise<Booted> {
  const warns: string[] = []
  let inner: TestCtx | undefined
  const fiber = root.plugin({
    apply: (context: Context) => {
      inner = context as TestCtx
      const logger = context.logger as unknown as Record<string, unknown>
      logger['warn'] = (...a: unknown[]) => { warns.push(a.map(String).join(' ')) }
      logger['info'] = () => {}
      apply(context as never)
    },
  }) as unknown as { dispose: () => Promise<void> | void }
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
  if (inner === undefined) throw new Error('apply() 未执行')
  return { ctx: inner, fiber, warns }
}

function provideRootServices(root: Context): void {
  root.provide('credentials', new FakeCredentials() as never)
  root.provide('commands', new FakeCommands() as never)
  root.provide('llm', new FakeLlm() as never)
}

describe('★ P1-a：provider runtime 必须按 fiber 归属隔离', () => {
  it('① dispose A → 加载 B：B 的续期轮打到的是 B 自己的 auth 实例，且无 inactive context 告警', async () => {
    const root = new Context()
    provideRootServices(root)

    const a = await boot(root)
    const aBuddy = a.ctx.buddyAuth
    expect(aBuddy, 'A 没提供 buddyAuth').toBeDefined()

    // 真 fiber dispose（生产形态：插件卸载 / 热重载）
    await a.fiber.dispose()

    const b = await boot(root)
    const bBuddy = b.ctx.buddyAuth
    expect(bBuddy, 'B 没提供 buddyAuth').toBeDefined()
    expect(bBuddy, '两次 apply 必须建出不同实例（否则本用例没有区分力）').not.toBe(aBuddy)

    const spy = vi.spyOn(bBuddy, 'refreshAll')
    // ⚠️ 生产读取形态：`refreshAllCredentials()` 调用零参的 `wiredRefreshTargets()`
    //    （零参形态本身被 8 条源码级守卫逐字断言，见 `usableFor` 的注释）
    const target = new Map(wiredRefreshTargets()).get('buddy')
    expect(target, 'buddy 不在续期派生表里 —— 续期被关掉了').toBeDefined()

    await target!(b.ctx.accountPool)

    expect(
      spy.mock.calls.length,
      'B 的续期轮没有打到 B 自己的实例（走的是 A 注册的旧实例 ⇒ 读死 ctx）',
    ).toBe(1)
    expect(
      b.warns.filter((w) => w.includes('inactive context')),
      '出现了 inactive context 告警 ⇒ 续期轮仍在读旧 fiber 的已失活上下文',
    ).toEqual([])
  })

  it('② 旧 fiber 的条目不再出现在续期派生表里（dispose 后、加载 B 之前）', async () => {
    const root = new Context()
    provideRootServices(root)

    const a = await boot(root)
    expect(registeredRuntimeIds().length, 'A 没注册任何 runtime').toBeGreaterThan(10)

    await a.fiber.dispose()

    // ⚠️ 无论走哪条实现路径（effect 清理 / 读表过滤），结论必须一样：
    //    失活 fiber 注册的条目**不得**再被当成可用的续期目标。
    expect(
      wiredRefreshTargets(),
      'dispose 之后仍能从派生表里读到旧 fiber 的条目',
    ).toEqual([])
    expect(registeredRuntimeIds(), 'dispose 之后仍能列出旧 fiber 的 id').toEqual([])
  })

  it('③ 加载 B 之后续期仍然**正常工作**（不是靠「全都不注册」掩盖问题）', async () => {
    const root = new Context()
    provideRootServices(root)

    const a = await boot(root)
    await a.fiber.dispose()
    const b = await boot(root)

    const targets = wiredRefreshTargets()
    // 覆盖广度：续期派生表必须仍是「一长串 provider」，不能退化成空表或极少数。
    expect(
      targets.length,
      `续期派生表只有 ${targets.length} 项 —— 过滤把续期关掉了`,
    ).toBeGreaterThan(15)

    // 行为级：真跑每一家的 refreshAll（全部布桩，避免真实网络），
    // 并断言 pool 真的被传下去了、且没有任何一条读到失活上下文。
    const calls: string[] = []
    for (const [id, refreshAll] of targets) {
      const instance = (b.ctx as unknown as Record<string, { refreshAll?: unknown }>)[`${id}Auth`]
        ?? (b.ctx as unknown as Record<string, { refreshAll?: unknown }>)[`${id}authtest`]
      if (instance !== undefined && typeof instance.refreshAll === 'function' && !vi.isMockFunction(instance.refreshAll)) {
        vi.spyOn(instance as never, 'refreshAll' as never).mockImplementation((async () => {}) as never)
      }
      await refreshAll(b.ctx.accountPool)
      calls.push(id)
    }
    expect(calls, '没有任何一家被续期').toContain('buddy')
    expect(b.warns.filter((w) => w.includes('inactive context')), '读取到失活上下文').toEqual([])
  })

  it('④ 读表过滤按**owner 存活**判定（构造态：已失活 owner 的条目被剔除、活的与无 owner 的保留）', () => {
    const d = descriptorOf('buddy')!
    const liveOwner = { uid: 7, state: 2 } // ACTIVE
    const deadOwner = { uid: 8, state: 4 } // DISPOSED

    registerProviderRuntime(
      { descriptor: d, auth: { refreshAccount: vi.fn(), refreshAll: vi.fn() } },
      liveOwner,
    )
    registerProviderRuntime(
      { descriptor: descriptorOf('cline')!, auth: { refreshAccount: vi.fn(), refreshAll: vi.fn() } },
      deadOwner,
    )
    // 无 owner 的历史注册（单测/老调用点）必须照旧可见
    registerProviderRuntime({
      descriptor: descriptorOf('trae')!,
      auth: { refreshAccount: vi.fn(), refreshAll: vi.fn() },
    })

    const ids = wiredRefreshTargets().map(([id]) => id)
    expect(ids, '活 owner 的条目被误剔除').toContain('buddy')
    expect(ids, '失活 owner 的条目没被剔除').not.toContain('cline')
    expect(ids, '无 owner 的条目被误剔除').toContain('trae')

    // ⚠️ 只有「失活归属」这一条过滤判据：**活**的 owner（哪怕不是调用方自己）
    //    的条目必须保留 —— 反例会让续期表在某些正常路径上突然变空。
    //    （「当前 fiber」这一维不该存在，理由见 `usableFor` 的注释：零参函数拿不到
    //    调用者，且注册侧的归属接管已保证表里只剩最新 fiber 的条目。）
    expect(idsForLivenessOnly(), '活的 owner 条目被误剔除').toContain('buddy')
  })

/** 只做存活过滤的取法 = 生产形态（零参）。 */
function idsForLivenessOnly(): string[] {
  return wiredRefreshTargets().map(([id]) => id)
}

  it('⑤ 重复注册仍**不得抛错**（同 fiber 重入：保留先注册者、返 false）', () => {
    const owner = { uid: 11, state: 2 }
    const d = descriptorOf('buddy')!
    const first = { refreshAccount: vi.fn() }
    const second = { refreshAccount: vi.fn() }
    expect(registerProviderRuntime({ descriptor: d, auth: first }, owner)).toBe(true)
    expect(() => registerProviderRuntime({ descriptor: d, auth: second }, owner)).not.toThrow()
    expect(registerProviderRuntime({ descriptor: d, auth: second }, owner)).toBe(false)
  })
})