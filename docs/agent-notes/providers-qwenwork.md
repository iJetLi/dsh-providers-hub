# 千问办公（`qwenwork` / `qwenworkintl`）实现与实测笔记

> 本文记录千问办公双站渠道（国内站 `qwenwork`、国际站 `qwenworkintl`）的协议、端点、凭据模型、积分建模与实测结论。
> 用户向操作说明见根目录 `README.md`；本文面向后续排障与维护。

## 0. 铁律与结论速览

- **双站凭据与账号池完全隔离**：`qwenwork` 对应 `qwenwork.cn`，`qwenworkintl` 对应 `qwenwork.ai`，`client_id`、`redirect_uri`、域名与凭据存储命名空间互不通用（`src/qwenwork-product.ts` 的 `QWENWORK` / `QWENWORKINTL`、`src/provider-registry.ts` 的 `PROVIDER_REGISTRY`）。
- **MaaS 推理域名是动态的，绝不可写死**：T2 换取接口返回的 `base_url` 才是本轮可用的推理地址（国内实测返回 `https://api9.qwenwork.cn`）；代码里没有任何写死的 MaaS 默认/兜底地址，`mintDesktopSession` 要求响应必须带 `base_url`（缺失直接抛错）。
- **每日签到走任务中心每日任务（credits 域）**：`balance: true, dailyCheckin: true`，不开 `onboardingTasks`。注册在每日签到域 `provider-credits.ts`（`claim` + 只读 `fetchStatus` + `precheckStatus: true`），不在 `provider-onboarding.ts` 注册。点击面板「签到 / 一键签到」（或开启自动签到）时触发，单轮最多尝试 `min(可执行任务数, 3 - doneToday)` 个未限制平台的 `EXECUTION` 任务（官方每日上限 3 个/天，每个约 30 积分计入 `monthly_credits`，满额约 +90 积分），详见第 7 节（`src/qwenwork-tasks.ts`）。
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
| `settingsNamespace` | `llm-qwenwork` | `llm-qwenworkintl` |

注册表 label 分别为 `千问办公` 与 `千问办公 (国际版)`（`src/provider-registry.ts` 的 `PROVIDER_REGISTRY`），能力均为 `balance: true, dailyCheckin: true`（`dailyCheckin` 注册在 `provider-credits.ts` 每日签到域，`onboardingTasks` 未开启），`creditPackages: true`、`rateLimit: true`、`channel: true`。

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

## 7. 任务中心 / 每日签到：接入每日签到域处理 EXECUTION 任务（`src/qwenwork-tasks.ts`）

> ⚠️ 任务中心模拟桌面会话上报功能**仅保留在本分支本机自用**，不推送、不提 PR、不在公开文案里宣传。

- **列表接口**：`GET {origin}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`（注意挂在 `origin` 营销域而非 `gatewayBaseUrl`）。
- **能力位与注册位置**：`balance: true, dailyCheckin: true`（不开 `onboardingTasks`）。在 `provider-credits.ts` 的每日签到域注册（`claim` + 只读 `fetchStatus` + `precheckStatus: true`），不在 `provider-onboarding.ts` 注册。千问办公没有传统签到端点，用户点击面板「签到 / 一键签到」（或开启自动签到）即触发本签到。
- **只读预检 `status()`**：`fetchStatus` 调 `createQwenworkTaskCheckin(product, fetcher).status(credential, call)`，只发列表/详情/会话 GET，绝不发 POST；按「任务绑定会话 `created_at` >= 本地今日零点」精确统计 `doneToday`（候选仅 `task_type==='EXECUTION'`、已完成且奖励已结算的任务；详情/会话查询失败按「不计入」保守降级并记入 `diagnostics`，绝不误报今日已满）；`quotaFull` 只认服务端显式满额信号或 `doneToday >= 3`，`coversToday` 仅当 `quotaFull` 时为 true（预检据此跳过写请求）。`status()` 失败会 throw，`provider-credits.ts` 的 `fetchStatus` 用 try/catch 包住并返回 `null`（避免外层把账号直接判 `failed` 而不签到），骨架随后自动回退内部 `claim` 判断。
- **奖励与上限**：官方每日上限 **3 个** `EXECUTION` 任务/天；单轮最多尝试 `min(可执行任务数, 3 - doneToday)` 个候选，即今日已确认完成数（`doneToday`）计入本轮上限，绝不超出当日额度乱派新任务。每个任务真机约 **30 积分**，计入月度钱包 `monthly_credits`，满额一次约 **+90 积分**。本签到当前专注 `EXECUTION` 任务；若官方下发 `REWARD_CLAIM` 直接领奖活动，本签到不会自动处理（旧的 `POST {origin}/api/marketing/v1/tasks/{taskId}/claim-reward` 领奖接口不再由本签到路径调用）。
- **任务筛选（平台白名单）**：只处理 `task_type === 'EXECUTION'` 且 `extra.allowed_platforms` 未限制或包含 `'web'` 的任务；仅限客户端（如仅 `desktop`）限制的任务、`SHARE` / `EXTERNAL` 任务一律跳过不伪造。
- **完成协议端点**（官方营销任务登记 + 官方桌面会话/回合完成上报通道，不运行真实模型推理、不消耗模型对话额度；以下 4 步请求全部基于 `product.origin`——主站 `https://qwenwork.cn` / `https://qwenwork.ai`，**不是** `gatewayBaseUrl`）：
  1. `POST {origin}/api/marketing/v1/campaigns/task-center/tasks/{taskId}/pending`（营销任务登记 pending，需请求头 `X-Marketing-CSRF: 1`）；
  2. `POST {origin}/api/desktop-sessions/report`（请求体携带 `marketing_task_id`；会话名 `session_name` 直接取任务标题并截断 50 字（无 `Jet Hub ·` 前缀），`prompt_preview` 只取任务官方下发的提示词前 200 字，绝不模拟对话框编造聊天内容）；
  3. `POST {origin}/api/desktop-sessions/turns/report`（上报 `status: 'completed'`）；
  4. 按 `0/1/3/7/12` 秒绝对偏移轮询 `GET {origin}/api/marketing/tasks/{taskId}`（注意路径无 `/v1`）确认 `COMPLETED` 才计为领到积分。
- **轮询确认判据**：任务详情响应可能是裸任务对象，也可能是 `data` 字段包裹的对象（先兼容解包 `data`）；检查 `latest_execution_status` / `status` 字段为 `COMPLETED` 才算完成。详情单次查询失败会回退查一次原列表接口取该任务状态，列表回退也失败才记入 `pollErrors` 并继续下一偏移。
- **循环结束后最终精确复核**：任务循环结束后重新执行一次 `countTodayCompleted`（拿最新结算）得到 `finalTodayCompleted`，`>= 3` 时置 `limitReached = true`；返回值按 `authFailure` > 满额 > `claimed` > 失败/未确认 > `inactive` 优先级判定——`finalTodayCompleted >= 3` 时 `claimed` / `already-claimed` 带 `coversToday: true`；`claimed` 但今日未满额时 `coversToday: false`（水位线不推进，下时段自动补领）；`inactive` / 失败不计入 `coversToday`。
- **风控与安全止损纪律**：
  - 正常刚上报的执行中任务在 0~12s 内同样处于 `STARTED`，故 **STARTED 12s 窗口内继续轮询**，绝不提前当作满额或完成；
  - 整轮偏移（12s）后仍停在 `STARTED` 且 `completion_rewards` 未结算时，记为一次 `unconfirmedStarted` 并按未确认处理、不单凭 `STARTED` 下满额结论；连续 2 个任务轮询未确认完成即退出本轮；单轮尝试已达 `min(可执行任务数, 3 - doneToday)` 也停止派新任务；
  - 遇到 401/403 鉴权失效立即中止；`MAX_POST_WRITES = 16` 为整轮写请求硬上界；
  - 相邻任务间隔 **2 秒**串行执行，控制请求频率；
  - 双站凭据与签到独立，不跨站代领。
- **删号墓碑保护**：`account.delete` 删千问卡前，若同 provider 无其它条目共用该 `credentialRef`，先调 `QwenworkAuth.invalidateRef`（打墓碑 + bump 代次 + 关流 + 清凭据），阻止删号后迟到刷新/登录落库复活账号；`saveLoginCredential` 统一落库并带代次/墓碑守卫与同身份合并。

## 国际站真机实测（2026-12-25，网页 PKCE 授权）

- 登录链路铁律：授权入口 `GET {gateway}/device/selectAccounts` 的 `nonce` **必须是 UUID 格式**（`crypto.randomUUID()`），若写成 32 位无连字符 hex 会被网关拒绝并返回 `INVALID_DEVICE_FLOW`（`details.field: 'query', reason: 'not_allowed'`）；正常返回 HTTP 302 跳转到 `https://qwenwork.ai/oauth2/auth?client_id=qwenwork-desktop-app...`（国内跳对应站点 OAuth2）。
- **一次性链接防消费**：`loginUrl` 生成后不可由脚本预发 GET 探测（如 `Invoke-WebRequest` 预检 302），否则第一次跳转即消费掉该 state，用户浏览器再打开会报 `DEVICE_FLOW_REPLAYED`（`device flow request cannot be reused`）。插件代码只调 `openQwenworkBrowser` 交给系统浏览器，前端弹窗不重复 `window.open`，也不做后台预检。
- 国际站在线 `chat-modes` 实测 **10 个模型**：7 个 `openai/chat-completions`（`qwen3.8-flash`、`glm-5.3`、`gpt-6.1-sol`、`qwen3.8-max`、`deepseek-flash`、`glm-5.3-flash`、`kimi-k3.1-pro`）+ 3 个 `anthropic/messages`（`qwen4-max`、`minimax-m4`、`minimax-m3.1-flash`）。注意 `gpt-6.1-sol` 官方目录 `format` 下发为 `openai/chat-completions`，按目录驱动而非按模型名猜协议。国际站离线兜底模型清单 `INTL_FALLBACK_MODELS` 已同步为真机 **10 模型**（同上清单），仅在网络不可达/拉取失败时兜底展示，在线时完全采信远端目录。
- 国际站积分实测：总余额 700，两个活跃钱包各自带精确 `deductionEndTime`（日常档与长期档分档）。
- 国际站 MaaS 真机流式冒烟（经 `QwenworkAdapter`）：`qwen3.8-flash`（OpenAI Chat）与 `qwen4-max`（Anthropic Messages）均返回 `finish` 帧且正文为 `ok`。
- Responses / Gemini 协议：本次国内、国际测试账号的在线 `chat-modes` 均未下发 `openai/responses` 或 `gemini` 协议的模型，这两种协议的 SSE 与 DSML 归一化目前由合成 fixture 单测覆盖（`tests/unit/qwenwork-protocol.spec.ts`、`tests/unit/qwenwork-adapter.spec.ts`），未声称真机验证。
