/**
 * ★★★ **`4100404` 是 `uskey` 门禁，失败文案必须给出正确指引**（GitHub #225）。
 *
 * ## 为什么这条用例值得存在
 *
 * 报障者为这条 issue 做了 **11 组对照实验**（钱包/续期/stream/uskey 形状/TLS 栈/版本号…），
 * 因为失败文案只说「客户端通用错误:请求被风控拦截」—— 那句话让人以为「换个号/换 IP/重登就好」。
 *
 * 本仓 `docs/agent-notes/providers-marvis.md` 的「2026-11-18：`uskey` 门禁生效」一节
 * 记录了当时 **本渠道对所有非官方进程 403**、真 `uskey` 不可离线复刻的结论。
 * 2026-12-23 起本插件已用纯 JS 实现 uskey 出票 + qimei36 申请（`src/marvis-uskey.ts` /
 * `src/marvis-qimei.ts`），但 **4100404 仍不是账号/网络问题**：换号、换 IP、重登、
 * 换 TLS 栈都无效，先查 qimei36/uskey 是否过期或客户端版本/头形状漂移。
 *
 * ⇒ 文案必须点明「uskey 门禁 / QIMEI」并列出无效做法，否则用户会持续白费时间。
 */
import { describe, expect, it } from 'vitest'
import { classifyMarvisError } from '../../src/marvis-product.js'

describe('★★★ 4100404 ⇒ uskey 门禁，文案必须可行动', () => {
  it('★★★ 点明 uskey 门禁 / QIMEI，并列出无效做法', () => {
    const raw = '{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}'
    const info = classifyMarvisError(403, raw)
    expect(info.kind).toBe('risk')
    expect(info.detail).toContain('uskey 门禁')
    expect(info.detail).toContain('QIMEI')
    expect(info.detail).toContain('现签')
    // 必须明确「换号/换 IP/重登/换 TLS」都无效 —— 这正是报障者白费力气的四件事
    expect(info.detail).toMatch(/换号/)
    expect(info.detail).toMatch(/换 IP/)
    expect(info.detail).toMatch(/TLS/)
    // 旧文案「本插件无法通过 / 官方通道开放前该渠道不可用」已过时，不得回归
    expect(info.detail).not.toContain('本插件无法通过')
    expect(info.detail).not.toContain('官方通道开放前')
  })

  it('★★★ 保留上游原文（排障要能对上服务端报文）', () => {
    const raw = '{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}'
    const info = classifyMarvisError(403, raw)
    // `readableDetail` 会把信封解成可读文案 ⇒ 断言「上游原话仍在」即可，
    // 不钉死「以原始 JSON 开头」（那是实现细节，不是协议要求）。
    expect(info.detail).toContain('请求被风控拦截')
  })

  it('★★ 普通 403（无 4100404 业务码）**不得**套 uskey 文案（避免误导）', () => {
    const info = classifyMarvisError(403, 'forbidden')
    expect(info.kind).toBe('risk')
    expect(info.detail).not.toContain('uskey')
  })
})
