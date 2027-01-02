# TeleAgent（`teleagent`，天翼 AI / 星辰超级智能体）接入笔记

> 2026-12 接入本 fork。协议事实来自旧连接器 `dsh-connect-teleagent` 1.2.6（MIT）的
> `product.js` / `sign.js` / `callback.js` / `service.js` / `adapter.js`，并在本机
> 用真实账号对业务接口做了只读复核（user_info / 余额 / 签到状态）。实现位于：
>
> - `src/teleagent-product.ts` — 产品常量、静态九档模型快照
> - `src/teleagent-sign.ts` — v1 两轮 HMAC-SHA256 签名与请求头
> - `src/teleagent.ts` — 凭据解析、粘贴输入解析、业务接口与 user_info
> - `src/teleagent-credits.ts` — 余额、签到状态、领取
> - `src/teleagent-adapter.ts` — `LlmAdapter`（SSE、换号）
> - `plugin-src/client/teleagent-token-modal.js` — 登录弹窗

## 1. 能力一览

| 能力 | 状态 | 说明 |
|---|---|---|
| 登录 / 导入 | ✅ | 导入本机旧连接器 `TELEAGENT_ACCESS_TOKEN`，或粘贴 token / `teleai-cowork://auth?token=…` / 旧凭据 JSON |
| 模型对话 | ✅ | 静态九档快照：`chat-pro`（智能 · x0.3）、`chat-flagship`（旗舰 · x1.0）、`chat-flash`（极速 · x0.1）、`xing4.1-preview`（免费）、`qwen4-max`（x1.7）、`kimi-k3.1-pro-a`（x2.3）、`deepseek-v4.1-flash-1214-53zmyk`（x0.4）、`chat-lite`（经典轻量 Lite · x0.5）、`chat-nano`（经典极简 Nano · x0.1）；上下文 100K / 400K / 1M 三档，输出上限 16K / 64K / 128K |
| 工具调用 | ✅ | OpenAI Chat Completions `tools`（`type:'function'`）原样透传 |
| 图片输入 | ❌（**保守声明**） | 官方 `model-options` 快照里 `qwen4-max`、`kimi-k3.1-pro-a`、`deepseek-v4.1-flash-1214-53zmyk` 三档的 `capabilities.input.image = true` ⇒ **官方支持图片**；但本插件首版**尚未对接天翼多模态图片上传协议**（上传端点 / 附件 id / 鉴权均未实测）⇒ 九档**一律保守声明** `inputModalities: ['text']`，适配器检测到图片块（DSH 附件块与 `image_url` / `input_image` / `image` 内联块）直接抛 `UNSUPPORTED_CONTENT`，**不静默丢弃**。⚠️ 这**不是**断言官方不支持图片，而是「未核验 ⇒ 不放行」；后续单独核验上传协议后再按档放开 |
| 思考档位 | ❌ | 九档均无 reasoning 声明；`PROVIDERS_WITHOUT_REASONING` 已登记 `teleagent`。⚠️ 已知风险：2026-12 实测 9 档中 **7 档**的响应带 `reasoning_content`，**尚未逐档核验**是否可配置 ⇒ 本次仍**保持**在名单里、**保持** `inputModalities: ['text']`，待后续单独核验后再决定是否放开 |
| 余额 | ✅ | `current_points_balance`（字符串）+ `plan_display_name` 套餐显示 |
| 每日签到 / 领取 | ✅ | 每账号每日 100 积分；默认参与 Jet Hub 自动签到 |
| 刷新 token | ❌ | 上游无 refresh 端点；JWT 约 30 天，过期只能重新导入或粘贴新 token |
| 聚合轮换 | ✅ | 已接 `AGGREGATE_CHANNELS` + `WIRED_EXPIRY_PROVIDERS` + `createProviderExpiry()`；无逐包到期 ⇒ 有余额即 `NEVER` |

`provider-registry.ts` 的 `credits: { balance: true, dailyCheckin: true }`、`rateLimit: false`、
`channel: true`，不写 `settingsNamespace`（新渠道不进 ≤0.1.6 老契约 20 家清单）。

## 2. 端点

根地址：`https://agent.teleai.com.cn/superCowork/sapi`

| 路径 | 方法 | 用途 |
|---|---|---|
| `/cowork/user_info` | GET | 校验登录态，返回 `accountId` / `nickname` 等 |
| `/user/portal/companyStore/userCenter` | GET | 余额：`data.current_points_balance`（字符串小数）、`data.plan_display_name` |
| `/user/portal/companyStore/v2/checkDayTask` | GET | 签到面板：`data.daily_task.{claimed_today,daily_claimable_points,total_claim_days,total_claimed_points,button_text,visible}`、`data.activity.activity_title` |
| `/user/portal/companyStore/checkTask?type=daily_login` | GET | 领取每日签到积分（**GET 不是 POST**） |
| `/api/v1/chat/completions` | POST | 推理（SSE），需 v1 签名 |
| `/api/v1/model-options?language=zh-CN` | GET | 动态模型目录快照（`display_name` / `points_multiplier` / `context_limit` / `category`） |

业务接口只需 `X-Token`，**不需要签名**。

### 2.1 `model-options` 快照（2026-12-24）

`GET /superCowork/sapi/api/v1/model-options?language=zh-CN` 的脱敏响应保存在
[`tests/fixtures/teleagent/model-options-zh-cn.json`](../../tests/fixtures/teleagent/model-options-zh-cn.json)，
版本为 `a141eff125578414f7295a80d80f84f42c2bee5bcf478bb06effd5593f2f37d4`。
运行时使用 `src/teleagent-product.ts` 的静态九档表。离线单测逐档核对快照中七个模型的名称、倍率和已声明的上限。

**离线快照覆盖范围（如实登记）**：快照只含**现役 7 档**（`chat-pro` / `chat-flagship` /
`chat-flash` / `xing4.1-preview` / `qwen4-max` / `kimi-k3.1-pro-a` /
`deepseek-v4.1-flash-1214-53zmyk`），其中**4 档有非 `null` 上限**（`xing4.1-preview` /
`qwen4-max` / `kimi-k3.1-pro-a` / `deepseek-v4.1-flash-1214-53zmyk`）、**3 档 `preset`
的 `context_limit` 为 `null`**（`chat-pro` / `chat-flagship` / `chat-flash`，表中
400K / 65536 来自桌面端实测）。`chat-lite` / `chat-nano` **不在快照里** ⇒ 它们是
**额外保留的兼容档**（老用户 id 兼容），其 100K / 16384 来自实测而非官方快照。

- 运行 `pnpm test:e2e:teleagent` 可开启 `DSH_TELEAGENT_E2E=1`，只读复核当前目录，零计费。
  直接运行测试且未设闸门时默认跳过。探针优先读取 `DSH_TELEAGENT_CREDENTIAL_JSON`，否则读取本机 `.credentials.yaml`。
- 目录接口使用独立安全头，包括 `X-Timestamp`、`X-Nonce` 和 `X-SuperAgent-Device-Id`（A 大写）。
  签名路径包含查询串，探针默认使用应用版本 `3.0.1`，可通过 `DSH_TELEAGENT_PROBE_APP_VERSION` 覆盖。
- 三个 `preset` 档的 `context_limit` 均为 `null`，表中 400K / 65536 来自桌面端实测。
  `xing4.1-preview` 的 `points_multiplier` 为空字符串，静态表按 0 处理。`chat-lite` 和 `chat-nano` 为额外保留的兼容档。
- ⚠️ **图片能力声明口径（官方支持 ≠ 本插件已对接）**：快照里 `qwen4-max`、
  `kimi-k3.1-pro-a`、`deepseek-v4.1-flash-1214-53zmyk` 三档的
  `capabilities.input.image = true` ⇒ **官方支持图片输入**；其余四档为 `false`。
  但本插件首版**尚未对接天翼多模态图片上传协议**（上传端点、附件 id 形态、鉴权方式
  均未实测）⇒ 九档**一律保守声明** `inputModalities: ['text']`，适配器见到任何图片块
  就抛 `UNSUPPORTED_CONTENT`（**不静默丢弃**，也不把图片原样发给纯文本模型）。
  ⇒ 这是「未核验 ⇒ 不放行」的**保守口径**，**不是**「官方不支持图片」的断言；
  后续单独核验上传协议后再**按档**放开。

| `model` | 裸名（`name`） | 展示名（`formatTeleagentModelName`） | 来源 / 分类 | `rate`（倍率） | `contextWindow` / `maxTokens` |
|---|---|---|---|---|---|
| `chat-pro` | `智能` | `智能 · x0.3` | `model-options`（智能） | 0.3 | 400000 / 65536 |
| `chat-flagship` | `旗舰` | `旗舰 · x1.0` | `model-options`（旗舰） | 1.0 | 400000 / 65536 |
| `chat-flash` | `极速` | `极速 · x0.1` | `model-options`（极速） | 0.1 | 400000 / 65536 |
| `xing4.1-preview` | `Xing4.1-Preview` | `Xing4.1-Preview · 免费` | `model-options`（前沿） | 0 | 1024000 / 128000 |
| `qwen4-max` | `Qwen4-Max` | `Qwen4-Max · x1.7` | `model-options`（前沿） | 1.7 | 1000000 / 65536 |
| `kimi-k3.1-pro-a` | `Kimi K3.1 Pro` | `Kimi K3.1 Pro · x2.3` | `model-options`（前沿） | 2.3 | 1000000 / 65536 |
| `deepseek-v4.1-flash-1214-53zmyk` | `DeepSeek V4.1 Flash 1214` | `DeepSeek V4.1 Flash 1214 · x0.4` | `model-options`（前沿） | 0.4 | 1000000 / 65536 |
| `chat-lite` | `经典轻量 (Lite)` | `经典轻量 (Lite) · x0.5` | 保留兼容档（已实测 200） | 0.5 | 100000 / 16384 |
| `chat-nano` | `经典极简 (Nano)` | `经典极简 (Nano) · x0.1` | 保留兼容档（已实测 200） | 0.1 | 100000 / 16384 |

⚠️ **`chat-pro` 的语义重映射**（base `1ba0f5ed` → 当前官方目录）：

| 时点 | `chat-pro` | 旗舰档 | 上下文 / 输出 |
|---|---|---|---|
| 旧版（base `1ba0f5ed`） | 旗舰 | `chat-pro` 本体 | 100K / 16384 |
| 当前官方目录 | **智能 · x0.3** | `chat-flagship`（旗舰 · x1.0） | 400K / 65536 |

⇒ 旧版三档（`chat-nano` / `chat-lite` / `chat-pro`）在当前官方目录里已被
`chat-flash`（极速）/ `chat-pro`（智能）/ `chat-flagship`（旗舰）覆盖；
为兼容老用户，`chat-lite` / `chat-nano` 两个 id **保留**为「兼容档」并**改名区分**
（`经典轻量 (Lite)` / `经典极简 (Nano)`，倍率 x0.5 / x0.1），而 `chat-pro` 这个 id
**保留但语义随官方改写**（旗舰 → 智能），不再是旧语义。

多个账号取到相同的 `deepseek-v4.1-flash-1214-53zmyk`，可对照公开仓库的
[协议记录](https://github.com/silverwolf-lv9999/magpie-teleagent-login/blob/25ba46a7cfa8f233e707ce1a67fde1754506a84f/docs/PROTOCOL.md)
与[模型表](https://github.com/silverwolf-lv9999/magpie-teleagent-login/blob/25ba46a7cfa8f233e707ce1a67fde1754506a84f/lib/models.mjs)
交叉验证该跨账号固定 ID。

## 3. v1 签名（`teleagent-sign.ts`）

```
K        = X-Token 第三段（JWT signature）
m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
sig1     = hex(HMAC-SHA256(K, m1))
bodyHash = hex(SHA256(实际发送的请求体字节))
m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce, appVersion, bodyHash].join("\n")
sig2     = hex(HMAC-SHA256(sig1, m2))   → X-Superagent-Signature
```

- `signPath = /superCowork/sapi/api/v1/chat/completions`（含前缀）；
- 时间戳是**秒**，毫秒会 40103；nonce 是带连字符 UUID，m1/m2/头共用；
- 请求体**只序列化一次**：同一个字符串既用于 body hash 也用于实际发送；
- 头：`X-Superagent-Sign-Version: v1`、`X-Token`、`X-App-Version: 2.5.0`、
  `Authorization: Bearer <渠道内置 API Key>`、`X-Teleai-Client-Type: desktop`、
  `X-Teleai-Run-Unit-Type: agent_loop`、`X-Route-Target: ops-gateway`、`User-Agent: super-agent/1.0`；
- 有 `device_id` / `install_id` 时带 `X-Superagent-Device-Id` / `X-Superagent-Install-Id`；
- 固定向量测试见 `tests/unit/teleagent.spec.ts`（签名值逐字节锁定）。

## 4. 凭据、导入与账号池

凭据形状（每个账号一个 ref `TELEAGENT_ACCOUNT_*`，JSON）：

```json
{
  "access_token": "<tenant>:<jwt>",
  "install_id": "<uuid>",
  "device_id": "<12 hex>",
  "account_id": "<稳定账号 id>",
  "nickname": "…",
  "expires_at": 1801014513000
}
```

- 解析兼容旧连接器的 `{ token, device_id, install_id, account_id, nickname, expires_at }`；
- 旧连接器把设备 id 存在顶层 ref `TELEAGENT_DEVICE_ID` / `TELEAGENT_INSTALL_ID`；
  本实现导入时优先沿用（稳定设备指纹），缺失才生成（install = UUID，device = 12 hex）；
- **设备 id 一经生成不更换**，否则云网关签名/风控指纹变化会 40103/40104；
- `expires_at` 缺失时从 JWT `exp`（秒）推导为毫秒。

`account.create { provider:'teleagent' }` 两条路：

1. `mode: 'import-existing'`：**只读**旧 `TELEAGENT_ACCESS_TOKEN`（不改写、不删除，
   保留回滚到旧连接器的能力）；缺凭据 / 格式无法识别给可读错误，不建账号；
2. `mode: 'token'`：`parseTeleagentInput` 解析裸 token / `<tenant>:<jwt>` /
   `teleai-cowork://auth?token=…` / `window.location.href = "…"` 包裹（含 `\/` 转义斜杠）/
   URL 编码 / 旧凭据 JSON。**粘贴授权 `code` 时明确报“不是 token”**并给出从浏览器
   Network 面板 `cowork/auth?code=…` 的 `Location` 响应头或换 token 响应体复制的指引
   （`TELEAGENT_CODE_ONLY_GUIDE`）；
3. 两条路都先调 `cowork/user_info` 校验；失败（含 HTTP 401/403）不建账号，并提示重新登录；
4. 通过后按稳定 `account_id` 判重：同一账号再次导入**更新原卡片与原 ref**，不新建重复卡；
5. 先 `pool.addAccount` 再写新 ref 凭据；写入失败时撤回刚建的卡（避免幽灵卡）；
6. 不支持其他 `mode`，返回明确中文错误（不静默走通用登录流程）。

没有 `XxxAuth` 服务与 `account.refresh` 续期（`authOf` 查不到时返回“Provider teleagent
不支持续期（它的凭据不是可续期类型）”）。`TELEAGENT` 已登记 `jet-hub-store.ts` 的
`REF_PREFIX_TO_PROVIDER`，`state.json` 丢失时也能从凭据 ref 恢复账号。

## 5. 余额与签到

- 余额：`fetchTeleagentBalanceDetailed`，`data.current_points_balance` 可能是字符串
  （如 `"6200"`）；缺失或非数字时回 `balance: null` + 原因，**绝不写成 0**。
  `packages: []`、`expiredTotal: 0`；`plan_display_name` 放入 `extra.accountTier`。
- 签到状态：`fetchTeleagentCheckinStatus` 把 `daily_task` 映射为 `CheckinStatus`：
  `claimed_today → todayCheckedIn`、`daily_claimable_points → dailyCredit`、
  `total_claim_days → streakDays`、`total_claimed_points → totalCredits`、
  `visible → active`、`activity.activity_title → activityName`。
- 领取：`claimTeleagentDaily` **先查状态**（今日已领直接回 `already-claimed`，不再打领取接口；
  无活动回 `inactive`）→ `GET checkTask?type=daily_login` → 重新查状态确认。
  领取接口成功但状态仍未变已领 ⇒ `failed`（不虚报成功）；领取成功但回查失败 ⇒ 按已领返回
  （不诱导重复点击）。`provider-credits.ts` 的 `precheckStatus: false` 是因为 `claim`
  自带预检，不是没有状态端点。
- 自动签到：registry 的 `dailyCheckin: true` 且未设 `autoCheckinExcluded` ⇒ 自动纳入
  `auto-checkin.ts` / `listProviderIds()`，无需额外定时器。

## 6. 适配器行为

- 静态目录**九档快照**（网关的动态目录端点是 `model-options`，但本插件用**编译期静态
  快照**而非拉远端）；走共享 `createModelCatalog`：
  `loadCatalog` 在 `slots()` 为空时返回 `[]`（无账号隐藏整家），`syncCatalog` 返回静态全量
  （`listAllModels` 必须同步且冷缓存非空）。已知九档声明 `inputModalities: ['text']`、
  `contextWindow` 100000 / 400000 / 1000000 / 1024000、`maxTokens` 16384 / 65536 / 128000；
  未知 id 不声明模态/上下文/思考档位。
- ⚠️ **图片输入：官方支持 ≠ 本插件已对接**。官方 `model-options` 快照里
  `qwen4-max`、`kimi-k3.1-pro-a`、`deepseek-v4.1-flash-1214-53zmyk` 三档的
  `capabilities.input.image = true`（其余四档为 `false`）⇒ **官方这三档支持图片输入**。
  但本插件首版**尚未对接天翼多模态图片上传协议**（上传端点、附件 id 形态、鉴权方式
  均未实测）⇒ 九档**一律保守声明** `inputModalities: ['text']`；`streamVia` 检测到
  任何图片块（DSH 附件块 `{type:'image', attachment:{attachmentId}}` 与内联
  `image_url` / `input_image` / `image` 块）就抛 `UNSUPPORTED_CONTENT`
  ——**不静默丢弃**，也**不把图片原样发给纯文本模型**，且**不发任何请求**。
  ⇒ 这是「未核验 ⇒ 不放行」的**保守口径**，**不是**断言官方不支持图片；
  后续单独核验上传协议后再**按档**放开（而不是整体放开）。
- ⚠️ **`chat-pro` 的语义已重映射**：旧版（base `1ba0f5ed`）它是「旗舰 100K/16384」，
  现按官方目录它是「**智能 · x0.3 400K/65536**」；旗舰档改由 `chat-flagship`
  （旗舰 · x1.0）承载，`chat-flash`（极速 · x0.1）为第三档。
- ⚠️ `deepseek-v4.1-flash-1214-53zmyk` 为**跨账号固定模型 ID**（已在真实账号及公开实测目录
  **交叉验证**，**不是**每账号随机串）。
- 展示名末尾的倍率 `· x{n}` / `· 免费` 与 `priceFactorFromName()` **对齐**（同一套正则口径），
  因而**参与聚合的候选排序 / auto 排序**（倍率升序 = 同档里挑便宜的）；凭据依据即上文
  `model-options` 快照与 **10/10 真机 HTTP 200 实测**。
- **旧三档全关的一次性迁移**。载入时，若 `LEGACY_TELEAGENT_MODEL_IDS` 中的 `chat-nano`、`chat-lite`、
  `chat-pro` 都已逐条关闭，新增六档均无显式记录，且供应商未整体关闭、尚无迁移标记，
  账号池会关闭九档和供应商，写入 `teleagentCatalogMigrated: true`。只关一档或两档的用户保留原选择。
  在设置页单独打开任一档即可清除供应商整体关闭状态。升级后主动修改模型或供应商开关也会写入标记，
  因此重启后不会再次迁移，用户可以只关闭旧三档并保留新增六档。
- 槽制（接线层 `index.ts` 从账号池解析 `parseTeleagentCredential`，过滤停用、策略封禁、
  模型级限流窗口）；适配器按序换号重试。
- 分类动作：
  - 取消（`isAbortLike`）→ 直接抛；
  - 已交付任何 chunk → 直接抛，**不重放**；
  - HTTP 400 / 404 / 422 → 换号无益，直接抛；
  - 其他（401/403 签名或风控、402 额度、429/5xx、网络失败）→ 试下一个账号，全部失败抛最后一次错误；
  - **不写 `modelRateLimits`**（registry `rateLimit: false`，无 probe / 重测重置按钮）。
- 错误映射：HTTP 402 → `QUOTA_EXCEEDED`；其余走 `httpErrorCode`；报文命中 40103/40104
  （签名）、40105（疑似攻击风控）、40109（封禁）追加可读提示。
- `content-type` 闸门只接受 `text/event-stream` / `text/plain` / 空；其他（如 200 + HTML 风控页）
  读出原文并抛 `SERVER`。
- 凭据过期（`expires_at` 或 JWT `exp` ≤ now）在发请求前抛 `AUTH`，可换下一个号。

## 7. 接线点与守卫

- `provider-registry.ts`：插在 `qwenworkintl` 之后、`marvis` 之前（保持“marvis 紧邻 magicrew”等声明序断言）；
- `provider-credits.ts`：`teleagent` 条目（`fetchBalanceDetailed` / `fetchStatus` / `claim` / `precheckStatus: false`）；
- `index.ts`：`registerTeleagentLlm` 适配器、`modelAdapters.teleagent`、无 auth 的 runtime 注册（credits + expiry）；
- `jet-hub-rpc.ts`：`account.create` 的 TeleAgent 分支 + `findTeleagentAccountByAccountId`；
- `jet-hub-store.ts`：`['TELEAGENT', 'teleagent']` 恢复前缀；
- `aggregate-adapter.ts` / `aggregate-expiry.ts` / `provider-expiry.ts`：聚合目录 + 临期折算三处同改；
- 客户端：`teleagent-token-modal.js`、`jet-hub.js`（独立 `teleagentModal` 状态、createAccount 早退、两个处理器、渲染）、
  `provider-icons.js`（手绘占位 SVG）、`jet-hub-styles.js` 的 `.teleagent` 图标底色、`AGG_WIRED_CHANNEL_IDS`；
- 守卫同步更新：provider 计数 39→40 / channel 38→39、`AUTH_EXEMPT` 加 `teleagent`、
  `PROBE_ONLY_NO_AUTH`、`WRITE_SITE_FILES`（登记为空）、`BALANCE_PATH_OF`、`fetchStatus` 清单、
  `EXPECTED_WIRED`、`CACHED_BALANCE_PROVIDERS`、`MODEL_CASES`、`OMIT_UNKNOWN_MODALITIES`、
  `PROVIDERS_WITHOUT_REASONING`、`credits-capabilities` 的 `rateLimit:false` 名单等。

## 8. 已知限制 / 注意

- **与旧连接器同 provider id `teleagent`**：两者不能同时启用；安装本插件后需停用/卸载
  `dsh-connect-teleagent`。旧连接器的 `TELEAGENT_ACCESS_TOKEN` 不会被本插件读写删除（只读导入）。
- 没有 refresh 端点：JWT 到期后余额/签到会报 401，需回面板「新建账号」重新导入或粘贴新 token。
- 上游余额只有单一总数，没有逐包到期时间 ⇒ 聚合折算按“有余额即长期、烧光即不可用”处理
  （与 marvis / deveco 同格，烧光时会失败一次再换号，用户已接受该口径）。
- 额度单位为积分；续期/临期折算没有更细的信息，不臆造到期日。
- 自动签到依赖 Jet Hub 自动签到调度（默认开启），具体开关与其他渠道同一处。

## 9. 验收记录（2026-12）

- 旧连接器登录态：`TELEAGENT_ACCESS_TOKEN` / `TELEAGENT_DEVICE_ID` / `TELEAGENT_INSTALL_ID` 存在，
  `user_info` 返回有效账号；
- 余额接口返回 `current_points_balance: "6200"`、`plan_display_name: "免费版"`；
- 签到状态接口返回 `claimed_today: true`、`daily_claimable_points: 100`、
  `total_claim_days: 2`、`total_claimed_points: 200`、`button_text: "今日已领"`、
  `activity.activity_title: "邀请共享积分礼"`；
- **2026-12-31 九档串行实测（脱敏）**。并发为 1，间隔 3 秒，九档各一次非流式请求，另测一次
  `xing4.1-preview` 流式请求，共 **10/10 HTTP 200**，未触发风控。SSE 收到 6 帧，含完整的 `[DONE]`。
  - 返回 `reasoning_content` 的 7 档为 `xing4.1-preview`、`chat-pro`、`chat-flash`、`qwen4-max`、
    `kimi-k3.1-pro-a`、`deepseek-v4.1-flash-1214-53zmyk`、`chat-nano`。
  - 短提示下 `chat-flagship` 和 `chat-lite` 两档未返回该字段。此次未验证思考档位是否可配置。
  - 四个前沿模型分别自报 Xing、Qwen、Kimi、DeepSeek，与所选底座一致，未观察到静默回落。
- 领取动作因当日已领：`claimTeleagentDaily` 只查一次状态即回 `already-claimed`，不会重复调用领取接口；
- 部署后验证项：Jet Hub TeleAgent 面板「导入本机已有登录」→ 余额 6200、今日已领、九档模型可对话、自动签到状态正常。

## 10. 流量防护与风控熔断（teleagent-traffic-guard.ts）

- **官方并发上限**：优先读取既有 `userCenter` 响应里的 `max_concurrent_tasks` / `maxConcurrentTasks`（仅接受纯十进制正整数 `1..100`）；缺失或非法时按 `plan_display_name` 映射（高级版 `10`、标准版 `7`、基础版 `5`、体验版/免费版 `3`），默认兜底 `3`。缓存上限 `256` 条，超限淘汰最早键；零额外 HTTP 请求。
- **统一归桶键**：`teleagentGuardKeyOf()` 优先使用 `account_id` / JWT 身份键，缺失时才回退 `slot.id`，避免同一账号两条池条目拿到双倍并发。
- 默认用单调时钟 `performance.now()`，同账号请求按 `500ms` 错峰。下一次发包时间取决于上次实际发包时间和当前活跃预约。并发等待者各自撤销预约，取消顺序不会累积额外延迟。拿到槽位后才生成签名时间戳。
- 首轮遇到满并发的账号立即尝试下一个。只有全部槽都忙时才排队，单槽满时默认最多等约 `2s`。每次释放按 FIFO 唤醒一个等待者，抢占失败可在同一截止时间前重试仍忙的槽。发生风控或封禁时唤醒该账号的所有等待者，让它们立即复查。
- 非 2xx 与 2xx 都检查风控。显式 JSON 等非流响应直接检查原文。对 SSE、纯文本和未标明类型的响应，逐行预检 `data:` 帧并透传字节。若实际返回普通文本或 JSON，最多缓存 `16 KiB`，流结束时补检无换行的尾行。
- 结构化 JSON 最多递归到第 8 层，识别嵌套对象和数组中的错误文案、`code`、`errCode`、`err_code`、`subCode`、`sub_code` 及 `codes` 数组。跳过 `choices`、`messages`、`delta` 和 `usage`，避免把聊天正文当作错误。非 JSON 文本按带数字右边界的错误码或文案匹配，跳过 HTML 错误页。
- `40105` 触发账号冷却，10 分钟内直接返回 `RATE_LIMIT`。到期只允许一次半开试探。只有完整消费有效内容且未收到错误结束标记，才调用 `markSuccess()` 闭合。空流、仅 `[DONE]`、流读取失败或再次命中风控会重新冷却，取消不会标记成功。
- `40109` 仅在当前 guard 的内存 `Set` 中保存已封凭据的 SHA-256 指纹，最多 256 项，超限淘汰最早记录。换新凭据可用，换回旧凭据或用不同账号标识复用已封凭据仍会直接返回 `PERMISSION_DENIED`。不写账号池。