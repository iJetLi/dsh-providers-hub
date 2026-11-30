import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_NO_PROXY,
  PROXY_SUPPORTED_CHANNELS,
  initNetworkConfig,
  loadNetworkConfig,
  parseNetworkYaml,
  resolveEffectiveProxy,
  setActiveNetworkConfig,
  summarizeNetworkConfig,
} from '../../src/network-config.js'

const tempDirs: string[] = []

function makeTempConfigDir(yamlContent?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'c2a-net-cfg-'))
  tempDirs.push(dir)
  if (yamlContent !== undefined) {
    writeFileSync(join(dir, 'network.yaml'), yamlContent, 'utf8')
  }
  return dir
}

afterEach(() => {
  setActiveNetworkConfig(undefined)
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('network-config：YAML/ENV 启动期加载、fail-fast 校验与三级路由', () => {
  it('向后兼容：无 YAML 且无 C2A_* 环境变量时正常加载，全渠道默认直连', () => {
    const dir = makeTempConfigDir()
    const cfg = loadNetworkConfig({ home: dir, env: {} })
    expect(cfg.configFileLoaded).toBe(false)
    expect(cfg.warnings).toEqual([])
    expect(cfg.defaults.noProxy).toEqual(BUILTIN_NO_PROXY)

    for (const ch of PROXY_SUPPORTED_CHANNELS) {
      const route = resolveEffectiveProxy(cfg, ch, 'acc-1', {
        targetUrl: 'https://oauth2.googleapis.com/token',
      })
      expect(route).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
    }
  })

  it('严格忽略进程级全局代理（HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NODE_USE_ENV_PROXY）', () => {
    const dir = makeTempConfigDir()
    const cfg = loadNetworkConfig({
      home: dir,
      env: {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:1080',
        NO_PROXY: 'localhost',
        NODE_USE_ENV_PROXY: '1',
      },
    })
    const geminiRoute = resolveEffectiveProxy(cfg, 'gemini', '', {
      targetUrl: 'https://oauth2.googleapis.com/token',
    })
    const codeartsRoute = resolveEffectiveProxy(cfg, 'codearts', '', {
      targetUrl: 'https://api.codearts.example.com/v1/chat/completions',
    })
    expect(geminiRoute.mode).toBe('direct')
    expect(codeartsRoute.mode).toBe('direct')
    expect([...PROXY_SUPPORTED_CHANNELS]).toEqual([
      'gemini',
      'opencode',
      'minimaxintl',
      'qoder',
      'monkeycodeintl',
      'workbuddy',
      'agnescodeintl',
      'todayintl',
      'magicrewintl',
    ])
  })

  it('启动期仅做格式 fail-fast，不探测代理端口可达性（未监听端口可正常启动）', () => {
    const dir = makeTempConfigDir(`
defaults:
  noProxy:
    - 192.168.0.0/16
    - .lan
channels:
  gemini:
    proxy: socks5://alice:s3cr3tPass@127.0.0.1:45999
    connectTimeoutMs: 8000
    tlsHandshakeTimeoutMs: 9000
    maxConnections: 16
  workbuddy:
    proxy: direct
`)
    const infoSpy = vi.fn()
    const cfg = initNetworkConfig({ home: dir, env: {}, logger: { info: infoSpy } })
    expect(cfg.configFileLoaded).toBe(true)
    const summary = summarizeNetworkConfig(cfg)
    expect(summary).toContain('gemini=socks5://alice:***@127.0.0.1:45999')
    expect(summary).toContain('workbuddy=direct（强制直连）')
    expect(summary).not.toContain('s3cr3tPass')
    expect(infoSpy).toHaveBeenCalledTimes(1)
  })

  it('三级优先级与三态语义：账号级 > 渠道级 > 全局默认；direct 强制阻断，空串继承', () => {
    const dir = makeTempConfigDir(`
defaults:
  proxy: http://10.0.0.1:8000
channels:
  gemini:
    proxy: http://10.0.0.2:8002
    accounts:
      acc-proxy: socks5://10.0.0.3:1080
      acc-direct: direct
      acc-inherit: ""
  workbuddy:
    proxy: ""
`)
    const cfg = loadNetworkConfig({
      home: dir,
      env: {
        C2A_PROXY_GEMINI_ACCOUNT_ACC_ENV: 'http://10.0.0.4:8888',
      },
    })

    // 1. 账号级 YAML 胜过渠道级
    const r1 = resolveEffectiveProxy(cfg, 'gemini', 'acc-proxy', { targetUrl: 'https://cloudcode-pa.googleapis.com' })
    expect(r1.mode).toBe('proxy')
    expect(r1.source).toBe('account')
    if (r1.mode === 'proxy') expect(r1.proxy.url).toBe('socks5://10.0.0.3:1080')

    // 2. 账号级 direct 阻断渠道与全局默认
    const r2 = resolveEffectiveProxy(cfg, 'gemini', 'acc-direct', { targetUrl: 'https://cloudcode-pa.googleapis.com' })
    expect(r2).toEqual({ mode: 'direct', source: 'account', forcedDirect: true })

    // 3. 账号级空串继承渠道级
    const r3 = resolveEffectiveProxy(cfg, 'gemini', 'acc-inherit', { targetUrl: 'https://cloudcode-pa.googleapis.com' })
    expect(r3.mode).toBe('proxy')
    expect(r3.source).toBe('channel')
    if (r3.mode === 'proxy') expect(r3.proxy.url).toBe('http://10.0.0.2:8002')

    // 4. 环境变量 C2A_PROXY_GEMINI_ACCOUNT_<KEY>
    const r4 = resolveEffectiveProxy(cfg, 'gemini', 'acc-env', { targetUrl: 'https://oauth2.googleapis.com/token' })
    expect(r4.mode).toBe('proxy')
    expect(r4.source).toBe('account')
    if (r4.mode === 'proxy') expect(r4.proxy.url).toBe('http://10.0.0.4:8888')

    // 5. 运行时账号池字段（poolAccountProxy='direct' 或代理 URL）优先级最高
    const r5 = resolveEffectiveProxy(cfg, 'gemini', 'acc-proxy', {
      poolAccountProxy: 'direct',
      targetUrl: 'https://oauth2.googleapis.com/token',
    })
    expect(r5).toEqual({ mode: 'direct', source: 'account', forcedDirect: true })

    // 6. 海外渠道级空串继承全局 defaults.proxy
    const r6 = resolveEffectiveProxy(cfg, 'workbuddy', 'any', { targetUrl: 'https://api.workbuddy.example.com' })
    expect(r6.mode).toBe('proxy')
    expect(r6.source).toBe('default')
    if (r6.mode === 'proxy') expect(r6.proxy.url).toBe('http://10.0.0.1:8000')

    // 7. 国内渠道（codearts/qodercn/monkeycode/minimax/doubao/buddy）绝不继承全局 defaults.proxy，始终直连
    for (const domestic of ['codearts', 'qodercn', 'monkeycode', 'minimax', 'doubao', 'buddy']) {
      const rd = resolveEffectiveProxy(cfg, domestic, 'any', { targetUrl: 'https://api.example.cn' })
      expect(rd).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
    }
  })

  it('Gemini 全链路域名一致命中渠道代理，且内置回环与 noProxy 命中直连', () => {
    const dir = makeTempConfigDir(`
defaults:
  noProxy:
    - 192.168.1.0/24
    - .nas.local
    - nas.internal:8443
channels:
  gemini:
    proxy: http://127.0.0.1:7890
`)
    const cfg = loadNetworkConfig({ home: dir, env: {} })
    for (const url of [
      'https://accounts.google.com/o/oauth2/v2/auth',
      'https://oauth2.googleapis.com/token',
      'https://www.googleapis.com/oauth2/v2/userinfo',
      'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
      'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent',
    ]) {
      const r = resolveEffectiveProxy(cfg, 'gemini', '', { targetUrl: url })
      expect(r.mode, url).toBe('proxy')
    }

    for (const directUrl of [
      'http://127.0.0.1:1455/callback',
      'http://localhost:8080/healthz',
      'http://[::1]:8080/api',
      'http://192.168.1.50:9090/v1',
      'https://auth.nas.local/token',
      'https://nas.internal:8443/api',
    ]) {
      const r = resolveEffectiveProxy(cfg, 'gemini', '', { targetUrl: directUrl })
      expect(r.mode, directUrl).toBe('direct')
      expect(r.source, directUrl).toBe('no_proxy')
    }

    // 端口不匹配时不应被 nas.internal:8443 绕过
    const rWrongPort = resolveEffectiveProxy(cfg, 'gemini', '', { targetUrl: 'https://nas.internal:9443/api' })
    expect(rWrongPort.mode).toBe('proxy')
  })

  it('未改造的冷门渠道（YAML 或 ENV）打印明确 WARN 告警并忽略', () => {
    const dir = makeTempConfigDir(`
channels:
  cline:
    proxy: http://127.0.0.1:7890
`)
    const warn = vi.fn()
    const cfg = loadNetworkConfig({
      home: dir,
      env: { C2A_PROXY_TRAE: 'socks5://127.0.0.1:1080' },
      logger: { warn },
    })
    expect(cfg.warnings).toHaveLength(2)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(cfg.warnings[0]).toContain('cline')
    expect(cfg.warnings[0]).toContain('不支持代理')
    expect(cfg.warnings[1]).toContain('trae')
    expect(cfg.warnings[1]).toContain('不支持代理')

    const clineRoute = resolveEffectiveProxy(cfg, 'cline', '', { targetUrl: 'https://api.cline.bot' })
    expect(clineRoute).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })

    // 5 个国内直连渠道在 YAML / ENV 中配置代理，同样打印 WARN 并忽略，强制直连
    const domesticWarn = vi.fn()
    const domesticDir = makeTempConfigDir(`
defaults:
  proxy: http://127.0.0.1:7890
channels:
  codearts:
    proxy: http://127.0.0.1:7891
  qodercn:
    proxy: http://127.0.0.1:7892
`)
    const domesticCfg = loadNetworkConfig({
      home: domesticDir,
      env: {
        C2A_PROXY_MONKEYCODE: 'http://127.0.0.1:7893',
        C2A_PROXY_MINIMAX: 'http://127.0.0.1:7894',
        C2A_PROXY_DOUBAO: 'http://127.0.0.1:7895',
      },
      logger: { warn: domesticWarn },
    })
    expect(domesticWarn).toHaveBeenCalledTimes(5)
    for (const ch of ['codearts', 'qodercn', 'monkeycode', 'minimax', 'doubao']) {
      expect(domesticCfg.warnings.some((w) => w.includes(ch) && w.includes('不支持代理'))).toBe(true)
      expect(resolveEffectiveProxy(domesticCfg, ch, 'acc-1', { targetUrl: 'https://api.example.cn' })).toEqual({
        mode: 'direct',
        source: 'none',
        forcedDirect: false,
      })
    }
  })

  it('格式校验 fail-fast 且报错不泄漏密码', () => {
    // 1. Tab 缩进
    expect(() => parseNetworkYaml('channels:\n\tgemini:\n\t\tproxy: http://127.0.0.1:7890')).toThrow(/Tab/)
    // 2. 重复键
    expect(() => parseNetworkYaml('channels:\n  gemini:\n    proxy: http://127.0.0.1:1\n  gemini:\n    proxy: http://127.0.0.1:2')).toThrow(/重复键/)
    // 3. 非法协议 URL（带密码，断言脱敏）
    expect(() => loadNetworkConfig({
      env: { C2A_PROXY_GEMINI: 'ftp://admin:topSecret99@proxy.local:21' },
    })).toThrow(/代理地址无效/)
    try {
      loadNetworkConfig({ env: { C2A_PROXY_GEMINI: 'ftp://admin:topSecret99@proxy.local:21' } })
    } catch (err) {
      expect((err as Error).message).not.toContain('topSecret99')
    }
    // 4. 非法 CIDR 与超时整数
    expect(() => loadNetworkConfig({ env: { C2A_NO_PROXY: '192.168.1.0/99' } })).toThrow(/CIDR/)
    expect(() => loadNetworkConfig({ env: { C2A_HTTP_CONNECT_TIMEOUT_MS: '0' } })).toThrow(/正整数|大于 0/)
    // 5. 显式 C2A_NETWORK_CONFIG 文件不存在
    expect(() => loadNetworkConfig({
      env: { C2A_NETWORK_CONFIG: join(tmpdir(), 'definitely-missing-network-file.yaml') },
    })).toThrow(/不存在/)
  })
})
