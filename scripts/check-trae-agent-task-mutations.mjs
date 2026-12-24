#!/usr/bin/env node
/**
 * PR #294 审查（review-294）指出的 15 项「无牙变异」+ 二轮新增 3 项（共 18 项）反向验证脚本（仓内可复核，零网络，只跑单测）。
 *
 * 运行：node scripts/check-trae-agent-task-mutations.mjs
 * 机制：对每个变异点把生产源码改成审查描述的错误写法 → 跑 tests/unit/trae-agent-task.spec.ts
 * → 必须出现测试失败（exitCode !== 0）才算「检出」；每次结束后按原始字节恢复并校验 sha256。
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = process.cwd()
const BRIDGE = join(ROOT, 'src/trae-agent-task.ts')
const WIRE = join(ROOT, 'src/trae-agent-task-wire.ts')
const ADAPTER = join(ROOT, 'src/trae-adapter.ts')
const SPEC = 'tests/unit/trae-agent-task.spec.ts'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const orig = new Map([[BRIDGE, readFileSync(BRIDGE, 'utf8')], [WIRE, readFileSync(WIRE, 'utf8')], [ADAPTER, readFileSync(ADAPTER, 'utf8')]])
const origSha = new Map([...orig].map(([k, v]) => [k, sha(v)]))

const MUTANTS = [
  {
    id: 'M5 nonce 固定',
    file: WIRE,
    from: 'nonce = randomBytes(12),',
    to: 'nonce = Buffer.alloc(12),',
  },
  {
    id: 'M6b AAD 改用毫秒',
    file: WIRE,
    from: "Buffer.from(String(at), 'ascii')",
    to: "Buffer.from(String(Number(at) * 1000), 'ascii')",
    all: true,
  },
  {
    id: 'M9a function 恒发 solo_agent',
    file: BRIDGE,
    from: 'bodyObj.function = fnChannel',
    to: "bodyObj.function = 'solo_agent'",
  },
  {
    id: 'M12b run_mcp 内层 client_ 前缀不剥',
    file: WIRE,
    from: "if (!declared.has(inner) && inner.startsWith('client_') && declared.has(inner.slice(7))) inner = inner.slice(7)",
    to: 'void inner',
  },
  {
    id: 'M14 图片缓存 key 不带 uid',
    file: BRIDGE,
    from: "return String(uid) + ':' + createHash('sha256').update(buf).digest('hex')",
    to: "return createHash('sha256').update(buf).digest('hex')",
  },
  {
    id: 'M15/X7 多调用 usage 不合并（只留首轮 details 抹平）',
    file: BRIDGE,
    from: 'tokensOf: normalizeTaskUsage,',
    to: 'tokensOf: (u) => { const n = normalizeTaskUsage(u); if (!n) return null; const { completion_tokens_details: _d, ...rest } = n; void _d; return rest },',
  },
  {
    id: 'M21a 出字后无 code 中断改发 4011',
    file: BRIDGE,
    from: "throw new LlmError(\`trae: agent task 输出中断：\${msg}\`, 'SERVER')",
    to: "yield encodeSoloEvent('error', { code: 4011, message: 'forged 4011' }); return",
  },
  {
    id: 'M23 图片上传失败吞掉继续发对话',
    file: BRIDGE,
    from: "if (error instanceof ImageUploadHttpError) {\n      // 保持上传失败的真实 HTTP 语义（5xx/429/超时等），body 不带原始上游文本以免误触错误码关键词。",
    to: "if (false && error instanceof ImageUploadHttpError) {\n      // mutated",
  },
  {
    id: 'X1 X-Ide-Version-Code 版本头篡改',
    file: BRIDGE,
    from: "'X-Ide-Version-Code': V3_CLIENT.code,",
    to: "'X-Ide-Version-Code': '0',",
  },
  {
    id: 'X1b X-Harness 头删除',
    file: BRIDGE,
    from: "'X-Harness': '1',",
    to: "'X-Harness': '0',",
  },
  {
    id: 'X2 done / chat_done 不视为结束',
    file: WIRE,
    from: "if (event === 'turn_completion' || event === 'done' || event === 'chat_done') {",
    to: "if (event === 'turn_completion') {",
  },
  {
    id: 'X3 tool_call 丢 id 别名',
    file: WIRE,
    from: 'd.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? d.id',
    to: 'd.toolcall_id',
  },
  {
    id: 'X4 mergeArgs 不按 key 合并',
    file: WIRE,
    from: 's.s = s.s && v.startsWith(s.s) ? v : s.s + v',
    to: 's.s = v',
  },
  {
    id: 'X5 缓存永不命中',
    file: BRIDGE,
    from: 'const hit = imageIdCache.get(key)',
    to: 'const hit: string | undefined = undefined; void key',
  },
  {
    id: 'X6 maxMode 不写 model_auto_selection',
    file: BRIDGE,
    from: 'Object.assign(bodyObj, maxFields)',
    to: 'Object.assign(bodyObj, { ...maxFields, model_auto_selection: undefined })',
  },
  {
    id: 'M24 同轮工具回灌丢当前轮图片',
    file: BRIDGE,
    from: "if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && turnStart < messages.length) {",
    to: 'if (false) {',
  },
  {
    id: 'M25 20MiB 上限先上传缓存再校验可重发绕过',
    file: BRIDGE,
    from: "if (plannedUploadBytes > maxTotal) {\n            throw new ImageValidationError('当前轮新上传图片总大小超过上限（' + plannedUploadBytes + ' > ' + maxTotal + '）')\n          }",
    to: 'if (false && plannedUploadBytes > maxTotal) { void maxTotal }',
  },
  {
    id: 'M26 多调用 usage 合并未累加平铺 reasoning_tokens',
    file: WIRE,
    from: 'const thought = sum(u => u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens)',
    to: 'const thought = sum(u => u.completion_tokens_details?.reasoning_tokens)',
  },
]

// 基线预检：未变异时必须全过，避免语法/转换错误造成「假检出」。
const baseline = spawnSync(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', SPEC, '--reporter=dot', '--no-color'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 })
if (baseline.status !== 0) { console.error('BASELINE FAILED', baseline.stdout, baseline.stderr); process.exit(2) }
const results = []
let failed = 0
for (const m of MUTANTS) {
  const text = orig.get(m.file)
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const from = m.from.replace(/\n/g, nl)
  const to = m.to.replace(/\n/g, nl)
  if (!text.includes(from)) {
    console.error('SKIP (anchor missing):', m.id)
    results.push({ id: m.id, detected: false, error: 'anchor missing' })
    failed++
    continue
  }
  writeFileSync(m.file, m.all ? text.split(from).join(to) : text.replace(from, to), 'utf8')
  try {
    const r = spawnSync(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', SPEC, '--reporter=dot', '--no-color'], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
    })
    const out = (r.stdout || '') + (r.stderr || '')
    const detected = r.status !== 0 && !out.includes('Transform failed') && !out.includes('Failed Suites')
    results.push({ id: m.id, detected, exitCode: r.status })
    if (!detected) failed++
    console.log((detected ? 'DETECTED ' : 'NOT DETECTED ') + m.id)
  } finally {
    writeFileSync(m.file, text, 'utf8')
    if (sha(readFileSync(m.file, 'utf8')) !== origSha.get(m.file)) throw new Error('restore sha mismatch: ' + m.file)
  }
}
console.log('SUMMARY: ' + (MUTANTS.length - failed) + '/' + MUTANTS.length + ' mutants detected')
process.exit(failed === 0 ? 0 : 1)
