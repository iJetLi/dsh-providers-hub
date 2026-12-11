import type { FiberState } from '@deepseek-ai/cordis'

/**
 * 多账号**静默续期调度**的武装时机（Gitee issue IKJOZB 的真实缺陷）。
 *
 * ## 为什么不能把这段逻辑留在 `src/index.ts` 里
 *
 * 它原先就是 `apply()` 里的一段闭包，形态为：
 *
 * ```ts
 * pool.listAllAccounts().then(accounts => {
 *   if (accounts.length === 0) return          // ← 缺陷在这
 *   void refreshAllCredentials()
 *   const refreshTimer = setInterval(...)
 * })
 * ```
 *
 * 这段代码**无法单测**（要起整个插件上下文），于是 issue !IKIRTT 的回归用例
 * 只能在**源码文本**上做断言 —— 那条断言顺带把「空池就 return」这个错误形态
 * 一起固化了下来（见 `tests/unit/refresh-bootstrap-wiring.spec.ts` 的说明）。
 * 抽成本类之后，「武装时机」终于是**行为**可测的。
 *
 * ## 被修的缺陷（issue IKJOZB）
 *
 * 冷启动时账号池为空是**正常态**（新用户、刚删光账号、刚清过存储）。此时
 * 上面的 `return` 让**整个调度器不被创建**，而 `addAccount`（登录成功调用的
 * 那一步）**没有任何重新武装的路径** ⇒ 该会话内冷启动之后登录的账号
 * **永远不会被主动续期**，只剩「请求内按需续期」；凭据悄悄过期，面板却仍显示
 * 「可自动续期」。且这条 `return` 分支一句话都不记 —— 日志无痕。
 *
 * ## 修法：三条同时成立
 *
 * 1. **无条件武装**：空池也建定时器。空池是「等待首账号入库」的正常态，
 *    不是「不需要调度」；
 * 2. **入库即武装**（{@link MultiAccountRefreshScheduler.notifyAccountAdded}）：这是 issue
 *    里点名缺失的那条「重新武装的路径」；
 * 3. **空池下轮重试**：{@link MultiAccountRefreshScheduler.onTick} 里判空后仍保留定时器，
 *    所以即使通知因任何原因没送到，下一个周期也会自己恢复 —— 两条防线互补。
 *
 * ⚠️ **判据只有「池里有没有账号」**，**不看** `refreshable` / `enabled`
 * （issue !IKIRTT 的铁律）：这个调度器存在的意义之一恰恰是去修正被误标的
 * `refreshable`；「用可能被误标的字段决定要不要修正误标」是循环依赖。
 * 故本类**刻意不接收账号条目**，只接收一个 `isPoolEmpty` 布尔。
 */

/**
 * Cordis `FiberState` 的**已知失活态**（**编译期**与上游枚举对账的落点）。
 *
 * ## 为什么需要这三行（2026-12-11 独立对抗审计的 P2-3）
 *
 * 接线层原先直接写裸字面量 `state === 3 || state === 4 || state === 5`（注释里
 * 手抄了「FAILED(3) / DISPOSED(4) / UNLOADING(5)」）。上游把枚举改一位、
 * 或有人手滑把 `3` 打成 `0`，**编译器一句话都不说**，后果是：
 *
 * - 判据落在 `PENDING(0)` 上 ⇒ **启动首轮就停表** ⇒ 整会话不续期；
 * - 判据偏一位 ⇒ 失活态认不出来 ⇒ 旧 fiber 每 30 分钟拿死 ctx 打一轮
 *   `inactive context`（正是本文件要防的那一格）。
 *
 * 两者都**只在日志里留一条 info / warn**，是本仓库最典型的静默失效。
 * 变异实测：把 `state !== 2` 当失活 ⇒ 全量 **60 条全绿**；把 `3` 写成 `0`
 * ⇒ 同样 **60 条全绿**（用例只能看见行为，看不见「判据和枚举对不对得上」）。
 *
 * ## 修法：**成员字面量断言** + 消费点只用常量
 *
 * ### ⚠️ 先说两个反直觉的实测（都别照抄）
 *
 * `FiberState` 是数值枚举（`PENDING=0 / LOADING=1 / ACTIVE=2 / FAILED=3 /
 * DISPOSED=4 / UNLOADING=5`）。
 *
 * 1. **「标成枚举类型 + 写数字」挡不住漂移**：数值枚举的成员字面量互相可赋值 ⇒
 *    `const FAILED: FiberState = 2` 是**合法 TS**（它只是指向 `ACTIVE`），
 *    `tsc` 退出码 **0**（本机实测）。即断言与名字的对应关系**没有被检查**。
 * 2. **const enum 的成员不能出现在 `typeof` 里**：`typeof FiberState.FAILED`
 *    报 **TS2475**（「const enum 只能用于属性/下标访问、import/export 右侧或
 *    type query」——而 type query 只认枚举命名空间本身）。实测。
 *
 * 也不能改成**值**导入再写 `FiberState.FAILED`：`tsc` 会把成员内联、把导入整条
 * 消除（构建产物里 `cordis` 零命中），但 **vitest/esbuild 直接吃 `src/`**、不做
 * const enum 内联 ⇒ 运行时 `FiberState` 是 `undefined` ⇒ 整份 spec 在
 * `Cannot read properties of undefined (reading 'FAILED')` 上**直接失败**（实测）。
 * cordis 的运行时**确实没有**这个导出（`'FiberState' in module === false`）。
 *
 * ### 真正能挡住漂移、且零运行时的形态：**成员类型标注**
 *
 * ```ts
 * const ASSERT_FAILED_IS_3: FiberState.FAILED = 3
 * ```
 *
 * 左边是**成员类型**（`FiberState.FAILED`，在**类型位置**对 const enum 合法 ⇒
 * 只需 `import type`，运行时零依赖），它的成员字面量是 `3` ⇒
 *
 * - 上游 `FAILED` 仍是 3 ⇒ 通过；
 * - 我们把 `3` 打成 `2`（或上游把 `FAILED` 改成 2）⇒ **TS2322
 *   「Type '2' is not assignable to type 'FiberState.FAILED'」**，`tsc` 退出码 2。
 *
 * 而下面导出的三个常量**就是从断言值派生**的 ⇒ 断言是**承重**的，不是一组
 * 没人用的装饰（否则断言与使用脱钩，那正是这条守卫最容易做废的形态）。
 *
 * ⚠️ **断言与消费必须同源**：`index.ts` 的 `isContextInactive` 只能调
 * {@link isInactiveFiberState}，不能再写裸字面量。
 * `tests/unit/refresh-scheduler.spec.ts` 的「FiberState 对账」段另有行为级
 * 真值表（`ACTIVE(2)` **不是**失活、`PENDING(0)` 也不是）。
 */
const ASSERT_FAILED_IS_3: FiberState.FAILED = 3
const ASSERT_DISPOSED_IS_4: FiberState.DISPOSED = 4
const ASSERT_UNLOADING_IS_5: FiberState.UNLOADING = 5

export const FIBER_STATE_FAILED: FiberState = ASSERT_FAILED_IS_3
export const FIBER_STATE_DISPOSED: FiberState = ASSERT_DISPOSED_IS_4
export const FIBER_STATE_UNLOADING: FiberState = ASSERT_UNLOADING_IS_5

/**
 * 该 fiber 状态是否**确定不可再用**（`true` = 已失活）。
 *
 * 只认 FAILED / DISPOSED / UNLOADING 三态：`PENDING` / `LOADING` 只是「还没起来」，
 * 此时 `ctx.credentials` 仍在，把它当失活会让**启动首轮**（issue !IKIRTT 的主修法）
 * 永远不跑。
 */
export function isInactiveFiberState(state: FiberState): boolean {
  return state === FIBER_STATE_FAILED
    || state === FIBER_STATE_DISPOSED
    || state === FIBER_STATE_UNLOADING
}

/** 续期调度器的依赖（全部可注入，便于用假定时器做行为测试）。 */
export interface RefreshSchedulerOptions {
  /**
   * 一轮续期（通常是 `index.ts` 里遍历 `wiredRefreshTargets()` 的那个函数）。
   *
   * ⚠️ 它**不得抛错**才算合规（调用方内部逐 provider try）；若它抛了，
   * 本类只记一条 warn 并继续下一轮 —— 一次异常绝不能让调度器停摆。
   *
   * ⚠️ 它应当**在每个条目之前**调用 {@link MultiAccountRefreshScheduler.shouldContinue}
   * 并在 `false` 时立刻 `break`：否则 `stop()` 只能让「下一轮」不来，
   * **在飞的这一轮**会继续把剩余 provider 全部做完（§4.6 的「在飞那一轮」）。
   */
  refresh: () => Promise<void>
  /** 续期周期（毫秒）。 */
  intervalMs: number
  /**
   * 「池里现在有没有账号」。
   *
   * 只用于**可观测性**与「空池时多记一条日志」，**不参与是否武装的决策**
   * —— 这正是 issue IKJOZB 的修法要点（武装与池内容解耦）。
   */
  isPoolEmpty: () => Promise<boolean>
  /**
   * 判断当前插件 context 是否已失活（`false` = 仍可用）。
   *
   * ⚠️ 宿主 fiber 重启时，旧实例的 `ctx.effect` 未必能在下一轮 30 分钟定时器
   * 触发前完成回收；若继续调用 refresh，会从旧 context 读取 `ctx.credentials`
   * 并每 30 分钟重复报 `cannot get required service "credentials" in inactive
   * context`。这里是**防御性停表**，不是替代 `ctx.effect` 的正确回收路径。
   *
   * ⚠️ 只允许回传「已确定失活」的布尔；探测异常按可用处理（见
   * {@link MultiAccountRefreshScheduler.contextInactive}），不能因为一次探测
   * 抖动就让正常续期停摆。缺省 = 不探测（保持直接 `apply(ctx)` / root fiber
   * 的既有路径）。
   */
  isContextInactive?: () => boolean
  /**
   * 首轮延迟（毫秒，默认 0 = 立即跑）。
   *
   * ⚠️ 为什么需要（issue #20）：宿主启动时插件与其它插件并发初始化，**立即**
   * 对全部账号发续期请求会和启动路径抢网络/凭据存储；冷启动日志里常见
   * 一串 `fetch failed`，随后 30 分钟后才重试。给一个短延迟（生产 15s）
   * 让启动先完成，再跑首轮。
   *
   * ⚠️ 默认必须是 0：既有行为（issue !IKIRTT「重启后立刻修正过期」）依赖
   * 首轮立即跑；只有生产接线显式传非 0。
   */
  initialDelayMs?: number
  /** 日志出口；缺省时静默（单测友好）。 */
  warn?: (message: string) => void
  info?: (message: string) => void
}

/**
 * 静默续期调度器：**无条件**武装定时器，并在账号入库时补一次武装。
 *
 * 生命周期与插件一致：`start()` 一次、`stop()` 一次（由 `ctx.effect` 回收）。
 */
export class MultiAccountRefreshScheduler {
  /** 当前定时器；`undefined` 表示未武装。 */
  private timer: ReturnType<typeof setInterval> | undefined
  /** 首轮延迟定时器（`initialDelayMs > 0` 时存在）。 */
  private startupTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * 一轮是否正在跑。
   *
   * ⚠️ 必须防重入：`refreshAllCredentials()` 会真的发网络请求（可达数十秒），
   * 而 `notifyAccountAdded()` 可能在此期间被一次登录触发。没有这道闸门时，
   * 一轮还没跑完就叠上第二轮，同一批账号会被并发续期两次 —— 而各家续期都会
   * **轮换 refresh_token**，并发续期存在「后写的把先写的新 token 覆盖成已失效
   * 的旧 token」的风险。宁可晚一轮，也不并发。
   */
  private running = false
  /**
   * 已在飞的那一轮**是否被叫停**（`true` = 不许再开始下一个条目）。
   *
   * ## 为什么只 `clearInterval` 不够（§4.6 的「在飞那一轮」）
   *
   * `stop()` 原先只清两个定时器。而一轮 `refreshAllCredentials()` 要**逐个 provider**
   * 串行发网络请求（真实可达数十秒），`stop()` 极可能落在**这一轮还卡在
   * 某一个 provider 的 `refreshAll()` 上**的时候。
   *
   * 真 fiber 探针实测（`fiber.dispose()` 卡在首轮的 `codearts.refreshAll` 上，
   * 放行后继续跑）：`["codearts:end","buddy","buddy","trae"]` —— **四个条目
   * 全部在卸载之后**才被调用，每一个都在拿**已失活**的 ctx 去读
   * `ctx.credentials` ⇒ 真机上就是一串 `inactive context`（≤12 条/轮）。
   *
   * ⇒ 定时器只是「下一次不再来」；**在飞的那一轮**必须能在**条目之间**被叫停。
   *
   * ## 语义（两条，缺一不可）
   *
   * 1. `stop()` 置位（**幂等**，多次调用安全）；
   * 2. {@link onTick} 的 `finally` **复位** —— 否则一次 `stop()` 会把它之后的
   *    **所有**轮都停掉（「一次 stop 永久停」）。⚠️ **只在 `finally` 复位**，
   *    `start()` 刻意**不**复位：复位点必须挂在「一轮真的跑完了」这个事实上，
   *    否则会掩盖「这一轮被叫停过」这条信息，也让「重新 start 后第一轮是否
   *    完整」变成无法区分的一格（变异 M2 就是靠这一格红的）。
   */
  private stopped = false

  constructor(private readonly options: RefreshSchedulerOptions) {}

  /**
   * 读取 context 失活探测。
   *
   * ⚠️ 探测函数抛错按「仍可用」处理：一次探测异常不能成为正常续期停摆的理由；
   * 若 context 真的已失活，下一轮 `refresh()` 会照常暴露原始错误，方便归因。
   */
  private contextInactive(): boolean {
    if (this.options.isContextInactive === undefined) return false
    try {
      return this.options.isContextInactive() === true
    } catch (error) {
      this.options.warn?.(
        `[jet-hub] 判断插件 context 是否失活失败（本轮按可用处理）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  }

  /**
   * 武装调度器：**立即跑一轮**，然后每 `intervalMs` 一轮。
   *
   * ⚠️「立即先跑一轮」是 issue !IKIRTT 的主缺陷修法，必须保留：短寿命 provider
   * （cline 1 小时、codearts 约 2 小时、raccoon 3 小时）的凭据在宿主关闭期间
   * 早就到期了，只挂 `setInterval` 会让它们重启后**最长 30 分钟**一直显示
   * 「已过期」、积分行一直 401。
   *
   * 重复 `start()` 是安全的（幂等），但**不会**因此跑出两个定时器。
   */
  async start(): Promise<void> {
    if (this.timer !== undefined) return
    // ⚠️ **先武装、再跑首轮**：反过来的话，首轮内部 `await` 期间若有人调用
    // `notifyAccountAdded()`，会因为「还没武装」而再起一个定时器，导致叠加。
    this.timer = setInterval(() => void this.onTick(), this.options.intervalMs)
    // 不拦住进程退出（与仓库既有的 `refreshTimer.unref?.()` 一致）。
    const unrefable = this.timer as unknown as { unref?: () => void }
    unrefable.unref?.()
    this.options.info?.(
      `[jet-hub] 多账号续期调度器已武装（每 ${Math.max(1, Math.round(this.options.intervalMs / 60_000))} 分钟一轮）`,
    )
    // ⚠️ `Math.max(0, NaN)` 仍是 NaN（setTimeout(NaN) 会立即跑，与默认同义但
    // 语义含糊）；显式只接受有限数，其余按 0。
    const requested = this.options.initialDelayMs
    const initialDelayMs = typeof requested === 'number' && Number.isFinite(requested)
      ? Math.max(0, requested)
      : 0
    if (initialDelayMs === 0) {
      await this.onTick({ initial: true })
      return
    }
    /**
     * ⚠️ 只延迟**首轮**，周期定时器已经武装 —— 否则「延迟期间账号入库」的
     * `notifyAccountAdded()` 会看到未武装而再起一个定时器（与上面同一条竞态）。
     */
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined
      void this.onTick({ initial: true })
    }, initialDelayMs)
    const unrefableStartup = this.startupTimer as unknown as { unref?: () => void }
    unrefableStartup.unref?.()
    this.options.info?.(`[jet-hub] 首轮续期延后 ${initialDelayMs}ms（等宿主启动完成）`)
  }

  /**
   * 停表。可再次 `start()` 重新武装；**幂等**（重复调用安全）。
   *
   * ⚠️ 除了清定时器，还必须置 {@link stopped}：一轮若正卡在某个 provider 的
   * `refreshAll()` 上，`clearInterval` 对它没有任何作用 —— 详见该字段的说明。
   */
  stop(): void {
    // ⚠️ 先置位、再清定时器：反过来的话，清完之后、置位之前若恰好有一轮
    // 从 `await` 里醒来，它会继续把剩余条目做完（正是本字段要防的窗口）。
    this.stopped = true
    if (this.startupTimer !== undefined) {
      clearTimeout(this.startupTimer)
      this.startupTimer = undefined
    }
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * 本轮**是否还允许继续**（`false` = 已 `stop()`，请立刻收手）。
   *
   * 给 `refresh()` 实现用：它通常是一个 `for` 循环（`wiredRefreshTargets()`），
   * 必须在**每个条目之前**查一次 —— 只查一次（循环外）等价于没查：`stop()` 落在
   * 「第一个 provider 还在飞」的时候，后面 12 个照样会被叫起来。
   *
   * ⚠️ 返回 `true`（继续）是**默认**：没有 `stop()` 时一轮必须跑完 —— 这条既有
   * 语义**不得**被本次修复改变（正常路径用例与全量用例都依赖它）。
   */
  shouldContinue(): boolean {
    return !this.stopped
  }

  /** 是否已武装（供接线断言与日志使用）。 */
  isArmed(): boolean {
    return this.timer !== undefined
  }

  /**
   * 账号入库通知（登录成功、导入、恢复备份等）。
   *
   * ⚠️ 这是 issue IKJOZB 点名缺失的那条「重新武装的路径」：冷启动空池时
   * 定时器其实已经武装了（见 {@link start}），所以这里通常**什么都不做**；
   * 它的价值在于「定时器因任何原因不在跑」时把调度救回来 —— 例如启动阶段的
   * 存储异常、或未来有人改动了 `stop()` 的时机。
   *
   * ⚠️ 已武装时**必须直接返回**：重复武装会叠加出多个 interval，让所有账号的
   * 续期频率随登录次数翻倍。
   */
  notifyAccountAdded(): void {
    if (this.contextInactive()) {
      this.options.info?.('[jet-hub] 插件上下文已失活：忽略账号入库通知，不补武装旧实例调度器')
      return
    }
    if (this.timer !== undefined) return
    this.options.info?.('[jet-hub] 检测到账号入库而续期调度器未武装，正在补武装')
    // 不 await：调用方（`AccountPool.addAccount`）不该为「补一次调度」付出延迟，
    // 而 start() 内部的首轮本身是 fire-and-forget 语义（错误已内部消化）。
    void this.start()
  }

  /**
   * 一轮：判空 → 续期 → 记录。
   *
   * ⚠️ **空池时绝不 `stop()` / `clearInterval`**：那是 issue IKJOZB 的原始形态
   * （把「暂时没有账号」当成「不需要调度」）。空池只影响日志措辞。
   *
   * 参数只为可读性存在（首轮与后续轮同一实现，避免两处漂移）。
   */
  private async onTick(context?: { initial: boolean }): Promise<void> {
    if (this.contextInactive()) {
      // ⚠️ 这是旧实例兜底，不是替代 `ctx.effect`：context 确定失活后立刻停表，
      // 不让旧 fiber 每 30 分钟用失效的 `ctx.credentials` 报一轮错。
      this.options.info?.(
        '[jet-hub] 插件上下文已失活：停止旧实例续期调度器'
        + `（${context?.initial === true ? '首轮' : '周期轮'}未执行）`,
      )
      this.stop()
      return
    }
    if (this.running) {
      this.options.warn?.('[jet-hub] 上一轮续期尚未结束，跳过本轮')
      return
    }
    this.running = true
    try {
      const empty = await this.probeEmpty()
      if (empty) {
        // ⚠️ 这里**必须留痕**：issue IKJOZB 的一半伤害来自「日志无痕」——
        // 用户看到「可自动续期」却永远不续，且没有任何线索。
        // 措辞要能让人区分「正常等待」与「调度坏了」。
        this.options.info?.(
          context?.initial === true
            ? '[jet-hub] 账号池为空：续期调度器已武装并等待首个账号入库（后续每 30 分钟复查）'
            : '[jet-hub] 账号池仍为空，本轮无可续期账号（调度器保持武装）',
        )
      }
      await this.options.refresh()
    } catch (error) {
      this.options.warn?.(
        `[jet-hub] 一轮续期失败（调度器保持武装，下轮重试）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.running = false
      /**
       * ⚠️ **必须复位** {@link stopped}：`stop()` 置位是为了叫停**在飞**的这一轮，
       * 而一轮已经收尾了 ⇒ 这个「叫停」的使命结束。不复位的后果是**一次 stop 永久
       * 停**：之后即使明确 `start()` 重新武装，`refresh()` 的循环判据仍然是
       * `false` ⇒ 每一轮都在第一个条目之前 `break` ⇒ **静默地什么都不刷**
       * （日志里只有一条「调度器已武装」的常规输出）。
       *
       * ⚠️ 复位点**只能**在这里（不要搬进 `start()`）：见 `stopped` 字段的说明。
       */
      this.stopped = false
    }
  }

  /**
   * 探测空池；**异常一律当「非空」**。
   *
   * ⚠️ 不能把异常当空池：那会让一次存储抖动走进「空池等待」的日志措辞里，
   * 掩盖真正的问题。也不能据此停止续期 —— `refreshAll` 内部自己会读池，
   * 读不到时逐账号失败并各自留日志，比在这里静默跳过更可诊断。
   */
  private async probeEmpty(): Promise<boolean> {
    try {
      return await this.options.isPoolEmpty()
    } catch (error) {
      this.options.warn?.(
        `[jet-hub] 读取账号池失败（本轮照常续期）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  }
}
