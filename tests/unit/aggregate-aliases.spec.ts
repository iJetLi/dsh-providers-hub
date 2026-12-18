import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AggregateAdapter } from '../../src/aggregate-adapter.js'
import { AggregateAliases } from '../../src/aggregate-aliases.js'
import { applyModelAliases, buildVirtualModels } from '../../src/aggregate-catalog.js'

let home: string
let file: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'jet-alias-'))
  file = join(home, 'jet-hub', 'model-aliases.json')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const row = { provider: 'doubao', realId: 'person-qwen4-max', target: 'separate' }
const catalogs = { doubao: [{ id: row.realId }], buddy: [{ id: 'qwen4-max' }] }
const base = buildVirtualModels(catalogs)

/**
 * 最小 `ctx.llm` 替身：只实现目录读取与派发，**不碰网络**。
 *
 * ⚠️ `listProviders` 必须与 `catalogs` 的键一致（`refreshCatalog` 按它逐渠道读目录）。
 */
function makeLlm(providerCatalogs: Record<string, { id: string }[]> = catalogs) {
  const listModels = vi.fn(async (id: string) => providerCatalogs[id] ?? [])
  const llm = {
    listModels,
    listProviders: () => Object.keys(providerCatalogs).map(id => ({ id, name: id })),
    resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
    stream: async function* () {
      yield { type: 'text', text: 'ok' }
    },
  }
  return { llm, listModels }
}

describe('聚合自定义模型映射', () => {
  it('不重复存储默认表，支持精确覆盖内置补丁、重启恢复和离线删除', () => {
    const store = new AggregateAliases(home, vi.fn())
    expect(applyModelAliases(base, store.entries)).toBe(base)
    store.update({ ...row, expected: null }, base)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([row])
    const reopened = new AggregateAliases(home, vi.fn())
    const split = applyModelAliases(base, reopened.entries)
    expect(split.map(m => m.key)).toEqual(['qwen4-max', 'separate'])
    expect(split[1]?.candidates[0]).toMatchObject({ defaultKey: 'qwen4-max', via: 'patch', realId: row.realId })
    reopened.update({ ...row, target: null, expected: row.target }, [])
    expect(new AggregateAliases(home, vi.fn()).entries.size).toBe(0)
  })

  it('异名跨渠道合并，修改目标后原分组消失，恢复默认时不污染原始目录', () => {
    const source = buildVirtualModels({ buddy: [{ id: 'one' }], codearts: [{ id: 'two' }] })
    const store = new AggregateAliases(home, vi.fn())
    const origin = { provider: 'codearts', realId: 'two' }
    store.update({ ...origin, target: 'separate', expected: null }, source)
    store.update({ ...origin, target: 'one', expected: 'separate' }, source)
    const merged = applyModelAliases(source, store.entries)
    expect(merged.map(m => m.key)).toEqual(['one'])
    expect(merged[0]?.candidates.map(c => [c.provider, c.realId])).toEqual([['buddy', 'one'], ['codearts', 'two']])
    store.update({ ...origin, target: null, expected: 'one' }, source)
    expect(applyModelAliases(source, store.entries).map(m => m.key)).toEqual(['one', 'two'])
  })

  it('只命中精确来源，不递归改写目标，也不激活保留入口', () => {
    const source = buildVirtualModels({ buddy: [{ id: 'A/B' }, { id: 'a/b' }, { id: 'x' }, { id: 'auto' }] })
    const store = new AggregateAliases(home, vi.fn())
    const edit = (realId: string, target: string) => store.update({ provider: 'buddy', realId, target, expected: null }, source)
    edit('A/B', 'x')
    edit('x', 'y')
    expect(() => edit('auto', 'z')).toThrow()
    const groups = applyModelAliases(source, store.entries)
    expect(groups.find(m => m.key === 'x')?.candidates.map(c => c.realId)).toEqual(['A/B'])
    expect(groups.find(m => m.key === 'y')?.candidates.map(c => c.realId)).toEqual(['x'])
    expect(groups).toHaveLength(3)
  })

  it.each(['{', '{}', JSON.stringify([null, row, { ...row, target: 'another' }, {}, { ...row, target: 'auto' }])])(
    '坏配置只警告一次，合法项仍生效，保留损坏原文 %s', raw => {
      mkdirSync(join(home, 'jet-hub'))
      writeFileSync(file, raw)
      const warn = vi.fn()
      const store = new AggregateAliases(home, warn)
      expect(warn).toHaveBeenCalledTimes(1)
      expect([...store.entries.values()]).toEqual(raw.startsWith('[') ? [row] : [])
      expect(() => store.update({ ...row, expected: null }, base)).toThrow()
      expect(readFileSync(file, 'utf8')).toBe(raw)
    },
  )

  it('拒绝非法目标、过期编辑和外部文件冲突', () => {
    const store = new AggregateAliases(home, vi.fn())
    for (const target of ['auto', 'default-model', 'constructor', 'x/y', '', 'X', 'qwen4-max', 42]) {
      expect(() => store.update({ ...row, target, expected: null }, base)).toThrow()
    }
    store.update({ ...row, expected: null }, base)
    expect(() => store.update({ ...row, expected: null }, base)).toThrow(/变更/)
    writeFileSync(file, '[]')
    expect(() => store.update({ ...row, expected: row.target, target: null }, base)).toThrow(/外部修改/)
    expect(readFileSync(file, 'utf8')).toBe('[]')
    expect([...store.entries.values()]).toEqual([row])
  })

  it('拆分和恢复即刻切换真实派发，原始 ID 保持不变，不重复拉取渠道', async () => {
    const sent: string[] = []
    const listModels = vi.fn(async (id: keyof typeof catalogs) => catalogs[id])
    const llm = {
      listModels,
      listProviders: () => Object.keys(catalogs).map(id => ({ id, name: id })),
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
      stream: async function* ({ provider, model }: { provider: string; model: string }) {
        sent.push(provider + '/' + model)
        yield { type: 'text', text: 'ok' }
      },
    }
    const adapter = new AggregateAdapter({ llm } as never, {
      aliases: new AggregateAliases(home, vi.fn()),
      accountPool: {
        disabledModelsFor: () => new Set(),
        getAvailableAccount: async () => ({ entry: { id: 'a' }, credential: {} }),
      } as never,
      expiryProbe: async provider => provider === 'doubao' ? 100 : 900,
    })
    async function send(id: string) {
      const call = await adapter.prepareCall('aggregate', id)
      for await (const _ of call.stream({ messages: [] } as never)) { /* 消费完整响应 */ }
    }
    await send('qwen4-max')
    await adapter.setAlias({ ...row, expected: null })
    await send('qwen4-max')
    await send('separate')
    await adapter.setAlias({ ...row, expected: row.target, target: null })
    await send('qwen4-max')
    expect(sent).toEqual(['doubao/person-qwen4-max', 'buddy/qwen4-max', 'doubao/person-qwen4-max', 'doubao/person-qwen4-max'])
    expect(listModels).toHaveBeenCalledTimes(2)
  })

  it('被拒候选拆分后仍被拒，同渠道留在原组的候选不会被误判为 ID 漂移', async () => {
    const llm = {
      listProviders: () => [{ id: 'qoder', name: 'qoder' }],
      listModels: async () => [{ id: 'a', name: 'Example' }, { id: 'b', name: 'Example' }],
    }
    const adapter = new AggregateAdapter({ llm } as never, {
      aliases: new AggregateAliases(home, vi.fn()),
      accountPool: { disabledModelsFor: () => new Set() } as never,
      rejections: () => ({ example: { qoder: { a: true } } }),
      allowed: () => ({ example: { qoder: { b: true } } }),
    })
    await adapter.describeCatalog()
    await adapter.setAlias({ provider: 'qoder', realId: 'a', target: 'solo', expected: null })
    const { models } = await adapter.describeCatalog()
    expect(models.find(m => m.canonicalId === 'solo')?.candidates[0]?.state).toBe('rejected')
    expect(models.find(m => m.canonicalId === 'example')?.candidates[0]?.state).toBe('allowed')
    expect(adapter.gateKey('solo', 'qoder', 'a')).toBe('example')
  })
})

/**
 * 双审 B1：**关闭记录的是「模型 ID」，不是「那条来源」**。
 *
 * 这条**钉住现状**（不是修缺陷）：把候选拆到新组后，新组 ID 默认开启，原 ID 仍隐藏。
 * ⚠️ 不要为了「让它继承关闭位」而改这条用例 —— 那会让「拆分」这个功能自相矛盾
 *（拆出来还是不可用），语义理由见 `aggregate-adapter.ts` 的 `listModels` 注释与 README。
 */
describe('关闭的是模型 ID（双审定案）', () => {
  it('关闭 qwen4-max ⇒ 拆出 separate 后它默认开启，候选开关仍按原分组单独控制', async () => {
    const disabled = new Set<string>()
    const allowed: Record<string, Record<string, Record<string, boolean>>> = {}
    const rejected: Record<string, Record<string, Record<string, boolean>>> = {}
    // `qiniu` **刻意选它**：它进聚合目录但**未接入临期折算**（不在
    // `WIRED_EXPIRY_PROVIDERS`）⇒ 它的候选默认是「无临期积分 · 默认不参与」，
    // 正好用来验证 `allowed` 那一格（唯一能「手工打开」的格）。
    const { llm } = makeLlm({ ...catalogs, qiniu: [{ id: 'qwen4-max' }] })
    const adapter = new AggregateAdapter({ llm } as never, {
      aliases: new AggregateAliases(home, vi.fn()),
      accountPool: { disabledModelsFor: () => disabled } as never,
      allowed: () => allowed,
      rejections: () => rejected,
    })
    const ids = async () => (await adapter.listModels('aggregate')).map(m => m.id)
    // ⚠️ 先**等**一次目录推导：`listModels` 冷启动时只同步返「已知目录」（`['auto']`），
    //    真正的渠道读取在后台补算（见 `catalogForListModels` 的注释）⇒ 不等这一次，
    //    第一条断言拿到的是空目录，整条用例会去验证一个不存在的时序。
    await adapter.describeCatalog()
    expect(await ids()).toEqual(['auto', 'qwen4-max'])

    // ① 关闭该模型 ⇒ 从选择器消失。
    disabled.add('qwen4-max')
    expect(await ids()).toEqual(['auto'])

    // ② 把 **buddy**（已接入临期折算 ⇒ 默认参与）那条拆到新 ID ⇒ 新 ID 以**开启**态出现，
    //    原 ID 仍隐藏。「关闭记的是 ID，不是来源」的全部含义就在这两行。
    await adapter.setAlias({ provider: 'buddy', realId: 'qwen4-max', target: 'separate', expected: null })
    expect(await ids()).toEqual(['auto', 'separate'])

    // ③ 候选级的 `rejected` 照样生效，写的是**原分组** key（`gateKey`），与它挂在哪个 ID
    //    下无关；且「用户主动拒绝」不会把模型藏起来（恢复入口不丢，见 listModels 方法头）。
    expect(adapter.gateKey('separate', 'buddy', 'qwen4-max')).toBe('qwen4-max')
    rejected['qwen4-max'] = { buddy: { 'qwen4-max': true } }
    expect((await adapter.describeCatalog()).models
      .find(m => m.canonicalId === 'separate')?.candidates[0]?.state).toBe('rejected')
    expect(await ids()).toEqual(['auto', 'separate'])
    delete rejected['qwen4-max']

    // ④ 候选级的 `allowed` 同样按原分组 key：把 **qiniu**（未接入 ⇒ 默认不参与）那条拆出来，
    //    新 ID 默认**不**出现；手工打开（写原分组 key）后才出现 —— 单独控制成立。
    await adapter.setAlias({ provider: 'qiniu', realId: 'qwen4-max', target: 'unwired-only', expected: null })
    expect(adapter.gateKey('unwired-only', 'qiniu', 'qwen4-max')).toBe('qwen4-max')
    expect(await ids()).toEqual(['auto', 'separate'])
    allowed['qwen4-max'] = { qiniu: { 'qwen4-max': true } }
    expect(await ids()).toEqual(['auto', 'separate', 'unwired-only'])
    allowed['qwen4-max'] = { qiniu: { 'qwen4-max': false } }
    expect(await ids()).toEqual(['auto', 'separate'])
  })
})

/**
 * 双审 B2-1：宿主 → 面板的**字段契约**（对抗审计 M18 全绿但零测试）。
 *
 * ⚠️ 这里断言的是「面板真正读的那几个字段」，不是内部实现：`aliases`（数组，元素恰
 * `provider` / `realId` / `target`）、可选 `aliasWarning`（字符串）、候选的 `via` /
 * `defaultKey`。少任何一个，面板都会**静默**退化（入口不出现 / 角标不显示 / 告警丢失）。
 */
describe('面板字段契约：aliases / aliasWarning / 候选来源', () => {
  const adapterWith = (aliases?: AggregateAliases) => {
    const { llm } = makeLlm()
    return new AggregateAdapter({ llm } as never, {
      ...(aliases ? { aliases } : {}),
      accountPool: { disabledModelsFor: () => new Set<string>() } as never,
    })
  }

  it('下发的 aliases 元素恰为 {provider, realId, target}，覆盖过的候选带 defaultKey', async () => {
    const store = new AggregateAliases(home, vi.fn())
    store.update({ ...row, expected: null }, base)
    const res = await adapterWith(store).describeCatalog()
    expect(res.aliases).toEqual([row])
    // 元素**不得**多带字段（多带会让「保存后回填」把内部状态漏进渲染层）。
    expect(Object.keys(res.aliases?.[0] ?? {})).toEqual(['provider', 'realId', 'target'])
    expect(res.aliasWarning).toBeUndefined()

    const split = res.models.find(m => m.canonicalId === 'separate')?.candidates[0]
    expect(split).toMatchObject({ provider: 'doubao', realId: row.realId, defaultKey: 'qwen4-max', via: 'patch' })
    // ⚠️ 未覆盖的候选**不得**留 `defaultKey: undefined` 的自有键（RPC 边界上它会被
    //    `JSON.stringify` 丢掉 ⇒ 宿主内存里的目录与面板拿到的目录分叉）。
    const plain = res.models.find(m => m.canonicalId === 'qwen4-max')?.candidates[0]
    expect(plain?.via).toBe('id')
    expect(Object.hasOwn(plain ?? {}, 'defaultKey')).toBe(false)
  })

  it('未配置映射时不发 aliases / aliasWarning（面板据此收起入口）', async () => {
    const res = await adapterWith().describeCatalog()
    expect(Object.hasOwn(res, 'aliases')).toBe(false)
    expect(Object.hasOwn(res, 'aliasWarning')).toBe(false)
    // 老宿主形态：候选上没有 `via` / `defaultKey`（角标不渲染）。
    const candidate = res.models.find(m => m.canonicalId === 'qwen4-max')?.candidates[0]
    expect(Object.hasOwn(candidate ?? {}, 'via')).toBe(false)
  })

  it('损坏配置：aliasWarning 有值、aliases 为空，目录照常下发；部分坏行只丢坏项', async () => {
    mkdirSync(join(home, 'jet-hub'))
    writeFileSync(file, '{')
    const broken = await adapterWith(new AggregateAliases(home, vi.fn())).describeCatalog()
    expect(typeof broken.aliasWarning).toBe('string')
    expect(broken.aliasWarning).toMatch(/无法读取映射/)
    expect(broken.aliases).toEqual([])
    expect(broken.models.map(m => m.canonicalId)).toContain('qwen4-max')

    // 部分坏行：合法项仍在（面板必须能继续显示并编辑它们），告警说明跳过了第几条。
    writeFileSync(file, JSON.stringify([row, { provider: 'buddy', realId: 'qwen4-max', target: 'auto' }]))
    const partial = await adapterWith(new AggregateAliases(home, vi.fn())).describeCatalog()
    expect(partial.aliases).toEqual([row])
    expect(partial.aliasWarning).toMatch(/序号 2/)
  })

  it('路径被目录占用时报 errno，而不是「文件应为 JSON 数组」', () => {
    mkdirSync(join(home, 'jet-hub'))
    mkdirSync(file) // 用目录冒充配置文件（EISDIR / EACCES 这类**读取**错误）
    const warn = vi.fn()
    const store = new AggregateAliases(home, warn)
    expect(store.warning).toMatch(/无法读取映射：E/)
    expect(store.warning).not.toMatch(/JSON 数组/)
    expect(warn).toHaveBeenCalledTimes(1)
    // 读取失败同样是「不可编辑」：宿主的 `update()` 在有 warning 时直接抛。
    expect(() => store.update({ ...row, expected: null }, base)).toThrow(/E/)
  })
})

/**
 * 双审 B2-3：**原子写**的源码级守卫（弱牙，但能挡住「回归成直写」）。
 *
 * ⚠️ 为什么不是行为用例：真实行为（先写 `.tmp` 再 `rename`）在单测里**观测不到**
 * —— 没有崩溃注入点，而「没崩」正是它的设计目标。这里只锁**形态**：
 * 必须 `renameSync`、临时名必须含 `randomUUID()`（防并发互踩）、**不得**直接覆盖。
 */
describe('原子写守卫（源码级）', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(resolve(here, '../../src/aggregate-aliases.ts'), 'utf8')

  it('写盘必须 tmp + rename，且临时名含 randomUUID', () => {
    expect(src).toContain('renameSync')
    expect(src).toMatch(/const tmp = this\.path \+ '\.' \+ randomUUID\(\)/)
    expect(src).toMatch(/writeFileSync\(tmp,/) // 写到临时文件，不是目标路径
    // ⚠️ 正面缺口：直接覆盖目标文件 ⇒ 崩溃/断电时留下半截 JSON，
    //    下一次启动变成「配置损坏 ⇒ 面板整体禁用」，而用户什么都没做错。
    expect(src).not.toMatch(/writeFileSync\(\s*this\.path/)
  })
})
