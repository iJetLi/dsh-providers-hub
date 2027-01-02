import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkinProviders } from '../../plugin-src/client/credits-capabilities.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, '../..', rel), 'utf8')
const badgeSrc = read('plugin-src/client/usage-badge.js')
const hubSrc = read('plugin-src/client/jet-hub.js')

// usage-badge.js 顶层 import 了 react（本仓 node_modules 不安装），
// 因此抽取纯函数源码实例化做行为级验证，另用源码断言验证接线。
const extractFn = (src: string, signature: string): string => {
  const start = src.indexOf(signature)
  if (start === -1) throw new Error(signature + ' not found')
  const open = src.indexOf(') {', start) + 2
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error('unclosed function: ' + signature)
}

const loadQwenworkProgressNote = (): ((results?: unknown) => string) => {
  const fnSrc = extractFn(badgeSrc, 'export function qwenworkProgressNote(results) {').replace(/^export\s+/, '')
  return new Function('return (' + fnSrc + ')')()
}

const loadNonProgressInactiveCount = (): ((results: unknown, inactiveTotal: unknown) => number) => {
  const fnSrc = extractFn(badgeSrc, 'export function nonProgressInactiveCount(results, inactiveTotal) {').replace(/^export\s+/, '')
  return new Function('return (' + fnSrc + ')')()
}

const sliceBetween = (src: string, startMarker: string, endMarker: string) => {
  const start = src.indexOf(startMarker)
  expect(start, `missing ${startMarker}`).toBeGreaterThan(-1)
  const found = src.indexOf(endMarker, start + startMarker.length)
  const end = found === -1 ? src.length : found
  expect(end).toBeGreaterThan(start)
  return src.slice(start, end)
}

const sliceClaimCredits = (src: string) => {
  const marker = 'const claimCredits = async'
  const start = src.indexOf(marker)
  expect(start, 'missing ' + marker).toBeGreaterThan(-1)
  // 按函数边界截取（下一个同级声明标记），找不到时再回退较大上限
  const rest = src.slice(start + marker.length)
  const m = rest.match(/\n  const [A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\(/)
  const end = m && m.index !== undefined ? start + marker.length + m.index : start + 40000
  return src.slice(start, end)
}

describe('qwenworkProgressNote 行为级', () => {
  it('E-L3: 优先使用 taskProgress.dailyQuota 作为分母，缺省或非法值回落 3', () => {
    const note = loadQwenworkProgressNote()
    expect(note([{ outcome: { kind: 'inactive', taskProgress: { doneToday: 2, quotaFull: false, dailyQuota: 5 } } }]))
      .toBe('千问今日任务 2/5')
    expect(note([{ outcome: { kind: 'claimed', taskProgress: { doneToday: 2, quotaFull: true, serverQuotaFull: true, dailyQuota: 5 } } }]))
      .toBe('千问今日任务 2/5（服务端确认满额）')
    // 多条有效条目取第一个有限正整数 dailyQuota
    expect(note([
      { outcome: { taskProgress: { doneToday: 1, dailyQuota: undefined } } },
      { outcome: { taskProgress: { doneToday: 2, dailyQuota: 4 } } },
    ])).toBe('千问今日任务 2/4')
    // 未传 dailyQuota 保持 /3
    expect(note([{ outcome: { taskProgress: { doneToday: 2, quotaFull: false } } }]))
      .toBe('千问今日任务 2/3')
    for (const bad of [0, -1, 2.5, NaN, Infinity, '5']) {
      expect(note([{ outcome: { taskProgress: { doneToday: 2, dailyQuota: bad } } }]))
        .toBe('千问今日任务 2/3')
    }
  })

  it('无 taskProgress 或非法输入时返回空串', () => {
    const note = loadQwenworkProgressNote()
    expect(note(undefined)).toBe('')
    expect(note([])).toBe('')
    expect(note([{ outcome: { kind: 'claimed' } }])).toBe('')
    expect(note(null)).toBe('')
    expect(note('bad')).toBe('')
    expect(note([null, {}])).toBe('')
  })

  it('存在 actionRequired 时提示还需在官方客户端完成', () => {
    const note = loadQwenworkProgressNote()
    expect(
      note([{ outcome: { kind: 'inactive', actionRequired: true, taskProgress: { doneToday: 1, quotaFull: false } } }]),
    ).toBe('千问今日任务 1/3（还有任务需在官方客户端完成）')
  })

  /**
   * ⚠️ 口径修订（2026-12-28 双审 P2）：**服务端确认满额必须显式标出**，即使 doneToday=3。
   * 原实现只在 doneToday===0 时说「服务端确认」，导致「满额 + 进度 1/2/3」把权威信号吞掉，
   * 且与 `jet-hub` 明细（只读 doneToday）自相矛盾。
   */
  it('服务端确认满额时即使有进度也必须标出「服务端确认满额」', () => {
    const note = loadQwenworkProgressNote()
    expect(
      note([{ outcome: { kind: 'claimed', taskProgress: { doneToday: 3, quotaFull: true, serverQuotaFull: true } } }]),
    ).toBe('千问今日任务 3/3（服务端确认满额）')
  })

  it('doneToday 为字符串等非数值时忽略该条，全非法返回空串', () => {
    const note = loadQwenworkProgressNote()
    expect(note([{ outcome: { taskProgress: { doneToday: '2', quotaFull: false } } }])).toBe('')
    expect(
      note([{ outcome: { taskProgress: { doneToday: Number.NaN, quotaFull: false } } }]),
    ).toBe('')
    expect(
      note([{ outcome: { taskProgress: { doneToday: Number.POSITIVE_INFINITY, quotaFull: false } } }]),
    ).toBe('')
  })

  it('Spec-1: quotaFull:true、serverQuotaFull 缺席 + doneToday:4 时干净显示 4/3，无本地已达上限后缀', () => {
    const note = loadQwenworkProgressNote()
    const text = note([{ outcome: { kind: 'inactive', taskProgress: { doneToday: 4, quotaFull: true } } }])
    expect(text).toBe('千问今日任务 4/3')
    expect(text).not.toContain('服务端确认')
  })

  it('本地计数达参考上限且 doneToday 恰为 3 时干净显示 3/3，不加本地已达上限后缀', () => {
    const note = loadQwenworkProgressNote()
    expect(
      note([{ outcome: { taskProgress: { doneToday: 3, quotaFull: true } } }]),
    ).toBe('千问今日任务 3/3')
    expect(
      note([{ outcome: { taskProgress: { doneToday: 3, quotaFull: true, serverQuotaFull: true } } }]),
      '带服务端确认时必须标出',
    ).toBe('千问今日任务 3/3（服务端确认满额）')
  })

  it('Spec-2: A doneToday:2 actionRequired:true + B doneToday:5 serverQuotaFull:true 不被低进度掩盖', () => {
    const note = loadQwenworkProgressNote()
    const text = note([
      { outcome: { kind: 'inactive', actionRequired: true, taskProgress: { doneToday: 2, quotaFull: false } } },
      { outcome: { kind: 'already-claimed', taskProgress: { doneToday: 5, quotaFull: true, serverQuotaFull: true } } },
    ])
    expect(text).toContain('5/3')
    expect(text).not.toContain('2/3')
    expect(text).toBe('千问今日任务 5/3（服务端确认满额）（还有任务需在官方客户端完成）')
  })

  it('预检 doneToday:0 + serverQuotaFull:true 返回服务端确认满额文案，且带 actionRequired 后缀', () => {
    const note = loadQwenworkProgressNote()
    const text = note([{ outcome: { kind: 'already-claimed', taskProgress: { doneToday: 0, quotaFull: true, serverQuotaFull: true } } }])
    expect(text).toBe('千问今日任务已满额（服务端确认）')
    expect(
      note([
        { outcome: { kind: 'already-claimed', taskProgress: { doneToday: 0, quotaFull: true, serverQuotaFull: true } } },
        { outcome: { kind: 'inactive', actionRequired: true, taskProgress: { doneToday: 0, quotaFull: false } } },
      ]),
    ).toBe('千问今日任务已满额（服务端确认）（还有任务需在官方客户端完成）')
  })

  it('多账号聚合直接取有效 doneToday 最大值，不做 normalMax 过滤或截断', () => {
    const note = loadQwenworkProgressNote()
    expect(
      note([
        { outcome: { taskProgress: { doneToday: 0, quotaFull: true, serverQuotaFull: true } } },
        { outcome: { taskProgress: { doneToday: 0, quotaFull: false } } },
      ]),
    ).toBe('千问今日任务已满额（服务端确认）')
    expect(
      note([
        { outcome: { taskProgress: { doneToday: 0, quotaFull: true } } },
        { outcome: { taskProgress: { doneToday: 2, quotaFull: false } } },
      ]),
    ).toBe('千问今日任务 2/3')
    expect(
      note([{ outcome: { taskProgress: { doneToday: 5, quotaFull: true } } }]),
    ).toBe('千问今日任务 5/3')
  })

  it('极简规则 5 组自检组合逐字吻合（含负数夹 0、浮点截断、quotaFull 不驱动后缀）', () => {
    const note = loadQwenworkProgressNote()
    // 1) {doneToday:0, serverQuotaFull:true}
    expect(note([{ kind: 'already-claimed', outcome: { kind: 'already-claimed', taskProgress: { doneToday: 0, quotaFull: true, serverQuotaFull: true } } }]))
      .toBe('千问今日任务已满额（服务端确认）')
    // 2) {doneToday:3, serverQuotaFull:true}
    expect(note([{ kind: 'already-claimed', outcome: { kind: 'already-claimed', taskProgress: { doneToday: 3, quotaFull: true, serverQuotaFull: true } } }]))
      .toBe('千问今日任务 3/3（服务端确认满额）')
    // 3) {doneToday:4, quotaFull:true, serverQuotaFull:false}
    expect(note([{ kind: 'inactive', outcome: { kind: 'inactive', taskProgress: { doneToday: 4, quotaFull: true, serverQuotaFull: false } } }]))
      .toBe('千问今日任务 4/3')
    // 4) {doneToday:-2, serverQuotaFull:false}
    expect(note([{ kind: 'inactive', outcome: { kind: 'inactive', taskProgress: { doneToday: -2, quotaFull: false, serverQuotaFull: false } } }]))
      .toBe('千问今日任务 0/3')
    // 5) A {doneToday:2, actionRequired} + B {doneToday:5, serverQuotaFull:true}
    expect(note([
      { kind: 'inactive', outcome: { kind: 'inactive', actionRequired: true, taskProgress: { doneToday: 2, quotaFull: false } } },
      { kind: 'already-claimed', outcome: { kind: 'already-claimed', taskProgress: { doneToday: 5, quotaFull: true, serverQuotaFull: true } } },
    ])).toBe('千问今日任务 5/3（服务端确认满额）（还有任务需在官方客户端完成）')
    // 补充：浮点向下取整与 taskProgress 内 actionRequired 兼容 OR
    expect(note([{ kind: 'inactive', outcome: { kind: 'inactive', taskProgress: { doneToday: 3.9, quotaFull: true, serverQuotaFull: false } } }]))
      .toBe('千问今日任务 3/3')
    expect(note([{ kind: 'inactive', outcome: { kind: 'inactive', taskProgress: { doneToday: 1, quotaFull: false, actionRequired: true } } }]))
      .toBe('千问今日任务 1/3（还有任务需在官方客户端完成）')
  })

  it('summarizeClaim 纯千问 inactive 不报活动未开启，混合场景保留普通 inactive 计数', () => {
    const mNote = extractFn(badgeSrc, 'export function qwenworkProgressNote(results) {').replace(/^export\s+/, '')
    const mCount = extractFn(badgeSrc, 'export function nonProgressInactiveCount(results, inactiveTotal) {').replace(/^export\s+/, '')
    const mSum = extractFn(badgeSrc, 'function summarizeClaim(result) {')
    const run = new Function(mNote + '\n' + mCount + '\n' + mSum + '\nreturn summarizeClaim;')() as (r: unknown) => { tone: string; text: string }
    const res = run({
      summary: { claimed: 0, alreadyClaimed: 0, inactive: 2, failed: 0, totalCredit: 0 },
      results: [
        { outcome: { kind: 'inactive', taskProgress: { doneToday: 2, quotaFull: false }, actionRequired: true } },
        { outcome: { kind: 'inactive', taskProgress: { doneToday: 3, quotaFull: true } } },
      ],
    })
    expect(res.text).not.toContain('活动未开启')
    expect(res.text).toContain('千问今日任务')
    const mixed = run({
      summary: { claimed: 0, alreadyClaimed: 0, inactive: 3, failed: 0, totalCredit: 0 },
      results: [
        { outcome: { kind: 'inactive', taskProgress: { doneToday: 1, quotaFull: false } } },
        { outcome: { kind: 'inactive' } },
        { outcome: { kind: 'inactive' } },
      ],
    })
    expect(mixed.text).toContain('2 个活动未开启')
  })

  it('nonProgressInactiveCount 混合 inactive 扣除准确，且对畸形输入保守处理', () => {
    const fn = loadNonProgressInactiveCount()
    const results = [
      { outcome: { kind: 'inactive', taskProgress: { doneToday: 1, quotaFull: false } } },
      { outcome: { kind: 'inactive', taskProgress: { doneToday: 0, quotaFull: true, serverQuotaFull: true } } },
      { outcome: { kind: 'inactive', taskProgress: { doneToday: '3', quotaFull: true } } },
      { outcome: { kind: 'inactive', taskProgress: { doneToday: Number.NaN, quotaFull: true } } },
      { outcome: { kind: 'inactive', taskProgress: null } },
      { outcome: { kind: 'inactive' } },
      { outcome: { kind: 'claimed', taskProgress: { doneToday: 2, quotaFull: false } } },
    ]
    expect(fn(results, 7)).toBe(5)
    expect(fn(results, 1)).toBe(0)
    expect(fn([], 4)).toBe(4)
    expect(fn(undefined, undefined)).toBe(0)
  })

  it('jet-hub.js 逐账号明细不截断大于 3 的 doneToday，并忽略非有限数值', () => {
    const body = sliceClaimCredits(hubSrc)
    expect(body).toContain('outcome.taskProgress.doneToday')
    expect(body).not.toContain('Math.min(3, Math.max(0, Math.trunc(outcome.taskProgress.doneToday)))')
    const m = body.match(
      /const shownDone = [^\n]+\n[\s\S]*?const serverFull = [^\n]+\n[\s\S]*?const action = [^\n]+\n(?:\s*const quota = [^\n]+\n)?\s*details\.push\(`[^`]+今日任务[^`]+`\)/,
    )
    expect(m, 'should find shownDone detail push（含 serverFull / action 两行）').not.toBeNull()
    /**
     * ⚠️ 2026-12-28 双审 P2：明细现在必须**同时**读 `serverQuotaFull`（服务端确认满额）
     * 与 `actionRequired`，否则「服务端确认满额 + doneToday=0」时摘要说满额、明细说 0/3。
     */
    expect(m![0], '明细必须读 serverQuotaFull').toContain('serverQuotaFull')
    const runOne = (val: unknown, serverFull?: boolean, dailyQuota?: number) => {
      const snippet = 'const details = [];\nconst outcome = { taskProgress: { doneToday: ' + String(val)
        + (serverFull === true ? ', serverQuotaFull: true' : '') + (dailyQuota !== undefined ? ', dailyQuota: ' + dailyQuota : '') + ' } };\nconst item = { nickname: "A", accountId: "a" };\n'
        + 'if (Number.isFinite(outcome.taskProgress.doneToday)) {\n' + m![0] + '\n}\nreturn details[0];'
      return new Function(snippet)()
    }
    expect(runOne(4)).toBe('A：今日任务 4/3')
    expect(runOne(-2)).toBe('A：今日任务 0/3')
    expect(runOne(0, true), '服务端确认满额必须在明细里显式标出').toBe('A：今日任务 0/3（服务端确认满额）')
    expect(runOne(2, false, 5)).toBe('A：今日任务 2/5')
  })

  it('onClaimAll 通过 nonProgressInactiveCount 扣除带有效 taskProgress 的 inactive', () => {
    const body = sliceBetween(badgeSrc, 'const onClaimAll = async', 'const tone =')
    expect(body).toContain('summary.inactive > 0')
    expect(body).toContain('nonProgressInactiveCount(')
  })
})

describe('前端接线守卫', () => {
  it('summarizeClaim / onClaimAll / claimCredits 均接入任务进度展示', () => {
    const summaryBody = sliceBetween(badgeSrc, 'function summarizeClaim(result)', '\nfunction ')
    expect(summaryBody).toContain('qwenworkProgressNote(')

    const claimAllBody = sliceBetween(badgeSrc, 'const onClaimAll = async', 'const tone =')
    expect(claimAllBody).toContain('qwenworkProgressNote(')

    const claimBody = sliceClaimCredits(hubSrc)
    expect(claimBody).toContain('outcome.taskProgress.doneToday')
    expect(claimBody).toContain('summary.inactive > 0')
    expect(claimBody).toContain('个活动未开启')
  })

  it('E-L3: 抽取出的 qwenworkProgressNote 函数体不引用外部辅助函数', () => {
    const fnSrc = extractFn(badgeSrc, 'export function qwenworkProgressNote(results) {')
    expect(() => new Function('return (' + fnSrc.replace(/^export\s+/, '') + ')')()([
      { outcome: { taskProgress: { doneToday: 1, dailyQuota: 5 } } },
    ])).not.toThrow()
  })
})

describe('Task 5 簇 E 前端契约接线与行为（E-L1 / E-L2 / E-L6 / E-L7）', () => {
  const loadSummarizeClaim = () => {
    const noteFn = extractFn(badgeSrc, 'export function qwenworkProgressNote(results) {').replace(/^export\s+/, '')
    const nonProgressFn = extractFn(badgeSrc, 'export function nonProgressInactiveCount(results, inactiveTotal) {').replace(/^export\s+/, '')
    const sumSrc = extractFn(badgeSrc, 'function summarizeClaim(result) {')
    return new Function(
      'formatClaimGains',
      'qwenworkProgressNote',
      'nonProgressInactiveCount',
      noteFn + '\n' + nonProgressFn + '\n' + sumSrc + '\nreturn summarizeClaim;',
    )(
      () => '50 积分',
      new Function('return (' + noteFn + ')')(),
      new Function('return (' + nonProgressFn + ')')(),
    ) as (result: unknown) => { text: string; notes: string[] }
  }

  it('E-L1: onClaimAll 的死分支清理为 id === qwenwork，且 checkinProviders 不含 qwenworkintl', () => {
    const onClaimAll = sliceBetween(badgeSrc, 'const onClaimAll = async', 'const tone =')
    expect(onClaimAll).toContain("id === 'qwenwork'")
    expect(onClaimAll).not.toContain("'qwenworkintl'")
    expect(checkinProviders()).toContain('qwenwork')
    expect(checkinProviders()).not.toContain('qwenworkintl')
  })

  it('E-L2: summarizeClaim 在 row.provider 为其它渠道时排除伪造的 taskProgress 千问文案', () => {
    const summarize = loadSummarizeClaim()
    const res = summarize({
      summary: { claimed: 1, totalCredit: 50, alreadyClaimed: 0, inactive: 0, failed: 0 },
      results: [{
        provider: 'zcode',
        outcome: { kind: 'claimed', credit: 50, taskProgress: { doneToday: 2, quotaFull: false } },
      }],
    })
    expect(res.text).not.toContain('千问今日任务')
  })

  it('E-L2: row.provider 为 undefined（老宿主）或 qwenwork 时保持兼容不排除千问进度', () => {
    const summarize = loadSummarizeClaim()
    const legacy = summarize({
      summary: { claimed: 1, totalCredit: 50, alreadyClaimed: 0, inactive: 0, failed: 0 },
      results: [{ outcome: { kind: 'claimed', taskProgress: { doneToday: 2, quotaFull: false } } }],
    })
    expect(legacy.text).toContain('千问今日任务 2/3')

    const own = summarize({
      summary: { claimed: 1, totalCredit: 50, alreadyClaimed: 0, inactive: 0, failed: 0 },
      results: [{ provider: 'qwenwork', outcome: { kind: 'claimed', taskProgress: { doneToday: 2, dailyQuota: 5 } } }],
    })
    expect(own.text).toContain('千问今日任务 2/5')
  })

  const qwenworkDialogBlock = () => sliceBetween(
    hubSrc,
    '        if (qwenworkDialog) {\n          setLoginUrlForManual(loginUrl);',
    '} else if (!loginAutoOpenEnabled()) {',
  )

  it('E-L6: qwenworkDialog 按 res.browserOpened === false 切手动打开提示，true/undefined 保持已打开提示', () => {
    const block = qwenworkDialogBlock()
    expect(block).toContain('res.browserOpened === false')
    expect(block).toContain('浏览器未自动打开（已关闭自动打开或未唤起成功）')
    expect(block).toContain('setLoginManualMode(true)')
    expect(block).toContain('setLoginManualMode(false)')
    expect(block).toContain('已为你打开浏览器授权页')
    expect(block).not.toContain('window.open')
    expect(block).toContain('skipClientOpen = true')
  })

  it('E-L6: 抽取 qwenworkDialog 分支行为级验证三分支（false / true / undefined）且绝不 window.open', () => {
    const block = qwenworkDialogBlock() + '}'
    for (const browserOpened of [false, true, undefined]) {
      const proxyWindow = { open: () => { throw new Error('qwenwork 分支绝不允许 window.open') } }
      const fn = new Function(
        'qwenworkDialog', 'res', 'loginUrl', 'window',
        'setLoginUrlForManual', 'setLoginManualMode', 'setLoginLinkCopied',
        'setProbeNotice', 'copyToClipboard',
        'let skipClientOpen = false;\n' + block + '\nreturn skipClientOpen;',
      )
      let manualMode: unknown
      let notice: { text: string } | undefined
      const skip = fn(
        true,
        { browserOpened }, 'https://login.example.test/auth', proxyWindow,
        () => {},
        (v: unknown) => { manualMode = v },
        () => {},
        (v: { text: string }) => { notice = v },
        async () => false,
      )
      expect(skip).toBe(true)
      if (browserOpened === false) {
        expect(manualMode).toBe(true)
        expect(notice?.text).toContain('手动')
      } else {
        expect(manualMode).toBe(false)
        expect(notice?.text).toContain('已为你打开浏览器授权页')
      }
    }
  })

  it('E-L7: submitCreateAccount 在成功与失败路径都会清空 qwenworkMode 与 qwenworkPat', () => {
    const body = sliceBetween(hubSrc, 'const createAccount = async () => {', '停用 / 启用账号。')
    const finallyStart = body.lastIndexOf('} finally {')
    expect(finallyStart).toBeGreaterThan(-1)
    const finallyBlock = body.slice(finallyStart)
    expect(finallyBlock).toContain('qwenworkDialog')
    expect(finallyBlock).toContain("setQwenworkMode('web')")
    expect(finallyBlock).toContain("setQwenworkPat('')")
  })
})

describe('终审修复：前端明细 dailyQuota 非硬编码 /3', () => {
  it('jet-hub.js 明细含 dailyQuota 读取且不再写死 /3', () => {
    expect(hubSrc).toContain("const quota = typeof outcome.taskProgress.dailyQuota === 'number'")
    expect(hubSrc).toContain('今日任务 ${shownDone}/${quota}${serverFull}${action}')
  })
})
