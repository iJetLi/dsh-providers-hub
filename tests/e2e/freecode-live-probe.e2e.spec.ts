/**
 * Freecode 官方桌面端本地中继**真机探针**（会消耗一次免费推理额度，默认跳过）。
 *
 * ## 闸门
 * `DSH_FREECODE_E2E=1` **且** `DSH_FREECODE_E2E_CONFIRM=yes`（`pnpm test:e2e:freecode`）。
 * 未设置时整个套件 skip、零网络调用。
 *
 * ## 前提
 * 官方 Freecode 桌面端已启动并登录（`~/.freecode/native/desktop/config/opencode/opencode.json`
 * 存在且中继端口可达）。
 *
 * ## 验证什么（单测证明不了的远端事实）
 * - 官方中继对**本插件适配器**的真实请求返回 200（不是只对官方引擎）；
 * - SSE 文本 `OK` 非空；
 * - 记录 `x-freecode-request-id` / `x-freecode-trace-id` 供证据落盘（输出里**不含 relayKey**）。
 *
 * ## 运行
 * ```
 * pnpm test:e2e:freecode 2>&1 | Tee-Object docs/agent-notes/freecode-live-run.log
 * ```
 * 把输出里的 `FREECODE_E2E {...}` 一行补进 `docs/agent-notes/freecode-live-evidence.md`。
 */
import { describe, expect, it } from 'vitest'
import { FreecodeAdapter } from '../../src/freecode-adapter.js'
import { readFreecodeRelayConfigSync } from '../../src/freecode.js'

const RUN = process.env.DSH_FREECODE_E2E === '1' && process.env.DSH_FREECODE_E2E_CONFIRM === 'yes'
const suite = RUN ? describe : describe.skip

suite('Freecode 本地中继真机探针', () => {
  it('适配器 → 真实中继：free 模型返回非空文本并记录 request-id/trace-id', async () => {
    const config = readFreecodeRelayConfigSync()
    const model = config.defaultModel !== '' ? config.defaultModel : config.models[0]?.id
    expect(model, '官方配置里没有可用模型').toBeTruthy()
    const seen: Array<{ status: number; timestamp: string; requestId: string | null; traceId: string | null }> = []
    const adapter = new FreecodeAdapter({
      readConfig: () => config,
      // 只包一层记录响应头；不改变请求或密钥的去向（仍只发本机回环中继）。
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init)
        seen.push({
          status: response.status,
          timestamp: new Date().toISOString(),
          requestId: response.headers.get('x-freecode-request-id'),
          traceId: response.headers.get('x-freecode-trace-id'),
        })
        return response
      },
    })
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of adapter.stream({
      provider: 'freecode',
      model,
      maxTokens: 256,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
    } as never)) {
      chunks.push(chunk as unknown as Record<string, unknown>)
    }
    const text = chunks
      .filter((chunk) => chunk['type'] === 'text-delta' && typeof chunk['text'] === 'string')
      .map((chunk) => chunk['text'] as string)
      .join('')
    const evidence = {
      provider: 'freecode',
      model,
      relay: new URL(config.baseURL).origin,
      requests: seen,
      text,
      chunkCount: chunks.length,
      relayKeyIncluded: false,
    }
    // 只打印可复核的元数据（不含任何请求头/密钥）。
    console.log(`FREECODE_E2E ${JSON.stringify(evidence)}`)
    expect(seen[0]?.status).toBe(200)
    expect(text.length).toBeGreaterThan(0)
  }, 120_000)
})
