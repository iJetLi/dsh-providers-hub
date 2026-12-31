# TeleAgent（`teleagent`，天翼 AI / 星辰超级智能体）接入笔记

> 2026-12 接入本 fork。协议事实来自旧连接器 `dsh-connect-teleagent` 1.2.6（MIT）的
> `product.js` / `sign.js` / `callback.js` / `service.js` / `adapter.js`，并在本机
> 用真实账号对业务接口做了只读复核（user_info / 余额 / 签到状态）。实现位于：
>
> - `src/teleagent-product.ts` — 产品常量、静态三档模型
> - `src/teleagent-sign.ts` — v1 两轮 HMAC-SHA256 签名与请求头
> - `src/teleagent.ts` — 凭据解析、粘贴输入解析、业务接口与 user_info
> - `src/teleagent-credits.ts` — 余额、签到状态、领取
> - `src/teleagent-adapter.ts` — `LlmAdapter`（SSE、换号）
> - `plugin-src/client/teleagent-token-modal.js` — 登录弹窗

## 1. 能力一览

| 能力 | 状态 | 说明 |
|---|---|---|
| 登录 / 导入 | ✅ | 导入本机旧连接器 `TELEAGENT_ACCESS_TOKEN`，或粘贴 token / `teleai-cowork://auth?token=…` / 旧凭据 JSON |
| 模型对话 | ✅ | 静态三档 `chat-nano`（轻量）/ `chat-lite`（智能）/ `chat-pro`（旗舰），共享 100K 上下文、16384 输出 |
| 工具调用 | ✅ | OpenAI Chat Completions `tools`（`type:'function'`）原样透传 |
| 图片输入 | ❌ | 模型仅文本 + 工具；适配器检测到图片直接抛 `UNSUPPORTED_CONTENT`，**不静默丢弃** |
| 思考档位 | ❌ | 三档均无 reasoning；`PROVIDERS_WITHOUT_REASONING` 已登记 `teleagent` |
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

业务接口只需 `X-Token`，**不需要签名**。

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

- 静态目录三档（网关**无**模型列表端点）；走共享 `createModelCatalog`：
  `loadCatalog` 在 `slots()` 为空时返回 `[]`（无账号隐藏整家），`syncCatalog` 返回静态全量
  （`listAllModels` 必须同步且冷缓存非空）。已知三档声明 `inputModalities: ['text']`、
  `contextWindow: 100000`、`maxTokens: 16384`；未知 id 不声明模态/上下文/思考档位。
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

## 9. 验收记录（2026-12，本机只读）

- 旧连接器登录态：`TELEAGENT_ACCESS_TOKEN` / `TELEAGENT_DEVICE_ID` / `TELEAGENT_INSTALL_ID` 存在，
  `user_info` 返回有效账号；
- 余额接口返回 `current_points_balance: "6200"`、`plan_display_name: "免费版"`；
- 签到状态接口返回 `claimed_today: true`、`daily_claimable_points: 100`、
  `total_claim_days: 2`、`total_claimed_points: 200`、`button_text: "今日已领"`、
  `activity.activity_title: "邀请共享积分礼"`；
- 领取动作因当日已领：`claimTeleagentDaily` 只查一次状态即回 `already-claimed`，不会重复调用领取接口；
- 部署后验证项：Jet Hub TeleAgent 面板「导入本机已有登录」→ 余额 6200、今日已领、三档模型可对话、自动签到状态正常。

## 10. 流量防护与风控熔断（teleagent-traffic-guard.ts）

- **官方并发上限**：优先读取既有 `userCenter` 响应里的 `max_concurrent_tasks` / `maxConcurrentTasks`（仅接受纯十进制正整数 `1..100`）；缺失或非法时按 `plan_display_name` 映射（高级版 `10`、标准版 `7`、基础版 `5`、体验版/免费版 `3`），默认兜底 `3`。缓存上限 `256` 条，超限淘汰最早键；零额外 HTTP 请求。
- **统一归桶键**：`teleagentGuardKeyOf()` 优先使用 `account_id` / JWT 身份键，缺失时才回退 `slot.id`，避免同一账号两条池条目拿到双倍并发。
- **预约制最小请求间隔**：默认采用单调时钟 `performance.now()` 与 `500ms` 预约错峰（`delayMs` 做防御性上限夹紧）；等待期间 `AbortSignal` 取消或抛错时回滚本次预约的 `nextDispatchAtMs` 并立即释放槽位，避免连续取消堆积空等；`buildTeleagentInferHeaders()` 在 `acquire()` 之后调用，确保签名时间戳对齐真实发包时刻。
- **多号零等换号与全槽忙短等**：`stream()` 第一轮零等待尝试全部账号，满并发抛带 `SLOT_BUSY` 标记的 `QUEUE` 秒切空闲号；若全部槽均因满并发失败，通过 `waitForAnyRelease()` 订阅释放事件做有界短等（默认 `TELEAGENT_BUSY_WAIT_MS = 2_000`），任一槽释放立即唤醒重探一次，超时再抛 `QUEUE`。
- **双路径风控判据**：`isTeleagentRiskControl40105()` 与 `isTeleagentAccountBanned40109()` 同时覆盖 `!response.ok` 与 HTTP 200 非 SSE JSON 信封；优先结构化 `JSON.parse` 查 `code` / `errCode` / `err_code` / `subCode` / `sub_code`，回退正则补齐右边界 `(?![0-9])`（杜绝 `401050` / `401090` 误判）。`teleagentErrorHint()` 直接复用同一判据。
- **40105 冷却与半开单试探**：触发后冷却 `10` 分钟（`600_000ms`），期间直接短路抛 `RATE_LIMIT`；到期进入半开状态仅放行 `1` 条试探请求；**只有半开试探成功**才调用 `markSuccess()` 闭合冷却（并发在飞旧请求成功绝不冲掉新冷却）；试探异常或取消在 `release()` 清理 `halfOpenProbeInFlight` 不锁死。
- **40109 仅内存指纹熔断**：仅在内存中记录 `access_token` 的 SHA-256 指纹并短路抛 `PERMISSION_DENIED`，**不调用 `accountPool.markAccountPolicyBlocked`**（因 `teleagent` 为 `rateLimit: false` 且无 probe 适配器，写池会导致账号永久不可恢复）；用户重登更换新 `access_token` 后指纹变化自动解除。
