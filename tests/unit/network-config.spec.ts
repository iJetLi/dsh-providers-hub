import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_NO_PROXY,
  PROXY_SUPPORTED_CHANNELS,
  initNetworkConfig,
  loadNetworkConfig,
  normalizeEnvAccountKey,
  parseNetworkYaml,
  resolveEffectiveProxy,
  setActiveNetworkConfig,
  summarizeNetworkConfig,
} from '../../src/network-config.js'
import { normalizeProxy } from '../../src/opencode.js'
import { maskProxyPassword } from '../../src/proxy-mask.js'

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
  vi.unstubAllEnvs()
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

  /**
   * ⚠️⚠️ **上面那条用例抓不到「代码偷读 `process.env`」**（PR #205 正向审计 M3 实测）：
   * 它只把 `HTTP_PROXY/HTTPS_PROXY/…` 塞进 `loadNetworkConfig` 的 **options.env**，
   * 而实现只读 `*_PROXY` 之外的 `C2A_*` ⇒ 断言恒真。
   * 审计员的变异验证：在 `defaultProxy` 处插入
   * `process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY` 作为全局默认，**不设环境变量**
   * 时 7/7 全绿（漏洞可发布）；只有真把 `HTTPS_PROXY` 放进**测试进程环境**才红。
   *
   * ⇒ 本条补上那个洞：**用 `vi.stubEnv` 真改进程环境**，再断言路由仍是 `direct`。
   * 这是 PR 的核心安全声明（README §8.3「严禁也不读取进程级 HTTP_PROXY…」）的唯一
   * 能失败在 CI 上的守卫。
   */
  /**
   * ★★★ **源码级守卫：网络层绝不允许出现对进程级代理变量的任何引用**（PR #205）。
   *
   * ## 为什么必须有这条（正向审计 M3 的实测）
   *
   * 原本只有一条**运行期**用例（把 `HTTP_PROXY` 塞进 `options.env`），审计员把它变异成
   * 「实现偷读 `process.env.HTTPS_PROXY`」后：**不设环境变量时 7/7 全绿**（漏洞可发布），
   * 只有真把变量放进**测试进程环境**才红 ⇒ 在默认 CI 里形同不存在。
   *
   * 我按同一变异再试了「运行期 + `vi.stubEnv` + 检查序列化配置」三种写法，
   * **仍然抓不到**（因为 `defaultProxy` 若被塞进一个**未解析的字符串**，下游会静默忽略，
   * 路由照样 `direct`）。⇒ 运行期断言天生够不着这个洞。
   *
   * ⇒ 判据落到**源码文本**：这两份实现里**不得出现** `process.env.HTTP_PROXY` 之类的引用。
   * 它是「绝不读进程级代理」这条声明的**唯一能失败在 CI 上**的守卫；变异（加一行
   * `?? process.env.HTTPS_PROXY`）立刻红。
   *
   * ⚠️ 只查这几个精确名字，不查泛泛的 `process.env` —— 实现里合法地用
   * `process.env.C2A_*`、`process.env.DSH_HOME` 等，过度断言会制造假红。
   */
  it('★★★ 源码级：网络层不得出现 process.env.HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY', () => {
    const networkDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
    const files = ['network-config.ts', 'channel-http-client.ts', 'network-probe-rpc.ts']
    const banned = /process\.env(\.\[?['"]?)(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)/
    for (const file of files) {
      const src = readFileSync(join(networkDir, file), 'utf8').split('\n')
        // 去掉行注释，避免「注释里提到该变量」误伤（本仓注释里确实会解释为什么不用它）
        .map((line) => {
          const at = line.indexOf('//')
          return at >= 0 ? line.slice(0, at) : line
        })
        .join('\n')
      expect(src, `★★ ${file} 不得读取进程级代理变量（README §8.3 的硬声明）`).not.toMatch(banned)
    }
  })

  it('★★★ 即使**进程环境**里真的有 HTTP(S)_PROXY / ALL_PROXY，也绝不采用（不是只看 options.env）', () => {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:7890')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890')
    vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080')
    vi.stubEnv('NO_PROXY', 'localhost')
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    try {
      // ⚠️⚠️ **必须给一份最小 network.yaml**：`defaultProxy` 的计算在「解析文档」
      // 那条路径里；不建文件时它根本不执行 ⇒ 变异「偷读 process.env」实测仍全绿
      // （正是审计员指出的同一类无牙）。这里只放一个无关字段把该路径逼出来。
      const dir = makeTempConfigDir('defaults:\n  noProxy:\n    - example.internal\n')
      // ⚠️ **不传 `env`**：让实现自己去拿默认来源（就是 `process.env`）——
      // 只有这样才可能暴露「偷读进程环境」。
      const cfg = loadNetworkConfig({ home: dir })
      for (const channel of ['gemini', 'opencode', 'qoder', 'monkeycodeintl', 'workbuddy', 'qwenworkintl', 'autoclawintl']) {
        const route = resolveEffectiveProxy(cfg, channel, '', {
          targetUrl: 'https://example.invalid/v1/models',
        })
        expect(route.mode, `★ ${channel} 不得因进程环境里的 HTTPS_PROXY 而变成代理`).toBe('direct')
      }
      /**
       * ⚠️⚠️ **决定性的一条（比逐渠道断言更强）**：把整份已加载配置序列化，
       * 断言**那个地址根本没进配置**。
       *
       * 逐渠道断言 `mode === 'direct'` 抓不到「读进来了但形状不对被忽略」的形态
       * （实测：把 `?? process.env.HTTPS_PROXY` 直接拼进 `defaultProxy`，它是个**字符串**
       * 而非解析后的对象 ⇒ 下游忽略 ⇒ 路由仍 direct ⇒ 逐渠道断言全绿 = 无牙）。
       * 「环境里的代理地址是否出现在配置里」才是不依赖下游形状的判据。
       */
      expect(JSON.stringify(cfg), '★ 进程环境里的 127.0.0.1:7890 不得出现在任何配置字段里')
        .not.toContain('127.0.0.1:7890')
      expect(JSON.stringify(cfg), '★ 进程环境里的 socks5://127.0.0.1:1080 也不得出现')
        .not.toContain('1080')

      // 国内渠道同样必须是直连（且不是因为 noProxy 兜底才直连 —— 目标是非回环域名）。
      const domestic = resolveEffectiveProxy(cfg, 'codearts', '', {
        targetUrl: 'https://api.codearts.example.com/v1/chat/completions',
      })
      expect(domestic.mode, '★ 国内渠道不得继承任何代理').toBe('direct')
    } finally {
      vi.unstubAllEnvs()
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
      'qwenworkintl',
      'autoclawintl',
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

    const r6Qw = resolveEffectiveProxy(cfg, 'qwenworkintl', 'any', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop/chat-modes' })
    expect(r6Qw.mode).toBe('proxy')
    expect(r6Qw.source).toBe('default')
    if (r6Qw.mode === 'proxy') expect(r6Qw.proxy.url).toBe('http://10.0.0.1:8000')

    // 7. 国内渠道（codearts/qodercn/monkeycode/minimax/doubao/buddy/qwenwork/autoclaw）绝不继承全局 defaults.proxy，始终直连
    for (const domestic of ['codearts', 'qodercn', 'monkeycode', 'minimax', 'doubao', 'buddy', 'qwenwork', 'autoclaw']) {
      const rd = resolveEffectiveProxy(cfg, domestic, 'any', { targetUrl: 'https://api.example.cn' })
      expect(rd).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
    }
  })

  it('autoclawintl 三级优先级（账号 > 渠道 > 全局）生效，国内站 autoclaw 严格直连', () => {
    const dir = makeTempConfigDir(`
defaults:
  proxy: http://10.0.0.1:8000
channels:
  autoclawintl:
    proxy: http://10.0.0.2:8002
    accounts:
      acc-proxy: socks5://10.0.0.3:1080
      acc-direct: direct
`)
    const cfg = loadNetworkConfig({ home: dir, env: {} })
    const rAccount = resolveEffectiveProxy(cfg, 'autoclawintl', 'acc-proxy', { targetUrl: 'https://autoglm-api.autoglm.ai' })
    expect(rAccount.mode).toBe('proxy')
    expect(rAccount.source).toBe('account')
    if (rAccount.mode === 'proxy') expect(rAccount.proxy.url).toBe('socks5://10.0.0.3:1080')

    const rDirect = resolveEffectiveProxy(cfg, 'autoclawintl', 'acc-direct', { targetUrl: 'https://autoglm-api.autoglm.ai' })
    expect(rDirect).toEqual({ mode: 'direct', source: 'account', forcedDirect: true })

    const rChannel = resolveEffectiveProxy(cfg, 'autoclawintl', 'acc-other', { targetUrl: 'https://autoglm-api.autoglm.ai' })
    expect(rChannel.mode).toBe('proxy')
    expect(rChannel.source).toBe('channel')
    if (rChannel.mode === 'proxy') expect(rChannel.proxy.url).toBe('http://10.0.0.2:8002')

    const dirGlobal = makeTempConfigDir(`
defaults:
  proxy: http://10.0.0.1:8000
`)
    const cfgGlobal = loadNetworkConfig({ home: dirGlobal, env: {} })
    const rGlobal = resolveEffectiveProxy(cfgGlobal, 'autoclawintl', 'acc-1', { targetUrl: 'https://autoglm-api.autoglm.ai' })
    expect(rGlobal.mode).toBe('proxy')
    expect(rGlobal.source).toBe('default')
    if (rGlobal.mode === 'proxy') expect(rGlobal.proxy.url).toBe('http://10.0.0.1:8000')

    const cn = resolveEffectiveProxy(cfgGlobal, 'autoclaw', 'acc-1', { targetUrl: 'https://autoglm-acceleration-api.zhipuai.cn' })
    expect(cn).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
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
        C2A_PROXY_QWENWORK: 'http://127.0.0.1:7896',
        C2A_PROXY_AUTOCLAW: 'http://127.0.0.1:7897',
      },
      logger: { warn: domesticWarn },
    })
    expect(domesticWarn).toHaveBeenCalledTimes(7)
    for (const ch of ['codearts', 'qodercn', 'monkeycode', 'minimax', 'doubao', 'qwenwork', 'autoclaw']) {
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

  it('对抗 P0/P1/P2：无 scheme/多 @ 口令绝不泄漏、拒绝端口 0 与原型污染、阻断环境变量账号碰撞', () => {
    // 1. P0：无 scheme 带凭据的非法值，报错绝不含口令也不回显用户名/原串
    for (const yaml of [
      'defaults:\n  proxy: "user:SecretPass88@proxy.local"',
      'channels:\n  gemini:\n    proxy: "user:SecretPass88@proxy.local"',
      'channels:\n  gemini:\n    accounts:\n      acc1: "user:SecretPass88@proxy.local"',
    ]) {
      const dir = makeTempConfigDir(yaml)
      expect(() => initNetworkConfig({ home: dir, env: {} })).toThrow(/代理地址无效/)
      try {
        initNetworkConfig({ home: dir, env: {} })
      } catch (err) {
        expect((err as Error).message).not.toContain('SecretPass88')
        expect((err as Error).message).not.toContain('proxy.local')
      }
    }

    // maskProxyPassword 也必须覆盖无 scheme、口令含 @、仅 token、以及用户名含空格等脏输入
    expect(maskProxyPassword('user:topSecret99@proxy.local:8080')).toBe('user:***@proxy.local:8080')
    expect(maskProxyPassword('http://user:p@ssSecret@host:1')).toBe('http://user:***@host:1')
    expect(maskProxyPassword('http://bearerTokenSecret@host:1')).toBe('http://***@host:1')
    expect(maskProxyPassword('http://a b:SecretSpace@host:1')).toBe('http://a b:***@host:1')
    expect(maskProxyPassword('plain email user@example.com kept')).toBe('plain email user@example.com kept')

    // 2. 端口 0 与越界端口均拒绝
    expect(normalizeProxy('http://127.0.0.1:0').ok).toBe(false)
    expect(normalizeProxy('http://127.0.0.1:65536').ok).toBe(false)

    // 3. P1：拒绝 __proto__ / prototype / constructor 与大小写重复渠道键
    for (const badYaml of [
      'defaults:\n  __proto__:\n    proxy: http://10.1.1.1:1',
      'channels:\n  gemini:\n    __proto__:\n      proxy: http://10.1.1.1:1',
      'channels:\n  __proto__: http://10.1.1.1:1',
      'channels:\n  prototype:\n    proxy: http://10.1.1.1:1',
      'channels:\n  constructor:\n    proxy: http://10.1.1.1:1',
      'channels:\n  Gemini:\n    proxy: http://10.1.1.1:1\n  gemini:\n    proxy: http://10.1.1.2:2',
    ]) {
      const dir = makeTempConfigDir(badYaml)
      expect(() => loadNetworkConfig({ home: dir, env: {} })).toThrow()
    }

    // 4. P2：C2A_PROXY_<CH>_ACCOUNT_* 不匹配含空格/斜杠/冒号的账号，且多个环境变量碰撞同一个归一化键时 fail-fast
    expect(normalizeEnvAccountKey('a-b.c_1')).toBe('A_B_C_1')
    expect(normalizeEnvAccountKey('A B')).toBe('')
    expect(normalizeEnvAccountKey('a/b')).toBe('')
    expect(normalizeEnvAccountKey('a:b')).toBe('')

    const dir = makeTempConfigDir()
    const envCfg = loadNetworkConfig({
      home: dir,
      env: { C2A_PROXY_GEMINI_ACCOUNT_A_B: 'http://10.2.2.2:8080' },
    })
    expect(resolveEffectiveProxy(envCfg, 'gemini', 'a-b').mode).toBe('proxy')
    expect(resolveEffectiveProxy(envCfg, 'gemini', 'A B').mode).toBe('direct')
    expect(resolveEffectiveProxy(envCfg, 'gemini', 'a/b').mode).toBe('direct')
    expect(resolveEffectiveProxy(envCfg, 'gemini', 'a:b').mode).toBe('direct')

    expect(() => loadNetworkConfig({
      home: dir,
      env: {
        'C2A_PROXY_GEMINI_ACCOUNT_A-B': 'http://10.2.2.2:8080',
        'C2A_PROXY_GEMINI_ACCOUNT_A.B': 'http://10.3.3.3:8080',
      },
    })).toThrow(/归一化后均映射到同一账号键/)
  })
})
