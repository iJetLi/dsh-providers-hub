import { describe, expect, it, vi } from 'vitest'
import { resolveGatewayModelId } from '../../src/openai-gateway/model-id.js'

function catalog(...models: string[]) {
  return {
    listProviders: () => [{ id: 'demo' }],
    listModels: vi.fn(async () => models.map(id => ({ id, name: id }))),
  }
}

describe('网关模型 ID 大小写匹配', () => {
  it('同一运行时并发复用目标渠道目录，不同运行时相互隔离', async () => {
    const source = catalog('Mixed', 'Mixed')
    const other = catalog('MIXED')
    expect(await Promise.all([
      resolveGatewayModelId(source, 'Demo/mixed'),
      resolveGatewayModelId(source, 'DEMO/Mixed'),
      resolveGatewayModelId(other, 'DEMO/mixed'),
    ])).toEqual(['demo/Mixed', 'demo/Mixed', 'demo/MIXED'])
    expect(source.listModels).toHaveBeenCalledTimes(1)
    expect(source.listModels).toHaveBeenCalledWith('demo')
    expect(other.listModels).toHaveBeenCalledTimes(1)
  })

  it('隐藏的精确项不能被改写为可见项，隐藏表不污染直连目录', async () => {
    const source = catalog('foo')
    const hidden = new Map([['demo', new Set(['Foo', 'Bar'])]])
    // ⚠️ 实参是**回调**而不是 Map：渠道 id 由本模块归一（`Demo` ⇒ `demo`），
    // 调用方拿不到归一后的键。下面第一条同时钉住「回调收到的是归一后的渠道」。
    const seen: string[] = []
    const hiddenOf = (provider: string) => {
      seen.push(provider)
      return hidden.get(provider)
    }
    expect(await resolveGatewayModelId(source, 'Demo/Foo', hiddenOf)).toBe('demo/Foo')
    expect(seen).toEqual(['demo'])
    expect(await resolveGatewayModelId(source, 'demo/FOO', hiddenOf)).toBeNull()
    expect(await resolveGatewayModelId(source, 'Demo/bar', hiddenOf)).toBe('demo/Bar')
    expect(await resolveGatewayModelId(source, 'demo/FOO')).toBe('demo/foo')
  })

  it('渠道歧义不查目录，未知渠道不跨渠道猜测', async () => {
    const source = { ...catalog('model'), listProviders: () => [{ id: 'Demo' }, { id: 'demo' }] }
    expect(await resolveGatewayModelId(source, 'DEMO/model')).toBeNull()
    expect(await resolveGatewayModelId(source, 'other/MODEL')).toBe('other/MODEL')
    expect(source.listModels).not.toHaveBeenCalled()
    expect(await resolveGatewayModelId(source, 'demo/MODEL')).toBe('demo/model')
  })

  it('目录失败或超时保留显式请求，短缓存到期后重新读取', async () => {
    vi.useFakeTimers()
    try {
      const source = catalog('Real')
      source.listModels.mockRejectedValueOnce(new Error('offline'))
        .mockImplementationOnce(() => new Promise(() => {}))
      expect(await resolveGatewayModelId(source, 'demo/REAL')).toBe('demo/REAL')
      await vi.advanceTimersByTimeAsync(2_100)
      const pending = resolveGatewayModelId(source, 'demo/REAL')
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await pending).toBe('demo/REAL')
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await resolveGatewayModelId(source, 'demo/REAL')).toBe('demo/Real')
      expect(source.listModels).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('渠道枚举抛错时原样返回显式请求（外层兜底，不改写也不上抛）', async () => {
    const listModels = vi.fn(async () => [{ id: 'real', name: 'real' }])
    const source = {
      listProviders: () => { throw new Error('providers unavailable') },
      listModels,
    }
    // 不改写（返回值 === 用户写的原串，大小写也保持原样）且不抛。
    await expect(resolveGatewayModelId(source, 'DEMO/ReAl')).resolves.toBe('DEMO/ReAl')
    // 连目录都不该去读 —— 渠道都没解析出来。
    expect(listModels).not.toHaveBeenCalled()
  })

  it('目录缓存 15 秒内命中，过期后重新读取（TTL 取值断言）', async () => {
    vi.useFakeTimers()
    try {
      const source = catalog('Old')
      expect(await resolveGatewayModelId(source, 'demo/OLD')).toBe('demo/Old')
      expect(source.listModels).toHaveBeenCalledTimes(1)
      // 目录内容变了（用户新开了一个模型），但 15 秒内必须仍用旧快照 ——
      // 这条锁的是「缓存真的存在」，没有它 TTL 写成 0 也照样全绿。
      source.listModels.mockImplementation(async () => [{ id: 'New', name: 'New' }])
      await vi.advanceTimersByTimeAsync(14_999)
      expect(await resolveGatewayModelId(source, 'demo/OLD')).toBe('demo/Old')
      expect(source.listModels).toHaveBeenCalledTimes(1)
      // 越过 15 秒 ⇒ 重读，新目录生效（这就是「过期后重新读取」的判据）。
      await vi.advanceTimersByTimeAsync(2)
      expect(await resolveGatewayModelId(source, 'demo/NEW')).toBe('demo/New')
      expect(source.listModels).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('目录降级回调按渠道报出失败与超时（供 server 侧留痕）', async () => {
    vi.useFakeTimers()
    try {
      const reasons: string[] = []
      const failing = catalog('x')
      failing.listModels.mockRejectedValueOnce(new Error('offline'))
      expect(await resolveGatewayModelId(failing, 'demo/X', undefined, (provider, reason) => {
        reasons.push(`${provider}:${reason}`)
      })).toBe('demo/X')
      expect(reasons).toEqual(['demo:error'])

      // 超时：目录永不 resolve ⇒ 2 秒后降级，并报 `timeout`（与 `error` 分开）。
      const slow = catalog('x')
      slow.listModels.mockImplementationOnce(() => new Promise(() => {}))
      const pending = resolveGatewayModelId(slow, 'demo/X', undefined, (provider, reason) => {
        reasons.push(`${provider}:${reason}`)
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await pending).toBe('demo/X')
      expect(reasons).toEqual(['demo:error', 'demo:timeout'])
    } finally {
      vi.useRealTimers()
    }
  })
})
