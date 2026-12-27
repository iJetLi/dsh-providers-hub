import { Context, Service } from '@deepseek-ai/cordis'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { QoderAuth } from '../../src/qoder-auth.js'
import { ownAccountPool, resolveServiceName } from '../../src/service-name.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

/** 递归列出 src/**\/*.ts（含 src/openai-gateway/ 的 15 个 .ts）。 */
function listTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/**
 * 把注释字符换成空格（保留换行与偏移）—— 注释里的示例（如 super(ctx, …)）
 * 不得被当成注册点。手写扫描器：字符串/模板字面量里的 // 和 /* 不算注释。
 */
function stripComments(source: string): string {
  let out = ''
  let i = 0
  let block = false
  let line = false
  let quote: string | null = null
  const templateBraces: number[] = []
  while (i < source.length) {
    const c = source[i]
    const n = source[i + 1]
    if (line) {
      if (c === '\n') { line = false; out += c } else out += ' '
      i += 1
      continue
    }
    if (block) {
      if (c === '*' && n === '/') { block = false; out += '  '; i += 2; continue }
      out += c === '\n' ? '\n' : ' '
      i += 1
      continue
    }
    if (quote === '`') {
      out += c
      if (c === '\\') { out += n ?? ''; i += 2; continue }
      if (c === '`') { quote = null; i += 1; continue }
      if (c === '$' && n === '{') { quote = null; templateBraces.push(0); out += n; i += 2; continue }
      i += 1
      continue
    }
    if (quote !== null) {
      out += c
      if (c === '\\') { out += n ?? ''; i += 2; continue }
      if (c === quote) quote = null
      i += 1
      continue
    }
    if (templateBraces.length > 0) {
      if (c === '{') templateBraces[templateBraces.length - 1] += 1
      else if (c === '}') {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop()
          quote = '`'
          out += c
          i += 1
          continue
        }
        templateBraces[templateBraces.length - 1] -= 1
      }
    }
    if (c === '/' && n === '/') { line = true; out += '  '; i += 2; continue }
    if (c === '/' && n === '*') { block = true; out += '  '; i += 2; continue }
    if (c === "'" || c === '"') quote = c
    else if (c === '`') quote = '`'
    out += c
    i += 1
  }
  return out
}

/** 从 '(' 起按括号平衡抠出一次调用（返回含括号的整段）。 */
function readCall(code: string, open: number): string {
  let depth = 0
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1
    else if (code[i] === ')') {
      depth -= 1
      if (depth === 0) return code.slice(open, i + 1)
    }
  }
  return code.slice(open)
}

const TS_FILES = listTsFiles(SRC_DIR)
const TS_CODES: ReadonlyArray<readonly [string, string]> = TS_FILES.map(
  (file) => [relative(SRC_DIR, file).replaceAll('\\', '/'), stripComments(readFileSync(file, 'utf8'))] as const,
)

const flush = async (n = 12): Promise<void> => {
  for (let i = 0; i < n; i += 1) await Promise.resolve()
}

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
})

describe('★ strict=false 语义的行为锁（M9）与 P2 热重载竞态现状', () => {
  it('strict=false：旧 fiber 处于 UNLOADING（dispose 未 await）仍算占用 → 让位到 codearts-auth:*', async () => {
    const root = new Context()
    let releaseDep: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseDep = resolve })

    const f1 = root.plugin({
      name: 'fix257-probe-provider-1',
      apply: (ctx: Context) => { ctx.provide('probeAuth', { who: 'f1' }) },
    })
    await f1
    expect(root.get('probeAuth', false)).toBeDefined()

    // dependent 的卸载被门挡住 ⇒ f1 一直停在 UNLOADING（窗口稳定，不靠抢微任务时机）。
    const dep = root.plugin({
      name: 'fix257-probe-dependent',
      inject: ['probeAuth'],
      apply: (ctx: Context) => { ctx.effect(() => async () => { await gate }) },
    })
    await dep

    const disposing = f1.dispose() // 刻意不 await
    try {
      // UNLOADING 窗口：strict=true 看不到、strict=false 看得到 —— 这正是 strict=false 的语义。
      expect(root.get('probeAuth', true)).toBeUndefined()
      expect(root.get('probeAuth', false)).toBeDefined()
      expect(resolveServiceName(root, 'probeAuth')).toBe('codearts-auth:probeAuth')

      // P2 现状：此刻新 fiber 同名注册 → 名字暂让位到命名空间（无外部冲突也会）。
      let f2Name: string | undefined
      const f2 = root.plugin({
        name: 'fix257-probe-provider-2',
        apply: (ctx: Context) => {
          f2Name = resolveServiceName(ctx, 'probeAuth')
          ctx.provide(f2Name, { who: 'f2' })
        },
      })
      await f2
      expect(f2Name).toBe('codearts-auth:probeAuth')
      expect(root.get('codearts-auth:probeAuth', false)).toEqual({ who: 'f2' })

      releaseDep?.()
      await disposing
      expect(root.get('probeAuth', false)).toBeUndefined()
      expect(root.get('codearts-auth:probeAuth', false)).toEqual({ who: 'f2' })

      // 干净重载一次才回裸名。
      await f2.dispose()
      let f3Name: string | undefined
      const f3 = root.plugin({
        name: 'fix257-probe-provider-3',
        apply: (ctx: Context) => {
          f3Name = resolveServiceName(ctx, 'probeAuth')
          ctx.provide(f3Name, { who: 'f3' })
        },
      })
      await f3
      expect(f3Name).toBe('probeAuth')
      await f3.dispose()
    } finally {
      releaseDep?.()
      await disposing.catch(() => undefined)
    }
  })

  it('readService 的 catch：ctx.get 抛错时 resolveServiceName 不抛、按空闲返回 desired（M10）', () => {
    const throwing = { get: () => { throw new Error('boom') } } as unknown as Context
    expect(() => resolveServiceName(throwing, 'qoderAuth')).not.toThrow()
    expect(resolveServiceName(throwing, 'qoderAuth')).toBe('qoderAuth')
    expect(ownAccountPool(throwing)).toBeUndefined()
  })

  it('serviceTaken 用 !== undefined 判：值为 falsy 的服务实现仍算已占用（A6）', () => {
    for (const falsy of [0, false, ''] as const) {
      const ctx = new Context()
      ctx.provide('probeAuth', falsy as never)
      expect(ctx.get('probeAuth', false)).toBe(falsy)
      expect(resolveServiceName(ctx, 'probeAuth')).toBe('codearts-auth:probeAuth')
    }
  })

  it('typeof get 守卫：get 不是函数时不得被当作函数调用（A7）', () => {
    const calls: string[] = []
    const weird = {
      get: { call: () => { calls.push('called'); return undefined } },
    } as unknown as Context
    expect(resolveServiceName(weird, 'qoderAuth')).toBe('qoderAuth')
    expect(calls).toEqual([])
  })
})

describe('★ 注册面守卫加固（递归 + 计数 + 参数形状）', () => {
  it('递归扫到 src/**/*.ts（含 src/openai-gateway/）', () => {
    expect(TS_FILES.some((f) => f.includes('openai-gateway'))).toBe(true)
    expect(TS_FILES.length).toBeGreaterThan(300)
  })

  it('每条 super(ctx, …) 都必须经 resolveServiceName 包装（25 条；可跨行）', () => {
    const bare: string[] = []
    let total = 0
    for (const [file, code] of TS_CODES) {
      const re = /\bsuper\s*\(\s*ctx\s*,/g
      let m: RegExpExecArray | null
      while ((m = re.exec(code)) !== null) {
        total += 1
        const open = code.indexOf('(', m.index)
        const call = code.slice(m.index, open + readCall(code, open).length).replace(/\s+/g, ' ')
        if (!/^super\s*\(\s*ctx\s*,\s*resolveServiceName\s*\(\s*ctx\s*,/.test(call)) {
          bare.push(`${file}: ${call.slice(0, 120)}`)
        }
      }
    }
    expect(bare).toEqual([])
    expect(total).toBe(26) // 新增 provider 时须同步改这里（非空断言，别退化成「0 条也绿」）
  })

  it('ctx.provide(…) 的服务注册也都经 resolveServiceName 包装（2 条；单/双引号都认）', () => {
    const bare: string[] = []
    let total = 0
    for (const [file, code] of TS_CODES) {
      const re = /\bctx\s*\.\s*provide\s*\(/g
      let m: RegExpExecArray | null
      while ((m = re.exec(code)) !== null) {
        total += 1
        const open = code.indexOf('(', m.index)
        const call = code.slice(m.index, open + readCall(code, open).length).replace(/\s+/g, ' ')
        if (!/^ctx\s*\.\s*provide\s*\(\s*resolveServiceName\s*\(\s*ctx\s*,/.test(call)) {
          bare.push(`${file}: ${call.slice(0, 120)}`)
        }
      }
    }
    expect(bare).toEqual([])
    expect(total).toBe(2)
    const index = TS_CODES.find(([file]) => file === 'index.ts')?.[1] ?? ''
    expect(index).toContain("resolveServiceName(ctx, 'accountPool')")
    expect(index).toContain("resolveServiceName(ctx, 'officeaceAuth')")
  })

  it('resolveServiceName(ctx, …) 的第二参必须含 Auth（或 accountPool）—— 参数写错会被抓到', () => {
    const bad: string[] = []
    let total = 0
    for (const [file, code] of TS_CODES) {
      const re = /\bresolveServiceName\s*\(\s*ctx\s*,/g
      let m: RegExpExecArray | null
      while ((m = re.exec(code)) !== null) {
        total += 1
        const open = code.indexOf('(', m.index)
        const call = readCall(code, open)
        const inner = call.slice(1, -1)
        const arg = inner.slice(inner.indexOf(',') + 1).trim()
        if (!/Auth|accountPool/.test(arg)) bad.push(`${file}: ${call.slice(0, 120)}`)
      }
    }
    expect(bad).toEqual([])
    expect(total).toBe(28) // 26 个 super + 2 个 provide
  })

  /**
   * ⚠️ 计数从 **7** 降到 **4** 是 GitHub #305 的**预期结果**，不是回归：
   * `minimax-auth` 原来的 4 处里有 3 处只为读 `pool.minimaxXff()`（身份查询、目录拉取、
   * 会员信息），该功能（伪造 `X-Forwarded-For`）在 #305 里被整体移除 ⇒ 那 3 处一并删除。
   * 现在剩 1 处（`refreshAccountCredential` 回写池），职责仍然是「绝不退回裸读 `ctx.accountPool`」。
   * 将来再加 owner-pool 读取点时，**同步改这里的期望值**（宁可改数字，不要删断言）。
   */
  it('ownAccountPool 的 3 个生产调用点：minimax-auth 1 + zcode-auth 1 + qwenwork-auth 1（本地 Task4 已删 scheduleRefresh 死方法），且三文件不得退回裸读（A4/A5）', () => {
    const callFiles: string[] = []
    let total = 0
    for (const [file, code] of TS_CODES) {
      if (file === 'service-name.ts') continue // 定义处
      const re = /(?<![\w$])ownAccountPool\s*(?:<[^<>]*>)?\s*\(/g
      for (const _m of code.matchAll(re)) {
        total += 1
        callFiles.push(file)
      }
    }
    expect(total).toBe(3)
    expect([...new Set(callFiles)].sort()).toEqual(['minimax-auth.ts', 'qwenwork-auth.ts', 'zcode-auth.ts'])

    const minimax = TS_CODES.find(([file]) => file === 'minimax-auth.ts')?.[1] ?? ''
    const zcode = TS_CODES.find(([file]) => file === 'zcode-auth.ts')?.[1] ?? ''
    const bareRead = /ctx\s*(?:\.\s*accountPool\b|\??\.\s*get\s*\(\s*['"`]accountPool['"`]|\s*\[\s*['"`]accountPool['"`]\s*\])/
    expect(minimax).not.toMatch(bareRead)
    expect(zcode).not.toMatch(bareRead)
    expect((minimax.match(/ownAccountPool\s*</g) ?? []).length).toBe(1)
    expect((zcode.match(/ownAccountPool\s*</g) ?? []).length).toBe(1)
    const qwenwork = TS_CODES.find(([file]) => file === 'qwenwork-auth.ts')?.[1] ?? ''
    expect(qwenwork).not.toMatch(bareRead)
    expect((qwenwork.match(/ownAccountPool\s*</g) ?? []).length).toBe(1)
  })
})

describe('★ apply() 级「冲突」集成测试：预占 qoderAuth / accountPool 时整份 apply() 不抛', () => {
  it('rival 先占两名字 → apply 不抛 → codearts-auth:* 出现 → ownAccountPool 拿自己的池', async () => {
    const { apply } = await import('../../src/index.js')
    const dir = mkdtempSync(join(tmpdir(), 'dsh-service-name-conflict-'))
    const prevStateDir = process.env.DSH_JET_HUB_STATE_DIR
    process.env.DSH_JET_HUB_STATE_DIR = dir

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
    class FakeCommands { register(): () => void { return () => {} } }
    class FakeLlm {
      registerConfigurableProviders(): { replace: () => void } { return { replace: () => {} } }
      registerAdapter(): { replace: () => void } { return { replace: () => {} } }
    }

    const root = new Context()
    root.provide('credentials', new FakeCredentials() as never)
    root.provide('commands', new FakeCommands() as never)
    root.provide('llm', new FakeLlm() as never)
    const rivalQoder = { rival: 'qoderAuth' }
    const rivalPool = { rival: 'accountPool' }
    root.provide('qoderAuth', rivalQoder as never)
    root.provide('accountPool', rivalPool as never)

    let inner: Context | undefined
    let err: unknown
    const fiber = root.plugin({
      apply: (context: Context) => {
        inner = context
        try { apply(context as never) } catch (e) { err = e; throw e }
      },
    })
    try {
      await flush(30)
      expect(err).toBeUndefined()
      expect(inner).toBeDefined()
      // rival 仍占裸名；hub 的名字进了自己的命名空间。
      expect(root.get('qoderAuth', false)).toBe(rivalQoder)
      expect(root.get('accountPool', false)).toBe(rivalPool)
      expect(root.get('codearts-auth:qoderAuth', false)).toBeDefined()
      const ownPool = root.get('codearts-auth:accountPool', false)
      expect(ownPool).toBeDefined()
      expect(ownPool).not.toBe(rivalPool)
      expect(ownAccountPool(inner as Context)).toBe(ownPool)
      expect(ownAccountPool(inner as Context)).not.toBe(rivalPool)
    } finally {
      await fiber.dispose()
      if (prevStateDir === undefined) delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR = prevStateDir
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 临时目录 */ }
    }
  }, 60_000)
})
