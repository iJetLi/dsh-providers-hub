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
| HTTP 401（含带 `access_rejected` 字样的 JSON） | 原分类不变（body 无 `4011` 时 `session-dead`；含 `4011` 时仍 `soft-rate`） | 照旧 refresh 一次并按原分类处理，不判端点拒绝 |
| HTTP 429（含带 `access_rejected` 字样的 JSON） | `soft-rate`（未变） | 照旧 refresh（403/401 分支不含 429）+ 换号 + 60s 冷却 |
| HTTP 403 非 JSON（HTML/WAF 页）、空 body、`{"code":4011}` 无 `access_rejected`、普通 `Forbidden` | `client` 等（未变） | 403 仍照旧 refresh 一次 + 按原分类换号（有对照用例锁定） |

判据收紧的理由：`U002` 后缀未来可能变成 `U003` 或其它编号，所以不硬编码 `[U002]`，而是匹配稳定的错误标识 `access_rejected`；同时要求 `status === 403` + JSON 解析 + 特定 message 字段，杜绝把普通错误文案里顺带提到 `access_rejected` 的情况误判。

## 4. 修改清单

- `src/trae-errors.ts`
  - `TraeErrorKind` 新增 `'access-rejected'`；
  - 新增导出 `isTraeEndpointRejection(status, body)`：仅 `403` + 非数组 JSON 对象 + `message` / `msg` / `error.message` 任一非空字符串字段含 `access_rejected`（大小写不敏感）返回 true（逐字段检查，空 `message` 不挡后面的腿）；
  - `classifyTraeError` 在 `1005`/`4008`/`4011` 子串匹配**之前**先判 `isTraeEndpointRejection`（否则会被 `'4011'` 子串抢走判成 `soft-rate`）；
  - `shouldRotateTraeAccount('access-rejected')` 返回 `false`；`recordsTraeRateLimit` 与 `isTraeTerminalError` 靠显式白名单自然返回 `false`。
- `src/trae-cooldown-table.ts`：`TRAE_COOLDOWN_MS` 显式加 `'access-rejected': 0`（防止 `traeCooldownFor` 对未知 key 回落 1 小时冷却）。
- `src/trae-adapter.ts`
  - 新增模块内函数 `traeAccessRejectedError(model, body)`：`new LlmError('trae: 上游拒绝了该端点的对话请求（模型 …，HTTP 403 …）。这是上游端点级拒绝而非凭证失效，刷新或重新登录不会恢复；请升级到包含此修复的插件版本。', 'INVALID_REQUEST', { status: 422 })`（`LlmError` 从 `./llm-error-compat.js` 导入）；
  - `errorDetail` 增加嵌套 `error.message` 这条腿（并去重），`{"error":{"message":"access_rejected [U002]"}}` 的最终文案因此仍带 `access_rejected [U002]`；
  - `stream()` 的 401/403 refresh 分支：先 `await response.text()` 预读（仅 `!response.ok` 时），若 `isTraeEndpointRejection` 立即抛出；否则直接继续原 refresh 流程。**不重装 `Response`**：未命中时该响应不会再被消费 —— refresh 成功后用 `send()` 的新响应覆盖，refresh 后凭据为空时只用原 `response.status` 构造 AUTH（状态码仍是原始 401/403）。原实现的重装经对抗审计确认是死代码，已删；
  - `stream()` 循环内 `!response.ok` 分支：在换号判断**之前**判 `kind === 'access-rejected' || isTraeEndpointRejection(status, text)` 直接抛出（兼容 `rotate()` 内部 `send` 出来的响应，也保证无 `accountPool` 时行为一致）。
- 错误码与文案的选型依据（对照仓库既有守卫）：
  - **不选 `AUTH`**：避免宿主 `failureMessage` / `displayFailure` 把真实文案替换为登录提示；
  - **不选 `RATE_LIMIT` 或 `status: 429`**：`@deepseek-ai/dsh-llm` 的 `DEFAULT_RETRYABLE_CODES` 含 `RATE_LIMIT`（宿主默认重试 5 次），`rate-limit-resume.ts` 把 `status === 429` 视为可续跑限流，会放大请求风暴；
  - **文案不含「限流/受限/配额/额度/重置」等词**：`rate-limit-resume.ts` 的 `RATE_TEXT` 与 `src/account-probe.ts` 的 `isRateLimited` 都不认否定句（写「非限流」也会命中），`classifyRateLimitFailure` 的额度/配额词表同理。测试里对这三处真实函数做了直接调用断言；
  - **`status: 422` + `INVALID_REQUEST`**：在 `classifyRateLimitFailure` 下返回 `undefined`（非限流非额度），`normalizeUpstreamFailure` 原样保留。**网关出口实情**：`failureToOpenAiError` 保留 `status: 422` 与完整 message，`type` 是 `server_error`（**不是** `invalid_request_error`），`code` 为 `INVALID_REQUEST` —— 测试直接断言这三个字段。

## 5. 测试与变异反向验证

- `tests/unit/trae-access-rejected.spec.ts`（19 例，全部行为级、注入 `fetch`/`refresh`/内存替身 `accountPool`，零真实网络；已加入 `tsconfig.tests.json` include，`tsc -p tsconfig.tests.json --noEmit` 零诊断）：
  1. `isTraeEndpointRejection` / `classifyTraeError` 分类矩阵：403 + JSON 的三条 message 腿（`message` / `msg` / `error.message`，含 `message: ""` 但 `msg` 有）正例、大小写与 U 编号变体；401 / 429 / 500 边界（401 与 500 不得命中，429 仍 `soft-rate`）；非 JSON / 非对象 / HTML / 空体 / 裸 4011 反例；
  2. 有池/无池完整 `stream()` 首响应即 403：只发 **1** 次 fetch、`refresh` **0**、不换号、不写冷却、不进 `modelAccess.reject`；抛 `INVALID_REQUEST` / status `422`，文案含 `access_rejected`、`U002`、`4011`、「刷新或重新登录不会恢复」「请升级到包含此修复的插件版本」，且不含字面 `AUTH`；
  3. **P1**：首响应 401 → refresh → 第二发 403 `access_rejected` ⇒ fetch 2 / refresh 1 / 不换号 / 不写冷却 / 422 `INVALID_REQUEST`（锁死循环内守卫，删掉即落回 `AUTH`）；
  4. **P2**：首响应 429 → 换号 → 第二发 403 `access_rejected` ⇒ fetch 2 / refresh 0 / 只对首个 429 账号写 1 次冷却、不再换号/不再写冷却 / 422 `INVALID_REQUEST`；
  5. **边界**：HTTP 401 + `access_rejected` 文本仍走 refresh 重发并恢复；`msg` / `error.message` / 空 `message` 三种变体经 adapter 均快速失败，且最终文案仍带 `access_rejected [U002]`（`errorDetail` 会读嵌套 `error.message`）；
  6. **P9**：401 → refresh → `resolveCredential` 为空 ⇒ 抛 `AUTH` 且 `failure.status` 仍是 401；
  7. **对照组（防误伤）**：普通 HTTP 401 仍 refresh 重发；403 裸 `{"code":4011}` 仍 refresh + 换号 + 60s 冷却；HTTP 200 SSE 流内 4011 `exceeded the rate limit` 仍换号 + 60s 冷却；
  8. 交叉守卫：宿主 `classifyRateLimitFailure`、`looksLikeMissingModel`、网关 `failureToOpenAiError`（`status: 422`、`type: 'server_error'`、`code: 'INVALID_REQUEST'`）与 `normalizeUpstreamFailure`（原样透传）。
- `tests/unit/trae-errors.spec.ts` 同步补 `'access-rejected'` 在四个分类谓词与冷却表上的断言。

### 双审补齐（2026-12-24：对抗审计 19 变异 → 6 存活 → 补齐）

首轮对抗审计（独立 worktree，基于 `b552c225`，19 个变异跑全部 14 个 `tests/unit/trae*.spec.ts`）的结果是 13 killed / 6 survived：M3（循环内守卫）、M8（文案）、M16（重装丢 status）、M17（401 放行）、M18（msg/error.message 兜底）、M19（整段删重装）全部存活。本轮处置：

| 编号 | 植入的缺陷（二次复核实测） | 结果 |
|---|---|---|
| M3 | 删掉循环内 `kind === 'access-rejected' \|\| …` 的提前抛错（落回 `AUTH`） | **红**：P1/P2 报 `expected 'AUTH' to be 'INVALID_REQUEST'`（2 failed / 40 passed） |
| M8 | 文案删「刷新或重新登录不会恢复」并塞入字面 `AUTH` | **红**：有池/无池两条主用例（2 failed / 40 passed） |
| M17 | `isTraeEndpointRejection` 额外放行 401 | **红**：分类矩阵 + 「401+access_rejected 仍 refresh」行为用例（2 failed / 40 passed） |
| M18 | 删 `msg` / `error.message` 兜底（只认顶层 `message`） | **红**：兜底矩阵 + 三条 adapter 变体用例（4 failed / 38 passed） |
| M16 等价 | 预读后重装 `Response` 丢 `status`（原死代码 M16/M19 的语义） | **红**：P9 `expected 200 to be 401`（1 failed / 41 passed） |

- M16/M19 的原「重装 `Response`」经查是**死代码**（该响应在未命中端点拒绝后会被 refresh 重发的新响应覆盖，失败路径只读 `response.status`）⇒ 按简化方案**删除**，不再有可变异点；保留 P9 锁「401 → refresh → resolveCredential 为空 ⇒ 抛 `AUTH` 且 `failure.status` 仍是 401」。
- 未纳入本轮（记录为后续）：401/403 预读 `response.text()` 没有空闲超时/大小上限（P8：body 永不结束时会在预读处挂住）；`{"message":"not access_rejected"}` 仍因子串命中（否定句未收紧，word boundary 也解决不了否定）。
- 测试执行（本机实测）：
  - `tsc -p tsconfig.json --noEmit` = 0；`tsc -p tsconfig.tests.json --noEmit` = 0；`node plugin-src/client/build.mjs` = 0；`tsc -p tsconfig.json`（emit）= 0。
  - `tests/unit/trae*.spec.ts`（14 files）+ `repo-pii-guard.spec.ts` + `llm-error-compat.spec.ts`：**16 files / 610 passed**（其中 `trae*.spec.ts` 14 files / 585 passed；`trae-access-rejected` 19、`trae-errors` 23）。
  - 全量 `./node_modules/.bin/vitest run --maxWorkers=4 --testTimeout=20000 --hookTimeout=60000`：**777 files / 17175 tests**，17154 passed、19 skipped、**2 failed**（退出码 1，耗时 305.70s）。两条失败均为已知基线红：`tests/unit/doubao-aggregate.spec.ts`（时间炸弹：`expected -1 to be 1797937149723`）与 `tests/unit/openai-gateway-tencent-fingerprint.spec.ts`（漂移守卫读到本机会话数据）；无其它失败。

## 6. 影响面与回退

- 不改变请求头、请求体、模型目录、`create_agent_task`（尚未引入）或任何流内错误处理；
- 唯一行为变化：上游返回 HTTP 403 JSON `access_rejected` 时，从「refresh 一次 + 最多打 4 个 403 + 给各账号写 60s 冷却 + 报 `AUTH` 让用户重登」变为「**只打 1 个请求、0 次 refresh、0 冷却写入、立即返回说明上游端点拒绝的 `INVALID_REQUEST`**」。
- 纯增量、无持久化格式变更；回退只需 revert 本 PR 提交。
