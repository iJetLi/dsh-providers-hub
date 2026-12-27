import { createServer, request } from 'node:http'
import { describe, expect, it } from 'vitest'
import { createOpenAiGateway, SSE_KEEPALIVE_INTERVAL_MS } from '../../src/openai-gateway/server.js'

async function freePort(): Promise<number> {
  const server = createServer()
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function callStream(port: number, path: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-key',
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const ENV = (port: number) => ({
  DSH_OPENAI_GATEWAY_PORT: String(port),
  DSH_OPENAI_GATEWAY_API_KEY: 'test-key',
})

describe('OpenAI gateway SSE keepalive', () => {
  it('默认心跳间隔为 15s', () => {
    expect(SSE_KEEPALIVE_INTERVAL_MS).toBe(15_000)
  })

  it('两个流式入口在等待上游首帧期间都会发送 : keepalive 注释帧且不影响正文与收尾', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({
      env: ENV(port),
      sseKeepaliveIntervalMs: 40,
      llm: {
        listProviders: () => [{ id: 'workbuddy' }],
        listModels: async () => [{ provider: 'workbuddy', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }],
        resolveModelInfo: async () => ({ provider: 'workbuddy', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }),
        stream: async function* () {
          await new Promise((resolve) => setTimeout(resolve, 130))
          yield { type: 'text-delta' as const, index: 0, text: 'hello' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        },
      },
    })
    await gateway.start()
    try {
      const chat = await callStream(port, '/v1/chat/completions', {
        model: 'workbuddy/glm-5.3-flash',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(chat.status).toBe(200)
      expect((chat.body.match(/^: keepalive$/gm) ?? []).length).toBeGreaterThanOrEqual(2)
      expect(chat.body).toContain('"content":"hello"')
      expect(chat.body).toContain('data: [DONE]')

      const responses = await callStream(port, '/v1/responses', {
        model: 'workbuddy/glm-5.3-flash',
        stream: true,
        input: 'hi',
      })
      expect(responses.status).toBe(200)
      expect((responses.body.match(/^: keepalive$/gm) ?? []).length).toBeGreaterThanOrEqual(2)
      expect(responses.body).toContain('"delta":"hello"')
      expect(responses.body).toContain('event: response.completed')
    } finally {
      await gateway.close()
    }
  })

  it('sseKeepaliveIntervalMs 为 0 时不发送心跳注释帧', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({
      env: ENV(port),
      sseKeepaliveIntervalMs: 0,
      llm: {
        listProviders: () => [{ id: 'workbuddy' }],
        listModels: async () => [{ provider: 'workbuddy', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }],
        resolveModelInfo: async () => ({ provider: 'workbuddy', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }),
        stream: async function* () {
          await new Promise((resolve) => setTimeout(resolve, 70))
          yield { type: 'text-delta' as const, index: 0, text: 'ok' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        },
      },
    })
    await gateway.start()
    try {
      const chat = await callStream(port, '/v1/chat/completions', {
        model: 'workbuddy/glm-5.3-flash',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(chat.status).toBe(200)
      expect(chat.body).not.toContain(': keepalive')
      expect(chat.body).toContain('"content":"ok"')
    } finally {
      await gateway.close()
    }
  })
})
