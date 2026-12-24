/**
 * ★★★ 客户端关联服务键（`remote.session` vs `remote:session`）跨版本兼容守卫
 *
 * ## 为什么客户端 `inject` 保留点号 `remote.session`，不改成 `remote:session`
 *
 * DSH `0.4.0-alpha.1` 的升级指南 `v0.4.0-alpha.1/cordis-associate-colon` 写明：
 * 该版本的 vendored `@deepseek-ai/cordis`（4.2.2-alpha.3）内置 **P19 过渡兼容层**，
 * 对 `inject` 等服务键面把 `.` 静默归一化为 `:`（即 `Inject.resolve()` 调
 * `normalizeServiceName`），原话「silent `.` compatibility ... In this release ... silently
 * normalize `.` to `:` ... so existing downstream plugins using `.` continue to run without
 * runtime warnings」。属性访问 `ctx.remote.session` 写法不变。
 *
 * 反过来，若直接把客户端 `inject` 改成 `remote:session`：在 DSH `0.2.2` / `0.3.0`
 * 正式版所用的 Cordis 4.1.x / 4.2.1 里**没有**这个归一化层，真实关联子服务注册键是
 * 点号 `remote.session`，冒号键永远不会就绪 ⇒ 插件 fiber **永远停在 PENDING 不执行
 * `apply()`**，整份客户端（含 Jet Hub 页面与设置卡片）静默不加载。
 *
 * ## 本测试为什么不 mock Cordis 内部行为
 *
 * 直接调用当前安装的 `@deepseek-ai/cordis` 自己的 `Inject.resolve(inject)` 和
 * `root.plugin({ inject, apply })`：前者返回的键表就是该运行时真正的服务键解析结果。
 * - 在 Cordis 4.1.x / 4.2.1 上：解析结果含 `'remote.session'`，真实上下文按点号键提供子服务；
 * - 在 Cordis 4.2.2-alpha.3 上：解析结果含 `'remote:session'`，真实上下文按冒号键提供子服务。
 * 两种情况下都把**源码里的原始 `inject` 原封不动**交给 `root.plugin`，断言真实激活
 * 且 `ctx.remote.session` 属性访问与 `ctx.get(原生键)` 都能读到子服务。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Inject, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const clientSource = readFileSync(join(packageRoot, 'plugin-src/client/index.js'), 'utf8')

/** 从源码解析静态导出的 `export const inject = [...]`。 */
function parseClientInject(): string[] {
  const m = /export const inject = \[([^\]]*)\]/.exec(clientSource)
  if (m === null) throw new Error('plugin-src/client/index.js 缺少 export const inject = [...]')
  return m[1]!
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter((item) => item.length > 0)
}

/** 真实 Cordis 运行时解析后的关联键名（`remote.session` 或 `remote:session`）。 */
function resolvedAssociatedKey(inject: readonly string[]): string {
  const resolved = (Inject as unknown as { resolve: (i: readonly string[]) => Record<string, unknown> }).resolve(inject)
  const found = ['remote.session', 'remote:session'].find((k) => Object.hasOwn(resolved, k))
  if (found === undefined) throw new Error('inject 声明未包含 remote.session / remote:session')
  return found
}

/**
 * 用真实 Cordis 上下文挂载插件。子服务只按 `nativeChildKey` 注册一次（模拟宿主真实注册的关联服务），
 * 插件声明什么就传什么给 `root.plugin`，由 Cordis 自己决定是否就绪。
 */
async function mountPlugin(inject: string[], nativeChildKey: string): Promise<{
  active: boolean
  readChild: string | null
  readGet: string | null
}> {
  const root = new Context()
  class RemoteService extends Service {
    constructor(ctx: Context) {
      super(ctx, 'remote')
    }
  }
  new RemoteService(root)
  const sessionApi = { namespace: 'session' }
  root.provide(nativeChildKey, sessionApi)

  for (const dep of ['slots', 'connection', 'modelDirectories', 'sessions']) {
    if (inject.includes(dep)) root.provide(dep, {})
  }

  let ran = false
  let readChild: string | null = null
  let readGet: string | null = null
  const fiber = root.plugin({
    name: 'jet-hub-service-key-probe',
    inject,
    apply(ctx) {
      ran = true
      readChild = (ctx.remote as unknown as { session?: { namespace: string } })?.session?.namespace ?? null
      readGet = (ctx.get(nativeChildKey) as { namespace: string } | undefined)?.namespace ?? null
    },
  })

  await new Promise((r) => setTimeout(r, 30))
  const state = (fiber as unknown as { state: number }).state
  await root.fiber.dispose().catch(() => undefined)
  return { active: state === 2 && ran, readChild: ran ? readChild : null, readGet: ran ? readGet : null }
}

describe('★★★ 客户端 remote.session 跨版本兼容（0.2.2 / 0.3.0 正式版 + 0.4.0-alpha.1）', () => {
  it('真实源码的 inject 声明保留点号 `remote.session`，不硬编码只兼容 0.4 的冒号键', () => {
    const list = parseClientInject()
    expect(list).toContain('remote')
    expect(list).toContain('remote.session')
    expect(list, '改成冒号键会让 Cordis 4.1 / 4.2.1（DSH ≤ 0.3.0）永远等不到注入').not.toContain('remote:session')
  })

  it('当前 Cordis 运行时能按原生键解析点号声明并真实激活、读到 remote.session', async () => {
    const inject = parseClientInject()
    const nativeKey = resolvedAssociatedKey(inject)
    // 当前运行时原生关联键必须与声明解析结果一致（不会错配到另一种分隔符）
    const result = await mountPlugin(inject, nativeKey)
    expect(result).toEqual({ active: true, readChild: 'session', readGet: 'session' })
  })

  it('控负（有牙）：在无归一化层的环境语义下（原生键为点号），纯冒号声明无法被点号注册满足', async () => {
    // Cordis 的 Fiber 按解析后的键名等待依赖：当运行时不做 `.`→`:` 归一化时，
    // 'remote:session' 解析出来仍是 'remote:session'，与宿主注册的 'remote.session' 不等。
    const colonResolved = (Inject as unknown as { resolve: (i: readonly string[]) => Record<string, unknown> }).resolve(['remote:session'])
    const dotResolved = (Inject as unknown as { resolve: (i: readonly string[]) => Record<string, unknown> }).resolve(['remote.session'])
    const runtimeNormalizes = !Object.hasOwn(dotResolved, 'remote.session')

    if (!runtimeNormalizes) {
      // 真实 Cordis ≤ 4.2.1：宿主注册点号键时，冒号声明插件确实永久 pending（实测行为）
      const result = await mountPlugin(['remote', 'remote:session'], 'remote.session')
      expect(result.active, '旧版 Cordis 上冒号键必须无法匹配点号注册').toBe(false)
    } else {
      // 在已带 P19 归一化层的新运行时上：点号声明与冒号声明都会被归一到同一键，同样都能激活
      expect(Object.hasOwn(colonResolved, 'remote:session')).toBe(true)
      const result = await mountPlugin(['remote', 'remote.session'], 'remote:session')
      expect(result).toEqual({ active: true, readChild: 'session', readGet: 'session' })
    }
  })
})
