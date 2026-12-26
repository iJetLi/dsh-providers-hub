import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// PR #323 双审：组件本体因 `react` 不在 devDependencies 无法 import ⇒
// 把判据抽成纯函数后**行为级**测（audit 的 P0：M5b/M6a/M10/M13 此前全绿）。
import {
  planTodayCookieSubmit,
  planTodayOtpSend,
  planTodayOtpVerify,
  todayShowOtpTab,
  todaySiteOf,
} from '../../plugin-src/client/today-cookie-modal-plan.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const modalSrc = readFileSync(resolve(HERE, '../../plugin-src/client/today-cookie-modal.js'), 'utf8')
const styleFile = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub-styles.js'), 'utf8')
const css = styleFile.replace(/\/\*[\s\S]*?\*\//g, '')

function ruleOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  expect(match, `未找到样式规则：${selector}`).not.toBeNull()
  return match![1]!.trim()
}

function propOf(rule: string, prop: string): string {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = rule.match(new RegExp(`(?:^|;)\\s*${escaped}\\s*:\\s*([^;]+)`))
  expect(match, `规则缺少属性 ${prop}：${rule}`).not.toBeNull()
  return match![1]!.replace(/\s+/g, ' ').trim()
}

describe('Today 双站登录弹窗与设置弹窗视觉风格对齐', () => {
  it('容器挂上 dim-jh-modal dim-jh-todayModal，且不再残留无样式死类名与裸 textarea', () => {
    expect(modalSrc).toContain("'dim-jh-modal dim-jh-todayModal'")
    expect(modalSrc).toContain("'dim-jh-input dim-jh-todayTextarea'")
    expect(modalSrc).toContain("'data-kind': 'primary'")
    expect(modalSrc).toContain("'data-active': mode === 'cookie' ? 'true' : 'false'")
    expect(modalSrc).toContain("'data-active': mode === 'otp' ? 'true' : 'false'")
    expect(modalSrc).not.toContain('dim-jh-btnPrimary')
    expect(modalSrc).not.toContain('dim-jh-hint')
    expect(modalSrc).not.toContain('dim-jh-error')
  })

  it('today-cookie-modal.js 中使用的每个 dim-jh-* 类名在样式表中均有定义', () => {
    const used = new Set<string>()
    for (const m of modalSrc.matchAll(/'((?:dim-jh-[\w-]+\s*)+)'/g)) {
      for (const token of m[1]!.split(/\s+/)) {
        if (token.startsWith('dim-jh-')) used.add(token)
      }
    }
    expect(used.size).toBeGreaterThan(8)
    const missing = [...used].filter(
      (cls) => !new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(css),
    )
    expect(missing).toEqual([])
  })

  it('外壳、页头、内容区与分组卡片与设置弹窗（.dim-jh-settingsModal / .dim-jh-settingsSection）真对照一致', () => {
    const settingsModal = ruleOf('.dim-jh-settingsModal')
    const todayModal = ruleOf('.dim-jh-todayModal')
    expect(propOf(todayModal, 'border')).toBe(propOf(settingsModal, 'border'))
    expect(propOf(todayModal, 'box-shadow')).toBe(propOf(settingsModal, 'box-shadow'))

    expect(ruleOf('.dim-jh-todayModal .dim-jh-modalHead')).toBe(
      ruleOf('.dim-jh-settingsModal .dim-jh-modalHead'),
    )
    expect(propOf(ruleOf('.dim-jh-todayModal .dim-jh-modalBody'), 'padding-right')).toBe(
      propOf(ruleOf('.dim-jh-settingsModal .dim-jh-modalBody'), 'padding-right'),
    )

    const settingsSection = ruleOf('.dim-jh-settingsSection')
    const todaySection = ruleOf('.dim-jh-todaySection')
    for (const prop of ['border', 'border-radius', 'background', 'padding']) {
      expect(propOf(todaySection, prop)).toBe(propOf(settingsSection, prop))
    }

    const settingsTitle = ruleOf('.dim-jh-settingsSectionTitle')
    const todayTitle = ruleOf('.dim-jh-todaySectionTitle')
    for (const prop of ['font-size', 'font-weight', 'border-bottom']) {
      expect(propOf(todayTitle, prop)).toBe(propOf(settingsTitle, prop))
    }
  })

  it('Today 弹窗样式族的颜色声明均使用主题变量（不写裸字面量色）', () => {
    const ALLOWED_LITERAL = 'rgba(0, 0, 0, 0.38)'
    const COLOR_PROP = /^(color|background[\w-]*|border[\w-]*|box-shadow|fill|stroke|outline[\w-]*)$/
    const offenders: string[] = []
    let checked = 0
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const selector = m[1]!.trim()
      if (!/\.dim-jh-today/.test(selector)) continue
      for (const decl of m[2]!.split(';')) {
        const idx = decl.indexOf(':')
        if (idx < 0) continue
        const prop = decl.slice(0, idx).trim().toLowerCase()
        const value = decl.slice(idx + 1).trim()
        if (!COLOR_PROP.test(prop)) continue
        checked += 1
        if (/#|rgb|hsl/i.test(value) && !/var\(|color-mix\(/i.test(value) && !value.includes(ALLOWED_LITERAL)) {
          offenders.push(`${selector} { ${prop}: ${value} }`)
        }
      }
    }
    expect(checked).toBeGreaterThan(15)
    expect(offenders).toEqual([])
  })
})

describe('行为级：提交判据 / 站点派生 / OTP 可用性（对抗审计 M5b/M6a/M10/M13）', () => {
  it('★★ 站点派生：两站的 url 与 label 必须各自正确（写死国内版 ⇒ 国际版标题错）', () => {
    expect(todaySiteOf('today')).toEqual({
      isIntl: false,
      siteUrl: 'https://todayai.cn',
      siteLabel: 'Today',
    })
    expect(todaySiteOf('todayintl')).toEqual({
      isIntl: true,
      siteUrl: 'https://today.ai',
      siteLabel: 'Today (国际版)',
    })
  })

  it('★★ OTP 页签只在国际站 + 非编辑态出现（国内站上游已停用 OTP）', () => {
    expect(todayShowOtpTab('todayintl', false)).toBe(true)
    expect(todayShowOtpTab('today', false), '国内版不得出现 OTP 页签').toBe(false)
    expect(todayShowOtpTab('todayintl', true), '编辑态不得出现 OTP 页签').toBe(false)
  })

  it('★★ Cookie 提交：必须去空白、空串与 busy 时**不提交**', () => {
    expect(planTodayCookieSubmit({ cookieText: '  abc  ', busy: false })).toBe('abc')
    expect(planTodayCookieSubmit({ cookieText: '   ', busy: false })).toBeNull()
    expect(planTodayCookieSubmit({ cookieText: '', busy: false })).toBeNull()
    expect(planTodayCookieSubmit({ cookieText: 'abc', busy: true })).toBeNull()
    expect(planTodayCookieSubmit({ cookieText: undefined, busy: false })).toBeNull()
  })

  it('★★ 发码：去空白、空串/发送中/busy 时不发', () => {
    expect(planTodayOtpSend({ email: ' a@b.c ', sendingOtp: false, busy: false })).toBe('a@b.c')
    expect(planTodayOtpSend({ email: '  ', sendingOtp: false, busy: false })).toBeNull()
    expect(planTodayOtpSend({ email: 'a@b.c', sendingOtp: true, busy: false })).toBeNull()
    expect(planTodayOtpSend({ email: 'a@b.c', sendingOtp: false, busy: true })).toBeNull()
  })

  it('★★ 校验：两个字段都非空才提交，且 **email / otp 不得对调**', () => {
    expect(planTodayOtpVerify({ email: ' a@b.c ', otp: ' 123456 ', busy: false }))
      .toEqual({ email: 'a@b.c', otp: '123456' })
    expect(planTodayOtpVerify({ email: 'a@b.c', otp: '  ', busy: false })).toBeNull()
    expect(planTodayOtpVerify({ email: '  ', otp: '123456', busy: false })).toBeNull()
    expect(planTodayOtpVerify({ email: 'a@b.c', otp: '123456', busy: true })).toBeNull()
  })

  it('★★ 客户端四个 RPC 方法名与 payload 键必须与宿主契约一致（写错=静默失败）', () => {
    /**
     * ⚠️ 方法名在 `jet-hub.js` 里是**模板串**（`${provider}.addAccount`，
     * provider 由站点决定），所以不能断言字面量 `today.addAccount` —— 那样必然假红。
     * 判据落在「后缀 + payload 键」上：后缀写错（例如 `.importCookie`）宿主会落到
     * 未知方法分支、**静默失败**（审计 M5a/M6b 此前全绿）。
     */
    const hub = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub.js'), 'utf8')
    const expectations: Array<[string, RegExp]> = [
      ['addAccount', /\.addAccount`,\s*\{\s*cookie\s*\}/],
      ['setCookie', /\.setCookie`,\s*\{\s*accountId:[^}]*cookie\s*\}/],
      ['sendOtp', /\.sendOtp`,\s*\{\s*email\s*\}/],
      ['verifyOtp', /\.verifyOtp`,\s*\{\s*email,\s*otp\s*\}/],
    ]
    for (const [name, pattern] of expectations) {
      expect(hub, `缺少 .${name} 的调用点或 payload 键变了`).toMatch(pattern)
    }
  })
})
