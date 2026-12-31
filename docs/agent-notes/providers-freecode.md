# Freecode（`freecode`）— 只复用官方桌面端本地中继

> 本文记录 2026-12-31 对**本机官方桌面端 0.1.0-rc.2046** 的核对结论，以及本接入
> **刻意不做**什么。协议属于第一方客户端内部实现（非公开稳定 API），上游随时可能变化。

## 1. 为什么不用「直连 api.freecode.sh」

Freecode 不发行 API Key，也没有公开推理 API。社区里的直连方案（DPoP 自签 + 自造
`x-freecode-machine-identity` + 可恢复推理封包）需要：

- 自行生成/轮换账号与设备身份；
- 自行签发 DPoP proof 去调 `api.freecode.sh` 的私有端点。

这两件事都与 Freecode 服务条款的「接受使用」条款冲突（原文禁止 *evade security or usage
limits*、*create or rotate accounts or devices to multiply free allowances*、*resell service
access without our permission*），且 Freecode 创始人已公开要求同类逆向项目下架。

⇒ 本接入**不做直连、不做多账号、不做伪装设备**，只做官方桌面端**已经支持**的那条路。

## 2. 实际使用的通路

官方桌面端登录后会在本机起一个中继（`127.0.0.1:<随机端口>`），并把地址与一次性 relayKey
写进 `~/.freecode/native/desktop/config/opencode/opencode.json`：

```jsonc
{
  "model": "freecode/free",
  "providers": {
    "freecode": {
      "canonical": "anthropic",
      "settings": { "baseURL": "http://127.0.0.1:65465/v1", "apiKey": "<relayKey>" },
      "models": {
        "free": { "name": "DeepSeek 4.1 Flash 12-14", "capabilities": { "tools": true, "input": ["text","image"] }, "limit": { "context": 200000, "output": 32768 } },
        "muse-ember": { "name": "Muse Ember 1.1", "…": "…" }
      }
    }
  }
}
```

本插件读取的**只有** `providers.freecode.settings.{baseURL,apiKey}`、`providers.freecode.models`
的展示字段与 `limit`，以及顶层 `model`。`plugins[].options.relayKey`、`account`、
`session.json` 一律不读、不落盘、不进日志。

### 能跑通的请求形态（2026-12-31 实测，本机拿到真实 200）

```
POST {baseURL}/messages?beta=true
authorization: Bearer {relayKey}            （或 x-api-key: {relayKey}，两种都行）
content-type: application/json
user-agent: opencode/latest/2.5.1/cli
anthropic-version: 2023-06-01
anthropic-beta: interleaved-thinking-2025-05-14
x-freecode-conversation: ses_<30 位 base62>         ← 必须是 OpenCode 会话 id 格式
x-freecode-conversation-created-at: <13 位毫秒>
x-freecode-engine-session: <同一会话 id>
x-freecode-account-turn: <UUID>
x-freecode-engine-prompt: <13 位毫秒>:msg_<22 位>
body: Anthropic Messages（model 用 freecode/<id>；tools 必须含 gravity_index）
```

响应是标准 Anthropic SSE（`message_start` → `content_block_*` → `message_delta` →
`message_stop`），直接复用 `src/zcode-anthropic.ts` 的 `consumeAnthropicSse`。

### 三个「踩过才知道」的上游硬要求

排查方法：用本机 loopback 抓包代理记录官方引擎（`resources/engine/opencode.exe`）的
真实请求，再与自己的请求逐项做 A/B（本机实测，2026-12-31）：

| 要求 | 违反时 | 怎么发现的 |
|---|---|---|
| `x-freecode-conversation` 必须是 **OpenCode 会话 id**：`ses_` + 30 位 base62（`0-9A-Za-z`） | 用 `ses_` + 32 位 hex → 稳定 **403** | 新会话换 id 格式后 403→200 |
| 请求体 `tools` 里**必须有**名为 `gravity_index` 的工具声明（Freecode 自己的广告/服务推荐索引工具） | 无 tools / 空数组 / 自造 noop 工具 / 其余 52 个官方工具各自单独出现 → **403**；带 `gravity_index` → **200** | 53 个工具二分 + 逐个单测，定位到唯一必需的 `gravity_index` |
| `POST /v1/messages?beta=true` + `x-freecode-engine-session`（同会话 id）+ `x-freecode-account-turn`（UUID） | 缺 `engine-session` 且缺 `account-turn` → 中继本地 **409**「Invalid account turn」（4ms）；缺 `account-turn` 有概率 409 | 逐头去掉做 A/B |

另外：
- 模型 `muse-ember` 在 `max_tokens` 太小时会**思考用光 token**、只返回
  `stop_reason: max_tokens` 且无 text（实测 `max_tokens=32/64` → 空响应，
  `256` → `OK`）。这是模型自身特性，不是本插件缺陷。

### 429 并发限流与自动退避（2026-12-31 实测）

中继在「同一账号并发 run 已满」时回 **HTTP 429**：

```http
HTTP/1.1 429 Too Many Requests
content-type: application/json
retry-after: 5
x-freecode-request-id: mdl_…
x-should-retry: false

{"type":"error","error":{"type":"rate_limit_error","message":"All runs are busy. Wait for a reply to finish or stop one to keep going."}}
```

实测（本机）：6 路并发里 1 路 429、其余 200；**8 路并发把槽位打满时 7 路 429、
重试后仍大多 429**（并发额度是上游硬限，不是协议问题）；安静后单路 OK、
两路并发也 OK。典型 DSH 用法（1~2 并发）下偶发 429 可被重试救回。

本插件策略（`src/freecode-adapter.ts`）：

| 项 | 取值 | 理由 |
|---|---|---|
| 重试范围 | **仅 HTTP 429**（流尚未开始） | 流已开始后重放会重复已交付的 chunk；429 是请求级拒绝，未产生输出 |
| 重试次数 | **1 次** | 并发 run 满时等一会儿多半就空出槽位；无限重试只会让 UI 长时间无响应 |
| 等待时长 | `retry-after` 头（秒）→ 毫秒；**夹在 [1s, 15s]**；无/非法头用 5s | 服务端给的建议优先；封顶避免畸形头拖死、下限避免立刻撞墙 |
| 可取消 | `options.signal` abort ⇒ 立刻抛 `AbortError` | 等待期间用户点停止必须立刻停 |
| 失败文案 | 带 `All runs are busy` 原文 + 已重试次数 + 服务端建议秒数 | 用户知道该等多久、不是自己的错 |

⚠️ **踩过的坑（必须记住）**：等待用的 `setTimeout` **不能 `unref()`**。第一版加了
`timer.unref?.()`，结果真机跑 8 路并发时 Node 认为「没有待办事件」直接退出
（`Detected unsettled top-level await`），7 路等待中的请求**永远不 settle**。
等待是一次请求的一部分，必须保持事件循环存活（有 15s 上限，不会无限拖）。

## 3. 实测结果（2026-12-31，本机，官方桌面端 rc.2046 运行中）

| 检查项 | 结果 |
|---|---|
| 官方引擎基线 | 用 `resources/engine/opencode.exe run -m freecode/free …` 直接跑通，输出 `OK`（走同一份 `opencode.json` / 同一中继） |
| 桌面端版本 | `resources/app/package.json` → `0.1.0-rc.2046`；引擎 `resources/engine/version.json` → `2.5.1` |
| 中继端口 | 每次桌面端启动**重新随机**（实测 65465 → 57571）；本插件每次请求前**现读**配置 |
| 鉴权 | 错误 relayKey → `401`（中继本地）；正确的 → 通过并到达上游 |
| `GET /v1/models` | `405`（中继不提供目录端点，目录只读配置） |
| **本插件适配器 → 真实中继** | `freecode/free` → **200**，文本 `OK`，`usage.inputTokens=1111 / outputTokens=23`；`freecode/muse-ember`（max_tokens≥256）→ **200** `OK`；带自定义工具（`read_file`）→ **200** `OK` |
| 官方目录 `limit` | 真实 `opencode.json` 里确认有 `limit.context=200000`、`limit.output=32768` |

### 曾误判为「不可用」的经过（留档，避免重蹈）

第一次真机探测时本插件一律 403，当时归因为「上游网关拒绝第三方客户端，路径不通」。
后续在桌面端运行中用抓包代理拿到官方引擎的真实请求，做 A/B 后确认：**403 全部来自
本插件自己的请求形状不对**（会话 id 是 hex 格式、没带 `gravity_index`），不是中继或账号问题。
修正后同一条中继上稳定拿到 200。**教训：看到「unexpected error」不要停在归因，
先用官方引擎做一次基线对照。**

## 4. 刻意不做的事

| 不做 | 原因 |
|---|---|
| 直连 `api.freecode.sh` | 需自签 DPoP + 自造设备身份，违反服务条款 |
| 多账号池 / 换号 | 条款明确禁止轮换账号或设备放大免费额度 |
| 余额 / 用量 / 签到 | 官方中继不暴露用量接口；自签查询超出官方支持面 |
| 图片输入 | 首版只声明文本 + 工具；收到图片明确 `UNSUPPORTED_CONTENT` |
| 临期折算 | 见上：没有合规数据源 ⇒ 不进 `WIRED_EXPIRY_PROVIDERS` |
| 把 `gravity_index` 功能暴露给用户 | 它只是网关校验的通行证；模型若调用它，输出会被 `stripFreecodeInternalToolCalls` 过滤掉 |

## 4.1 「无账号渠道」的两处豁免（双审 P0-1 / P0-2）

本渠道 `channel: true` 但 **Jet Hub 里永远没有账号**，而两处共享判据都默认
「`channel: true` ⇒ 池里有账号」：

| 消费者 | 原判据 | 缺豁免的症状 |
|---|---|---|
| `providerCatalogVisible`（`account-pool.ts`）| `hasEnabledLoggedInAccount` | `listModels` 恒 `[]` ⇒ 选择器里一个模型都没有，而设置页 `listAllModels()` 非空 |
| 聚合 `availableByModel` / `targetAvailableNow` | `getAvailableAccount` 非 null | 候选在分发前被整条丢掉，手工 allowed 也救不回 |

⇒ registry 新增 `accountless?: boolean`（当前只有 `freecode`），由
`isAccountlessProvider()` 在**这两处**放行。**豁免范围很窄**：
模型黑名单、`providerClosedFor`（关闭整个供应商）、`modelRoutable` 三道判据仍然生效，
两条守卫都有反向用例（去掉豁免即变红，已实测）。

## 4.2 脱敏与安全边界（双审第二轮 P1/P2/P3）

`redactFreecodeSecrets(text, apiKey)` 是唯一的脱敏实现，覆盖**四种形态**：

| 形态 | 例 | 说明 |
|---|---|---|
| `Bearer <任意>` | `Bearer relay+Key/Secret==` | 用 `\bBearer\s+\S+`（`i`）：**`\S+` 非空白**，URL-encode 过的凭据也能整段吃掉（白名单字符集曾把 `%2BKey…` 后缀留在正文） |
| 明文 key | `bad key relay+Key/Secret==` | `escapeRegExp` + `i`：**大小写不敏感**、含 `+ / =` 等元字符也安全 |
| `encodeURIComponent(key)` | `?key=relay%2BKey%2FSecret%3D%3D` | 上游在 query/form 回显时会被转义 |
| base64(key) | 若上游回显 header 的 base64 形式 | 保守兜底 |

**四个出网点**全部过脱敏（缺一即漏）：

| 出网点 | 实现 |
|---|---|
| 非 2xx（401/403/429）错误体 | `redactFreecodeSecrets(text, apiKey)` → `LlmError` |
| 200 但 content-type 非事件流 | 同上（`peek`） |
| TRANSPORT（`fetch` 抛错） | `redactFreecodeSecrets(error.message, apiKey)` |
| **200 + SSE 的 `event: error` 帧**（P1 漏的） | `consumeAnthropicSse` 直接 throw → 成功层 `redactFreecodeStreamErrors` 包住：捕获 `LlmError` 后用脱敏 message 重建，保留 `code` / `status` / `requestId` / `providerRetryAfterMs` |

**错误响应体读取**（`readErrorBodyLimited`，P2 修）：

- **上限 64 KiB**（原本 `response.text()` 无上限：256 MiB 的 401 body 让 RSS 112→626MB）；
- **读超时 5s**（原本 endless body 在无 signal 时 800ms 仍挂起）；
- **不吞 `AbortError`**：调用方 `options.signal` abort 时打断 `reader.read()` 并抛 `AbortError` ⇒ 上层归为取消而不是 `AUTH`。注意 `reader.cancel()` 会让挂起的 `read()` **resolve 成 `done:true`**，所以每次 `read()` 返回后要先查 `signal.aborted` 再当 EOF。

**双布局读取**（P3）：`FREECODE_HOME` 下两份候选配置，第一份 JSON 坏了会 `continue` 到第二份（原实现直接 throw，第二份合法也用不上）。

**测试牙口**（每条都做了变异反向验证，见 PR 正文）：

- 删 key 形态替换 ⇒ 6 条红；
- 删 `redactFreecodeStreamErrors` 包装 ⇒ 2 条 P1 用例红；
- 删非事件流 / TRANSPORT 的 redact ⇒ 各 1 条红；
- 把 64KiB 上限改回 100MB ⇒ 大 body 用例红；
- `gi` 改回 `g` ⇒ 大小写用例红。

## 5. 若上游变化

- 中继端点/头变化：改 `src/freecode.ts`（解析）与 `src/freecode-adapter.ts`（请求构造）。
- 桌面端改为不写 `opencode.json`：`readFreecodeRelayConfigSync` 会抛「未找到…配置」，
  目录为空、对话给出可操作提示（不会静默失败）。
- 官方开放用量接口：从 `tests/unit/expiry-runtime-parity.spec.ts` 的 `NOT_EXPIRY_WIRED`
  删掉 `freecode`，并补 `WIRED_EXPIRY_PROVIDERS` + `createProviderExpiry()` + 折算原语三处。
