/**
 * modelscope 专用 RPC 的**方法处理函数**（不是自注册端点）。
 *
 * ## ⚠️⚠️ 为什么是「被主 switch 调用」而不是「自己注册」
 *
 * 这一条是 opencode 用真实事故换来的（`src/opencode-rpc.ts` 模块头有完整记录）：
 * 它最初在这里调 `rpc.register('jet-hub', handler)`，以为能与 `jet-hub-rpc.ts`
 * 并存。真机报障：
 *
 * ```
 * 添加失败：unknown method: opencode.addAnonymous
 * ```
 *
 * 根因：**Jet Hub 只有一条通道** —— `jet-hub-rpc.ts` 的
 * `connection.fetch.register({ path: JET_HUB_API_PATH })`，它把 `call.method`
 * 交给一个穷举 `switch`，`default` 分支直接回 `unknown method` 且**不让路**。
 *
 * ⇒ 本文件只导出 {@link handleModelscopeRpc}，由 `jet-hub-rpc.ts` 的
 * `handleMethod` 在 `default` **之前**调用（对不认识的方法返回 `undefined`，
 * 让主 switch 继续匹配）。
 *
 * ## 为什么 modelscope 需要自己的方法（而不是复用 account.create）
 *
 * 魔搭的凭据是用户**手工粘贴的 API Key**，没有 OAuth 授权页 ⇒ `account.create`
 * 那条「先返回 loginUrl、后台等回调」的两步式路径对它**根本不适用**。
 * 本插件已有先例（opencode）：前端在最前面改道，直接调 provider 自己的
 * addAccount 方法。**这是本仓库第二家不跳浏览器的 provider。**
 *
 * 与 opencode 的差异（都来自协议事实，不是风格）：
 *
 * | | opencode | modelscope |
 * |---|---|---|
 * | 凭据字段 | `api_key` | `access_token`（AccountPool 身份反查要求，见 `modelscope.ts` 模块头） |
 * | 账号去重 | 按 key 尾段派生 id（同 key 复用） | 同左 |
 * | 失效模式 | 形状校验 `[A-Za-z0-9_.-]{20,}`（原 `sk-`，2026-10-22 起上游也发 `oc_sk_…`） | 形状校验 `ms-…`（魔搭的令牌前缀） |
 * | 匿名槽 | 有（字面量 `public`） | **没有** —— 魔搭必须持 Key 才能调用 |
 *
 * @module src/modelscope-rpc.ts
 */

import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import type { ProviderAccountEntry } from './types.js'
import { MODELSCOPE } from './modelscope-product.js'
import { parseModelscopeCredential } from './modelscope-auth.js'
import { maskModelscopeKey } from './modelscope.js'

export interface RpcModelscopeAddAccountRequest {
  apiKey: string
  nickname?: string
  /**
   * ★ 站点（issue #215）：`'cn'` 国内（缺省）/ `'intl'` 国际。
   *
   * 一个 provider 双站 —— 面板只有一个 ModelScope 条目，添加 Key 时选站点，
   * 每个账号记住自己的站点（模型目录/余额/签到各按站点走）。
   */
  region?: 'cn' | 'intl'
}

export interface RpcModelscopeAddAccountResponse {
  accountId: string
  /** true = 该 Key 之前已添加过，本次只是复用。 */
  existed: boolean
}

export interface RpcModelscopeSetApiKeyRequest {
  accountId: string
  apiKey: string
}

export interface RpcModelscopeSetApiKeyResponse {
  accountId: string
  /** 打码后的新 Key（`ms-…尾4`）—— **刻意不回传明文**，理由见方法实现。 */
  masked: string
  /**
   * true = Key 变了 ⇒ 账号 id 也随尾段变了，账号被**重建**在新的 id 下。
   * ⚠️ 客户端据此必须**关闭并重开**面板（旧的 id 已不存在）。
   */
  renamed: boolean
}

/** 账号池的最小依赖面（结构化类型，避免绑定具体类）。 */
export interface ModelscopePoolLike {
  listAccountsByProvider(provider: string): Array<{ id: string; enabled: boolean; credentialRef: string; nickname?: string }>
  // ⚠️ 入参用 `ProviderAccountEntry`（而不是 `Record<string, unknown>`）：
  // 后者与 `AccountPool.addAccount(entry: ProviderAccountEntry)` **不可赋值**
  // （参数逆变，tsc 直接报 TS2345），接线处就得写断言或 any。
  addAccount(entry: ProviderAccountEntry): Promise<void>
  /** 改 Key 时要移除**旧**账号（id 随尾段变）—— 见 {@link RpcModelscopeSetApiKeyResponse.renamed}。 */
  removeAccount(accountId: string): Promise<void>
}

/**
 * Key 形状：`ms-` 前缀 + 至少 16 位。
 *
 * ⚠️ 这只是**形状**校验（挡手滑/占位符），**不是**有效性验证：
 * 真 Key 仍要等第一次真实请求才知道。
 *
 * 形状依据：魔搭控制台的「访问令牌」页签发的 Key 形如
 * `ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`（SDK 文档与实测一致）。
 * ⚠️ 校验刻意**宽松**（只认前缀与最小长度）：过严会在魔搭改令牌格式时
 * 把合法 Key 挡在门外，而那是用户完全无法自救的一类失败
 * （他会反复确认自己复制对了，却永远加不进去）。
 */
const KEY_PATTERN = /^ms-[A-Za-z0-9_-]{16,}$/

/** 账号 id / credentialRef 由 Key 尾段派生，使重复 Key 落到同一账号。 */
export function modelscopeSlotNamesOf(
  apiKey: string,
  region?: 'cn' | 'intl',
): { id: string; refName: string } {
  const tail = apiKey.slice(-8)
  /**
   * ⚠️ **国内站保持旧形态（存量兼容）**，国际站加 `-intl` / `_INTL` 后缀。
   *
   * 两个理由：
   * 1. 存量账号的 id / credentialRef 已落盘，改形态会让它们变成「新账号」
   *    （旧条目变孤儿、模型选择器里那条账号消失）；
   * 2. **同一个 Key 在两站必须是两个账号**（两站额度桶不同）。若 id 不含站点，
   *    先加国内再加国际会命中「重复 Key 复用」分支 ⇒ 国际站账号**永远加不进去**。
   */
  const isIntl = region === 'intl'
  return {
    id: isIntl
      ? `${MODELSCOPE.id}-${tail.toLowerCase()}-intl`
      : `${MODELSCOPE.id}-${tail.toLowerCase()}`,
    // ⚠️ 前缀必须是 `MODELSCOPE` —— `jet-hub-store.ts` 的
    // `REF_PREFIX_TO_PROVIDER` 按它反推 provider，漏登记会让
    // `MODELSCOPE_ACCOUNT_*` 的账号在 `state.json` 缺失时**静默消失**。
    // ⚠️ 国际站也必须保持 `MODELSCOPE_ACCOUNT_` 前缀 —— `REF_PREFIX_TO_PROVIDER`
    //    按前缀反推 provider，换前缀会让该账号在 `state.json` 缺失时静默消失。
    refName: isIntl
      ? `MODELSCOPE_ACCOUNT_${tail.toUpperCase()}_INTL`
      : `MODELSCOPE_ACCOUNT_${tail.toUpperCase()}`,
  }
}

/**
 * 处理一个 modelscope RPC 方法。
 *
 * @returns `{ok:true, value}` / `{ok:false, error}`；**方法不认识时返回
 *          `undefined`**，让主 switch 继续往下走（它自己的 `default`
 *          分支仍能给出 `unknown method`，语义归属清晰）。
 *
 * ⚠️ 不认识时**必须**返回 `undefined` 而不是 `{ok:false}`：主 switch 会在
 * `default` 之前调用本函数，若本函数对未知方法也回信封，别的 provider 的
 * 方法名就会被误判成「格式错误」而不是「没这个方法」。
 */
export async function handleModelscopeRpc(
  ctx: Context,
  pool: ModelscopePoolLike,
  method: string,
  payload: unknown,
): Promise<unknown> {
  const fail = (message: string) => ({ ok: false as const, error: { code: 'bad-request', message } })
  const done = <T>(value: T) => ({ ok: true as const, value })
  try {
    switch (method) {
      case 'modelscope.addAccount': {
        const req = (payload ?? {}) as RpcModelscopeAddAccountRequest
        const apiKey = typeof req.apiKey === 'string' ? req.apiKey.trim() : ''
        if (!KEY_PATTERN.test(apiKey)) {
          return fail(
            'API Key 形状不对（应以 ms- 开头、至少 20 位；'
            + '可在 https://modelscope.cn/my/myaccesstoken 生成）',
          )
        }
        /**
         * ⚠️ **非法 region 必须报错，不能静默落国内**（对抗审计 P2，2026-12-04）。
         *
         * 静默回退的后果是「用户以为自己加的是国际站，实际加的是国内站」——
         * 面板上看不出差别，直到第一条请求 401。
         */
        if (req.region !== undefined && req.region !== 'cn' && req.region !== 'intl') {
          return fail('站点参数只能是「国内」或「国际」')
        }
        const region = req.region === 'intl' ? 'intl' as const : 'cn' as const
        const { id, refName } = modelscopeSlotNamesOf(apiKey, region)
        // ⚠️ 重复 Key 必须**复用**同一账号：同 Key 加两次会让用户误以为是
        // 两个独立额度桶，实际请求仍会打到同一份额度上（并在限额时一起被跳过）。
        if (pool.listAccountsByProvider(MODELSCOPE.id).some((a) => a.id === id)) {
          return done({ accountId: id, existed: true } satisfies RpcModelscopeAddAccountResponse)
        }
        const nickname = typeof req.nickname === 'string' && req.nickname.trim().length > 0
          ? req.nickname.trim()
          // ★ 默认昵称带站点标记：两站都能用同一个 Key，卡片上不标就分不清谁是谁（对抗审计 P2）
          : `ModelScope ${apiKey.slice(-6)}${region === 'intl' ? '（国际）' : ''}`
        await ctx.credentials.set(credentialRef(refName), JSON.stringify({
          // ⚠️ 字段名必须是 `access_token`（AccountPool 身份反查用，见 modelscope.ts）。
          access_token: apiKey,
          nickname,
          // ★ 站点写进凭据：adapter / credits / checkin 都从这里取 host
          ...region === 'intl' ? { region } : {},
        }))
        await pool.addAccount({
          id,
          provider: MODELSCOPE.id,
          nickname,
          enabled: true,
          credentialRef: refName,
          // ⚠️ 魔搭**没有 refresh 端点**（API Key 是静态材料，默认长期有效），
          // 标 true 会让 UI 显示「可自动续期」——一个永远不会发生的承诺。
          refreshable: false,
          createdAt: Date.now(),
        })
        return done({ accountId: id, existed: false } satisfies RpcModelscopeAddAccountResponse)
      }

      case 'modelscope.setApiKey': {
        const req = (payload ?? {}) as RpcModelscopeSetApiKeyRequest
        if (typeof req.accountId !== 'string' || req.accountId.length === 0) {
          return fail('缺少 accountId')
        }
        const apiKey = typeof req.apiKey === 'string' ? req.apiKey.trim() : ''
        if (!KEY_PATTERN.test(apiKey)) {
          return fail(
            'API Key 形状不对（应以 ms- 开头、至少 20 位；'
            + '可在 https://www.modelscope.cn/my/myaccesstoken 生成）',
          )
        }
        const old = pool.listAccountsByProvider(MODELSCOPE.id).find((a) => a.id === req.accountId)
        if (!old) return fail(`未找到账号 ${req.accountId}`)

        /**
         * ⚠️ **必须按该账号自己的站点算 id**：国际账号（id 以 `-intl` 结尾）若按国内
         * 口径计算会得到另一个 id ⇒ 命中「id 变了」分支 ⇒ 删旧建新（用户看到账号换了）。
         */
        const editRegion = req.accountId.endsWith('-intl') ? 'intl' as const : 'cn' as const
        const { id, refName } = modelscopeSlotNamesOf(apiKey, editRegion)
        if (id === req.accountId) {
          // ⚠️ 同一条 Key：只刷新凭据内容，**不动**账号（否则会先删后建、
          //    期间面板上的这条账号会短暂消失，用户可能重复点击）。
          await ctx.credentials.set(credentialRef(refName), JSON.stringify({
            access_token: apiKey,
            /**
             * ★ **必须带 region**（issue #215，正向审计 P1-1）。
             * `credentials.set` 是**整值替换**：漏掉这个键 = 把国际账号
             * 静默退回国内站（现象是「改完 Key 就 401 / 目录变国内」）。
             */
            ...editRegion === 'intl' ? { region: 'intl' } : {},
            // ⚠️ 昵称**沿用旧的**：改 Key 不该顺手把用户起的名字冲掉。
            nickname: typeof old.nickname === 'string' && old.nickname.length > 0
              ? old.nickname
              : `ModelScope ${apiKey.slice(-6)}`,
          }))
          return done({ accountId: id, masked: maskModelscopeKey(apiKey), renamed: false } satisfies RpcModelscopeSetApiKeyResponse)
        }

        // ⚠️⚠️ **Key 变了 ⇒ 账号 id 随尾段变**（`id` 由 Key 尾 8 位派生，见
        //    `modelscopeSlotNamesOf`）⇒ 这不是「改一个字段」，而是**换一条账号**。
        //    必须显式新建 + 移除旧的，否则会出现两个账号共用一份凭据的错象。
        //    ⚠️ 顺序刻意是「先建后删」：反过来的话，若新建失败（磁盘/权限）
        //    用户就**连旧账号一起丢了** —— 删除不可逆（本仓库记过多起同类事故）。
        const target = pool.listAccountsByProvider(MODELSCOPE.id).find((a) => a.id === id)
        if (target) {
          return fail(`该 API Key 已对应另一个账号（${id}），请直接编辑那个账号，避免同一 Key 出现两次`)
        }
        await ctx.credentials.set(credentialRef(refName), JSON.stringify({
          access_token: apiKey,
          // ★ 换 Key 分支同样必须带 region（新 id 带 `-intl`，凭据里却没 region ⇒
          //   「账号属于国际站、请求却打国内站」，是最难查的一种半改状态）
          ...editRegion === 'intl' ? { region: 'intl' } : {},
          // ⚠️ 昵称**继承旧的**（含用户手改过的），别让改 Key 顺手改名。
          nickname: typeof old.nickname === 'string' && old.nickname.length > 0
            ? old.nickname
            : `ModelScope ${apiKey.slice(-6)}`,
        }))
        await pool.addAccount({
          id,
          provider: MODELSCOPE.id,
          nickname: typeof old.nickname === 'string' && old.nickname.length > 0
            ? old.nickname
            : `ModelScope ${apiKey.slice(-6)}`,
          // ⚠️ 停用状态**继承**旧的：用户特意关掉的账号不该被改 Key 顺手启用。
          enabled: old.enabled,
          credentialRef: refName,
          // ⚠️ 同 `addAccount`：静态 API Key，没有 refresh 端点 ⇒ 诚实记 false。
          refreshable: false,
          createdAt: Date.now(),
        })
        await pool.removeAccount(req.accountId)
        return done({ accountId: id, masked: maskModelscopeKey(apiKey), renamed: true } satisfies RpcModelscopeSetApiKeyResponse)
      }

      default:
        // ⚠️ 返回 `undefined`（不是错误信封）：方法不属于 modelscope，
        // 让主 switch 继续匹配 —— 它自己的 `default` 会给出
        // `unknown method`，那才是准确的归属。
        return undefined
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

/** 供单测用：判断一个 ref 是否是本 provider 的账号 ref。 */
export function isModelscopeAccountRef(ref: string): boolean {
  /**
   * ⚠️ 国际站账号 ref 带 `_INTL` 后缀（`MODELSCOPE_ACCOUNT_<TAIL>_INTL`，见
   * `modelscopeSlotNamesOf`）—— 正则漏了它的表现是「该 ref 不被认作本 provider 账号」，
   * 在合并导入 / 占用检查里被当成陌生 ref。
   */
  return /^MODELSCOPE_ACCOUNT_[0-9A-Za-z]+(_INTL)?$/.test(ref)
}

export { parseModelscopeCredential }
