# Freecode（`freecode`）— 只复用官方桌面端本地中继

> 本文记录 2026-12-31 对**本机官方桌面端 0.1.0-rc.2046** 的核对结论，以及本接入
> **刻意不做**什么。协议属于第一方客户端内部实现（非公开稳定 API），上游随时可能变化。
>
> ✅ **合规路线已由维护者 @iJetLi 于 2027-01-02 批准**（第三轮双审 P1 的待决项已裁决）：
  Jet Hub 的 provider 设置页已如实说明「复刻私有引擎线格式 + 每请求附带 `gravity_index`
  广告/推荐工具声明 + 模型调用被过滤（正文不受过滤）」。以下原始待决记录保留作背景。
>
> ⚠️ **原合规待决说明（第三轮双审 P1）**：真机 A/B 表明，中继只在请求**复刻官方
> OpenCode 引擎的私有线格式**时才放行 —— 包括 `x-opencode-client: cli` 等会话头，以及
> 在每个请求体里注入 Freecode 的广告/推荐工具 `gravity_index` 声明（见 §2）。这不是
> 「官方桌面端已经公开支持的第三方接入方式」，而是对官方私有引擎格式的复刻；是否接受
> 这条路线由维护者 @iJetLi 明确决定 —— **已批准（2027-01-02）**。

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
x-opencode-client: cli
x-opencode-session: <同一会话 id>
x-opencode-session-id: <同一会话 id>
x-session-id: <同一会话 id>
x-session-affinity: <同一会话 id>
body: Anthropic Messages（model 用 freecode/<id>；tools 必须含 gravity_index —— 纯聊天也注入）
```

> ⚠️ **这些请求头与 `gravity_index` 注入是对官方 OpenCode 引擎私有线格式的复刻**（来自
> 2026-12-31 官方引擎抓包 A/B，见 `freecode-live-evidence.md` §1），不是公开 API 契约。
> `gravity_index` 是 Freecode 的广告/服务推荐索引工具，描述里含 *mark sponsored links (ad)*
> 与 *show the exact click_url*。本插件为通过网关校验，在**每个**请求（包括纯聊天）的
> `tools` 末尾补上该声明，**不修改 system**；模型若调用它，其流式工具调用块会被
> `stripFreecodeInternalToolCalls` 过滤掉、不暴露给用户。**合规性已由维护者批准（2027-01-02）。**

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

{"type":"error","error":{"type":"rate_limit_error","message":"All runs are busy. Wait for a reply to finish or stop one to keep going."}}
```

> 注：是否带 `x-should-retry` 以当时响应为准；**若上游返回 `x-should-retry: false`，本插件
> 按服务端指令不重试**（第三轮双审 P2 要求）。表格里的「自动重试」只在服务端未禁止且属于
> 已知可重试的并发限流时发生。

实测（本机）：6 路并发里 1 路 429、其余 200；**8 路并发把槽位打满时 7 路 429、
重试后仍大多 429**（并发额度是上游硬限，不是协议问题）；安静后单路 OK、
两路并发也 OK。典型 DSH 用法（1~2 并发）下偶发 429 可被重试救回。

本插件策略（`src/freecode-adapter.ts`）：

| 项 | 取值 | 理由 |
|---|---|---|
| 重试范围 | **仅 HTTP 429**（流尚未开始），且服务端未返回 `x-should-retry: false`，且属已知可重试的并发限流（响应体含 `All runs are busy` 等）或显式 `x-should-retry: true` | 流已开始后重放会重复已交付的 chunk；额度耗尽/未知业务码重试只会放大；尊重服务端指令 |
| 重试次数 | **一次逻辑请求总共 1 次**（429 退避与 401 轮换共用同一预算） | 避免 429→401→再重试的叠加放大；无限重试只会让 UI 长时间无响应 |
| 等待时长 | `retry-after` 头（秒）→ 毫秒；缺失时回退 `x-ratelimit-reset`（相对秒或 epoch 秒）；**夹在 [1s, 15s]** 后叠加 0..500ms 抖动（上限 15.5s）；无/非法头用 5s | 服务端建议优先；封顶避免畸形头拖死；抖动错峰避免同时撞墙 |
| 共享冷却 | 同一适配器实例上并发请求共用 `rateLimitCooldownUntil`：后到的 429 至少等到冷却结束再叠加抖动 | 实测 5 路并发 429 时重试 spread 为 0ms（同刻醒来再撞墙） |
| 回合身份 | 同一逻辑请求的 `x-freecode-account-turn` / `x-freecode-engine-prompt` **只生成一次**，重试复用；body 逐字节相同 | 避免同一请求被上游计成多个 turn |
| 可取消 | `options.signal` abort ⇒ 立刻抛 `AbortError` | 等待期间用户点停止必须立刻停 |
| 失败文案 | 带服务端原因 + **实际**自动重试次数 + 实际等待秒数；建议值超过 15s 上限时注明「服务端建议 N 秒（超过单次 15 秒上限）」 | 文案必须与实际等待一致（实测 `retry-after: 600` 实际只等 15s，旧文案却写 600 秒） |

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
| **适配器级探针（2027-01-02 18:43 HKT）** | `pnpm test:e2e:freecode` → `freecode/free` HTTP **200**，文本 `OK`（chunkCount=5），`x-freecode-request-id: mdl_d3945557-d580-4d8f-b69e-bd3afb1ae351`，`x-freecode-trace-id: trc_37783fd0-9b7c-4081-bde7-de8363cd6cdd`（中继 `127.0.0.1:54236`；当时目录只列 `free`） |
| 官方目录 `limit` | 真实 `opencode.json` 里确认有 `limit.context=200000`、`limit.output=32768` |

> 原始 request-id / SSE 样本与证据局限见 `docs/agent-notes/freecode-live-evidence.md`。
> 当天早些时候桌面端未运行导致无法重跑；用户启动桌面端后，2027-01-02 18:43 HKT 的
> 适配器级探针一次通过，原始 `FREECODE_E2E` 输出已补进证据文档 §2。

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

### 插件内使用说明（设置页空态，2027-01-02 补）

Freecode 在 Jet Hub 里**永远没有账号**，设置页账号列表恒为空态。通用空态写的是
「点击『+ 新建账号』进行浏览器登录」，对 Freecode 完全不适用，因此插件内已给专属说明
（`plugin-src/client/jet-hub.js` 空态分支 + 点击「新建账号」后的提示）：

- 必须**在本机安装官方 Freecode 桌面端，并保持运行与已登录**；
- 不需要在 Jet Hub 添加账号或填写 API Key；
- 本插件只读取桌面端在 `127.0.0.1` 上的本地中继配置，不读取 `Cookie` / `session.json`；
- 桌面端和 Jet Hub 必须在同一台机器上，**不支持跨机器或远程直连**；
- 桌面端运行后，Freecode 模型会自动出现在模型选择器中；点击「新建账号」只显示说明，
  不调用 `account.create`，不产生幽灵账号卡。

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

## 4.2 脱敏与安全边界（双审第二/三轮 P1/P2/P3）

### 脱敏形态（`redactFreecodeSecrets(text, apiKey)`，唯一实现）

| 形态 | 例 | 说明 |
|---|---|---|
| 明文 key | `bad key relay+Key/Secret==` | `escapeRegExp` + `i`：大小写不敏感、元字符安全 |
| `Bearer <凭据>` | `Bearer relay+Key/Secret==` / `Bearer relay%2BKey…` | 只抹「像凭据」的 token（长度 ≥ 8、含数字/符号且含字母）；`Bearer token invalid`、`invalid Bearer credentials supplied` 不误伤（第三轮 P2） |
| JSON `\uXXXX` | `relay\u002BKey\u002FSecret\u003D\u003D` | 混合（只转义非字母数字）与全量 `\uXXXX` 两种形态，`i` 覆盖大小写 |
| URL-encode 与双重 URL-encode | `relay%2BKey%2F…` / `relay%252BKey…` | `encodeURIComponent(key)` 一次与两次 |
| base64 / base64url（有/无 padding） | `cmVsYXkta2V5LXNlY3JldA==` / `cmVsYXkta2V5LXNlY3JldA` | 第三轮 P1 点名的缺口；四种表示都替换 |
| 被空白/换行/制表符拆开的 key | `relay-key\n-secret` / `relay\t-key-secret` | 在 key 字符之间允许 `\s` 或字面 `\n` `\t`（key 长度 ≥ 4 才启用） |

**关键顺序：先解析、后脱敏（第三轮 P1）**。非 2xx 与 200-非事件流都按下面两步做：

```ts
const detail = redactFreecodeSecrets(
  freecodeRelayErrorDetail(redactFreecodeSecrets(text, apiKey)), // 解析前：兜住非 JSON 截断碎片
  apiKey,                                                          // 解析后：兜住 \uXXXX 还原出的明文
)
```

只对未解析原文做替换时，`relay\u002BKey…` 不命中；`freecodeRelayErrorDetail` 的 `JSON.parse`
把它还原成明文 key 后进 `LlmError.message`（401 / 403 / 200-非事件流三条路径都复现）。
测试用「把字母 `r` 也写成 `\u0072`」的混合转义样本，锁死「必须解析后再脱敏」。

### 错误重建保留字段（第三轮 P2）

`redactFreecodeStreamErrors` 在流消费外层兜住 `event: error` 帧抛出的错误：

- **`LlmError`**：重建时保留 `code` / `status` / `providerRetryAfterMs` / `requestId` /
  `offloadImages` / `cause`（递归脱敏后的副本）/ 原 `stack`（栈首行含明文，整串脱敏后赋回，
  帧不丢）；
- **非 `LlmError`**：保留 `name` / `code` / 其它自有字符串属性 / `stack`，**不把原错误挂成
  `cause`**（旧实现 `new Error(redacted, { cause: error })` 让明文 key 经宿主 `errorChain`
  回流）；`AbortError` 的 `name` 保持 `AbortError`，`isAbortLike` 不失效。

### 错误响应体读取（`readErrorBodyLimited`，第二轮 P2 + 第三轮 P3）

- **读取预算 1 MiB**（达到即停止并 fire-and-forget 取消剩余流）；
- **保留头尾各 32 KiB（共 64 KiB）**：body 超过 64KiB 时不再只留开头（旧实现把位于
  64KiB 之后的 `{"error":{"message":…}}` 整个丢掉）；
- **硬超时 5s**：`reader.read()` 与超时/取消通过 `Promise.race` 竞争；`finally` 里**不
  `await`** `reader.cancel()`（cancel 永不 resolve 时，旧实现 5s→无上限）；
- **不吞 `AbortError`**：`options.signal` abort 时抛 `AbortError` ⇒ 上层归取消而非 `AUTH`。
  注意 `reader.cancel()` 会让挂起的 `read()` resolve 成 `done:true`，所以 read 返回后先查
  `signal.aborted` 再当 EOF。

### 双布局读取（第二轮 P3）

`FREECODE_HOME` 下两份候选配置，第一份 JSON 坏了会 `continue` 到第二份；两份都坏才抛错。

### 测试牙口（第三轮：逐条变异反向验证）

| 变异 | 变红用例 |
|---|---|
| 去掉「解析后」那一次脱敏 | JSON 转义回显 401/403/200-非事件流 三路径用例 |
| 去掉 base64/base64url 形态 | 脱敏形态用例 |
| 429 忽略 `x-should-retry: false` | x-should-retry:false 不重试 + 非并发限流分类 |
| 401 轮换改用独立计数器（不再共享预算） | 共享重试预算两条 |
| 任意 429 都重试 | 非并发限流 429 不重试 |
| 去掉抖动 / 去掉共享冷却 | 抖动用例 / 共享冷却用例 |
| 5s 改 24h | 硬超时用例 |
| 去掉尾部保留 | 64KiB 尾部 message 提取两条 |
| 重建丢 `offloadImages` / 重置 stack | LlmError 重建字段用例 |
| 非 LlmError 挂回原 cause | 非 LlmError 脱敏用例 |
| `Bearer \S+` 回退 | Bearer 误伤用例 |
| 去掉 `x-ratelimit-reset` 回退 | reset 兜底用例 |
| 每次重试换新的 account-turn | 重试复用回合身份用例 |

恢复后 `freecode.spec.ts` **62 passed**（42 → 62，本轮 +20）。

## 5. 若上游变化

- 中继端点/头变化：改 `src/freecode.ts`（解析）与 `src/freecode-adapter.ts`（请求构造）。
- 复跑真机证据：官方桌面端启动并登录后执行 `pnpm test:e2e:freecode`
  （闸门 `DSH_FREECODE_E2E=1` + `DSH_FREECODE_E2E_CONFIRM=yes`，默认 skip、零网络），
  把输出的 `FREECODE_E2E {...}` 一行补进 `freecode-live-evidence.md` §2。
- 桌面端改为不写 `opencode.json`：`readFreecodeRelayConfigSync` 会抛「未找到…配置」，
  目录为空、对话给出可操作提示（不会静默失败）。
- 官方开放用量接口：从 `tests/unit/expiry-runtime-parity.spec.ts` 的 `NOT_EXPIRY_WIRED`
  删掉 `freecode`，并补 `WIRED_EXPIRY_PROVIDERS` + `createProviderExpiry()` + 折算原语三处。
