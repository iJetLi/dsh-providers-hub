import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseTeleagentCredential, type TeleagentCredential } from '../../src/teleagent.js'
import { TELEAGENT, TELEAGENT_MODELS } from '../../src/teleagent-product.js'
import { computeTeleagentSignature, teleagentTrackingId } from '../../src/teleagent-sign.js'
import { CREDENTIALS_PATH, extractYamlScalar, readCredentialsFile } from './workbuddy-credential.js'

const enabled = process.env.DSH_TELEAGENT_E2E === '1'
const describeGate = enabled ? describe : describe.skip

function readCredential(): TeleagentCredential {
  const raw = process.env.DSH_TELEAGENT_CREDENTIAL_JSON?.trim()
  if (raw) {
    const credential = parseTeleagentCredential(raw)
    if (!credential) throw new Error('DSH_TELEAGENT_CREDENTIAL_JSON 无效')
    return credential
  }

  let yaml: string
  try {
    yaml = readCredentialsFile(CREDENTIALS_PATH)
  } catch {
    throw new Error('无法读取 .credentials.yaml，请设置 DSH_TELEAGENT_CREDENTIAL_JSON')
  }
  function scalar(ref: string): string | undefined {
    try {
      return extractYamlScalar(yaml, ref)
    } catch {
      return undefined
    }
  }
  for (const [, ref] of yaml.matchAll(/^[ \t]*(TELEAGENT_ACCOUNT_[A-Za-z0-9_]+):/gm)) {
    const credential = parseTeleagentCredential(scalar(ref))
    if (credential) return credential
  }
  const legacy = parseTeleagentCredential(scalar('TELEAGENT_ACCESS_TOKEN'))
  if (!legacy) throw new Error('请先在 Jet Hub 登录 TeleAgent 或设置 DSH_TELEAGENT_CREDENTIAL_JSON')
  return {
    ...legacy,
    install_id: legacy.install_id ?? scalar('TELEAGENT_INSTALL_ID'),
    device_id: legacy.device_id ?? scalar('TELEAGENT_DEVICE_ID'),
  }
}

interface ModelOption {
  model: string
  display_name: string
  points_multiplier: string
  context_limit: { context: number; output: number } | null
}

describeGate('TeleAgent 只读模型目录探针（不消耗积分）', () => {
  it('GET model-options 返回非空目录，逐条对照静态表', async () => {
    const credential = readCredential()
    const pathWithQuery = '/api/v1/model-options?language=zh-CN'
    const signPath = '/superCowork/sapi' + pathWithQuery
    const appVersion = process.env.DSH_TELEAGENT_PROBE_APP_VERSION?.trim() || '3.0.1'
    const ts = String(Math.floor(Date.now() / 1000))
    const nonce = randomUUID()
    const sid = teleagentTrackingId('ses')
    const signature = computeTeleagentSignature({
      token: credential.access_token,
      installId: credential.install_id ?? '',
      tsSec: Number(ts),
      nonce,
      body: '',
      method: 'GET',
      signPath,
      appVersion,
    })
    const response = await fetch(TELEAGENT.apiBase + pathWithQuery, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Language': 'zh-CN',
        'Cache-Control': 'no-cache',
        'User-Agent': TELEAGENT.userAgent,
        Authorization: 'Bearer ' + TELEAGENT.channelApiKey,
        'X-Token': credential.access_token,
        'X-Timestamp': ts,
        'X-Nonce': nonce,
        'X-SuperAgent-Device-Id': credential.device_id ?? '',
        'X-Superagent-Install-Id': credential.install_id ?? '',
        'X-Superagent-Sign-Version': TELEAGENT.signVersion,
        'X-Superagent-Signature': signature,
        'X-OS-Type': 'android',
        'X-Channel-Id': 'official',
        'X-Runtime-Env': 'web',
        'X-Client-Platform': 'web',
        'X-App-Version': appVersion,
        'X-Route-Target': TELEAGENT.routeTarget,
        'X-Request-Id': randomUUID(),
        'X-Session-Id': sid,
        'X-Message-Id': teleagentTrackingId('msg'),
        'X-Teleai-Root-Session-Id': sid,
        'X-Teleai-Run-Unit-Type': 'agent_loop',
        'X-Teleai-Upstream-Request-Id': randomUUID(),
      },
    }).catch(() => { throw new Error('TeleAgent 模型目录请求失败') })
    expect(response.status).toBe(200)
    const body = await response.json().catch(() => {
      throw new Error('TeleAgent 模型目录响应不是有效的 JSON')
    }) as { code: number; data: { models: ModelOption[] } }
    expect(body.code).toBe(0)
    const models = body.data?.models
    expect(Array.isArray(models)).toBe(true)
    expect(models.length).toBeGreaterThan(0)
    for (const option of models) {
      expect(typeof option.model === 'string' && option.model.trim() !== '').toBe(true)
      expect(typeof option.display_name === 'string' && option.display_name.trim() !== '').toBe(true)
      const entry = TELEAGENT_MODELS.find(({ id }) => id === option.model)
      expect(entry, option.model).toBeDefined()
      const rawRate = typeof option.points_multiplier === 'string' ? option.points_multiplier.trim() : ''
      const parsedRate = rawRate === '' ? 0 : Number(rawRate)
      expect(parsedRate, option.model).toBe(entry!.rate)
      if (option.context_limit !== null) {
        expect(option.context_limit.context, option.model).toBe(entry!.contextWindow)
        expect(option.context_limit.output, option.model).toBe(entry!.maxTokens)
      }
      console.log('[teleagent]', {
        id: option.model,
        rate: option.points_multiplier,
        context: option.context_limit?.context ?? null,
        output: option.context_limit?.output ?? null,
      })
    }
  })
})
