/**
 * QuWork 认证服务：浏览器登录、凭据保管与账号池对账。
 *
 * ## 为什么 `refreshable` 恒为 false
 *
 * QuWork 的模型凭据 `llm_token` **没有换发端点**（只在登录响应里下发一次）；
 * `access_token` 虽然可以 `/api/user/refresh` 换新，但它只影响积分查询，
 * 不是模型推理材料。把 `refreshable` 写 true 会让续期调度每 30 分钟打一次
 * 与模型无关的请求，也会在卡片上错误地暗示「令牌会自动续期」。
 *
 * ⇒ 与 qiniu 同型：`refresh()` / `refreshAll()` 只做有效性对账，不假装续期。
 *
 * @module src/qurwork-auth.ts
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

import { AccountPool } from './account-pool.js'
import { syncAccountExpiry, type ExpiryAccessors } from './expiry-sync.js'
import { QURWORK, type QurworkProduct } from './qurwork-product.js'
import {
  buildQurworkCredential,
  fetchQurworkModels,
  parseQurworkCredential,
  qurworkIdentityOf,
  type QurworkCredential,
} from './qurwork.js'
import {
  startQurworkBrowserLogin,
  type QurworkBrowserLogin,
} from './qurwork-browser-login.js'
import { resolveServiceName, ownAccountPool } from './service-name.js'

/** 面板只读登录状态。 */
export interface QurworkLoginStatus {
  configured: boolean
  source?: string
  expiresAt?: number
  refreshable: boolean
  refreshError?: string
}

const QURWORK_EXPIRY_ACCESSORS: ExpiryAccessors<QurworkCredential> = {
  // ⚠️ `llm_token` 没有已知过期时间；不编造有效期。
  expiresAtOf: () => undefined,
  identityOf: (credential) => qurworkIdentityOf(credential),
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** QuWork 认证服务实例。 */
    qurworkAuth: QurworkAuth
  }
}

export interface QurworkAuthOptions {
  product?: QurworkProduct
  serviceName?: string
  /** 单测注入：完全不起浏览器。 */
  browserLoginFactory?: (options: { timeoutMs?: number; log?: (message: string) => void }) => Promise<QurworkBrowserLogin>
  /** 单测注入：不起真实网络。 */
  fetcher?: typeof fetch
}

/** QuWork 认证服务。 */
export class QurworkAuth extends Service {
  readonly product: QurworkProduct
  readonly credentialRefName: string
  private active = true
  private readonly browserLoginFactory: NonNullable<QurworkAuthOptions['browserLoginFactory']>
  private readonly fetcher: typeof fetch

  constructor(ctx: Context, options: QurworkAuthOptions = {}) {
    const product = options.product ?? QURWORK
    super(ctx, resolveServiceName(ctx, options.serviceName ?? `${product.id}Auth`))
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
    this.browserLoginFactory = options.browserLoginFactory ?? startQurworkBrowserLogin
    this.fetcher = options.fetcher ?? globalThis.fetch
  }

  /**
   * 网页登录：开可见浏览器等用户登完，读回 `quwork-chat-auth` 会话。
   *
   * 返回 `undefined` = 用户没登完（超时/关窗），**不是异常**；真失败
   * （浏览器起不来）会抛带可读文案的错误。
   */
  async loginViaBrowser(options: { timeoutMs?: number } = {}): Promise<QurworkCredential | undefined> {
    this.active = true
    let login: QurworkBrowserLogin | undefined
    try {
      login = await this.browserLoginFactory({
        ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
        log: (message) => this.ctx.logger?.info?.(message),
      })
      const session = await login.waitForLogin(options.timeoutMs)
      if (!this.active || session === undefined) return undefined
      const credential = buildQurworkCredential(session)
      if (credential === undefined) {
        throw new Error(
          'QuWork：登录成功但账号未下发模型令牌（`llm_token` 为空）。'
          + '请在 QuWork 网页端确认账号已激活/已开通模型权限后重试。',
        )
      }
      return credential
    } finally {
      login?.close()
    }
  }

  /** 面板状态：只看池里有没有该 provider 的凭据。 */
  async status(pool?: AccountPool): Promise<QurworkLoginStatus> {
    if (pool === undefined) {
      const credential = await this.readCredential(this.credentialRefName)
      return credential === undefined
        ? { configured: false, refreshable: false }
        : { configured: true, source: 'browser-login', refreshable: false }
    }
    for (const entry of pool.listAccountsByProvider(this.product.id)) {
      const credential = await this.readCredential(entry.credentialRef)
      if (credential === undefined) continue
      return { configured: true, source: 'browser-login', refreshable: false }
    }
    return { configured: false, refreshable: false }
  }

  /** 单凭据路径的「续期」：只做有效性对账，不发网络请求。 */
  async refresh(): Promise<void> {
    const credential = await this.readCredential(this.credentialRefName)
    if (credential === undefined) {
      throw new Error(
        `QuWork：凭据 ${this.credentialRefName} 不可用。`
        + 'QuWork 的模型令牌没有续期端点，请在 Jet Hub 的 QuWork 面板重新登录。',
      )
    }
  }

  /** 按 ref 对账指定账号（账号卡片「刷新」按钮）。 */
  async refreshAccountCredential(refName: string, pool?: AccountPool, accountId?: string): Promise<void> {
    const credential = await this.readCredential(refName)
    if (credential === undefined) {
      this.ctx.logger?.warn?.(`[qurwork] 账号 ${accountId ?? '(未知)'} 的凭据 ${refName} 不可用，跳过对账`)
      return
    }
    await syncAccountExpiry({
      pool,
      provider: this.product.id,
      credential,
      accessors: QURWORK_EXPIRY_ACCESSORS,
      ...accountId === undefined ? {} : { accountId },
      tag: '[qurwork]',
    })
  }

  /** 批量对账（启动首轮 + 每 30 分钟）；不看 `enabled`、不按 `refreshable` 过滤。 */
  async refreshAll(pool?: AccountPool): Promise<void> {
    if (pool === undefined) return
    for (const entry of pool.listAccountsByProvider(this.product.id)) {
      const credential = await this.readCredential(entry.credentialRef)
      if (credential === undefined) {
        this.ctx.logger?.warn?.(`[qurwork] 账号 ${entry.id} 的凭据 ${entry.credentialRef} 不可用，跳过对账`)
        continue
      }
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential,
        accessors: QURWORK_EXPIRY_ACCESSORS,
        accountId: entry.id,
        current: {
          ...entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt },
          refreshable: entry.refreshable,
        },
        tag: '[qurwork]',
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
    }
  }

  /** 凭据是否不可用（供门控与面板用）。 */
  async checkExpired(pool?: AccountPool): Promise<boolean> {
    const status = await this.status(pool)
    return !status.configured
  }

  /** 插件卸载钩子：让在途的浏览器登录循环尽快退出。 */
  stop(): void {
    this.active = false
  }

  /** 注销：只停后台等待，不删账号池里的凭据（没有服务端注销端点）。 */
  async logout(): Promise<void> {
    this.active = false
  }

  /** 读一个 ref 下的凭据（不可用/非 JSON 时返回 undefined）。 */
  private async readCredential(refName: string): Promise<QurworkCredential | undefined> {
    const resolved = await this.ctx.credentials
      .resolve(credentialRef(refName))
      .catch(() => undefined)
    if (resolved === undefined) return undefined
    return parseQurworkCredential(resolved.value)
  }

  /**
   * 拉取模型目录（优先账号池中的可用账号，回退默认 ref）。
   * 失败返回空数组，由适配器回退内置兜底表。
   */
  async fetchModels(pool?: AccountPool): Promise<Awaited<ReturnType<typeof fetchQurworkModels>>> {    const credentials: QurworkCredential[] = []
    if (pool !== undefined) {
      for (const entry of pool.listAccountsByProvider(this.product.id)) {
        if (!entry.enabled) continue
        const credential = await this.readCredential(entry.credentialRef)
        if (credential !== undefined) credentials.push(credential)
      }
    }
    if (credentials.length === 0) {
      const credential = await this.readCredential(this.credentialRefName)
      if (credential !== undefined) credentials.push(credential)
    }
    for (const credential of credentials) {
      try {
        return await fetchQurworkModels(credential.llm_token, {
          fetcher: this.fetcher,
          product: this.product,
          signal: AbortSignal.timeout(10_000),
        })
      } catch {
        // 换下一个账号；全部失败时返回空数组。
      }
    }
    return []
  }
}
