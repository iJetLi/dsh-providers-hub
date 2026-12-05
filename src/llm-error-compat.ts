/**
 * ★★★ **`LlmError` 的构造器兼容层**（GitHub issue #211）。
 *
 * ## 问题
 *
 * DSH 从 `0.2.2-rc.2` 起把 `LlmError` 的第二参（`code`）收窄成
 * **`BuiltinLlmFailureCode`**（宿主内置码的联合类型）。而本插件有大量**自定义码**
 * （`QUOTA_EXCEEDED` / `EMPTY_RESPONSE` / `MISSING_CREDENTIAL` / `AUTH` / `QUEUE` …），
 * 于是在 rc.5 下 `tsc` 报 **132 个 TS2345**。
 *
 * ## 为什么不改 328 处调用点
 *
 * `new LlmError(msg, code, opts)` 全仓 **328 处、36 个文件**。逐处改成宿主新 API
 * 既无收益（语义不变）又极高风险（改漏一处就是运行时类型漂移）。
 *
 * ⇒ 这里做**一个**放宽的再导出：把构造器参数断言成 `string`，
 * 对外仍是宿主**同一个**构造函数（`instanceof` 不受影响），
 * 其余文件只改 **import 行**。
 *
 * ## 为什么这样在 rc.1 / rc.5 下都能编过
 *
 * `ConstructorParameters<typeof llm.LlmError>[1]` 取自**当前安装的那份**声明：
 * - rc.1（宽）⇒ 得到 `string`，断言无损失；
 * - rc.5（窄）⇒ 得到联合类型，断言成 `string` 是**收窄方向的放宽**，合法。
 *
 * ⚠️ 不要写成 `llm.LlmError as unknown as new (...) => any`：`any` 会让调用点
 * 悄悄失去参数检查（本仓已有过多起「any 掩盖签名漂移」的事故）。
 *
 * ## 自定义码与宿主表的关系
 *
 * 用**属性探测**读 `LLM_FAILURE_CODES`（rc.1 没这个导出）：
 * 宿主表里没有的码，在宿主的重试/分类逻辑里可能不被识别 —— 那是**宿主侧语义**，
 * 本层只负责「能构造出来」，不顺带改变分类行为。
 */
import * as llm from '@deepseek-ai/dsh-llm'

/** 构造器参数从宿主声明里取（rc.1 宽 / rc.5 窄，两种都能断言成 `string`）。 */
type HostCodeParam = ConstructorParameters<typeof llm.LlmError>[1]

/**
 * 放宽后的 `LlmError` 构造器：`code` 接受任意 `string`。
 *
 * ⚠️ 导出的**是宿主原来的那个构造函数**（不是包装类）——
 * 故 `error instanceof LlmError` 与 `error instanceof llm.LlmError` **等价**。
 */
export const LlmError = llm.LlmError as unknown as new (
  message: string,
  code: string,
  options?: llm.LlmErrorOptions,
) => llm.LlmError

/** 与 `LlmError` 同名的**类型**导出（只导出 `const` 会让类型标注处报 TS2749）。 */
export type LlmError = llm.LlmError

/** 便于需要原样宿主类型的地方使用。 */
export type { HostCodeParam }

/**
 * 宿主内置失败码表（rc.1 无此导出 ⇒ 返回 `undefined`，调用方按「未知」处理）。
 */
export function hostFailureCodes(): ReadonlySet<string> | undefined {
  return failureCodesFrom((llm as unknown as Record<string, unknown>).LLM_FAILURE_CODES)
}

/**
 * 把宿主的 `LLM_FAILURE_CODES` **任意形状**解析成码集合（纯函数，便于逐形状测）。
 *
 * 为什么要单独抽出来：本地开发基线是 rc.1（**没有**这个导出），无法在测试里
 * 从真宿主取到 rc.5 的对象形态 —— 只能把「形状解析」这件事本身做成可测的纯函数，
 * 否则那段 `typeof raw === 'object'` 分支将**永远没有用例覆盖**（本次就是这样漏的）。
 */
export function failureCodesFrom(raw: unknown): ReadonlySet<string> | undefined {
  if (raw === undefined || raw === null) return undefined
  /**
   * ⚠️ **三种形状都要认，且顺序不能变**（GitHub #211，作者 rc.5 实测纠正）。
   *
   * 宿主 `0.2.2-rc.5` 的 `LLM_FAILURE_CODES` 既不是 `Set` 也不是 `Array`，而是
   * **一个普通对象**（53 个键、值都是 `{}`）：
   *
   * ```
   * {"ABORTED":{},"ACCOUNT_QUOTA":{},"ACCOUNT_SIGN_IN_REQUIRED":{},…}
   * ```
   *
   * ⇒ 旧实现两个分支都不匹配、直接 `return undefined` ⇒
   * `codesOutsideHostTable()` 走「宿主没有这张表」的分支、**原样返回全部输入** ⇒
   * 「我们的码不在宿主表里」这个判据**从未真正执行过**（守卫无牙）。
   *
   * ⚠️ `Set` / `Array` 分支必须排在普通对象分支**之前**：`Object.keys(new Set())` 是 `[]`
   * （对 Set 来说键是索引而非成员），顺序颠倒会把 Set 形态读成空表。
   */
  if (raw instanceof Set) return raw as ReadonlySet<string>
  if (Array.isArray(raw)) return new Set(raw.filter((x): x is string => typeof x === 'string'))
  if (typeof raw === 'object') return new Set(Object.keys(raw as Record<string, unknown>))
  return undefined
}

/**
 * 输入里**不在宿主表**中的码（宿主没有该表时返回全部输入，即「全都未知」）。
 *
 * 用途：快照式守卫 —— 把本仓自定义码列出来，宿主升级新增/改名时能立刻发现。
 */
export function codesOutsideHostTable(codes: readonly string[]): readonly string[] {
  const known = hostFailureCodes()
  if (known === undefined) return codes
  return codes.filter((code) => !known.has(code))
}
