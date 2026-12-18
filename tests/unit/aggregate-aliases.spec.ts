import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
