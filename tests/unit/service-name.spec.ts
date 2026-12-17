import { Context, Service } from '@deepseek-ai/cordis'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { QoderAuth } from '../../src/qoder-auth.js'
import { ownAccountPool, resolveServiceName } from '../../src/service-name.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

/*
 * 模拟 channel-pack（dsh-our-free-model）侧的同名注册者：
 * 它在 ofm #1282 之前用裸名 `qoderAuth` 注册，且与 hub 各存各的账号池
 * （jet-hub/state.json vs channel-pack/state.json）。
 */
class PackLikeQoderAuth extends Service {
  constructor(ctx: Context) {
    super(ctx, 'qoderAuth')
  }
}

describe('★ 服务名冲突让位（hub × channel-pack 根因修复）', () => {
  it('名字空闲时原样返回 —— 无冲突路径与改动前一致', () => {
    const ctx = new Context()
    expect(resolveServiceName(ctx, 'qoderAuth')).toBe('qoderAuth')
    expect(resolveServiceName(ctx, 'accountPool')).toBe('accountPool')
  })

  it('同名已被其他插件先注册时让位到 codearts-auth: 前缀（不再抛错打断 apply()）', () => {
    const ctx = new Context()
    const pack = new PackLikeQoderAuth(ctx)
    expect(pack.name).toBe('qoderAuth')
    expect(resolveServiceName(ctx, 'qoderAuth')).toBe('codearts-auth:qoderAuth')
  })

  it('ctx 没有 get（单测裸对象替身）时按空闲处理，保持旧行为', () => {
    expect(resolveServiceName({} as Context, 'qoderAuth')).toBe('qoderAuth')
  })

  it('真实类实测：QoderAuth 撞名不再抛 service "qoderAuth" has been registered', () => {
    const ctx = new Context()
    const pack = new PackLikeQoderAuth(ctx)
    let hub: QoderAuth | undefined
    expect(() => {
      hub = new QoderAuth(ctx)
    }).not.toThrow()
    expect(hub).toBeInstanceOf(QoderAuth)
    // 各占各的位：裸名仍属于先注册者，hub 挪进自己的命名空间。
    // 注意 cordis get() 返回可追踪包装而非原对象，故按类型 + 服务名断言。
    const bare = ctx.get('qoderAuth', false) as { name?: string } | undefined
    const yielded = ctx.get('codearts-auth:qoderAuth', false) as { name?: string } | undefined
    expect(bare).toBeInstanceOf(PackLikeQoderAuth)
    expect(bare?.name).toBe('qoderAuth')
    expect(yielded).toBeInstanceOf(QoderAuth)
    expect(yielded?.name).toBe('codearts-auth:qoderAuth')
  })

  it('无冲突时 QoderAuth 仍注册裸名（注册位与改动前一致）', () => {
    const ctx = new Context()
    const hub = new QoderAuth(ctx)
    expect(hub.name).toBe('qoderAuth')
    const got = ctx.get('qoderAuth', false) as { name?: string } | undefined
    expect(got).toBeInstanceOf(QoderAuth)
    expect(got?.name).toBe('qoderAuth')
    expect(ctx.get('codearts-auth:qoderAuth', false)).toBeUndefined()
  })

  describe('ownAccountPool：两个池是不同存储文件，绝不读错', () => {
    it('只注册裸名时读裸名（无冲突的常规注册位）', () => {
      const ctx = new Context()
      const bare = { who: 'bare' }
      ctx.provide('accountPool', bare as never)
      expect(ownAccountPool(ctx)).toBe(bare)
    })

    it('让位后优先读自己的 codearts-auth:accountPool，不串到对方池', () => {
      const ctx = new Context()
      const hubPool = { who: 'hub' }
      ctx.provide('codearts-auth:accountPool', hubPool as never)
      const packPool = { who: 'pack' }
      ctx.provide('accountPool', packPool as never)
      expect(ownAccountPool(ctx)).toBe(hubPool)
      expect(ctx.get('accountPool', false)).toBe(packPool)
    })

    it('两边都没有时返回 undefined', () => {
      const ctx = new Context()
      expect(ownAccountPool(ctx)).toBeUndefined()
    })

    it('端到端：与 src/index.ts 同款写法 —— pack 先占裸名，hub provide 让位后读到自己的池', () => {
      const ctx = new Context()
      const packPool = { who: 'pack' }
      ctx.provide('accountPool', packPool as never)
      const hubPool = { who: 'hub' }
      // 与 index.ts 接线逐字同形：
      ctx.provide(resolveServiceName(ctx, 'accountPool'), hubPool as never)
      expect(ctx.get('accountPool', false)).toBe(packPool)
      expect(ownAccountPool(ctx)).toBe(hubPool)
    })
  })

  it('⚠️ 注册面守卫：src 里所有 Service 注册都必须过 resolveServiceName（新增 provider 不得漏接）', () => {
    const files = readdirSync(SRC_DIR).filter(f => f.endsWith('.ts'))
    const bareSupers: string[] = []
    for (const f of files) {
      const lines = readFileSync(join(SRC_DIR, f), 'utf8').split(/\r?\n/)
      for (const [i, line] of lines.entries()) {
        const t = line.trimStart()
        if (t.startsWith('//') || t.startsWith('*')) continue
        if (/^super\(ctx,/.test(t) && !t.includes('resolveServiceName(')) {
          bareSupers.push(`${f}:${i + 1}: ${t}`)
        }
        if (/ctx\.provide\('[A-Za-z]+Auth'/.test(t)) {
          bareSupers.push(`${f}:${i + 1}: ${t}`)
        }
      }
    }
    expect(bareSupers).toEqual([])
    const index = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
    expect(index).toContain("ctx.provide(resolveServiceName(ctx, 'accountPool')")
    expect(index).toContain("ctx.provide(resolveServiceName(ctx, 'officeaceAuth')")
  })
})
