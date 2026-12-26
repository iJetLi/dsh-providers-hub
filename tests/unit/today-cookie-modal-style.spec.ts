import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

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
