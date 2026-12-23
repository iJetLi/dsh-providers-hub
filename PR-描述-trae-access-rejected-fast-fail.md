# fix(trae): 区分 HTTP 403 access_rejected 端点拒绝，停止刷新 token、换号冷却与误报 AUTH（#292 第 ① 步）

关联 issue：#292（以及 #291 中提到的另一类流内 4011 的区分说明）。

按维护者在 #292 的建议拆成两个小步 PR 的第一步：**只做「错误分类 + 快速失败」**，不切协议。
第二步（`create_agent_task` 官方客户端对话主通道）作为独立后续 PR 提交。

## 1. 现象与取证

官方 master（`a1c2ba35cf93f70d7c68ff5fafd2d6a23c48c6d7`，`0.3.0-rc.2`）走 `llm_utils_chat` 时，上游开始直接返回：

```http
HTTP/1.1 403 Forbidden
Content-Type: application/json

{"code":4011,"message":"access_rejected [U002]"}
```

本机实测（2026-12-24 04:07 北京时间 / 2026-12-23T20:07Z）：
- 3 个 Trae CN 账号（**1 个 Lite 会员、2 个免费未充值**）× 3 个模型（`deepseek-v4.1-flash-1214`、`kimi-k3.2-flash`、`minimax-m4`）共 9 组：**9/9 返回 HTTP 403 `access_rejected [U002]`**（55~71ms，非 SSE）。
- 12 组头部/参数变体（含官方 SOLO UA、`function` 切换、`DSH_TRAE_ROTATE_MACHINE_ID` 对应的轮换 machine_id、`X-Device-Id` 已为 uid 派生 15 位纯数字且 `X-Uid` 已携带）：**12/12 全部同样 403**。
- 这些账号此前在 12-21（336 次请求 0 错）和 12-22（81 次请求 0 错）用同一端点正常；本机自 **2026-12-23T17:53:23Z** 起转为 100% HTTP 403 `access_rejected [U002]`。
- 同一批账号、同一时刻改用官方桌面端对话协议 `POST /api/agent/v3/create_agent_task`：**9/9 HTTP 200 正常出字**（854~2322ms）。

## 2. master 旧链路的根因（按维护者核对的路径）

维护者已在 #292 确认过 master 的实际调用链，这里补两处容易漏掉的细节：

1. **403 的 refresh 重发发生在错误分类之前**：`src/trae-adapter.ts` 的 `stream()` 里，401/403 触发 `this.options.refresh()` 并重发一次的分支在换号 `for (;;)` 循环**外面**，且不读 body。因此即使把 `classifyTraeError` 改对，只要不拦住这个分支，每个请求仍会先白刷一次凭证、多打一发请求。
2. **403 的具体放大与误报序列**（有池、3 个可用账号实测模拟）：
   - 第 1 次：`acc1` → 403；
   - 第 2 次：触发 403 refresh（`src/index.ts` 里 `refresh` 调 `pool.getAvailableAccount(TRAE.id, '')` 拿池里第一个可用号刷 token，不一定是刚失败那个号）后，用**原 credential 或重取后的 credential**再发一次 `acc1` → 403；
   - 第 3、4 次：进入循环，`classifyTraeError` 因子串 `'4011'` 判 `soft-rate`，给当前模型写 **60 秒冷却**并 `rotate()` 换号：`acc2` → 403，`acc3` → 403；
   - 结果：单次调用最多发出 **4 个请求**（`TRAE_MAX_ROTATE = 3`），每个账号该模型被写 60 秒 `modelRateLimits` 冷却；最后抛出的 `LlmError` 走 `httpErrorCode(403)` = **`AUTH`**。
3. **`AUTH` 会把真实原因吃掉**：按 `docs/agent-notes/client-ui.md` 的约定，宿主 `failureMessage` 见到 `code === 'AUTH'` 会把 message 整体替换成通用「API 密钥无效/请登录」，`displayFailure` 甚至置空 message；本地网关 `failureToOpenAiError` 也映射成 `authentication_error`（`type: 'authentication_error'` / 旧路径 `server_error` + `code: 'AUTH'`）。用户被引导去重登，而重登对端点级拒绝完全无效。

## 3. 与流内 4011 的严格边界（不改 IL25VS 结论）

`docs/agent-notes/providers-trae.md` 记录了 2026-12-13 对 IL25VS 建议的结论：**流内 `code=4011`（`exceeded the rate limit`）继续按 `soft-rate`、60 秒冷却、换号处理**。本 PR 完全遵守：

| 上游返回形态 | 本 PR 分类 | 动作 |
|---|---|---|
| **HTTP 403 + JSON 对象 + `message` 含 `access_rejected`**（如 `access_rejected [U002]`） | **新类别 `access-rejected`** | 不刷新、不换号、不写冷却、不判 terminal，立即抛 `INVALID_REQUEST`（`status: 422`） |
| HTTP 200 SSE `event:error` `code=4011` `exceeded the rate limit` | `soft-rate`（未变） | 维持 `TRAE_STREAM_ERROR_KINDS` 原逻辑（换号 + 60s 冷却） |
| HTTP 200 SSE 流内 `code=4011` 但 message 文本里恰好带 `access_rejected` | 不经 HTTP 判据 | `classifyTraeStreamCode` 只读数值 code，仍为 `soft-rate`（有专项用例） |
| HTTP 401（含带 `access_rejected` 字样的 JSON） | `session-dead`（未变） | 照旧 refresh 一次、换号、写 terminal |
| HTTP 429（含带 `access_rejected` 字样的 JSON） | `soft-rate`（未变） | 照旧 refresh（403/401 分支不含 429）+ 换号 + 60s 冷却 |
| HTTP 403 非 JSON（HTML/WAF 页）、空 body、`{"code":4011}` 无 `access_rejected`、普通 `Forbidden` | `client` 等（未变） | 403 仍照旧 refresh 一次 + 按原分类换号（有对照用例锁定） |

判据收紧的理由：`U002` 后缀未来可能变成 `U003` 或其它编号，所以不硬编码 `[U002]`，而是匹配稳定的错误标识 `access_rejected`；同时要求 `status === 403` + JSON 解析 + 特定 message 字段，杜绝把普通错误文案里顺带提到 `access_rejected` 的情况误判。

## 4. 修改清单

- `src/trae-errors.ts`
  - `TraeErrorKind` 新增 `'access-rejected'`；
  - 新增导出 `isTraeEndpointRejection(status, body)`：仅 `403` + 非数组 JSON 对象 + `message`（兼容 `msg` / `error.message`）含 `access_rejected`（大小写不敏感）返回 true；
  - `classifyTraeError` 在 `1005`/`4008`/`4011` 子串匹配**之前**先判 `isTraeEndpointRejection`（否则会被 `'4011'` 子串抢走判成 `soft-rate`）；
  - `shouldRotateTraeAccount('access-rejected')` 返回 `false`；`recordsTraeRateLimit` 与 `isTraeTerminalError` 靠显式白名单自然返回 `false`。
- `src/trae-cooldown-table.ts`：`TRAE_COOLDOWN_MS` 显式加 `'access-rejected': 0`（防止 `traeCooldownFor` 对未知 key 回落 1 小时冷却）。
- `src/trae-adapter.ts`
  - 新增模块内函数 `traeAccessRejectedError(model, body)`：`new LlmError('trae: 上游拒绝了该端点的对话请求（模型 …，HTTP 403 …）。这是上游端点级拒绝而非凭证失效，刷新或重新登录不会恢复；请升级到支持官方客户端对话协议的插件版本。', 'INVALID_REQUEST', { status: 422 })`（`LlmError` 从 `./llm-error-compat.js` 导入）；
  - `stream()` 的 401/403 refresh 分支：先 `await response.text()` 预读（仅 `!response.ok` 时），若 `isTraeEndpointRejection` 立即抛出；否则把预读文本封装回 `new Response(text, { status, statusText, headers })` 继续原 refresh 流程（保证后续 `response.text()` / 流消费不遇到已消费 body）；
  - `stream()` 循环内 `!response.ok` 分支：在换号判断**之前**判 `kind === 'access-rejected' || isTraeEndpointRejection(status, text)` 直接抛出（兼容 `rotate()` 内部 `send` 出来的响应，也保证无 `accountPool` 时行为一致）。
- 错误码与文案的选型依据（对照仓库既有守卫）：
  - **不选 `AUTH`**：避免宿主 `failureMessage` / `displayFailure` 把真实文案替换为登录提示；
  - **不选 `RATE_LIMIT` 或 `status: 429`**：`@deepseek-ai/dsh-llm` 的 `DEFAULT_RETRYABLE_CODES` 含 `RATE_LIMIT`（宿主默认重试 5 次），`rate-limit-resume.ts` 把 `status === 429` 视为可续跑限流，会放大请求风暴；
  - **文案不含「限流/受限/配额/额度/重置」等词**：`rate-limit-resume.ts` 的 `RATE_TEXT` 与 `src/account-probe.ts` 的 `isRateLimited` 都不认否定句（写「非限流」也会命中），`classifyRateLimitFailure` 的额度/配额词表同理。测试里对这三处真实函数做了直接调用断言；
  - **`status: 422` + `INVALID_REQUEST`**：在 `classifyRateLimitFailure` 下返回 `undefined`（非限流非额度），`normalizeUpstreamFailure` 原样保留，网关 `failureToOpenAiError` 输出 `invalid_request_error` 并保留完整 message（见测试断言）。

## 5. 测试与变异反向验证

- 新增 `tests/unit/trae-access-rejected.spec.ts`（11 例，全部行为级、注入 `fetch`/`refresh`/内存替身 `accountPool`，零真实网络；已加入 `tsconfig.tests.json` include，`tsc -p tsconfig.tests.json --noEmit` 零诊断）：
  1. `isTraeEndpointRejection` 正例矩阵（紧凑/带空格 JSON、`msg` 字段、`error.message` 包装、大小写混写、不同方括号编号）；
  2. 反例矩阵（裸 4011、403 空 body、HTML WAF、SSE 文本、401、429、500、缺 message 字段）；
  3. 有池下完整 `stream()`：3 个可用账号 + 每模型计数冷却池替身 → 只发出 **1** 次 fetch、`refresh` **0** 次、`updateModelRateLimit` **0** 次、池里其它账号未被调用，抛出 code `INVALID_REQUEST`、status `422`、message 含 `access_rejected [U002]` 且不含 `AUTH`/限流词；
  4. 无 `accountPool` 直连 adapter：同样只发 **1** 次 fetch、抛同一错误（不包成 `所有账号均不可用`）；
  5. `rotate()` 之后响应才变成 `access-rejected`（构造首次为真 401 或普通错误、后续返回 `access_rejected`）也能命中快速失败；
  6. 交叉宿主守卫：`classifyRateLimitFailure`、`normalizeUpstreamFailure`、`looksLikeMissingModel`（确保不会被误判成「模型不存在」）、`failureToOpenAiError`、`rate-limit-resume` 的限流文案正则、`account-probe` 的 `isRateLimited` 全部断言不判为限流/额度/鉴权；
  7. **对照组（防误伤）**：普通 403 `Forbidden` 仍然触发 1 次 refresh + 重发；HTTP 401 仍然 refresh + 重发；`{"code":4011}` 裸 4011 仍写 60s 冷却；HTTP 200 SSE `event:error` `code=4011` + `exceeded the rate limit` 仍走 `TRAE_ROTATABLE_STREAM_ERROR` 换号 + 60s 冷却；
  8. `classifyTraeError` / `shouldRotateTraeAccount` / `recordsTraeRateLimit` / `isTraeTerminalError` / `traeCooldownFor` 纯函数矩阵。
- `tests/unit/trae-errors.spec.ts` 同步补 `'access-rejected'` 在四个分类谓词与冷却表上的断言。
- **变异反向验证（9 个变异，9/9 被测试杀死，每次变异后恢复文件并核对 sha256 一致）**：

| 编号 | 植入的缺陷 | 结果 |
|---|---|---|
| M1 | 删掉 `classifyTraeError` 的 `access-rejected` 前置分支 | 检出 |
| M2 | `isTraeEndpointRejection` 把 429 也放进 status 门禁 | 检出 |
| M3 | `isTraeEndpointRejection` 退化为非 JSON 裸子串匹配 | 检出 |
| M4 | `shouldRotateTraeAccount` 允许 `access-rejected` 换号 | 检出 |
| M5 | `stream()` refresh 分支不查端点拒绝（恢复先 refresh 重发） | 检出 |
| M6 | 删掉循环 `!response.ok` 里的专用抛错（落回 `AUTH`） | 检出 |
| M7 | `traeAccessRejectedError` 的 code 改回 `'AUTH'` | 检出 |
| M8 | 错误文案里加入「（非限流）」三字（测试不触发自续跑正则即失败） | 检出 |
| M9 | refresh 分支预读 `response.text()` 后不重装 `Response`（body 被消费） | 检出 |

- 测试执行情况（如实报告）：
  - `tsc -p tsconfig.json --noEmit` 通过；`tsc -p tsconfig.tests.json --noEmit` 通过。
  - Trae 相关单测（`trae-access-rejected`、`trae-errors`、`trae-adapter`、`trae-device-id`）及 `llm-error-compat` 共 **196 例全过**。
  - 全量 `npm test`：17167 例中 17136 通过；5 个失败在**未改动的 master 基线**（`git stash` 后复测）同样失败，均与本改动无关：`rail-pinned-aggregate` 2 例（本机 Node 为 small-icu，缺 `zh` pinyin collation）、`magicrew-local-browser` 1 例（Windows 临时目录存在性用例基线失败）、`doubao-aggregate` 1 例（基线失败）、`dsml-normalizer-coverage` 1 例（全量并行满载时 5s 超时，单独跑 2.6s 全过）。

## 6. 影响面与回退

- 不改变请求头、请求体、模型目录、`create_agent_task`（尚未引入）或任何流内错误处理；
- 唯一行为变化：上游返回 HTTP 403 JSON `access_rejected` 时，从「refresh 一次 + 最多打 4 个 403 + 给各账号写 60s 冷却 + 报 `AUTH` 让用户重登」变为「**只打 1 个请求、0 次 refresh、0 冷却写入、立即返回说明上游端点拒绝的 `INVALID_REQUEST`**」。
- 纯增量、无持久化格式变更；回退只需 revert 本 PR 提交。
