import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../../src/account-pool.js'
import {
  activeChannelPoolCount, clearChannelAccountProxyLookups, closeAllChannelTransports, getChannelTransport, resolveChannelRoute,
} from '../../src/channel-http-client.js'
import { BUILTIN_NO_PROXY, PROXY_SUPPORTED_CHANNELS, initNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'
import { HARDCODED_PROBE_EXIT_URL } from '../../src/network-probe-rpc.js'
import { activateNetworkPanelSettings, handleNetworkSettingsRpc } from '../../src/network-settings-rpc.js'

const logger = { info: vi.fn(), warn: vi.fn() }
const context = { logger } as never
const AUTH_PROXY = 'http://demo-user:candidate-password@127.0.0.1:7981'
const OTHER_PROXY = 'http://127.0.0.1:7982'
const TARGET = 'https://oauth2.googleapis.com/token'
let dir: string
let statePath: string
let pool: AccountPool
let server: Server | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-network-panel-'))
  statePath = join(dir, 'jet-hub', 'state.json')
  vi.stubEnv('DSH_JET_HUB_STATE_DIR', dir)
  initNetworkConfig({ home: dir, env: {} })
  pool = new AccountPool(context)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  await closeAllChannelTransports(50)
  clearChannelAccountProxyLookups()
  setActiveNetworkConfig(undefined)
  if (server !== undefined) {
    const current = server
    server = undefined
    await new Promise<void>((resolve) => current.close(() => resolve()))
  }
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

async function rpc(method: string, body: unknown = {}, deps?: Parameters<typeof handleNetworkSettingsRpc>[3]) {
  return await handleNetworkSettingsRpc(pool, `network.settings.${method}`, body, deps) as {
    ok: boolean
    value?: any
    error?: { code: string; message: string }
  }
}

async function globalSave(proxy: string | undefined, noProxy: string[] = [], action = 'save') {
  const draft = { ...(proxy === undefined ? {} : { proxy }), noProxy }
  const preview = await rpc('previewGlobal', { ...draft, action })
  expect(preview.ok).toBe(true)
  return await rpc('setGlobal', { ...draft, action, confirmation: preview.value.confirmation })
}

function findChannel(value: any, id: string) {
  return value.channels.find((channel: { id: string }) => channel.id === id)
}

function assertNoCredentials(value: unknown) {
  expect(JSON.stringify(value)).not.toMatch(/demo-user|candidate-password/)
}

const proxyUrl = (channel: string, account = '', url = TARGET, poolAccountProxy?: string) => {
  const effective = resolveChannelRoute(channel, account, url, { poolAccountProxy })
  return effective.mode === 'direct' ? 'direct' : effective.proxy.url
}

async function startProxy(): Promise<string> {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ip":"203.0.113.8"}')
  })
  const current = server
  await new Promise<void>((resolve) => current.listen(0, '127.0.0.1', resolve))
  const addr = current.address()
  if (typeof addr !== 'object' || addr === null) throw new Error('测试代理缺少地址')
  return `http://127.0.0.1:${addr.port}`
}

describe('渠道与全局代理：通过真实 AccountPool / FileStore 的后端契约', () => {
  it('无账号时热切换 OAuth 路由，清除面板回落 ENV/YAML，并保留自定义账号与国内路由', async () => {
    writeFileSync(join(dir, 'network.yaml'), `defaults:\n  proxy: '${AUTH_PROXY}'\n  noProxy: ['example.org', '192.168.0.0/16']\nchannels:\n  gemini:\n    proxy: direct\n    accounts:\n      yaml-account: '${OTHER_PROXY}'\n`)
    initNetworkConfig({ home: dir, env: { C2A_PROXY_GEMINI: 'http://127.0.0.1:7983', C2A_NO_PROXY: 'fd00::/8' } })
    const loaded = await rpc('get', { channel: 'gemini', accountId: 'yaml-account' })
    expect(loaded.value.channels.map((row: { id: string }) => row.id)).toEqual([...PROXY_SUPPORTED_CHANNELS])
    expect(loaded.value.global).toEqual({ panelMode: 'inherit', mode: 'proxy', origin: 'network.yaml', label: 'http://127.0.0.1:7981' })
    expect(loaded.value.accountFallback).toMatchObject({ mode: 'proxy', origin: 'network.yaml', label: OTHER_PROXY })
    expect(loaded.value.builtinNoProxy).toEqual([...BUILTIN_NO_PROXY])
    expect(loaded.value.inheritedNoProxy).toEqual(['example.org', '192.168.0.0/16', 'fd00::/8'])
    assertNoCredentials(loaded)
    expect(proxyUrl('gemini')).toBe('http://127.0.0.1:7983')

    const direct = await rpc('setChannel', { channel: 'gemini', proxy: 'direct' })
    expect(findChannel(direct.value, 'gemini')).toMatchObject({
      setting: { mode: 'direct', panelMode: 'direct', origin: 'panel' },
      fallback: { mode: 'proxy', origin: 'environment' }, inheritsGlobal: false,
    })
    expect(proxyUrl('gemini')).toBe('direct')
    expect(proxyUrl('gemini', 'yaml-account')).toBe(OTHER_PROXY)
    expect(proxyUrl('gemini', 'own-proxy', TARGET, AUTH_PROXY)).toBe(AUTH_PROXY)
    expect(proxyUrl('qodercn')).toBe('direct')

    const restored = await rpc('setChannel', { channel: 'gemini', proxy: '' })
    expect(findChannel(restored.value, 'gemini').setting).toMatchObject({ mode: 'proxy', panelMode: 'inherit', origin: 'environment' })
    expect(proxyUrl('gemini')).toBe('http://127.0.0.1:7983')
    expect((await rpc('setChannel', { channel: 'qodercn', proxy: AUTH_PROXY })).ok).toBe(false)
  })

  it('预览绑定候选和版本，批量直连与全局值同一次落盘，普通账号状态保存后重读仍在', async () => {
    const draft = { proxy: AUTH_PROXY, noProxy: [' localhost ', '10.0.0.0/8', 'FD00::/8'] }
    expect((await rpc('setChannel', { channel: 'qoder', proxy: OTHER_PROXY })).ok).toBe(true)
    const preview = await rpc('previewGlobal', draft)
    expect(preview.value.affected.map((row: { id: string }) => row.id)).toEqual(PROXY_SUPPORTED_CHANNELS.filter(id => id !== 'qoder'))
    expect(preview.value.affected.every((row: { name: string }) => row.name.length > 0)).toBe(true)
    expect(preview.value.unaffectedCount).toBe(1)
    assertNoCredentials(preview)
    expect((await rpc('setGlobal', { ...draft, proxy: OTHER_PROXY, action: 'save', confirmation: preview.value.confirmation })).error?.code).toBe('conflict')
    const [update, stale] = await Promise.all([
      rpc('setChannel', { channel: 'gemini', proxy: 'direct' }),
      rpc('setGlobal', { ...draft, action: 'direct', confirmation: preview.value.confirmations.direct }),
    ])
    expect(update.ok).toBe(true)
    expect(stale.error?.code).toBe('conflict')
    expect(proxyUrl('workbuddy')).toBe('direct')

    const saved = await globalSave(AUTH_PROXY, draft.noProxy, 'direct')
    expect(saved.ok).toBe(true)
    assertNoCredentials(saved)
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(raw.networkPanel).toEqual({
      global: AUTH_PROXY,
      channels: Object.fromEntries(PROXY_SUPPORTED_CHANNELS.map(id => [id, id === 'qoder' ? OTHER_PROXY : 'direct'])),
      noProxy: ['10.0.0.0/8', 'fd00::/8'],
    })
    await pool.setGatewayEnabled(false)
    pool = new AccountPool(context)
    activateNetworkPanelSettings(pool.getNetworkPanelSnapshot().settings)
    const reopened = await rpc('get')
    expect(reopened.value.global).toMatchObject({ mode: 'proxy', panelMode: 'proxy', origin: 'panel' })
    expect(reopened.value.noProxy).toEqual(['10.0.0.0/8', 'fd00::/8'])
    expect(proxyUrl('workbuddy')).toBe('direct')
    expect(proxyUrl('qoder', '', 'https://[fdab::123]/token')).toBe('direct')
    expect(proxyUrl('qoder', '', 'https://10.0.1.1/token')).toBe('direct')
    expect(proxyUrl('qoder', '', 'https://[::1]/token')).toBe('direct')
    expect(proxyUrl('qoder')).toBe(OTHER_PROXY)
    expect((await rpc('previewGlobal', { proxy: '', noProxy: [] })).value).toMatchObject({ affected: [], unaffectedCount: PROXY_SUPPORTED_CHANNELS.length })
    expect((await globalSave(undefined, ['10.0.0.0/8'])).value.global.mode).toBe('proxy')
  })

  it('保存失败不发布新路由，也不遗留包含口令的临时文件', async () => {
    const { value } = await rpc('previewGlobal', { proxy: AUTH_PROXY, noProxy: [] })
    mkdirSync(statePath, { recursive: true })
    const failed = await rpc('setGlobal', { proxy: AUTH_PROXY, noProxy: [], action: 'save', confirmation: value.confirmation })
    expect(failed.error?.code).toBe('save-failed')
    assertNoCredentials(failed)
    expect(proxyUrl('gemini')).toBe('direct')
    expect(readdirSync(join(dir, 'jet-hub'))).toEqual(['state.json'])
  })

  it('只摘除有效路由改变的池，新请求用新池，运行期等待在途流 close 完成不强杀，关闭宿主时按宽限兜底 destroy', async () => {
    vi.useFakeTimers()
    await globalSave(AUTH_PROXY)
    const hung = { close: vi.fn(() => new Promise<void>(() => {})), destroy: vi.fn() }
    const untouched = { close: vi.fn(() => new Promise<void>(() => {})), destroy: vi.fn() }
    const next = { close: vi.fn(), destroy: vi.fn() }
    const make = (handle: typeof untouched) => () => handle
    expect(getChannelTransport('gemini', '', TARGET, { poolFactory: () => hung }).transport).toBe(hung)
    getChannelTransport('gemini', 'custom', TARGET, { poolAccountProxy: OTHER_PROXY, poolFactory: make(untouched) })
    getChannelTransport('gemini', 'loopback', 'https://localhost/', { poolFactory: make(untouched) })
    getChannelTransport('qodercn', '', TARGET, { poolFactory: make(untouched) })
    await rpc('setChannel', { channel: 'gemini', proxy: 'direct' })
    expect(activeChannelPoolCount()).toBe(3)
    expect(hung.close).toHaveBeenCalledOnce()
    expect(untouched.close).not.toHaveBeenCalled()
    expect(getChannelTransport('gemini', '', TARGET, { poolFactory: make(next) })).toMatchObject({ transport: next, effective: { mode: 'direct' } })
    // 运行期换池不设 30s 强杀定时器，避免切断长连接 SSE 流
    await vi.advanceTimersByTimeAsync(600_000)
    expect(hung.destroy).not.toHaveBeenCalled()
    // 宿主卸载 / 进程关闭（显式传 graceMs=500）时仍保留有界兜底 destroy
    const closingAll = closeAllChannelTransports(500)
    await vi.advanceTimersByTimeAsync(500)
    await closingAll
    expect(untouched.destroy).toHaveBeenCalledOnce()
  })

  it('临时验证不碰真实缓存或磁盘，草案、清空和省略分别走候选路由，且不回显认证资料', async () => {
    await globalSave(AUTH_PROXY)
    const saved = readFileSync(statePath, 'utf8')
    const proxy = await startProxy()
    const live = getChannelTransport('gemini', '', TARGET, { poolFactory: () => ({ close: vi.fn() }) })
    const realProbe = await rpc('testChannel', { channel: 'gemini', proxy }, { unitTestProbeUrl: 'http://probe.example.invalid/ip' })
    expect(realProbe).toMatchObject({ ok: true, value: { source: 'channel', effectiveMode: 'proxy', exitIp: '203.0.113.8' } })
    expect(activeChannelPoolCount()).toBe(1)
    expect(getChannelTransport('gemini', '', TARGET).transport).toBe(live.transport)
    expect(proxyUrl('gemini')).toBe(AUTH_PROXY)
    expect(readFileSync(statePath, 'utf8')).toBe(saved)

    await rpc('setChannel', { channel: 'gemini', proxy: OTHER_PROXY })
    const fetcher = vi.fn<typeof fetch>(async () => new Response('{"ip":"203.0.113.7"}'))
    for (const [body, source, proxyLabel] of [
      [{ channel: 'gemini' }, 'channel', OTHER_PROXY],
      [{ channel: 'gemini', proxy: '' }, 'global', 'http://127.0.0.1:7981'],
    ] as const) {
      const result = await rpc('testChannel', body, { fetcher })
      expect(result).toMatchObject({ ok: true, value: { source, proxyLabel } })
      assertNoCredentials(result)
    }
    expect(proxyUrl('gemini')).toBe(OTHER_PROXY)
    expect(fetcher.mock.calls.every(([url, init]) => url === new URL(HARDCODED_PROBE_EXIT_URL).href && init?.redirect === 'error')).toBe(true)
    expect((await rpc('testChannel', { channel: 'gemini', probeUrl: 'http://127.0.0.1/anything' }, { fetcher })).ok).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
    const failed = await rpc('testChannel', { channel: 'gemini' }, {
      fetcher: async () => { throw new Error(`transport details ${AUTH_PROXY}`) },
    })
    assertNoCredentials(failed)
    const bogus = await rpc('testChannel', { channel: 'gemini' }, { fetcher: async () => new Response(AUTH_PROXY) })
    expect(bogus.error?.code).toBe('probe-parse-error')
    assertNoCredentials(bogus)
    expect((await rpc('setChannel', { channel: 'gemini', proxy: 'http://demo-user:***@127.0.0.1:7981' })).ok).toBe(false)
  })

  it('testGlobal 支持验证未保存全局草案，忽略渠道覆盖且不修改实时池与磁盘', async () => {
    await globalSave(AUTH_PROXY)
    await rpc('setChannel', { channel: 'gemini', proxy: 'direct' })
    const saved = readFileSync(statePath, 'utf8')
    const proxy = await startProxy()
    const realProbe = await rpc('testGlobal', { proxy, noProxy: [] }, { unitTestProbeUrl: 'http://probe.example.invalid/ip' })
    expect(realProbe).toMatchObject({ ok: true, value: { channel: 'global', effectiveMode: 'proxy', source: 'global', exitIp: '203.0.113.8' } })
    expect(activeChannelPoolCount()).toBe(0)
    expect(readFileSync(statePath, 'utf8')).toBe(saved)

    const fetcher = vi.fn<typeof fetch>(async () => new Response('{"ip":"203.0.113.9"}'))
    const keepSaved = await rpc('testGlobal', { noProxy: [] }, { fetcher })
    expect(keepSaved).toMatchObject({ ok: true, value: { source: 'global', effectiveMode: 'proxy', proxyLabel: 'http://127.0.0.1:7981' } })
    const forceDirect = await rpc('testGlobal', { proxy: 'direct', noProxy: [] }, { fetcher })
    expect(forceDirect).toMatchObject({ ok: true, value: { source: 'global', effectiveMode: 'direct' } })
    expect((await rpc('testGlobal', { probeUrl: 'http://127.0.0.1/anything' }, { fetcher })).ok).toBe(false)
  })

  it('action=override_all 原子清空全部渠道覆盖与账号级代理，令白名单渠道与账号统一跟随全局', async () => {
    await pool.addAccount({ id: 'gem-1', provider: 'gemini', nickname: 'gem-1', enabled: true, geminiProxy: OTHER_PROXY } as any)
    await pool.addAccount({ id: 'oc-1', provider: 'opencode', nickname: 'oc-1', enabled: true, opencodeProxy: 'direct' } as any)
    expect((await rpc('setChannel', { channel: 'gemini', proxy: OTHER_PROXY })).ok).toBe(true)
    expect((await rpc('setChannel', { channel: 'qoder', proxy: 'direct' })).ok).toBe(true)

    const saved = await globalSave(AUTH_PROXY, [], 'override_all')
    expect(saved.ok).toBe(true)
    expect(saved.value.global).toMatchObject({ panelMode: 'proxy', mode: 'proxy', origin: 'panel' })
    for (const row of saved.value.channels) {
      expect(row.setting.panelMode).toBe('inherit')
      expect(row.inheritsGlobal).toBe(true)
    }
    expect(pool.geminiProxyFor('gem-1')).toBe('')
    expect(pool.opencodeProxyFor('oc-1')).toBe('')
    expect(proxyUrl('gemini', 'gem-1', TARGET, pool.geminiProxyFor('gem-1'))).toBe(AUTH_PROXY)
    expect(proxyUrl('qoder')).toBe(AUTH_PROXY)
  })

  it('action=override_all 同时覆盖 network.yaml 与 C2A_* 的渠道/账号代理，且 previewGlobal 列出 unaffected 来源', async () => {
    writeFileSync(join(dir, 'network.yaml'), [
      'channels:',
      '  gemini:',
      `    proxy: ${OTHER_PROXY}`,
      '    accounts:',
      `      yaml-acc: ${OTHER_PROXY}`,
    ].join('\n'), 'utf8')
    vi.stubEnv('C2A_PROXY_QODER', 'http://127.0.0.1:7895')
    vi.stubEnv('C2A_PROXY_QODER_ACCOUNT_ENV_ACC', 'http://127.0.0.1:7896')
    initNetworkConfig({ home: dir, env: process.env })
    pool = new AccountPool(context)

    const pre = await rpc('previewGlobal', { proxy: AUTH_PROXY, noProxy: [] })
    expect(pre.ok).toBe(true)
    expect(pre.value.unaffected).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'gemini', origin: 'network.yaml' }),
      expect.objectContaining({ id: 'qoder', origin: 'environment' }),
    ]))

    const saved = await globalSave(AUTH_PROXY, [], 'override_all')
    expect(saved.ok).toBe(true)
    for (const row of saved.value.channels) {
      expect(row.setting.panelMode).toBe('inherit')
      expect(row.inheritsGlobal).toBe(true)
    }
    expect(proxyUrl('gemini', 'yaml-acc')).toBe(AUTH_PROXY)
    expect(proxyUrl('qoder', 'env-acc')).toBe(AUTH_PROXY)

    // 重启后从磁盘恢复依然覆盖底层 YAML 与 ENV
    await pool.setGatewayEnabled(false)
    initNetworkConfig({ home: dir, env: process.env })
    pool = new AccountPool(context)
    activateNetworkPanelSettings(pool.getNetworkPanelSnapshot().settings)
    expect(proxyUrl('gemini', 'yaml-acc')).toBe(AUTH_PROXY)
    expect(proxyUrl('qoder', 'env-acc')).toBe(AUTH_PROXY)
  })

  it('confirmation 严格绑定 action，禁止跨操作重放（预览 save 不得用来执行 override_all 删账号代理）', async () => {
    await pool.addAccount({ id: 'gem-keep', provider: 'gemini', nickname: 'gem-keep', enabled: true, geminiProxy: OTHER_PROXY } as any)
    const draft = { proxy: AUTH_PROXY, noProxy: [] }

    const defaultPreview = await rpc('previewGlobal', draft)
    expect(defaultPreview.ok).toBe(true)
    expect(defaultPreview.value.action).toBe('save')
    expect(defaultPreview.value.confirmation).toBe(defaultPreview.value.confirmations.save)
    expect(defaultPreview.value.confirmations.override_all).toBeDefined()
    expect(defaultPreview.value.confirmations.override_all).not.toBe(defaultPreview.value.confirmations.save)

    // 重放默认(save) confirmation 执行 override_all 必须 conflict，且账号级代理纹丝不动
    const replayDefaultAsOverride = await rpc('setGlobal', {
      ...draft,
      action: 'override_all',
      confirmation: defaultPreview.value.confirmation,
    })
    expect(replayDefaultAsOverride).toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect(pool.geminiProxyFor('gem-keep')).toBe(OTHER_PROXY)

    // 显式预览 action='save' 只签发 save token，不签发 override_all token
    const saveOnlyPreview = await rpc('previewGlobal', { ...draft, action: 'save' })
    expect(saveOnlyPreview.ok).toBe(true)
    expect(Object.keys(saveOnlyPreview.value.confirmations)).toEqual(['save'])
    const replaySaveOnlyAsOverride = await rpc('setGlobal', {
      ...draft,
      action: 'override_all',
      confirmation: saveOnlyPreview.value.confirmation,
    })
    expect(replaySaveOnlyAsOverride).toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect(pool.geminiProxyFor('gem-keep')).toBe(OTHER_PROXY)

    // 显式预览 override_all 拿到的 token 也不得用于 save 或 direct，也不接受非法 action
    const overridePreview = await rpc('previewGlobal', { ...draft, action: 'override_all' })
    expect(overridePreview.ok).toBe(true)
    expect(await rpc('setGlobal', { ...draft, action: 'save', confirmation: overridePreview.value.confirmation }))
      .toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect(await rpc('setGlobal', { ...draft, action: 'direct', confirmation: overridePreview.value.confirmation }))
      .toMatchObject({ ok: false, error: { code: 'conflict' } })
    expect((await rpc('previewGlobal', { ...draft, action: 'invalid' })).ok).toBe(false)
    expect(pool.geminiProxyFor('gem-keep')).toBe(OTHER_PROXY)
  })

  it('启动读盘丢弃无效面板条目时打印安全日志（不漏密码），且 network.settings.get 与运行态一致', async () => {
    logger.warn.mockClear()
    mkdirSync(join(dir, 'jet-hub'), { recursive: true })
    writeFileSync(statePath, JSON.stringify({
      accounts: [],
      disabledModels: [],
      networkPanel: {
        global: 'http://user:SecretBadPw@bad-no-port',
        channels: {
          gemini: OTHER_PROXY,
          qodercn: OTHER_PROXY,
        },
        noProxy: ['http://bad/url', '10.0.0.0/8'],
      },
    }), 'utf8')

    await pool.setGatewayEnabled(false)
    pool = new AccountPool(context)
    activateNetworkPanelSettings(pool.getNetworkPanelSnapshot().settings)

    const loaded = await rpc('get')
    expect(loaded.ok).toBe(true)
    expect(loaded.value.global).toMatchObject({ panelMode: 'inherit', mode: 'inherit' })
    expect(findChannel(loaded.value, 'gemini').setting).toMatchObject({ mode: 'proxy', panelMode: 'proxy', label: OTHER_PROXY })
    expect(loaded.value.noProxy).toEqual(['10.0.0.0/8'])
    expect(proxyUrl('gemini')).toBe(OTHER_PROXY)
    expect(proxyUrl('qoder')).toBe('direct')

    // 日志必须包含被丢弃字段名，且严禁泄漏脏代理凭据/主机名
    const warnMessages = logger.warn.mock.calls.map(([msg]) => String(msg))
    expect(warnMessages.some((msg) => msg.includes('global') && msg.includes('channels.<unsupported>') && msg.includes('noProxy'))).toBe(true)
    expect(warnMessages.join('\n')).not.toMatch(/SecretBadPw|bad-no-port|bad\/url/)

    // 即便注入未经清洗的 mock pool 快照，network.settings.get 也不得显示未清洗脏值
    const dirtyPool = {
      getNetworkPanelSnapshot: () => ({
        revision: 1,
        settings: {
          global: 'http://user:DirtyPw@dirty-no-port',
          channels: { gemini: OTHER_PROXY },
          noProxy: ['http://invalid/rule', '192.168.0.0/16'],
        } as any,
      }),
      updateNetworkPanelSettings: async () => {},
    }
    const dirtyGet = await handleNetworkSettingsRpc(dirtyPool, 'network.settings.get', {}) as { ok: boolean; value?: any }
    expect(dirtyGet.ok).toBe(true)
    expect(dirtyGet.value.global).toMatchObject({ panelMode: 'inherit', mode: 'inherit' })
    expect(findChannel(dirtyGet.value, 'gemini').setting).toMatchObject({ mode: 'proxy', panelMode: 'proxy', label: OTHER_PROXY })
    expect(dirtyGet.value.noProxy).toEqual(['192.168.0.0/16'])
    expect(JSON.stringify(dirtyGet)).not.toMatch(/DirtyPw|dirty-no-port/)
  })
})
