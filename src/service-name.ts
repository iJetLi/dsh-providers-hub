import type { Context } from '@deepseek-ai/cordis'

/**
 * 本插件的 cordis 服务命名空间前缀（与 profile 条目 id 一致，见 AGENTS.md）。
 */
const NAMESPACE = 'codearts-auth'

/**
 * 解析要注册的服务名：同名服务已被其他插件先注册时（cordis 先到先得、
 * 重复注册会抛 `service "<name>" has been registered at <fiber>` 并打断
 * 整个 apply()），让位到本插件命名空间名 `codearts-auth:<name>`；
 * 名字空闲时原样返回 —— 无冲突路径行为与改动前逐字节一致。
 *
 * 判据用 `ctx.get(name, false)`（strict=false）：与 provide() 的抛错条件
 * 对齐（store 中已存在键即冲突，不论注册方 fiber 是否 active）。
 * 返回值恒为已注册的 Service 实例或池对象（provide 不带 value 的极端情形
 * 无法用 get 探测，但本插件与 channel-pack 的冲突集均带 value）。
 *
 * ⚠️ strict=false 的代价：它能看到 store 里**非 ACTIVE** 的 impl
 * （见 `serviceTaken` 的注释）—— 热重载竞态下（旧 fiber 的 dispose 尚未
 * await 完、fiber 处于 UNLOADING 而 store 尚未 delete）名字会被暂让位到
 * `codearts-auth:*`。这是**有意取舍**，别改成 strict=true。
 *
 * ⚠️ 类型层未跟随：各 auth 文件的 `declare module '@deepseek-ai/cordis'` 仍
 * 只声明裸名（如 `qoderAuth: QoderAuth`）—— 让位后的实际注册名
 * `codearts-auth:qoderAuth` 在类型上不可见。本插件内没有按名读取服务的
 * 消费者，故只做注释说明，不改这些 declare module 块。
 *
 * ctx 没有 get（单测里的裸对象替身）时按空闲处理，保持旧行为。
 */
export function resolveServiceName(ctx: Context, desired: string): string {
  if (!serviceTaken(ctx, desired)) return desired
  return `${NAMESPACE}:${desired}`
}

/**
 * 取本插件自己的 accountPool：优先本插件命名空间名（冲突让位后的注册位），
 * 回退裸名 `accountPool`（无冲突时的常规注册位，也是单测直接 provide 的位）。
 *
 * 不能反过来「裸名优先」：冲突场景下裸名属于对方插件，两个池是不同
 * 存储文件（jet-hub/state.json vs channel-pack/state.json），读错池会
 * 串账号与开关状态。
 */
export function ownAccountPool<T = unknown>(ctx: Context): T | undefined {
  return (readService(ctx, `${NAMESPACE}:accountPool`) ?? readService(ctx, 'accountPool')) as T | undefined
}

/**
 * 名字是否被占用。
 *
 * ⚠️ `strict=false` 会看到 store 里的**非 ACTIVE** impl（`_getImpl(name, false)`
 * 只看 store 有没有键，不检查 providing fiber 的状态）⇒ 热重载竞态下
 * （旧 fiber 的 dispose() 还没 await 完、fiber 处于 UNLOADING、store 尚未 delete）
 * 即使**没有外部冲突**，`resolveServiceName` 也会把名字暂让位到
 * `codearts-auth:*`。
 *
 * 这是**有意取舍**：判据与 provide() 的抛错条件对齐 —— provide 只查
 * `this.store[key]` 是否存在、不看 fiber 状态；若这里改成 strict=true，
 * provide 仍会撞 `service "..." has been registered` 抛错、整个 apply() 被打断。
 * 该竞态没有实际破坏面：服务名在插件内没有按名读取的消费者（都是
 * `ownAccountPool` 这种直接引用），干净重载一次即回裸名。
 */
function serviceTaken(ctx: Context, name: string): boolean {
  return readService(ctx, name) !== undefined
}

/**
 * 读 service 的防御式封装。
 *
 * ⚠️ 边界：`ctx.provide(name, undefined)`（无 value）时 get 也返回 undefined
 * —— 探测不到占用，会照常注册裸名并撞 store；本插件与 channel-pack 的冲突集
 * 均带 value，此边界不在守卫范围。
 */
function readService(ctx: Context, name: string): unknown {
  try {
    const get = (ctx as { get?: (n: string, strict?: boolean) => unknown }).get
    if (typeof get !== 'function') return undefined
    // strict=false：与 provide() 的抛错条件对齐（store 有键即算占用）。
    return get.call(ctx, name, false)
  } catch {
    return undefined
  }
}
