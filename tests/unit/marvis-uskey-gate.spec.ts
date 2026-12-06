/**
 * ★★★ **`4100404` 是 `uskey` 门禁，失败文案必须给出正确指引**（GitHub #225）。
 *
 * ## 为什么这条用例值得存在
 *
 * 报障者为这条 issue 做了 **11 组对照实验**（钱包/续期/stream/uskey 形状/TLS 栈/版本号…），
 * 因为失败文案只说「客户端通用错误:请求被风控拦截」—— 那句话让人以为「换个号/换 IP/重登就好」。
 *
 * 而本仓 `docs/agent-notes/providers-marvis.md` 的「2026-11-18：`uskey` 门禁生效」一节
 * 早已写明：**本渠道对所有非官方进程 403**，真 `uskey` 由 QIMEI SDK 在官方进程内加密生成、
 * **不可离线复刻**（524 字符 / 392 字节 / 前缀 `CsDVDCER` / 有效期 ~60 秒）。
 * 报障者又用 Python(OpenSSL) 与 .NET(SChannel) 两种 TLS 栈各打一次，同样 403
 * ⇒ TLS 指纹假设**双重排除**。
 *
 * ⇒ 文案必须点明「换号/换 IP/重登/换 TLS 栈均无效」，否则用户会持续白费时间。
 */
import { describe, expect, it } from 'vitest'
import { classifyMarvisError } from '../../src/marvis-product.js'

describe('★★★ 4100404 ⇒ uskey 门禁，文案必须可行动', () => {
  it('★★★ 点明 uskey 门禁 / QIMEI / 不可通过，并列出无效做法', () => {
    const raw = '{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}'
    const info = classifyMarvisError(403, raw)
    expect(info.kind).toBe('risk')
    expect(info.detail).toContain('uskey 门禁')
    expect(info.detail).toContain('QIMEI')
    // 必须明确「换号/换 IP/重登/换 TLS」都无效 —— 这正是报障者白费力气的四件事
    expect(info.detail).toMatch(/换号/)
    expect(info.detail).toMatch(/换 IP/)
    expect(info.detail).toMatch(/TLS/)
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
