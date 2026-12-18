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
    expect(await resolveGatewayModelId(source, 'demo/Foo', hidden)).toBe('demo/Foo')
    expect(await resolveGatewayModelId(source, 'demo/FOO', hidden)).toBeNull()
    expect(await resolveGatewayModelId(source, 'Demo/bar', hidden)).toBe('demo/Bar')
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
})
