# 千问办公（`qwenwork` / `qwenworkintl`）实现与实测笔记

> 本文记录千问办公双站渠道（国内站 `qwenwork`、国际站 `qwenworkintl`）的协议、端点、凭据模型、积分建模与实测结论。
> 用户向操作说明见根目录 `README.md`；本文面向后续排障与维护。

## 0. 铁律与结论速览

- **双站凭据与账号池完全隔离**：`qwenwork` 对应 `qwenwork.cn`，`qwenworkintl` 对应 `qwenwork.ai`，`client_id`、`redirect_uri`、域名与凭据存储命名空间互不通用（`src/qwenwork-product.ts` 的 `QWENWORK` / `QWENWORKINTL`、`src/provider-registry.ts` 的 `PROVIDER_REGISTRY`）。
- **MaaS 推理域名是动态的，绝不可写死**：T2 换取接口返回的 `base_url` 才是本轮可用的推理地址（国内实测返回 `https://api9.qwenwork.cn`）；代码里没有任何写死的 MaaS 默认/兜底地址，`mintDesktopSession` 要求响应必须带 `base_url`（缺失直接抛错）。
- **每日签到走任务中心每日任务（国内站 `qwenwork` 专属，credits 域，只读）**：国内站 `qwenwork` 为 `balance: true, dailyCheckin: true`，不开 `onboardingTasks`；国际站 `qwenworkintl` 为 `dailyCheckin: false`、不注册签到（见第 1、7 节）。注册在每日签到域 `provider-credits.ts`（`claim` + 只读 `fetchStatus` + `precheckStatus: true`），不在 `provider-onboarding.ts` 注册。点击面板「签到 / 一键签到」（或开启自动签到）时触发只读预检；若今日仍有可执行 `EXECUTION` 任务则返回 `actionRequired: true` 提示前往千问办公官方客户端完成，插件不自动领取、不伪造上报，详见第 7 节（`src/qwenwork-tasks.ts`）。
- **所有积分包 `totalKnown: false`**：上游只给当前余额 `balance`、不给初始总额，不能编造初始额度。
- **国内站已完成真机 E2E**：`tests/e2e/qwenwork.e2e.spec.ts` 双闸门（`DSH_QWENWORK_E2E=1` + `DSH_QWENWORK_E2E_CONFIRM=yes`）全绿。

## 1. 双站产品参数（`src/qwenwork-product.ts`）

| 参数 | 国内站 `QWENWORK`（`qwenwork`） | 国际站 `QWENWORKINTL`（`qwenworkintl`） |
|---|---|---|
| `origin` | `https://qwenwork.cn` | `https://qwenwork.ai` |
| `gatewayBaseUrl` | `https://gateway.qwenwork.cn` | `https://gateway.qwenwork.ai` |
| `clientId` | `e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb` | `cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a` |
| `redirectUri` | `qwenwork-cn://` | `qwenwork://` |
| `clientVersion` | `2.9.1` | `2.9.1` |
| `userAgent` | `QwenWork/2.9.1 (Windows; x64)` | `QwenWork/2.9.1 (Windows; x64)` |
| `desktopUserDataDirs`（`%APPDATA%` 下） | `['QwenWorkCN']`（国内版独占；**不得**回退读 `QwenWork`） | `['QwenWork', 'QwenWorkIntl']`（`QwenWork` 是国际版官方目录；不读 `QwenWorkCN`） |

注册表 label 分别为 `千问办公` 与 `千问办公 (国际版)`（`src/provider-registry.ts` 的 `PROVIDER_REGISTRY`），国内站 `qwenwork` 能力为 `balance: true, dailyCheckin: true`（`dailyCheckin` 注册在 `provider-credits.ts` 每日签到域，`onboardingTasks` 未开启）；国际站 `qwenworkintl` 为 `balance: true, dailyCheckin: false`（国际站无国内站任务中心体系，任务中心接口返回 404，不注册 `claim` / `fetchStatus`，面板不显示签到按钮、一键签到不遍历无签到渠道；自动签到遍历到该渠道时端点直接返回不支持（不发起任何任务中心请求），自动签到将其归入现成的 `无签到接口` 状态，仅查三档积分余额；issue #363）。两站均为 `creditPackages: true`、`rateLimit: true`、`channel: true`。

## 2. 三种登录方式与同一身份判重（`src/qwenwork-oauth.ts`、`src/qwenwork-auth.ts`）

### 2.1 PKCE 网页授权（非标准 OAuth `device_code`）

- **打开授权页**：`{gatewayBaseUrl}/device/selectAccounts`，查询参数带 `challenge`（S256）、`challenge_method=S256`、`nonce`、`machine_id`、`client_id`、`redirect_uri`（`buildQwenworkAuthUrl`）。`client_id` 与 `redirect_uri` 按站点取自 `QWENWORK` / `QWENWORKINTL` 常量（国内 `clientId=e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb`、`redirectUri=qwenwork-cn://`；国际 `clientId=cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a`、`redirectUri=qwenwork://`），两站互不通用。PKCE verifier 为 48 字节随机数的 base64url，challenge 为 SHA-256 的 base64url。
- **后台轮询令牌**：`GET {gatewayBaseUrl}/api/v1/deviceToken/poll?nonce=...&verifier=...&challenge_method=S256`（`src/qwenwork-oauth.ts` 的 `pollQwenworkDeviceToken`），默认轮询间隔 2s、超时 5min。注意 verifier 在轮询阶段明文回传上游做校验，因此它不是标准 RFC 8628 device_code 流。
- **刷新**：`POST {gatewayBaseUrl}/api/v1/deviceToken/refresh`（`src/qwenwork-oauth.ts` 的 `refreshQwenworkCredential`）。请求体除 `refresh_token` 外按 `target` 区分个人（`c`）与企业（`biz`）：
  - `target: 'c'` 时只发 `{ refresh_token, target: 'c' }`；
  - `target: 'biz'` **仅当 `team_id` 非空时**才发 `{ refresh_token, target: 'biz', team_id }`；若 `biz` 缺 `team_id` 则**不带 `target: 'biz'`**，否则上游返回 `400 INVALID_REFRESH_REQUEST`（`src/qwenwork-oauth.ts` 的 `refreshQwenworkCredential` 的 `base` 分支）。
  - 落盘时 `target` 判定优先级：显式 `target`/`accountTarget` > `biz_org_id`/`org_id`/`team_id` 非空推为 `'biz'` > 默认 `'c'`（`src/qwenwork-oauth.ts` 的 `buildCredentialFromSources` 与 `importQwenworkDesktopCredential` 的 `target` 判定）。

### 2.2 本机桌面端导入（`auth-v2.dat`）

- 目录候选按 `product.desktopUserDataDirs` 在 `appDataDir`（默认 `process.env.APPDATA`）下查找。**双站候选集合互不相交**：国内站只读 `QwenWorkCN`，国际站只读 `QwenWork` / `QwenWorkIntl`。参考 `magpie-qwenwork-firee` 的 `docs/reverse/qwenwork-cn/endpoints.json`：`builds.cn.userDataDir = %APPDATA%\QwenWorkCN`，`builds.global.userDataDir = %APPDATA%\QwenWork`。
- **归属校验**：`importQwenworkDesktopCredential` 内 `desktopCredentialOwnershipMismatch`（已导出）对解出的 `auth-v2.dat` 明文与 JWT claim 里**明确表态**的归属信号做比对 —— `endpoints.apiOrigin` / `authOrigin` / `openApiBase` 的 host、`endpoints.site` 站点字段（标签为 `'endpoints.site'`）、claim `iss` 的 host（`*.qwenwork.cn` = 国内站，`*.qwenwork.ai` = 国际站）、`client_id` / `clientId` / `azp` / `aud` 与两站 `clientId` 的精确匹配、明文/claim 的 `site` / `siteId` 字段（`cn` / `intl`）。**任一词明说另一站 ⇒ `ok:false` 并给出可操作提示**；没有这些字段的老格式不拒绝（不误伤真实账号）。
- **AES-256-GCM 密钥来源**：读取 `<userData>/Local State` 的 `os_crypt.encrypted_key`（base64），去掉前 5 字节 ASCII `'DPAPI'` 前缀后得到 DPAPI 密文（`src/qwenwork-oauth.ts` 的 `importQwenworkDesktopCredential`），调 Windows `ProtectedData::Unprotect(..., CurrentUser)` 解出 **32 字节** AES 密钥；非 32 字节直接报错。
  - 非 Windows 且未注入 `aesKey` 时直接返回「当前平台不支持 DPAPI 自动读取桌面密钥」；传了 `aesKey` 可跨平台跳过 DPAPI（测试与排障常用）。
  - **DPAPI 子进程命令插值坑（已修并补防回归单测）**：`dpapiUnprotectToBase64` 用 PowerShell `-EncodedCommand`（UTF-16LE 编码的 base64）执行脚本。脚本里 `$keyBlob = [Convert]::FromBase64String('...')` 这一行**必须用单引号字符串显式 `+ cipherBlobB64 +` 拼接**——若误用 JS 双引号字符串写 `"${cipherBlobB64}"`，JS 不会插值，PowerShell 会收到字面量占位符导致解不出密钥。防回归测试在 `tests/unit/qwenwork-oauth.spec.ts`（mock `execFileSync`，解码 `-EncodedCommand` 断言真实 base64 出现且无占位字面量，跨平台不触发真实 PowerShell）。
- **`auth-v2.dat` 解密**：先尝试二进制头偏移候选 `[4, 3, 5]` 字节切片做 AES-256-GCM 解密（前 12 字节 nonce、末 16 字节 auth tag），再兜底 `v10` 前缀的 base64 文本形态（`src/qwenwork-oauth.ts` 的 `decryptAuthV2Buffer`）。
- **token 过滤与提前续期**：拒绝 `placeholder-token-for-claudecode-sdk`（`PLACEHOLDER_DESKTOP_TOKEN`，桌面壳占位串而非真实令牌）与非 JWT 串；`expiresAt <= nowMs + 60s` 且有 `refresh_token` 时导入即续期（`src/qwenwork-oauth.ts` 的 `importQwenworkDesktopCredential` 末段）。

### 2.3 PAT 个人令牌

- `POST {gatewayBaseUrl}/api/v1/jobToken/exchange`，请求体 `{ personal_token: trimmedPat }`（注意字段名是 `personal_token` 不是 `token`/`pat`），从 `data` 或根对象提取令牌与有效期（`src/qwenwork-oauth.ts` 的 `exchangeQwenworkPat`）。

### 2.4 同一身份自动判重合并

- 判重键优先取 `cred.user_id?.trim() || cred.sub?.trim()`（JWT claim `sub`/`user_id` 兜底）。
- `src/qwenwork-auth.ts` 的 `saveLoginCredential`（PAT / 桌面导入 / 网页授权三条路径统一落库出口）：按 `user_id`/`sub` 匹配既有账号（`identityMatch`），命中则**直接复用既有账号**（更新该卡凭据引用、回填昵称与有效期），不重复 `addAccount`，避免同一身份从网页登录和桌面导入各建一张卡；同时带代次/墓碑守卫（删号或登出后旧代次的迟到落库被拒绝）与防跨身份改绑保护。
- **续期写回并发保护**（`src/qwenwork-auth.ts` 的 `doRefreshAccount`）：写回前重读凭据库，除 ref 代次/墓碑守卫外，同时比对库内 `access_token` 是否仍等于本次刷新启动时的值（千问刷新常不轮换 `refresh_token`，仅比对 RT 会漏掉「同 RT 新 AT」的外部写入）；若库内已有不同 AT 且不是本次刷新响应返回的新 AT，放弃旧刷新写回。续期失败判死分支同样受代次守卫，代次已变绝不写 `refreshable:false`。

## 3. 两层令牌、网关请求头与 MaaS 请求头（`src/qwenwork.ts`、`src/qwenwork-maas.ts`）

- **T1（用户令牌）**：OAuth 三路径拿到的 `access_token`（及 `refresh_token`），用于业务/账号接口；**不直接拿去打 MaaS 推理**。
- **T1 → T2**：`POST {gatewayBaseUrl}/api/desktop-sessions` 换 T2 MaaS 临时密钥，响应返回 `access_token` 与 `base_url`（MaaS 地址）。
- **动态 `base_url`**：国内实测 T2 下发 `base_url` 为 `https://api9.qwenwork.cn`（带分片编号 `api9`）。代码里**没有任何写死的 MaaS 默认地址 / 兜底地址**：`mintDesktopSession` 要求响应必须带 `base_url`（缺失直接抛错），`normalizeMaasBaseUrl` 只做「去掉末尾 `/` 与 `/v1` + 必须是 http/https」的规范化，结果作为 `MaasSessionCredential.baseUrl` 缓存在 broker 的会话缓存里。
- **T2 轮换**：在 `ttl` 过半（`ttl/2`）时调用 `POST {baseUrl}/v1/access-tokens/exchange`（`baseUrl` 来自 T2 缓存的 `MaasSessionCredential.baseUrl`）轮换 T2（路径字面量 `/v1/access-tokens/exchange` 在 `src/qwenwork-maas.ts` 的 `QwenworkMaasSessionBroker.exchangeAccessToken` 内），避免推理中途令牌过期。
- **网关请求头统一**（`src/qwenwork.ts` 的 `qwenworkGatewayHeaders`）：`Authorization: Bearer <T1>`、`User-Agent`、`x-client-source: desktop`、`x-mule-language: zh-CN`；默认（GET，含 `fetchQwenworkCatalog` 与积分 `wallets`/`account-context` 请求）**不带 `Content-Type`**，传 `jsonBody: true`（POST 请求）时才带 `Content-Type: application/json`；`qwenwork-credits.ts` 与 `qwenwork-tasks.ts` 均复用该唯一 builder，不再自带副本。
- **MaaS 必需请求头**（`src/qwenwork-maas.ts` 的 `maasRequestHeaders`）：

| 请求头 | 取值规则 |
|---|---|
| `Authorization` | `Bearer <T2>` |
| `x-session-id` | 合法 UUID：调用方 `sessionId` 经 `normalizeDesktopSessionUuid` 规范化（已是 UUID 转小写；非 UUID 用 v5 盐 `dsh-qwenwork-session:` 映射成 UUID；空值则按 broker 默认会话生成） |
| `x-mm-client-request-id` | UUID（每次请求唯一） |
| `x-mm-client-trace-id` | 32 位小写十六进制串 |
| `x-mm-client-request-source` | `DESKTOP_CLIENT_REQUEST_SOURCE = 'qwenwork_desktop'` |
| `x-mm-device-type` | `resolveDeviceType()`：`win32` → `windows`、`darwin` → `macos`、`linux` → `linux`、其余 → `unknown` |

## 4. 四协议驱动与 SSE 解析（`src/qwenwork.ts`、`src/qwenwork-adapter.ts`、`src/qwenwork-protocol.ts`）

- **协议判定顺序**（`src/qwenwork.ts` 的 `protocolOfModelEntry`）：
  1. `entry.protocol === 'gemini'` 或 `entry.default_protocol === 'gemini'` → `'gemini'`（「或」语义，任一指向 gemini 即优先，哪怕另一个字段写了别的）；
  2. 否则看 `format`：`'anthropic/messages'` → `anthropic/messages`，`'openai/responses'` → `openai/responses`，`'gemini'` → `gemini`；
  3. 缺省/未识别 → `'openai/chat-completions'`。
- **适配器分流**（`src/qwenwork-adapter.ts` 的 `consumeProtocol`）：
  - `openai/chat-completions`：复用上游共享 OpenAI 兼容模块（`./openai-compat.js`）；
  - `anthropic/messages`：复用共享 Anthropic 转换（`toAnthropicMessages` / `toAnthropicTools` / `consumeAnthropicSse`，来自 `./zcode-anthropic.js`）；
  - `openai/responses` 与 `gemini`：自研请求组装与 SSE 解析（`src/qwenwork-protocol.ts`）。
- **DSML 归一化**：`src/qwenwork-protocol.ts` 的 `StreamBlockTracker` 在自研解析器正文出口统一挂 `createDsmlMarkerNormalizer()`（与 `sse.ts` 同一实现），流式文本 delta 先过 `dsmlFix.push(delta)`，流尾兜底 `dsmlFix.flush()` 确保未闭合块中的待定缓冲全部下发，避免模型输出坏 DSML 标记时残留半截标记。

## 5. 积分三档汇总、逐钱包精确到期与临期折算（`src/qwenwork-credits.ts`）

- **主接口**：`GET {gatewayBaseUrl}/api/v1/adapter/user/wallets`。返回：
  - 三档汇总：`daily_credits`（日档）、`monthly_credits`（月档）、`longterm_credits`（长期档）各自的 `total_balance`；
  - 逐钱包明细：`data.active_wallets.wallets[]`，每个钱包含 `balance` 与 `valid_to`（时间串；`parseTimeMs` 对带时区的 ISO 串走标准 `Date.parse`，对无时区的 `YYYY-MM-DD HH:mm:ss` 按 `+08:00`（东八区）解析成毫秒时间戳，避免在非 UTC+8 机器上偏移 8 小时）。
- **CreditPackage 建模**：当逐钱包明细完整（非分页截断、到期时刻齐全）且有效金额之和与三档之和（或「三档之和 − 已过期钱包金额」）在浮点容差内对账一致时，用明细生成带精确 `deductionEndTime` 的活跃包（`total` 取活跃明细之和 `activeSum`，已过期钱包只计入 `expiredTotal`，绝不复活成 `active:true` 的包）；否则回退三档虚拟包，`total` 为三档之和扣减已过期金额后的可用余额 `max(0, tierTotal - expiredSum)`（各包按比例重分配、总和守恒），并尽量继承该档位非过期钱包的最大到期时间（读不到可识别档位字段时才标 `expiryUnknown`）。两条路径一律 `totalKnown: false`。
- **辅助接口**：`GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing` 只在回退三档包时懒加载，仅取 `plan.next_refresh_date`（月度档到期参考），超时 8s、失败静默降级；主路径（明细直接可用）只请求 `wallets`，不发任何辅助请求。企业配额探测 `GET /api/v1/adapter/biz/settings/enterprise/quota` 已删除（结果从无消费方，只增加请求暴露面）。
- **聚合临期折算接线**：`CreditPackage` 接入 `src/aggregate-expiry.ts`、`src/provider-expiry.ts` 与前端 `plugin-src/client/jet-hub.js` 的 `AGG_WIRED_CHANNEL_IDS`（`qwenwork` 与 `qwenworkintl` 均已加入），因此双站默认参与按临期到期排序的聚合轮换，而不是落入「没有临期信息的 6 家」之列。

## 6. 国内站实测记录（2026-12-25）与国际站连通性

- **模型目录（`chat-modes`）**：共 **16 个模型**，其中 **13 个 `openai/chat-completions` + 3 个 `anthropic/messages`**（`qwen4-max`、`minimax-m4`、`minimax-m3.1-flash`）；`flash` 为标准档（`rateMultiplier: 0`，`CN_FALLBACK_MODELS` 编译期兜底表同为 16 个）；上下文窗口 **1M**。
- **钱包实测**：除三档汇总外，`data.active_wallets.wallets[]` 确实逐钱包返回精确 `balance` 与 `valid_to` 毫秒级到期信息，验证了第 5 节的精确到期建模。
- **国际站网络连通性**：本机直连 `https://gateway.qwenwork.ai` 可达（未携带 token 请求返回 HTTP 401，证明 TLS 与网关链路通畅，非 DNS/墙阻断）。
- **国内站 E2E**：`tests/e2e/qwenwork.e2e.spec.ts` 在双闸门开启下真机全绿。

## 7. 任务中心 / 每日签到：只读进度 + 需人工（不自动领）（`src/qwenwork-tasks.ts`）

> **仅国内站 `qwenwork` 适用本节**：国际站 `qwenworkintl` 无国内站任务中心（接口返回 404），`dailyCheckin: false` 且 `provider-credits.ts` 仅保留 `fetchBalanceDetailed`（无 `claim` / `fetchStatus` / `afterClaimNote`），面板不显示签到按钮、一键签到不遍历无签到渠道；自动签到遍历到该渠道时端点直接返回不支持（不发起任何任务中心请求），自动签到将其归入现成的 `无签到接口` 状态，仅查三档积分余额（issue #363）。

- **列表接口**：`GET {origin}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`（注意挂在 `origin` 营销域而非 `gatewayBaseUrl`）。
- **能力位与注册位置**（国内站 `qwenwork`）：`balance: true, dailyCheckin: true`（不开 `onboardingTasks`）。在 `provider-credits.ts` 的每日签到域注册（`claim` + 只读 `fetchStatus` + `precheckStatus: true`），不在 `provider-onboarding.ts` 注册。千问办公没有传统签到端点，用户点击面板「签到 / 一键签到」（或开启自动签到）即触发只读预检并返回需人工提示（`actionRequired: true`），不再自动领奖。
- **只读预检 `status()`**：`fetchStatus` 调 `createQwenworkTaskCheckin(product, fetcher).status(credential, call)`，只发列表/详情/会话 GET，绝不发 POST；按「任务绑定会话 `created_at` >= 东八区（UTC+08:00）今日零点（`qwenworkTodayStartMs`）」精确统计 `doneToday`（候选仅 `task_type==='EXECUTION'`、已完成且奖励已结算的任务；详情/会话查询失败按「不计入」保守降级并记入 `diagnostics`，绝不误报今日已满）；仅在「无服务端满额信号且仍有浏览器可执行任务」时短路跳过详情/会话 GET（此时 `doneToday` 参考值为 0、`coversToday` 必为 `false`）；若存在服务端满额信号则不短路、精确统计 `doneToday`。**满额判据为混合口径**：`coversToday`（以及 `status()` 透出的 `fetchStatus.todayCheckedIn`）= 服务端显式满额信号（顶层或 `data` 内 `daily_limit_reached` / `daily_quota_exceeded` 为 `true`，或 `code` / `error_code` 为 `DAILY_LIMIT_REACHED` / `DAILY_QUOTA_EXCEEDED` / `TASK_DAILY_LIMIT`）||（本地 `doneToday >= 3` 且无浏览器可执行任务）；`status()` 返回 `taskProgress: { doneToday, quotaFull, serverQuotaFull: false }`，服务端满额分支带 `serverQuotaFull: true` 与精确 `countTodayCompleted` 的 `doneToday`。服务端满额信号存在或列表无浏览器可执行任务时精确统计 `doneToday`（避免活动期任务数变化导致阈值漂移误判，同时避免满额时前端显示 `0/3`）。`status()` 失败会 throw，`provider-credits.ts` 的 `fetchStatus` 用 try/catch 包住并返回 `null`（避免外层把账号直接判 `failed`），骨架随后自动回退内部 `claim` 判断。
- **奖励与上限**：官方每日上限参考 **3 个** `EXECUTION` 任务/天（`DAILY_QUOTA = 3` 仅作本地兜底参考，且须同时满足「无浏览器可执行任务」才参与 `coversToday`）；每个任务真机约 **30 积分**，计入月度钱包 `monthly_credits`，满额约 **+90 积分**。这些积分需用户在千问办公官方客户端内真实完成对话后由上游结算，插件**不自动完成、不上报桌面会话/回合、不伪造对话记录**（任何写请求 POST 都不发）。
- **`claim()` 行为（只读预检 + 需人工提示，除返回 `already-claimed` 外 `coversToday` 均为 `false`）**：
  - 缺 `access_token` → `failed`（code=401），fetch 零调用；
  - 列表 401/403 → `failed`（code=401/403）；列表非 2xx → `failed`（code=HTTP 状态）；网络异常 → `failed`（code=-1）；
  - 服务端显式满额信号 → `already-claimed`（`coversToday: true`，message「今日任务奖励额度已满（服务端已确认满额）」，`taskProgress: { dailyQuota: 3, doneToday, quotaFull: true, serverQuotaFull: true }`，其中 `doneToday` 由 `countTodayCompleted` 精确统计今日完成数，不再用列表内历史已完成总数，因此不会混入昨日 COMPLETED）；
  - 存在可执行 `EXECUTION` 任务（`task_type==='EXECUTION'`、`task_status==='ENABLED'`、`can_execute===true`、`sold_out!==true`、`extra.allowed_platforms` 未限制或包含 `'web'`、`next_executable_at` 未设置或已过期、且未完成）→ `inactive` + 顶层 `actionRequired: true`，message 提示前往千问办公官方客户端完成今日任务，`taskProgress: { dailyQuota: 3, doneToday, quotaFull: doneToday >= 3, serverQuotaFull: false }`；
  - 无可执行任务但本地 `doneToday >= 3`（无服务端满额确认）→ `already-claimed`（`coversToday: true`，message「本地今日已完成 N 个任务且已无可执行任务（未收到服务端满额确认，按本地参考上限记今日已完结）」），`taskProgress: { dailyQuota: 3, doneToday, quotaFull: true, serverQuotaFull: false }`；
  - 无可执行任务且本地 `doneToday < 3` → 普通 `inactive`（不带 `actionRequired`），message「当前暂无需要前往官方客户端完成的任务」，`taskProgress: { dailyQuota: 3, doneToday, quotaFull: false, serverQuotaFull: false }`，不发任何 POST；
  - 仅限客户端（如仅 `desktop`）限制的任务、`SHARE` / `EXTERNAL` 任务、`REWARD_CLAIM` 领奖任务一律不自动处理。
  - 国内站凭据独立，不与其它站跨站代领；401/403 鉴权失效立即中止。
- **每日登录赠送积分判据与附注范围**：判据为 `wallets` 响应的 `daily_credits.total_balance >= 100`（`QWENWORK_DAILY_GRANT_MIN = 100`），文案按主理人 issue #363 拍板原文：`>= 100` → `今日登录赠送已到账 ✓`（`QWENWORK_DAILY_GRANT_CREDITED_NOTE`），`< 100` 或缺失/非法 → `今日登录赠送未到账（登录或 00:00 服务端补发）`（`QWENWORK_DAILY_GRANT_PENDING_NOTE`）；纯函数 `qwenworkDailyGrantNoteOf(dailyBalance)` 负责映射。积分行附注 `dailyGrantNote` 在 `fetchQwenworkBalanceDetailed` 里直接复用余额扫描的日档余额填充（不额外发请求），由前端 `CreditBalanceRow` 按字段非空判断渲染（不按 provider 硬编码）——**双站**积分行在余额查询成功时都可能出现。签到结果附注 `afterClaimNote` **仅国内站 `qwenwork`** 注册：骨架对 `claimed` 与预检已签到合成的 `already-claimed` 结果以 ` · ` 拼到 `outcome.message` 末尾；`inactive`（不进 `proven`，自动签到 `proven.size===0` 会退避重试）与 `failed` 均不查询（零请求，PR #87 契约口径）；内部 `fetchQwenworkDailyGrantNote` 发 1 次只读 GET `wallets`（超时 8s），异常或非 ok 返回 `undefined`，不附加文案也不影响签到 outcome。
- **自动签到短状态 `N 个需在官方客户端完成`**：`describeChannel(summary, results?)` 传入 `results` 时，把 `outcome.kind === 'inactive' && outcome.actionRequired === true` 的账号单独计为 `${N} 个需在官方客户端完成`（单账号且 `taskProgress.doneToday` 为有限数字时为 `1 个需在官方客户端完成（今日 X/3）`；多账号不显示进度数字），排在普通 `N 个未开启` 之前（分隔符为中文逗号 `，`），普通 `未开启` 按 `max(0, summary.inactive - actionRequiredCount)` 分开计数、不重复；不传第二参保持旧行为。
- **`taskProgress` 与 `actionRequired` 透传及展示链**（不新增任何独立上游请求）：`TaskProgressInfo` 为 `{ dailyQuota?: number; doneToday: number; quotaFull: boolean; serverQuotaFull?: boolean }`——`dailyQuota` 下发宿主参考上限常量（当前 `DAILY_QUOTA = 3`），`doneToday` 在 `claim()` 与服务端满额分支按 `countTodayCompleted` 精确统计；`status()` 仅在「无服务端满额信号且仍有可执行任务」时走 A-P2 短路（`doneToday=0` 且不查详情，此时 `coversToday=false` 骨架不会把 `status.taskProgress` 透传给前端），`quotaFull` 为展示用满额，`serverQuotaFull` 仅服务端满额信号为 true；`actionRequired` 只在 outcome 顶层（`ClaimOutcomeCommon.actionRequired`），不在 `taskProgress` 内。透传链：`src/qwenwork-tasks.ts`（`claim()` 与 `status()` 产出 `taskProgress`）→ `src/provider-credits.ts`（`fetchStatus` 透传 `taskProgress` 到 `FetchStatusResult`，`todayCheckedIn` 取 `prog.coversToday`；对 `(call.accountId, 东八区 dayKey)` 做 28s 短 TTL 缓存（inflight 去重、200 键上限、null/异常不缓存、`accountId` 缺省时不缓存防跨账号串 `todayCheckedIn`），只包 `fetchStatus` 不改 `claim()` 与 `afterClaimNote` 的 outcome 门控；`claim` 直接返回 `claim()` 的 `ClaimOutcome`；`precheckStatus: true` 不变）→ `src/jet-hub-rpc.ts`（骨架预检 `status.todayCheckedIn === true` 直接构造 `{ kind: 'already-claimed', message: '今天已签到' }` 时附带 `status.actionRequired === true` 与 `status.taskProgress`，避免预检拦截丢失字段）→ 前端 `plugin-src/client/usage-badge.js` 与 `plugin-src/client/jet-hub.js`：
  - `usage-badge.js` 的纯函数 `qwenworkProgressNote(results)`（不引用外部变量）只读 `outcome.taskProgress.doneToday`（兼容条目直接带 `taskProgress`）、`taskProgress.serverQuotaFull` 与 `outcome.actionRequired`（兼容 `item.actionRequired` 与 `progress.actionRequired === true`），**不读 `quotaFull` 做文案后缀**：无有效条目（results 非数组或无 `doneToday` 为有限 number 的条目）返回 `""`；`maxDone` 取所有有效条目 `Math.max(0, Math.trunc(doneToday))` 的最大值（下限夹到 0），`anyServerFull` 为任一有效条目 `serverQuotaFull === true`，`anyAction` 为任一有效条目 `actionRequired === true`。`dailyQuota` 取有效条目 `taskProgress.dailyQuota` 的正整数（缺省 `3`）。`anyServerFull` 时：`maxDone >= 1` 主体为 `千问今日任务 ${maxDone}/${dailyQuota}`（服务端确认满额后缀见现行代码），`maxDone === 0` 主体为 `千问今日任务已满额（服务端确认）`（不显示 0/N 已满额）；非 `anyServerFull` 时主体恒为 `千问今日任务 ${maxDone}/${dailyQuota}`（上限取有效条目 `taskProgress.dailyQuota` 的正整数，缺省 `3`）；前端 `usage-badge.js` 摘要与 `jet-hub.js` 明细均读 `dailyQuota ?? 3`，宿主 `jet-hub-rpc.ts` 结果行带 `provider` 供 `summarizeClaim` 门控排除非千问渠道。后缀规则统一：仅当 `anyAction` 为 true 时追加 `（还有任务需在官方客户端完成）`，否则无后缀。绝不靠 message 文案匹配。
  - `summarizeClaim` 把该非空 note 拼进单渠道摘要尾部；`onClaimAll` 对 `qwenwork` / `qwenworkintl` 在汇总 bits 里追加该 note，并将 `actionRequired === true` 的 `outcome.message` 去重后收进 `notes` 明细。
  - `jet-hub.js` 领取明细对 `outcome.taskProgress && typeof outcome.taskProgress.doneToday === 'number'` 的项追加 `${nickname}：今日任务 ${doneToday}/${dailyQuota ?? 3}`（`outcome.actionRequired === true` 时附 `（需去官方客户端完成）`）。
- **任务详情/会话只读查询**：统计 `doneToday` 时先查 `GET {origin}/api/marketing/tasks/{taskId}` 拿 `session_id`，再查 `GET {gatewayBaseUrl}/api/chat-sessions/{sessionId}` 的 `created_at`；详情/会话查询失败保守不计入并记 `diagnostics`。
- **删号墓碑保护**：`account.delete` 删千问卡前，若同 provider 无其它条目共用该 `credentialRef`，先调 `QwenworkAuth.invalidateRef`（打墓碑 + bump 代次 + 关流 + 清凭据），阻止删号后迟到刷新/登录落库复活账号；`saveLoginCredential` 统一落库并带代次/墓碑守卫与同身份合并。

## 国际站真机实测（2026-12-25，网页 PKCE 授权）

- 登录链路铁律：授权入口 `GET {gateway}/device/selectAccounts` 的 `nonce` **必须是 UUID 格式**（`crypto.randomUUID()`），若写成 32 位无连字符 hex 会被网关拒绝并返回 `INVALID_DEVICE_FLOW`（`details.field: 'query', reason: 'not_allowed'`）；正常返回 HTTP 302 跳转到 `https://qwenwork.ai/oauth2/auth?client_id=qwenwork-desktop-app...`（国内跳对应站点 OAuth2）。
- **一次性链接防消费**：`loginUrl` 生成后不可由脚本预发 GET 探测（如 `Invoke-WebRequest` 预检 302），否则第一次跳转即消费掉该 state，用户浏览器再打开会报 `DEVICE_FLOW_REPLAYED`（`device flow request cannot be reused`）。插件代码只调 `openQwenworkBrowser` 交给系统浏览器，前端弹窗不重复 `window.open`，也不做后台预检。
- 国际站在线 `chat-modes` 实测 **10 个模型**：7 个 `openai/chat-completions`（`qwen3.8-flash`、`glm-5.3`、`gpt-6.1-sol`、`qwen3.8-max`、`deepseek-flash`、`glm-5.3-flash`、`kimi-k3.1-pro`）+ 3 个 `anthropic/messages`（`qwen4-max`、`minimax-m4`、`minimax-m3.1-flash`）。注意 `gpt-6.1-sol` 官方目录 `format` 下发为 `openai/chat-completions`，按目录驱动而非按模型名猜协议。国际站离线兜底模型清单 `INTL_FALLBACK_MODELS` 已同步为真机 **10 模型**（同上清单），仅在网络不可达/拉取失败时兜底展示，在线时完全采信远端目录。
- 国际站积分实测：总余额 700，两个活跃钱包各自带精确 `deductionEndTime`（日常档与长期档分档）。
- 国际站 MaaS 真机流式冒烟（经 `QwenworkAdapter`）：`qwen3.8-flash`（OpenAI Chat）与 `qwen4-max`（Anthropic Messages）均返回 `finish` 帧且正文为 `ok`。
- Responses / Gemini 协议：本次国内、国际测试账号的在线 `chat-modes` 均未下发 `openai/responses` 或 `gemini` 协议的模型，这两种协议的 SSE 与 DSML 归一化目前由合成 fixture 单测覆盖（`tests/unit/qwenwork-protocol.spec.ts`、`tests/unit/qwenwork-adapter.spec.ts`），未声称真机验证。
