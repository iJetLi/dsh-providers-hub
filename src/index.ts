import { installContextSettings } from './context-settings.js'
import type { Context } from '@deepseek-ai/cordis'
import { guardedLobsteraiFetch } from './lobsterai-safety.js'
import { LlmError } from './llm-error-compat.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

import Schema from '@deepseek-ai/schemastery'
// Codely 的续期服务对象（2026-10-20：推理已走 HTTP 自签，这里只负责续期）
import { CodelyAuth } from './codely-auth-service.js'
import { createHash } from 'node:crypto'
import { codeartsImagePart, codeartsVisionModel, registerCodeArtsLlm, PROVIDER as CODEARTS_PROVIDER } from './llm-adapter.js'
// ⚠️ `analyzeImage`：让纯文本模型也能看图（2026-10-21）。模块头有完整判据链。
import { installAnalyzeImage } from './analyze-image.js'
// ⚠️ `analyzeImage` 的全局开关读取器接线（设置页开关 ⇄ 逐请求摘除）：判据与
//    运行时执行点都在 `codearts-vision.ts`（叶子模块，不能 import pool，故由本
//    接线层单向灌入读取器）。
import { setAnalyzeImageEnabledReader } from './codearts-vision.js'
import { selectPrewarmProviders, startCatalogPrewarm } from './catalog-prewarm.js'
import { broadcastCatalogChanged } from './catalog-broadcast.js'
import { registerBuddyLlm } from './buddy-adapter.js'
import { registerLobsteraiLlm } from './lobsterai-adapter.js'
import { registerQoderLlm } from './qoder-adapter.js'
import { registerTraeLlm } from './trae-adapter.js'
import { registerClineLlm } from './cline-adapter.js'
import { registerLoomyLlm, mergeLoomyRemoteCatalogs, parseLoomyRemoteModels, type LoomyRemoteModel } from './loomy-adapter.js'
import { registerRaccoonLlm } from './raccoon-adapter.js'
import { CODEARTS_CREDENTIAL_REF, CodeArtsAuth } from './service.js'
import { isRemoteCatalogComplete } from './models.js'
import { isBuddyCatalogComplete } from './buddy-oauth.js'
import { BUDDY_CREDENTIAL_REF, BuddyAuth, createPoolRefresh } from './buddy-auth.js'
import { LobsteraiModelAccess } from './lobsterai-model-access.js'
import { LobsteraiAuth } from './lobsterai-auth.js'
import { QoderAuth } from './qoder-auth.js'
import { TraeAuth } from './trae-auth.js'
import { ClineAuth } from './cline-auth.js'
import { LoomyAuth } from './loomy-auth.js'
import { RaccoonAuth } from './raccoon-auth.js'
import { LOOMY } from './loomy-product.js'
import { LoomyBalanceSelector } from './loomy-balance-selector.js'
import { LoomyAccountCatalogStore } from './loomy-account-catalog.js'
import { RACCOON } from './raccoon-product.js'
import { ZcodeAuth } from './zcode-auth.js'
import { registerZcodeLlm } from './zcode-adapter.js'
import { ZCODE } from './zcode-product.js'
import { ZCODE_CAPTCHA_FALLBACK, type ZcodeCaptchaConfig } from './zcode-captcha.js'
import type { CarrierOutcome } from './captcha-carrier.js'
import { AccountPool, allAccountsRateLimitedForModel, isPolicyBlockedAccount } from './account-pool.js'
import { geminiFetchForAccount, geminiLoginFetchForAccount, setGeminiProxyPool } from './gemini-proxy.js'
import { qoderFetchForAccount, setQoderProxyPool } from './qoder-proxy.js'
import { qoderTrafficGuardEnabled } from './qoder-traffic-guard.js'
import { foldReasonErrors } from './locked-error-text.js'
import { isInactiveFiberState, MultiAccountRefreshScheduler } from './refresh-scheduler.js'
import { hasLegacyNamespaceRegistration, settingsOf, suppressAutoSettingsPage } from './settings-compat.js'
import { DEFAULT_BODY_LIMITED_IMAGE_MAX_BYTES, type ImageRequestTarget } from './image-budget.js'
import { buildRaccoonNickname, registerJetHubRpc, type JetHubAuthLike, type ModelCatalogSource } from './jet-hub-rpc.js'
import { ALL_PRODUCTS, CODEBUDDY, WORKBUDDY } from './product.js'
import { mountOpenAiGateway } from './openai-gateway/index.js'
import { installLoopResume } from './loop-recovery.js'
import { installRateLimitResume } from './rate-limit-resume.js'
import { setRequestIntervalConfigSource } from './rate-limit.js'
import { installWebNative } from './web-native.js'
import {
  attachTokenLedgerStore,
  reportLedgerAccount,
} from './token-ledger.js'
import { createTokenLedgerStore } from './token-ledger-store.js'
/**
 * ⚠️ **别当成死 import 删掉**（2026-11-21 实测教训）：
 * `tests/unit/buddy-permanent-lock.spec.ts` 的「导入选号器（漏 import 就等于没接）」
 * 断言的就是本行文本 —— 删掉它该用例当场变红，而 `tsc` 不报错
 *（`noUnusedLocals` 未开）。删之前先 `grep -rn "buddy-balance-rank" tests/`。
 */
import { buddyExpiringWindowDays } from './buddy-balance-rank.js'
import { resolveCreditWindow, safeCreditWindowReader } from './credit-window.js'
import { BuddyBalanceSelector } from './buddy-balance-selector.js'
import type { BuddyNoAccountReason } from './buddy-balance-selector.js'
import type { LoomyNoAccountReason } from './loomy-balance-selector.js'
import { createCredentialResolver, NO_FREE_MODEL } from './credential-resolver.js'
import { decideSubagentStart, registerSubagentStartIfNeeded } from './subagent-start.js'
import { LOBSTERAI } from './lobsterai-product.js'
import { QODER, QODER_CN } from './qoder-product.js'
import { TRAE } from './trae-product.js'
import { CLINE } from './cline-product.js'
import { configureDeadModelStore, withDeadModelPruning } from './dead-model-store.js'
import { configureStrongestReasoningEnabled } from './reasoning-default.js'
import { createReasoningPreferenceStore } from './reasoning-preferences.js'
import { configureAutoOpenBrowserEnabled, createLoginPreferenceStore } from './login-preferences.js'
import type { CodeArtsCredential, BuddyCredential } from './types.js'
import type { LobsteraiCredential } from './lobsterai.js'
// 「锁定永久积分」的余额分档需要各家的余额查询函数：分档判据
// （`splitBuddyCreditsByExpiry`）只读通用的 `packages[].{active, remaining,
// deductionEndTime}`，故把各家的 fetch 指给同一个选择器即可（见各自接线处）。
//
// ⚠️⚠️ **每条腿都要接两样**（2026-10-21 真实报障，Qoder）：
//   - `fetchBalance`（薄封装，`CreditBalance | null`）—— 分档器读它算桶；
//   - `fetchBalanceDetailed`（带 `error`）—— 锁定时那句报错用它说**为什么**查不到。
//
// 只接 `fetchBalance` 的后果不是报错，而是**把可操作的原因换成一句无从下手的猜测**：
// 用户看到「余额查询失败（凭据失效或响应异常）」于是去查凭据，真实原因却是网络不通
// （Qoder 国际版 `openapi.qoder.sh` 被 SNI 阻断时**每次都**查不到，耗时 ~10.8s）。
// 而**同一个插件**的 Jet Hub 面板走 `credits.balances`，早就用详细变体报出了
// 「连不上 https://openapi.qoder.sh（UND_ERR_CONNECT_TIMEOUT）…请导出 HTTPS_PROXY」
// —— 两条腿口径不一致 = 同一语义两套判据（AGENTS.md 首条红线）。
//
// ⚠️ 因此下面每家的注释里那句「**不要**在选号路径上改调 Detailed」已**作废**：
// 那句话成立的前提是「选号只要余额、不要原因」，而锁定状态下**必须**有原因才能
// 让报错指向正确方向。详细变体是薄封装的严格超集（同样能拿到 `balance`）。
import { fetchLobsteraiCreditBalance } from './lobsterai-credits.js'
import { fetchTraeCreditBalance, fetchTraePayIdentity } from './trae-credits.js'
import { TraeModelAccess } from './trae-model-access.js'
// ⚠️ Qoder **两站**的 `fetchQoderCreditBalance`（2026-10-20，同为「永久积分锁定」新增）：
//    它只吃 `QoderCredential`、且**第三个参数才是 `fetcher`**（与 minimax / astudio
//    那两份的 `(credential, fetcher, product)` 顺序不同，别照抄）。
//    ⚠️⚠️ 两站**必须各传自己的 product**：`QODER` 指向 `openapi.qoder.sh`、
//    `QODER_CN` 指向 `openapi.qoder.com.cn` —— 传错会让选号读到对方站点、
//    余额恒查不到（未锁定 ⇒ 换号优化静默失效；锁定 ⇒ 永远报「没有可用账号」）。
//
//    ⚠️ `fetchQoderBalanceDetailed` 是**同一次请求**的带原因变体（可选 `timeoutMs`），
//    两家 selector 都接了它 —— 详见上面那段长注释。
import { fetchQoderBalanceDetailed, fetchQoderCreditBalance } from './qoder-credits.js'
// ⚠️ astudio 的 `fetchAstudioCreditBalance` 是 2026-10-20 为「永久积分锁定」新增的
//    薄封装（压平 `fetchAstudioBalanceDetailed` 的 `{balance, error?}` 成
//    `CreditBalance | null`）。两个变体**都接**（见上方长注释），选号器优先用 Detailed。
import { MagicrewAuth } from './magicrew-auth.js'
import type { MagicrewCredential } from './magicrew-auth.js'
import { fetchMagicrewBalance, fetchMagicrewBalanceDetailed } from './magicrew-credits.js'
import { MagicrewService } from './magicrew.js'
import { MAGICREW, MAGICREW_INTL } from './magicrew-product.js'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from './qwenwork-product.js'
import { QwenworkAuth } from './qwenwork-auth.js'
import { QwenworkAdapter, registerQwenworkLlm } from './qwenwork-adapter.js'
import { type QwenworkCredential } from './qwenwork.js'
import type { MagicrewProduct } from './magicrew-product.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { fetchAstudioBalanceDetailed, fetchAstudioCreditBalance } from './astudio-credits.js'
// ⚠️ MiniMax 两站的 `fetchMinimaxCreditBalance`（2026-10-20，同为「永久积分锁定」新增）：
//    它是 `fetchMinimaxCreditBalanceDetailed` 的薄封装。两个变体**都接**。
import { fetchMinimaxCreditBalance, fetchMinimaxCreditBalanceDetailed } from './minimax-credits.js'
import type { QoderCredential } from './qoder.js'
import type { TraeCredential } from './trae.js'
import type { ClineCredential } from './cline.js'
import type { LoomyCredential } from './loomy.js'
// ⚠️ 2026-10-16：loomy 选号吃共享读数时需要 `CreditBalance` 形状（两池）。
import { fetchCreditBalance, type CreditBalance } from './credits.js'
// ⚠️ AutoClaw 两站（2026-10-21，用户要求「补锁定开关」）：`fetchAutoclawCreditBalance`
//    是 `fetchAutoclawBalanceDetailed` 的薄封装。两个变体**都接**（见上方长注释）。
//    ⚠️ 它的第二参是 `options?: AutoclawCreditsOptions`（`{ product, fetcher? }`），
//    与 qoder 那份的 `(credential, product)` 位置顺序**不同**，别照抄。
import { fetchAutoclawBalanceDetailed, fetchAutoclawCreditBalance } from './autoclaw-credits.js'
import type { RaccoonCredential } from './raccoon.js'
import { MinimaxAuth } from './minimax-auth.js'
import { MinimaxModelAccess } from './minimax-model-access.js'
import { registerMinimaxLlm } from './minimax-adapter.js'
// ⚠️ 2026-10-24 本地试验版：journal 落盘根目录（`~/.dsh`，与 state.json 同源）。
import { resolveJetHubHome } from './jet-hub-store.js'
// ⚠️ MiniMax 国际站的**账号出口代理**解析器（与 gemini 同款：实例住在被依赖
//    方向的下游，避免 `index → jet-hub-rpc → index` 的 ESM 环 —— 那条环会把
//    引用变成 TDZ ⇒ 静默恒直连）。
//
import { minimaxIntlFetchForAccount, setMinimaxProxyPool } from './minimax-proxy.js'
import { MINIMAX, MINIMAX_INTL } from './minimax-product.js'
// ⚠️ `PROVIDER_REGISTRY` 供 namespace 清单派生（`registerProviderSettings` 的实参）；
//    `descriptorOf` 供**能力注册表**逐项取元数据（见下面的注册段）。
//    brief 原稿称「Task 1 已加过 `descriptorOf`，合并进同一行」，实测**没有** ——
//    故 Task 2 才把它并进本行。
import { PROVIDER_REGISTRY, descriptorOf } from './provider-registry.js'
import { registerProviderRuntime, registerBalanceCache, releaseProviderRuntimes, expiryOf, runtimeOf, wiredRefreshTargets, type ProviderRuntime } from './provider-runtime.js'
// ⚠️ Task 8：探测适配器的**构造**从 `account-probe.ts` 搬到本文件（注册处）——
//    那里已改为查注册表，未登记则抛错（不再有 `else` 兜底交给 CodeArtsAdapter）。
//    ⇒ 这里需要**全部**会写 `modelRateLimits` 的适配器类（含 loomy / raccoon，
//    旧链漏了它们 = 同型缺陷第 5 次）。
//    ⚠️ **刻意不写「几家」**：本句原写「全部 **10 家**」，实测那只是**紧邻下面
//    这一段**导入的类数（10）—— 而 `OpencodeAdapter` 的导入在更下面的独立一行
//    （它同时供 `registerOpencodeLlm` 用），于是「会写标记的适配器类」实为 **11**；
//    按**家**展开则是「每个会写标记的家」（数字会随 provider 增减腐坏，别写）。
//    ⇒ 权威清单与判据见 `probeById` 自己的头注释，别在这里写数字。
import { BuddyAdapter } from './buddy-adapter.js'
import { LobsteraiAdapter } from './lobsterai-adapter.js'
import { QoderAdapter } from './qoder-adapter.js'
import { ClineAdapter } from './cline-adapter.js'
import { ZcodeAdapter } from './zcode-adapter.js'
import { TraeAdapter } from './trae-adapter.js'
import { CodeArtsAdapter } from './llm-adapter.js'
import { GeminiAdapter } from './gemini-adapter.js'
import { LoomyAdapter } from './loomy-adapter.js'
import { MinimaxAdapter } from './minimax-adapter.js'
import { RaccoonAdapter } from './raccoon-adapter.js'
// ===== Accio（阿里）=====
// ⚠️ `AccioAuth` / `AccioAdapter` / `ACCIO` 与其余 provider **平行而非继承**：
//    它的信封是 Gemini 风格（snake_case）、token 在 **body**（放 Authorization
//    头恒流内 402）、且**不需要** SecurityGuard 签名（实测不带 `pctb-x-*` 同样 200）。
//    详见 `docs/agent-notes/providers-accio.md`。
import { AutoclawAuth } from './autoclaw-auth.js'
import { registerAutoclawLlm } from './autoclaw-adapter.js'
import { AUTOCLAW, AUTOCLAW_INTL } from './autoclaw-product.js'
import { isAutoclawUuidUserId, type AutoclawCredential } from './autoclaw.js'
import { AccioAuth } from './accio-auth.js'
import { AccioAdapter, registerAccioLlm } from './accio-adapter.js'
import { ACCIO } from './accio-product.js'
import type { AccioCredential } from './accio.js'
// AStudio（讯飞 AstronStudio）：直连上游 MAAS。**没有 OAuth 授权页** —— 推理凭据是
// 本机客户端登录后明文落盘会话的一份拷贝（见 astudio-auth.ts 模块头）。
// 本家符号分属四个模块：auth 服务在 astudio-auth.ts、适配器注册在 astudio-adapter.ts、
// 产品常量在 astudio-product.ts、纯函数与凭据类型在 astudio.ts。
import { AstudioAuth } from './astudio-auth.js'
import { registerAstudioLlm } from './astudio-adapter.js'
import { ASTUDIO } from './astudio-product.js'
// ⚠️ 类型必须在**类型位置**导入：`verbatimModuleSyntax` 下漏了它会在
//    `resolveAstudioCredentialByRef` 的返回标注处报 TS2552（2026-10-20 实测）。
import type { AstudioCredential } from './astudio.js'
// ⚠️ **本 fork 独有**的 provider（上游 rc.11 仍无 modelscope）。
// 见 `docs/agent-notes/providers-modelscope.md` 与 `src/modelscope-product.ts` 模块头的逐条出处表。
import { ModelscopeAuth } from './modelscope-auth.js'
import { isModelscopeSlotCoolingDown, ModelscopeAdapter, registerModelscopeLlm } from './modelscope-adapter.js'
import { MODELSCOPE, type ModelscopeRegion } from './modelscope-product.js'
import { modelscopeModelsUrl, modelscopeHeaders, type ModelscopeCredential } from './modelscope.js'
// 腾讯 Marvis（2026-11-09）。OpenAI 兼容 + OAuth 授权码（QQ / 微信），
// 目录**只有**一条（上行槽位 `deepseek-v4-pro-external`；上游无目录端点），
// 余额与推理同一个 host。
// 见 `src/marvis-product.ts` / `src/marvis-adapter.ts` 模块头。
import { MarvisAuth } from './marvis-auth.js'
import { MarvisAdapter, registerMarvisLlm, type MarvisSlot } from './marvis-adapter.js'
import { MARVIS } from './marvis-product.js'
import { orderMarvisSlots } from './marvis-slots.js'
import { parseMarvisCredential, type MarvisCredential } from './marvis.js'
// ⚠️ **本 fork 独有**的 provider（上游 rc.11 仍无 qiniu）。七牛云 AI 与 modelscope
// **同格**：OpenAI 兼容 + 长期有效的静态 API Key（无 refresh、无余额端点），
// 故整套实现是 modelscope 范式的镜像。见 `src/qiniu-product.ts` 模块头的出处表。
import { QiniuAuth } from './qiniu-auth.js'
import { QiniuAdapter, registerQiniuLlm } from './qiniu-adapter.js'
import { QINIU } from './qiniu-product.js'
import { qiniuModelsUrl, qiniuHeaders, type QiniuCredential } from './qiniu.js'
// MonkeyCode（`monkeycode` / `monkeycodeintl`，2026-11-02）：**本 fork 独有**。
// 无 OAuth，但**主路径是浏览器登录**（`loginViaBrowser()` 开窗读 cookie；四审
// H-3 更正：此前这里写成「粘贴静态 Key、无登录」），粘贴 Key 只是备用入口。
// 协议层是 **Anthropic Messages**（两条通道都是），故消息/SSE 复用
// `src/minimax-messages.ts`。
// ⚠️ 两条通道的**模型清单来源不同**：白泽有 `GET /v1/models`（动态拉、
// 失败回退内置表），网关**没有列出接口**（405）⇒ 用 `MONKEYCODE_GATEWAY_MODELS`。
import { MonkeycodeAuth } from './monkeycode-auth.js'
import { MonkeycodeAdapter, registerMonkeycodeLlm } from './monkeycode-adapter.js'
// 豆包（doubao，2026-11-22）：网页端私有协议适配器（额度/模型目录/对话）。
import { registerDoubaoLlm, type DoubaoAdapter } from './doubao-adapter.js'
// TeleAgent（天翼 AI，2026-12）：v1 两轮 HMAC 签名 + 静态九档模型 + 积分/签到。
import { registerTeleagentLlm, type TeleagentSlot } from './teleagent-adapter.js'
import { TELEAGENT } from './teleagent-product.js'
import { parseTeleagentCredential } from './teleagent.js'
// Freecode（freecode.sh，2026-12）：只读官方桌面端本地中继配置，不保存账号凭据。
import { registerFreecodeLlm } from './freecode-adapter.js'
import { FREECODE } from './freecode-product.js'
import { MONKEYCODE, MONKEYCODE_INTL, type MonkeycodeProduct } from './monkeycode-product.js'
// 百智云（`baizhi`，2026-11-02）：凭据是长期静态 `sk-…`（实测 67 位），**主路径**
// 是浏览器登录后从「大模型商店」取
// （`https://ai-models.app.baizhi.cloud/console/api-keys`，四审 H-3 更正：此前
// 这里写成「用户手工粘贴」），手工粘贴只是备用；直连
// `https://ai-models.app.baizhi.cloud/api/anthropic`（Anthropic Messages 协议），
// **按量计费**、无每日额度/签到 —— 与 MonkeyCode 两站是不同产品线。
import { BaizhiAuth } from './baizhi-auth.js'
import { BaizhiAdapter, registerBaizhiLlm } from './baizhi-adapter.js'
import { BAIZHI } from './baizhi-product.js'
import type { BaizhiCredential } from './baizhi.js'
import {
  monkeycodeHeaders,
  monkeycodeGatewaySignature,
  monkeycodeSigningPrompt,
  type MonkeycodeCredential,
} from './monkeycode.js'
// ⚠️ AgnesCode（`agnescode` / `agnescodeintl`，2026-11-19）：**本 fork 独有**。
//    与 MonkeyCode 的**本质不同**：凭据不是可粘贴的 API Key，而是桌面客户端
//    `AgnesCode` 的本机会话（Chromium os_crypt + DPAPI）⇒ 账号入口是「导入
//    本机登录态」，且 `bffPublicBaseUrl` 是**每账号数据**（绝不硬编码）。
import { AgnescodeAuth } from './agnescode-auth.js'
import { AgnescodeAdapter, registerAgnescodeLlm, type AgnescodeSlot } from './agnescode-adapter.js'
import { AGNESCODE, AGNESCODE_INTL, type AgnescodeProduct } from './agnescode-product.js'
import { agnescodeSessionExpired, fetchAgnescodeSubscription, parseAgnescodeCredential, trustAgnescodeBffBase } from './agnescode.js'
import { TodayAuth } from './today-auth.js'
import { TodayAdapter, registerTodayLlm, selectUsableTodaySlots, type TodaySlot } from './today-adapter.js'
import { TODAY, TODAY_INTL, type TodayProduct } from './today-product.js'
import { parseTodayCredential } from './today.js'
// QuWork（`quwork`，2026-12-08）：基于 DSH 的 AI 工作台，模型网关是标准
// OpenAI 兼容；账号入口是网页登录（`quwork.cn/chat/login`），登录后从
// localStorage 读回 `llm_token`。
import { QurworkAuth } from './qurwork-auth.js'
import { QurworkAdapter, registerQurworkLlm } from './qurwork-adapter.js'
import { QURWORK } from './qurwork-product.js'
import { qurworkHeaders, qurworkModelsUrl, type QurworkCredential } from './qurwork.js'
// DevEco Code（`deveco`，2026-12-12）：华为 DevEco Studio 的**内置免费模型通道**。
// 与 codearts 同为华为系，但**协议完全不同源**：codearts 走云侧
// `SDK-HMAC-SHA256` 签名 + STS 换证；本家是浏览器 OAuth（tempToken → 裸 JWT →
// accessToken）+ 长期 JWT 续期 + 自研 SSE ⇒ 独立适配器，不共用实现
//（`AGENTS.md` 的「编排可抽象，协议不抽象」）。
import { DevecoAuth } from './deveco-auth.js'
import { DevecoAdapter, registerDevecoLlm } from './deveco-adapter.js'
import { DEVECO } from './deveco-product.js'
import {
  devecoAuthHeaders,
  devecoModelConfigUrl,
  isDevecoCredential,
  parseDevecoCredential,
  type DevecoCredential,
} from './deveco.js'
import type { ZcodeCredential } from './zcode.js'
import { GEMINI_DEFAULT_PROJECT, GEMINI_SESSION_LANE_SMOKE } from './gemini.js'
import { createProviderCredits, creditsOf } from './provider-credits.js'
import { createProviderOnboarding, onboardingOf } from './provider-onboarding.js'
import type { MinimaxCredential } from './minimax.js'
import { GeminiAuth } from './gemini-auth.js'
import { registerGeminiLlm } from './gemini-adapter.js'
import { GEMINI } from './gemini.js'
// OfficeAce（华为 ModelArts MaaS 云端直连）：适配器 + 产品配置 + 鉴权模块
//（登录 / 推理 / 续期 / 余额 / 倍率全部直连云端，**不依赖 OfficeAce 客户端**）。
import { registerOfficeAceLlm } from './officeace-adapter.js'
import { OFFICEACE } from './officeace-product.js'
import * as officeaceAuth from './officeace-auth.js'
// Codely（Unity 团结引擎）：目录 + 推理都已接通（推理 2026-10-20 起走 HTTP
// 自签直连，`codely-sign.ts`；`CodelyAdapter` 同时供 `probeById` 探测用）。
import { CodelyAdapter, registerCodelyLlm } from './codely-adapter.js'
import { CODERLY } from './codely-product.js'
import { CODELY_PROVIDER_ID, readCodelyCredential, type CodelyCredential } from './codely-auth.js'
// 「锁定永久积分」在 officeace 上的**唯一执行实现**（issue IKLTHB 第 ① 条：
// 该渠道登记了 `permanentLock: true`，而原先全仓没有任何代码读这张锁定表）。
import { createOfficeAceCredentialProvider } from './officeace-lock.js'
import type { GeminiCredential } from './gemini.js'
import { createGeminiSigStore } from './gemini-sigstore.js'
import { OpencodeAdapter, registerOpencodeLlm } from './opencode-adapter.js'
import { AUTO_PROVIDER, registerAutoLlm } from './auto-adapter.js'
import { AggregateAliases } from './aggregate-aliases.js'
import { AGGREGATE_PROVIDER, registerAggregateLlm } from './aggregate-adapter.js'
// ⚠️ `createExpiryProbe` 从**底座**导入，不是从 `aggregate-adapter.js`
//（它定义在 `aggregate-expiry.ts`，理由见该文件与 Task 7 的 Files 说明）。
import { createExpiryProbe } from './aggregate-expiry.js'
// ⚠️ 共享余额读数缓存（2026-10-15，规格 §5.7）：装配层建**一个**实例，
//    `credits.balances` 端点与 buddy 系四家的折算共用它（见下面 `balanceCache` 的长注释）。
import { balanceReadingFromDetailed, createBalanceCache, createBalanceRefresher, REFRESH_PERIOD_FALLBACK_MS, type BalanceCacheEntry } from './balance-cache.js'
// ★ 余额读数的磁盘缓存（SWR 的写盘调度）：三个写盘时机见下方接线处。
import { forgetSubagentParent, isSubagentSession, rememberSubagentParent, subagentParentCount } from './subagent-rotation.js'
import { BALANCE_DISK_FLUSH_INTERVAL_MS, flushDisk as flushBalanceDisk, primeFromDisk as primeBalanceDiskCache } from './balance-disk-cache.js'
// ⚠️ 模型目录的后台刷新器（用户 2026-10-18 要求：20 分钟定时更新）。
//    与余额刷新器**共用同一套骨架**（武装 + 单飞 + 幂等），但**不复用实例** ——
//    余额缓存 key 是 `(provider, accountId)`、目录的 key 是 provider，语义不同。
import { createCatalogRefresher } from './model-catalog.js'
import { createPromotionEdgeBroadcaster } from './promotion-edge-broadcast.js'
// ⚠️ 中止判据复用适配器的**共享实现**（`aggregate-adapter.ts` 的 `isAbortLike`）：
//    本仓库已有 4 份同义实现，装配层不该再添第五份。
import { isAbortLike as isAbortLikeError } from './aggregate-adapter.js'
import { createProviderExpiry } from './provider-expiry.js'
// ⚠️ opencode 的 RPC 由 `jet-hub-rpc.ts` 的 handleMethod 统一分派
// （它调 handleOpencodeRpc），本文件**不再**单独注册端点 —— 详见
// `opencode-rpc.ts` 模块头「为什么是被主 switch 调用」。
import {
  ensureDefaultAnonymousSlot, listIdentitySlots, poolEntrySnapshot,
} from './opencode-auth.js'
import { OPENCODE } from './opencode-product.js'
import type { OpencodeCredential } from './opencode.js'
import { MODELS_DEV_TTL_MS, primeModelsDev, refreshModelsDev } from './models-dev-cache.js'
import { invalidateOpencodeCapabilities } from './opencode-capability.js'
import { closeAllProxyDispatchers } from './opencode-proxy.js'
import {
  PROXY_SUPPORTED_CHANNELS,
  getActiveNetworkConfig,
  initNetworkConfig,
  resolveEffectiveProxy,
  sanitizeNetworkPanelSettings,
} from './network-config.js'
import { activateNetworkPanelSettings } from './network-settings-rpc.js'
import {
  clearChannelAccountProxyLookups,
  closeAllChannelTransports,
  getChannelFetcher,
  registerChannelAccountProxyLookup,
} from './channel-http-client.js'
import { execFile } from 'node:child_process'
import { resolveServiceName } from './service-name.js'

/**
 * 懒加载的 OpenCode UA：首个请求要发时才探测本机 opencode 版本，探测一次即缓存。
 *
 * ⚠️ 拿不到**不阻塞、不抛错**，回退 `OPENCODE.defaultUserAgent`：UA 只是一个伪装
 * 维度，服务端并未校验其真实性（opencode2dsh 实测），不值得为此延迟启动。
 * 探测最多等 2 秒；本机没装 opencode 是**正常情况**（匿名通道照样能用）。
 * ⚠️ 用 `execFile` 而非 `exec`：**不经过 shell**，参数不会被解释；带
 * `windowsHide` 免得在 Windows 上闪一个黑框。
 * ⚠️ 缓存 Promise 而非结果：并发首请求只会 spawn 一次探测进程。
 */
function lazyOpencodeUserAgent(): () => string {
  let pending: Promise<string> | undefined
  return () => {
    pending ??= new Promise<string>((resolve) => {
      execFile('opencode', ['--version'], { timeout: 2000, windowsHide: true }, (_err, stdout) => {
        resolve(typeof stdout === 'string' ? stdout : '')
      })
    })
      .then((out) => {
        const version = out.match(/(\d+\.\d+\.\d+)/)?.[1]
        return version === undefined ? OPENCODE.defaultUserAgent : `opencode/${version}`
      })
      .catch(() => OPENCODE.defaultUserAgent)
    // 同步取值：缓存命中时立刻有值；未命中时用产品默认（不阻塞首个请求）。
    let cached = OPENCODE.defaultUserAgent
    void pending.then((ua) => { cached = ua })
    return cached
  }
}

/**
 * 拉取 Zen 模型目录的超时（毫秒）。
 *
 * ⚠️ 桌面版实测：到 `opencode.ai` 的 fetch 可能**永不 settle**（宿主网络
 * 异常），而 `loadOpencodeCatalog` 的兜底分支只有在内层 Promise **结束**
 * 后才可能执行。挂死时模型列表与用量徽标会同时空白（用户报障 2026-10-02）。
 * 8 秒足够覆盖正常路径（实测首字节 720ms 量级），又不会让 UI 干等太久。
 */
const OPENCODE_CATALOG_TIMEOUT_MS = 8_000

export { resolveGatewayModelId } from './openai-gateway/model-id.js'

export const name = 'codearts-auth'
// `connection` 刻意不列入静态 inject：它只由 Web bundle（dsh-client-connection）
// 提供，headless/CLI profile 里并不存在。静态 inject 会让本插件在那些 profile
// 里永久 pending，进而让整个 profile 以
// "plugin tree failed to load: 1 entry did not activate" 启动失败
// —— chicheng-cron 的 skill/agent 任务正是通过 `dsh --profile headless` 运行的，
// 会因此全部 exit 1。Jet Hub 的 RPC 端点在 Web 下通过 apply 内的可选注入挂载，
// 其余 profile 只是不注册该端点。
export const inject = ['credentials', 'commands', 'llm']

/**
 * 插件 Config schema。
 *
 * ⚠️ **DSH 0.1.7-rc.1 起，settings 表单的命名空间就是 profile 条目 id**
 * （本插件的条目 id 是 `codearts-auth`），且只投影本条目 Config 中标记了
 * `.volatile()` 的字段。因此这里保留一个 `providers` 映射：
 * - **历史**：它曾是各 provider 用 `registerConfigurableProviders({ settingsNs })`
 *   声明时的落地位置，模型设置页据此把它们判定为「已配置」（判据见
 *   `dsh-client-ui-settings-models` 的 `configured`）。**2026-10-01 起本插件不再
 *   声明可配置 provider**（见 `llm-register-compat.ts` 模块头），该映射因此没有
 *   消费者，保留它只为不改变 `settings.describe()` 的既有形状；
 * - 本插件的凭据与账号管理**不**走这里（那是 Jet Hub 的账号池 +
 *   `ctx.credentials`），故该字段只承接一个宽松映射，不参与业务读取。
 *
 * 必须是 schemastery schema：`SettingsForms.describe()` 会对每个注册项调用
 * `schema.toJSON()`，传入裸函数（`(value) => ...`）会让它抛
 * `TypeError: ... .toJSON is not a function`，进而使所有依赖 settings 的界面
 * （模型设置页、sidebar 的 settings.get/shell.get）全部失败。
 */
export const Config = Schema.object({
  providers: Schema.dict(Schema.any()).default({}).volatile(),
})

/**
 * 注册 provider 配置 namespace（**仅老契约需要**）。
 *
 * - **≤0.1.6**：`ctx.settings` 允许插件注册任意 namespace，六个 provider 各占
 *   一个（`llm-buddy` / `llm-workbuddy` / ...）。注册缺失会让模型设置页在
 *   `refFor → deriveKeyRef(provider)` 处以
 *   `provider.toUpperCase is not a function` 崩溃，故注册后回读 `describe()` 自检。
 * - **0.1.7-rc.1**：settings 换成 `SettingsForms`，**没有 `register`**，命名
 *   空间只能是 profile 条目 id —— 此时不再（也无法）注册。这里刻意**静默跳过**：
 *   旧实现在这条分支上会打一条误导性的
 *   「settings 服务不可用」告警（启动日志实证）。
 *
 * ⚠️ **2026-10-01 起各 provider 不再声明为可配置 provider**（`settingsNamespaceFor`
 * 因此没有调用方），模型设置页不再有这些 namespace 的消费者 —— 这份注册此后只影响
 * ≤0.1.6 的老契约 profile，属遗留行为，本次未一并删除。
 */
function registerProviderSettings(ctx: Context, ...namespaces: string[]): void {
  const settings = settingsOf(ctx)
  if (!hasLegacyNamespaceRegistration(settings) || settings?.register === undefined) return
  for (const ns of namespaces) {
    try {
      settings.register(ns, Config)
    } catch (error) {
      ctx.logger.warn(`[codearts-auth] settings namespace "${ns}" 注册失败: ${String(error)}`)
    }
  }
  // 回读确认：模型设置页要求 settingsNs 真实存在于 describe() 中。
  // 注意：describe() 会遍历所有已注册 namespace 并调用各自 schema 的
  // toJSON()/redactSecrets()，任一注册项的 schema 不合规都会让整条调用抛错。
  // 因此这里必须把异常打出来，而不是静默吞掉。
  try {
    const descriptors = settings.describe?.({ redactSecrets: true }) ?? []
    const registered = descriptors.map(v => v.ns)
    const missing = namespaces.filter(ns => !registered.includes(ns))
    if (missing.length > 0) {
      ctx.logger.warn(`[codearts-auth] provider namespace 未生效: ${missing.join(', ')}`)
    }
    ctx.logger.info(`[codearts-auth] settings.describe ok, namespaces: ${registered.join(', ')}`)
  } catch (error) {
    ctx.logger.error(
      `[codearts-auth] settings.describe 失败（将导致模型设置页/sidebar settings API 不可用）: `
      + `${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    )
  }
}

/**
 * 图片附件桥接：把持久化图片读成原始字节供适配器内联。
 *
 * 用 `ctx.get` 而非 `inject` —— 附件服务缺失时 provider 仍可正常加载，

 * 只是收到图片时报 UNSUPPORTED_CONTENT。三个 provider 共用本实现：
 * 两个 CodeBuddy 系产品（CodeBuddy / WorkBuddy）共用同一后端与协议；
 * LobsterAI 的图片形态同为 OpenAI 兼容的 `image_url` data URL
 * （2026-09-17 实测服务端接受并正确识别内容）。

 */
export function makeReadImage(ctx: Context) {
  return async (attachment: unknown): Promise<{ data: Uint8Array; mediaType: string }> => {
    const attachments = ctx.get('attachments') as
      { readImage?: (ref: never) => Promise<{ data: Uint8Array; ref: { mediaType: string } }> } | undefined
    if (attachments?.readImage === undefined) {
      throw new Error(
        'codearts-auth: 附件服务（attachments）不可用，无法把图片内联进请求；'
        + '请确认当前 profile 已装载 @deepseek-ai/dsh-attachment-local。',
      )
    }
    const stored = await attachments.readImage(attachment as never)
    return { data: stored.data, mediaType: stored.ref.mediaType }
  }
}

/**
 * 图片「请求版本」桥接（issue !IKITT9）。
 *
 * 走 `ctx.attachments.readImageRequest(ref, target)`：由附件服务按目标尺寸与
 * 字节目标产出**确定性、可缓存**的缩放版本（alpha 走 WebP、不透明走 JPEG、
 * 85/75/60 质量阶梯），适配器只负责选目标。
 *
 * ⚠️ **任何不可用都返回 `undefined`，绝不抛错**，调用方据此回退原图。三种
 * 真实成因都必须容忍，否则「加上缩放」本身会变成新的故障源：
 *
 * 1. 宿主 profile 没装附件服务，或该版本没有 `readImageRequest`（老契约）；
 * 2. 附件后端明确拒绝投影（`ATTACHMENT_PROJECTION_UNSUPPORTED`）；
 * 3. 派生过程中的其它错误（缓存不可写、字节校验失败…）。
 *
 * 回退方向是刻意选 conservative 的一侧：宁可发一张大图（顶多触发网关的
 * 图片 token 上限），也不能因为「想缩图」而把一次本来能成功的请求打死。
 */
export function makeReadImageRequest(ctx: Context) {
  return async (
    attachment: unknown,
    target: ImageRequestTarget,
  ): Promise<{ data: Uint8Array; mediaType: string } | undefined> => {
    const attachments = ctx.get('attachments') as {
      readImageRequest?: (
        ref: never,
        requestTarget: never,
      ) => Promise<{ data: Uint8Array; mediaType?: string; attachment?: { mediaType?: string } }>
    } | undefined
    if (attachments?.readImageRequest === undefined) return undefined
    try {
      const projected = await attachments.readImageRequest(attachment as never, {
        ...target,
        maxImageBytes: target.maxBytes,
        imageTargetBytes: Math.max(1, Math.floor(target.maxBytes * 0.85)),
      } as never)
      const mediaType = projected.mediaType ?? projected.attachment?.mediaType
      if (mediaType === undefined) return undefined
      return { data: projected.data, mediaType }
    } catch (error) {
      // 只记日志、随后回退原图：缩放是优化，不是请求的前置条件。
      ctx.logger?.warn?.(
        '[jet-hub] 图片请求版本派生失败，回退原图：'
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }
}

/**
 * **AutoClaw 存量账号自愈**：先补齐 `user_id`，再按它去重。
 *
 * ## 为什么要「先补齐」（两轮失败才换来这一步）
 *
 * 用户三次报障「同一账号被加了 3 次」。实测三条凭据的字段形态**不一致**：
 *
 * | ref | 凭据 `user_id` | JWT `user_id` | JWT `guid` |
 * |---|---|---|---|
 * | `A6539467` | —（无该字段） | `839684` | `""`（空串） |
 * | `D6BF9EB2` | —（无该字段） | `839684` | `""`（空串） |
 * | `A3C56DD6` | `7c54a9a…`（UUID） | `839684` | `""`（空串） |
 *
 * 即存在两个**互不相通**的 id 空间：
 *
 * - **UUID**（`7c54a9acc…`）= 账号主键，服务端 `user-profile` 与凭据字段都用它；
 * - **`numericUserId`**（`839684`）= JWT 的 `user_id`，纯数字。
 *
 * 「字段优先、JWT 兜底」会让前两条落到 `839684`、第三条落到 UUID
 * ⇒ **分裂成两组、一条都去不掉**（用户二次报障「怎么还是在啊」的直接原因）。
 *
 * ## 定稿做法
 *
 * 1. 逐条 ref 调 `POST /userapi/v1/user-profile`（实测三条都拿回同一个 UUID），
 *    把 `user_id` **写回凭据**；
 * 2. 补齐后全池统一按 `user_id` 分组去重（`dedupeByCredentialField`）。
 *
 * ⚠️ 全程**尽力而为**：单条补齐失败只跳过该条、记 warn，绝不让启动失败。
 * ⚠️ 网络请求按 8s 超时，N 条串行最坏 N×8s —— 但它是 `void` 起的，
 *    不阻塞插件启动，也不阻塞用户第一条消息。
 */
async function autoclawSelfHeal(
  pool: AccountPool,
  ctx: Context,
): Promise<void> {
  // ⚠️⚠️ **读池本身也会抛**（2026-10-20 合并审计补记，实测有牙）：
  //    `AccountPool.listAccountsByProvider()` → `readAccounts()` → `ensureLoaded()`
  //    → `SettingsStore.load()` 在 scope 尚未就绪时抛 `TypeError`。原先只有
  //    **per-条目** 的 try 包住循环体，读池这一句在 try **之外** ⇒ 一抛就是
  //    **未捕获 rejection**（Node 默认 `--unhandled-rejections=throw`），
  //    全量单测实测 52 条 `Unhandled Rejection`。
  //    自愈是**尽力而为**：任何失败都只能记 warn，绝不能让启动失败。
  let entries: ReturnType<AccountPool['listAccountsByProvider']>
  try {
    entries = pool.listAccountsByProvider('autoclaw')
  } catch (error) {
    ctx.logger?.warn?.(
      `[autoclaw] 账号自愈读池失败（不影响启动）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }
  if (entries.length < 2) return

  // ── ① 补齐 user_id（只补缺的那条）──
  for (const entry of entries) {
    try {
      const raw = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
      if (raw === undefined || raw.value.length === 0) continue
      const cred = JSON.parse(raw.value) as {
        access_token?: unknown
        device_id?: unknown
        user_id?: unknown
      }
      // ⚠️⚠️ **跳过条件必须是「已经是 UUID」，不能是「有值」**
      //    （2026-10-20 审计 P1，实测真缺陷）。
      //
      //    登录路径用 `readUserIdFromJwt()` 写回的 `user_id` 是**字符串形态的
      //    数字 id**（`String(839684)` ⇒ `"839684"`），原判据
      //    `typeof === 'string' && trim() !== ''` 对它**恒真** ⇒ 自愈从不为
      //    PR 之后新登录的账号补 UUID ⇒ 池里永久并存 `autoclaw:839684` 与
      //    `autoclaw:7c54a9a…` 两组 ⇒ 去重对混合池无效（PR 要修的症状原样存在）。
      //
      //    ⇒ 只有「已经是 UUID 主键」才算补齐完成。
      if (isAutoclawUuidUserId(cred.user_id)) continue

      const token = typeof cred.access_token === 'string' ? cred.access_token : ''
      const device = typeof cred.device_id === 'string' ? cred.device_id : ''
      if (token === '' || device === '') continue

      const ts = Math.floor(Date.now() / 1000).toString()
      const sign = createHash('md5').update(`${AUTOCLAW.appId}&${ts}&${AUTOCLAW.appKey}`).digest('hex')
      const resp = await getChannelFetcher(AUTOCLAW.id, entry.id)(`${AUTOCLAW.apiBase}/userapi/v1/user-profile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Appid': AUTOCLAW.appId,
          'X-Auth-TimeStamp': ts,
          'X-Auth-Sign': sign,
          'X-Lang': 'zh-CN',
          'X-Channel': 'official',
          'Authorization': `Bearer ${token}`,
          'X-Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ source_id: 'autoclaw', device_id: device }),
        signal: AbortSignal.timeout(8000),
      })
      if (!resp.ok) {
        ctx.logger?.warn?.(
          `[autoclaw] 账号 ${entry.id} 补齐 user_id 失败（HTTP ${resp.status}），跳过该条`,
        )
        continue
      }
      const json = (await resp.json()) as { code?: number; data?: { user_id?: unknown } }
      const userId = json.data?.user_id
      if (json.code !== 0 || typeof userId !== 'string' || userId.trim() === '') {
        ctx.logger?.warn?.(
          `[autoclaw] 账号 ${entry.id} 补齐 user_id 失败（code=${json.code}），跳过该条`,
        )
        continue
      }
      // ⚠️ 只改 `user_id` 一个键，其余凭据字段原样保留
      //    （access_token/refresh_token/device_id 一个字节都不能动）。
      await ctx.credentials.set(
        credentialRef(entry.credentialRef),
        JSON.stringify({ ...cred, user_id: userId.trim() }),
      )
      ctx.logger?.info?.(
        `[autoclaw] 账号 ${entry.id} 已补齐 user_id（${userId.trim().slice(0, 8)}…）`,
      )
    } catch (error) {
      ctx.logger?.warn?.(
        `[autoclaw] 账号 ${entry.id} 自愈异常（不影响启动）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // ── ② 按补齐后的 user_id 去重 ──
  // ⚠️ **不再给兜底解析器**：此时所有 ref 都应当有 UUID，
  //    若有（网络全失败），跳过总比误删好。
  const removed = await pool.dedupeByCredentialField('autoclaw', 'user_id')
  if (removed > 0) {
    ctx.logger?.warn?.(
      `[autoclaw] 已清理 ${removed} 条重复账号（同一账号被重复添加导致积分累加翻倍）`,
    )
  }
}

/**
 * 「重测」用的**探测适配器工厂**（Task 8）。
 *
 * ⚠️ 各家代码**逐字**从 `src/account-probe.ts` 的 `else if` 链搬来（含各自的
 * 注释）；那条链已删除，改为查本表（**未登记 ⇒ 抛可读错误**）。
 *
 * ## 谁必须在这里
 *
 * 判据是「该 provider 的适配器会不会写 `modelRateLimits`」（写了才有重测语义）。
 * 核对方式机械、不要靠记忆：
 *
 *     grep -n 'updateModelRateLimit(' src/*.ts        # 写点（池侧定义 + 各适配器直调）
 *     grep -n 'markLimited' src/*.ts                  # 适配器侧经回调注入的写点
 *
 * ⚠️ **两条都要跑**：实测多数适配器是**直调** `pool.updateModelRateLimit(...)`
 * （只有 `cline` / `opencode` 用 `markLimited` 这个名字），只看第二条会把
 * 大部分家漏掉。
 *
 * ⚠️ **不要在这里抄名单、也不要写「几家」**：本段曾写「会写标记的 provider 共
 * **13 家**」并紧跟 13 个名字，2026-10-11 加入 `minimax`（issue IKJW32）后当场过期
 * —— 这正是本文件自己记的「同一条事实的多份抄写必然漂移」的又一次实证。
 * 权威判据是上面那两条 grep；权威清单是 `tests/helpers/provider-sets.ts` 的
 * `WRITES_RATE_LIMIT_PROVIDERS`（守卫把它与源码写点**双向**比对，
 * 漏一家 / 多一家都点名变红）。本表必须**恰好**登记那份清单里的家。
 *
 * 登记史（只记形态、不记数字）：
 *
 * - **第 5 次** `loomy` / `raccoon`：旧 `else if` 链里**没有它们的分支** ⇒ 落入
 *   `else` 被交给「华为云 HMAC 签名」的 `CodeArtsAdapter`，而它们的限流标记
 *   （UTC+8 当日 24:00）**永远清不掉**。
 * - **第 6 次** `opencode`：不是漏项，而是「登记表刻意豁免了它」且**理由被证伪**。
 * - **第 7 次** `minimax`：它先前**确实**不写标记（14 家里唯一），故曾被判
 *   「不需要 probe」；2026-10-11 接上请求级换号 + 冷却后该前提作废。
 *   ⇒ 判据永远是「**现在**写不写标记」，不是「曾经写不写」。
 *
 * ⚠️⚠️ **不要再写「`opencode` 不写标记」**（2026-10-08 原注释如此，独立复审
 * 实测证伪）：它与「余额是本地派生的通道可用性、零网络」说的是**两件事** ——
 * 后者是它不进积分表的理由（见 `provider-credits.ts`），前者是它进不进出本表的
 * 判据。把前者当成后者的推论，恰好把一个**真实的漏挂**说成了「不需要」。
 *
 * ⚠️ **UI 入口**：`jet-hub.js` 里「重测所有」/「重置所有」/卡片级「重测」「重置」
 * 都由 `supportsRateLimit(provider)` 门控（缺省 **true**），**不是**
 * `accountTest`（那是另一个「测试」按钮的位）。原注释称「`accountTest` 只有
 * `gemini` 为 true ⇒ 其余渠道没有入口」—— **该推论是错的**：`opencode` 没有
 * `rateLimit: false` 豁免 ⇒ 这些按钮**会渲染**。
 * ⇒ 本表的完整性**已经是用户可见功能**，不是「将来才复发」的内部契约
 * （只有「测试」那一个按钮仍限 `gemini`）。
 *
 * ⚠️ 一致性与「漏一家」由 `tests/unit/provider-runtime-wiring.spec.ts` 的 probe
 * 域守卫从硬编码清单 + {@link PROBE_EXEMPT} 派生锁死（漏挂会让它**点名**变红）。
 */
/**
 * ★★★ **子代理的「主代理起点」解析**（2026-11-26 从 `apply()` 内抽到模块级）。
 *
 * ## 为什么抽出来
 *
 * 上游审计第四轮（PR #158）要求给 P0-A 补**行为级守卫**，但原实现是
 * `apply()` 里的局部闭包 ⇒ **单测拿不到** ⇒ 只能写源码正则，
 * 而源码正则对 `if (false && …)` 天然免疫（上游实测 116 条全绿）。
 *
 * ⇒ 抽出成纯函数（依赖全部**注入**），可被真值驱动地测。
 *
 * ## 判据（与 `credential-resolver` **必须同源**）
 *
 * | 级 | 来源 | 何时有效 |
 * |---|---|---|
 * | ① | `activeAccountOf(父会话)` | 父会话**发过请求**（绝大多数）|
 * | ② | `preferredRotationFor(父会话)` | 插件刚重启 / 父会话还没发过请求 |
 *
 * ⚠️ **顺序不能反**（这是 P0-A 的缺陷本体）：
 * 原来这里只有 ②，而报障的 codearts 正好落在错的一边 ——
 *
 * - 主代理下拉框 `acc1`、**实际在用 `acc3`**、子代理 `sequence` slot=0；
 * - 只读下拉框 ⇒ `(0+1)%4 = 1` ⇒ `acc2`（**错**，上游实测就是这个值）；
 * - 读实际在用 ⇒ `(2+1)%4 = 3` ⇒ `acc4`（**对**）。
 *
 * `credential-resolver.ts` 那条腿一直是 `activeAccountOf ?? preferredRotationFor`
 * （见其 `:858` / `:1041`）⇒ 本函数与它**逐字同源**（本仓红线：同一语义不得两套）。
 *
 * @returns 主代理起点账号 id；拿不到 ⇒ `undefined`（调用方按「无锚点」降级）
 */
export function resolveSubagentMainStartId(
  pool: {
    subagentAssignmentOf?: (provider: string, sessionId: string) =>
      { parentSessionId?: string } | undefined
    activeAccountOf?: (provider: string, sessionId: string) => string | undefined
    preferredRotationFor?: (provider: string, sessionId: string) => string | undefined
  },
  providerId: string,
  sessionId: string | undefined,
  /** 父会话兜底来源（`apply()` 内的 `resolveSubagentParent`）。 */
  resolveParent: (sessionId: string) => string | undefined,
): string | undefined {
  if (sessionId === undefined || sessionId.length === 0) return undefined
  try {
    /**
     * ⚠️ **两个父会话来源都要试**：分配记录（落盘，跨重启可靠）优先，
     * 会话头（`agents` 注册表）兜底 —— 分配记录还没建立的首轮只能靠后者。
     */
    const assignmentParent = pool.subagentAssignmentOf?.(providerId, sessionId)?.parentSessionId
    const mainSessionId = assignmentParent ?? resolveParent(sessionId)
    if (mainSessionId === undefined || mainSessionId.length === 0) return undefined
    /** ★ **实际在用优先**，缺失才回落下拉框（见上方判据表）。 */
    return pool.activeAccountOf?.(providerId, mainSessionId)
      ?? pool.preferredRotationFor?.(providerId, mainSessionId)
  } catch {
    /** ⚠️ 任何异常都不能影响选号（这是每发请求都要跑的路径）。 */
    return undefined
  }
}

/**
 * 探测路径的槽（AgnesCode）。
 *
 * ⚠️ 与其它 provider 的差别：本家的凭据不是「一个 key」，而是
 * `{access_token, bff_base, …}` —— 而且 `bff_base` 决定请求**发去哪**
 * （每账号下发）。故必须：
 *   1. 解析一次（解析不出来就抛错，让「重测」显示**原因**而不是笼统的
 *      「目录为空」）；
 *   2. 用 `trustAgnescodeBffBase` 再钉一次域名边界 —— 探测路径的凭据来自
 *      面板输入，可能被手改；把 `Authorization` 发到任意域名是凭据外泄。
 *
 * 抛错会被 `listModels` 的调用方（probe）接住并展示，不会静默。
 *
 * ⚠️ **注释归还记录**（2026-11-26）：抽 `resolveSubagentMainStartId` 时
 *    这段注释被挤到了那个函数头上 ⇒ `probeSlotOf` 一度无注释。
 *    上游审计第四重点名「JSDoc 错挂」，此处归还。
 */
function probeSlotOf(product: AgnescodeProduct, credential: unknown): AgnescodeSlot {
  const text = typeof credential === 'string' ? credential : JSON.stringify(credential ?? {})
  const parsed = parseAgnescodeCredential(text, product)
  if (parsed === undefined) throw new Error('凭据不是合法的 AgnesCode 会话（缺少 access_token / bff_base）')
  if (!trustAgnescodeBffBase(parsed.bff_base)) {
    throw new Error(`bff_base 不在 Agnes 域名边界内，拒绝发送凭据：${parsed.bff_base}`)
  }
  // ⚠️ 过期预检（只在这一条探测路径上）：会话过期时三个端点都回 401，而目录端点
  //    把 401 吞成空数组 ⇒ 用户点「重测」只会看到「没有模型」这种**答非所问**的
  //    结论。有效期是本地就能判的确定信息，用它换一句可读的下一步动作。
  //    未知有效期（非 JWT / 解析失败）**不**拦 —— 那类只能靠真请求验。
  if (agnescodeSessionExpired(parsed)) {
    throw new Error(`本机 ${product.displayName} 会话已过期 ⇒ 请在本机重新登录桌面客户端后重新导入`)
  }
  return { accountId: product.id, credential: parsed }
}

function todayProbeSlotOf(product: TodayProduct, credential: unknown): TodaySlot {
  const text = typeof credential === 'string' ? credential : JSON.stringify(credential ?? {})
  const parsed = parseTodayCredential(text, product.realm)
  if (parsed === undefined) throw new Error('凭据不是合法的 Today 会话（缺少 session cookie）')
  return { accountId: product.id, credential: parsed }
}

export const probeById: Record<string, NonNullable<ProviderRuntime['probe']>> = {
  // CodeBuddy 系（buddy / workbuddy）→ BuddyAdapter，按各自 product 发请求。
  buddy: {
    createProbeAdapter: (ref, credential) => new BuddyAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as BuddyCredential,
      refresh: async () => {},
      product: CODEBUDDY,
    }),
  },
  workbuddy: {
    createProbeAdapter: (ref, credential, entry) => new BuddyAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as BuddyCredential,
      refresh: async () => {},
      product: WORKBUDDY,
      fetchFor: (id) => getChannelFetcher(WORKBUDDY.id, id),
      accountIdOverride: entry?.id ?? '',
    }),
  },
  // LobsterAI → 自己的端点与头族。
  lobsterai: {
    createProbeAdapter: (ref, credential) => new LobsteraiAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as LobsteraiCredential,
      refresh: async () => {},
      product: LOBSTERAI,
    }),
  },
  // Qoder 国际版与中国版**共用同一个适配器类**，差异全在 product 配置里
  //（区域端点、client_id、模型表）。探测只发一次最小纯文本请求，不涉及
  // 工具/图片，故除了 product 之外无需注入其它钩子；`uid` 由凭据自身携带
  //（旧凭据缺 uid 时适配器会明确报错，而不是发出必然失败的请求）。
  qoder: {
    // ⚠️ **第三个形参 `entry` 不能丢**（与 gemini 的同款缺口，IKLTZ2 审计 P1-1）：
    //    探测路径**刻意不传 `accountPool`**（`account-probe.ts` 的既定语义：
    //    只测这一个账号、且不写任何标记）⇒ 适配器内「按凭据反查账号 id」那条路
    //    **根本不存在** ⇒ 出口解析器拿到空 id、按「直连」处理 ⇒
    //    **该账号配的代理被完全绕过**。症状与 issue 原话同形：墙外环境下
    //    「测试 / 重测」**恒失败**，而这个失败与「账号已失效」在 UI 上完全同形
    //    ⇒ 用户会去误删好号。
    //
    // ⚠️ 用 `currentAccountId` 而不是新加一个 `accountIdOverride`：`QoderAdapter`
    //    的取号权威本来就是那个回调（推理通道按 `activeAccountId` 现取、原生
    //    搜索也走它），为探测再造一个 override 字段会让两条路分叉。
    //    探测只有这一个账号 ⇒ 回调恒返回它，与生产语义一致。
    createProbeAdapter: (ref, credential, entry, options) => new QoderAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as QoderCredential,
      refresh: async () => {},
      product: QODER,
      fetchFor: qoderFetchForAccount,
      currentAccountId: () => entry?.id ?? '',
      trafficGuardEnabled: () => options?.qoderTrafficGuardEnabled ?? qoderTrafficGuardEnabled(),
    }),
  },
  qodercn: {
    // 同上：两站共用同一个适配器类，只换 product；中国版保持直连不接代理。
    createProbeAdapter: (ref, credential, entry, options) => new QoderAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as QoderCredential,
      refresh: async () => {},
      product: QODER_CN,
      currentAccountId: () => entry?.id ?? '',
      trafficGuardEnabled: () => options?.qoderTrafficGuardEnabled ?? qoderTrafficGuardEnabled(),
    }),
  },
  // Cline → WorkOS 凭据 + 自己的端点。
  cline: {
    createProbeAdapter: (ref, credential) => new ClineAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as ClineCredential,
      refresh: async () => {},
      product: CLINE,
    }),
  },
  // ⚠️ **本 fork 独有**（modelscope，2026-10-16）。
  //
  // 探测只发一次最小请求（`probe` 走适配器的 `listModels` / 一次最小补全），
  // 故只需把**这一份凭据**喂进 `slots`（单槽），不需要池 —— 与 cline 同款。
  // ⚠️ `fetchRemoteCatalog` 留空：目录探测不是「探活」的职责，
  //    且它会在 `listModels` 里回退兜底表（不会抛）。
  modelscope: {
    createProbeAdapter: (ref, credential) => new ModelscopeAdapter({
      credentialRef: credentialRef(ref),
      // ★ 站点随账号（一个 provider 双站，issue #215）：probe 也要按该账号的站点打
      slots: async () => [{
        id: MODELSCOPE.id,
        apiKey: (credential as ModelscopeCredential).access_token,
        region: (credential as ModelscopeCredential).region,
      }],
      product: MODELSCOPE,
      // ⚠️ 不传 `warn`：`probeById` 是**模块级**常量（在 `apply()` 之前求值），
      //    此处**没有 `ctx`**。与 cline / lobsterai 的 probe 条目同款。
    }),
  },
  // 七牛云 AI（**本 fork 独有**）—— 与 modelscope 同格：静态 API Key、OpenAI 兼容。
  // 探测同样只喂**这一份凭据**（单槽），不需要池；`fetchRemoteCatalog` 留空
  // （`/v1/models` 实测免鉴权也回 200 ⇒ 目录探测不构成「凭据有效」的证据）。
  qiniu: {
    createProbeAdapter: (ref, credential) => new QiniuAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{ id: QINIU.id, apiKey: (credential as QiniuCredential).access_token }],
      product: QINIU,
    }),
  },
  // MonkeyCode（**本 fork 独有**）—— 粘贴静态 Key 型渠道，探测只喂**这一份凭据**。
  //
  // ⚠️ **不传 `fetchRemoteModels`**：探测要判的是「这份凭据能不能推理」，而
  //    白泽模型目录**实测免鉴权也回 200**（与 qiniu `/v1/models` 同款性质）
  //    ⇒ 目录能读到**不构成**凭据有效的证据。探测直接用内置清单 + 真实补全请求。
  // ⚠️ 不传 `warn`：`probeById` 是**模块级**常量（在 `apply()` 之前求值），
  //    此处**没有 `ctx`**。
  monkeycode: {
    createProbeAdapter: (ref, credential) => new MonkeycodeAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{
        // ⚠️ `accountId` 只用于限流标记；探测路径没有池，给一个固定占位
        //    （不会写进任何池 —— 适配器只在 `accountPool !== undefined` 时才写）。
        accountId: MONKEYCODE.id,
        credential: credential as MonkeycodeCredential,
      }],
      product: MONKEYCODE,
    }),
  },
  // MonkeyCode 国际站（`monkeycodeintl`）—— 与国内站逐行同构，只差 `product`。
  //
  // ⚠️ 必须**单独一条**：`probeById` 是按 provider id 取工厂的，漏了这一条
  //    ⇒ 国际站账号卡片上的「重测」按钮点了没反应（`probeAdapter` 查不到
  //    就直接回「不支持探测」，全程静默）。
  monkeycodeintl: {
    createProbeAdapter: (ref, credential) => new MonkeycodeAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{
        accountId: MONKEYCODE_INTL.id,
        credential: credential as MonkeycodeCredential,
      }],
      product: MONKEYCODE_INTL,
    }),
  },
  // AgnesCode 国内站（`agnescode`）。探测 = 用它自己的目录端点
  // `GET {apiRoot}/v2/models` 打一次（**不消耗额度**，也不发推理请求）——
  // 这是本家唯一「只读且能证明 Access Token 有效」的端点。
  //
  // ⚠️ 必须**单独一条**：`probeById` 是按 provider id 取工厂的，漏了它 ⇒
  //    账号卡片的「重测」按钮点了没反应（查不到就回「不支持探测」，全程静默）。
  agnescode: {
    createProbeAdapter: (ref, credential) => new AgnescodeAdapter({
      product: AGNESCODE,
      slots: async () => [probeSlotOf(AGNESCODE, credential)],
    }),
  },
  // 国际站（`agnescodeintl`）—— 与国内站逐行同构，只差 `product`。
  // ⚠️ 同样必须单独一条（理由逐字同上）。
  agnescodeintl: {
    createProbeAdapter: (_ref, credential, entry) => new AgnescodeAdapter({
      product: AGNESCODE_INTL,
      slots: async () => [probeSlotOf(AGNESCODE_INTL, credential)],
      fetchFor: () => getChannelFetcher(AGNESCODE_INTL.id, entry?.id ?? ''),
    }),
  },
  today: {
    createProbeAdapter: (_ref, credential) => new TodayAdapter({
      product: TODAY,
      slots: async () => [todayProbeSlotOf(TODAY, credential)],
    }),
  },
  todayintl: {
    createProbeAdapter: (_ref, credential, entry) => new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [todayProbeSlotOf(TODAY_INTL, credential)],
      fetchFor: () => getChannelFetcher(TODAY_INTL.id, entry?.id ?? ''),
    }),
  },
  // 百智云（`baizhi`）—— 静态 `sk-` Key 直连，无平台登录态、无每日额度。
  //
  // ⚠️ 必须**单独一条**：`probeById` 是按 provider id 取工厂的，漏了这一条
  //    ⇒ 百智云账号卡片上的「重测」按钮点了没反应（查不到就直接回「不支持
  //    探测」，全程静默）。
  // ⚠️ 不传 `warn`：`probeById` 是**模块级**常量（在 `apply()` 之前求值），
  //    此处**没有 `ctx`**。
  baizhi: {
    createProbeAdapter: (ref, credential) => new BaizhiAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{
        // ⚠️ `accountId` 只用于限流标记；探测路径没有池，给一个固定占位
        //    （不会写进任何池 —— 适配器只在 `accountPool !== undefined` 时才写）。
        id: BAIZHI.id,
        apiKey: (credential as BaizhiCredential).access_token,
      }],
      product: BAIZHI,
    }),
  },
  // QuWork（2026-12-08）—— 标准 OpenAI 兼容 + Bearer，探测只喂**这一份**凭据。
  //
  // ⚠️ 必须**单独一条**：`probeById` 按 provider id 取工厂，漏了这一条
  //    ⇒ 账号卡片上的「重测」按钮点了没反应（查不到就回「不支持探测」，全程静默）。
  // ⚠️ 不传 `warn` / `accountPool`：`probeById` 是**模块级**常量（在 `apply()` 之前
  //    求值），此处没有 `ctx`、也没有池。
  qurwork: {
    createProbeAdapter: (ref, credential) => new QurworkAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{
        id: QURWORK.id,
        credential: credential as QurworkCredential,
      }],
      product: QURWORK,
    }),
  },
  // 腾讯 Marvis（2026-11-09）—— OAuth 凭据（QQ / 微信），探测只喂**这一份**。
  //
  // ⚠️ 必须**单独一条**：`probeById` 按 provider id 取工厂，漏了这一条 ⇒
  //    「重测」按钮点了没反应（查不到就直接回「不支持探测」，全程静默），
  //    而 Marvis 没有 `rateLimit: false` 豁免 ⇒ 按钮**一定**会渲染。
  // ⚠️ 不传 `warn` / `accountPool`：`probeById` 是**模块级**常量（在 `apply()`
  //    之前求值），此处没有 `ctx`、也没有池 ⇒ 不会写任何限流标记。
  marvis: {
    createProbeAdapter: (ref, credential) => new MarvisAdapter({
      credentialRef: credentialRef(ref),
      slots: async () => [{ id: MARVIS.id, credential: credential as MarvisCredential }],
      product: MARVIS,
    }),
  },
  // ZCode（智谱）→ Anthropic Messages 体 + 阿里云 captcha 参数。
  //
  // ⚠️ 已知取舍：探测路径**没有** `mintCaptcha` 透传通道（`ProbeDeps` 里没有
  // 这一项），故**一旦上游索要验证**，这里的适配器就**自建**一个常驻浏览器
  //（上游不要验证时压根不 mint，也就不会拉）。若宿主里已有 `index.ts`
  // 注入的那台（`zcode.mintCaptcha`），短时会并存两台（约 200MB/台）。
  // 这仍然远好于旧缺陷的形态 —— 落 else 会被交给**华为云 HMAC 签名**的
  // `CodeArtsAdapter` 去发 zcode 凭据，探测必然失败，而 zcode 的额度标记
  //（UTC+8 当日 24:00）会一直清不掉。
  // 后续若要消除这层浪费，应给 `ProbeDeps` 加一条 `mintCaptcha` 透传，
  // 与 `index.ts` 的 `zcode.mintCaptcha` 共用同一台常驻浏览器。
  zcode: {
    createProbeAdapter: (ref, credential) => new ZcodeAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as ZcodeCredential,
      refresh: async () => {},
      product: ZCODE,
    }),
  },
  // TRAE → SOLO 格式请求体 + Cloud-IDE-JWT 头族。
  // 只有一个产品（`TRAE` 常量），没有 productById 式的查表，故直接按 id 注册。
  // 不传 product → TraeAdapter 内部默认用 TRAE。
  trae: {
    createProbeAdapter: (ref, credential) => new TraeAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as TraeCredential,
      refresh: async () => {},
    }),
  },
  // Gemini（Cloud Code Assist）。
  //
  // 探测只发一次最小纯文本请求，不涉及图片/工具，故除 product 与 lane 外
  // 无需其它钩子。
  //
  // ⚠️ lane 必须是 `smoke`：原版实测冒烟路径与推理路径的 sessionId **不同**
  //（同 prompt 同预算下取值不同，说明 lane 进了哈希）。不传会让探测流量与
  // 真实推理混进同一个会话，污染会话归并与 thoughtSignature 回填。
  //
  // ⚠️ `project` **显式钉兜底串**，与「刻意不传 accountPool / fetchRemoteModels」
  // 同一个理由：探测是**轻量存活检查**，要的是一次到推理端点的真请求。
  // 若走自动探测，会先多打一次 `loadCodeAssist`，且 LCA 失败（限流/网络抖动）
  // 会让探测报「项目号探测失败」而不是它真正要报的「账号仍受限」—— 反而掩盖
  // 了用户点「重测」想知道的答案。探测**不写**任何东西（不传 persistProject）。
  gemini: {
    // ⚠️ **第三个形参 `entry` 不能丢**（IKLTZ2 审计 P1-1，真实缺陷）：
    // 探测路径**刻意不传 `accountPool`**（`account-probe.ts` 的既定语义：
    // 只测这一个账号、且不写任何标记）⇒ 适配器内那条「按 access_token 反查
    // 账号 id」的路**根本不存在** ⇒ 出口解析器拿到空 id、按「直连」处理
    // ⇒ **该账号的代理被完全绕过**。
    // 症状与 issue 原话同形：墙外环境下「测试 / 重测」**恒失败**，而这个失败
    // 与「账号已失效」在 UI 上完全同形 ⇒ 用户会去误删好号。
    //
    // ⚠️ 对照 opencode 的 `(ref, credential, entry)`（下方 L649）：它接下了
    // entry 并把 `entry.opencodeProxy` 喂进槽里，本家原先漏了这一步。
    createProbeAdapter: (ref, credential, entry) => new GeminiAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as GeminiCredential,
      refresh: async () => {},
      sessionLane: GEMINI_SESSION_LANE_SMOKE,
      project: GEMINI_DEFAULT_PROJECT,
      product: GEMINI,
      // ⚠️ **探测必须走该账号的代理**：账号卡片上的「测试 / 重测」按钮打的是
      // 真实推理端点，而 Gemini 全部端点都在墙外。
      fetchFor: geminiFetchForAccount,
      accountIdOverride: entry?.id ?? '',
    }),
  },
  // CodeArts → 华为云 HMAC 签名（**它自己的**签名方案，不是「兜底」）。
  // ⚠️ 旧实现里它是 `else` 的兜底分支 —— 那正是缺陷根源。现在它必须
  // **显式登记**，未登记的 provider 不再被静默交给它。
  codearts: {
    createProbeAdapter: (ref, credential) => new CodeArtsAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as CodeArtsCredential,
      refresh: async () => {},
    }),
  },
  // Loomy（讯飞）→ 自己的端点。⚠️ 旧链**漏了它**（第 5 次同型缺陷，见上）。
  loomy: {
    createProbeAdapter: (ref, credential) => new LoomyAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as LoomyCredential,
      refresh: async () => {},
      product: LOOMY,
    }),
  },
  // Raccoon Work（商汤小浣熊）→ 自己的端点。⚠️ 旧链**漏了它**（同第 5 次）。
  raccoon: {
    createProbeAdapter: (ref, credential) => new RaccoonAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as RaccoonCredential,
      refresh: async () => {},
      product: RACCOON,
    }),
  },
  // MiniMax Code（中国版）→ Anthropic Messages 端点。
  //
  // ⚠️ 它**曾经**不必在这里（issue IKJW32 之前：适配器不写 `modelRateLimits`）。
  // 2026-10-11 接上请求级换号 + 冷却后它**会写**标记（额度 24h / 限流 1h）
  // ⇒ 必须登记，否则标记写进去却永远清不掉 —— 与上面 `opencode` 完全同型。
  // 探测**不传** `fetchRemoteModels` / `accountPool` / `readImage`：与其余家同一
  // 理由（探测是轻量存活检查，不写任何状态、也不为一次探测额外拉目录）。
  // ⚠️ 尤其**不传 `accountPool`**：那会让 `stream()` 的反查与轮换在探测路径上
  // 复活（探测失败若写回限流标记，会把「重测 A 账号」变成污染池的副作用）。
  minimax: {
    createProbeAdapter: (ref, credential) => new MinimaxAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as MinimaxCredential,
      refresh: async () => {},
      product: MINIMAX,
    }),
  },
  // MiniMax Code 国际版 —— 与中国版同因（它同样会写 `modelRateLimits`），
  // 只是 product 换成 `MINIMAX_INTL`（探测请求必须打到 `agent.minimax.io`，
  // 否则国际站账号的「重测」会用国内站主机发凭据、必然 401 ⇒ 标记永远清不掉）。
  //
  // ⚠️⚠️ **国际站的探测必须走该账号的出口**（第三个形参 `entry` 不能丢）：
  // 探测路径**刻意不传 `accountPool`**（`account-probe.ts` 的既定语义：只测
  // 这一个账号、且不写任何标记）⇒ 适配器内那条「按 access_token 反查账号 id」
  // 的路**根本不存在** ⇒ 出口解析器拿到空 id、按「直连」处理 ⇒ **该账号的代理
  // 被完全绕过**。症状与报障同形：国际站「测试 / 重测」恒失败，而这个失败与
  // 「账号已失效」在 UI 上完全同形 ⇒ 用户会去误删好号（与 Gemini 的
  // `accountIdOverride` 是同一个缺陷形态）。
  minimaxintl: {
    createProbeAdapter: (ref, credential, entry) => new MinimaxAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as MinimaxCredential,
      refresh: async () => {},
      product: MINIMAX_INTL,
      fetchFor: minimaxIntlFetchForAccount,
      accountIdOverride: entry?.id ?? '',
    }),
  },
  // Accio（阿里）→ 自己的网关端点。
  //
  // ⚠️ 它**曾经**不必在这里（issue IKM3ZV 之前：适配器不写 `modelRateLimits`，
  // `provider-registry.ts` 的 `rateLimit: false` 与 `WRITES_RATE_LIMIT_PROVIDERS`
  // 都据此把它排除）。2026-10-18 接上请求级换号 + 冷却后它**会写**标记
  // （额度至 UTC+8 当日 24:00 / 限流 1h）⇒ 必须登记，否则标记写进去却清不掉。
  //
  // ⚠️ 刻意**不传** `accountPool`（与 minimax 同一理由）：那会让 `stream()` 的
  // 反查与轮换在探测路径上复活（探测失败若写回限流标记，会把「重测 A 账号」
  // 变成污染池的副作用）。也**不传** `fetchRemoteModels` / `readImage`。
  accio: {
    createProbeAdapter: (ref, credential) => new AccioAdapter({
      resolveCredential: async () => credential as AccioCredential,
      refresh: async () => {},
      product: ACCIO,
    }),
  },
  // OpenCode Zen。
  //
  // ## ⚠️ 这里**必须**用第三个参数 `entry`，不能只靠 `credential`
  //
  // Zen 的出口与指纹的**权威在账号池条目**，不在凭据里：RPC 的
  // `opencode.setProxy` 落到 `AccountPool.setOpencodeProxy`，只写
  // `entry.opencodeProxy`（**不回写凭据**）；指纹代次同理只写
  // `entry.opencodeFingerprintGeneration`。只拿凭据去造槽，探测就会
  // **走错的出口 IP、发错的 project id** —— 而探测的全部意义正是
  // 「用这个账号的真实出网条件打一次请求」。
  //
  // ## ⚠️ 早先这里登记的「豁免」理由是**实测证伪的**
  //
  // 旧理由称「它的适配器需要整个 identitySlots 序列 + 池条目 id
  // （slotId 与 refName 不是同一键空间），补它要给 `ProbeDeps` 加池透传，
  // 属接口扩张」。逐条核对后不成立：
  //   - 探测**不需要整个序列**，只需要**它自己那一个**槽：`stream()` 只调
  //     `identitySlots()` 取序列，不读目录（`fetchRemoteCatalog` 只在
  //     `catalog()` 里用），而探测路径本就刻意不传 `markLimited`；
  //   - **不需要池**：`probeWithAdapter` 手上已有完整的 `ProviderAccountEntry`，
  //     它带着权威的代理与代次；
  //   - `slotId` 与 `refName` 的键空间差异在这里不成立：探测不调
  //     `markLimited`，没有任何按 slotId 写回的动作。
  // ⇒ 真正缺的只是「把 `entry` 交给工厂」这一件事，故给
  // `createProbeAdapter` 加了可选的第三个参数（纯放宽，其余各家的适配器不受影响）。
  //
  // ## 刻意**不**传的四个钩子
  //
  // `fetchRemoteCatalog` / `disabledModels` / `markLimited` / `readImage`
  // 一律不传，与其余家同一理由（探测是轻量存活检查，不写任何状态、
  // 不为一次探测额外拉目录）。其中 `markLimited` 尤其重要：探测失败若写回
  // 限流标记，会把「重测 A 账号」变成污染池的副作用。
  //
  // ## ⚠️ 槽由 `poolEntrySnapshot` 造，且**不继承**池里的 `enabled`
  //
  // `listIdentitySlots` 会跳过 `enabled === false` 的条目，而探测的既定语义是
  // 「**停用账号也要能重测**」（`account-probe.ts` 模块头第 2 条设计）。
  // 故这里**不传** `enabled`，用 `poolEntrySnapshot` 的缺省 `true`。
  //
  // UA 用产品默认值：`probeById` 是**模块级**常量（在 `apply()` 之前求值），
  // 够不到那里懒探测出的真机版本。UA 只是伪装维度、服务端未校验真实性
  // （见 opencode 接线块的注释），且**不影响**限流判定的结论。
  opencode: {
    // ⚠️ `OpencodeAdapterOptions` **没有** `credentialRef` / `resolveCredential`
    // / `refresh` 这三项（其余各家的适配器有）：Zen 的身份就是槽本身，
    // 适配器不做续期、也不按 ref 解析凭据。多传会被 tsc 直接点破。
    createProbeAdapter: (_ref, credential, entry) => {
      const credentialKey = (credential as OpencodeCredential | undefined)?.api_key
      // 凭据坏掉/缺失时退回匿名 key：与主接线块同一兜底口径，
      // 让探测报「账号不可用」而不是抛空指针。
      const apiKey = typeof credentialKey === 'string' && credentialKey.length > 0
        ? credentialKey
        : OPENCODE.anonymousKey
      return new OpencodeAdapter({
        identitySlots: async () => listIdentitySlots(
          [
            poolEntrySnapshot({
              id: entry?.id ?? OPENCODE.id,
              apiKey,
              // ⚠️ 刻意不传 `enabled`（缺省 true）：停用账号也要能重测。
              proxy: entry?.opencodeProxy,
              generation: entry?.opencodeFingerprintGeneration,
            }),
          ],
          OPENCODE.defaultUserAgent,
        ),
      })
    },
  },
  // Codely（Unity 团结引擎）→ **本 fork 独有**（2026-10-20）。
  //
  // 适配器接上了请求级换号 + 冷却（`codely-adapter.ts` 的 `updateModelRateLimit`
  // 写点：402/预算耗尽 → UTC+8 次日 0 点、429 → 1h）⇒ 必须登记探测适配器，
  // 否则标记写进去永远清不掉（minimax / accio 同型缺陷第 N 次）。
  //
  // 探测只发一次最小请求（`/api/model-status`，Bearer 即可、无需签名）⇒ 单槽
  // 喂这一份凭据即可，不需要池（与 modelscope / accio 同款）。
  // ⚠️ 刻意**不传** `accountPool`：那会让 `stream()` 的换号在探测路径上复活
  //（探测失败若写回限流标记，会把「重测 A 账号」变成污染池的副作用）；
  // 也不传 `readImage`（探测是轻量存活检查，不为它拉图片通道）。
  codely: {
    createProbeAdapter: (_ref, credential) => new CodelyAdapter({
      credentialProvider: async () => credential as CodelyCredential | undefined,
    }),
  },
  // DevEco Code（华为）→ GitHub #295（2026-12-24）起**会写** `modelRateLimits`：
  // `QuotaExhausted`（账号 free quota 用尽）写「账号×模型」标记（重置时刻按
  // message 的 UTC+8 本地时间解析）并换号。⇒ 与 accio / codely 同型：必须登记
  // 探测适配器，否则标记写进去却永远清不掉（「重测 / 重置」查不到工厂）。
  //
  // 探测只喂**这一份**凭据（`resolveCredential` 恒返回它）；刻意**不传**
  // `accountPool` / `refresh` / `readImage`：
  // - 没有池 ⇒ `findAccountIdByCredential` 那条腿不存在 ⇒ 探测**不会写任何标记**、
  //   也不会在探测里换号（「重测 A 账号」不会变成污染池的副作用）；
  // - `refresh` 设为 no-op：凭据真过期就让它如实 AUTH 失败，不触发全局续期；
  // - 目录：`modelRateLimits` 的键可能不在内置兜底表里 ⇒ 与主接线共用同一个
  //   远端目录（不这样做，探测一个较新的模型会直接 `INVALID_REQUEST`）。
  deveco: {
    createProbeAdapter: (ref, credential) => new DevecoAdapter({
      credentialRef: credentialRef(ref),
      resolveCredential: async () => credential as DevecoCredential,
      refresh: async () => {},
      product: DEVECO,
      fetchRemoteCatalog: (accessToken: string, signal?: AbortSignal) =>
        fetch(devecoModelConfigUrl(DEVECO), {
          headers: devecoAuthHeaders({ access_token: accessToken }),
          signal: signal ?? AbortSignal.timeout(10_000),
        }),
    }),
  },
  // 千问办公（国内 / 国际）：探测只喂目标凭据，绝不传 accountPool（不污染池内模型限流标记）。
  qwenwork: {
    createProbeAdapter: (ref, credential, entry) => makeQwenworkProbeAdapter(QWENWORK, ref, credential, entry),
  },
  qwenworkintl: {
    createProbeAdapter: (ref, credential, entry) => makeQwenworkProbeAdapter(QWENWORKINTL, ref, credential, entry),
  },
}

/**
 * 千问办公探测适配器工厂（国内 / 国际共用；探测只喂目标凭据，绝不传 accountPool）。
 *
 * 两站各自传入自己的 product；所有闭包字段（credentialRef / getAccessToken / refresh /
 * fetchFor）都在本次调用内新建，绝不跨站共享可变引用。
 */
export function makeQwenworkProbeAdapter(
  product: QwenworkProduct,
  ref: string,
  credential: unknown,
  entry?: { id?: string },
): QwenworkAdapter {
  return new QwenworkAdapter({
    product,
    credentialRef: credentialRef(ref),
    resolveCredential: async () => credential as QwenworkCredential,
    getAccessToken: async () => (credential as QwenworkCredential).access_token,
    refresh: async () => {},
    ...(entry?.id ? { accountIdOverride: entry.id } : {}),
    fetchFor: (accountId) => getChannelFetcher(product.id, accountId || entry?.id || ''),
  })
}

/** {@link makeQwenworkLlmReg} 的 apply 级依赖（每次注册两站各建一份）。 */
export interface QwenworkLlmRegDeps {
  ctx: Context
  pool: AccountPool
  /** 该站自己的「当前活跃账号 id」可变状态（两站各一份，防串站）。 */
  state: { activeAccountId: string }
  resolveSubagentParent: (sessionId: string) => string | undefined
  throwIfAllAccountsRateLimited: (product: { id: string; displayName: string }, modelId?: string) => void
  readImage: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string }>
}

/**
 * 千问办公 LLM 注册工厂（国内 / 国际共用）。
 *
 * ⚠️ 行为 100% 等价于此前两站逐字复制的 registerQwenworkLlm 闭包：
 * - `getAccessToken` 只读本站 `state.activeAccountId` 与 `product.id` 的池条目；
 * - `refresh(forCredential)` 传了 forCredential 时只按匹配 token 刷对应卡，
 *   匹配不到直接 return（绝不回退刷默认卡）；无参时才刷 `product.defaultCredentialRef`。
 */
export function makeQwenworkLlmReg(
  product: QwenworkProduct,
  auth: QwenworkAuth,
  deps: QwenworkLlmRegDeps,
): QwenworkAdapter {
  const resolveCredential = createCredentialResolver<QwenworkCredential>(
    {
      pool: deps.pool,
      subagentParentForSession: deps.resolveSubagentParent,
      reportAccount: (id) => {
        deps.state.activeAccountId = id ?? ''
        if (id !== undefined) reportLedgerAccount(product.id, id)
      },
    },
    {
      product,
      readCredential: (refName) => auth.currentCredential(refName),
      fallback: { kind: 'ref', refName: product.defaultCredentialRef },
      throwIfAllRateLimited: deps.throwIfAllAccountsRateLimited,
    },
  )
  return registerQwenworkLlm(deps.ctx, {
    product,
    credentialRef: credentialRef(product.defaultCredentialRef),
    resolveCredential: (modelId, sessionId) => resolveCredential(modelId, sessionId),
    accountPool: deps.pool,
    getAccessToken: async () => {
      const entries = deps.pool.listAccountsByProvider(product.id)
      const activeId = deps.state.activeAccountId
      const activeEntry = activeId !== '' ? entries.find((a) => a.id === activeId && a.enabled !== false) : undefined
      const ordered = activeEntry !== undefined
        ? [activeEntry, ...entries.filter((a) => a.id !== activeEntry.id && a.enabled !== false)]
        : entries.filter((a) => a.enabled !== false)
      for (const entry of ordered) {
        const cred = await auth.currentCredential(entry.credentialRef)
        if (cred?.access_token) return cred.access_token
      }
      return (await auth.currentCredential())?.access_token ?? ''
    },
    fetchFor: (accountId) => getChannelFetcher(product.id, accountId),
    refresh: async (forCredential?: QwenworkCredential) => {
      if (forCredential !== undefined) {
        const token = forCredential.access_token ?? ''
        if (token === '') return
        const entries = deps.pool.listAccountsByProvider(product.id)
        for (const entry of entries) {
          const cred = await auth.currentCredential(entry.credentialRef)
          if (cred?.access_token && cred.access_token === token) {
            await auth.refreshAccount(entry.credentialRef, deps.pool, entry.id, true)
            return
          }
        }
        // 遍历完找不到匹配 token（例如账号已被删除）：直接返回，绝不回退去刷默认卡。
        return
      }
      try {
        await auth.refreshAccount(product.defaultCredentialRef, deps.pool, undefined, true)
      } catch {
        // 无参手动刷新：默认 ref 不存在或续期失败时静默忽略，不阻断其它链路。
      }
    },
    currentAccountId: () => deps.state.activeAccountId,
    readImage: deps.readImage,
  })
}

/** 注册 codeartsAuth 服务与 codearts LLM 路由（不注册斜杠命令）。 */
export function apply(ctx: Context): void {
  // 本插件自带 Jet Hub 设置页，关闭 0.1.7 起由 Config schema 反渲染的自动表单
  // （老契约没有 configure()，静默跳过）。
  suppressAutoSettingsPage(ctx)
  try { installContextSettings(ctx) } catch (error) {
    ctx.logger.warn('[jet-hub] 上下文设置加载失败，继续使用提供商默认值：' + String(error))
  }

  // provider 配置命名空间的注册**只在老契约（≤0.1.6）下执行**：
  // 那时 `settings.register` 可用，十二个 namespace 分别对应 codearts 路由、
  // CodeBuddy（buddy）、WorkBuddy（workbuddy）、LobsterAI（lobsterai）、
  // Qoder（qoder / qodercn）、TRAE（trae）、Cline（cline）、Loomy（loomy）、
  // Raccoon（raccoon）、MiniMax（minimax）与 Zcode（zcode）。
  //
  // 0.1.7-rc.1 起 settings 换成 SettingsForms（无 register），命名空间只能是
  // profile 条目 id，故这里不做任何注册。
  //
  // ⚠️ 2026-10-01 起各 provider 已**不再**声明为可配置 provider，故这批 namespace
  // 在模型设置页上已无消费者（详见该函数头的说明）。
  // ⚠️ 2026-10-08 改：namespace 清单从 `PROVIDER_REGISTRY` 派生，不再手抄 13 个。
  //    原先改 registry 的 `settingsNamespace` **行为完全不变**（宿主侧另有一份
  //    13 个字面量的副本），是「唯一真相源」名不副实的一处。
  //
  // ⚠️ **顺序变了**：原清单是 `buddy, workbuddy, codearts, lobsterai, …`（人工排列），
  //    派生后是 registry 的声明顺序（`codearts, buddy, workbuddy, …`）。
  //    ⚠️ **这个顺序无关紧要**：`registerProviderSettings` 内部是 `for (const ns of …)`
  //    逐个 `settings.register(ns, Config)`，注册顺序不影响 `describe()` 的语义
  //    （它按 ns 查、不按序）。**但必须确认既有断言不断言顺序** ——
  //    执行时 `rg -n "llm-buddy|llm-zcode|llm-codearts" tests/unit/` 核对；
  //    若有断言依赖顺序，改为**集合相等**（`.sort()`）而不是保持原顺序。
  registerProviderSettings(
    ctx,
    ...PROVIDER_REGISTRY
      .map((d) => d.settingsNamespace)
      .filter((ns): ns is string => ns !== undefined),
  )
  // ⚠️ 启动期一次性加载并校验网络/代理配置（仅格式校验 + fail-fast，不探网络连通性）
  initNetworkConfig({ home: resolveJetHubHome(ctx), logger: ctx.logger })

  const service = new CodeArtsAuth(ctx)
  const pool = new AccountPool(ctx)
  // ⚠️ `analyzeImage` 全局开关（设置页 ⇄ 运行时）：传**函数**不是快照 ——
  //    摘除包装与工具 execute 兜底在**每次请求**上现读，设置页切换立即生效，
  //    无需重启（与 `setRequestIntervalConfigSource` / `nativeWebSearchEnabled`
  //    同一条「每次现读」约定）。
  setAnalyzeImageEnabledReader(() => pool.analyzeImageEnabled())
  /**
   * 渠道级 / 模型级主动请求间隔（GitHub issue #230）：配置来源接到
   * `AccountPool` 的既有设置读取上（**不新开存储**）。
   *
   * ⚠️ 传的是**函数**不是快照：面板里改完必须对下一次请求立即生效。
   * ⚠️ 计时状态（`lastSentAt`）只活在 `src/rate-limit.ts` 的进程内存里。
   *
   * ⚠️ **刻意不在 `ctx.effect` 的卸载钩子里重置配置来源**：本仓库有实测的
   * fiber 重启竞态（新 fiber 的同步 `apply()` 与旧 fiber 的异步 `dispose()`
   * 交错）—— 旧 fiber 的清理若晚于新 fiber 的 apply，会把新接好的来源清空，
   * 症状是「重启插件后请求间隔全部静默失效」。内存里的计时保留几十毫秒也
   * 无害（反而避免重启瞬间的请求突发）；进程退出自然释放。
   */
  setRequestIntervalConfigSource(() => pool.requestIntervals())
  try {
    // 启动认证、模型 bootstrap 与其它网络活动前，先清洗再恢复上次保存的渠道/全局路由（单条坏值不影响其余有效配置）。
    const rawPanel = pool.getNetworkPanelSnapshot().settings
    const droppedFields = new Set<string>()
    const cleanPanel = sanitizeNetworkPanelSettings(rawPanel, {
      onDrop: (field) => droppedFields.add(field),
    })
    if (droppedFields.size > 0) {
      ctx.logger?.warn?.(
        `[network-config] 启动恢复面板代理设置时已忽略无效字段：${[...droppedFields].join(', ')}`,
      )
    }
    activateNetworkPanelSettings(cleanPanel)
  } catch {
    ctx.logger?.warn?.('[network-config] 暂未能读取面板代理设置，仅使用文件和环境配置')
  }

  /**
   * ★★★ **升级迁移告警：进程级 `HTTP(S)_PROXY` 不再是出口代理来源**（PR #205）。
   * Placed after activateNetworkPanelSettings so users configured via Panel are NOT falsely warned.
   */
  {
    const envProxy = (process.env.HTTPS_PROXY ?? process.env.https_proxy
      ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '').trim()
    if (envProxy.length > 0) {
      const net = getActiveNetworkConfig()
      // 只在「确实没有任何渠道/全局代理配置（含面板）」时才吵：已经迁好的用户不该看到它。
      const anyConfigured = PROXY_SUPPORTED_CHANNELS.some((channel) => {
        return resolveEffectiveProxy(net, channel, '', { targetUrl: 'https://example.invalid/' }).mode === 'proxy'
      })
      if (!anyConfigured) {
        ctx.logger.warn(
          '[jet-hub] 检测到进程环境里的 HTTP(S)_PROXY，但本插件**不再读取**进程级代理变量'
          + '（避免国内渠道误走代理、以及跨渠道共用连接池）。'
          + '需要给海外渠道配出口代理请改用：Jet Hub 设置 →「网络与代理」，'
          + `或 \`$DSH_HOME/network.yaml\` 的 \`defaults.proxy\` / \`C2A_PROXY_<渠道>\`。`
          + `（影响渠道：${PROXY_SUPPORTED_CHANNELS.join(' / ')}）`,
        )
      }
    }
  }
  registerChannelAccountProxyLookup('gemini', (id) => pool.geminiProxyFor(id))
  registerChannelAccountProxyLookup('opencode', (id) => pool.opencodeProxyFor(id))
  registerChannelAccountProxyLookup('qoder', (id) => pool.qoderProxyFor(id))
  registerChannelAccountProxyLookup('minimaxintl', (id) => pool.minimaxIntlProxyFor(id))

  /**
   * **AutoClaw 存量账号去重自愈**（2026-10-19 用户三次报障后定稿）。
   *
   * 用户形态：面板里同一个手机号出现 **3 次**，积分被重复累加
   *（20842 + 20842 + 20842 = 62526，真实余额只有 20842）。
   *
   * ## 为什么不能只按凭据字段 `user_id` 去重（两轮失败的原因）
   *
   * 实测三条凭据的字段形态**不一致**：
   *
   * | ref | 凭据 `user_id` | JWT `user_id` | JWT `guid` |
   * |---|---|---|---|
   * | `A6539467` | —（无） | `839684` | `""`（空） |
   * | `D6BF9EB2` | —（无） | `839684` | `""`（空） |
   * | `A3C56DD6` | `7c54a9a…`（UUID） | `839684` | `""`（空） |
   *
   * ⇒ 有两个**互不相通**的 id 空间：UUID（账号主键，服务端 `user-profile`
   *    也用它）与 `numericUserId`（JWT 的 `user_id`，纯数字）。
   *    「字段优先、JWT 兜底」会让前两条落到 `839684`、第三条落到 UUID
   *    ⇒ **分裂成两组，一条都去不掉**（用户二次报障「怎么还是在啊」）。
   *
   * ## 定稿做法：先用服务端把 UUID **补齐**，再按 UUID 去重
   *
   * 1. 逐条 ref 调 `user-profile`（实测三条都能拿回同一个 UUID）把
   *    `user_id` 字段**写回凭据** —— 这一步同时修好了「老凭据缺字段」；
   * 2. 补齐后全池统一按 `user_id`（UUID）分组去重。
   *
   * ⚠️ **异步、不阻塞启动**：`void` 而非 `await`。补齐要走 N 次网络，
   *    等它会让插件启动慢一拍；失败也只记 warn（自愈是尽力而为）。
   * ⚠️ **只对 autoclaw 启用**：其他渠道的 `access_token` 会轮换，
   *    拿它去重会把**不同账号误合并**。这是按渠道逐个放开的白名单。
   * ⚠️⚠️ `void` 起**必须挂 `.catch`**（双保险）：函数内部已对读池与逐条
   *    失败各自兜底，但「`void` 一个 async 函数」本身就是未捕获 rejection 的
   *    入口 —— 将来有人在函数里加一条会抛的新腿，这里仍能兜住并留下日志。
   */
  void autoclawSelfHeal(pool, ctx).catch((error: unknown) => {
    ctx.logger?.warn?.(
      `[autoclaw] 账号自愈失败（不影响启动）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    )
  })

  /**
   * ★★ **共享余额读数缓存**（2026-10-15 规格 §5.7；2026-10-16 起 loomy 也接入）——
   * 本进程**唯一**的一份。
   *
   * ## ⚠️⚠️ 为什么必须建在**这里**（位置不变式）
   *
   * 消费者有三处，定义顺序不能变：
   * ① loomy 选号器（`loomyBalanceSelector`，约在本段之后）—— 2026-10-16 新增；
   * ② `credits.balances` 端点（经 `registerBalanceCache` 的进程级注册位）；
   * ③ 聚合折算（`sharedExpiryProbe` 的 `balanceOf`）。
   *
   * ⚠️ 我第一版把它留在文件后段（`sharedExpiryProbe` 旁边）⇒ ① 会读到
   *   **尚未初始化的 `const`**（TDZ）—— `tsc` 不报错（`const` 在模块作用域
   *   有块级作用域，闭包里引用合法），只在 loomy 首次选号时抛
   *   `ReferenceError`。⇒ 位置本身就是一条不变式，登记在此。
   *
   * ## 谁在用它（各有各的取舍）
   *
   * | 消费者 | 传哪些账号 | 为什么 |
   * |---|---|---|
   * | `credits.balances` 端点（积分面板 / 徽标） | **全部**账号（含停用 —— 既有语义） | 用户要在同一个列表里看到每个账号还剩多少 |
   * | loomy 选号（余额分档） | **候选**账号（已过滤 enabled/限流） | 不该用没资格的号去推断整体 |
   * | 聚合折算（buddy 系四家） | **可用**账号 | 不可用的账号本来就不该参与候选 |
   *
   * ⇒ 「谁该被读」是**调用方的取舍**，「同一账号的读数在 TTL 内复用」才是本缓存
   * 提供的**基础设施**（用户 2026-10-15 的更正原话见 `balance-cache.ts` 模块头）。
   *
   * ⚠️⚠️ **必须是同一个实例**：两次 `createBalanceCache` 会让同一个账号被查两次
   *（那正是本模块要消除的），且 `clear` 也得分两次 —— 与 `sharedExpiryProbe` 那条
   * 「初版内联导致两份缓存」的真实缺陷**同型**。
   *
   * ⚠️ TTL 120 秒（规格 §5.7.4-3 的诚实登记）：聚合是**多候选回落**结构，
   *   陈旧 60 秒的代价是「多一次失败尝试后回落」（用户看不到失败），换来上游
   *   请求不翻倍；面板侧有 5 分钟重探与手动 `force` 兜底。
   *
   * ⚠️ 陈旧兼顶上界 15 分钟（`staleTtlMs`）：用户 2026-10-16 要求
   *   「拿不到新数据就读旧数据」，但必须有上界 —— 见 `balance-cache.ts` 的注释。
   */
  const balanceCache = createBalanceCache({
    ttlMs: 120_000,
    failureTtlMs: 15_000,
    // ⚠️ 中止判据**复用**适配器导出的共享实现（它含 `code: 'ABORTED'` 与 499 报文
    //    两条腿）—— 不要在装配层再写一份（本仓库已有 4 份同义实现，别再添第五份）。
    isAbort: (error) => isAbortLikeError(error),
    fetch: (provider, entry) => fetchBalanceReading(pool, provider, entry),
  })
  // ⚠️ 注册到**进程级**注册位：`credits.balances` 端点拿不到本函数的局部变量
  //   （`registerJetHubRpc` 的 4 形参不变式不许加第 5 个），故走与
  //   `ProviderRuntime.credits` 同一张表（见 `provider-runtime.ts` 的说明）。
  //   ⚠️ 未注册 ⇒ 端点回退到自己的原路径（行为与升级前一致）—— 那是刻意的降级。
  registerBalanceCache(balanceCache, ctx.fiber)

  /**
   * ★★ **余额缓存的后台刷新器**（2026-10-18，Task 2）。
   *
   * ## 为什么必须有它（用户原话）
   *
   * 「这个 2 分钟是 interval 不是 timeout」—— 原实现是 cache-aside（读驱动），
   * 而读路径在提交 `a725101` 之后陈旧命中**一个请求都不发** ⇒ 没有任何东西会再取
   * 新数据 ⇒ 缓存会永远陈旧。本刷新器补上「后台保鲜」那一半。
   *
   * ## ⚠️ 位置不变式
   *
   * 必须建在 `balanceCache` **之后**：它要拿缓存实例（与上面那条位置不变式同源）。
   *
   * ## ⚠️ 凭据必须**在装配层解析**
   *
   * `fetchBalanceReading`（本文件下方）在 `entry.credential === undefined` 时
   * 直接抛「凭据未提供」⇒ 刷新器若传空 entry，**每一轮都被记成失败读数**
   * （外面看「刷新器在跑」，实则永远拿不到新值 —— 零报错的恒绿形态）。
   * ⇒ 这里按 `credentialRef` 解析（与 `jet-hub-rpc.ts` 的
   *   `resolveCredentialForCache` **同款**口径）；解析失败返回 undefined，
   *   刷新器据此**跳过**该账号（那一枪必然失败，纯浪费）。
   */
  const balanceRefresher = createBalanceRefresher(balanceCache, {
    // ⚠️ `listAllAccounts()` 实测是 **async**（`src/account-pool.ts:1308`）；
    //    刷新器内部一律 `await`，直接传引用即可。
    // ⚠️ 传**全部**账号（含停用）：停用只影响自动选号（仓库铁律「续期不得按
    //    `enabled` 过滤」），凭据仍需保鲜 —— 由刷新器自己判低频节奏。
    listAccounts: () => pool.listAllAccounts(),
    resolveCredential: async (refName) => {
      const resolved = await ctx.credentials.resolve(credentialRef(refName))
      if (resolved === undefined) return undefined
      try {
        return JSON.parse(resolved.value)
      } catch {
        return undefined
      }
    },
    // ⚠️ **引用常量、不要重打 `60_000`**（2026-10-18 复审 Minor 修正）：
    //    装配层与 `createBalanceRefresher` 各写一份同一个字面量，等于把
    //    `DEFAULT_STALE_TTL_MS` 刚消灭掉的那类重复又引入了一次。
    //    ⚠️ **理由（别丢）**：周期 = 共享缓存 `ttlMs`(120s) 的**一半** ——
    //    周期恰等于 `ttlMs` 时条目在刚过期那一刻才被刷，读路径仍会频繁撞上
    //    「陈旧且后台刚开始刷」，常新目标落空；取一半 ⇒ 任何时刻至少有半个周期余量。
    intervalMs: REFRESH_PERIOD_FALLBACK_MS,
    // ⚠️⚠️ **日志必须接上**：刷新器把失败吞掉并记日志（后台没有调用方可通知）
    //    ⇒ 不接 logger 就是**完全静默**：面板只显示「查询失败」，用户与维护者
    //    都看不到「后台刷新器压根没在刷」。这两行同时是接线守卫的判据落点。
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
  })
  // 生命周期挂 `ctx.effect`，与插件一致（释放后停手）—— 与既有 `modelsDevTimer`、
  // `startCatalogPrewarm` 同款约定。
  ctx.effect(() => {
    balanceRefresher.start()
    return () => { balanceRefresher.stop() }
  })

  // CodeArts 目录的**各来源成败**出参（issue IKJVTF 复审，审计 I3）：
  // `service.refreshModels` 每轮原地写入，适配器的 `catalogComplete` 读它。
  // 初值两个 false —— 在首轮真正拉取之前，**没有**任何来源可算「取到」。
  service.lastCatalogOutcome = { gatewayOk: false, builtinOk: false }

  // 「已失效模型」剔除：注入 ctx 只为把日志接进 DSH logger 并复用同一份 home
  // 解析。必须在任何 `registerXxxLlm` 之前调用 —— 各适配器经
  // `registerAdapterIdempotent` 注册时就会包装上剔除逻辑（见该函数注释）。
  configureDeadModelStore(ctx)

  /**
   * 「默认取最强思考档」开关（2026-11-11 用户功能，见 `reasoning-default.ts`）。
   *
   * ⚠️ **必须在这里接线，且早于任何 `registerXxxLlm`**：偏好是**每次请求现读**
   * 的（回调形式），接线本身只是一次赋值，但放在注册之前能让「启动瞬间就有
   * 模型请求」（标题生成等）也读到正确值。
   *
   * ⚠️ 偏好读的是 `ctx.logger` 与同一份 home 解析 —— 与账号池 / 徽标偏好
   * 共用 `resolveJetHubHome`，几份文档永远落在同一目录。
   */
  const reasoningPreferences = createReasoningPreferenceStore(ctx)
  configureStrongestReasoningEnabled(() => reasoningPreferences.load())

  /**
   * 「新建账号时自动打开浏览器授权页」开关（2026-11-23）。
   *
   * ⚠️ 与上面那条**同一个范式**：偏好是**每次现读**的（回调形式），接在这里
   * 让宿主闸门（`login.ts` 的 `openBrowser` / `openIncognitoWindow`、
   * raccoon 授权页）从启动那一刻就拿到正确值。
   *
   * ⚠️ 与 `jet-hub-rpc.ts` 里那条不是同一个实例，但读写**同一个文件**、缓存
   * 按路径共享 ⇒ 设置页写完立刻生效（见 `login-preferences.ts` 的模块头）。
   */
  const loginPreferences = createLoginPreferenceStore(ctx)
  configureAutoOpenBrowserEnabled(() => loginPreferences.load())

  // ===== Token 账本持久化（第 2 期 · 日聚合落盘）=====
  //
  // ⚠️ 账本本体是模块级单例（`token-ledger.ts`），没有 ctx 可拿 —— 故在启动时
  // 把后端挂进去（`attachTokenLedgerStore`）。挂载发生在**任何适配器注册之前**：
  // 启动早期就有模型请求（标题生成等）时，落盘已在位。
  //
  // ⚠️ 后端契约是**绝不抛错**（`recordTokenUsage` 的调用点在推理关键路径上，
  // 见其函数注释），`FileLedgerStore` 内部已按此实现。
  //
  // ⚠️ dispose **必须用返回的 disposer**（不能无条件 `attach(undefined)`）：
  // 插件 fiber 重启时新 apply 与旧 fiber 的异步 dispose **交错执行**
  //（本仓库已确证的事故，见 `llm-register-compat.ts` 模块头），无条件摘会把
  // **新实例刚挂上**的后端摘空 ⇒ 落盘停摆且历史视图恒为空。disposer 自带所有权
  // 校验（只摘自己的），并顺带 `flush` 当前这份数据。
  const tokenLedgerStore = createTokenLedgerStore(ctx)
  const detachTokenLedger = attachTokenLedgerStore(tokenLedgerStore)
  ctx.effect(() => () => {
    try {
      tokenLedgerStore.flush()
    } finally {
      detachTokenLedger()
    }
  }, 'token-ledger-persistence')

  // WorkBuddy provider 已从中国版（copilot.tencent.com）改造为国际版
  // （www.workbuddy.ai）。旧账号存的是中国版凭据，其 token.domain 指向旧端点，
  // 用新 endpoint 发请求必然失败且会一直续期失败，故启动时清理掉。
  //
  // ⚠️⚠️ 判据**不是**「凭据 domain ≠ 产品 apiDomain」（那会误删合法账号，见
  // `pruneAccountsWithForeignDomain` 的注释），而是「domain 确证属于**其它**产品」：
  // 故这里必须把**别的产品的已知域**传进去，否则函数无从判断「失配」。
  // 未知域一律保留 —— 跨机导入的账号 / 上游新增 realm 主机都不该被静默删除。
  const foreignBuddyDomains = ALL_PRODUCTS
    .filter(product => product.id !== WORKBUDDY.id)
    .flatMap(product => [...(product.knownDomains ?? [])])
  void pool.pruneAccountsWithForeignDomain(WORKBUDDY, foreignBuddyDomains).then((removed) => {
    if (removed.length > 0) {
      // ⚠️ 用 `warn` 而不是 `info`：这是**删除用户数据**的动作。原先记 `info`，
      // 与「账号自己没了、日志里什么都没有」的报障形态同型（对抗审计指出）。
      ctx.logger.warn(
        `[jet-hub] 已清理 ${removed.length} 个 WorkBuddy 旧版（中国版）账号，请重新登录：${removed.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 清理 WorkBuddy 旧版账号失败：${String(error)}`)
  })

  // ⚠️ **CodeArts 不注册任何斜杠命令**（`codearts-login` / `codearts-status` /
  // `codearts-refresh` 三个已删除）：登录、状态与续期统一在 Jet Hub 设置页完成，
  // 与 buddy / workbuddy / lobsterai / qoder / trae 的既有做法一致。
  const codearts = registerCodeArtsLlm(ctx, {
    credentialRef: credentialRef(CODEARTS_CREDENTIAL_REF),
    resolveCredential: async (modelId?: string, sessionId?: string) => {
      // CodeArts **只认账号池**，与其余五个 provider 一致。
      //
      // ⚠️ 早期它额外支持「单凭据模式」（`CODEARTS_ACCESS_TOKEN`）：登录后把凭据
      // 写到那个固定 ref，适配器在账号池取不到时回退去读它。该模式**已移除** ——
      // 登录入口只有 Jet Hub 设置页，凭据一律写入 `CODEARTS_ACCOUNT_XXX`，
      // 固定的 `CODEARTS_ACCESS_TOKEN` 不会再被写入或读取。
      //
      // 这里仍保留 `credentialRef` 选项，仅为满足适配器契约与报错文案
      // （其余 provider 同样传各自的默认 ref，但都不再作为回退来源）。
      // ⚠️⚠️ 「轮换起点」必须在这里解析成具体账号 id（PR #59 正向审计 P1-b）：
      // codearts 原先**完全不认起点** —— 面板渲染下拉框、`account.setRotation`
      // 落盘与回读都成功，但选号层从不读它，功能**静默失效且零报错**
      //（适配器签名少一个参数，tsc 因函数参数逆变也不报）。
      /**
       * ⚠️ **必须是 `let`**：子代理起点会覆盖它（下面）。
       */
      let rotationStartId = sessionId === undefined
        ? undefined
        : pool.preferredRotationFor('codearts', sessionId)
      /**
       * ★★★ **子代理起点分配**（2026-11-25）。
       *
       * ## 为什么必须加在这里
       *
       * 本家**自建选号**（不走 `createCredentialResolver`）⇒ 子代理那套
       * 「用户手选 / 系统 pin / 位次 / 档位内错开」判据原本**完全拿不到**：
       * 用户在面板里给子代理设了策略，对 codearts **静默无效、零报错**
       *（与 `officeace` 同一形态的漏接线）。
       *
       * ## 为什么调共享函数而不是手写
       *
       * 判据全在 `src/subagent-start.ts`（与 `credential-resolver` **同一份实现**）。
       * 手写一份会让同一语义两套实现必然漂移 —— 本套逻辑上游已改 **6 轮审计**。
       *
       * ## ⚠️ **本家没有余额分档 selector**
       *
       * codearts **不做积分分档**（无 `buddyBalanceTier` 概念）⇒ 不传 `selector`
       * ⇒ `decideSubagentStart` 内 `bestTierAnchorId` / `sameTierAsMainStart`
       * 两层降级为「全池」⇒ **错开变成纯索引错开**（这正是本家应有的语义：
       * 没有档位可分，只需要不撞同一个号）。
       *
       * ## ⚠️ 零回归
       *
       * 未配置子代理 / `startMode` 缺失 / `follow` ⇒ `decideSubagentStart`
       * 返回 `startId === undefined` ⇒ 保持上面的既有行为**逐字节不变**。
       */
      /**
       * ★★★ **必须「先登记、再算起点」**（2026-11-25 修 Bug 1，用户报障
       * 「子代理设置里面的帐号分布方式不成功」）。
       *
       * ## 根因
       *
       * `decideSubagentStart` 读 `assignment.slot` 算错开位次，而那张表
       * **只有 `recordSubagentStart` 会写**。本家原先**完全没有登记调用**：
       *
       * | provider | 选起点 | 登记分配 |
       * |---|---|---|
       * | buddy 系 | ✅ | ✅ |
       * | **codearts（本处）** | ✅ | ❌ **原先没有** |
       * | **officeace** | ✅ | ❌ **原先没有** |
       *
       * ⇒ `assignment` 恒 `undefined` ⇒ `slot` 兜底 `0`
       * ⇒ **所有子代理同一个起点** ⇒ 用户看到「分布方式没生效」。
       *
       * ⚠️ **顺序不能反**：`recordSubagentStart` 内部先同步更新缓存
       * （见 `account-pool.ts`），故登记后**紧接着**的 `decideSubagentStart`
       * 就能读到新 slot。反过来的话本次请求仍读到旧值（`undefined`）。
       *
       * ⚠️ 判据走共享的 `registerSubagentStartIfNeeded` —— 与
       *    `credential-resolver` **同一份实现**（本仓红线：同一语义不得两套）。
       */
      registerSubagentStartIfNeeded({
        pool,
        providerId: 'codearts',
        sessionId,
        parentSessionId: pool.subagentAssignmentOf?.('codearts', sessionId)?.parentSessionId
          ?? (sessionId === undefined ? undefined : resolveSubagentParent(sessionId)),
        setting: pool.subagentRotationFor?.('codearts'),
      })
      /**
       * ★★★ **必须先确认「本会话是子代理」，再算起点**
       *（2026-11-26 上游审计 P0-1 修复）。
       *
       * ## 缺陷（审计原话）
       *
       * > 「`subagent-start.ts:150  if (!options.hasAssignment) return false`
       * >   **但它只覆盖 `resolver` 那条腿**。而 codearts 走的是**另一条腿**：
       * >   `index.ts:1521  const subagentStart = decideSubagentStart({ ... })  // ← 没有 hasAssignment`」
       *
       * ## 实测（我复现了）
       *
       * | 主代理配置 | 实测（修前）|
       * |---|---|
       * | `sequence` | `acc1 → acc2` ❌ |
       * | `reverse` | `acc1 → acc3` ❌ |
       * | `hash` | `acc1 → acc3` ❌ |
       *
       * ⇒ **主代理一配子代理策略就被改号** —— 修 bug 引入更坏的 bug。
       *
       * ## 判据与 `credential-resolver` **同源**（本仓红线：同一语义不得两套）
       *
       * `credential-resolver` 用 `shouldDecideSubagentStartOnFirstUse`（含 `hasAssignment`）。
       * 这里**不能直接复用那个函数** —— 它管的是「首次写起点」，而 codearts 这条腿
       * 是「每次请求算起点」（它没有 `preferredRotation` 落盘）。
       * ⇒ 只取它**同样的一条判据**：`subagentAssignmentOf !== undefined`。
       *
       * ⚠️ 主代理**永不登记**分配表 ⇒ 这条闸门对主代理恒 `false` ⇒ 零回归。
       */
      const codeartsIsSubagent = sessionId !== undefined
        && sessionId.length > 0
        && pool.subagentAssignmentOf?.('codearts', sessionId) !== undefined
      if (codeartsIsSubagent) {
        const subagentStart = decideSubagentStart({
        providerId: 'codearts',
        sessionId,
        candidateIds: pool.listAccountsByProvider('codearts')
          .filter((a) => a.enabled)
          .map((a) => a.id),
        // ⚠️ codearts 无余额分档 ⇒ 「永久积分」这个概念对它不存在，恒 true。
        allowPermanent: true,
        pool,
        /**
         * ⚠️ **主代理起点必须从「父会话」读**（不是子代理自己的）：
         * 子代理的 sessionId 不可能被用户设过起点 ⇒ 恒 undefined
         * ⇒ 档位/错开基准整块失效（上游第四轮审计 P1 原话：
         * 「临期优先对子代理失效，child-2 拿到永久号」）。
         */
        ...(subagentMainStartIdOf('codearts', sessionId) === undefined
          ? {}
          : { mainSessionStartId: subagentMainStartIdOf('codearts', sessionId) }),
        ...(rotationStartId === undefined ? {} : { baseRotationStartId: rotationStartId }),
      })
        if (subagentStart.startId !== undefined) {
          rotationStartId = subagentStart.startId
        }
      }
      // WARN modelId 恒传空串：codearts 刻意不做模型级限流（见
      // ratelimit-misreport-behavior.spec.ts 的「已知例外」一节）。PR #59 顺手
      // 写成 modelId ?? '' 会让它开始按模型过滤 —— 症状是「限流标记把账号
      // 筛空 ⇒ 取不到号 ⇒ 误报未登录」，正是该 spec 明写要防的第 13 个受害者。
      const available = await pool.getAvailableAccount<CodeArtsCredential>(
        'codearts',
        '',
        undefined,
        rotationStartId,
      )
      /**
       * ★★★ **记下「本会话实际在用哪个号」**（2026-11-26 上游审计第二轮第 5 条修复）。
       *
       * ## 缺陷（审计原话）
       *
       * > 「**新方向「起点参照 = 主代理实际在用账号」—— 只对 buddy 有效**」
       * >
       * > | 检查 | 结果 |
       * > |---|---|
       * > | `setActiveAccount` 调用点 | **全仓只有 `resolver:728` 一处** |
       * > | codearts / officeace | **自建选号 ⇒ 从不写 `activeAccount`**（实测 `undefined`）|
       * > | ⇒ 对原报障两家 | **零作用**（仍参照下拉框）|
       *
       * ⇒ 用户实际报障的两家（codearts / officeace）恰恰**吃不到**这个新方向。
       *
       * ## 为什么必须在这里写
       *
       * `getAvailableAccount` 是**本家唯一的选号出口**（它内部走池的候选筛选 +
       * 旋转起点）⇒ 在这里写 = 覆盖本家全部选号路径，且与
       * `credential-resolver` 的 `report()` 出口**语义一致**（都是「本次真正选中的号」）。
       *
       * ⚠️ `sessionId === undefined`（目录 / 网关流量）不写 —— 与 `report()` 同判据。
       * ⚠️ `available === null` 时写 `undefined`（清空）—— 否则过期 id 会让
       *    子代理参照一个**早已不用的号**（与 `report(undefined)` 同语义）。
       */
      if (sessionId !== undefined) {
        pool.setActiveAccount('codearts', sessionId, available?.entry?.id)
      }
      /**
       * ⚠️ **这里原来有一段「选完回写 pin」的空 if 块，已删除**（2026-11-26）。
       *
       * 历史：它调 `pool.pinSubagentAccount(...)`，而该方法在
       * `ff7cf8f9` 的重构中**已被删除**（子代理起点改存 `preferredRotation`）。
       * ⇒ 只剩一个 `if (…) { }` 空壳，`subagentStart` 已移入上面的闸门块
       *   ⇒ 编译报 `Cannot find name 'subagentStart'`。
       *
       * ⚠️ 不要再加回来：`AccountPool` 已无此方法，写了就是**静默 no-op**
       *（上游审计第二轮「残留一项没清」点名的正是它）。
       */
      return available?.credential
    },
    // 续期按**账号池里的具体账号**走：`refreshAccountCredential` 读写的是
    // `CODEARTS_ACCOUNT_XXX`，而旧的 `service.refresh()` 读写的是已废弃的
    // 单凭据 ref —— 那会刷到另一个（不存在的）凭据上。
    refresh: async () => {
      const available = await pool.getAvailableAccount('codearts', '')
      if (available) await service.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
    },
    fetchRemoteModels: () => service.refreshModels(pool),
    // ⚠️ 完整性桥接（issue IKJVTF 复审，审计 I3）：CodeArts 的目录来自**两个**
    // 独立端点（gateway/config + snap builtin），`refreshModels` 会把各来源成败
    // 原地写进 `service.lastCatalogOutcome`。适配器据此判「这次目录完不完整」
    // —— 残缺时只展示、不永久缓存，冷却到期后可补齐。
    catalogComplete: () => {
      const outcome = service.lastCatalogOutcome
      return outcome === undefined ? undefined : isRemoteCatalogComplete(outcome)
    },
    accountPool: pool,
    // 图片字节桥接（2026-10-21 接通）。
    //
    // ⚠️ 复用**同一个** `makeReadImage(ctx)` —— 不另写第二套（其余 14 家全走它）。
    //
    // ⚠️ 只有 VL 模型（`kimi-k2.6-vl` / `Qwen3-VL-235B`）能收图，实测文本模型
    //    发图回 `InferHub.001001020.406 The request model is not multimodal`。
    //    适配器内部按 `codeartsAcceptsImage(model)` 判定，非 VL 模型**根本不读字节**
    //    （见 `stream()` 的注释），故这里不必再加一层判据。
    readImage: makeReadImage(ctx),
  })

  /**
   * `analyzeImage`：让**纯文本模型**也能看图（2026-10-21，用户诉求）。
   *
   * ## 为什么走适配器自己的 `stream()` 而不是 `ctx.llm.stream()`
   *
   * 直接用本适配器实例有三个好处，且都是**必须**的：
   * 1. 复用同一套凭据解析与**请求级换号**（池里哪个号能用、撞额度怎么换）；
   * 2. 复用 `codeartsAcceptsImage` 的读图闸门与 `image_url` 序列化（同一份实现）；
   * 3. 不经过 `ctx.llm` 的路由投影 —— 那条路会按**目标模型**的模态再判一遍。
   *
   * ## ⚠️ 每次识图是**一次独立的、非会话的**上游请求
   *
   * 它不写进会话历史、不占会话的 tool 轮次，与 IDE 的 `analyzeImage` 同构。
   * 故这里手工构造 `messages`（不传 `tools`、不传 system）。
   */
  const describeWithVision = async (
    imageDataUrls: readonly string[],
    prompt: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const visionModel = codeartsVisionModel()
    const parts: Array<Record<string, unknown>> = [
      ...imageDataUrls.map((url) => codeartsImagePart(url)),
      { type: 'text', text: prompt },
    ]
    let text = ''
    for await (const chunk of codearts.stream({
      provider: CODEARTS_PROVIDER,
      model: visionModel,
      messages: [{ role: 'user', content: parts }],
      signal,
    } as never)) {
      const typed = chunk as { type?: string; text?: unknown }
      if (typed.type === 'text-delta' && typeof typed.text === 'string') text += typed.text
    }
    if (text.trim().length === 0) {
      // ⚠️ 空正文要**明确报错**而不是返回空串：空串会让主模型以为"图上什么都没有"，
      // 从而给用户一个自信的错误答案（本仓对「空响应」一贯如此处理）。
      throw new Error(
        `analyzeImage: 识图模型（${visionModel}）没有返回任何文字；`
        + '可能是上游排队或图片格式不被接受，请稍后重试。',
      )
    }
    return text
  }

  installAnalyzeImage(
    ctx,
    { readImage: makeReadImage(ctx), describe: describeWithVision },
    (exec) => {
      // 与官方 `read_image` 的 `assertImageCapableRoute` 同一手法：
      // 先读会话已折叠的 `request/header` 路由，再回退到 agent options。
      const agent = (exec as {
        agent?: {
          options?: { provider?: string; model?: string }
          session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined }
        }
      }).agent
      const routed = agent?.session?.requestHeader?.()?.config
      return {
        provider: routed?.provider ?? agent?.options?.provider,
        model: routed?.model ?? agent?.options?.model,
      }
    },
    // ⚠️ 传 logger：`DSH_DISABLE_ANALYZE_IMAGE` 关闸时必须**留一条日志**，
    //    否则「工具不见了」与「注册静默失败」同形（后者是本工具栽过的坑）。
    { info: (message: string) => ctx.logger?.info?.(message) },
  )

  // ===== Buddy (腾讯 CodeBuddy) 服务 =====
  // 不注册斜杠命令：登录/状态/续期都在 Jet Hub 设置页完成（多账号 + 账号池），
  // 命令式的单凭据入口已无必要。

  /**
   * 按凭据 ref 解析 buddy 系凭据（CodeBuddy 与 WorkBuddy **共用这一个函数**）。
   *
   * 两站凭据同构（同一 CLI 内核、同一认证协议），差别只在 endpoint；
   * 解析这件事与 endpoint 无关，故不写两份。
   */
  const resolveBuddyCredentialByRef = async (refName: string): Promise<BuddyCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as BuddyCredential
    } catch {
      return undefined
    }
  }

  /**
   * 两个 buddy 各自的**按到期分档选号器**（各自一份余额缓存，绝不串味）。
   *
   * ⚠️ **为什么需要它**：一个 buddy 账号常同时持有多种资源包（实测 WorkBuddy
   * 每个号都有「Bonus Pack（14 天到期）」+「Free Plan Subscription（扣费截止
   * 8 年后）」），而**服务端扣哪个包不由插件决定**。插件能决定的只有「用哪个号」：
   * 优先用还有「15 天内到期积分」的号（那部分再不用就作废），只剩长期积分的号
   * 排最后 —— 与「锁定永久积分」配套（锁定时后者直接判不可用）。
   *
   * 判据出处见 `buddy-balance-rank.ts`（为什么是 15 天、为什么用 DeductionEndTime
   * 而不是 CycleEndTime / ExpiredTime，都有实测对照）。
   */
  const buddyBalanceSelector = new BuddyBalanceSelector({
    product: CODEBUDDY,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveBuddyCredentialByRef,
  })
  const fetcherForWorkbuddyCredential = async (credential: BuddyCredential): Promise<typeof fetch> => {
    const identity = typeof credential.access_token === 'string' ? credential.access_token : ''
    if (identity.length === 0) return getChannelFetcher(WORKBUDDY.id, '')
    const hit = await pool.findAccountIdByCredential(WORKBUDDY.id, identity).catch(() => '')
    return getChannelFetcher(WORKBUDDY.id, hit)
  }
  const workbuddyBalanceSelector = new BuddyBalanceSelector({
    product: WORKBUDDY,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveBuddyCredentialByRef,
    fetchBalance: async (credential, product) =>
      fetchCreditBalance(credential, product, await fetcherForWorkbuddyCredential(credential)),
  })

  /**
   * 在「候选为空、即将退到单凭据 ref」这一刻，先证明失败原因是不是**限流**。
   *
   * ## 它修的是什么（真实缺陷，2026-10-03）
   *
   * 用户报障：`/compact` 连续四次报
   * 「Compaction could not produce a useful summary」，会话日志里 `compaction/end`
   * 携带的真实错误却是 `buddy: no usable credential; log in from the Jet Hub
   * panel first` —— 而当时 Jet Hub 里 buddy 账号**已登录、已启用**，只是它被
   * `deepseek-v4.1-flash` 的模型级限流标记挡住（解禁时刻就在
   * `modelRateLimits` 里）。
   *
   * 链路：唯一的启用账号被限流 → 候选筛成空集 →
   * `select()` 只能回一个笼统的 `exhausted`（`reason` 在未锁定时被丢弃）→
   * 退到单凭据 ref `BUDDY_ACCESS_TOKEN`，而 Jet Hub 登录只写
   * `BUDDY_ACCOUNT_XXX`、该 ref **根本不存在** → 适配器抛 `MISSING_CREDENTIAL`。
   *
   * 即：**凭据问题被误报成「没登录」，而真实原因是限流**。用户据此去重新
   * 登录，方向完全错。这与本仓库已记录的同类病根一致 —— 用默认归类代替了
   * 对业务语义的判断（qoder 的 `110` 被误归 `SERVER`、`10605` 排队被漏判）。
   *
   * ⚠️ 这里**只改错误语义，不改可用性**：没有账号可用就是没有，压缩该失败
   * 仍然失败；修的是「用户看到的原因」。绝不静默换模型、也绝不绕过限流标记。
   *
   * ⚠️ **但「不改可用性」对 zcode 不成立** —— 正因如此，zcode **刻意不接**这条：
   * 其余各家的兜底读的是 Jet Hub 登录路径下**从不被写入**的 `*_ACCESS_TOKEN`，
   * 判定抛错时那条路本就取不到东西；而 zcode 的兜底 `zcode.current()` 会**再读
   * 一次账号池**且不看 `enabled`、仍能返回凭据 —— 加判定会把本来能跑通的一发
   * 变成硬失败。完整实测见 zcode 注册处那条注释。
   *
   * @param product - 目标 provider（用其 `id` 与 `displayName`）。**只要求这两个字段**：
   *   除 buddy / workbuddy 外，cline 也接这条（它同样会因模型级限流被挡住，
   *   而 `ClineProduct` 与 `BuddyProduct` 是两个类型）。
   * @param modelId - 本次请求的模型；空串时不做判定（与选号侧约定一致）。
   * @throws LlmError 带 `QUOTA_EXCEEDED` 码与解禁时刻，仅当**所有**启用账号
   *   都在该模型上受限时；其余情形静默返回，交给原有的 `MISSING_CREDENTIAL`。
   */
  const throwIfAllAccountsRateLimited = (
    product: { id: string; displayName: string },
    modelId?: string,
  ): void => {
    const limited = allAccountsRateLimitedForModel(
      // 只统计**启用**账号：停用账号本就不参与自动选号，把它们算进来会
      // 让「有一个号被停用」的普通情况被误报成「全部限流」。
      pool.listAccountsByProvider(product.id).filter(a => a.enabled),
      modelId ?? '',
    )
    if (limited === undefined) return
    throw new LlmError(
      `${product.displayName}：模型 ${modelId} 的可用账号均在限流中，`
      + `最近一个将于 ${new Date(limited.resetAtMs).toLocaleString('zh-CN')} 解禁。`
      + `可改用其它 provider / 模型，或等待解禁后再试（无需重新登录）。`,
      'QUOTA_EXCEEDED',
    )
  }

  /**
   * 「锁定永久积分 + 无可用账号」的报错文案（buddy / workbuddy / lobsterai / trae 共用）。
   *
   * ## ⚠️ 必须**分四种原因**报（与 Loomy 那条同型缺陷）
   *
   * 把「余额查询失败（一次网络抖动）」混成「额度已用尽」，用户会去解锁、
   * 或白等到明天 —— 而号其实有钱。故 `kind === 'unknown'` 单独一条文案。
   *
   * 同理，`kind === 'no-candidates'`（**一个候选都没筛出来**，余额分档压根
   * 没跑）也绝不能报「积分都已用尽」：那是在替服务端断言一件我们从没查过的
   * 事（真实报障 2026-10-13，CodeBuddy：`明明有积分却显示不可用`）。
   * ⚠️ 全被模型限流这一支已在 `credential-resolver.ts` 用
   * `throwIfAllRateLimited` 提前拦下（报出解禁时刻），故走到本分支的
   * `no-candidates` 主要是「没有任何启用中的账号」——但文案仍**并列**两种
   * 可能，不把话说死：判定本身依赖 `throwIfAllRateLimited` 被接线，
   * 谎报一个确定原因会把用户指向错误的方向。
   *
   * ⚠️ `kind === 'credential-only'`（**余额分档确实选出了有可用积分的号，
   * 只是那些号的凭据读不出来**）同样**绝不能**报「积分都已用尽」——
   * 那是**自相矛盾**（分档刚证明它有钱），且会把用户推向「解锁永久积分」
   * （不可撤回地烧钱）。这是 2026-10-14 审计实测打穿的漏网路径：
   * `pickBuddyAccount` 的 `reason` 在「候选非空但凭据全坏」时曾保持 `undefined`，
   * 被调用方的 `?? { kind: 'exhausted' }` 兜成「已用尽」。
   * 该文案必须**正向点名凭据**，并**明确劝阻解锁**。
   *
   * ## 为什么抽成函数而不是四家各写一遍
   *
   * 四家的文案**逐字相同**，只有 `displayName` 不同（`buddyExpiringWindowDays()`
   * 也在运行时解析，以便用户改窗口后文案跟着变）。各写一遍 = 改一处漏三处。
   *
   * @param displayName - 产品名（用户据此知道去哪个面板解锁）。
   */
  const buddyLockedError = (displayName: string, providerId: string) =>
    (reason: BuddyNoAccountReason): LlmError => {
      // ★ per-provider 窗口（2026-11-19）：文案里的「N 天内到期」必须与**实际筛号用的窗口**同源
      const days = resolveCreditWindow(providerId, safeCreditWindowReader(pool)).windowDays
      if (reason.kind === 'unknown') {
        return new LlmError(
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而本次余额查询未能全部完成`
          + `（${foldReasonErrors(reason.errors)}）。这些账号**可能仍有**「${days} 天内到期」`
          + '的积分 —— 请重试，或在 Jet Hub 对应面板检查凭据是否失效。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有启用中的账号，或全部账号都在本次请求的模型上受限）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认账号已启用、且未全部处于限流中；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地烧掉永久积分，而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用积分的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「积分用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地烧掉它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据，必要时重新登录。`,
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（2026-10-14 审计新增）：走到这里**只允许**是
       * `{ kind: 'exhausted' }` —— 它是**唯一**有事实依据可以说「积分用尽」的一档
       * （余额分档真的查过，且每个候选的可用积分都确实是 0）。
       *
       * 这里以前是**裸 `return`** 当兜底。将来给 `BuddyNoAccountReason` 再加一档时，
       * 它会**静默**落进「积分都已用尽」的文案 —— 而那句文案会把用户推向
       * 「解锁永久积分」（**不可撤回地烧钱**）。本 PR 修的 `no-candidates` 正是
       * 这个形态（它曾落进这里），故补一道**编译期**闸门，不再靠人记得改文案。
       *
       * 判据：把 `reason` 赋给**只剩 `exhausted` 那一档**的类型。若上面少接住一档
       * （`reason` 的联合里多出别的成员），`tsc` 当场报 `TS2322`
       * （联合类型不可赋给单成员类型），而不是静默退回「已用尽」文案。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而所有账号的「${days} 天内到期」`
        + '积分都已用尽。请在 Jet Hub 的 '
        + `${displayName} 面板解锁永久积分，或等待资源包到期后重新发放额度。`,
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * Qoder（`qoder` 国际版 / `qodercn` 中国版）的
   * 「锁定永久积分 + 无可用账号」报错文案。
   *
   * ⚠️ **不是漏抽 `buddyLockedError`，而是本家口径**必须**不同**：buddy 系的
   * 「临期」指服务端**资源包**（`DeductionEndTime`），而 Qoder
   * **逐包到期时刻根本拿不到**（见下）。照抄它会让用户按一个**在本家不存在**
   * 的判据去排查。
   *
   * ## ⚠️⚠️ 本家最关键的事实：**Qoder 的「临期桶」恒为 0**
   *
   * 这是本函数每一档文案都必须自洽的前提，先说清机制：
   *
   * | 事实 | 取证来源 |
   * |---|---|
   * | 上游只下发**聚合标量**（`userQuota` / `addOnQuota` 各一个 `total/used/remaining`），**没有逐包明细** | `/sash/api/v2/me/usage` 真机实测（见 `qoder-credits.ts` 文件头） |
   * | 逐包明细端点**不可用**：`/api/v1/me/quotas/{key}/histories`、`/api/v1/me/usages/big_model_credits/histories` 在 **qoder.cn 域 401**（只对浏览器登录态开放）、在 **openapi 域 404**；`/sash/*` 逐包端点全 404 | 2026-10-20 端点探测 |
   * | `usage.expiresAt` 是**永久哨兵**（`253402214400000` = `9999-12-31`），**不是**真实到期时刻 | 真机实测（同上） |
   * | 本机账号 `dedicatedResourcePackages` = `undefined`（那一路径目前取不到任何带日期的包） | 真机实测 |
   * | 到期**语义**是「领取后 30 天」（`benefit.validity = {mode:'RELATIVE_DAYS', days:30}`），但那是**活动声明**，不是某个包的**时刻** | `/sash/api/v1/me/campaigns` 真机实测 |
   *
   * ⇒ 聚合侧 `toPackage` 对**拿不到时刻**的包**不写 `deductionEndTime`**，
   * 于是 `splitBuddyCreditsByExpiry` 按**保守方向**把它们全归入**永久桶**：
   * **expiring 恒为 0**。锁定永久积分时，这样的账号一定被判 `none`（不可用）——
   * 这是**正确**行为（我们确实只能证明它只有永久积分）。
   *
   * ## 由此推出两条**文案纪律**（违反即误导）
   *
   * 1. **不得写「N 天内到期」「15 天内」这类绑定天数的说法**。Qoder 拿不到
   *    逐包时刻，任何天数都是**编造**；宿主的窗口（`buddyExpiringWindowDays()`，
   *    默认 15 天、可被 `DSH_BUDDY_EXPIRING_WINDOW_DAYS` 覆盖）对本家**不产生
   *    任何筛选效果**，写进文案只会让用户以为「等几天就会有临期额度可用」。
   *    ⚠️ 注意前端 `permanentLockCopy` 那一侧因为 registry 的
   *    `usesExpiryWindow: true` 会渲染出**带天数**的通用面板文案 —— 那是面板
   *    对「按到期分桶」这一能力的统一表述，**与本函数无关**；本函数是**真出
   *    故障时**用户看到的那句，必须写实际机制。
   * 2. **必须明说「解锁才能继续用」**。因为本家的临期桶恒为 0，
   *    「等一会儿就有临期额度」是**不可能发生**的事 —— 用户唯一的下一步是
   *    解锁（会消耗长期/永久积分，须如实告知）。
   *
   * ## 四档（与 buddy 同形，但措辞逐档按本家重写）
   *
   * `unknown` / `no-candidates` / `credential-only` / `exhausted`
   * —— 四者的**必要性**见 `BuddyNoAccountReason` 的定义注释，不在本处重复。
   *
   * ⚠️ **两站共用本函数，只换 `displayName`**：两站协议与端点形状逐字相同
   *（同一个 `QoderAdapter` 类、同一个 `fetchQoderCreditBalance`，差异全在
   * `QODER` / `QODER_CN` 的主机与 client_id），各写一遍 = 改一处漏一处。
   * 但 `displayName` **必须**逐站区分：两站账号不互通，用户要知道去哪个面板解锁。
   *
   * ⚠️ **本家没有地理分流问题**（与 MiniMax 国际站的关键差异）：
   * Qoder 两站各自有独立域名且互不 307。
   *
   * ⚠️ **错误码取 `QUOTA_EXCEEDED`**（与 buddy / Loomy 一致）：
   * 这确实是额度问题；且它**不在**宿主 `DEFAULT_RETRYABLE_CODES` 里，
   * 故不会被白重试 —— 锁定是**确定性**结果，重试无用。
   */
  const qoderLockedError = (displayName: string) =>
    (reason: BuddyNoAccountReason): Error => {
      if (reason.kind === 'unknown') {
        return new LlmError(
          // ⚠️⚠️ **不得声称「部分账号」**（2026-10-25 审计 A3-2）：
          // `BuddyNoAccountReason` 的 `unknown` 只带 `errors`、**没有候选总数**
          // ⇒ 无法区分「部分失败」与「全部失败」，而实测 3 个账号全失败时这里
          // 照样写「而**部分**账号的余额查询失败」——**事实性错误**，用户会以为
          // 还有账号没查（于是去等 / 反复重试）。改成中性措辞。
          //
          // ⚠️ 另一处（A3-1）：`errors` 是**逐账号**的，同一故障在每个账号上各
          // 产生一条**逐字相同**的串；旧实现 `slice(0, 2).join('；')` 让第二条
          // 信息量为零、并挤掉「唯一不同的线索」⇒ 经 {@link foldReasonErrors}
          // **先去重、再折叠、后截断**。
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而有账号的余额查询失败`
          + `（${foldReasonErrors(reason.errors)}）。`
          + '这些账号**可能仍有**可消耗的额度 —— 请重试，'
          + `或在 Jet Hub 的 ${displayName} 面板检查凭据是否失效`
          + '（Qoder 的凭据有有效期，失效后需要重新登录该账号）。'
          + '⚠️ 国际版（`openapi.qoder.sh`）本机网络不通时会**每次都**查不到余额，'
          + '若你用的是国际版请先确认该域名可达。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有启用中的账号，或全部账号都在本次请求的模型上受限）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认账号已启用、且未全部处于限流中；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地消耗长期积分，而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用额度的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「额度用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地消耗它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据，必要时重新登录。`,
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（与 buddy / Loomy 两份同型）：
       * 走到这里**只允许**是 `{ kind: 'exhausted' }`。把 `reason` 赋给单成员类型，
       * 将来 `BuddyNoAccountReason` 加了新档位却忘写文案时，`tsc` 当场报
       * `TS2322`，而不是静默落进「额度都已用尽」—— 那句会把用户推向
       * **不可撤回**的解锁操作。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      /**
       * ⚠️⚠️ **本档文案已按事实重写**（2026-10-21 对抗性审计发现：原文案与代码行为**相反**）。
       *
       * ## 原文案错在哪
       *
       * 旧文案逐字声称：
       * > 「Qoder 上游**只下发聚合额度、不给逐包到期时刻**，插件因此**无法确认**
       * >  哪些额度是临期的」
       * > 「说「等临期积分到期后重新发放」会让用户白等（**本家根本没有那个临期池**）」
       *
       * **两句都不成立**：`qoder-credits.ts` **确实**解析
       * `dedicatedResourcePackages[].expiresAt` 并写进 `deductionEndTime`
       *（支路 B，`e1d9bf1` + `1e1b6bb` 还专门加了旗标/哨兵判据）⇒
       * 一旦上游下发该字段，插件**完全能确认**哪些额度是临期的。
       *
       * 实测反例（构造报文，本机）：
       * ```
       * dedicatedResourcePackages: [{ remaining: 800, expiresAt: NOW + 60d }]
       * → split = { expiring: 0, permanent: 2500 }
       * ```
       * 该账号被判 `none`（正确，60 天后才到期、超出 15 天窗口），但**再等约 45 天**
       * 这个包就会自己进入临期档、账号自动恢复可用 ——「白等」这句恰好说反了：
       * 用户等下去**真的会**有临期额度。
       *
       * ## 为什么原文案会写成那样
       *
       * 它把「**本机两个账号**的 `dedicatedResourcePackages` 恰好是 `undefined`」
       * （一个**样本偶然**）写成了「上游**从不**下发」（一个**通用前提**）。
       * 这正是本仓库反复登记的那类错误：**样本缺失 ≠ 字段不存在**。
       *
       * ## 新文案的口径（三条纪律）
       *
       * 1. **不声称「拿不到逐包到期」** —— 拿到了就用；没拿到才落永久桶。
       * 2. **不写死天数**：15 天窗口可被 `DSH_BUDDY_EXPIRING_WINDOW_DAYS` 覆盖，
       *    写死数字会在用户改配置后自相矛盾。
       * 3. **必须给出「解锁」这条确定的出路**（这是唯一能立即恢复的操作），
       *    同时**如实提示**「若你的账号有带到期日的资源包，等它进入窗口后会自愈」
       *    —— 那是事实，不是安抚。
       */
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而当前账号的额度都属于`
        + '**长期 / 永久**那一类（要么上游没给逐包到期时刻，要么到期日还在'
        + '「临期窗口」之外 —— 窗口默认 15 天，可由 `DSH_BUDDY_EXPIRING_WINDOW_DAYS` 调整）。'
        + '⚠️ 锁定永久积分时，**无法证明有临期额度**的账号会被判为不可用'
        + '（宁可少用一个号，也不要把长期额度误当临期烧掉）—— 这是锁定的**预期效果**。'
        + `请在 Jet Hub 的 ${displayName} 面板**解锁**永久积分后继续使用`
        + '（解锁会真的消耗那些长期/永久额度）；'
        + '若你的账号确实有带到期日的资源包（`dedicatedResourcePackages`），'
        + '等它进入临期窗口后本账号会自动恢复可用，无需其它操作。',
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * AStudio 的「锁定永久积分 + 无可用账号」报错文案。
   *
   * ⚠️ **不是漏抽 `buddyLockedError`**，而是本家口径**必须**不同：
   * buddy 系的「临期」指「服务端资源包 `DeductionEndTime` 距今 < 15 天」，
   * 而 AStudio 的三个池语义是**会员 / 购买 / 赠送（活动）积分**，
   * 只有「赠送积分」实测带 `activityNextExpireTime`（会员与购买两池实测
   * 为 `null`，即长期有效）。用户按 buddy 那句「等待资源包到期后重新发放额度」
   * 去排查会找不到对应的东西。
   *
   * ⚠️ 若将来 `astudio-credits.ts` 的池分类变了（例如会员池也开始下发改期），
   * 本函数里的池名要跟着改 —— 它是**唯一**被用户看到的池名清单。
   *
   * ⚠️ 错误码取 `QUOTA_EXCEEDED`（与 buddy 系一致：这确实是额度问题，
   * 且不会像 `AUTH` 那样在部分客户端把 message 吞掉）。
   *
   * ⚠️ **本函数放在这里（`buddyLockedError` 之后、`loomyLockedError` 之前）是
   *    历史的偶然，不是约束**：它只用 `BuddyNoAccountReason`，与 buddy 三份同族，
   *    放哪都不影响正确性。**不要**为了让某个按位置切片做断言的既有用例通过而
   *    调整本函数的声明顺序 —— 2026-10-20 我一度这么做（那时
   *    `loomy-balance-error-contract.spec.ts` 的 `lockedErrorBody()` 用
   *    `indexOf('const buddy = new BuddyAuth')` 当切片终点，恰好把本函数圈了进去，
   *    于是本家 `QUOTA_EXCEEDED` 被当成 Loomy 的码核对而变红）。
   *    正确修法是**把那条断言的切片终点改精确**（改成「下一个同级 `const`」），
   *    已在该 spec 里改并写明理由。断言描述的是「这个函数用了哪些码」，
   *    不是「这个函数后面跟着谁」。
   */
  const astudioLockedError =
    (displayName: string, providerId: string) =>
    (reason: BuddyNoAccountReason): Error => {
      // ★ per-provider 窗口（2026-11-19）：文案里的「N 天内到期」必须与**实际筛号用的窗口**同源
      const days = resolveCreditWindow(providerId, safeCreditWindowReader(pool)).windowDays
      if (reason.kind === 'unknown') {
        return new LlmError(
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而本次余额查询未能全部完成`
          + `（${foldReasonErrors(reason.errors)}）。这些账号**可能仍有**「${days} 天内到期」`
          + '的积分 —— 请重试，或在 Jet Hub 的 AStudio 面板检查凭据是否失效'
          + '（AStudio 的凭据是本机客户端会话的拷贝，客户端退出登录会让它失效）。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有启用中的账号，或全部账号都在本次请求的模型上受限）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认账号已启用、且未全部处于限流中；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地烧掉永久积分，而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用积分的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「积分用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地烧掉它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据；AStudio 没有 OAuth 授权页，`
          + '需要在 AStudio 客户端登录后用「导入本机会话」重建凭据。',
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（与 buddy / Loomy 两份同型）：走到这里**只允许**是
       * `{ kind: 'exhausted' }`。把 `reason` 赋给单成员类型，将来
       * `BuddyNoAccountReason` 加了新档位却忘写文案时，`tsc` 当场报 `TS2322`，
       * 而不是静默落进「积分都已用尽」—— 那句会把用户推向不可撤回的解锁操作。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      /**
       * ⚠️⚠️ **本段文案已按代码实际行为重写**（2026-10-21 对抗性审计发现）。
       *
       * ## 原文案错在哪
       *
       * 旧文案把「临期」**唯一归给赠送池**：
       * > 「所有账号的「N 天内到期」积分（AStudio 的**赠送/活动积分**池）都已用尽。
       * >  会员积分与购买积分**通常是长期有效的**，锁定状态下动不到它们。」
       *
       * 而 `astudio-credits.ts` 的三个池（会员 / 购买 / 赠送）**同等地**走
       * `pushPool(...)`，各自把自己的 `{member,buy,activity}NextExpireTime`
       * 归一化进 `deductionEndTime` ⇒ **任何一个池**有窗口内到期都会被算进临期桶。
       *
       * 实测反例（构造报文，本机）：
       * ```
       * { memberBalance: 800, memberNextExpireTime: NOW+4d,
       *   buyBalance: 1000,   buyNextExpireTime: null,
       *   activityBalance: 0 }
       * → split = { expiring: 800, permanent: 1000 }
       *    ↑ 临期 800 **全部来自会员池**，赠送池一分没有
       * ```
       * ⇒ 用户拿着旧文案去「查赠送池」会一无所获，而真正快到期的在**会员池**。
       *
       * ## 旧文案为什么会写成那样
       *
       * 它把「本机实测时会员/购买两池的 `NextExpireTime` 恰好是 `null`」
       * 写成了「通常是长期有效的」这个**通用结论**。同一个错误的另一形态：
       * **样本偶然 ≠ 字段语义**。
       *
       * ## 新文案的口径
       *
       * 1. **三个池平等列出**（会员 / 购买 / 赠送），不猜哪个有到期；
       * 2. 保留 `days`（本家 `usesExpiryWindow: true`，那个天数**确实**是筛选判据，
       *    与 Qoder 不同 —— 那里拿不到逐包时刻、写天数才是编造）；
       * 3. 给出两条出路：解锁（确定可行）／等下一笔活动积分发放（若确因活动池用尽）。
       */
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而所有账号的「${days} 天内到期」`
        + '积分都已用尽。⚠️ AStudio 的**会员 / 购买 / 赠送（活动）**三个积分池'
        + '都会各自下发到期时间、都被计入临期判据 —— 不限于赠送池，'
        + '请在该账号的「资源包」明细里逐个核对（而不是只看赠送池）。'
        + `请在 Jet Hub 的 ${displayName} 面板解锁永久积分`
        + '（解锁后长期有效的部分才可用），或等待下一次活动积分发放。',
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * MiniMax Code 的「锁定永久积分 + 无可用账号」报错文案。
   *
   * ⚠️ **不是漏抽 `buddyLockedError`**，而是本家口径**必须**不同：
   * buddy 系的「临期」指服务端**资源包**（`DeductionEndTime`），
   * 而 MiniMax 的到期来自 `/minimax-cloud/api/v1/credit/details` 的
   * **每条明细各自带 `expire_at_ms`**（2026-10-20 实测真实账号 20 条全部有值，
   * 到期时刻 = 发放时刻 + 30 天）。buddy 那句「等待资源包到期后重新发放额度」
   * 在 MiniMax **没有对应物** —— 它的额度来自**每日签到**与活动发放，
   * 用户按 buddy 的口径去排查会找不到那个「资源包」。
   *
   * ⚠️ 两个产品（`minimax` / `minimaxintl`）**共用本函数**，只换 `displayName`：
   * 两站的积分语义与端点形状逐字相同（同一个 `fetchMinimaxCreditBalanceDetailed`，
   * 差异只在 `MINIMAX_INTL` 的主机与 ref 前缀），各写一遍 = 改一处漏一处。
   * 但 `displayName` **必须**逐站区分：两站账号不互通，用户要知道去哪个面板解锁。
   */
  const minimaxLockedError = (displayName: string, providerId: string) =>
    (reason: BuddyNoAccountReason): Error => {
      // ★ per-provider 窗口（2026-11-19）：文案里的「N 天内到期」必须与**实际筛号用的窗口**同源
      const days = resolveCreditWindow(providerId, safeCreditWindowReader(pool)).windowDays
      if (reason.kind === 'unknown') {
        return new LlmError(
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而本次余额查询未能全部完成`
          + `（${foldReasonErrors(reason.errors)}）。这些账号**可能仍有**「${days} 天内到期」`
          + '的积分 —— 请重试，或在 Jet Hub 的对应面板检查凭据是否失效。'
          + '⚠️ **国际版**另有地理分流风险：`agent.minimax.io` 会按出口 IP 把大陆来源'
          + ' 307 到中国站，而中国站不认国际站 token ⇒ 表现为余额查询恒失败'
          + '（issue IKMEVG）；请通过代理将出口 IP 切换到海外（右上角「渠道代理」、'
          + '账号卡片「代理」或「设置 → 网络与代理」）。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有启用中的账号，或全部账号都在本次请求的模型上受限）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认账号已启用、且未全部处于限流中；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地烧掉永久积分，而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用积分的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「积分用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地烧掉它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据，必要时重新登录。`,
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（与 buddy / Loomy / AStudio 三份同型）：走到这里
       * **只允许**是 `{ kind: 'exhausted' }`。把 `reason` 赋给单成员类型，
       * 将来 `BuddyNoAccountReason` 加了新档位却忘写文案时，`tsc` 当场报
       * `TS2322`，而不是静默落进「积分都已用尽」—— 那句会把用户推向
       * **不可撤回**的解锁操作。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而所有账号的「${days} 天内到期」`
        + '积分（MiniMax 的**签到 / 活动发放**额度，每条明细自带 30 天有效期）都已用尽。'
        + '长期有效的部分在锁定状态下动不到它们。'
        + `请在 Jet Hub 的 ${displayName} 面板解锁永久积分，或等待下一次签到 / 活动发放。`,
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * AutoClaw（国内站 / 国际版）的「锁定永久积分 + 无可用账号」报错文案。
   *
   * ⚠️ **不是漏抽 `buddyLockedError`**，而是本家池名**必须**不同：
   * buddy 系的「临期」指**服务端资源包**（`DeductionEndTime`），而 AutoClaw 的
   * 批次来自**钱包流水**（`wallets` + `wallet_expires_at`），且**永久桶按描述分组**
   * （`autoclaw-credits.ts` 的 `permanentByLabel`）—— 上游给什么描述就是什么包名。
   * 照抄 buddy 那句会让用户去钱包里找一个叫「资源包」的东西，而
   * AutoClaw 面板上根本没这个名字。
   *
   * ⚠️⚠️ **本函数文案不得点名具体池名**（2026-10-21 二轮审计，P1）：
   * 初版写过「活动赠送」「注册奖励」，那两个名字**没有任何实测来源**（详见
   * `exhausted` 档的注释）。仓库内实测到的真实包名是
   * 「`AutoClaw 用户登录奖励积分，7天有效`」「`每日签到`」这类**上游原样字符串**，
   * 编一个分组名会让用户照着去找、一无所获。
   *
   * ## 四档（与 buddy / minimax 同形，措辞按本家重写）
   *
   * `unknown` / `no-candidates` / `credential-only` / `exhausted` ——
   * 四者的**必要性**见 `BuddyNoAccountReason` 的定义注释，不在本处重复。
   *
   * ## ⚠️ 与 minimax 的关键差别：**没有地理分流**
   *
   * AutoClaw 两站各有独立域名（国内 `autoglm-api`、国际 `autoglm-api.autoglm.ai`），
   * **互不 307** ⇒ 本家文案**不得**照抄 minimax 那段「配置代理」的指引
   * （照抄会让用户去改一个**不生效**的设置）。这句已写进 `unknown` 档的反面：
   * 只说「检查凭据」。
   *
   * ## 错误码取 `QUOTA_EXCEEDED`
   *
   * 与 buddy / Loomy / minimax 一致：这确实是额度问题，且它**不在**宿主
   * `DEFAULT_RETRYABLE_CODES` 里 ⇒ 不会被白重试（锁定是**确定性**结果）。
   *
   * ⚠️⚠️ **但 `unknown` 档存在一处全仓既有的自相矛盾**（2026-10-21 二轮审计指出，登记不修）：
   *
   * 该档文案写「**请重试**」，而错误码 `QUOTA_EXCEEDED` **不可重试** ⇒ 用户按文案
   * 去重试，宿主不会自动重试、手动重试大概率仍是同一失败。
   *
   * 实测全仓口径（`grep` 六份 `lockedError` 的 `unknown` 档）：
   *
   * | 函数 | 码 | 可重试 | 文案 |
   * |---|---|---|---|
   * | `buddyLockedError` / `qoderLockedError` / `astudioLockedError` / `minimaxLockedError` / **`autoclawLockedError`** | `QUOTA_EXCEEDED` | ❌ | 「请重试」 |
   * | `loomyLockedError` | **`TRANSPORT`** | ✅ | 「请稍后重试」 |
   *
   * ⇒ **五家一致、Loomy 独异**。这不是本次引入的回归（本函数只是跟随了多数派），
   *   而是**既有的一致性缺口**。
   *
   * **为什么不修**：改错误码要碰红线 —— `AUTH` / `QUOTA` 类码在部分客户端会
   * **连 message 一起吞掉**（IKLBSH 复发形态），`QUOTA_EXCEEDED` 是刻意选的
   * （`QUOTA` 会被 harness 换成固定文案）。改文案（去掉「请重试」）又要同步五家
   * + 相关断言，属独立任务。⇒ 登记，不捎带。
   *
   * ⚠️ 两站共用本函数，只换 `displayName`；`displayName` **必须**逐站区分
   * （两站账号不互通，用户要知道去哪个面板解锁）。
   *
   * ## ⚠️ 位置约束（与 astudio 那处同理）
   *
   * 本函数放在 `loomyLockedError` **之前**，理由是**可读性**（同一屏内与 autoclaw 等
   * 同样使用 `QUOTA_EXCEEDED` 的锁定错误排在一起），**不是**为了躲某个切片。
   *
   * ⚠️⚠️ **原先这里写的是「插进 Loomy 区间会让 `loomy-balance-error-contract.spec.ts`
   * 必然变红」—— 那是错的**（2026-11-01 二审实测）：该 spec 的终点锚点早在
   * 2026-10-20 就从 `const buddy = new BuddyAuth` 换成了 `'\n  const '`（下一个同级
   * 声明），它自己的注释 `:35-47` 明写「就是为了别人插 const 时不再被迫挪顺序」。
   * 实测在该区间插一个用 `'QUOTA_EXCEEDED'` 的同级 const，那个切片**逐字节不变**。
   * ⇒ 位置的真正守卫是 `tests/unit/magicrew-lock-wiring.spec.ts` 的
   * `expect(mine).toBeLessThan(loomy)`，不要再靠「会变红」这种口耳相传的理由排序。
   */
  const autoclawLockedError = (displayName: string, providerId: string) =>
    (reason: BuddyNoAccountReason): Error => {
      // ★ per-provider 窗口（2026-11-19）：文案里的「N 天内到期」必须与**实际筛号用的窗口**同源
      const days = resolveCreditWindow(providerId, safeCreditWindowReader(pool)).windowDays
      if (reason.kind === 'unknown') {
        return new LlmError(
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而本次余额查询未能全部完成`
          + `（${foldReasonErrors(reason.errors)}）。这些账号**可能仍有**「${days} 天内到期」`
          + '的积分 —— 请重试。'
          + `⚠️ 若持续失败，请在 Jet Hub 的 ${displayName} 面板检查凭据是否失效`
          + '（AutoClaw 的 access_token 是**明文 JWT、寿命恒 24h**，过期后需要重新登录）。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有启用中的账号，或全部账号都在本次请求的模型上受限）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认账号已启用、且未全部处于限流中；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地消耗永久积分（流水里那些**不带到期时间**的发放批次），
        //    而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用积分的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「积分用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地消耗它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据，必要时重新登录。`,
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（与 buddy / Loomy / AStudio / MiniMax 四份同型）：
       * 走到这里**只允许**是 `{ kind: 'exhausted' }`。把 `reason` 赋给单成员类型，
       * 将来 `BuddyNoAccountReason` 加了新档位却忘写文案时，`tsc` 当场报
       * `TS2322`，而不是静默落进「积分都已用尽」—— 那句会把用户推向
       * **不可撤回**的解锁操作。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      /**
       * ⚠️⚠️ **本档文案已按「可核实的池名」重写**（2026-10-21 二轮审计，P1 文案失实）。
       *
       * ## 原文案错在哪
       *
       * 初版写「**永久桶**（**「活动赠送」「注册奖励」** 等不带到期时间的批次）」。
       * 审计员逐层考古后确认：**这两个名字没有任何实测来源**，是编的。
       *
       * 事实链：
       * - `parseAutoclawLedgerBatches` 的包名取 `metadata.description > description > source`，
       *   即**上游给什么就是什么**，可能是任意字符串；
       * - 仓库内**唯一**的实测包名样本是「`AutoClaw 用户登录奖励积分，7天有效`」
       *   与「`每日签到`」（`tests/unit/autoclaw-credits.spec.ts` 的 fixture 注明为实测形状）；
       * - 「活动赠送 / 注册奖励」的最早出处是 `autoclaw-credits.ts` 里**描述代码分支**的
       *   一句注释（「无到期字段的发放（活动赠送的永久分）」），随后经
       *   registry 注释 → 审计报告 → 本次提交 → 本函数文案 **五层转述**，
       *   从未有一次报文支撑。
       *
       * ## 用户可见后果（改前）
       *
       * 用户拿着「去找叫『活动赠送』『注册奖励』的分组」去翻钱包流水，
       * **一无所获**（真实名字是「AutoClaw 用户登录奖励积分，7天有效」这类长句）。
       *
       * ## 改法
       *
       * **不再点名任何具体池名**，改为描述**判据本身**（「流水里不带到期时间的发放」）
       * —— 判据是代码里可核实的，池名不是。
       */
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而所有账号的「${days} 天内到期」`
        + '积分（AutoClaw 的**带到期时间的发放批次** —— 钱包流水里那些'
        + '带有效期的「每日签到 / 登录奖励」等发放）都已用尽。'
        + '**永久桶**（流水里**不带到期时间**的那些发放）在锁定状态下动不到它们'
        + ' —— 这是锁定的预期效果。'
        + `请在 Jet Hub 的 ${displayName} 面板解锁永久积分，或等待下一次签到 / 活动发放。`,
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * Magicrew（国内 `magicrew` / 国际版 `magicrewintl`）的
   * 「锁定永久积分 + 无可用账号」报错文案（2026-11-01 用户要求加锁定）。
   *
   * ## 本家的积分形状（决定文案能说什么、不能说什么）
   *
   * `GET /api/v1/quota/points/total` 只给两样东西：`total_points` 与
   * `expiring_quota_details[]`（**带到期时间**的批次）。两者的差额是上游
   * **不下发任何到期时间**的积分 —— 也就是用户口径的**永久积分**
   *（取证：国内 2661 total / 1661 批次 / 残差 1000；国际 347 / 247 / 100，
   * 见 `magicrew-credits.ts` 的合成包注释）。⇒ 文案里可以说「永久积分」
   *（判据是**有没有到期时间**，不是某个池名），但**不得**点名任何积分池
   *（上游不下发池名，那会是 AutoClaw 那次「编池名」的同型缺陷）。
   *
   * ## 与领居家四份的差异（**不是漏抽公共函数**）
   *
   * buddy / qoder / astudio / minimax / autoclaw 五家的 `exhausted` 文案都在描述
   * 「活动赠送 / 签到包」这类**有名字的桶**。本家**没有桶名**，只有一个
   * 「到期时间有无」的判据 ⇒ 强行共用会写出一句无从核实的话
   *（`foldReasonErrors` 那类公共部分已复用，`lockedError` 文案逐家独有是本仓惯例）。
   *
   * ## 错误码取 `QUOTA_EXCEEDED`
   *
   * 与其余五家一致：这确实是额度问题，且它**不在**宿主
   * `DEFAULT_RETRYABLE_CODES` 里 ⇒ 不会被白重试（锁定是**确定性**结果）。
   * ⚠️ `unknown` 档文案写「请重试」而该码不可重试 —— 这是**全仓既有**的自相矛盾
   *（`autoclawLockedError` 的注释里已登记过同样的六家口径），本次**跟随多数派、
   * 不单独开例外**；要修应六家一起改，属独立任务。
   *
   * ## 位置约束
   *
   * 本函数放在 `loomyLockedError` **之前**，理由是**可读性**（同一屏内与 autoclaw 等
   * 同样使用 `QUOTA_EXCEEDED` 的锁定错误排在一起），**不是**为了躲某个切片。
   *
   * ⚠️⚠️ **原先这里写的是「插进 Loomy 区间会让 `loomy-balance-error-contract.spec.ts`
   * 必然变红」—— 那是错的**（2026-11-01 二审实测）：该 spec 的终点锚点早在
   * 2026-10-20 就从 `const buddy = new BuddyAuth` 换成了 `'\n  const '`（下一个同级
   * 声明），它自己的注释 `:35-47` 明写「就是为了别人插 const 时不再被迫挪顺序」。
   * 实测在该区间插一个用 `'QUOTA_EXCEEDED'` 的同级 const，那个切片**逐字节不变**。
   * ⇒ 位置的真正守卫是 `tests/unit/magicrew-lock-wiring.spec.ts` 的
   * `expect(mine).toBeLessThan(loomy)`，不要再靠「会变红」这种口耳相传的理由排序。
   */
  const magicrewLockedError = (displayName: string, providerId: string) =>
    (reason: BuddyNoAccountReason): Error => {
      // ★ per-provider 窗口（2026-11-19）：文案里的「N 天内到期」必须与**实际筛号用的窗口**同源
      const days = resolveCreditWindow(providerId, safeCreditWindowReader(pool)).windowDays
      if (reason.kind === 'unknown') {
        return new LlmError(
          `${displayName}：无法确认是否有可用账号。已锁定永久积分，而本次余额查询未能全部完成`
          + `（${foldReasonErrors(reason.errors)}）。这些账号**可能仍有**「${days} 天内到期」`
          + '的积分 —— 请重试。'
          /**
           * ⚠️⚠️ **「先按括号里的原因办」，不要把用户第一时间引向凭据**（2026-11-04 真机）。
           *
           * 原句只有「若持续失败…检查凭据是否失效」，而真机上九个账号全部是
           * **HTTP 403**（网关层拒绝，火山 WAF）—— 凭据一个都没坏。
           * 用户照着那句去重登，做完仍然报错，**且看不出自己白做了一轮**。
           *
           * 本档的 `errors` 现在来自详细变体（`fetchMagicrewBalanceDetailed`），
           * 含状态码 / 「网络异常」/ 上游业务码 ⇒ 括号里**已经**是原因。
           * 于是把凭据与组织码两条**降级为「原因不明确时」的兜底**，并点明
           * 403/405 这一格的正确动作（不要重登）。
           *
           * ⚠️⚠️⚠️ **归因已被真机推翻三次**（2026-11-04 七审 + 2026-11-08 IKTPRV）：
           * ①「境外出口」被完整出口矩阵证伪；②该矩阵又把结论推到「本机这条出口被
           * 网关按 IP 段拒掉」；③**但那份矩阵只变出口、UA 恒为旧常量**
           * （`Chrome/141.0.0.0 Safari/537.36`）⇒ 无法把两者分开。2026-11-08 的
           * 对照是同一出口、同一时刻只改 UA：国际站匿名 / 假 Bearer / **真实 JWT +
           * 组织码**三种都 **405**，换成真实 build 号立刻 **200**
           * （积分 / 目录 / 聊天三条腿全过）⇒ **国际站的 403/405 是本插件自己的 UA
           * 命中阿里 WAF 黑名单**，「改出口 / 设直连」对它是**反向指路**。
           * ⚠️ 国内站（火山）是另一层（速率 / 瞬时封禁，约 10 分钟恢复），两站
           * **不可合并归因**。
           * ⇒ 文案的**第一出手动作**必须是「升级插件」（旧版 UA 在名单上，升级即好），
           * 直连与换网络降级为「升级后仍如此」的兜底。
           */
          + '⚠️ 处理顺序：括号里的原因**来自余额接口本身**，请先按它办 —— '
          + '若写的是 HTTP 403 / 405 或网络异常，那是**上游网关（WAF）拒绝了本机请求**，'
          // ⚠️ 点 `403 / 405` 两个码而**不是**只点 403（2026-11-04 四审建议 ③(1)）：
          //    真机上海外出口下**国内站回 403、国际站回 405**（2026-11-04 取证），
          //    本档是两站共用的（`magicrewLockedError('超级麦吉', 'magicrew')` / `…('MagiCrew (国际版)')`），
          //    只写 403 会让国际站用户在锁定态看到与卡片上不符的码、以为说的是另一件事。
          + `不是凭据问题、也不是积分用尽（旧版实测直连与多个代理出口都回 403 / 405，`
          + '但那份矩阵只变出口、UA 恒为旧常量）——'
          // ⚠️ 第一出手动作必须是「升级插件」（2026-11-08 IKTPRV）：旧版 UA 命中黑名单，
          //    升级即好；反过来先把用户引去改代理是**反向指路**。
          + '**第一步是升级本插件到最新版**（旧版硬编码的浏览器 UA 已被上游列入黑名单，'
          + '会整站 405）；升级后仍如此，再在代理软件里给该站点加一条直连规则试一次，'
          + '最后才考虑换网络环境（如手机热点）重试；持续如此只能等服务方放行），'
          + '**不用重新登录**。'
          + `原因不明确时，再在 Jet Hub 的 ${displayName} 面板检查凭据是否失效`
          + '（本家的推理凭据是定期轮换的 `mgw_` key，JWT 过期后需要重新登录）；'
          // ⚠️ 点名 `organizationCode` 是可诊断性的唯一出路：`fetchMagicrewBalance`
          //    没有「缺组织码」前置守卫（签到侧有，用的是 `product.needsOrgOnGateway`）
          //    ⇒ 缺组织码时请求照发、上游回 `code 2182`（用户所在组织不存在）⇒ 落到本档，
          + '需要网关组织码的站点，还要确认该账号登录时选过组织（`organizationCode` 已记录）。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'no-candidates') {
        // ⚠️ **不得照抄 buddy 系那句「或全部账号都在本次请求的模型上受限」**（2026-11-01 二审）：
        //    `candidatesOf()` 只用两个条件筛候选 —— `a.enabled` 与
        //    `modelRateLimits[modelId]` 未过期。而本家**从不写** `modelRateLimits`：
        //    写它的是各适配器里的 `updateModelRateLimit()` 调用，而
        //    `src/magicrew-adapter.ts` / `src/magicrew.ts` / `src/magicrew-credits.ts`
        //    里该调用 **0 处** ⇒ 第二个条件恒放行 ⇒ 本档只可能是「没有启用中的账号」。
        //
        //    ⚠️ **不要**用 `rateLimit` 当理由：两站在 `src/provider-registry.ts` 里
        //    都写的是 `rateLimit: false`（2026-11-01 三审更正 —— 本条原写「国内站
        //    省略该字段」，实测已不成立），而该字段管辖的是「重测 / 重置」按钮，
        //    **不驱动** `modelRateLimits` 的写入。写进文案就是让用户排查一个不可能
        //    存在的方向。
        return new LlmError(
          `${displayName}：没有可用账号。已锁定永久积分，而本次**没有任何候选账号**`
          + '（该 provider 下没有**启用中**的账号）。'
          + `请在 Jet Hub 的 ${displayName} 面板确认至少有一个账号处于启用状态；`
          + '或改用其它 provider / 模型，或解锁永久积分后重试。',
          'QUOTA_EXCEEDED',
        )
      }
      if (reason.kind === 'credential-only') {
        // ⚠️ **必须与「积分用尽」逐字分开**，且要**明确劝阻解锁**：解锁会不可
        //    撤回地消耗永久积分，而本情形的根因在凭据、与积分无关。
        return new LlmError(
          `${displayName}：无法使用任何账号。已锁定永久积分，而余额分档**确实选出了**`
          + '有可用积分的账号 —— 但它们的**凭据读不出来**（凭据缺失 / 已失效 / 被并发续期覆盖）。'
          + '⚠️ 这与「积分用尽」是两件事，**不要去解锁永久积分**（解锁会不可撤回地消耗它们）。'
          + `请在 Jet Hub 的 ${displayName} 面板检查这些账号的凭据，必要时重新登录。`,
          'QUOTA_EXCEEDED',
        )
      }
      /**
       * ⚠️⚠️ **穷尽性守卫**（与 buddy / Loomy / AStudio / MiniMax / AutoClaw 五份同型）：
       * 走到这里**只允许**是 `{ kind: 'exhausted' }`。把 `reason` 赋给单成员类型，
       * 将来 `BuddyNoAccountReason` 加了新档位却忘写文案时，`tsc` 当场报
       * `TS2322`，而不是静默落进「积分都已用尽」—— 那句会把用户推向
       * **不可撤回**的解锁操作。
       */
      const exhaustedOnly: { kind: 'exhausted' } = reason
      void exhaustedOnly
      return new LlmError(
        `${displayName}：没有可用账号。已锁定永久积分，而所有账号的「${days} 天内到期」`
        + '积分（上游 `expiring_quota_details` 里那些**带到期时间**的批次）都已用尽。'
        + '**永久积分**（上游**不下发到期时间**的那部分）在锁定状态下动不到它们'
        + ' —— 这是锁定的预期效果。'
        + `请在 Jet Hub 的 ${displayName} 面板解锁永久积分，或等待下一次签到 / 活动发放。`,
        'QUOTA_EXCEEDED',
      )
    }

  /**
   * ★★★ **子代理专属起点与模型的事件接线**（2026-11-23）。
   *
   * ## 三个事件各管一件事
   *
   * | 事件 | 用途 | 宿主证据 |
   * |---|---|---|
   * | `subagent/start` | 记下「这个 sessionId 是子代理 + 父会话 + slot」| `dsh-subagent/lib/index.js:158` |
   * | `subagent/end` | 标记结束（**保留**记录，供 resume）| 同上 `:166` |
   * | `agent/pre-step` | 按 sessionId 改写子代理的模型 | `dsh-agent/runtime-types.ts:351` |
   *
   * ## 为什么必须用 `ctx.inject(['agents'], …)` 包起来
   *
   * `agent/pre-step` 由 `dsh-agent` 提供，`subagent/*` 由 `dsh-subagent` 提供。
   * 没有这两个服务的 profile（纯 CLI / 精简装配）里，直接 `ctx.on(...)` 会让
   * 插件**永久 pending**（cordis 的注入语义）。
   * ⇒ 与既有 `installLoopResume` / `installRateLimitResume` 同款，用 inject 包。
   *
   * ⚠️ 只订阅 `agent/pre-step`（不需要 `agents` 的其它能力）——
   * 事件在 plugin 的 root scope 上声明为可观察，探针已实证能收到
   *（`subagent/start` payload 带 `parentSessionId` + `id`，实测见提交说明）。
   */
  /**
   * ★★★ **按 sessionId 查父会话 id —— 读宿主会话头**（2026-11-24）。
   *
   * ## 这是上游第 3 轮审计建议的**路 1**（原话）
   *
   * > 「这个功能现在卡在一个根本障碍上：**插件拿不到「谁是子代理、父是谁」**。
   * >   三条可能的路，按可行性排：
   * >   **1. 从宿主会话头读**：`header.parentSession`（`dsh-session` types:76）
   * >      是**真的有**的……这比 `subagent/start` payload 靠谱得多。」
   *
   * ## 为什么它比事件可靠（实测结论）
   *
   * | 来源 | 性质 | 失效窗口 |
   * |---|---|---|
   * | `subagent/start` 事件 | **瞬时** | 插件晚挂载 / 重启期间的事件**永远收不到** |
   * | **`session.header.parentSession`** | **持久** | 无 |
   *
   * ⚠️ 两者**当前都有值且一致**（P0 探针：payload 的 `parentSessionId` 与
   *    `session.header.parentSession` 是同一个 id）。⇒ 优先用会话头。
   *
   * ## 读取路径（实测确认）
   *
   * ```
   * agents.get(sessionId)?.session?.header?.parentSession
   * ```
   *
   * ⚠️ **必须走 `header` 这一层**：`session.parentSession` 直接读是 `undefined`
   *    （探针实测，`session` 上只有 `header` / `log` / `deriveMessages` 等）。
   *
   * ⚠️ 任何一步拿不到 ⇒ `undefined`（**绝不猜**）。
   *    主代理没有 `parentSession` ⇒ 自然返回 `undefined` ⇒ 下游判「不是子代理」。
   */
  const resolveSubagentParent = (sessionId: string): string | undefined => {
    try {
      /**
       * ★★★ **必须 `ctx.get('agents')`，不能 `ctx.agents`**（2026-11-24，对抗审计 P0）。
       *
       * ## 缺陷
       *
       * `agents` **不在本插件的静态 `inject` 里**（`inject = ['credentials',
       * 'commands', 'llm']`，见本文件 `:370`）。cordis 4.1 对**未注入的服务**
       * 走属性访问时会抛 `cannot get property "agents" without inject`，
       * 而下面那个 `catch` 把它吞成 `undefined` ⇒ **父 id 恒 `undefined`**
       * ⇒ `isSubagentSession` 恒 `false` ⇒ **分配表恒 `{}`** ⇒ 子代理起点 / pin /
       * 用户手选 / badge 全部静默失效（**与第三轮同一个症状**）。
       *
       * ## 为什么用了 `as unknown as { agents?: ... }` 还是不行
       *
       * 类型断言只骗 TypeScript，**运行时 cordis 的 Proxy 照样抛**。
       * 审计用宿主那份 cordis 逐字复刻验证：as-implemented = `undefined`
       *（JSON 里那个键直接消失），而 `ctx.get('agents')` = `'parent-9'` ✅
       *
       * ## 本文件早有同一条教训
       *
       * `:4438` 那段注释（读图桥接）写着：「必须**惰性** `ctx.get('attachments')`，
       * 不能写 `ctx.attachments` —— 后者会抛 `cannot get property … without inject`
       * 并**打断整个 `apply()`**」。DSH 自家插件对非注入服务**一律用 `.get()`**。
       *
       * ⚠️ `.get()` 在没有该服务的 profile（headless/CLI）上返回 `undefined`
       *    ⇒ 走下面的早退分支 ⇒ 下游判「不是子代理」⇒ **行为与本轮之前一致**（不猜）。
       */
      const registry = ctx.get('agents') as
        | { get?: (id: string) => unknown }
        | undefined
      const agent = registry?.get?.(sessionId)
      if (agent === undefined || agent === null) return undefined
      const session = (agent as { session?: unknown }).session
      if (session === undefined || session === null) return undefined
      const header = (session as { header?: unknown }).header
      if (header === undefined || header === null) return undefined
      const parent = (header as { parentSession?: unknown }).parentSession
      if (typeof parent !== 'string' || parent.length === 0) return undefined
      return parent
    } catch {
      /** ⚠️ 任何异常都不能影响选号（这是每发请求都要跑的路径）。 */
      return undefined
    }
  }

  /**
   * ★★★ **读「主代理当前起点」**（子代理错开的基准，2026-11-25）。
   *
   * ## 为什么必须单独一个函数
   *
   * 子代理的错开基准应当是**主代理正在用的那个号**，
   * 而它存在 `preferredRotation[provider][主代理 sessionId]`。
   * 子代理自己的 `sessionId` 是**另一个** —— 直接拿它去查恒 `undefined`
   * （用户不可能给一个还没存在的子代理设过起点）。
   *
   * ⚠️ 上游第四轮审计 P1 的原话就是这个缺陷：
   *   「临期优先对子代理失效：池 `[临期, 临期, 永久]` 时 `child-2`
   *     会拿到永久号、先烧永久积分」。
   *
   * ## 父会话 id 的两个来源（优先级从高到低）
   *
   * | 来源 | 可靠性 |
   * |---|---|
   * | 分配记录里的 `parentSessionId`（落盘事实）| **高** |
   * | `resolveSubagentParent`（会话头 / 进程内表）| 低 —— 重启后可能为空 |
   *
   * ⚠️ 两个都要试：只靠会话头会在「分配记录还没建立」的首轮窗口失效，
   *    只靠分配记录会在「读不到会话头」的宿主版本差异下失效（两者互补）。
   *
   * @returns 主代理起点账号 id；拿不到 ⇒ `undefined`（调用方按「无锚点」降级）
   */
  const subagentMainStartIdOf = (
    providerId: string,
    sessionId: string | undefined,
  ): string | undefined =>
    /** ⚠️ 实现已抽到模块级 `resolveSubagentMainStartId`（可单测，见其注释）。 */
    resolveSubagentMainStartId(pool, providerId, sessionId, resolveSubagentParent)


  /**
   * Loomy 的「锁定永久积分 + 无可用账号」报错文案（issue IKMCOO 缺陷 2/3）。
   *
   * ⚠️ **与 buddy 那份分开**（不是漏抽）：Loomy 的口径是「**今日赠送额度**」
   * （服务端每日刷新的那个池），而 buddy 系是「N 天内到期的资源包」——
   * 两者是不同的业务概念，合并成一句会让用户按错误的判据去排查。
   *
   * ⚠️⚠️ **必须分「全部查不到」与「部分查不到」**（issue IKMCOO 缺陷 2，
   *   2026-10-16）：原实现只有一档 `unknown`，判据是「有任一候选失败」，
   *   于是 **3 个号全查不到**也被报成「**部分**账号的余额查询失败」，
   *   并建议「检查凭据是否失效」—— 而本机实测（4 个账号 `/points/records`
   *   全部 200、字段完整）凭据**全部有效**，照着做完全无效。
   *
   * ⚠️⚠️ **错误码用 `TRANSPORT`，不用自定义码**（issue IKMCOO 缺陷 3，
   *   2026-10-16 实测修正）：原判据里我先写的是新增码 `BALANCE_UNAVAILABLE`，
   *   实读宿主 `@deepseek-ai/dsh-llm/lib/types/retry-policy.js` 的
   *   `DEFAULT_RETRYABLE_CODES` 发现它是
   *   `['EMPTY_RESPONSE','RATE_LIMIT','SERVER','TIMEOUT','TRANSPORT']`
   *   —— **自定义码不在其中** ⇒ 宿主照样不重试，缺陷 3 **根本没被修好**
   *   （症状与原来逐字相同：整轮被打断）。
   *   ⇒ 语义最贴近且**确在**默认可重试集合里的是 `TRANSPORT`
   *   （本故障就是「一次取数往返没能完成」），具体分类靠 message 表达。
   *
   * ⚠️ **刻意不用 `AUTH` / `QUOTA`**：那两类在部分客户端会连 message 一起
   *   吞掉（见 AGENTS.md 的 IKLBSH 复发形态），而本故障**需要**用户看到
   *   「换渠道 / 稍后再试」这句指路文案。
   */
  const loomyLockedError = (reason: LoomyNoAccountReason): Error => {
    const details = reason.kind === 'exhausted' ? '' : `（${foldReasonErrors(reason.errors)}）`
    if (reason.kind === 'all-unknown') {
      return new LlmError(
        'Loomy：无法确认是否有可用账号。已锁定永久积分，而**所有**账号的余额查询都失败了'
        + `${details}。这通常是上游限流 / 风控 / 网络中断，**不是**凭据失效 —— `
        + '无需重新登录。可稍后重试，或改用其它 provider / 模型；'
        + '若急于继续，可在 Jet Hub 的 Loomy 面板**临时解锁永久积分**（会消耗永久积分）。',
        'TRANSPORT',
      )
    }
    if (reason.kind === 'partial') {
      return new LlmError(
        'Loomy：无法确认是否有可用账号。已锁定永久积分，而**部分**账号的余额查询失败'
        + `${details}。其余账号的今日额度已确认用尽；这些账号**可能仍有**今日额度 —— `
        + '请稍后重试，或在 Jet Hub 的 Loomy 面板核对这些账号的凭据。',
        'TRANSPORT',
      )
    }
    /**
     * ⚠️⚠️ **穷尽性守卫**（与 buddy 那份同型，2026-10-14 审计引入）：
     * 走到这里**只允许**是 `{ kind: 'exhausted' }` —— 它是唯一有事实依据
     * 可以说「今日额度已用尽」的一档（余额分档真的查过，且每个候选的今日
     * 额度确实都是 0）。把 `reason` 赋给单成员类型，将来加了新档位却
     * 忘了写文案时，`tsc` 当场报 `TS2322`，而不是静默落进「已用尽」。
     */
    const exhaustedOnly: { kind: 'exhausted' } = reason
    void exhaustedOnly
    return new Error(
      'Loomy：没有可用账号。已锁定永久积分，而所有账号的今日赠送额度都已用尽。'
      + '请在 Jet Hub 的 Loomy 面板解锁永久积分，或等待明日额度刷新。',
    )
  }

  const buddy = new BuddyAuth(ctx)
  // buddy 目录的**各来源成败**出参（issue IKJVTF 复审，审计 I3）：
  // `buddy.fetchModels` 每轮原地写入，适配器的 `catalogComplete` 读它。
  // 初值两个 false —— 首轮真正拉取之前没有任何来源可算「取到」。
  buddy.lastCatalogOutcome = { scopedOk: false, configOk: false }
  const buddyAdapter = registerBuddyLlm(ctx, {
    resolveSession: (id) => {
      const agents = ctx.get('agents') as {get?(id:string): {session?:unknown} | undefined} | undefined
      return agents?.get?.(id)?.session
    },
    resolveTurnStart: (session) => {
      const agents = ctx.get('agents') as {turnBoundaryOf?(s:unknown):{openTurnStartSeq?:number|null}} | undefined
      return agents?.turnBoundaryOf?.(session)?.openTurnStartSeq
    },
    credentialRef: credentialRef(BUDDY_CREDENTIAL_REF),
    resolveCredential: createCredentialResolver<BuddyCredential>(
      // ⚠️ 依赖在**每次 apply() 时**构造一次，闭包捕获的是同一批引用。
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(CODEBUDDY.id, id) } },
      {
        product: CODEBUDDY,
        // 优先按「快到期积分」分档选号（锁定永久积分时也走这条，见上）。
        // provider 实参用 CODEBUDDY 而非字面量 'buddy'：写死字面量在改名/多产品
        // 场景下会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
        readCredential: resolveBuddyCredentialByRef,
        balance: {
          kind: 'buddy',
          selector: buddyBalanceSelector,
          lockedError: buddyLockedError('CodeBuddy', 'buddy'),
          // 免费模型跳过「锁定 + 临期积分」这道门（判据见 BuddyAdapter.isFreeModel）。
          // `buddyAdapter` 在此处是自引用：闭包只在注册完成后才执行，故无 TDZ 问题。
          isFreeModel: (modelId) => buddyAdapter.isFreeModel(modelId),
          // ⚠️ **保留旧闭包的既有不对称**：分档选中时**不**回报账本
          //（buddy 系旧闭包只在池兜底那一支回报）。理由见该字段的说明。
          reportPickedAccount: false,
        },
        fallback: { kind: 'ref', refName: BUDDY_CREDENTIAL_REF },
        // 退到单凭据 ref 之前先证明失败原因：全被模型限流时报明确的限流错误，
        // 而不是让它降级成误导性的 MISSING_CREDENTIAL（见该助手的说明）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    // 刷新**账号池里实际使用的那一个账号**，而不是默认单凭据 ref ——
    // 后者在 Jet Hub 登录路径下根本不存在，会把 401 报成「未配置凭据」
    // 并自锁。详见 createPoolRefresh 的注释。
    refresh: createPoolRefresh(pool, 'buddy', buddy),
    fetchRemoteModels: () => buddy.fetchModels(pool),
    // ⚠️ 完整性桥接（issue IKJVTF 复审，审计 I3）：buddy 的目录是 scoped +
    // `/v3/config` 的**并集**，两来源 id 集合不同 ⇒ 残缺时只展示、不永久缓存。
    catalogComplete: () => {
      const outcome = buddy.lastCatalogOutcome
      return outcome === undefined ? undefined : isBuddyCatalogComplete(outcome)
    },
    readImage: makeReadImage(ctx),
    // 图片请求版本（缩放）桥接：issue !IKITT9。不可用时适配器自动回退原图。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: CODEBUDDY,
    // buddy 账号守护（仅国内版 buddy）：模式/间隔/可轮换勾选都由面板持久化在 state.json。
    // workbuddy 不注入 ⇒ 面板无任何变化、行为与从前逐字相同。
    accountGuard: pool.buddyGuard,
  })
  // 守护的轮换间隙定时器随插件卸载回收（落盘的 pending 下次启动会续上；不会触发新的网络探测）。
  ctx.effect(() => () => { pool.disposeBuddyGuard() })

  // ===== WorkBuddy (腾讯 WorkBuddy) 服务 =====
  // 与 CodeBuddy 同源（同后端、同协议），差异全部由 product 配置承载。
  // 服务名由 BuddyAuth 依 product.id 派生，故两个产品分别注册为
  // ctx.buddyAuth / ctx.workbuddyAuth，互不覆盖。
  // 同样不注册斜杠命令：入口在 Jet Hub 的 WorkBuddy 面板。
  const workbuddy = new BuddyAuth(ctx, {
    product: WORKBUDDY,
    fetchFor: (id) => getChannelFetcher(WORKBUDDY.id, id),
  })
  workbuddy.lastCatalogOutcome = { scopedOk: false, configOk: false }
  const workbuddyAdapter = registerBuddyLlm(ctx, {
    credentialRef: credentialRef(WORKBUDDY.defaultCredentialRef),
    // 只从 workbuddy 的账号池取账号，回退到 WorkBuddy 自己的单凭据 ref，
    // 保证不会串用 CodeBuddy 的凭据。
    // 选号策略与 CodeBuddy 同款，但用的是**WorkBuddy 自己的锁状态与余额缓存**
    // （两站积分构成不同：实测国际版是「Bonus Pack 14 天 + Free Plan 长期」）。
    resolveCredential: createCredentialResolver<BuddyCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(WORKBUDDY.id, id) } },
      {
        product: WORKBUDDY,
        readCredential: resolveBuddyCredentialByRef,
        balance: {
          kind: 'buddy',
          selector: workbuddyBalanceSelector,
          lockedError: buddyLockedError('WorkBuddy', 'workbuddy'),
          // 免费模型跳过「锁定 + 临期积分」这道门（判据见 BuddyAdapter.isFreeModel）。
          // 用户报障「账户可用却提示没有可用账号」正是缺了这一条：免费模型不扣积分，
          // 却被永久积分锁定拦下。
          isFreeModel: (modelId) => workbuddyAdapter.isFreeModel(modelId),
          // ⚠️ 同 buddy：保留旧闭包「分档选中时不回报账本」的既有不对称。
          reportPickedAccount: false,
        },
        fallback: { kind: 'ref', refName: WORKBUDDY.defaultCredentialRef },
        // 同 buddy：区分「全部限流」与「真的没登录」（见该助手的说明）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    // 同上：必须刷池内账号（`WORKBUDDY_ACCESS_TOKEN` 从未被写入过）。
    // 这条正是「workbuddy + deepseek-v4.1-flash 一直报未配置凭据」的根因。
    refresh: createPoolRefresh(pool, 'workbuddy', workbuddy),
    fetchRemoteModels: () => workbuddy.fetchModels(pool),
    // ⚠️ 完整性桥接（同 buddy，见上）。
    catalogComplete: () => {
      const outcome = workbuddy.lastCatalogOutcome
      return outcome === undefined ? undefined : isBuddyCatalogComplete(outcome)
    },
    readImage: makeReadImage(ctx),
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: WORKBUDDY,
    fetchFor: (id) => getChannelFetcher(WORKBUDDY.id, id),
  })

  // ===== LobsterAI (有道龙虾) 服务 =====
  // 第三个产品线，但协议与腾讯系**完全不同**：不走 external-link 轮询登录，
  // 而是本地回调 + authCode 换 token（见 src/lobsterai-oauth.ts）。
  // 服务名由 LobsteraiAuth 依 product.id 派生，注册为 ctx.lobsteraiAuth。
  // 与其他 provider 一样不注册斜杠命令：入口在 Jet Hub 的 LobsterAI 面板。
  const lobsterai = new LobsteraiAuth(ctx)
  /**
   * 按凭据 ref 解析 LobsterAI 凭据（供选号器查余额与最终取凭据共用）。
   *
   * 抽成局部函数而非内联两遍：选号器需要它查余额，而解析最终凭据又要用它 ——
   * 两处若各写一遍 JSON 解析，格式一变就会只改一处（与 Loomy 那条同因）。
   *
   * ⚠️ **形状校验必须与 `LobsteraiAuth` 的 `parseCredential` 对齐**（理由同
   * TRAE 那份注释：裸 parse 会让损坏凭据一路流到适配器的
   * `credential.access_token.length`，抛不可诊断的 TypeError）。
   */
  const resolveLobsteraiCredentialByRef = async (refName: string): Promise<LobsteraiCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      const parsed = JSON.parse(resolved.value) as LobsteraiCredential
      return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
        ? parsed
        : undefined
    } catch {
      return undefined
    }
  }
  /**
   * LobsterAI 的**按余额优先选号器**（为「锁定永久积分」提供分档依据）。
   *
   * ⚠️ 复用 `BuddyBalanceSelector` 而不是新写一个：分档判据
   * （`splitBuddyCreditsByExpiry`）只读通用的
   * `packages[].{ active, remaining, deductionEndTime }`，**与 provider 无关**。
   * LobsterAI 的 `fetchLobsteraiCreditBalance` 把 `expiresAt`（ISO 8601）归一化到
   * `deductionEndTime`，故结构一致。
   *
   * ⚠️ **缓存不能跨站共用**（选择器内含按账号 id 的缓存），故每家一个实例。
   *
   * ⚠️ 到期时间缺失的包归入**永久桶**（`splitBuddyCreditsByExpiry` 的保守方向）：
   * LobsterAI 实测所有包都带 `expiresAt`，故这条只在响应异常时生效 ——
   * 那时宁可把它当「不会马上作废」（锁定时少用一个号），
   * 也不要把长期积分误当快到期烧掉。
   */
  const lobsteraiBalanceSelector = new BuddyBalanceSelector({
    product: LOBSTERAI,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveLobsteraiCredentialByRef,
    fetchBalance: (credential, product, call) => fetchLobsteraiCreditBalance(
      credential, product, guardedLobsteraiFetch(pool, call?.accountId),
    ),
  })
  const lobsteraiAccess = new LobsteraiModelAccess(
    () => pool.listAccountsByProvider(LOBSTERAI.id),
    async (ref, id) => {
      const credential = await resolveLobsteraiCredentialByRef(ref)
      return credential?.access_token
        ? lobsterai.fetchAccountModels(
          credential,
          guardedLobsteraiFetch(pool, id, getChannelFetcher(LOBSTERAI.id, id)),
        )
        : []
    },
  )
  const lobsteraiAdapter = registerLobsteraiLlm(ctx, {
    modelAccess: lobsteraiAccess,
    credentialRef: credentialRef(LOBSTERAI.defaultCredentialRef),
    // 只从 LobsterAI 自己的账号池取账号，回退到自己的单凭据 ref，
    // 保证不会串用 CodeBuddy / WorkBuddy / CodeArts 的凭据。
    // provider 实参用 LOBSTERAI 而非字面量 'lobsterai'：写死字面量在
    // 改名/多产品场景下会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
    //
    // 优先按「快到期积分」分档选号（锁定永久积分时只挑有快到期积分的号）。
    // 与 buddy 系同一套编排：候选先按「enabled + 模型未受限」筛，
    // 分档只在这批候选内部进行 —— 不能因为某个号积分多就绕开限流标记。
    resolveCredential: createCredentialResolver<LobsteraiCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(LOBSTERAI.id, id) } },
      {
        product: LOBSTERAI,
        // ⚠️ 必须传 LobsterAI 自己的解析器：buddy 系那份对它的凭据结构会解析出
        // 错误形状（见各自 credential 类型）。
        readCredential: resolveLobsteraiCredentialByRef,
        excludedAccounts: model => lobsteraiAccess.excluded(model),
        balance: {
          kind: 'buddy',
          selector: lobsteraiBalanceSelector,
          lockedError: buddyLockedError('LobsterAI', 'lobsterai'),
          // ⚠️ LobsterAI 的「免费」是**钱包**概念不是**模型**概念，没有模型级免费：
          //   `lobsterai-credits.ts:340` 的 `/api/user/quota` 只给
          //   `freeCreditsTotal=300`（免费**积分额度**），`lobsterai-errors.ts`
          //   里的 `freecreditsused` 是**错误码**。模型表本身不带倍率字段
          //   ⇒ 判不出、也不该判（见 `NO_FREE_MODEL` 的说明）。
          isFreeModel: NO_FREE_MODEL,
        },
        fallback: {
          kind: 'custom',
          resolve: async () => pool.listAccountsByProvider(LOBSTERAI.id).length
            ? undefined : resolveLobsteraiCredentialByRef(LOBSTERAI.defaultCredentialRef),
        },
        // 退到单凭据 ref 之前先证明失败原因（见 `throwIfAllAccountsRateLimited`
        // 的说明）：全被模型限流时报明确的限流错误，而不是降级成「请先登录」。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: (id, previous) => lobsterai.refreshForRequest(pool, id, previous),
    fetchRemoteModels: () => pool.listAccountsByProvider(LOBSTERAI.id).length
      ? lobsteraiAccess.refresh()
      : lobsterai.fetchModels(pool),
    resolveClientVersion: () => lobsterai.resolveClientVersion(),
    readImage: makeReadImage(ctx),
    // 图片请求版本（缩放）桥接：issue !IKITT9。该家实测 13 张原图（≈50 MiB）
    // 就回 `SERVER code=500`，撞的是请求体体积。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: LOBSTERAI,
  })

  // ===== Qoder (阿里系 AI IDE) 服务 =====
  // 第五个产品线，协议与四者**都不同源**：PKCE 设备码轮询登录
  // （不起本地回调服务器，见 src/qoder-oauth.ts）。
  // 服务名由产品 id 派生，注册为 ctx.qoderAuth。
  // 与其它 provider 一样不注册斜杠命令：入口在 Jet Hub 的 Qoder 面板。
  // ⚠️ **必须在建 QoderAuth / 适配器之前注入池子**（真实报障 2026-10-21）：
  //    国际版 `openapi.qoder.sh` 被 SNI 阻断，推理与余额两条腿都要按账号取代理。
  //    本调用在 `apply()` 里，而模块级常量（如 `probeById.qoder`）会在它之前求值
  //    ⇒ 那之前解析器读到的是 `undefined` 池子、退直连；那是**可接受**的
  //    （探测目标是中国版直连就够，而国际版探测本来也得先配代理才能测）。
  setQoderProxyPool(pool)
  const qoder = new QoderAuth(ctx, { fetchFor: qoderFetchForAccount })
  /**
   * 按凭据 ref 解析 Qoder 凭据（供选号器查余额与最终取凭据共用）。
   *
   * ⚠️ **两站共用这一份**（`qoder` / `qodercn` 的凭据形状逐字相同：同一套
   * OAuth 实现，差异只在主机与 ref 前缀）—— 与 minimax 那份同因，
   * 各写一遍 = 改一处漏一处。
   *
   * ⚠️ **逐字保留历史上的裸 `JSON.parse` 形态**（不在此处加形状校验）：
   * 加校验是一次**行为变更**（此前被接受的损坏凭据会变成被拒），
   * 不在本 Task 范围内。历史形态见 git 历史里 qoder / qodercn 两段
   * `readCredential` 里那两份**逐字重复**的内联箭头。
   */
  const resolveQoderCredentialByRef = async (refName: string) => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value)
    } catch {
      return undefined
    }
  }
  /**
   * 按**凭据**解析该账号该走的 fetcher（余额查询专用，真实报障 2026-10-21）。
   *
   * ## 为什么要反查账号
   *
   * 余额查询的入口是 `fetchQoderCreditBalance(credential, product, fetcher)` ——
   * 手上只有凭据、没有账号 id。而出口代理是**账号维度**的（`AccountPool.qoderProxyFor`）。
   * 故用池的既有能力 `findAccountIdByCredential` 反查（Gemini 那份同款）。
   *
   * ⚠️ **反查不到 ⇒ 空串**，`qoderFetchForAccount('')` 会再试
   * `QODER_PENDING_PROXY_KEY`（登录预置那条），都没有就直连。
   * **绝不**回落到「随便挑一个配了代理的账号」—— 那会把 A 的出口用于 B，
   * 症状是「偶尔能通偶尔超时」，比失败更难查。
   *
   * ⚠️ **本函数是异步的，调用方必须 `await`**（余额查询本身就是 async，
   * 顺理成章）。不要试图把它塞进同步的 `typeof fetch` 形参 —— 那只能靠
   * 「先返回一个假 fetcher，内部再补」之类的花招，而花招会引入
   * 「第一次发请求时账号还没查出来」的竞态。
   *
   * ⚠️ 两站都查：`findAccountIdByCredential` 按 provider 过滤，传错一家会
   * 静默返回空串（退直连）。同一个凭据只可能属于一站，故顺序试、谁命中用谁。
   */
  const fetcherForQoderCredential = async (credential: QoderCredential): Promise<typeof fetch> => {
    const identity = typeof credential.access_token === 'string' ? credential.access_token : ''
    if (identity.length === 0) return qoderFetchForAccount('')
    const hit = await pool.findAccountIdByCredential(QODER.id, identity).catch(() => '')
    return qoderFetchForAccount(hit)
  }
  /**
   * Qoder 两站的**按「额度何时作废」分档选号器**（为「锁定永久积分」提供依据）。
   *
   * ⚠️ 复用 `BuddyBalanceSelector` 而不是新写一个：分档判据
   * （`splitBuddyCreditsByExpiry`）只读通用的
   * `packages[].{ active, remaining, deductionEndTime }`，**与 provider 无关**。
   *
   * ⚠️ **两家各建一个实例，不得合并**：选择器内含**按账号 id 的缓存**，
   * 跨站共用会让一站的读数污染另一站（与 minimax 两站同因）。
   *
   * ⚠️⚠️ **必须各传自己的 `product`**：`QODER` 指向 `openapi.qoder.sh`、
   * `QODER_CN` 指向 `openapi.qoder.com.cn` —— 互换的后果**不是报错**而是静默：
   * 对方站点不认本站 token ⇒ 余额恒 `null` ⇒ 未锁定时换号优化失效、
   * 锁定时永远报「没有可用账号」。
   */
  const qoderBalanceSelector = new BuddyBalanceSelector({
    product: QODER,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveQoderCredentialByRef,
    // ⚠️ **余额查询也必须走该账号的出口代理**（真实报障 2026-10-21）：
    //    国际版 `openapi.qoder.sh` 被 SNI 阻断，直连恒 10.7s 超时 ⇒ 余额恒 null
    //    ⇒ 锁定时永远报「无法确认是否有可用账号」，即使配了代理也一样
    //    （因为这里不读代理）。中国版直连 160ms 就通，故判据必须**按账号**取。
    fetchBalance: async (credential, product) =>
      fetchQoderCreditBalance(credential, product, await fetcherForQoderCredential(credential)),
    // ⚠️⚠️ **必须两条腿都接**（真实报障 2026-10-21）：面板走的 `credits.balances`
    //    早已改用 `fetchQoderBalanceDetailed`，会对国际版报出
    //    「连不上 https://openapi.qoder.sh（UND_ERR_CONNECT_TIMEOUT）…请导出 HTTPS_PROXY」；
    //    而**选号这条腿**原先只用丢原因的 `fetchQoderCreditBalance` ⇒ 锁定时报
    //    「余额查询失败（凭据失效或响应异常）」，用户于是去查凭据，真实原因是网络。
    //    同一语义两套判据 = AGENTS.md 首条红线；且症状是最坏的一种：把**可操作**的
    //    原因换成一句**无从下手**的猜测。
    fetchBalanceDetailed: async (credential, product) =>
      fetchQoderBalanceDetailed(credential, product, {
        fetcher: await fetcherForQoderCredential(credential),
      }),
  })
  const qoderCnBalanceSelector = new BuddyBalanceSelector({
    product: QODER_CN,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveQoderCredentialByRef,
    // ⚠️⚠️ **中国版（qodercn）刻意不传按账号 fetcher**（PR #205 的既定设计，
    // 已由 `tests/unit/qoder-proxy.spec.ts` 的「两条腿按账号取出口，CN 保持直连」锁定）。
    //
    // 依据（本仓实测记录，见上方国际版那段长注释）：国际版 `openapi.qoder.sh` 被 SNI
    // 阻断 ⇒ 必须走代理；**中国版直连 160ms 就通**，本不需要代理。
    //
    // ⚠️⚠️ 更关键的一条：`fetcherForQoderCredential` 内部用 **`QODER.id`** 反查账号
    // （`pool.findAccountIdByCredential(QODER.id, …)`）⇒ 把它喂给 CN 选号器时，反查
    // 命中的是**国际版**账号、取到的也是**国际版渠道**的出口配置 —— 那是跨站串台，
    // 比「CN 直连」更糟。所以这里**不能**为了「两站对称」而给它加 fetcher。
    fetchBalance: async (credential, product) =>
      fetchQoderCreditBalance(credential, product),
    fetchBalanceDetailed: async (credential, product) =>
      fetchQoderBalanceDetailed(credential, product),
  })
  /**
   * 「本次实际使用的账号 id」跟踪表（provider id → 账号 id）。
   *
   * ## 为什么需要它
   *
   * 额度受限时要标记**当前账号**（见 `QoderAdapter.switchAccountOnQuota`）。
   * 但「当前账号」不能靠「再问一次账号池的默认账号」得到 —— 池的选号是
   * `getAvailableAccount()` 的即时决策，与适配器**本次实际拿到**的那份凭据
   * 可能是两个账号（例如池已因限流切走，而适配器手上仍是旧凭据）。
   * 标记落错账号的后果：真正受限的账号没被标记 → 下次又被选中 → 反复撞墙；
   * 无辜账号被标记 → 它当天用不了（虽不致命，但属无谓损失）。
   *
   * 故在 `resolveCredential` 里**记录实际返回的那个账号**，供适配器查询。
   * 用 `Map` 按 provider 分开，国际版与中国版互不影响。
   */
  const activeQoderAccountId = new Map<string, string | undefined>()
  const qoderAdapter = registerQoderLlm(ctx, {
    credentialRef: credentialRef(QODER.defaultCredentialRef),
    // 只从 Qoder 自己的账号池取账号，回退到自己的单凭据 ref，
    // 保证不会串用其它 provider 的凭据。
    // provider 实参用 QODER 而非字面量 'qoder'：写死字面量在
    // 改名/多产品场景下会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
    // ⚠️ `modelId` 透传：Qoder 的额度是「模型 + 账号」维度（见
    // `qoder-adapter.ts` 的 `switchAccountOnQuota`），传空串会让它刚写下的
    // 当日额度标记在下次选号时被忽略。
    resolveCredential: createCredentialResolver<QoderCredential>(
      {
        pool,
        /** ⚠️ 路 1：按 sessionId 读宿主会话头的 parentSession（见 resolveSubagentParent）。 */
        subagentParentForSession: resolveSubagentParent,
        // ⚠️ 这里**必须**处理 `undefined`：没有账号条目可标记时要**清空**，否则
        // 留着过期的 id 会让额度标记落在无辜账号上（见 `activeQoderAccountId`）。
        reportAccount: (id) => {
          activeQoderAccountId.set(QODER.id, id)
          if (id !== undefined) reportLedgerAccount(QODER.id, id)
        },
      },
      {
        product: QODER,
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            return JSON.parse(resolved.value) as QoderCredential
          } catch {
            return undefined
          }
        },
        // 优先按「快到期额度」分档选号（锁定永久积分时只挑有快到期额度的号）。
        // ⚠️ `qoderLockedError` **本家独有**（不共用 buddy 系那份）：buddy 的
        //    「临期」指资源包 `DeductionEndTime`，而本家逐包到期时刻拿不到 ——
        //    照抄会让用户按一个不存在的判据去排查（见该函数的长注释）。
        // ⚠️ `reportPickedAccount: true` 是**必须的**（与 minimax 两站同因）：
        //    本家的旧闭包是纯池选号、账本**一直在回报**；接上 `balance` 后
        //    「分档选中」那一支若不回报 ⇒ token 用量记不到本渠道上（静默）。
        balance: {
          kind: 'buddy',
          selector: qoderBalanceSelector,
          lockedError: qoderLockedError('Qoder (国际版)'),
          reportPickedAccount: true,
          // ⚠️ 免费模型**必须**跳过「锁定 + 临期积分」这道门（与 buddy / trae
          //    同因，见 `credential-resolver.ts:359-365` 的长注释）：
          //    锁定保护的是永久积分，而免费模型既不扣临时也不扣永久积分 ——
          //    不传这个钩子，免费模型会和付费模型走同一条余额分档路，锁定期间
          //    被 `allowPermanent=false` 一并拦下，报出「额度都属于永久」这种
          //    与事实相反的错误（真实报障 2026-10-21）。
          // ⚠️ 判据在适配器里（读远端目录的 `is_free`，远端/兜底同源），
          //    本处只透传 —— 不要在这里另写一份。
          isFreeModel: (modelId) => qoderAdapter.isFreeModel(modelId),
        },
        fallback: { kind: 'ref', refName: QODER.defaultCredentialRef },
        // 区分「全部限流」与「没登录」（见该助手的说明）—— 否则用户会去
        // 重新登录，而凭据其实是好的（真实缺陷，Gitee IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // 必须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref。
      //
      // 为什么：resolveCredential（上面）优先从账号池取
      // `QODER_ACCOUNT_XXX` 的凭据，而 `qoder.refresh()` 读写的是
      // `QODER_ACCESS_TOKEN`。两者错配的后果是 —— 适配器检测到池凭据
      // 过期 → 调 refresh → 成功回写到**另一个** ref → 再 resolve 仍取到
      // 那份未更新的过期凭据 → 带着过期 token 发请求 → 401。
      // 用户看到的是「刚在 Jet Hub 登录好，却一直认证失败」，
      // 而日志里续期全是成功的，极难排查。
      const available = await pool.getAvailableAccount(QODER.id, '')
      if (available) await qoder.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
      else await qoder.refresh()
    },
    readImage: makeReadImage(ctx),
    // 图片请求版本（缩放）桥接：issue !IKITT9。该家实测 15 张原图（≈57 MiB）
    // 直接 `TRANSPORT: fetch failed`，撞的是请求体体积。
    // ⚠️ qoder 与 qodercn **共用同一个 QoderAdapter 类**，故两站同时受益
    //（与「差异收敛到产品配置」这个模式一致 —— 别以为只改了一站）。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: QODER,
    // 远端模型目录（2026-10-20）：**由 auth 服务取数**，只做池的只读读取。
    // ⚠️ 刻意**不**走 `resolveCredential` —— 它选中账号时会 reportAccount，
    //    而目录请求是周期性的（20 分钟刷新器），会把「本次实际使用的账号」
    //    改写成目录用的账号 ⇒ 额度标记落到无辜账号上（见 `QoderAdapterOptions.fetchRemoteModels`）。
    fetchRemoteModels: () => qoder.fetchModels(pool),
    // 额度受限时标记「本次实际使用的账号」（理由见 `activeQoderAccountId` 注释）。
    currentAccountId: () => activeQoderAccountId.get(QODER.id),
    trafficGuardEnabled: () => pool.qoderTrafficGuardEnabled(QODER.id),
    // ⚠️ **推理通道也必须走该账号的出口代理**（真实报障 2026-10-21）：
    //    国际版整站被 SNI 阻断，实测推理同样 10.7s `TRANSPORT: fetch failed`
    //    ⇒ 只接余额不接推理的话，面板显示正常但一发请求就超时。
    //    适配器内部会按**循环里当前账号**（换号后跟着变）现取，见其
    //    `fetcherForCurrentAccount`。
    fetchFor: qoderFetchForAccount,
  })

  // ===== Qoder 中国版（qodercn）=====
  // 与上面的国际版是**同一套协议实现**的第二个实例（差异全在 QODER_CN 配置里：
  // 域名 qoder.cn / openapi.qoder.com.cn / gateway.qoder.com.cn、client_id
  // 732aef47-…、以及一张自己的 14 条模型表）。刻意**不复制**任何 qoder*.ts
  // 实现文件 —— 协议同源，复制会让同类缺陷（tools 不下发、工具历史丢
  // tool_calls、错误帧不抛错）修两遍。
  // 服务名由 `${product.id}Auth` 派生，注册为 `ctx.qodercnAuth`（product id
  // `qodercn` 全小写、不带连字符 —— 按变量名驼峰惯例拼会得到大小写不符的名字）。
  // 不注册斜杠命令：入口在 Jet Hub 的「Qoder」面板（qodercn，国际版为 `Qoder (国际版)`）。
  const qoderCn = new QoderAuth(ctx, { product: QODER_CN })
  const qoderCnAdapter = registerQoderLlm(ctx, {
    credentialRef: credentialRef(QODER_CN.defaultCredentialRef),
    // 只取中国版自己账号池的账号，回退到 QODERCN_ACCESS_TOKEN。
    // ⚠️ provider 实参必须是 QODER_CN：写死 'qoder' 会让中国版
    // 永远查不到自己的账号（本插件在 workbuddy 上踩过同类坑）。
    // ⚠️ `modelId` 透传：与 QODER 同因（当日额度是「模型 + 账号」维度）。
    resolveCredential: createCredentialResolver<QoderCredential>(
      {
        pool,
        /** ⚠️ 路 1：按 sessionId 读宿主会话头的 parentSession（见 resolveSubagentParent）。 */
        subagentParentForSession: resolveSubagentParent,
        // 同国际版：`undefined` 是「清空标记」的有意义事件。
        reportAccount: (id) => {
          activeQoderAccountId.set(QODER_CN.id, id)
          if (id !== undefined) reportLedgerAccount(QODER_CN.id, id)
        },
      },
      {
        product: QODER_CN,
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            return JSON.parse(resolved.value) as QoderCredential
          } catch {
            return undefined
          }
        },
        // 同国际版：分档选号 + 本家独有文案 + 回报实际选中的账号。
        // ⚠️ `displayName` **必须**逐站区分（两站账号不互通，用户要知道去哪个
        //    面板解锁）；`selector` 也必须是中国版自己那一个（缓存不跨站共用）。
        balance: {
          kind: 'buddy',
          selector: qoderCnBalanceSelector,
          lockedError: qoderLockedError('Qoder'),
          reportPickedAccount: true,
          // 同国际版：免费模型不受「锁定永久积分」约束（判据在适配器里）。
          isFreeModel: (modelId) => qoderCnAdapter.isFreeModel(modelId),
        },
        fallback: { kind: 'ref', refName: QODER_CN.defaultCredentialRef },
        // 同国际版：区分「全部限流」与「没登录」（见该助手的说明，IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // ⚠️ 必须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref。
      // 理由与国际版那条真实缺陷完全同因：resolveCredential 优先取池内凭据，
      // 而 refresh() 读写 QODERCN_ACCESS_TOKEN，两者错配会让日志里续期全成功、
      // 用户却「刚登录却一直认证失败」。
      const available = await pool.getAvailableAccount(QODER_CN.id, '')
      if (available) await qoderCn.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
      else await qoderCn.refresh()
    },
    readImage: makeReadImage(ctx),
    // 同 QODER：两站共用同一个适配器类，缩放桥接也必须两边都接
    //（只接一边会让中国版的截图照样撞 57 MiB）。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: QODER_CN,
    // 远端模型目录：同国际版（两站共用同一套实现，差异只在产品配置）。
    fetchRemoteModels: () => qoderCn.fetchModels(pool),
    // 额度受限时用它标记「当前账号」（见 `QoderAdapter.switchAccountOnQuota`）。
    // ⚠️ 取「**本次实际使用**的账号」而非池里默认那一个：池的默认账号可能与之
    // 不同（例如本账号被限流、池已切到别的账号），标错就会让标记落在无辜账号上。
    currentAccountId: () => activeQoderAccountId.get(QODER_CN.id),
    trafficGuardEnabled: () => pool.qoderTrafficGuardEnabled(QODER_CN.id),
  })

  // ===== TRAE（字节 TRAE IDE）服务 =====
  // 第六个产品线，协议与前面几者**完全不同**：认证用 ExchangeToken（轮换 refreshToken），
  // 对话用 Cloud-IDE-JWT 鉴权，载荷需从 OpenAI 格式转换为 SOLO 格式，
  // SSE 为自定义格式（非 OpenAI 标准），需独立解析。
  // 服务名由 TraeAuth 依 product.id 派生，注册为 ctx.traeAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 TRAE 面板。
  const trae = new TraeAuth(ctx)
  /**
   * 按凭据 ref 解析 TRAE 凭据（供选号器查余额与最终取凭据共用）。
   * 抽成局部函数而非内联两遍的理由同 buddy / Loomy。
   *
   * ⚠️ **形状校验必须与 `TraeAuth` 的 `parseCredential` 对齐**（不可只 `JSON.parse`）：
   * 裸 parse 会把 `{"foo":1}` 这种损坏凭据**当成有效凭据**返回，随后适配器的
   * `credential.access_token.length` 抛 **TypeError**（而非可诊断的
   * MISSING_CREDENTIAL），且发生在选号之后、不在余额查询的 try/catch 覆盖范围内。
   * 写两遍、强度还不一致 = 改一处漏一处，故此处与 `trae-auth.ts` 保持同一判据。
   */
  const resolveTraeCredentialByRef = async (refName: string): Promise<TraeCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      const parsed = JSON.parse(resolved.value) as TraeCredential
      return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
        ? parsed
        : undefined
    } catch {
      return undefined
    }
  }
  /**
   * TRAE 的**按余额优先选号器**（为「锁定永久积分」提供分档依据）。
   *
   * ⚠️ 同 LobsterAI：复用 `BuddyBalanceSelector`，因为分档判据只读通用的
   * `packages[].{ active, remaining, deductionEndTime }`。TRAE 的
   * `fetchTraeCreditBalance` 把条目级 `expire_time`（秒级 Unix）归一化到
   * `deductionEndTime`，故结构一致。
   *
   * ⚠️ **缓存不能跨站共用**（选择器内含按账号 id 的缓存），故每家一个实例。
   */
  const traeBalanceSelector = new BuddyBalanceSelector({
    product: TRAE,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveTraeCredentialByRef,
    fetchBalance: (credential, product) => fetchTraeCreditBalance(credential, product),
  })
  const traeAccess = new TraeModelAccess({
    accounts: () => pool.listAccountsByProvider(TRAE.id),
    credential: resolveTraeCredentialByRef,
    catalog: (credential, id) => trae.fetchAccountModels(credential, getChannelFetcher(TRAE.id, id)),
    payIdentity: (credential, id) => fetchTraePayIdentity(credential, getChannelFetcher(TRAE.id, id)),
  })
  const traeAdapter = registerTraeLlm(ctx, {
    modelAccess: traeAccess,
    credentialRef: credentialRef(TRAE.defaultCredentialRef),
    // 优先按「快到期积分」分档选号（锁定永久积分时只挑有快到期积分的号）。
    // 与 buddy 系同一套编排：候选先按「enabled + 模型未受限」筛，
    // 分档只在这批候选内部进行 —— 不能因为某个号积分多就绕开限流标记。
    resolveCredential: createCredentialResolver<TraeCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(TRAE.id, id) } },
      {
        product: TRAE,
        // ⚠️ 必须传 TRAE 自己的解析器（buddy 系那份对它的凭据结构会解析出
        // 错误形状 —— 它带 uid / machine_id 等字段）。
        readCredential: resolveTraeCredentialByRef,
        excludedAccounts: model => traeAccess.excluded(model),
        balance: {
          kind: 'buddy',
          selector: traeBalanceSelector,
          lockedError: buddyLockedError('TRAE', 'trae'),
          // 免费模型跳过「锁定 + 临期积分」这道门（判据见 TraeAdapter.isFreeModel）。
          // ⚠️ TRAE 确有 `rate: 0` 的合法免费模型（见 `trae.ts` 的 readConsumptionRate
          // 注释与 `traeDisplayName` 把 0 显示成「免费」），不跳过就会在锁定时被
          // 余额门拦下并报「积分都已用尽」—— 而免费模型根本不扣积分，报错完全误导。
          // `traeAdapter` 在此处是自引用：闭包只在注册完成后才执行，故无 TDZ 问题。
          isFreeModel: (modelId) => traeAdapter.isFreeModel(modelId),
        },
        fallback: { kind: 'ref', refName: TRAE.defaultCredentialRef },
        // 区分「全部限流」与「没登录」（见该助手的说明，IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      const available = await pool.getAvailableAccount(TRAE.id, '')
      if (available) await trae.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
      else await trae.refresh()
    },
    fetchRemoteModels: () => pool.listAccountsByProvider(TRAE.id).length
      ? traeAccess.refresh()
      : trae.fetchModels(pool),
    // 图片字节桥接：TRAE 上游**支持图片**（见 Issue #IKHDKC 的实测记录），
    // 但模态按模型判定（远端 `display_config.multimodal`），故这里只负责读字节。
    readImage: makeReadImage(ctx),
    accountPool: pool,
    product: TRAE,
  })

  // ===== Cline（Cline 桌面端 / Cline API）服务 =====
  // 第七个产品线，协议与前面六者**都不同源**：登录是 **WorkOS 设备码轮询**
  // （api.workos.com，不起本地回调端口），鉴权头是 `Bearer workos:<jwt>`
  // （前缀**不可剥**），推理是**标准 OpenAI 兼容**端点。
  // 服务名由 ClineAuth 依 product.id 派生，注册为 ctx.clineAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 Cline 面板。
  const cline = new ClineAuth(ctx)
  /**
   * 「本次实际使用的是哪个 Cline **池账号**」——「订阅额度 → 请求记录」的
   * 「账号」列按它归属，面板也是用这个 id 过滤的。
   *
   * ⚠️ 与 `activeQoderAccountId` 同因：必须在 `resolveCredential` 里记录
   * **实际返回的那个账号**，不能事后自己再查一次池 —— 池的选号是即时决策，
   * 与适配器本次拿到的凭据可能已经不是一个账号。
   *
   * ⚠️ 真实缺陷（用户报障「请求记录中数据空白」）：此处曾**完全没有**这个通道，
   * 适配器只好退回记凭据里的 `account_id`（`usr-…`），而面板按池 id
   * （`cline-bb211a53`）过滤 → 两个 id 空间不一致 → 表格永远空白。
   */
  let activeClineAccountId = ''
  const clineAdapter = registerClineLlm(ctx, {
    credentialRef: credentialRef(CLINE.defaultCredentialRef),
    // 只从 Cline 自己的账号池取账号，回退到自己的单凭据 ref，
    // 保证不会串用其它 provider 的凭据。
    // provider 实参用 CLINE 而非字面量 'cline'：写死字面量在
    // 改名/多产品场景下会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
    // ⚠️ `modelId` 透传：否则模型级限流标记被忽略（详见 buddy 处说明）。
    resolveCredential: createCredentialResolver<ClineCredential>(
      {
        pool,
        /** ⚠️ 路 1：按 sessionId 读宿主会话头的 parentSession（见 resolveSubagentParent）。 */
        subagentParentForSession: resolveSubagentParent,
        // 记录实际选中的池账号（空串 = 回退到单凭据 ref 模式，见适配器注释）。
        // ⚠️ 取不到号时**必须**置空串，否则旧 id 会让「请求记录」的账号列串味。
        reportAccount: (id) => {
          activeClineAccountId = id ?? ''
          // Token 账本（第 2 期）：回报「本笔请求解析出的账号」（空串不回报）。
          if (activeClineAccountId.length > 0) reportLedgerAccount(CLINE.id, activeClineAccountId)
        },
      },
      {
        product: CLINE,
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            return JSON.parse(resolved.value) as ClineCredential
          } catch {
            return undefined
          }
        },
        fallback: { kind: 'ref', refName: CLINE.defaultCredentialRef },
        // ⚠️ 与 buddy / workbuddy 同因（真实缺陷，2026-10-03 用户报障）：
        // 唯一的 cline 账号被**模型级限流**标记挡住时，候选会筛成空集，最终降级成
        // `cline: no usable credential; log in first` —— 凭据明明在、账号也登录着，
        // 用户却被指去重新登录，方向完全错。故必须在退到单凭据 ref **之前**
        // 先把「其实是限流，预计 X 后解禁」说清楚。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // 必须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref。
      //
      // 为什么：resolveCredential（上面）优先从账号池取
      // `CLINE_ACCOUNT_XXX` 的凭据，而 `cline.refresh()` 读写的是
      // `CLINE_ACCESS_TOKEN`。两者错配的后果是 —— 适配器检测到池凭据
      // 过期 → 调 refresh → 成功回写到**另一个** ref → 再 resolve 仍取到
      // 那份未更新的过期凭据 → 带着过期 token 发请求 → 401。
      // 用户看到的是「刚在 Jet Hub 登录好，却一直认证失败」，
      // 而日志里续期全是成功的，极难排查。
      const available = await pool.getAvailableAccount(CLINE.id, '')
      if (available) await cline.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
      else await cline.refresh()
    },
    // 图片字节桥接：Cline 内嵌目录的 `capabilities` 含 `images`，
    // 模态按模型判定（见 ClineAdapter.inputModalitiesFor）。
    readImage: makeReadImage(ctx),
    // 图片请求版本（缩放）桥接：issue !IKITT9。该家实测 24 张原图全过、
    // 32 张（≈122 MiB）才 `TRANSPORT` —— 余量比其他家大，但仍需兜住长会话。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    // 「请求记录」的账号归属（见上面的 `activeClineAccountId`）。
    currentAccountId: () => activeClineAccountId.length > 0 ? activeClineAccountId : undefined,
    product: CLINE,
  })

  // ===== Loomy（讯飞办公助手）服务 =====
  // 第八个产品线，与前面七者**都不同源**：登录是**短信验证码**
  // （讯飞 CAccount，HMAC-SHA1 签名，没有 loginUrl 可打开），
  // 推理是标准 OpenAI 兼容（复用 openai-compat.ts）。
  // 服务名由 LoomyAuth 依 product.id 派生，注册为 ctx.loomyAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 Loomy 面板。
  const loomy = new LoomyAuth(ctx)

  /**
   * 按凭据 ref 解析 Loomy 凭据（供选号器与兜底路径共用）。
   *
   * 抽成局部函数而非内联两遍：选号器需要它查余额，而解析最终凭据又要用它 ——
   * 两处若各写一遍 JSON 解析，格式一变就会只改一处。
   */
  const resolveLoomyCredentialByRef = async (refName: string): Promise<LoomyCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as LoomyCredential
    } catch {
      return undefined
    }
  }

  /**
   * 把共享读数里的 `CreditBalance` 拆成 loomy 选号要的两个数。
   *
   * ⚠️⚠️ **按包名映射，只此一处**：`provider-credits.ts` 的 `makePackage` 写的
   *   包名是「永久积分」/「每日赠送」，共享缓存里存的就是那个形状。
   *   ⚠️ **判据用 `includes` 而非 `===`**：包名带「（陈旧）」之类后缀时
   *   仍要认得出来 —— 用等值会在文案微调后静默变成「读不到余额」，
   *   那正是本 issue 的症状形态。
   * ⚠️ 两池都认不出时返回 `{}`（**不编造 0**）：上层据此判「没有可用读数」。
   */
  const loomyPoolsOf = (balance: CreditBalance): { daily?: number; permanent?: number } => {
    let daily: number | undefined
    let permanent: number | undefined
    for (const pkg of balance.packages ?? []) {
      if (pkg.name.includes('每日')) daily = pkg.remaining
      else if (pkg.name.includes('永久')) permanent = pkg.remaining
    }
    return {
      ...daily === undefined ? {} : { daily },
      ...permanent === undefined ? {} : { permanent },
    }
  }

  /**
   * 按账号池 id 取一份已解析的 loomy 凭据（共享读数的槽需要它）。
   *
   * ⚠️ 读不到（账号已删 / 凭据损坏）返回 `undefined` ⇒ 缓存记成失败读数 ⇒
   *   选号器照常回落自己取数（并得到它自己的「凭据未配置或已失效」结论）。
   */
  const readLoomyCredentialFor = async (accountId: string): Promise<LoomyCredential | undefined> => {
    const entry = pool.listAccountsByProvider(LOOMY.id).find((a) => a.id === accountId)
    if (entry === undefined) return undefined
    return await resolveLoomyCredentialByRef(entry.credentialRef)
  }

  /**
   * Loomy 的**按余额优先选号器**（负载均衡）。
   *
   * ⚠️ **为什么需要它**（真实缺陷）：实测 Loomy 的今日赠送额度（每天 5000）
   * 耗尽后，服务端**继续扣永久积分且不报错** —— 「耗尽」是**静默降级**而非错误。
   * 而本插件既有的「限流 → 换号」只在服务端返回限流错误时触发，
   * 故对 Loomy **完全无效**：会一直烧同一个号（用户报障）。
   *
   * 策略：优先有今日额度的号 → 其次有永久积分的号 → 都无/查不到排最后。
   * 档内保持手动拖拽顺序（详见 `loomy-balance-rank.ts`）。
   *
   * ★ **按账号目录「优先」**（issue #249）：在既有分档排序之上，目录含所请求
   * 模型的账号排在前面，其余账号兜底（**不是严格过滤**）。数据由下面
   * `fetchRemoteModels` 逐账号拉目录时写入，见 `loomy-account-catalog.ts`。
   */
  const loomyAccountCatalogs = new LoomyAccountCatalogStore()
  const loomyBalanceSelector = new LoomyBalanceSelector({
    product: LOOMY,
    resolveCredential: resolveLoomyCredentialByRef,
    // 目录数据缺席 / 覆盖不全 ⇒ 查询返回 undefined 或抛错 ⇒ 选号器自行退回原排序。
    accountCatalogLookup: (modelId) => loomyAccountCatalogs.lookup(modelId),
    /**
     * ★ 吃**共享余额读数**（2026-10-16，issue IKMCOO 缺陷 1）。
     *
     * ## 为什么必须接（用户报障的核心矛盾）
     *
     * 「面板显示三个账号都有余额，但对话一直报『余额查询失败』」—— 两条路径
     * 各发各的请求、各存各的缓存，于是**可以同时成立且互相矛盾**。
     * ⇒ 这里让选号与面板**看同一份读数**，矛盾从根上消失。
     *
     * ⚠️ **`LOOMY_CREDIT_DETAIL` 从共享读数里取**：`CreditBalance` 有两池
     *   （`packages`），而选号器要的是 `permanent` / `daily` 两个数 ——
     *   由**包名**映射（`provider-credits.ts` 造包时写的就是「永久积分」/
     *   「每日赠送」）。⚠️ 这层映射**只此一处**，不得在别处再写一份。
     *
     * ⚠️ **陈旧读数按成功处理**：兼顶值确实可用（`ok: true`），只是标了
     *   `error` 让 UI 能显示数据时间。标成失败会把「有今日额度的号」踢出候选 ——
     *   那正是本 issue 的症状。
     *
     * ⚠️ 共享缓存**未注册**时返回 `undefined` ⇒ 选号器照常自己取数（逐字节同旧）。
     */
    sharedReading: async (accountId) => {
      const reading = await balanceCache.readStale(LOOMY.id, accountId, {
        credential: await readLoomyCredentialFor(accountId),
      })
      if (reading.value === undefined) return undefined
      return {
        ...loomyPoolsOf(reading.value as CreditBalance),
        stale: reading.stale,
        at: reading.at,
        ...reading.error === undefined ? {} : { error: reading.error },
      }
    },
  })

  const loomyAdapter = registerLoomyLlm(ctx, {
    credentialRef: credentialRef(LOOMY.defaultCredentialRef),
    /**
     * 解析本轮该用哪个账号的凭据。
     *
     * ⚠️ `modelId` 由适配器传入（见 `LoomyAdapterOptions.resolveCredential`
     * 的签名说明）—— **必须透传给选号**，否则模型级限流过滤失效
     *（早期实现传空串 `''`，等于「不按模型过滤」）。
     *
     * ⚠️ **loomy 走自己的分档分支，不并入 buddy 那套 `pickBuddyAccount`**：
     * 它的 reason 类型（`LoomyNoAccountReason`）与余额语义（`dailyBalance`
     * 今日赠送额度 vs buddy 系的「N 天内到期的资源包」）都不同，且旧闭包里
     * **没有池取号那一步** —— 强行合并会同时引入「凭据坏了就换号」与「回落池」
     * 两个行为变更。设计边界是**抽象编排，不抽象协议**。
     */
    resolveCredential: createCredentialResolver<LoomyCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(LOOMY.id, id) } },
      {
        product: LOOMY,
        // 复用上面的解析器而不是再写一遍 JSON.parse：两处各写一遍时，
        // 形状校验的强度会分叉（这正是 TRAE 那份注释记的坑）。
        readCredential: resolveLoomyCredentialByRef,
        balance: {
          kind: 'loomy',
          selector: loomyBalanceSelector,
          lockedError: loomyLockedError,
        },
        fallback: { kind: 'ref', refName: LOOMY.defaultCredentialRef },
        // ⚠️ 先证明失败原因是不是限流（见该助手的说明，IKJOZ9）：唯一启用账号
        // 被该模型限流时，候选在筛选里已被筛空 —— 那不是「没登录」。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async (forCredential) => {
      // ⚠️ Loomy **没有 refresh 端点**，这里的 `refresh` 语义是
      // 「探测凭据是否仍有效」，失效时抛错提示重新登录。
      //
      // 仍须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref ——
      // 否则探测的是另一份凭据，用户会看到「刚登录好却一直认证失败」。
      //
      // ⚠️⚠️ **优先探测调用方指定的那一份凭据**（2026-10-20 审计 E-2）。
      //
      // 适配器在热路径上用它裁决「**本轮要用的那份**凭据还能不能用」，
      // 而这里原先恒探测 `pool.getAvailableAccount(LOOMY.id, '')` = **池默认号**
      // ⇒ 二者可能不是同一个号 ⇒ **另一个号的终态会打死本轮**
      //（实测：本轮号完全可用，仍整轮失败、业务请求 0 次）。
      //
      // ⚠️ 反查失败时**退回原行为**（探测默认号）而不是跳过探测：
      //    「宁可退化成旧行为，也不要凭空少做一次健康检查」。
      const target = forCredential === undefined
        ? undefined
        : await pool.findAccountIdByCredential(LOOMY.id, forCredential.access_token).catch(() => undefined)
      // ⚠️ 从池里取**该账号自己的** `credentialRef`，不自己拼 `LOOMY_ACCOUNT_` 前缀
      //    —— 前缀是记账格式，拼错会静默探测到另一份/不存在的凭据。
      const targetEntry = target === undefined || target.length === 0
        ? undefined
        : pool.listAccountsByProvider(LOOMY.id).find((entry) => entry.id === target)
      if (targetEntry !== undefined) {
        await loomy.refreshAccountCredential(targetEntry.credentialRef, pool, targetEntry.id)
        return
      }
      const available = await pool.getAvailableAccount(LOOMY.id, '')
      if (available) await loomy.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id)
      else await loomy.refresh()
    },
    // ⚠️ 必须注入：适配器在热路径上把「非终态探测失败」降级为告警而不是抛错，
    // 没有这个出口就等于静默（本仓库反复记录过的失败形态）。
    warn: (message) => ctx.logger?.warn?.(message),
    // 远端模型目录：GET /api/v1/models。
    // ⚠️ 必须用 **token 头**（业务端点），不是 Bearer —— 带错会得到
    // `100002 缺少 token`，表现为「模型列表永远停在兜底表」。
    // 失败时返回空数组，由适配器回退兜底表。
    /**
     * ★★★ **多账号目录取并集**（GitHub #207）。
     *
     * 原实现只拉 `pool.getAvailableAccount(LOOMY.id, '')`（**手动顺序里第一个**账号）的目录
     * ⇒ 第二个账号独有的模型在模型选择器里**永久选不到**（实测两账号 10 vs 2 条，差集 2 个）。
     *
     * ⚠️ **并集必须保留，但「目录 ≠ 可用性」的旧结论已被 #249 推翻**：
     * #207 那次真机实验**只看了 HTTP 200**，把「互调 200 OK」当成了「都能调」；
     * #249 带响应 `model` 的取证（2026-12-15/16）显示，目录外的请求会被**静默改写**
     * 成该账号目录里的第一个 chat 模型（目录 2 个的账号请求 `spark-x2.6` → 200 但
     * 响应 `model = spark-x2.6-low`；目录 12 个的账号则原样返回）。
     * ⇒ 「目录即可用性」很可能成立，故**选号优先目录含该模型的账号**
     *（见 `preferLoomyAccountsByCatalog`）。
     *
     * ⚠️ **只做优先级，不做严格过滤**：目录不是充分条件（#207 实测过「目录里有但
     * TimeoutError」），且历史上认为目录不全的账号也可能真能调；故目录不含该模型的
     * 账号**仍排在后面兜底**，不排除。
     *
     * 逐账号拉取、单账号失败**不拖垮整体**（`catch` 成空目录，继续下一个）；
     * 全部失败时返回空数组，由适配器回退兜底表（与原行为一致）。
     * 逐账号拿到的目录同时写进 `LoomyAccountCatalogStore`（按账号记），供选号做
     * 上述「优先」；单账号拉取失败的不会被当成「目录不含」。
     */
    fetchRemoteModels: async () => {
      const entries = pool
        .listAccountsByProvider(LOOMY.id)
        // 只取启用中的账号：停用号不该把模型塞进选择器（但凭据仍参与续期，别在这里动 enabled）
        .filter((entry) => entry.enabled !== false)
      // 账号池里的账号带 `accountId`（供下面写入**按账号**目录）；
      // 单凭据兜底那一份没有账号 id，只参与并集、不记入按账号表。
      const sources: Array<{ accountId?: string; credential: LoomyCredential }> = []
      for (const entry of entries) {
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef)).catch(() => undefined)
        if (resolved === undefined) continue
        try {
          sources.push({ accountId: entry.id, credential: JSON.parse(resolved.value) as LoomyCredential })
        } catch {
          // 单条凭据坏掉只跳过它，不影响其它账号
        }
      }
      // 一个账号都没解析出来时退回原路径（`defaultCredentialRef`），保持老行为可用
      if (sources.length === 0) {
        const resolved = await ctx.credentials.resolve(credentialRef(LOOMY.defaultCredentialRef))
        if (resolved === undefined) {
          // 本轮没有任何账号目录：清空旧数据，选号退回原排序（不把旧目录当现值）。
          loomyAccountCatalogs.replace([])
          return []
        }
        try {
          sources.push({ credential: JSON.parse(resolved.value) as LoomyCredential })
        } catch {
          loomyAccountCatalogs.replace([])
          return []
        }
      }
      /** 每个来源的拉取结果；`models === undefined` 表示**没拿到**（失败，不是「空目录」）。 */
      const fetched = await Promise.all(sources.map(async ({ accountId, credential }) => {
        try {
          const response = await fetch(`${LOOMY.apiBase}/models`, {
            headers: { Accept: 'application/json', token: credential.access_token },
            signal: AbortSignal.timeout(30_000),
          })
          if (!response.ok) return { accountId, models: undefined as LoomyRemoteModel[] | undefined }
          return { accountId, models: parseLoomyRemoteModels(await response.json()) }
        } catch {
          // 单账号网络失败不影响其它账号的目录
          return { accountId, models: undefined as LoomyRemoteModel[] | undefined }
        }
      }))
      // ★ 按账号记目录（只记**成功拿到**的账号）。失败的账号保持「未知」——
      // 不能塞空数组冒充「目录不含」，否则选号会把一次抖动当成该号不含该模型。
      loomyAccountCatalogs.replace(fetched.flatMap(({ accountId, models }) =>
        accountId !== undefined && models !== undefined
          ? [{ accountId, modelIds: models.map((model) => model.id) }]
          : [],
      ))
      return mergeLoomyRemoteCatalogs(fetched.map(({ models }) => models ?? []))
    },
    // 图片字节桥接：按模型能力判定（远端 capabilities.input_modalities 含 image）。
    readImage: makeReadImage(ctx),
    accountPool: pool,
    product: LOOMY,
  })

  // ===== Raccoon Work（商汤小浣熊）服务 =====
  // 第九个产品线。登录与 Loomy 同型（**本地页承载**的微信扫码 + 短信双路径），
  // 但**有** refresh 端点（凭据可静默续期），且客户端可能未安装。
  //
  // ⚠️ **不依赖客户端**：官方桌面端靠 `office-raccoon://auth/callback` 自定义协议
  // 回调，本插件（宿主侧 Node 进程）收不到；故改为「宿主本地生成 code + 自行轮询」，
  // 完全绕开该回调。凭据存插件自有的 ctx.credentials，不读客户端任何文件。
  // 见 tests/unit/raccoon-client-independence.spec.ts 的回归防线。
  //
  // 服务名由 RaccoonAuth 依 product.id 派生，注册为 ctx.raccoonAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 Raccoon 面板。
  const raccoon = new RaccoonAuth(ctx)
  const raccoonAdapter = registerRaccoonLlm(ctx, {
    credentialRef: credentialRef(RACCOON.defaultCredentialRef),
    // 活动徽标的日志出口：上游改了 `billing_discounts` 的日期格式时，症状是
    // 「徽标消失、全仓零日志」—— 这条 warn 是唯一能指路的那一格。
    warn: (message: string) => { ctx.logger?.warn?.(`[raccoon] ${message}`) },
    // 只从 raccoon 自己的账号池取账号，回退到自己的单凭据 ref，
    // 保证不会串用其它 provider 的凭据。
    // provider 实参用 RACCOON 而非字面量：写死字面量在改名/多产品场景下
    // 会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
    // ⚠️ `modelId` 透传：否则模型级限流标记被忽略（详见 buddy 处说明）。
    resolveCredential: createCredentialResolver<RaccoonCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(RACCOON.id, id) } },
      {
        product: RACCOON,
        // ⚠️ raccoon 的兜底是**裸 `JSON.parse`**（历史形态，本 Task 逐字保留）。
        // 它此前也没有形状校验，本 Task 的约束是零行为变更 ⇒ 不在此处加严。
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            // `getAvailableAccount` 的凭据类型是 `CodeArtsCredential | BuddyCredential`
            // 联合（历史遗留），与 `RaccoonCredential` 无充分重叠，故经 `unknown` 转换。
            return JSON.parse(resolved.value) as unknown as RaccoonCredential
          } catch {
            return undefined
          }
        },
        fallback: { kind: 'ref', refName: RACCOON.defaultCredentialRef },
        // 区分「全部限流」与「没登录」（见该助手的说明，IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // ⚠️ raccoon **有** refresh 端点（与 Loomy 恒 false 不同），这里是真续期。
      //
      // 仍须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref ——
      // 否则续期的是另一份凭据，用户会看到「刚登录好却一直认证失败」。
      const available = await pool.getAvailableAccount(RACCOON.id, '')
      if (available) {
        // ⚠️ **必须传 pool + entry.id**：续期成功后要把新的 `expiresAt` 写回
        // 账号池，否则 UI 会一直显示「已过期」而实际能正常发消息
        //（真实缺陷：JWT 已续到 15:09、账号池仍是 12:02，相差 3.1 小时）。
        // 这条路径正是「发消息时按需续期」，故它是最常触发回写的地方。
        await raccoon.refreshAccountCredential(
          available.entry.credentialRef, pool, available.entry.id,
        )
      } else {
        await raccoon.refresh()
      }
    },
    // 远端模型目录：委托给 RaccoonAuth.fetchModels（它负责 Bearer 头与
    // visible 过滤 + raccoonDisplayName 生成含倍率的展示名）。
    // 失败时返回空数组，由适配器回退兜底表。
    fetchRemoteModels: () => raccoon.fetchModels(pool),
    // 图片字节桥接：按模型能力判定（远端 tags 含 vision）。
    readImage: makeReadImage(ctx),
    // ⚠️ raccoon 尤其需要请求版本：该网关按**请求体字节**设限
    // （实测 `HTTP_413: request body exceeds 10MB`，两张大截图就占掉大半配额）。
    readImageRequest: makeReadImageRequest(ctx),
    accountPool: pool,
    product: RACCOON,
  })

  // ===== MiniMax Code（中国版）服务 =====
  //
  // ⚠️ 登录走 **OAuth 设备码 + PKCE**（与 Qoder 同型：不起本地监听端口，
  // `startLogin` 立即返回 `verification_uri_complete`，后台轮询换 token）。
  // 但协议族与其余九个都不同 —— 它是**首个 Anthropic Messages 协议族**的 provider。
  //
  // ⚠️ **本轮不实现推理**：账号余额不足（`insufficient_balance_error`），无法端到端
  // 验证。适配器的 `stream()` 抛明确错误（**不静默返回空流** —— 静默会让 UI 表现为
  // 「干净地停止、无任何报错」，是 Qoder 早期的同型缺陷）。
  // 故**不传** `readImage` / `readImageRequest`（图片只在推理时有意义）。
  //
  // 服务名由 MinimaxAuth 依 product.id 派生，注册为 ctx.minimaxAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 MiniMax 面板。
  /**
   * 按凭据 ref 解析 MiniMax 凭据（**两个产品共用**）。
   *
   * ⚠️ 拆成具名函数（原先是两处内联的匿名箭头，逐字重复）：选号器的
   * `resolveCredential` 与注册项的 `readCredential` 必须是**同一个**解析器 ——
   * 写两份、强度不一致 = 改一处漏一处（本仓库在 LobsterAI / TRAE / AStudio
   * 三处都踩过这个形态）。
   *
   * ⚠️ **保持裸 `JSON.parse` 的历史形态，不在此处加形状校验**：那会是行为变更
   * （与 raccoon / gemini 同款）；本函数只做「抽出来共用」这一件事。
   */
  const resolveMinimaxCredentialByRef = async (
    refName: string,
  ): Promise<MinimaxCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as unknown as MinimaxCredential
    } catch {
      return undefined
    }
  }
  /**
   * MiniMax 两站的**按「积分何时作废」分档选号器**（为「锁定永久积分」提供依据）。
   *
   * ⚠️ 复用 `BuddyBalanceSelector` 而不是新写一个：分档判据
   * （`splitBuddyCreditsByExpiry`）只读通用的
   * `packages[].{ active, remaining, deductionEndTime }`，**与 provider 无关**。
   * `fetchMinimaxCreditBalanceDetailed` 自 2026-10-20 起把每条明细的
   * `expire_at_ms`（毫秒时间戳，实测无需 ×1000）归一化到 `deductionEndTime`。
   *
   * ⚠️ **两站各一个实例**：选择器内含按账号 id 的余额缓存，共用会串味
   *（两站账号不互通、主机也不同）。
   *
   * ⚠️⚠️ **国际站必须走该账号的出口代理**（与 `creditsTable` / `expiryTable` 那两处同因）：
   * `agent.minimax.io` 按出口 IP 把大陆来源 307 到中国站，而中国站不认国际站
   * token ⇒ 折算恒失败 ⇒ 该渠道在聚合轮换里被**静默**剔除（面板却还能刷新，
   * 因为那走的是另一条走了代理的链路）。
   */
  const minimaxBalanceSelector = new BuddyBalanceSelector({
    product: MINIMAX,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveMinimaxCredentialByRef,
    fetchBalance: (credential, product) => fetchMinimaxCreditBalance(credential, fetch, product),
    // ⚠️ 带原因变体（见文件头长注释）。
    fetchBalanceDetailed: (credential, product) =>
      fetchMinimaxCreditBalanceDetailed(credential, fetch, product),
  })
  const minimaxIntlBalanceSelector = new BuddyBalanceSelector({
    product: MINIMAX_INTL,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveMinimaxCredentialByRef,
    // ⚠️ `fetchFor`：余额端点也在 `agent.minimax.io` 上 ⇒ 大陆出口恒 307
    //    ⇒ 折算恒失败 ⇒ 该渠道在聚合轮换里被**静默剔除**（面板却还能刷新，
    //    因为那走的是另一条走了代理的链路）。
    fetchFor: minimaxIntlFetchForAccount,
    fetchBalance: (credential, product, ctx) =>
      fetchMinimaxCreditBalance(
        credential,
        ctx?.fetchFor?.(ctx.accountId ?? '') ?? fetch,
        product,
      ),
    // ⚠️ 出口代理由第三参 `ctx.fetchFor` 传入：详细变体**优先于** `fetchBalance`，
    //    若这里仍用裸 `fetch`，上面那条 `fetchFor` 会被整体短路 ⇒ 上游修的
    //    「大陆出口恒 307 静默剔除」在本分支复发（两处必须同时接）。
    fetchBalanceDetailed: (credential, product, ctx) =>
      fetchMinimaxCreditBalanceDetailed(
        credential,
        ctx?.fetchFor?.(ctx.accountId ?? '') ?? fetch,
        product,
      ),
  })
  const minimax = new MinimaxAuth(ctx, {
    // ⚠️ 2026-10-24 本地试验版：续期/身份 journal（`refresh-journal.jsonl`）。
    journalHome: resolveJetHubHome(ctx),
  })
  // ⚠️ 2026-10-24 本地试验版：记住「上一次选中的账号」，401/临期续期时
  //    **精准续它** —— 旧写法续的是「池内第一个可用账号」，那可能是另一个号
  //    （选号器与 401 时刻之间隔着一整轮请求，池序没变但账号状态变了）。
  let lastPickedMinimaxAccount = ''
  const minimaxAccessFor = (auth: MinimaxAuth, provider: string) => new MinimaxModelAccess(
    () => pool.listAccountsByProvider(provider),
    async (ref, id) => {
      const credential = await resolveMinimaxCredentialByRef(ref)
      if (!credential?.access_token) return undefined
      return auth.fetchModelAccess(credential, id)
    },
  )
  const minimaxAccess = minimaxAccessFor(minimax, MINIMAX.id)
  const minimaxAdapter = registerMinimaxLlm(ctx, {
    modelAccess: minimaxAccess,
    credentialRef: credentialRef(MINIMAX.defaultCredentialRef),
    // provider 实参用 MINIMAX 而非字面量：写死字面量在改名/多产品场景下
    // 会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
    // ⚠️ 只从 minimax 自己的账号池取账号，回退到自己的单凭据 ref，
    // 保证不会串用其它 provider 的凭据。
    resolveCredential: createCredentialResolver<MinimaxCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => {
          if (id !== undefined) lastPickedMinimaxAccount = id
          if (id !== undefined) reportLedgerAccount(MINIMAX.id, id)
        } },
      {
        product: MINIMAX,
        // ⚠️ 与选号器**共用同一个**解析器（原先这里是一份内联的匿名箭头，
        //    与下面 MINIMAX_INTL 那份逐字重复 ⇒ 改一处漏一处；已抽成
        //    `resolveMinimaxCredentialByRef`）。历史形态是**裸 `JSON.parse`**，
        //    逐字保留，不在此处加形状校验（那会是行为变更）。
        readCredential: resolveMinimaxCredentialByRef,
        excludedAccounts: model => minimaxAccess.excluded(model),
        /**
         * ⚠️ **2026-10-20 新增**（用户报障：「MiniMax Code 积分也有到期时间，
         * 也应当有相同功能」）。
         *
         * 此前本家**不传 `balance`** ⇒ 走 `getAvailableAccount` 的「手动序第一个
         * 启用账号」，**与到期时间无关** ⇒ 既没有「临期优先」，也没有任何东西
         * 可供「锁定永久积分」判断 ⇒ 锁上了也不知道该不该拦。
         *
         * ⚠️ 本家**没有**免费模型概念（`MinimaxAdapter` 不实现 `isFreeModel`），
         * 故不传该字段 —— 缺省 `undefined` 走常规分档路径（正确行为）。
         */
        balance: {
          kind: 'buddy',
          selector: minimaxBalanceSelector,
          lockedError: minimaxLockedError('MiniMax Code', 'minimax'),
          // ⚠️ 本家没有模型级免费概念（产品表零 `isFree` 字段，上游目录也不返回）。
          isFreeModel: NO_FREE_MODEL,
          /**
           * ⚠️⚠️ **刻意不写 `reportPickedAccount: false`**（与 buddy 系那两处**相反**）。
           *
           * `reportPickedAccount: false` 是**buddy 系旧闭包的历史不对称**
           *（它们只在池兜底那一支回报），本 Task 逐字保留。而 MiniMax 的旧闭包
           * 是**纯池选号**（本就无余额分档）⇒ 它的账本**一直在回报**。
           * 若照抄 buddy 写 `false`，本节新增的 `balance` 会让「分档选中」那支
           * 不再回报 ⇒ **账本归属静默丢失**（token 用量记不到这个渠道上）。
           * 该形态由 `tests/unit/credential-resolver.spec.ts` 的
           * 「<provider>：池命中时回报 token 账本」逐家驱动 `apply()` 守着 ——
           * minimax / minimaxintl 正在那份名单里（它们此前**可达**）。
           */
          reportPickedAccount: true,
        },
        fallback: { kind: 'custom', resolve: async () => pool.listAccountsByProvider(MINIMAX.id).length
          ? undefined : resolveMinimaxCredentialByRef(MINIMAX.defaultCredentialRef) },
        // 区分「全部限流」与「没登录」（见该助手的说明，IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // ⚠️ MiniMax **有** refresh 端点（`/oauth2/token` 的 refresh_token 授权），
      // 这里是真续期（与 Loomy 的「只能探测有效性」不同）。
      //
      // ⚠️ 2026-10-24 本地试验版：**精准续期** —— 优先续「上一次选中的账号」
      //（401/临期预判都发生在它身上），找不到才退「池内第一个可用账号」。
      //
      // ⚠️ 走 `refreshAccountCredential`（lead-aware，1h 窗口）而不是
      //    `renewEntry(force)`：① 它是 H2 契约的桩点（`refreshAccountCredential`
      //    被替换成记录器时本闭包必须仍可驱动）；② 1h lead 窗口在巡检
      //    （5-15min margin ⇒ 续后剩余恒 ~60min）下**恒命中**，401 时必发 grant，
      //    与旧行为逐字节等价。抢断式强刷已由 `renewEntry` 的巡逻/兜底承担。
      const entries = await pool.listAccounts(MINIMAX.id)
      const target = entries.find((e) => e.id === lastPickedMinimaxAccount)
        ?? (await pool.getAvailableAccount(MINIMAX.id, ''))?.entry
      if (target !== undefined) {
        // ⚠️ **必须传 pool + entry.id**：续期成功后要把新的 `expiresAt` 写回
        // 账号池，否则 UI 会一直显示「已过期」而实际能正常发消息。
        await minimax.refreshAccountCredential(
          target.credentialRef, pool, target.id,
        )
      } else {
        await minimax.refresh()
      }
    },
    // 远端模型目录：委托给 MinimaxAuth.fetchModels（它负责 Bearer 头 + 信封解析）。
    // ⚠️ **必须走远端** —— 客户端内置静态表只有 3 个模型，远端下发 4 个，
    // 照抄内置表会漏掉 `MiniMax-M3.1-Flash-Preview`（用户截图里选中的那个）。
    // 失败时返回兜底表（适配器侧也有兜底）。
    fetchRemoteModels: () => minimax.fetchRemoteModelsOnly(pool),
    // 图片字节桥接：模态按模型判定（远端 `modalities.input` 含 image，
    // 只有 M3.1-Flash-Preview 与 M3 是）。适配器声明不支持时会**报错**，
    // 不会把图片发出去让服务端 400。
    // ⚠️ 实测 MiniMax 收 **裸 base64** 的 Anthropic `image.source.base64`
    // （OpenAI 的 `image_url` 形状被服务端明确拒绝）。
    // ⚠️ 暂**不接** `readImageRequest` 缩放桥接：MiniMax 的单图上限是
    // 10 MiB（远端 `capabilities.max_image_bytes_inline`），未实测过超限行为，
    // 不凭猜测加一层（Qoder/Raccoon 是**实测撞了体积限制**才接的）。
    readImage: makeReadImage(ctx),
    accountPool: pool,
    product: MINIMAX,
  })

  // ===== MiniMax Code 国际版（minimaxintl）=====
  //
  // 与中国版是**同一套协议实现**的第二个实例（差异全在 `MINIMAX_INTL` 配置里：
  // 主机 `account.minimax.io` / `agent.minimax.io`、目录 region `en`、
  // 凭据 ref 前缀 `MINIMAXINTL_`）。刻意**不复制**任何 `src/minimax*.ts`
  // 实现文件 —— 协议同源，复制会让同类缺陷（SSE 收尾丢帧、换号记账、
  // 思考档位）修两遍。
  //
  // 服务名由 `${product.id}Auth` 派生，注册为 `ctx.minimaxintlAuth`
  //（product id 全小写、不带连字符 —— 按变量名驼峰惯例拼会得到大小写不符的名字）。
  //
  // ⚠️ **两站账号不互通、API 主机也不同** ⇒ 它们是两个 provider 而不是
  //    「一个 provider 加一个站点参数」（理由见 `src/minimax-product.ts` 文件头）。
  // ⚠️ **验证状态如实标注**（2026-10-16 合并审计修正 —— 原文写「三项未真机验证」，
  //    已被本 PR 后续的真机取证推翻，见 `src/minimax-product.ts` 文件头的实测表）：
  //    推理路径与签到端点形状**已真机验证通过**（2026-10-15，真实国际站账号，
  //    推理 200 + 真实 SSE、签到/积分 200）；**只有兜底模型表**未按国际站远端采集
  //   （它与国内站共用同一份，只在远端失败时兜底）。
  //
  // ⚠️ **国际站是唯一需要「按账号换出口」的那一站**：`agent.minimax.io` 按出口
  //    IP 国别分流，大陆来源恒 307 到中国站 ⇒ 与「凭据失效」同形的 401。
  //    ⇒ 登录 / 续期 / 目录 / 身份 / 推理 / 积分**六条链路**都要走
  //    `minimaxIntlFetchForAccount`（中国站**刻意不注入**：它直连才是最优，
  //    出海反而更慢且可能被引导到国际站）。
  const minimaxIntl = new MinimaxAuth(ctx, {
    product: MINIMAX_INTL,
    fetchFor: minimaxIntlFetchForAccount,
    journalHome: resolveJetHubHome(ctx),
  })
  // ⚠️ 与中国版同因（2026-10-24）：记住「上一次选中的账号」，精准续期。
  let lastPickedMinimaxIntlAccount = ''
  const minimaxIntlAccess = minimaxAccessFor(minimaxIntl, MINIMAX_INTL.id)
  const minimaxIntlAdapter = registerMinimaxLlm(ctx, {
    modelAccess: minimaxIntlAccess,
    credentialRef: credentialRef(MINIMAX_INTL.defaultCredentialRef),
    // ⚠️ provider 实参必须是 MINIMAX_INTL：写死 MINIMAX 会让国际站永远查不到
    // 自己的账号（本插件在 workbuddy 上踩过同类坑）。
    resolveCredential: createCredentialResolver<MinimaxCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => {
          if (id !== undefined) lastPickedMinimaxIntlAccount = id
          if (id !== undefined) reportLedgerAccount(MINIMAX_INTL.id, id)
        } },
      {
        product: MINIMAX_INTL,
        // ⚠️ 与中国版**共用同一个**解析器（见 `resolveMinimaxCredentialByRef` 的说明）。
        //    两站凭据形状逐字相同（同一套 OAuth 实现，只换主机与 ref 前缀）。
        readCredential: resolveMinimaxCredentialByRef,
        excludedAccounts: model => minimaxIntlAccess.excluded(model),
        // ⚠️ 与中国版**同因同日**新增（2026-10-20）：两站共用同一个
        //    `fetchMinimaxCreditBalanceDetailed`。
        //    ⚠️⚠️ 但**选号器必须是国际站那一个实例** —— 它按账号走出口代理
        //    （绕地理分流，issue IKMEVG）；误用国内站实例会让国际站余额查询
        //    恒失败 ⇒ 该渠道在聚合轮换里被静默剔除。
        balance: {
          kind: 'buddy',
          selector: minimaxIntlBalanceSelector,
          lockedError: minimaxLockedError('MiniMax Code (国际版)', 'minimaxintl'),
          // ⚠️ 本家没有模型级免费概念（产品表零 `isFree` 字段，上游目录也不返回）。
          isFreeModel: NO_FREE_MODEL,
          // ⚠️ 与中国版**同因**：本家旧闭包是纯池选号、账本一直在回报 ⇒
          //    必须 `true`，写 `false` 会让 token 用量记不到国际站上（见中国版处说明）。
          reportPickedAccount: true,
        },
        fallback: { kind: 'custom', resolve: async () => pool.listAccountsByProvider(MINIMAX_INTL.id).length
          ? undefined : resolveMinimaxCredentialByRef(MINIMAX_INTL.defaultCredentialRef) },
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // 同中国版（2026-10-24 本地试验版）：**精准续期** —— 优先续「上一次选中
      // 的账号」，走 `refreshAccountCredential`（lead-aware + 抢救链），理由见上。
      const entries = await pool.listAccounts(MINIMAX_INTL.id)
      const target = entries.find((e) => e.id === lastPickedMinimaxIntlAccount)
        ?? (await pool.getAvailableAccount(MINIMAX_INTL.id, ''))?.entry
      if (target !== undefined) {
        await minimaxIntl.refreshAccountCredential(
          target.credentialRef, pool, target.id,
        )
      } else {
        await minimaxIntl.refresh()
      }
    },
    fetchRemoteModels: () => minimaxIntl.fetchRemoteModelsOnly(pool),
    readImage: makeReadImage(ctx),
    accountPool: pool,
    // ⚠️ **推理主路径必须走该账号的出口**（国际站代理）。适配器会在换号后
    // 按 `activeAccountId` **每次现取**，故传的是**解析器**而不是一份 fetcher。
    fetchFor: minimaxIntlFetchForAccount,
    product: MINIMAX_INTL,
  })

  // ===== Gemini（Google Cloud Code Assist 免费线）=====
  //
  // ⚠️ **只做 OAuth**（用户拍板）：API key / AI Studio 两条线不做 —— 免费线
  // 是 Cloud Code 项目制，凭据就是 Google OAuth 的 access_token + refresh_token。
  //
  // 与其余 provider 的四处**形态差异**（全部来自 `docs/GEMINI-PORT-PLAN.md`
  // §2.2 的抓包实测，**不许"顺手统一"**）：
  //   1. 请求走**双层信封**（`{model, project, request:{contents,…}}`），且
  //      **必须逐层字母序序列化** —— 上游对字段顺序敏感，原版靠 Go 的 map
  //      键自动排序实现；TS 的 `JSON.stringify` 按插入序，故走
  //      `marshalAlphabetical`（见 `gemini.ts`）。
  //   2. 五个身份头**逐字写死**（`geminiHeaders`），且流式请求**刻意不带
  //      `Accept`**（与抓包一致）。
  //   3. `thoughtSignature` 是**跨轮状态**：`functionCall` 上的签名要落盘、
  //      下一轮按「工具名 + 规范化参数」回填，否则多轮工具调用必被上游拒。
  //      故这里建一个独立的 `gemini-sigs.json` 缓存（**不放 state.json** ——
  //      那是整体替换语义，会被别的写入覆盖掉）。
  //   4. 模型暴露 1 个 `gemini-3.8-flash` + 4 档 efforts（低/中/高/自适应）；
  //      **不**暴露带后缀的模型名，也**不**暴露 lite（上游恒 404，用户
  //      2026-10-03 拍板移除）。
  //
  // 服务名由 GeminiAuth 依 product.id 派生，注册为 ctx.geminiAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 Gemini 面板。
  //
  // ⚠️ Gitee issue IKLTZ2：Gemini 全部端点都在墙外，而 undici 既不读 Windows
  // 系统代理、也不读 `HTTP(S)_PROXY` ⇒ 「浏览器授权成功、面板里账号一直不出现」。
  // 这里接上**按账号取 fetcher** 的解析器（与 `probeById` 共用同一份）。
  // ⚠️ 与 Gemini 同款：池子在 `apply()` 里才就绪，而 `probeById` 是模块级常量
  //    （可能在 `apply()` 之前就被求值）⇒ 走可变引用，未注入时恒直连。
  //
  // ⚠️ 注入按账号取出口的解析器（`minimaxIntlFetchForAccount`）。
  //    **传 `undefined` 即可整体重置**（插件卸载路径若将来需要，直接调
  //    `setMinimaxProxyPool(undefined)`）。
  setMinimaxProxyPool(pool)
  setGeminiProxyPool(pool)
  /**
   * ⚠️ **两个 fetcher 入口**（issue #170）：
   * - `fetchFor`（推理 / 续期 / 探测）：按账号自己的出口，**不许借**；
   * - `loginFetchFor`（`startLogin`）：新账号还没落池 ⇒ 允许回落到本 provider 任一已配代理的账号
   *   ⇒ 否则必需翻墙的用户永远登录不上（症状：浏览器授权成功、面板一直不出现账号）。
   */
  const gemini = new GeminiAuth(ctx, {
    fetchFor: geminiFetchForAccount,
    loginFetchFor: geminiLoginFetchForAccount,
  })
  const geminiSigStore = createGeminiSigStore(ctx)
  // ⚠️ 项目号探测缓存必须**在这里建一次、长期复用** —— 每次 `stream()` 现造
  // 等于没有跨请求缓存，每轮推理都会多打一次 `loadCodeAssist`。
  const geminiProjectCache = new Map<string, string>()
  const geminiAdapter = registerGeminiLlm(ctx, {
    credentialRef: credentialRef(GEMINI.defaultCredentialRef),
    // ⚠️ provider 实参用 GEMINI 而非字面量（同 minimax 的既有约定：
    // 写死字面量在改名/多产品场景下会静默查不到账号）。
    resolveCredential: createCredentialResolver<GeminiCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(GEMINI.id, id) } },
      {
        product: GEMINI,
        // ⚠️ 与 raccoon / minimax 同款：兜底是**裸 `JSON.parse`**（历史形态，
        // 本 Task 逐字保留，不在此处加形状校验 —— 那会是行为变更）。
        // `getAvailableAccount` 的凭据类型是历史遗留的联合类型，与
        // `GeminiCredential` 无充分重叠，故经 `unknown` 转换；运行时安全性由
        // provider 过滤保证（查询用 `GEMINI.id`，取到的必是 gemini 凭据）。
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            return JSON.parse(resolved.value) as unknown as GeminiCredential
          } catch {
            return undefined
          }
        },
        fallback: { kind: 'ref', refName: GEMINI.defaultCredentialRef },
        // 区分「全部限流」与「没登录」（见该助手的说明，IKJOZ9）。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // ⚠️ 必须刷新**解析凭据时所用的那一个**账号，而不是默认单凭据 ref ——
      // 否则续期的是另一份凭据，用户会看到「刚登录好却一直认证失败」。
      const available = await pool.getAvailableAccount(GEMINI.id, '')
      if (available) {
        // ⚠️ **必须传 pool + entry.id**：续期成功后要把新的 `expiresAt` 写回
        // 账号池，否则 UI 一直显示「已过期」而实际能正常发消息。
        // ⚠️ `getAvailableAccount` 返回 **`{ entry, credential }`** 两层 ——
        // 账号 id 与 credentialRef 在 **`available.entry`** 里，**不是**
        // `available.id` / `available.credentialRef`（那是 `undefined`，
        // 会让续期**静默写不回账号池**）。
        await gemini.refreshAccountCredential(
          available.entry.credentialRef, pool, available.entry.id,
        )
      } else {
        await gemini.refresh()
      }
    },
    // 模型表是**静态**的（用户拍板：不拉远端目录，Cloud Code 没有模型列表端点）。
    // 故这里不传 `fetchRemoteModels`。
    // 图片两跳：先按 640,000 px 预算取缩放版，拿不到才发原图。
    readImage: makeReadImage(ctx),
    readImageRequest: makeReadImageRequest(ctx),
    sigStore: geminiSigStore,
    accountPool: pool,
    product: GEMINI,
    // 项目号：缺省**自动探测**（`loadCodeAssist` 的 `cloudaicompanionProject`），
    // 不是恒为 `aicode-consumers`（那只是探测为空时的兜底）。
    projectCache: geminiProjectCache,
    // ⚠️ **推理主路径的出口**（IKLTZ2）：此前这里只有裸 `fetch`（连 seam 都没有）。
    fetchFor: geminiFetchForAccount,
    persistProject: async (value: string) => {
      // ⚠️ 回写到**解析凭据时所用的那个账号**，不是默认单凭据 ref ——
      // 写错对象会让另一个账号的凭据被污染。
      const available = await pool.getAvailableAccount(GEMINI.id, '')
      const ref = available
        ? available.entry.credentialRef
        : credentialRef(GEMINI.defaultCredentialRef)
      await ctx.credentials.set(credentialRef(ref), value)
    },
    ...ctx.logger === undefined ? {} : { logger: ctx.logger },
  })

  // ===== Accio（阿里 Accio Work）=====
  //
  // 与其余 provider 的**三处实测差异**（`docs/agent-notes/providers-accio.md`，
  // 全部来自真实凭据的对照实测，**不许「顺手统一」**）：
  //   1. **有标准 OAuth 2.0 + PKCE**（`client_id='accio-work'`，公开客户端）
  //      ⇒ 完全脱离 IDE，**不读**本机 `credentials.enc`、**不需要** DPAPI；
  //   2. **不需要 SecurityGuard 签名** —— 不带 `pctb-x-*` 同样 200
  //      ⇒ 不需要 `security_guard.node` 与那串阿里 DLL（参考实现把它当必需是过度设计）；
  //   3. 但 **token 必须放 body 的 `token` 字段** —— 放 `Authorization` 头恒
  //      **流内 402**（HTTP 仍是 200 ⇒ 不看流内 `error_code` 会误判成「成功但没内容」）。
  //
  // 服务名由 AccioAuth 依 product.id 派生，注册为 ctx.accioAuth。
  // 不注册斜杠命令：入口在 Jet Hub 的 Accio 面板。
  // ===== AutoClaw（智谱清言）=====
  /**
   * 按凭据 ref 解析 AutoClaw 凭据（供选号器查余额与最终取凭据共用）。
   *
   * ⚠️ **两站共用这一份**（`autoclaw` / `autoclawintl` 的凭据形状逐字相同：
   * 同一套协议实现，差异只在主机与 ref 前缀）—— 与 qoder 那份同因，
   * 各写一遍 = 改一处漏一处。
   *
   * ⚠️ **逐字保留历史上的裸 `JSON.parse` 形态**（不在此处加形状校验）：
   * 加校验是一次**行为变更**（此前被接受的损坏凭据会变成被拒），不在本任务范围内。
   */
  const resolveAutoclawCredentialByRef = async (refName: string) => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as unknown as AutoclawCredential
    } catch {
      return undefined
    }
  }
  /**
   * AutoClaw 两站的**按「额度何时作废」分档选号器**（2026-10-21，
   * 用户要求「补锁定开关」）。
   *
   * ## 为什么本家需要它
   *
   * `autoclaw-credits.ts` 的批次映射里有一条**代码分支**：`wallet_expires_at`
   * 缺失 / `<= 0` 的发放 ⇒ 进 `permanentByLabel` ⇒ **不带 `deductionEndTime`**
   * （= 永久桶）。⇒ 只要上游下发那种条目，用户钱包里就会有永不作废的积分，
   * 需要能保护它们。补登记 `permanentLock` **必须同时接上本选号器**，
   * 否则就是**假开关**（按钮在、点了不拦 —— `credential-resolver.ts` 的
   * `allowPermanent` 只在 `balance` 计划存在时才被读到）。
   *
   * ⚠️⚠️ **前提强度如实标注（2026-10-21 二轮审计）**：上述「永久桶」分支
   * **结构上可达、但零实测**。仓库内唯一一次针对流水字段完整性的实测
   *（`5fbe7ab` 的 commit message）结论是「**28/28 全带 `wallet_expires_at`**」——
   * 方向上**否定**该形态存在。若上游确实恒带到期字段，则本家的永久桶**恒为空**
   * ⇒ `allowPermanent` 为 true/false 行为完全相同 ⇒ 这个开关**永不产生实际效果**
   *（但也不会出错：它只是把「已存在的分档能力」接上）。
   *
   * ⇒ 保留本接线（成本为零、与仓库 11 家同构、上游一旦下发无到期条目即生效），
   *   但**不得**声称「本家确实有永久桶」。可核实的验证方法见审计报告 §十三。
   *
   * ## 为什么复用 `BuddyBalanceSelector`
   *
   * 分档判据（`splitBuddyCreditsByExpiry`）只读通用的
   * `packages[].{active, remaining, deductionEndTime}`，**与 provider 无关**；
   * `autoclaw-credits.ts` 的批次包正是这个形状（`deductionEndTime` 由
   * `wallet_expires_at` 秒级归一成毫秒）。
   *
   * ## ⚠️ 与 buddy 系的**关键差异**（别照抄那两行）
   *
   * | | buddy 系 | AutoClaw |
   * |---|---|---|
   * | `rateLimit` | 省缺 true | **false**（不写 `modelRateLimits`、不在 `probeById`）|
   * | 请求级换号 | 有 | **刻意没有** |
   * | 「每日红」池语义 | 有 | **不适用**（签到积分是发放进余额、按批次到期）|
   *
   * ⇒ 本家的锁定只作用于「按余额分档选号」这一层，不涉及换号冷却（本来就没有）。
   *
   * ## ⚠️ 两家各建一个实例，不得合并
   *
   * 选择器内含**按账号 id 的缓存**，跨站共用会让一站的读数污染另一站
   * （与 minimax / qoder 两站同因）。
   *
   * ## ⚠️ 必须各传自己的 `product`
   *
   * `AUTOCLAW` 指向国内基址、`AUTOCLAW_INTL` 指向国际基址（`autoglm-api.autoglm.ai`）
   * —— 互换的后果**不是报错**而是静默：对方站点不认本站 token ⇒ 余额恒 `null`
   * ⇒ 未锁定时换号优化失效、锁定时永远报「没有可用账号」。
   */
  const autoclawBalanceSelector = new BuddyBalanceSelector({
    product: AUTOCLAW,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveAutoclawCredentialByRef,
    fetchBalance: (credential, product, selCtx) => fetchAutoclawCreditBalance(credential, {
      product,
      fetcher: getChannelFetcher(product.id, selCtx?.accountId ?? ''),
      ...(selCtx?.accountId === undefined ? {} : { accountId: selCtx.accountId }),
    }),
    // ⚠️ 带原因变体（见文件头长注释）。
    fetchBalanceDetailed: (credential, product, selCtx) => fetchAutoclawBalanceDetailed(credential, {
      product,
      fetcher: getChannelFetcher(product.id, selCtx?.accountId ?? ''),
      ...(selCtx?.accountId === undefined ? {} : { accountId: selCtx.accountId }),
    }),
  })
  const autoclawIntlBalanceSelector = new BuddyBalanceSelector({
    product: AUTOCLAW_INTL,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveAutoclawCredentialByRef,
    fetchBalance: (credential, product, selCtx) => fetchAutoclawCreditBalance(credential, {
      product,
      fetcher: getChannelFetcher(product.id, selCtx?.accountId ?? ''),
      ...(selCtx?.accountId === undefined ? {} : { accountId: selCtx.accountId }),
    }),
    // ⚠️ 两站各建实例、各传自己的 product（缓存与端点都必须分开）。
    fetchBalanceDetailed: (credential, product, selCtx) => fetchAutoclawBalanceDetailed(credential, {
      product,
      fetcher: getChannelFetcher(product.id, selCtx?.accountId ?? ''),
      ...(selCtx?.accountId === undefined ? {} : { accountId: selCtx.accountId }),
    }),
  })
  const autoclaw = new AutoclawAuth(ctx)
  const autoclawAdapter = registerAutoclawLlm(ctx, {
    resolveCredential: createCredentialResolver<AutoclawCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(AUTOCLAW.id, id) } },
      {
        product: AUTOCLAW,
        // ⚠️ 2026-10-21：改用上面共用的 `resolveAutoclawCredentialByRef`
        //    （原先这里是一份内联的逐字重复实现，两站各一份）。
        readCredential: resolveAutoclawCredentialByRef,
        fallback: { kind: 'ref', refName: AUTOCLAW.defaultCredentialRef },
        /**
         * ⚠️ **必须接 `balance`**（2026-10-21，用户要求「补锁定开关」）。
         *
         * registry 里登记 `permanentLock: true` 只让**按钮渲染**、RPC 放行；
         * 真正的拦截在 `credential-resolver.ts` 读
         * `pool.permanentLocked(providerId)` ⇒ 传给 `pickBuddyAccount`
         * 的 `allowPermanent`。**没有本段就是假开关**：按钮在、点了不拦。
         *
         * ⚠️ `reportPickedAccount: true` 是**必须的**（与 qoder / minimax 同因）：
         * 本家的旧闭包是**纯池选号**、账本**一直在回报**（见下面
         * `reportAccount` 那行）。接上 `balance` 后「分档选中」那一支若不回报
         * ⇒ token 用量记不到本渠道上（静默）。
         */
        balance: {
          kind: 'buddy',
          selector: autoclawBalanceSelector,
          // ⚠️ 本家独有文案（池名是「钱包流水批次」而不是 buddy 的「资源包」）。
          lockedError: autoclawLockedError('AutoClaw', 'autoclaw'),
          // ⚠️⚠️ 本家**曾**标过 `isFree: true`，那是**错的**（2026-10-21 二轮审计订正）：
          //   初版把「远端目录里没有它、但直接调用能用」误当成「不扣费」，而真机
          //   实测它**每次都扣积分**（`docs/autoclaw-models.md:25`）。现有 4 个模型
          //   全是 `isFree: false` ⇒ 本家确实没有模型级免费，显式表态即可。
          isFreeModel: NO_FREE_MODEL,
          reportPickedAccount: true,
        },
        // ⚠️ **必须接**（与 accio 同因）：本工厂的兜底是**固定 ref**
        //    （`AUTOCLAW_ACCESS_TOKEN`），而 Jet Hub 登录只写
        //    `AUTOCLAW_ACCOUNT_XXX` ⇒ 池被筛空时它会退到那个**从不被写入**的
        //    ref，报出误导性的「请先登录」（issue IKJOZ9 的形态）。
        //    ⚠️ 今天它是**恒不命中的死代码**（`autoclaw-adapter.ts` 不写
        //    `modelRateLimits` —— `provider-runtime-wiring.spec.ts` 的
        //    `WRITE_SITE_FILES` 把这一点登记为空并**验证**了「确实没有写点」）。
        //    保留它是有意的：判据是「兜底形态是否会让池被筛空时报错」，
        //    而不是「今天有没有标记」。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    product: AUTOCLAW,
    fetchFor: (accountId) => getChannelFetcher(AUTOCLAW.id, accountId),
    // ⚠️⚠️ **必须接 `readImage`**（2026-10-17 审计 P0 修复）。
    //    `zai_auto-fast` 的 `supportsImage: true` 有实测依据
    //    （`docs/autoclaw-models.md:42`：AutoClaw 体系内唯一支持图文多模态
    //    的通道），`resolveModel` 已据此向宿主声明 `['text','image']`
    //    ⇒ 宿主**不投影**图片、**原样**下发（`dsh-llm/lib/index.js:2311`）。
    //    ⚠️ **漏了它这条路径恒抛 `UNSUPPORTED_CONTENT`**：声明支持图片却
    //    必然失败，正是「声明即承诺」被破坏的形态（与 modelscope / opencode
    //    同约定：不传 `readImage` 时带图请求抛 `UNSUPPORTED_CONTENT`，而不是
    //    静默丢图让用户以为模型看到了图）。
    //    ⚠️ 刻意**不接** `readImageRequest` 缩放桥接：智谱侧对单图字节上限
    //    无实测依据，编一个预算是凭空造数字（同 modelscope 的取舍）。
    readImage: makeReadImage(ctx),
    // ⚠️⚠️ **2026-10-23 迁移：黑名单与「关闭供应商」已由共享骨架从账号池读走**
    //
    // 本家此前**手写** `listModels`，故需要分别传 `disabledModels` / `providerClosed`
    // 两个回调（2026-10-20 那次就是靠这两行兜住的）。用户定稿「实体 provider 一律走
    // 共享骨架」后，那两个字段**已删除** —— 现在唯一入口是本行传进去的池。
    // ⚠️ **不要把它们加回来**：那会重现「同一语义两套判据」（本仓库红线）。
    accountPool: pool,
    /**
     * ⚠️⚠️ **2026-10-25 补：401 按需续期这条腿此前完全缺失**（真实缺陷）。
     *
     * ## 缺陷与证据
     *
     * `autoclaw-adapter.ts:636` 的 401 重试判据是
     * `if (!response.ok && (401 || 403) && this.options.refresh)` ——
     * **没有本回调时整段不执行**（既不续期、也不重发）。
     * 而本实例（与国际版）自 `6da5505`（AutoClaw 首次接入）起**从未传过它**
     * （`git log -S"autoclawAdapter"` 只命中那一个提交）。
     *
     * ⇒ 401 直接落到 `isAutoclawAuthError` 命中 `'invalid token'` ⇒ 归 `AUTH`
     *   ⇒ 而 `AUTH` 会被 DSH 客户端**换成固定文案「API 密钥无效」并丢掉原文**
     *   （本仓库自记：`autoclaw.ts:555-556` / `docs/agent-notes/client-ui.md`）。
     *   这正是用户报「模型经常报错 API 密钥无效」的**直接来源**。
     *
     * ## 为什么「经常」（触发窗口）
     *
     * 定时 `refreshAll`（注册表派生，覆盖本家）本身是工作的 —— 实测凭据
     * AT 的 `iat` 已刷新、RT 还剩 24.5 天，说明续期成功过。但定时器有 **30 分钟
     * 粒度**：AT 过期到下一轮成功续期之间存在窗口（宿主关闭/重启、某一轮失败
     * 都会拉长它），窗口内任何请求都 401 且**无按需自愈** ⇒ 每次过期边界附近
     * 都可能撞上。补上本回调后，401 会先续期再原样重发一次，请求级自愈。
     *
     * ## 形态（⚠️ 2026-10-27 审计修：**不再自己问池要号**）
     *
     * 修前是 `pool.getAvailableAccount(AUTOCLAW.id, '')` —— 续到的号与请求实际
     * 用的号**不是同一个**，而这是本 PR **目标没达成**的直接原因：
     *
     * | 判据 | 请求用的号（`createCredentialResolver` + `balance` 分档） | 修前的续期号 |
     * |---|---|---|
     * | 排序 | 按到期档位（`pickBuddyAccount`） | 用户手动序第一个 |
     * | 限流过滤 | 按真 `modelId` | 传 `''` ⇒ **整体短路** |
     *
     * 实测（真跑 `createCredentialResolver` + 复刻池逻辑）：分档选中 B 号，
     * 而 `getAvailableAccount` 返回 A 号 ⇒ 续 A、重发仍用 B 的旧 token ⇒
     * 401 原样复现，A 被白轮换一把 RT。端到端三次请求 `["AUTH","AUTH","AUTH"]`。
     *
     * ⇒ 现在用适配器传进来的 `used`（**本次实际发请求的那份凭据**）：
     *   ① 按 `access_token` 反查它在池里的条目（与适配器自己的记账判据同源）；
     *   ② 续它、并**把新凭据返回给适配器重发**（不再 `resolveCredential` 重选号）。
     *
     * ⚠️ 反查不到（单凭据路径 / 池里没有这个 token）⇒ 退默认单凭据 ref。
     * ⚠️ 仍传 `pool + entry.id`，否则新 `expiresAt` 写不回池（issue !IKIRTT）。
     */
    refresh: async (used) => {
      const token = used?.access_token ?? ''
      // ⚠️ 反查的第二参是**凭据内容**（access_token）而不是 ref 名 ——
      //    传 ref 名会恒匹配失败且**静默**（本仓库已复发多次）。
      const accountId = token.length > 0
        ? await pool.findAccountIdByCredential(AUTOCLAW.id, token).catch(() => '')
        : ''
      const entry = accountId.length > 0
        ? (await pool.listAccounts(AUTOCLAW.id)).find((item) => item.id === accountId)
        : undefined
      if (entry !== undefined) {
        return await autoclaw.renewCredentialForRef(entry.credentialRef, pool, entry.id)
      }
      /**
       * ⚠️⚠️ **反查失败必须当场留痕**（2026-10-27 第二轮审计打穿的 P0，两位审计员独立命中）。
       *
       * ## 为什么诊断要写在这里而不是下面那条「退默认 ref」的分支
       *
       * 修前把 warn 放在 `renewCredentialForRef(defaultCredentialRef)` 返回
       * `undefined` 之后 —— 但那条分支**几乎不可达**：该 ref 全仓无写入点，
       * 而 `renewCredentialForRef` 在「凭据未配置」时是**抛错**（不是返回
       * `undefined`）⇒ 真正发生的是「抛错被适配器的 `catch` 静默吃掉」，
       * 那条精心写好的 warn **一次都不会执行**（实测确认）。
       *
       * ⇒ 现在把诊断**前移到反查失败当场**：无论后续走哪条分支（抛错 / 空转 /
       *   退默认 ref），日志里都已经有「为什么找不到可续期的账号」。
       *
       * ⚠️ 这条路径**可达**：`pool.findAccountIdByCredential` 会 `continue` 掉
       *   `!entry.enabled` 的条目 ⇒ 请求用的账号若在 grant 期间被停用，
       *   反查返回 `''` 就落到这里。
       */
      if (token.length > 0) {
        ctx.logger.warn(
          '[autoclaw] 401 后按 access_token 反查不到账号：'
          + '池里没有一把匹配的凭据（可能该账号已被删除，或已停用 ⇒ 反查跳过 enabled:false）'
          + ' ⇒ 本次只能退默认单凭据 ref（它通常未配置，即本次不重发，按首次 401 报错）',
        )
      }
      /**
       * 池里没有这个 token（单凭据路径 / 账号被删）⇒ 退默认单凭据 ref。
       *
       * ⚠️ **不能抛错**（第二轮审计打穿的 P0）：适配器那一侧的 401 重发是
       * `try { … } catch { /* 忽略重试失败 *\/ }` —— 抛出去的异常被**静默吃掉**。
       * 现在只记日志 + 让 `renewCredentialForRef` 自己决定抛或返回；
       * 适配器那侧的 `catch` 也已补 warn，两处合起来保证**不再静默**。
       */
      return await autoclaw.renewCredentialForRef(AUTOCLAW.defaultCredentialRef).catch((error: unknown) => {
        ctx.logger.warn(
          '[autoclaw] 401 后无可续期的账号（默认单凭据 ref 未配置或不可用）：'
          + `${error instanceof Error ? error.message : String(error)} ⇒ 本次不重发，按首次 401 报错`,
        )
        return undefined
      })
    },
  })

  // ===== AutoClaw 国际版（autoclawintl）=====
  //
  // 与国内版是**同一套协议实现**的第二个实例（差异全在 `AUTOCLAW_INTL` 配置里：
  // 基址 `autoglm-api.autoglm.ai` / 凭据 ref 前缀 `AUTOCLAWINTL_`）。
  // 刻意**不复制**任何 `src/autoclaw*.ts` 实现文件 —— 协议同源，复制会让同类
  // 缺陷（净额批次、临期分档、签到判据）修两遍（与 `minimaxintl` 同纪律）。
  //
  // ⚠️⚠️ **为什么是独立 provider**（三条判据全中，见 `autoclaw-product.ts`
  //    `AutoclawProduct` 的注释表）：
  //    ① 账号体系不互通（国内手机号 `7c54a9ac…` / 国际邮箱 `2c99dc99…`）；
  //    ② API 主机不同；
  //    ③ **登录方式不同**（国内短信验证码 / 国际 Z.ai OAuth）。
  //
  //    实测佐证：拿国内签发的 token 打国际基址，`wallets` / `user-profile`
  //    一律 `410000 用户未登录`、推理 `401 Invalid token` ⇒ 用户体系物理隔离。
  //
  // ⚠️ **登录**：Z.ai OAuth **已于 2026-11-02 接入**（接入前本渠道只能手工注入 token）。
  //    实现形态是**本地 flow 页里的授权链接 + `/auth/callback-zai` 回调**
  //    （见 `AUTOCLAW_INTL` 的注释与 `src/autoclaw-oauth.ts`），
  //    ⚠️ **不是** `login.startOAuth` 分支 —— 原先这里预告的形态是错的。
  const autoclawIntl = new AutoclawAuth(ctx, { product: AUTOCLAW_INTL })
  const autoclawIntlAdapter = registerAutoclawLlm(ctx, {
    resolveCredential: createCredentialResolver<AutoclawCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(AUTOCLAW_INTL.id, id) } },
      {
        product: AUTOCLAW_INTL,
        // ⚠️ 与国内版共用同一个解析器（两站凭据形状逐字相同）。
        readCredential: resolveAutoclawCredentialByRef,
        fallback: { kind: 'ref', refName: AUTOCLAW_INTL.defaultCredentialRef },
        // ⚠️ **必须接 `balance`**（与国内版同因同日，见那一段的长注释）。
        //    ⚠️ `selector` 必须是**国际站自己**那个实例（缓存不跨站共用）；
        //    `displayName` **必须**逐站区分（两站账号不互通，用户要知道去哪个面板解锁）。
        balance: {
          kind: 'buddy',
          selector: autoclawIntlBalanceSelector,
          lockedError: autoclawLockedError('AutoClaw (国际版)', 'autoclawintl'),
          // ⚠️ 同国内版：本家无模型级免费（`isFree` 全为 false，见那处说明）。
          isFreeModel: NO_FREE_MODEL,
          reportPickedAccount: true,
        },
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    // ⚠️ provider 实参必须是 AUTOCLAW_INTL：写死 AUTOCLAW 会让国际站永远
    //    查不到自己的账号（本插件在 workbuddy 上踩过同类坑）。
    product: AUTOCLAW_INTL,
    fetchFor: (accountId) => getChannelFetcher(AUTOCLAW_INTL.id, accountId),
    readImage: makeReadImage(ctx),
    // ⚠️⚠️ 同国内版（2026-10-23 迁移）：黑名单与关闭意图由共享骨架从账号池读。
    //    两个站点**各一条** `accountPool`，漏一处即该站静默失效（本仓库的既有纪律）。
    accountPool: pool,
    /**
     * ⚠️⚠️ **2026-10-25 补：401 按需续期这条腿此前完全缺失**（与国内版同因同源）。
     *
     * 证据与形态**逐字同国内版那条**（见上）：`autoclaw-adapter.ts` 的 401
     * 重试判据带 `&& this.options.refresh`，而两个实例自 `6da5505` 起都没传它
     * ⇒ 401 不续期不重发 ⇒ 归 `AUTH` ⇒ 客户端换成「API 密钥无效」。
     * 两个站点**各补一条**（本仓库既有纪律：双站点每处都要到位）。
     *
     * ⚠️ 形态与国内版**逐字同构**（含「按 `used.access_token` 反查」与
     * 「返回新凭据供重发」）：两站的选号规则差异（都接了 `balance` 分档）
     * 完全一样，照抄国内版才是同一条纪律；各写一套必然漂移。
     */
    refresh: async (used) => {
      const token = used?.access_token ?? ''
      const accountId = token.length > 0
        ? await pool.findAccountIdByCredential(AUTOCLAW_INTL.id, token).catch(() => '')
        : ''
      const entry = accountId.length > 0
        ? (await pool.listAccounts(AUTOCLAW_INTL.id)).find((item) => item.id === accountId)
        : undefined
      if (entry !== undefined) {
        return await autoclawIntl.renewCredentialForRef(entry.credentialRef, pool, entry.id)
      }
      // ⚠️ 同国内版：**诊断前移到反查失败当场**（那条「退默认 ref 后看返回值」
      //    的分支几乎不可达 —— `renewCredentialForRef` 在未配置时是抛错不是返回
      //    `undefined`，故旧写法里那段 warn 一次都不会执行，实测确认）。
      if (token.length > 0) {
        ctx.logger.warn(
          '[autoclawintl] 401 后按 access_token 反查不到账号：'
          + '池里没有一把匹配的凭据（可能该账号已被删除，或已停用 ⇒ 反查跳过 enabled:false）'
          + ' ⇒ 本次只能退默认单凭据 ref（它通常未配置，即本次不重发，按首次 401 报错）',
        )
      }
      // ⚠️ 同国内版：**不得抛错**（抛出去会被适配器的 catch 静默吃掉 ⇒
      //    「一次上游都不发 + 日志零字」）。只记日志并返回 undefined。
      return await autoclawIntl.renewCredentialForRef(AUTOCLAW_INTL.defaultCredentialRef).catch((error: unknown) => {
        ctx.logger.warn(
          '[autoclawintl] 401 后无可续期的账号（默认单凭据 ref 未配置或不可用）：'
          + `${error instanceof Error ? error.message : String(error)} ⇒ 本次不重发，按首次 401 报错`,
        )
        return undefined
      })
    },
  })

  const accio = new AccioAuth(ctx)
  const accioAdapter = registerAccioLlm(ctx, {
    // ⚠️ **不传 `credentialRef`**：`AccioAdapterOptions` 里没有这一项 —— 该适配器
    // 从不直接读凭据 ref（`resolveCredential` 已把池选号与单凭据兜底都包住），
    // 与 trae / gemini 那几家「适配器自己读 ref」的形态不同。多传会被 tsc 拒。
    // provider 实参用 ACCIO 而非字面量（同 minimax / gemini 的既有约定：
    // 写死字面量在改名 / 多产品场景下会静默查不到账号）。
    // ⚠️ `modelId` 透传：否则模型级限流标记被忽略（见 buddy 处说明）。
    resolveCredential: createCredentialResolver<AccioCredential>(
      { pool, subagentParentForSession: resolveSubagentParent, reportAccount: (id) => { if (id !== undefined) reportLedgerAccount(ACCIO.id, id) } },
      {
        product: ACCIO,
        // ⚠️ 与 raccoon / minimax / gemini 同款：兜底是**裸 `JSON.parse`**（历史形态，
        //    逐字保留，不在此处加形状校验 —— 那会是行为变更）。
        //    `getAvailableAccount` 的凭据类型是历史遗留的联合类型，与
        //    `AccioCredential` 无充分重叠，故经 `unknown` 转换；运行时安全性由
        //    provider 过滤保证（查询用 `ACCIO.id`，取到的必是 accio 凭据）。
        readCredential: async (refName) => {
          const resolved = await ctx.credentials.resolve(credentialRef(refName))
          if (!resolved) return undefined
          try {
            return JSON.parse(resolved.value) as unknown as AccioCredential
          } catch {
            return undefined
          }
        },
        fallback: { kind: 'ref', refName: ACCIO.defaultCredentialRef },
        // ⚠️ **必须接**：本工厂的兜底是**固定 ref**（`ACCIO_ACCESS_TOKEN`），而
        //    Jet Hub 登录只写 `ACCIO_ACCOUNT_XXX` ⇒ 池被筛空时它会退到那个
        //    **从不被写入**的 ref，报出误导性的「请先登录」（issue IKJOZ9 的形态，
        //    本仓库 12 家同型缺陷）。
        //    ⚠️ 与 zcode 的差别正在这里：zcode 的兜底是 `kind: 'custom'`（会**再读
        //    一次账号池**），故它不会误报、**刻意不接**；accio 的兜底是固定 ref。
        //    ⚠️ 今天它是**恒不命中的死代码**（`accio-adapter.ts` 不写
        //    `modelRateLimits`，池永远不会因模型级限流把 accio 账号筛空 ——
        //    `provider-runtime-wiring.spec.ts` 的 `WRITE_SITE_FILES` 把这一点
        //    登记为空并**验证**了「确实没有写点」）。**保留它是有意的**：
        //    判据是「兜底形态是否会让池被筛空时报错」，而不是「今天有没有标记」——
        //    将来给 accio 接上请求级换号 + 冷却（如 minimax 在 IKJW32 那样）时，
        //    这层守卫已经在位，不会静默退化成「请先登录」。
        throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      },
    ),
    refresh: async () => {
      // ⚠️ **必须刷新「解析凭据时所用的那一个」账号**，而不是默认单凭据 ref ——
      // 否则续期的是另一份凭据，用户会看到「刚登录好却一直认证失败」。
      // ⚠️ **必须传 pool + entry.id**：续期成功后要把新的 `expiresAt` 写回账号池，
      //    否则 UI 一直显示「已过期」而实际能正常发消息（issue !IKIRTT 的形态）。
      // ⚠️ 池里没有账号时退到默认单凭据 ref：`AccioAuth` **没有** 无参 `refresh()`
      //    （与 buddy / trae 那几家不同），它的续期入口一律是
      //    `refreshAccountCredential(refName, …)`。
      const available = await pool.getAvailableAccount(ACCIO.id, '')
      if (available) {
        await accio.refreshAccountCredential(
          available.entry.credentialRef, pool, available.entry.id,
        )
      } else {
        await accio.refreshAccountCredential(ACCIO.defaultCredentialRef)
      }
    },
    // 远端模型目录：`POST /api/llm/config/v2`（token 在 body）。
    // 失败或未登录一律返回空数组，由适配器回退 `ACCIO.fallbackModels`。
    fetchRemoteModels: () => accio.fetchModels(pool),
    accountPool: pool,
    product: ACCIO,
    // ⚠️ **图片通路已接通**（issue IKLR7V，2026-10-14 真机实测）：
    //    上游原生收图（Gemini 风格的 `parts[].inline_data`），且 `multimodal: true`
    //    的模型四色全对、`multimodal: false` 的模型**静默忽略图片**（含一家会幻觉）。
    //    故这里接上字节桥接，`inputModalities` 按**逐模型**的 `supportsImage` 如实声明。
    //    ⚠️ 泛型参数（`AccioCredential`）与上面 `resolveCredential` 一致。
    readImage: makeReadImage(ctx),
    readImageRequest: makeReadImageRequest(ctx),
  })

  // ===== AStudio（讯飞 AstronStudio，云端直连上游 MAAS）=====
  //
  // 形态与 OfficeAce / Accio 同类：进程内 LlmAdapter 直发远端，无子进程、无端口。
  // 独有语义：**没有 OAuth 授权页**，凭据来自本机 AStudio 客户端的明文会话文件；
  // Jet Hub 的 account.create 因此走 importLocalSession（见 jet-hub-rpc.ts）。
  //
  // 服务名由 AstudioAuth 依 product.id 派生（astudioAuth）并在构造时自注册，
  // 故这里**不需要**再 ctx.provide('astudioAuth' / 'astudioLlm')。
  // 不注册斜杠命令：入口在 Jet Hub 的 AStudio 面板。
  const astudio = new AstudioAuth(ctx)
  // ===== 腾讯 Marvis（2026-11-09）=====
  //
  // 形态：OpenAI 兼容（`/v1/chat/completions`）+ OAuth 授权码（QQ / 微信）。
  // 目录对齐 magpie 插件的 11 个文本模型（见 `src/marvis-product.ts`；
  // 上游无目录端点 ⇒ 静态兜底）。
  //
  // ⚠️ 与 modelscope / qiniu 的槽制同形：`slots()` 由**接线层**解析，适配器
  //    不直接读凭据库。区别只在槽里装的是 `MarvisCredential`（要放进请求头
  //    与 `Marvis-Ext` 指纹串），而不是裸 API Key。
  //
  // ⚠️ **不要**给模型网关加 UAL 签名头（`Ual-Access-Signature` 等）：
  //    实测加了会 403 → 被归一成 401「登录态过期」。签名只属于 `/v3/*` 业务
  //    接口，见 `src/marvis.ts` 的 `businessHeaders` 注释。
  const marvisAuth = new MarvisAuth(ctx)
  const marvisAdapter = registerMarvisLlm(ctx, {
    // 单凭据回退 ref：池里没有 marvis 账号时用它（与其余 provider 同约定）。
    credentialRef: credentialRef(MARVIS.defaultCredentialRef),
    slots: async (modelId?: string, sessionId?: string): Promise<readonly MarvisSlot[]> => {
      const entries = await pool.listAccounts(MARVIS.id)
      const usable = await Promise.all(entries.map(async (entry) => {
        // 与其余 provider 同款：停用账号不参与自动选号。
        if (!entry.enabled) return undefined
        // ⚠️ 模型级限流标记：`modelId` 缺省时**不查**（目录路径刻意不传，
        //    传了会让被限流的账号把整个目录拖空）。
        if (modelId !== undefined && modelId.length > 0) {
          const resetAt = entry.modelRateLimits?.[modelId]
          if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
        }
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        const credential = parseMarvisCredential(resolved.value)
        if (credential === undefined) return undefined
        return { id: entry.id, credential }
      }))
      const slots = usable.filter((slot): slot is MarvisSlot => slot !== undefined)
      // 会话亲和 + 溢出分散（2026-11-17 用户报障「十个号不会自动切换」：
      // 改前这 11 个号里**永远只有池序第一个**在干活，其余是纯备份）。
      //
      // 语义与 zcode 的 `accountSelection: 'session-balance'` 同源（同一份
      // `rankAccountsBySessionWithOverflow`），但**接线方式不同**：marvis 是槽制，
      // 适配器要「按序换号重发」⇒ 需要**完整有序序列**而不是「取第一个」，所以
      // 走 `pool.orderAccountsForSession` 只重排、不取凭据。
      //
      // ⚠️ 不能改走 `createCredentialResolver({ accountSelection: 'session-balance' })`：
      //    `tests/unit/session-balance-wiring.spec.ts` 有硬守卫「accountSelection
      //    装配点全局唯一且在 ZCODE 配置块内」。
      // ⚠️ 面板开关关 ⇒ **原样返回池序**（= 改造前逐字节同路径），这是开关文案
      //    「关闭后回到「手动顺序优先」的选号方式」的实现依据。
      // ⚠️ 无 sessionId（本地 OpenAI 网关进来的请求不设它，见
      //    `src/openai-gateway/messages.ts` 的 `toGenerateOptions`）⇒ 同样原样返回，
      //    不在这里洗牌：槽制的「第一个」会被当作稳定性保证，随机化留给调用方。
      // ⚠️ 判定已抽到 `src/marvis-slots.ts` 的 `orderMarvisSlots`（PR #190 双审计
      //    返工）：原先是这里的内联 `if`，而它的守卫**全是源码文本断言** ——
      //    审计实测 `if (false && …)` / 丢弃返回值 / 反向读三种真实失效全绿。
      //    搬进纯函数后三种都会落到行为级用例上（`marvis-slot-ordering.spec.ts`）。
      // ⚠️ **网关流量不会分散**：无 `sessionId` ⇒ 原样返回，见模块头的已知限制。
      return orderMarvisSlots(pool, slots, sessionId)
    },
    accountPool: pool,
    product: MARVIS,
    // 限流标记的**写入端**（缺了它 `slots()` 里的读端是死代码，适配器里的
    // `markLimited?.()` 也恒为 no-op ⇒ 429 之后永远重打同一个号）。
    markLimited: async (slotId, modelId, resetAtMs) => {
      await pool.updateModelRateLimit(slotId, modelId, resetAtMs)
    },
    // ⚠️ 换号/风控/上游故障时适配器会 `warn?.(...)`（2026-11-09 评审 I5）：
    //    不传这一格时，生产里每次「换下一个账号」都**零日志** —— 用户报障
    //    「偶发失败」时无法判断是哪个号被换掉了、为什么。本仓其余 13 处同款。
    warn: (message) => ctx.logger?.warn?.(message),
    readImage: makeReadImage(ctx),
  })
  // 超级麦吉（Magicrew 国内站，2026-10-29）。MagicrewAuth 构造时自 provide（服务名 magicrewAuth）。
  const magicrewAuth = new MagicrewAuth(ctx)
  /**
   * **MagiCrew 国际站**（`magicrewintl`，2026-11-01 用户要求）。
   *
   * ⚠️ 服务名由 `MagicrewAuth` 构造里 `super(ctx, `${product.id}Auth`)` **自动派生**
   *    为 `magicrewintlAuth` ⇒ 这里**不需要**再 `ctx.provide`。
   * ⚠️ 两站是同一个 Go 服务的两个**数据面**（账号体系物理隔离）⇒ 必须是两个实例：
   *    共用一个实例会让 `states` 按 ref 串号、`currentCredential()` 互相覆盖。
   */
  const magicrewIntlAuth = new MagicrewAuth(ctx, {
    product: MAGICREW_INTL,
    fetchFor: (id) => getChannelFetcher(MAGICREW_INTL.id, id),
  })
  /**
   * 两站共用的**读图桥接**（`ctx.attachments.readImage` → 适配器的
   * `{data, mediaType}`）。
   *
   * ⚠️ 必须**惰性** `ctx.get('attachments')`，不能写 `ctx.attachments` ——
   *    后者是 cordis 的 inject 服务，在同步代码里直接访问会抛
   *    `cannot get property "…" without inject` 并**打断整个 `apply()`**
   *    （实测：在 `ctx.provide('accountPool', …)` 之后被打断，minimax 的
   *    巡检定时器读不到它 ⇒ `wiring-lifecycle-guards.spec.ts` 两条红）。
   *    惰性取时缺服务返回 `undefined` ⇒ 适配器抛 `INVALID_REQUEST`（可见失败，
   *    不是静默降级：静默降级会让模型「看不到图却以为看到了」，那是幻觉源）。
   */
  const magicrewReadImage = async (attachment: unknown) => {
    const attachments = ctx.get('attachments') as
      | { readImage?: (a: unknown) => Promise<{ ref: { mediaType: string }, data: Uint8Array }> }
      | undefined
    if (attachments?.readImage === undefined) return undefined
    const stored = await attachments.readImage(attachment)
    if (stored === undefined) return undefined
    // 形状转换：宿主给 `{ ref, data }`，适配器要 `{ data, mediaType }`（拼 data URL 用）。
    return { data: stored.data, mediaType: stored.ref.mediaType }
  }
  /**
   * 适配器**必须**拿到 `resolveCredential` 与 `fetchRemoteModels`：
   * 缺前者 ⇒ 每条请求抛 `AUTH`「账号未登录」（已登录用户也看到，且 AUTH 吞文案）；
   * 缺后者 ⇒ 目录只剩静态兜底（静默退化，用户看到的是过期 ctx/档位）。
   */
  /**
   * ⚠️⚠️ **必须走 `createCredentialResolver(pool)`**（2026-10-29 最终审查 K2）。
   *
   * 直接传 `() => magicrewAuth.currentCredential()` 会落到**固定默认 ref**
   * （`MAGICREW_ACCESS_TOKEN`），而全仓**没有任何代码写那个 ref** ——
   * 池里真正存的是 `MAGICREW_ACCOUNT_*`，适配器**永远读不到**：
   *   ① 多账号不可用；② `mgw_` key 仅 **2 小时**，到期后 `refreshAll` 在池里
   *   找不到账号 ⇒ **不自愈** ⇒ 此后每条请求 `AUTH`（token无效）直到手工换凭据。
   *
   * 走 resolver 还白拿**请求级换号**与**限流排除**（其余 23 家同款）。
   */
  /**
   * Magicrew 国内站的**余额分档选号器**（2026-11-01 用户要求「加锁定 / 解锁永久积分」）。
   *
   * ## 为什么复用 `BuddyBalanceSelector` 而不是新写一个
   *
   * 分档判据只读通用的 `packages[].{ active, remaining, deductionEndTime }`，
   * 而 `fetchMagicrewBalance` 返回的**就是** `CreditBalance` —— 天生满足它要的形状。
   * 本仓库对这类「同族判定」既有明确裁定：**优先扩 `buddy-balance-rank.ts`，
   * 不要再开第三份**（见该文件头部）。TRAE / LobsterAI / Qoder / AStudio / MiniMax /
   * AutoClaw 六家走的就是这条复用路线，magicrew 只是第七家。
   *
   * ⚠️ **非 buddy product 时 `fetchBalance` 是编译期必填的**（`FetchBalanceRule`）：
   *    漏传 `tsc` 会报错。这是刻意的 —— 缺省实现会拿 `TraeProduct` 那类没有
   *    `endpoint` 的 `product` 拼出 `undefined/...` 的畸形 URL，症状是
   *    「余额恒查不到 ⇒ 锁定时永远报无法确认」且**零日志**。
   * ⚠️ **第三参 `ctx`（出口代理）本家不需要**：magicrew 两站都不按出口 IP 分流，
   *    故只写两参。若将来接入按账号代理，必须同时补这里与
   *    `BuddySelectionDeps.fetchFor`，否则只有 `fetchBalance` 那条腿有出口。
   * ⚠️ **`?? null` 是契约差异**：`fetchMagicrewBalance` 用 `undefined` 表达「读不到」，
   *    而选号器契约是 `null`（两者同义，但 `undefined` 会被当成「没实现」）。
   */
  const magicrewBalanceSelector = new BuddyBalanceSelector<MagicrewProduct, MagicrewCredential>({
    product: MAGICREW,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: (refName) => magicrewAuth.currentCredential(refName),
    fetchBalance: async (credential, product) => await fetchMagicrewBalance({
      jwt: credential.jwt,
      organizationCode: credential.organizationCode,
      product,
    }) ?? null,
    /**
     * ⚠️⚠️ **详细变体必接**（2026-11-04 真机报障）：只接 `fetchBalance` 时，
     * 锁定永久积分的那句报错拿到的是 `null` ⇒ 说成「余额查询失败（凭据失效或
     * 响应异常）」，把用户引去重登一个本来没问题的号。真机取证：本机代理全局
     * 模式把流量送出国境，上游火山 WAF 回 **HTTP 403**（国际站 405），九个账号
     * 全中 —— 与凭据、组织码都无关。
     * ⇒ 详细变体把「HTTP 403 / 网络异常 / 上游业务码」原样带进报错。
     * 同款教训见 `src/index.ts:76` 那段长注释（Qoder `!136` 的回归）。
     *
     * ⚠️ 接口注释里「两个变体必须同时收 `ctx`」那条规则对本家不适用：
     *    这两站都不按出口 IP 分流，故两参写法与上面的 `fetchBalance` 一致。
     */
    fetchBalanceDetailed: async (credential, product) => await fetchMagicrewBalanceDetailed({
      jwt: credential.jwt,
      organizationCode: credential.organizationCode,
      product,
    }),
  })
  const magicrewResolver = createCredentialResolver<MagicrewCredential>(
    { pool: pool as never, subagentParentForSession: resolveSubagentParent },
    {
      product: MAGICREW,
      // 按 ref 读 ⇒ 池里的 `MAGICREW_ACCOUNT_*` 与手工塞的默认 ref 都能读。
      readCredential: (refName) => magicrewAuth.currentCredential(refName),
      // 兜底固定 ref（手工塞凭据 / 迁移场景，与其余 11 家同款）。
      fallback: { kind: 'ref', refName: MAGICREW.defaultCredentialRef },
      /**
       * ⚠️ **必须传**（2026-10-29 最终审查 I5 连带）：不传时「全部账号被该模型限流」
       *    会降级成**误导性的「未登录」**（`MISSING_CREDENTIAL`），用户会去重登一个
       *    本来没问题的号（issue IKKHL5 的同型症状）。`ratelimit-locked-misreport`
       *    的「走了工厂却没接限流判定」那条守卫会直接点名 magicrew。
       */
      throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      /**
       * ## `balance` —— 锁定永久积分的**唯一执行路径**（2026-11-01）
       *
       * ⚠️⚠️ **没有这一段就是「假开关」**：`provider-registry.ts` 的
       * `permanentLock: true` 只让面板渲染出按钮、让 `credits.permanentLock`
       * RPC 接受写入，**没有任何代码去执行那张锁定表** —— 用户点了锁定，
       * 凭据照旧烧永久积分，且**没有任何用例会红**（officeace 的原始缺陷，
       * 见 Gitee IKLTHB 与 `permanent-lock-execution.spec.ts` 的文件头）。
       *
       * `kind: 'buddy'` 的含义是「沿用 `pickBuddyAccount` 的编排」：
       * `credential-resolver.ts` 读 `pool.permanentLocked(providerId)` ⇒
       * 传 `allowPermanent` ⇒ 只剩永久桶时 `select()` 返回不可用 ⇒
       * 落到本行的 `lockedError` 报错（**绝不**回落 `getAvailableAccount`）。
       *
       * ⚠️ **`isFreeModel: NO_FREE_MODEL` 是刻意的保守取舍**：免费模型
       *    （`input_points === 0`）本不该受锁定约束，但本家的免费判定在**适配器**
       *    内部（远端计费表 `magicrewIsFree(wirePoints)`），没有可注入的
       *    「modelId → 是否免费」查询点。宁可让免费模型也走一次余额分档
       *    （代价：一次余额请求；锁定 + 只剩永久时会被误拦），也不在这里
       *    猜一个判据 —— 猜错的代价是免费模型静默绕开锁定、真烧掉永久积分。
       *    将来适配器若暴露倍率查询，这里应改成真实判据（与 buddy 系同款）。
       */
      balance: {
        kind: 'buddy',
        selector: magicrewBalanceSelector,
        lockedError: magicrewLockedError('超级麦吉', 'magicrew'),
        isFreeModel: NO_FREE_MODEL,
        /**
         * ⚠️⚠️ **本家是本开关唯一的开启者**（2026-11-04 真机报障「模型都选不了了」）。
         *
         * 本家的余额接口会被上游网关**整片拒绝**（真机国内站 HTTP 403 空 body、
         * 国际站 405 + WAF 页，九个账号无一幸免，官方 magpie 同时刻也 403/405）。
         * 此时锁定态下每个账号都落到 `unknown` ⇒ 抛 `lockedError` ⇒ **整个 provider
         * 的模型列表被清空**，模型选择器里只剩一大段错误文案，用户一个模型都选不了。
         *
         * 开这个开关的含义：**查不到余额时放宽一次**（允许消耗永久积分），
         * 余额查得到时锁定语义逐字不变。取舍是「可能消耗**永久**积分」换「渠道可用」——
         * 不降级的代价是「完全用不了」，明显更坏。
         *
         * ⚠️⚠️ 风险是「永久」不是「临期」（2026-11-05 三审回归面 P2-1）：`expiring > 0`
         * 的账号在锁定态本就可用、永远进不了降级分支；能进分支的只有 `expiring = 0`
         * 的账号。故 `BuddyBalanceSelector.select` 额外加了 `definitive` 守卫 ——
         * 池里存在「余额查得到且只剩永久」的账号时报 `exhausted`，不再降级。
         */
        degradeLockedWhenUnknown: true,
      },
    },
  )
  const magicrewService = new MagicrewService({
    /**
     * ⚠️ **必须显式传**（2026-11-01 三审 D5）：`src/magicrew.ts` 的构造器有
     * `?? MAGICREW` 缺省，省略在这里**行为正确但形态不对称** —— 后人照着国内站
     * 抄去接第三个站点时会**静默打回国内基址**（与 `src/provider-expiry.ts`
     * 「漏传 product ⇒ 恒 UNUSABLE ⇒ 聚合候选静默消失」是同型风险）。
     */
    product: MAGICREW,
    // ⚠️ 必填：`login()` 的实现在 auth 层（`account.create` 只拿得到 `JetHubAuths`）。
    auth: magicrewAuth,
    resolveCredential: magicrewResolver,
    /**
     * ⚠️ 桥接宿主读图入口。**必须用 `ctx.get()` 惰性取**，不能写 `ctx.attachments` ——
     *    后者是 cordis 的 inject 服务，在同步代码里直接访问会抛
     *    `cannot get property "…" without inject` 并**打断整个 `apply()`**
     *    （实测：在 `ctx.provide('accountPool', …)` 之后被打断，minimax 的
     *    巡检定时器读不到它 ⇒ `wiring-lifecycle-guards.spec.ts` 两条红）。
     *    惰性取时缺服务返回 `undefined` ⇒ 适配器抛 `INVALID_REQUEST`（可见失败，
     *    不是静默降级）。
     */
    readImage: magicrewReadImage,
    fetchRemoteModels: async () => {
      const credential = await magicrewAuth.currentCredential()
      if (credential === undefined) return []
      return await magicrewAuth.fetchCatalogModels(credential.jwt, credential.organizationCode)
    },
    /**
     * ⚠️ 桥接宿主读图入口。缺了它，vision 模型发图会**抛 INVALID_REQUEST**
     *（刻意的可见失败）—— 静默降级会让模型「看不到图却以为看到了」，那是幻觉源。
     */
    /**
     * ⚠️⚠️ **必须传**（与 astudio 的 IKP8OF 同因）：不传时 `createModelCatalog` 的
     *    deps 里 `accountPool` 缺席 ⇒「用户在 Jet Hub 关掉的模型照样出现在选择器里」
     *    且关闭整个供应商无效（`disabledModelsFor` / `providerClosedFor` 全走 `?.`
     *    静默跳过）。**更严重的是**：`MagicrewAdapter` 构造时若读 `ctx.accountPool`
     *    会抛 `cannot get property "accountPool" without inject` ⇒ **打断整个 `apply()`**，
     *    后续 provider 的定时器/接线全部不执行（实测：minimax 两站巡检因此没启动，
     *    `wiring-lifecycle-guards.spec.ts` 两条红）。
     */
    accountPool: pool,
  })
  const magicrewAdapter = magicrewService.adapter
  // 与 accio / aggregate 同款幂等注册（`llm-register-compat.ts` 负责记账与剔除包装）。
  registerAdapterIdempotent(ctx.llm, [MAGICREW.id], magicrewAdapter)
  /**
   * ## MagiCrew 国际站（`magicrewintl`，2026-11-01 用户要求）
   *
   * 与国内版**共用全部实现**，只有 `product` 常量不同 —— 判据与理由见
   * `src/magicrew-product.ts` 的 `MAGICREW_INTL` 注释（账号体系物理隔离、
   * host 不同、网关强制 org）。
   *
   * 下面这一整块与国内版逐行同构，**故意不抽公共工厂**：两处差异点（product /
   * auth 实例）都出现 5 次以上，抽工厂会让「哪一处漏改」变得不可见 ——
   * 而本仓库记录过多次「一份语义两处实现，改一处漏一处」的缺陷
   *（`minimaxintl` / `autoclawintl` 都选了同样的显式两份 —— 各有一份 resolver 工厂）。
   */
  /**
   * MagiCrew 国际站的余额分档选号器 —— 与国内版**逐行同构**，只有 `product`
   * 与 auth 实例不同（判据见 `magicrew-product.ts` 的 `MAGICREW_INTL` 注释）。
   *
   * ⚠️ **不能两站共用一个 selector 实例**：`BuddyBalanceSelector` 的缓存按
   * `account.id` 索引、且 `product` 在构造期固定 ⇒ 共用会让国际站账号用国内
   * 基址查余额（症状：国际站余额恒查不到 ⇒ 锁定时永远报「无法确认」，
   * 面板却还能刷新 —— 与 `provider-expiry.ts` 那次漏传 `product` 同型）。
   */
  const magicrewIntlBalanceSelector = new BuddyBalanceSelector<MagicrewProduct, MagicrewCredential>({
    product: MAGICREW_INTL,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: (refName) => magicrewIntlAuth.currentCredential(refName),
    fetchBalance: async (credential, product, selCtx) => await fetchMagicrewBalance({
      jwt: credential.jwt,
      organizationCode: credential.organizationCode,
      product,
      fetchImpl: getChannelFetcher(MAGICREW_INTL.id, selCtx?.accountId ?? ''),
    }) ?? null,
    fetchBalanceDetailed: async (credential, product, selCtx) => await fetchMagicrewBalanceDetailed({
      jwt: credential.jwt,
      organizationCode: credential.organizationCode,
      product,
      fetchImpl: getChannelFetcher(MAGICREW_INTL.id, selCtx?.accountId ?? ''),
    }),
  })
  let activeMagicrewIntlAccountId = ''
  const magicrewIntlResolver = createCredentialResolver<MagicrewCredential>(
    {
      pool: pool as never,
      subagentParentForSession: resolveSubagentParent,
      reportAccount: (id) => {
        activeMagicrewIntlAccountId = id ?? ''
      },
    },
    {
      product: MAGICREW_INTL,
      readCredential: (refName) => magicrewIntlAuth.currentCredential(refName),
      fallback: { kind: 'ref', refName: MAGICREW_INTL.defaultCredentialRef },
      // ⚠️ 同上：不传会把「全部账号被限流」误报成「未登录」。
      throwIfAllRateLimited: throwIfAllAccountsRateLimited,
      /**
       * ⚠️ **必须与国内版同格**（2026-11-01）：两站各自登记 `permanentLock: true`
       * ⇒ 各自的 `lockedError` 缺一段就是**假开关**（面板有按钮、点了没用）。
       * `displayName` 必须**逐站区分**：两站账号体系物理隔离，用户要知道去
       * 哪个面板解锁（`credits.permanentLock` 也是按 provider id 写同一张锁定表）。
       * `isFreeModel` 取 `NO_FREE_MODEL` 的取舍与后果（免费模型也会走一次余额
       * 分档、锁定 + 只剩永久时会被误拦）见国内版那段注释 —— 两站同源，这里不重复。
       */
      balance: {
        kind: 'buddy',
        selector: magicrewIntlBalanceSelector,
        lockedError: magicrewLockedError('MagiCrew (国际版)', 'magicrewintl'),
        isFreeModel: NO_FREE_MODEL,
        /** ⚠️ 与国内站成对存在，理由见上方国内站那段注释（国际站 405）。 */
        degradeLockedWhenUnknown: true,
      },
    },
  )
  const magicrewIntlService = new MagicrewService({
    product: MAGICREW_INTL,
    auth: magicrewIntlAuth,
    fetchFor: (id) => getChannelFetcher(MAGICREW_INTL.id, id),
    currentAccountId: () => activeMagicrewIntlAccountId,
    resolveCredential: magicrewIntlResolver,
    readImage: magicrewReadImage,
    fetchRemoteModels: async () => {
      const available = await pool.getAvailableAccount<MagicrewCredential>(MAGICREW_INTL.id, '')
      if (available !== undefined && available !== null) {
        return await magicrewIntlAuth.fetchCatalogModels(
          available.credential.jwt,
          available.credential.organizationCode,
          available.entry.id,
        )
      }
      const credential = await magicrewIntlAuth.currentCredential()
      if (credential === undefined) return []
      return await magicrewIntlAuth.fetchCatalogModels(credential.jwt, credential.organizationCode)
    },
    // ⚠️ 必须传（与国内版同因）：缺了会让「关掉的模型照样出现在选择器里」，
    //    且在构造期读 `ctx.accountPool` 会抛错打断整个 `apply()`。
    accountPool: pool,
  })
  const magicrewIntlAdapter = magicrewIntlService.adapter
  registerAdapterIdempotent(ctx.llm, [MAGICREW_INTL.id], magicrewIntlAdapter)
  /**
   * 按凭据 ref 解析 AStudio 凭据（供**选号器查余额**与最终取凭据共用）。
   *
   * ⚠️ 形状校验必须与 `astudio-auth.ts` 的 `parseAstudioCredential` 对齐
   *（判 `typeof access_token === 'string'`）。裸 `JSON.parse` 会让
   * `{"foo":1}` 这种损坏凭据被当成有效凭据返回，随后适配器的
   * `credential.access_token.length` 抛 **TypeError**（不可诊断），
   * 且发生在选号之后 —— 不在余额查询的 try/catch 覆盖范围内。
   * 这条注释与 LobsterAI / TRAE 那两处同因（写两遍、强度不一致 = 改一处漏一处）。
   *
   * 实测凭据字段（两个账号，2026-10-20）：`access_token`(65 字符) /
   * `account_id` / `uid` / `nickname` / `sso_session_id` / `token` /
   * `login_method` / `logged_in_at` / `source`。分档判据只用到
   * `access_token`（作为 `Cookie: ssoSessionId=` 的值去查 `/points/balance`）。
   */
  const resolveAstudioCredentialByRef = async (
    refName: string,
  ): Promise<AstudioCredential | undefined> => {
    const resolved = await ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      const parsed = JSON.parse(resolved.value)
      return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
        ? (parsed as AstudioCredential)
        : undefined
    } catch {
      return undefined
    }
  }
  /**
   * AStudio 的**按「积分何时作废」分档选号器**（为「锁定永久积分」提供依据）。
   *
   * ⚠️ 复用 `BuddyBalanceSelector` 而不是新写一个：分档判据
   * （`splitBuddyCreditsByExpiry`）只读通用的
   * `packages[].{ active, remaining, deductionEndTime }`，**与 provider 无关**。
   * AStudio 的 `buildAstudioBalance` 自 2026-10-20 起把
   * `{member,buy,activity}NextExpireTime`（不带时区的本地时间串，实测形如
   * `"2026-11-20T01:50:14"`）归一化到 `deductionEndTime`（毫秒），故结构一致。
   *
   * ⚠️ **缓存不能跨站共用**（选择器内含按账号 id 的缓存），故每家一个实例。
   *
   * ⚠️ 到期时间缺失的包归入**永久桶**（`splitBuddyCreditsByExpiry` 的保守方向）：
   * 宁用锁定时少用一个号，也不要把长期积分误当快到期烧掉。
   */
  const astudioBalanceSelector = new BuddyBalanceSelector({
    product: ASTUDIO,
    readCreditWindow: safeCreditWindowReader(pool),
    resolveCredential: resolveAstudioCredentialByRef,
    fetchBalance: (credential, product) => fetchAstudioCreditBalance(credential, product),
    // ⚠️ 带原因变体（见文件头那段长注释）：AStudio 的失败分流有四档
    // （未登录 / 会话失效需重登 / 服务不可用 / 响应缺字段），薄封装全压成 `null`
    // ⇒ 锁定时只能报「凭据失效或响应异常」，而那四档的处置**完全不同**。
    fetchBalanceDetailed: (credential, product) =>
      fetchAstudioBalanceDetailed(credential, product === undefined ? {} : { product }),
  })
  /**
   * AStudio 的凭据编排（候选筛选 → 余额分档 → 取凭据 → 回退）。
   *
   * ⚠️ 单独取名而不是内联，因为下面 `registerAstudioLlm` 的 `resolveCredential`
   * 是**零参**签名，必须先拿到这个带参函数再包一层（见那处注释）。
   */
  const astudioCredentialPlan = createCredentialResolver<AstudioCredential>(
    {
      pool,
      /** ⚠️ 路 1：按 sessionId 读宿主会话头的 parentSession（见 resolveSubagentParent）。 */
      subagentParentForSession: resolveSubagentParent,
      reportAccount: (id) => {
        if (id !== undefined) reportLedgerAccount(ASTUDIO.id, id)
      },
    },
    {
      product: ASTUDIO,
      // ⚠️ 必须传 ASTUDIO 自己的解析器（buddy 系那份虽然形状恰好兼容 ——
      //    同样判 `access_token` 是字符串 —— 但两家凭据字段不同：astudio 带
      //    `sso_session_id` / `login_method` / `source`，且将来任一方加校验就会分叉）。
      readCredential: resolveAstudioCredentialByRef,
      balance: {
        kind: 'buddy',
        selector: astudioBalanceSelector,
        // ⚠️ 本家**没有**免费模型概念（`AstudioAdapter` 只在 `listAllModels`
        //    的返回类型里声明了 `isFree?`，兜底表零个 `isFree: true`，
        //    上游目录也不返回该字段）⇒ 显式表态，不要删字段（见 `NO_FREE_MODEL`）。
        isFreeModel: NO_FREE_MODEL,
        lockedError: astudioLockedError('AStudio', 'astudio'),
        // ⚠️⚠️ **必须是 `true`**（2026-10-21 合并审计发现：PR !119 原写的 `false`
        //    让上面 `reportAccount` 成了**不可达的死接线**）。
        //
        // **原注释错在哪**：原文「与 buddy 系一致：本家旧闭包也没有回报」是**类比错误** ——
        // buddy 系能写 `false` 是因为它们的**适配器自己回报**（`buddy-adapter.ts` /
        // `trae-adapter.ts` / `lobsterai-adapter.ts` 都调 `reportLedgerAccount`），
        // 而 **AStudio 适配器全文零回报**（grep 实测 0 处），且 master 上它压根没有
        // `reportAccount` 接线 ⇒「旧闭包也没有回报」描述的是**一个缺陷状态**。
        //
        // **实测这行是死代码**（`credential-resolver.ts` 三条回报点：①免费短路 ——
        // astudio 无 `isFreeModel` 不进；②分档选中 `:388` 被 `!== false` 拦住；
        // ③池选号 `:454` —— ②里已 `return picked.credential`，走不到）：
        // ```
        // reportPickedAccount=false     → cred=true reports=[]     poolReached=false
        // reportPickedAccount=true      → cred=true reports=["a1"] poolReached=false
        // reportPickedAccount=undefined → cred=true reports=["a1"] poolReached=false
        // ```
        // ⇒ `false` 时**零回报**，而那正是 `reportAccount: (id) => reportLedgerAccount(...)`
        // 唯一的调用来源 ⇒ 那行接线永不执行。
        //
        // **后果**：`token-ledger.ts` 拿不到 `accountId` ⇒ 整笔用量归到 `'-'`（未归属）桶
        // ⇒ AStudio 账号卡片看不到自己的 token 用量，多账号时无法区分谁在烧。零报错零日志。
        //
        // **为什么改 `true` 是纯增益**：master 上 astudio 走 `auth.currentCredential()`
        // （单凭据、从未回报归属）⇒「有归属」是新增能力不是回退，它**没有旧闭包要保真**
        // （该分支在 master 上根本不存在）。⚠️ 与 buddy 系的取舍**不同源**，别照抄那两行。
        reportPickedAccount: true,
      },
      fallback: { kind: 'ref', refName: ASTUDIO.defaultCredentialRef },
      // 退到单凭据 ref 之前先证明失败原因：全被模型限流时报明确的限流错误，
      // 而不是降级成误导性的 MISSING_CREDENTIAL（见 throwIfAllAccountsRateLimited）。
      throwIfAllRateLimited: throwIfAllAccountsRateLimited,
    },
  )
  const astudioAdapter = registerAstudioLlm(ctx, {
    // ⚠️⚠️ **`accountPool` 必须传**（Gitee issue IKP8OF 审计发现，真实缺陷）：
    //    本家此前是**唯一**把 `createModelCatalog` 的 deps 传成 `{}` 的适配器
    //    （其余各家都传 `{ accountPool }`）⇒ 骨架里 `deps.accountPool?.disabledModelsFor`
    //    与 `providerClosedFor?.(...)` 全部因 `?.` **静默跳过** ⇒
    //    **用户在 Jet Hub 里关掉的 astudio 模型照样出现在选择器里**，
    //    关闭整个供应商也无效。症状与 modelscope 那次「接线层漏实参」逐字相同。
    // ⚠️ 仍**不传** `readImage`（实测六个模型的 input_modalities 全是 text，
    //    图片通路不成立），且本家刻意不做请求级换号。
    accountPool: pool,
    // ⚠️ **2026-10-20 新增**：此前本家不传 `resolveCredential`，适配器走
    //    `auth.currentCredential()` ⇒ **单凭据、无选号**，于是：
    //    · 「锁定永久积分」开关即使打开也**毫无作用**（没有选号层可拦）；
    //    · 多账号时永远只用池里「第一个可用」的那个，第二个号的临期额度用不上。
    //    接上 `createCredentialResolver`（与 buddy/lobsterai/trae 同一套编排）后，
    //    候选先按 `enabled` + 模型限流筛，再按「15 天内到期优先」分档。
    //
    // ⚠️⚠️ **必须包一层转成零参签名**：`createCredentialResolver` 返回的是
    //    `(modelId?: string) => Promise<TCredential | undefined>`，而
    //    `AstudioAdapterOptions.resolveCredential` 声明的是
    //    `() => Promise<AstudioCredential | undefined>`（**零参**）。
    //    直接把带参函数传过去会 TS2322（参数个数不兼容）。
    //    ⚠️ 传 `''` 而不是省参数：空串意味着「不按模型筛候选」——
    //    `candidatesOf` 对空 `modelId` 跳过 `modelRateLimits` 过滤，
    //    这与本家适配器（`requestLevelRotation` 关闭、不按模型换号）的语义一致；
    //    若将来接上请求级换号，这里应改为透传真实 modelId。
    resolveCredential: () => astudioCredentialPlan(''),
    // ⚠️ AstudioAdapterOptions 原本只有 product / fetchImpl / auth / resolveCredential /
    //    refresh / fetchRemoteModels / onCatalogLoaded / warn 八项 —— **没有**
    //    accountPool 与 readImage。⚠️ **但 `accountPool` 已于 2026-10-20 补上**
    //    （Gitee issue IKP8OF：缺它会让黑名单与「供应商整体关闭」静默失效，
    //    见上面那一段），故本块与它**并存**、不是二选一。
    //    仍**没有** `readImage`：实测六个模型的 input_modalities 全是 text，
    //    图片通路不成立，多传必 TS2353。
    //    ⚠️ 同样**没有** `credentialRef`：`registerAstudioLlm` 内部会用
    //    `auth.currentCredential()` 作为「池里无账号」时的回退，不需要外部传 ref
    //    （传了必 TS2353，2026-10-20 实测踩到）。
    //    ⚠️ 但「请求级换号」与「按余额分档选号」是**两件事**：前者是 429 后换号
    //    （本家确实没有），后者是「该用哪个号」（上面刚接上）。两者互不依赖。
    // ⚠️ **不传 onCatalogLoaded**：registerAstudioLlm 内部已注入唯一的
    //    broadcastCatalogChanged(ctx)，这里再传就是第二份广播。
    // ⚠️ 传 auth 即可拿到三个默认回调（currentCredential / refreshOnce /
    //    fetchCatalogModels），下面只覆盖确实需要定制的那一个。
    auth: astudio,
    product: ASTUDIO,
    refresh: async () => {
      // ⚠️ 必须返回 AstudioRefreshOutcome：本家 401 的唯一入口是 refreshOnce
      //    （**不抛**，以 credential/terminal/reason 回传），**不是**返回
      //    Promise<void> 的 refreshAccountCredential —— 后者的签名与语义都不匹配
      //    该形参（TS2322），且它会把终态错误抛进适配器。
      // ⚠️ 刷的必须是「解析凭据时所用的那一个」账号（同上面 accio 处说明）；
      //    池里没有账号时退到默认单凭据 ref。
      const available = await pool.getAvailableAccount(ASTUDIO.id, '')
      return await astudio.refreshOnce(
        available?.entry.credentialRef ?? ASTUDIO.defaultCredentialRef,
      )
    },
    warn: (message: string) => { ctx.logger?.warn?.(message) },
  })

  // ===== ModelScope（魔搭）—— **本 fork 独有** =====
  //
  // ⚠️ 迁移说明（2026-10-16）：本 provider 在 rc.3 时代按「槽制 + 自建反代」形态实现，
  //    rc.11 引入 `provider-registry` / `provider-runtime` / `credential-resolver`
  //    三套抽象后，接入点收敛到「注册表声明 + 一次 `registerProviderRuntime`」。
  //    ⚠️ **`ModelscopeAdapterOptions` 仍是槽制（`slots`）**，与 accio 的
  //    `resolveCredential` 形态不同 —— 那是有意的：魔搭的凭据是**多枚 key 轮转**
  //    （旧 fork 的 `PROXY_UPSTREAM_MODELSCOPE` 存的就是 JSON 数组），
  //    而 `createCredentialResolver` 的契约是「一个 ref 一份凭据」。
  //    详见 `src/modelscope-rpc.ts` 的 `modelscopeSlotNamesOf`。
  //
  // 服务名由 ModelscopeAuth 依 product.id 派生，注册为 ctx.modelscopeAuth。
  const modelscope = new ModelscopeAuth(ctx)
  const modelscopeAdapter = registerModelscopeLlm(ctx, {
    // 单凭据回退 ref：池里没有 modelscope 账号时用它（与其余 provider 同约定）。
    credentialRef: credentialRef(MODELSCOPE.defaultCredentialRef),
    // ⚠️ 槽序列由**接线层**解析好传进来（适配器不直接读凭据）。
    //    `modelId` 透传：接线层据此过滤「该模型正处于限流窗口」的账号
    //    （与其余 provider 的 `getAvailableAccount` 同语义）。
    slots: async (modelId?: string) => {
      const entries = await pool.listAccounts(MODELSCOPE.id)
      const usable = await Promise.all(entries.map(async (entry) => {
        // 与其余 provider 同款：停用账号不参与自动选号。
        if (!entry.enabled) return undefined
        // ⚠️ 模型级限流标记：`modelId` 缺省时**不查**（目录路径刻意不传，
        //    见适配器的模块头说明 —— 传了会让被限流的账号把整个目录拖空）。
        //    判据抽到 isModelscopeSlotCoolingDown（假时钟可测）—— 15 分钟窗口的两侧边界由单测钉住。
        if (isModelscopeSlotCoolingDown(entry.modelRateLimits, modelId)) return undefined
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        try {
          const parsed = JSON.parse(resolved.value) as ModelscopeCredential
          if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) return undefined
          /**
           * ★ `region` **必须带出**（issue #215，正向审计 P0-1）。
           *
           * 漏了它的症状极具误导性：**面板「重测」是绿的、发消息却 401** ——
           * probe 那条接线带了 region，而这条**真实推理槽**没带；
           * 且 `ModelscopeSlot.region` 是可选字段 ⇒ **tsc 全绿**。
           */
          return {
            id: entry.id,
            apiKey: parsed.access_token,
            // 只在确实是国际站时才带这个键（`exactOptionalPropertyTypes` 下
            // `region: undefined` 与「省略」不是一回事）
            ...parsed.region === 'intl' ? { region: 'intl' as const } : {},
          }
        } catch {
          return undefined
        }
      }))
      return usable.filter((s): s is NonNullable<typeof s> => s !== undefined)
    },
    accountPool: pool,
    product: MODELSCOPE,
    // ⚠️ **本 fork 独有**（2026-10-17 审计 P1 修复）：限流标记的**写入端**。
    //    ⚠️ 本回调此前**没有注入**，而上面 `slots()` 里却在**主动读**
    //    `entry.modelRateLimits?.[modelId]` 来跳过受限账号 —— 读端存在、写端缺失
    //    ⇒ 那段判据恒不命中（死代码），适配器里的 `this.options.markLimited?.()`
    //    也恒为 no-op ⇒ **限流标记永远写不进池**。
    //    守卫为什么没抓住：`provider-runtime-wiring.spec.ts` 只检查**适配器文件里
    //    有没有调用形**（`.markLimited?.(` 确实存在 ⇒ 绿），**从不检查接线层有没有
    //    注入该回调** ⇒ 「适配器写了调用、接线层没注入」这一形态打不穿。
    //    与 opencode（`index.ts:2940`）同款实现。
    markLimited: async (slotId, modelId, resetAtMs) => {
      await pool.updateModelRateLimit(slotId, modelId, resetAtMs)
    },
    // 远端目录：`GET {base}/v1/models`。失败回退 `MODELSCOPE_FALLBACK_MODELS`
    // （适配器的 `loadModelscopeCatalog` 内部兜底，不会抛）。
    // ⚠️ **必须带超时**：桌面版到外部域名的 fetch 可能永不 settle
    //（opencode 的真机事故 2026-10-02：没有超时 ⇒ listModels 永不返回 ⇒
    //  模型列表与徽标同时空白）。超时后回退兜底表，UI 立刻可用。
    // ★ 目录也按**账号站点**拉（issue #215）——缺省国内，存量账号行为不变
    fetchRemoteCatalog: (apiKey: string, signal?: AbortSignal, region?: ModelscopeRegion) => fetch(modelscopeModelsUrl(MODELSCOPE, region), {
      headers: modelscopeHeaders(apiKey),
      signal: signal ?? AbortSignal.timeout(10_000),
    }),
    // ⚠️ **刻意不接 `readImageRequest`**：`ModelscopeAdapterOptions` 没有该字段
    //    （它按「像素预算发请求版本」的形态只在 opencode / accio 那几家实现）。
    //    魔搭的图片走 `readImage` 单一路径，逐模型按 `supportsImage` 声明模态。
    readImage: makeReadImage(ctx),
    // ⚠️⚠️ **2026-10-23 迁移：黑名单与「关闭供应商」已由共享骨架从账号池读走**
    //
    // 本家此前**手写** `listModels`，故需要在这里分别传 `disabledModels` 与
    // `providerClosed` 两个回调（2026-10-17 / IKP8OF 两次实测都栽在「漏传实参」
    // 上：适配器支持该能力、消费点也对，只是接线层漏了 ⇒ 纯静默失效）。
    //
    // 用户定稿「实体 provider 一律走共享骨架」后，那两个回调**已删除**：
    // `ModelscopeAdapter.listModels` 改为委托 `createModelCatalog`，黑名单与
    // 关闭意图统一从上面那个 `accountPool` 读。⚠️ **不要把回调加回来** ——
    // 那会让「同一语义两套判据」重现（本仓库红线），且会掩盖池没接上的缺陷。
  })

  // ===== 七牛云 AI（Qiniu）—— **本 fork 独有** =====
  //
  // 与 modelscope **同格**：OpenAI 兼容协议 + 长期有效的静态 API Key ⇒ 无 OAuth、
  // 无 refresh 端点、无余额端点（`credits.balance: false`）。故整套实现是
  // modelscope 范式的逐字镜像（`src/qiniu-*.ts` 七个文件）。
  //
  // ⚠️ 与 modelscope 的**唯一实质差异**：`slots()` 里模型级限流判据完全一致，但
  //    `fetchRemoteCatalog` 打在 `/v1/models` 上 —— 该端点**实测免鉴权也回 200**
  //    ⇒ 「目录能读到」**不构成**凭据有效的证据（本仓库对这条一贯的要求，
  //    见 officeace / opencode 的登记）。凭据有效性只由推理请求的真实结果判定。
  //
  // 服务名由 QiniuAuth 依 product.id 派生，注册为 ctx.qiniuAuth。
  const qiniu = new QiniuAuth(ctx)
  const qiniuAdapter = registerQiniuLlm(ctx, {
    // 单凭据回退 ref：池里没有 qiniu 账号时用它（与其余 provider 同约定）。
    credentialRef: credentialRef(QINIU.defaultCredentialRef),
    // 槽序列由**接线层**解析好传进来（适配器不直接读凭据）。
    // `modelId` 透传：据此过滤「该模型正处于限流窗口」的账号。
    slots: async (modelId?: string) => {
      const entries = await pool.listAccounts(QINIU.id)
      const usable = await Promise.all(entries.map(async (entry) => {
        if (!entry.enabled) return undefined
        // ⚠️ 模型级限流标记：`modelId` 缺省时**不查**（目录路径刻意不传 ——
        //    传了会让被限流的账号把整个目录一起拖空）。
        if (modelId !== undefined && modelId.length > 0) {
          const resetAt = entry.modelRateLimits?.[modelId]
          if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
        }
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        try {
          const parsed = JSON.parse(resolved.value) as QiniuCredential
          if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) return undefined
          return { id: entry.id, apiKey: parsed.access_token }
        } catch {
          return undefined
        }
      }))
      return usable.filter((s): s is { id: string; apiKey: string } => s !== undefined)
    },
    accountPool: pool,
    product: QINIU,
    // 限流标记的**写入端**。⚠️ 读端（上面 `slots()` 里的 `modelRateLimits` 判据）
    // 与写端必须成对存在 —— 只读不写 ⇒ 那段判据恒不命中（死代码）；
    // 只写不读 ⇒ 标记写进池却永远不影响选号。与 modelscope / opencode 同款。
    markLimited: async (slotId, modelId, resetAtMs) => {
      await pool.updateModelRateLimit(slotId, modelId, resetAtMs)
    },
    // 远端目录：`GET https://api.qnaigc.com/v1/models`。失败回退
    // `QINIU_FALLBACK_MODELS`（适配器的 `loadQiniuCatalog` 内部兜底，不会抛）。
    // ⚠️ **必须带超时**：桌面版到外部域名的 fetch 可能永不 settle（opencode 的
    //    真机事故 2026-10-02：没有超时 ⇒ listModels 永不返回 ⇒ 模型列表与徽标
    //    同时空白）。超时后回退兜底表，UI 立刻可用。
    fetchRemoteCatalog: (apiKey: string, signal?: AbortSignal) => fetch(qiniuModelsUrl(QINIU), {
      headers: qiniuHeaders(apiKey),
      signal: signal ?? AbortSignal.timeout(10_000),
    }),
    // 图片走 `readImage` 单一路径，逐模型按目录下发的模态声明（七牛云 `/v1/models`
    // **不下发 modalities** ⇒ 见 `parseQiniuCatalog` 的说明：一律按文本声明，
    // 宁可不给图也不静默幻觉 —— 与 accio 的纪律同源）。
    readImage: makeReadImage(ctx),
    // ⚠️ **黑名单与「关闭供应商」一律由共享骨架从账号池读走**（与 modelscope
    //    2026-10-23 迁移同款）：不要在这里加回 `disabledModels` /
    //    `providerClosed` 两个回调 —— 那会让「同一语义两套判据」重现（本仓库红线），
    //    且会掩盖池没接上的缺陷。
  })

  // ===== MonkeyCode（`monkeycode` + `monkeycodeintl`）—— **本 fork 独有** =====
  //
  // 两个**独立部署**的站点（2026-11-02 实测）：国内 `monkeycode-ai.com` 与国际
  // `monkeycode-ai.net` 各有独立账号池 —— 国内 cookie 打国际站回 401、两站的
  // 网关路径（`/v1/messages`）逐字节同形但凭据互不通用 ⇒ **必须两个 provider
  // id**，不能靠凭据里的字段区分（同一张卡片混着两站的号，额度/签到会串）。
  //
  // 实现完全共用（`MonkeycodeAuth` / `MonkeycodeAdapter` / `monkeycode-credits`），
  // 只在 `product` 上分叉：`MONKEYCODE_PRODUCTS` 是站点清单的唯一真相源。
  //
  // 与 qiniu **同格**的部分：粘贴静态 Key 建账号、没有 OAuth、没有 refresh 端点。
  // ⚠️ 与 qiniu 的**实质差异**：协议是 **Anthropic Messages**（`POST /v1/messages`
  //    + SSE），不是 OpenAI 兼容（网关的 `/v1/chat/completions` 实测 404）；
  //    且网关通道每个请求都要 `X-OhMyAgent-Signature`（HMAC-SHA256 over prompt），
  //    缺它恒 403 —— 签名在适配器里算。
  //
  // 服务名由 MonkeycodeAuth 依 product.id 派生 ⇒ 分别注册为
  // `ctx.monkeycodeAuth` / `ctx.monkeycodeintlAuth`。
  const createMonkeycode = (product: MonkeycodeProduct) => {
    const auth = new MonkeycodeAuth(ctx, { product })
    const adapter = registerMonkeycodeLlm(ctx, {
      // 单凭据回退 ref：池里没有该站账号时用它（与其余 provider 同约定）。
      credentialRef: credentialRef(product.defaultCredentialRef),
      // 槽序列由**接线层**解析好传进来（适配器不直接读凭据）。
      // `modelId` 透传：据此过滤「该模型正处于限流窗口」的账号。
      slots: async (modelId?: string) => {
        const entries = await pool.listAccounts(product.id)
        const usable = await Promise.all(entries.map(async (entry) => {
          if (!entry.enabled) return undefined
          // ⚠️ 模型级限流标记：`modelId` 缺省时**不查** —— 传了会让被限流的账号
          //    把整个目录一起拖空（与 qiniu / modelscope 同款判据）。
          if (modelId !== undefined && modelId.length > 0) {
            const resetAt = entry.modelRateLimits?.[modelId]
            if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
          }
          const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
          if (!resolved) return undefined
          try {
            const parsed = JSON.parse(resolved.value) as MonkeycodeCredential
            if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) return undefined
            return { accountId: entry.id, credential: parsed }
          } catch {
            // ⚠️ 坏 JSON 不该让整个 provider 不可用：跳过这一槽，其余账号照常轮换。
            return undefined
          }
        }))
        return usable.filter((slot): slot is { accountId: string; credential: MonkeycodeCredential } => slot !== undefined)
      },
      accountPool: pool,
      product,
      // 图片：网关模型在内置清单里都不声明 `supportsImage`（`GET /v1/models`
      // 实测 405，拿不到能力表）⇒ 适配器会显式抛 `UNSUPPORTED_CONTENT`，
      // 而不是把图片静默丢掉。
      readImage: makeReadImage(ctx),
    })
    return { auth, adapter }
  }
  const { auth: monkeycode, adapter: monkeycodeAdapter } = createMonkeycode(MONKEYCODE)
  const { auth: monkeycodeIntl, adapter: monkeycodeIntlAdapter } = createMonkeycode(MONKEYCODE_INTL)

  // ===== 豆包（doubao）—— 2026-11-22 接通：网页端私有协议（额度/模型/对话） =====
  //
  // 凭据是浏览器扫码登录得到的 cookie 串（见 src/doubao-login.ts，Jet Hub 的
  // `account.create {provider:'doubao', mode:'browser'}`），没有 refresh 端点。
  // 适配器复用账号池里的豆包账号，派生 device_id 走 src/doubao.ts 的确定性算法
  // （实测通过风控，无需本机装豆包客户端）。
  const doubaoAdapter: DoubaoAdapter = registerDoubaoLlm(ctx, {
    credentialRef: credentialRef('DOUBAO_ACCOUNT'),
    slots: async () => {
      const entries = await pool.listAccounts('doubao')
      const out: { accountId: string; credential: import('./doubao.js').DoubaoCredential }[] = []
      for (const entry of entries) {
        if (!entry.enabled) continue
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) continue
        try {
          const parsed = JSON.parse(resolved.value)
          if (typeof parsed !== 'object' || parsed === null || typeof parsed.cookie !== 'string' || parsed.cookie.length === 0) continue
          out.push({ accountId: entry.id, credential: parsed })
        } catch { /* 坏凭据跳过，不影响其它账号 */ }
      }
      return out
    },
    accountPool: pool,
    // 豆包图片不走 base64：先读 DSH 请求版附件，再由适配器经 ImageX/TOS 纯 HTTP
    // 四步上传（PR #277 起不需要 Chromium），最后以 block_type:10052 引用资源 URI。
    // 缺桥会让带图请求明确失败，不静默丢图。
    readImage: makeReadImage(ctx),
    readImageRequest: makeReadImageRequest(ctx),
    onCatalogLoaded: () => { broadcastCatalogChanged(ctx) },
    warn: (message) => ctx.logger.warn(message),
  })

  // ===== TeleAgent（天翼 AI，2026-12 接入）=====
  //
  // 旧连接器 `dsh-connect-teleagent` 的纯 HTTP 协议（v1 两轮 HMAC 签名 +
  // 静态九档模型 + 余额/签到）。凭据由 `account.create` 的 `import-existing`
  // （导入本机旧 `TELEAGENT_ACCESS_TOKEN`）或 `token`（粘贴）落库，没有 refresh 端点。
  // 槽制与 marvis / agnescode 同形：接线层按账号池解析凭据，适配器按序换号重试。
  const teleagentAdapter = registerTeleagentLlm(ctx, {
    credentialRef: credentialRef(TELEAGENT.defaultCredentialRef),
    slots: async (modelId?: string, sessionId?: string): Promise<readonly TeleagentSlot[]> => {
      const entries = await pool.listAccounts(TELEAGENT.id)
      const usable = await Promise.all(entries.map(async (entry): Promise<TeleagentSlot | undefined> => {
        // 停用账号不参与自动选号（与其余 provider 同款）。
        if (!entry.enabled || isPolicyBlockedAccount(entry)) return undefined
        // 模型级限流标记：只在推理路径按 modelId 过滤（目录路径不传，避免拖空目录）。
        if (modelId !== undefined && modelId.length > 0) {
          const resetAt = entry.modelRateLimits?.[modelId]
          if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
        }
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        const credential = parseTeleagentCredential(resolved.value)
        // 坏凭据跳过，不影响其它账号。
        if (credential === undefined) return undefined
        return { id: entry.id, credential }
      }))
      return usable.filter((slot): slot is TeleagentSlot => slot !== undefined)
    },
    accountPool: pool,
    warn: (message) => ctx.logger?.warn?.(`[teleagent] ${message}`),
  })

  // ===== Freecode（freecode.sh，2026-12 接入）=====
  //
  // 官方桌面端登录后在本机随机端口启动中继，配置写在
  // `~/.freecode/native/desktop/config/opencode/opencode.json`。适配器每次现读该配置，
  // 只把标准 Anthropic Messages 请求交给官方中继；不提取/保存桌面端登录凭据，
  // 不参与账号池与自动续期。桌面端未运行时目录为空、请求给出启动提示。
  const freecodeAdapter = registerFreecodeLlm(ctx, {
    // ⚠️ 必传：`createModelCatalog` 靠它执行模型黑名单与「关闭整个供应商」，
    //    缺了就是静默 no-op（`catalog-shared-skeleton` / `ikp8of-provider-closed` 守卫）。
    accountPool: pool,
    warn: (message) => ctx.logger?.warn?.(`[freecode] ${message}`),
  })

  // ===== AgnesCode（`agnescode` + `agnescodeintl`）—— **本 fork 独有** =====
  //
  // 与 MonkeyCode 的**根本差异**：凭据来自**桌面客户端的本机会话**
  //（`%APPDATA%\AgnesCode\code-auth-session*.v1`，Chromium `os_crypt` + DPAPI），
  // 不是用户能粘贴的 API Key ⇒ 账号入口是「导入本机登录态」。
  //
  // 为什么**必须两个 provider id**：国内站与国际站是两套独立账号体系
  //（`*.agnes-ai.cn` / `*.agnes-ai.com`），而**模型目录按 provider 缓存一份** ——
  // 单 id 下另一站的目录要么不进列表、要么被静默回退成本站模型（minimax 的
  // 已知形态）。两站实现完全共用，只在 `product` 上分叉。
  //
  // ⚠️ 服务名由 AgnescodeAuth 依 product.id 派生 ⇒ 分别注册为
  //    `ctx.agnescodeAuth` / `ctx.agnescodeintlAuth`（`declare module` 里两个键
  //    缺一不可，否则 `ctx.xxxAuth` 取到 undefined 且没有任何报错）。
  const createAgnescode = (product: AgnescodeProduct) => {
    const auth = new AgnescodeAuth(ctx, { product })
    const adapter = registerAgnescodeLlm(ctx, {
      product,
      readSubscription: fetchAgnescodeSubscription,
      // 槽序列由**接线层**解析（适配器不直接读凭据）。
      // ⚠️ `modelId` 只在**推理路径**传进来：传了才按模型限流过滤，
      //    目录路径不传 —— 否则被限流的账号会把整个目录一起拖空。
      slots: async (modelId?: string) => {
        const entries = await pool.listAccounts(product.id)
        const usable = await Promise.all(entries.map(async (entry): Promise<AgnescodeSlot | undefined> => {
          if (!entry.enabled || isPolicyBlockedAccount(entry)) return undefined
          if (modelId !== undefined && modelId.length > 0) {
            const resetAt = entry.modelRateLimits?.[modelId]
            if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
          }
          const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
          if (!resolved) return undefined
          const parsed = parseAgnescodeCredential(resolved.value, product)
          // ⚠️ 坏凭据不该让整家 provider 不可用：跳过这一槽，其余账号照常轮换。
          if (parsed === undefined) return undefined
          return { accountId: entry.id, credential: parsed }
        }))
        return usable.filter((slot): slot is AgnescodeSlot => slot !== undefined)
      },
      accountPool: pool,
      // 撞墙（429 / 配额类业务码）后按账号+模型冷却，与其余渠道同款。
      markLimited: async (accountId, modelId, resetAtMs) => {
        await pool.updateModelRateLimit(accountId, modelId, resetAtMs)
      },
      // ⚠️ 前缀必须用 `product.id`：两站共用一个工厂，写死 `[agnescode]` 会让
      //    国际站的诊断行挂在国内站的名下（排障时按前缀过滤会漏掉一半）。
      warn: (message) => ctx.logger?.warn?.(`[${product.id}] ${message}`),
      ...(product.id === AGNESCODE_INTL.id
        ? { fetchFor: (id: string) => getChannelFetcher(AGNESCODE_INTL.id, id) }
        : {}),
    })
    return { auth, adapter }
  }
  const { auth: agnescode, adapter: agnescodeAdapter } = createAgnescode(AGNESCODE)
  const { auth: agnescodeIntl, adapter: agnescodeIntlAdapter } = createAgnescode(AGNESCODE_INTL)

  // ===== Today（`today` 国内版 + `todayintl` 国际版）=====
  const createToday = (product: TodayProduct) => {
    const auth = new TodayAuth(ctx, { product })
    const adapter = registerTodayLlm(ctx, {
      product,
      slots: async (modelId?: string) => {
        const entries = await pool.listAccounts(product.id)
        return await selectUsableTodaySlots(
          entries,
          async (refName) => (await ctx.credentials.resolve(credentialRef(refName)))?.value,
          product,
          modelId,
        )
      },
      accountPool: pool,
      markLimited: async (accountId, modelId, resetAtMs) => {
        await pool.updateModelRateLimit(accountId, modelId, resetAtMs)
      },
      warn: (message) => ctx.logger?.warn?.(`[${product.id}] ${message}`),
      ...(product.id === TODAY_INTL.id
        ? { fetchFor: (id: string) => getChannelFetcher(TODAY_INTL.id, id) }
        : {}),
    })
    return { auth, adapter }
  }
  const { auth: today, adapter: todayAdapter } = createToday(TODAY)
  const { auth: todayIntl, adapter: todayIntlAdapter } = createToday(TODAY_INTL)

  // ===== 百智云（`baizhi`）—— 静态 Key 直连，**按量计费** =====
  //
  // 与 MonkeyCode 的关键差别（都是实测结论，不是设计偏好）：
  //   * 认证：`x-api-key: sk-…`（**不用** cookie、**不签** HMAC）；
  //   * 额度：没有每日额度、没有积分、没有签到接口 ⇒ 注册表里**不写
  //     `credits`**，积分面板不出现这一家；
  //   * 目录：`GET /api/anthropic/v1/models` 实测可用（45 条），故走
  //     `RemoteCatalogGate` 动态拉取 + 内置 15 条兜底；
  //   * 续期：Key 是静态材料 ⇒ `isBaizhiRefreshable()` 恒 false，不进
  //     `SELF_HEAL_REFRESHABLE_PROVIDERS`。
  const baizhi = new BaizhiAuth(ctx)
  const baizhiAdapter = registerBaizhiLlm(ctx, {
    credentialRef: credentialRef(BAIZHI.defaultCredentialRef),
    // 槽序列由**接线层**解析好传进来（适配器不直接读凭据）。
    // `modelId` 透传：据此过滤「该模型正处于限流窗口」的账号。
    slots: async (modelId?: string) => {
      const entries = await pool.listAccounts(BAIZHI.id)
      const usable = await Promise.all(entries.map(async (entry) => {
        if (!entry.enabled) return undefined
        // ⚠️ 模型级限流标记：`modelId` 缺省时**不查** —— 传了会让被限流的账号
        //    把整个目录一起拖空（与 monkeycode / qiniu 同款判据）。
        if (modelId !== undefined && modelId.length > 0) {
          const resetAt = entry.modelRateLimits?.[modelId]
          if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
        }
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        try {
          const parsed = JSON.parse(resolved.value) as BaizhiCredential
          if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) return undefined
          return { id: entry.id, apiKey: parsed.access_token }
        } catch {
          // ⚠️ 坏 JSON 不该让整个 provider 不可用：跳过这一槽，其余账号照常轮换。
          return undefined
        }
      }))
      return usable.filter((slot): slot is { id: string; apiKey: string } => slot !== undefined)
    },
    accountPool: pool,
    product: BAIZHI,
    readImage: makeReadImage(ctx),
  })

  // ===== QuWork（`qurwork`）—— 基于 DSH 的 AI 工作台，标准 OpenAI 兼容 =====
  //
  // 与 qiniu / baizhi **同格**：模型网关是 OpenAI Chat Completions，Bearer 鉴权。
  // 差异只在**账号入口**：没有可粘贴的 Key，必须网页登录
  // （`quwork.cn/chat/login`）拿到 `llm_token`；登录成功后该值写在
  // `localStorage['quwork-chat-auth'].session.llmToken`，由
  // `qurwork-browser-login.ts` 通过 CDP 读回。
  //
  // 服务名由 QurworkAuth 依 product.id 派生，注册为 ctx.qurworkAuth。
  const qurwork = new QurworkAuth(ctx)
  const qurworkAdapter = registerQurworkLlm(ctx, {
    credentialRef: credentialRef(QURWORK.defaultCredentialRef),
    slots: async (modelId?: string) => {
      const entries = await pool.listAccounts(QURWORK.id)
      const usable = await Promise.all(entries.map(async (entry) => {
        if (!entry.enabled) return undefined
        if (modelId !== undefined && modelId.length > 0) {
          const resetAt = entry.modelRateLimits?.[modelId]
          if (typeof resetAt === 'number' && resetAt > Date.now()) return undefined
        }
        const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (!resolved) return undefined
        try {
          const parsed = JSON.parse(resolved.value) as QurworkCredential
          if (typeof parsed.llm_token !== 'string' || parsed.llm_token.length === 0) return undefined
          return { id: entry.id, credential: parsed }
        } catch {
          return undefined
        }
      }))
      return usable.filter((slot): slot is { id: string; credential: QurworkCredential } => slot !== undefined)
    },
    accountPool: pool,
    product: QURWORK,
    markLimited: async (slotId, modelId, resetAtMs) => {
      await pool.updateModelRateLimit(slotId, modelId, resetAtMs)
    },
    // 远端目录：`GET https://llm.quwork.cn/v1/models`。失败回退内置兜底表
    // （`loadQurworkCatalog` 内部兜底，不会抛）。⚠️ 必须带超时：桌面版到外部
    // 域名的 fetch 可能永不 settle（opencode 2026-10-02 的真机事故）。
    fetchRemoteCatalog: (llmToken: string, signal?: AbortSignal) => fetch(qurworkModelsUrl(QURWORK), {
      headers: qurworkHeaders(llmToken),
      signal: signal ?? AbortSignal.timeout(10_000),
    }),
    readImage: makeReadImage(ctx),
  })

  // ===== DevEco Code（`deveco`）—— 华为 DevEco Studio 内置的免费模型通道 =====
  //
  // 形态与 qiniu / qurwork 同构（账号入口 + 模型网关 + 账号池），差异全在
  // **登录与协议**：华为账号网页 OAuth（两步式：宿主先返回 authorize URL，
  // 用户在浏览器里登完，回调落到本机 127.0.0.1），换证链拿到 accessToken
  //（约 30 分钟）+ 长期 JWT（约 30 天，**续期只靠它**；上游 refreshToken
  // 实测恒为空串）。凭据由 `DevecoAuth` 保管，服务名按 `product.id` 派生
  // ⇒ 注册为 `ctx.devecoAuth`。
  //
  // ⚠️ `resolveCredential` 与 `refresh` 是**两个回调、两件事**：适配器只在
  //    AUTH 类错误时调 refresh **一次**，然后**重新**走 `resolveCredential` 取号。
  //    合在一起会让多账号场景续完 A 号却拿 B 号继续发请求。
  const deveco = new DevecoAuth(ctx)
  const devecoAdapter = registerDevecoLlm(ctx, {
    credentialRef: credentialRef(DEVECO.defaultCredentialRef),
    // 取号：池内「可用」账号优先（`getAvailableAccount` 已按 enabled / 封禁 /
    // 模型级限流过滤），没有池条目时回退默认单凭据 ref。
    //
    // ⚠️ **必须把适配器传来的 `modelId` 透传给 `getAvailableAccount`**（GitHub #295）：
    // 适配器在初次取号 / AUTH 重取号时传 `options.model`；`QuotaExhausted` 换号后
    // 写下的 `modelRateLimits[account][model]` 只有在下次选号传了同一个 modelId
    // 时才会被过滤（传空串 = 不做限流过滤，刚标记的号立刻又被选中）。
    // 目录路径不传 modelId（`modelId === undefined` ⇒ 空串，不做模型过滤）。
    // ⚠️ 形状不对的凭据必须返回 `undefined`（**不能**把残缺 JSON 当凭据发出去）：
    //    适配器据此报 `MISSING_CREDENTIAL`，而不是带病请求上游。
    resolveCredential: async ({ modelId }) => {
      const picked = await pool.getAvailableAccount<DevecoCredential>(DEVECO.id, modelId ?? '')
      if (picked !== null && isDevecoCredential(picked.credential)) return picked.credential
      const resolved = await ctx.credentials
        .resolve(credentialRef(DEVECO.defaultCredentialRef))
        .catch(() => undefined)
      return parseDevecoCredential(resolved?.value)
    },
    // AUTH 兜底续期（每轮 stream 最多一次）。适配器的回调**不携带**失败的是哪份
    // 凭据（形参只有 provider / signal），故这里逐账号续一遍 —— 只刷默认 ref 会
    // 让「本轮实际用的是池里第 2 个号」时续不到它，重新取号又拿回同一个死凭据。
    // `refreshAccountCredential` 自带 per-ref 单飞去重，逐账号调不会打出重复请求。
    //
    // ⚠️ **必须逐条兜住**：读不到凭据的条目（浏览器登录进行中的占位条目是
    //    `enabled: true` 但还没有凭据；或凭据 JSON 残缺）会让
    //    `refreshAccountCredential` 直接 reject。不兜的话循环在这一条就断了，
    //    排在它后面的**真实过期账号永远续不到** ⇒ 适配器保留原始 AUTH 错误，
    //    用户看到「凭据失效」，而那张号的长期 JWT 明明可用。
    //    口径与 `DevecoAuth.refreshAll` 一致（读不到凭据 = 只记日志、继续下一条）。
    refresh: async () => {
      const entries = pool.listAccountsByProvider(DEVECO.id)
      if (entries.length === 0) {
        await deveco.refreshAccountCredential(DEVECO.defaultCredentialRef, pool)
        return
      }
      for (const entry of entries) {
        try {
          await deveco.refreshAccountCredential(entry.credentialRef, pool, entry.id)
        } catch (error) {
          ctx.logger?.warn?.(
            `[jet-hub] deveco 账号 ${entry.id} 本轮续期失败，继续处理其余账号：${String(error)}`,
          )
        }
      }
    },
    accountPool: pool,
    product: DEVECO,
    // 远端目录：`GET {apiBase}/codeGenie/modelConfig?localVersion=0&pluginVersion`。
    // 失败回退内置兜底表（`loadDevecoCatalog` 内部兜底，不会抛）。
    // ⚠️ 必须带超时：桌面版到外部域名的 fetch 可能永不 settle（opencode
    //    2026-10-02 的真机事故）；`localVersion` 恒 0（见 `devecoModelConfigUrl`）。
    fetchRemoteCatalog: (accessToken: string, signal?: AbortSignal) =>
      fetch(devecoModelConfigUrl(DEVECO), {
        headers: devecoAuthHeaders({ access_token: accessToken }),
        signal: signal ?? AbortSignal.timeout(10_000),
      }),
    readImage: makeReadImage(ctx),
  })

  // 一次性修复**老账号**的昵称与凭据字段（与上面 WorkBuddy 的启动清理同类）。
  //
  // 早期实现把服务端的 `name` 直接当昵称用，而实测它是**自动生成的默认名**
  //（本机账号是 `账号 A`；昵称已脱敏，原为真实账号），注册第二个账号时会重名、无法区分；
  // 且凭据里没存 `phone`（后来才发现 `user_info.phone` 可用于消歧）。
  // 光改代码只影响新登录的账号，故这里主动补一次：
  // 拉 `user_info` 补 `phone`，并用 `buildRaccoonNickname` 重算昵称。
  //
  // ⚠️ 幂等 + 失败不阻塞启动（`repairAccountNicknames` 内部逐账号 catch）。
  void raccoon.repairAccountNicknames(pool, buildRaccoonNickname).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 Raccoon 账号的显示名（追加手机号尾号以便区分）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 Raccoon 账号显示名失败：${String(error)}`)
  })

// ===== ZCode（智谱 z.ai 免费额度通道）=====
//
// 形态与前面所有 provider **相同**：读凭据 → 直发远端。
// 登录走**插件自己的**授权流（`zcode-login.ts`），凭据由插件写进
// `ctx.credentials`，**不读取本机 ZCode 客户端的任何数据**（2026-10-05 决策，
// 理由见 `zcode.ts` 文件头）。
//
// 与其余 provider 的三处差异（全部实测）：
//   1. 协议是 **Anthropic Messages**（不是 OpenAI 兼容）——
//      见 `zcode-anthropic.ts` 的转换层。
//   2. captcha **按需**产出（默认不带验证头探一次，被 `3007` 拒才 mint，并按
//      「账号 × 模型」记 2 分钟）—— 见 `zcode-captcha.ts` 与 `captcha-requirement.ts`；
//      mint 的耗时口径与「上游并非每次都要验证」的实测见 README 的 ZCode 章节。
//   3. 请求体必须带官方身份块与首轮日期块，否则上游回 `3012` ——
//      见 `zcode-identity.ts`。
//
// ⚠ **完全可脱离官方客户端使用**：登录走官方 CLI 设备授权流
// （`/oauth/cli/init` → 浏览器授权 → `/oauth/cli/poll/{flow_id}`，
// 纯 HTTP，见 `zcode-login.ts`），且 `device_mid` **由插件自己生成**。
//
// ⚠ **不可续期**：凭据是静态的（JWT 的 payload 里没有 `exp`）。
// 失效时上游回 401/1002，适配器归为 AUTH 并提示用户重新登录。
//
// 服务名注册为 ctx.zcodeAuth（由 `Service` 基类完成）。
// 不注册斜杠命令：入口在 Jet Hub 的 ZCode 面板。
//
// ⚠ **必须把账号池传进去**：`ZcodeAuth.current()` 要从账号池里找用户在
// Jet Hub 登录时创建的那个 ref（`ZCODE_ACCOUNT_XXXX`），而不是只认固定的
// `ZCODE_CREDENTIAL`。不传的话「登录成功但面板显示未配置」。
const zcode = new ZcodeAuth(ctx, {
  accountPool: pool,
  /**
   * ★ 二期内部载体（`src/captcha-carrier.ts`）的诊断日志。
   *
   * 那两条告警（「内部载体的 param 被上游拒（第 N 次）」「累计拒 3 次 ⇒ 本次运行禁用
   * 内部载体」）是排查「内部载体为什么没起作用 / 为什么被自动关掉」的**唯一**线索，
   * 缺省不接就等于线上什么都看不见。
   * ⚠ 取 logger 用两级可选链（同文件既有的 `log` / `makeReadImageRequest` 写法）：
   *   宿主某些形态不给 logger，写成点号直调会让调用点所在的产出路径抛 TypeError。
   */
  carrierLog: (message: string) => {
    ctx.logger?.warn?.(message)
  },
})
/**
 * captcha 配置：优先向服务端索取，失败回退内置兜底值。
 *
 * ## ⚠ 这里**不再**做缓存（2026-10-01 修正）
 *
 * 旧实现是 `??=` 的**永久缓存**，两个缺陷（都已实测确认）：
 *
 * 1. **服务端换 `sceneId`／灰度切换后永不生效**（必须重启宿主才能跟上）；
 * 2. **首次拉取失败会被永久固化** —— `??=` 连「回退到兜底值」这个结果
 *    一起记住，此后即使服务端恢复也不会重试。
 *
 * 正确做法是官方 `f3()` 的语义：**60 秒 TTL + 在飞去重、失败不缓存**。
 * 那个能力已下沉到 `ZcodeAuth.fetchCaptchaConfig()`
 *（见其 `captchaConfigCacheInstance`），故这里只做「拿 → 回退」的编排。
 */
const resolveZcodeCaptchaConfig = async (): Promise<ZcodeCaptchaConfig> => {
  const remote = await zcode.fetchCaptchaConfig().catch(() => undefined)
  if (remote !== undefined) {
    zcodeAdapter.setCaptchaConfig(remote)
    return remote
  }
  return ZCODE_CAPTCHA_FALLBACK
}
/**
 * 「本次 ZCode 请求**实际使用**的账号 id」。
 *
 * ## 为什么需要（与 `activeQoderAccountId` 同因）
 *
 * 额度受限时适配器要**标记失败的账号**，而它能拿到的只有这个回调。
 * 池的选号是即时决策，且**切号后回调不会跟着变** —— 若适配器改用
 * 「池当前的默认账号」，切到 B 之后失败时会**再标记一次 A**，
 * B 从未被标记，下次取号又把 B 选中，于是在 A/B 之间反复空转
 * （`qoder-adapter.ts` 的 `switchAccountOnQuota` 注释里记了这条实测）。
 *
 * ⇒ 在 `resolveCredential` 里记录**实际返回的那个账号**，供适配器查询。
 */
const activeZcodeAccountId = new Map<string, string | undefined>()
const zcodeAdapter = registerZcodeLlm(ctx, {
  credentialRef: credentialRef(ZCODE.defaultCredentialRef),
  resolveCredential: createCredentialResolver<ZcodeCredential>(
    {
      pool,
      /** ⚠️ 路 1：按 sessionId 读宿主会话头的 parentSession（见 resolveSubagentParent）。 */
      subagentParentForSession: resolveSubagentParent,
      /**
       * ⚠️ `undefined` 是**有意义的事件**：账号池里没有条目时要**清空**记录，
       * 留着旧 id 会误伤一个无辜账号（见 `activeZcodeAccountId` 的说明）。
       */
      reportAccount: (id) => {
        activeZcodeAccountId.set(ZCODE.id, id)
        if (id !== undefined) reportLedgerAccount(ZCODE.id, id)
      },
    },
    {
      // 只从 zcode 自己的账号池取账号，回退到自己的单凭据 ref，
      // 保证不会串用其它 provider 的凭据。
      // provider 实参用 ZCODE 而非字面量：写死字面量在改名/多产品场景下
      // 会静默查不到账号（本插件在 workbuddy 上踩过同类坑）。
      // ⚠ `modelId` 透传：否则模型级限流标记被忽略（详见 buddy 处说明）。
      product: ZCODE,
      // ⚠️ zcode 的 `readCredential` **用不到**（它的兜底是下面的 `custom`，
      // 既不做余额分档、也不按 ref 读）。传一个恒 `undefined` 的实现而不是把它
      // 改成可选：可选会让「忘了传」在编译期无声通过，而那正是 TRAE 注释里记的坑。
      readCredential: async () => undefined,
      /**
       * ⚠️ 落到 `ZcodeAuth.current()` —— 它已经实现了「账号池 → 单凭据 ref」
       * 的解析顺序。**不要**在这里重复实现那条优先级（重复必然漂移）。
       *
       * ⚠️⚠️ **刻意不接 `throwIfAllAccountsRateLimited`** —— 与 IKJOZ9 修好的
       * 那批 provider 相反。
       *
       * ⚠️ **刻意不写「几家」**：本句原写「那 8 家」（写这句话时的快照），
       * 后又改成「那 10 家」—— **两个数都不对**（实测接线处 = **11**，
       * 与 `buddy-ratelimit-misreport.spec.ts` 的 `WIRING` 表逐一点名的
       * 11 家一致）。这类「家数」是**必然腐坏**的快照：每新增一家就会失效，
       * 而「数字对不上」会让人怀疑整段约定。
       * ⇒ 名单的**唯一权威**是那张 `WIRING` 表（漏一家会点名），
       * 本注释只留「那批」。
       *
       * 其余各家的兜底是读一个在 Jet Hub 登录路径下**从不被写入**的 `*_ACCESS_TOKEN`，
       * 于是「池被限流筛空」必然一路退化成 `undefined` → 适配器误报「请先登录」
       * —— 那才是 IKJOZ9 的症状。
       *
       * zcode 的兜底 `current()` 却会**再读一次账号池**
       *（`zcode-auth.ts` 的 `readStoredCredential` → `readCredentialFromPool`），
       * 且既不看 `enabled`、也不看 `modelRateLimits` ⇒ 池被筛空时它**照样返回凭据**。
       *
       * 实测（2026-10-06，真实 `apply()` + 真账号池，临时探针）：
       *   · 唯一启用账号被限流、凭据合法 → **返回该凭据**，不抛「未登录」；
       *   · 池里还有一个「停用但健康」的账号且**排在前面**（`readCredentialFromPool`
       *     取数组序第一个能解析的）→ **返回那个停用账号的凭据**，请求能跑通。
       *
       * ⇒ ① zcode 没有 IKJOZ9 的症状，不该被"顺手修"；② 在第二种组合下，
       * 加判定反而会把本来能跑通的一发变成硬失败。故保持原样。
       * 回归断言见 `buddy-ratelimit-misreport.spec.ts` 的「zcode 同型缺陷判定」段。
       */
      fallback: { kind: 'custom', resolve: async () => await zcode.current() },
      // ZCode 用户要求（2026-10-30）：按 DSH sessionId 做账号亲和（同一会话
      // **优先**落同一账号；账号今日负载达阈值后会被沉底，正在跑的会话会迁移一次
      // 以摊平「长会话独占一个号」，见 `session-balance.ts` 的溢出均衡），没有
      // sessionId 的请求（如本机 OpenAI 网关的一次性调用）随机分摊。
      // 其余 provider 不设本项，继续走手动顺序。
      accountSelection: 'session-balance',
    },
  ),
  refresh: async () => {
    /**
     * ⚠ ZCode **没有** refresh 端点（与 Loomy 恒 false 同类，但原因不同）：
     * 凭据是**静态**的（登录一次就固定下来，JWT 里没有 `exp`）。
     *
     * 这里做的是「重读凭据并回写账号条目」，让用户重新登录后不重启即可生效。
     *
     * ⚠⚠ **绝不能用 `current()` + `getAvailableAccount()` 的组合**（审查发现的
     * 真实缺陷，与 `refreshAll` 里记录的那个数据破坏同类）：`current()` 会**先读池**
     * 且**不看 `enabled`**（它按数组顺序取第一个能解析的），而 `getAvailableAccount`
     * **会过滤 `enabled`** —— 两者选的可能是**不同账号**，于是「把 A 的凭据写进 B 的
     * ref」，30 分钟一轮就会串掉整池。
     * 正确做法是交给 `refreshAll`：它逐账号读**自己的** ref、写回**自己的** ref。
     */
    await zcode.refreshAll(pool)
  },
  // ⚠ captcha 是**一次性**的 —— 每次调用都必须现产一个新 param。
  // 走 `zcode.mintCaptcha`：整个插件**共用一台**常驻浏览器
  //（适配器自建会变成两台，白占 200MB）。
  //
  // ⚠ `options.signal` 必须继续往下传：captcha 侧的取页等待与建连历史上有
  // 无超时的路径，不传就等于「用户点停止也停不下来」（真实缺陷，2026-09-29）。
  mintCaptcha: async (options?: { signal?: AbortSignal }) => {
    const config = await resolveZcodeCaptchaConfig()
    return await zcode.mintCaptcha(config, options)
  },
  /**
   * ★ 二期内部载体：推理热路径取 param 走**载体链**（内部供给槽优先，等不到才落
   * 上面那条 chromium 链）。与 `mintCaptcha` 的差别只有「返回值带来源」这一层。
   *
   * ⚠ 这两条回调**必须都在**：少接一条，被 `3007` 拒的那一发就退回普通入口重新取，
   *   归因（内部 vs chromium）就此丢失 —— 累计拒绝到阈值的自动禁用也就永远到不了。
   * ⚠ 载体链不可用（`DSH_ZCODE_INTERNAL_CARRIER=0` / web 版从未收到贡献）时
   *   `zcode.mintCaptchaParam` 自己会退回那条 chromium 链 ⇒ 这里不需要判断开关。
   */
  mintCaptchaParam: async (options?: { signal?: AbortSignal }) => {
    const config = await resolveZcodeCaptchaConfig()
    return await zcode.mintCaptchaParam(config, options)
  },
  mintCaptchaAfterRejection: async (
    outcome: CarrierOutcome,
    options?: { signal?: AbortSignal },
  ) => {
    const config = await resolveZcodeCaptchaConfig()
    return await zcode.mintCaptchaAfterRejection(outcome, config, options)
  },
  /**
   * captcha 的 region —— **只是「连配置都没有」时的最后兜底**，正常路径不生效。
   *
   * ⚠ region 必须与产 param 的那份配置同源（真实缺陷，Gitee issue IKJNPS；
   *   领取路径与推理路径各有一个实例）。上面三个 mint 回调都会走
   *   `resolveZcodeCaptchaConfig()`，它把远端配置写进适配器
   *   （`setCaptchaConfig`）⇒ 组头时适配器读的是 `captchaConfig.region`，
   *   这里这个字面量只在自建浏览器那条腿（没有任何注入回调）且从未拉到配置时兜底。
   *
   * ⚠ 别把它写回「无条件生效」——服务端下发的 region 因账号/渠道而异
   * （作者账号是 `cn`，z.ai 国际渠道实测 `sgp`），写死只会在 cn 区账号上碰巧正确。
   */
  captchaRegion: ZCODE_CAPTCHA_FALLBACK.region,
  /**
   * 诊断日志：把「先探后取」的前置耗时与补产事件接到宿主 logger。
   *
   * ⚠ **必须注入** —— 适配器里那三条出口（`zcode-adapter.ts` 的
   * `前置耗时 …`、`上游要求 captcha（3007）…`、`captcha 被拒（3007），换新 param 重试`）
   * 全走 `this.options.log?.()`，缺省**完全不输出**（见 `ZcodeAdapterOptions.log`
   * 的注释）。不接上就是：带 captcha 的那一发比不带的慢一次 mint（稳态约 0.4–0.5
   * 秒、首次含 chromium 冷启动 4.2 秒；口径见 README 的 ZCode 章节）在外部**没有任何可看的证据**
   * —— 「先探后取到底生效没有」只能靠猜。
   *
   * ⚠ 取 logger 用可选链 `?.info?.()`：与同文件既有防御写法一致
   * （`makeReadImageRequest` 的降级告警、`refreshAllCredentials` 的批量续期告警
   * 都是 `ctx.logger?.warn?.(...)`）。宿主没给 logger 时**静默**，
   * 绝不能在推理路径上抛错。
   */
  log: (message: string) => {
    ctx.logger?.info?.(message)
  },
  /**
   * ⚠ **图片字节桥接** —— 这是图片能真正发出去的关键。
   *
   * DSH 的图片块只带 `attachment:{attachmentId}`，真正拿字节要经附件服务。
   * 缺了这两项，`serializeMessages` 拿到**空映射**，图片会退化成
   * `[image unavailable]` 占位符 —— 实测症状是模型回
   * 「我在当前对话中没有收到任何图片」。
   *
   * ⚠ 与其余 provider 同款约定（十余处一致）：
   *   - `readImage`：拿原始字节（内联为 data URL）
   *   - `readImageRequest`：拿**按预算缩放后**的字节；**不可用时返回
   *     `undefined`**（不抛错），适配器据此回退原图
   */
  readImage: makeReadImage(ctx),
  // 图片请求版本（缩放）桥接：ZCode 免费通道的请求体没有实测硬上限，
  // 但 base64 后的截图很大（2560×1600 各约 3.9 MB），两张就接近常见网关
  // 的 10MB 门槛 —— 与 raccoon 的同因（issue !IKITT9 那一族）。
  readImageRequest: makeReadImageRequest(ctx),
  // ⚠️ **字节目标必须显式传**（2026-10-12 修）：适配器读 `options.imageMaxBytes`，
  // 缺省时 `requestImageTargetFor` 会回退到 **2 MiB**（那是为腾讯系的图片 token
  // 预算准备的），而 ZCode 撞的是**请求体体积**（见上面那条注释里的 10MB 门槛）。
  // 与四家 product 的同款缺陷/修法一致（见 `image-budget.spec.ts` 的守卫用例）。
  imageMaxBytes: DEFAULT_BODY_LIMITED_IMAGE_MAX_BYTES,
  // 模型目录用静态白名单（实测可用的两个）—— 上游模型池含
  // 实测返回空响应的两条（GLM-5-Turbo / GLM-5.2），故不枚举远端。
  fetchRemoteModels: () => zcode.fetchRemoteModelsOnly(),
  accountPool: pool,
  product: ZCODE,
  // 就绪判据 = 有可用凭据（插件自存的）。
  isReady: async () => (await zcode.current()) !== undefined,
  /**
   * 额度用尽 / 无权益时，适配器据此**标记失败的账号并切换**。
   *
   * 回调的是「本次实际使用的账号」（理由见 `activeZcodeAccountId` 的注释）——
   * 不要改成 `pool.getAvailableAccount(...)` 之类「再问一次池」的实现。
   */
  currentAccountId: () => activeZcodeAccountId.get(ZCODE.id),
})

/**
 * ⚠ **必须用 `fetchRemoteModelsOnly()` 而不是 `fetchModels()`**（来自 PR #31
 * `05e4ad7`，保留其与桥无关的部分；本地桥 `zcode-bridge.ts` 已随 PR #29 的
 * 过时方案一并弃用，故这里只剩适配器这**一个**消费点）。
 *
 * 为什么必须有这条：适配器判「这次拿到目录了吗」的判据是「返回空数组」。
 * 若接线用 `fetchModels()`（失败时回吐兜底表），那个判据**永不命中**
 * ⇒ 兜底表被当成远端结果写进 `remoteModels` 并永久缓存，用户登录 /
 * 网络恢复后**再也不会重拉**（连失败冷却都不会开），只能重启 DSH。
 * 「回退兜底表」这件事只应由**展示侧**（适配器）做一次。
 *
 * ## 为什么不接本地桥（原 PR 的说明，保留供日后参考）
 *
 * 原 PR 让 ZCode 同时走一条「官方 pi-ai 声明式 provider + 本地 Anthropic
 * 透明桥」的镜像 route（`zcode-free`），其核心假设是「每个请求必须现产
 * captcha」。该假设已被 master 的大重构（`19226ca`）推翻：ZCode 3.14.4 起
 * **推理不再校验 captcha**，只有领取才要 —— 桥每请求白产一个，白烧设备级
 * 验证配额（阿里云同设备 150 次/小时）。故**只保留**「目录拉取不污染缓存 +
 * 自愈两闸 + 写盘串行化」这些与桥无关的修复，桥与镜像整个弃用。
 */

  // 一次性修复**老 TRAE 账号**的展示名（与上面 Raccoon 同类，同因）：
  // 服务端 ScreenName 是**按 uid 自动生成的默认名**（`用户00000000000`），
  // 多账号无法区分；`GetUserInfo` 的 `NonPlainTextMobile`（脱敏手机号）可区分。
  // 光改代码只影响新登录的账号，故这里主动补一次。
  //
  // ⚠️ 幂等 + 失败不阻塞启动（`repairAccountNicknames` 内部逐账号 catch）。
  void trae.repairAccountNicknames(pool).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 TRAE 账号的显示名（改用脱敏手机号以便区分）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 TRAE 账号显示名失败：${String(error)}`)
  })

  // 一次性修复**老 LobsterAI 账号**的展示名（同类，但成因不同）：
  // 服务端把**手机号本身**当 `user.nickname` 下发，且只脱敏到「露末 4 位」
  // （`130****1100`）—— 按用户要求收敛为只露末 2 位（`130******00`）。
  // 纯本地归一化（幂等），无需重新登录。
  //
  // ⚠️ 幂等 + 失败不阻塞启动（`repairAccountNicknames` 内部逐账号 catch）。
  void lobsterai.repairAccountNicknames(pool).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 LobsterAI 账号的显示名（手机号改为只露末 2 位）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 LobsterAI 账号显示名失败：${String(error)}`)
  })

  // 一次性修复**老 Gemini 账号**的展示名（同类，成因见 `gemini-auth.ts` 的
  // `repairAccountNicknames`）：旧版本解析令牌响应时丢掉了 `id_token`，身份只剩
  // userinfo 一次可静默失败的跨域请求，失败即让昵称退化成池 id（`gemini-6a53dbca`）。
  // 光改代码只影响新登录的账号，故这里主动补一次。
  //
  // ⚠️ 幂等 + 失败不阻塞启动（`repairAccountNicknames` 内部逐账号 catch）。
  void gemini.repairAccountNicknames(pool).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 Gemini 账号的显示名（改用 Google 账号邮箱）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 Gemini 账号显示名失败：${String(error)}`)
  })

  // 一次性修复**老 MiniMax 账号**的展示名（Gitee issue IKP8UA 修法 ③）。
  //
  // 成因见 `minimax-auth.ts` 的 `repairAccountNicknames`：MiniMax 的
  // `access_token` **不是 JWT**，而旧昵称判据走 `decodeJwtSub` ⇒ 恒空 ⇒
  // 账号卡片恒显示插件内部 id（`minimax-6395cf64`），多账号无法分辨。
  // 光改登录路径**不会自愈存量账号**（本机实测 7 条全是内部 id），故补这一次。
  //
  // ⚠️ 两个站点**各一条**（它们共用同一个 auth 类、但 product 不同 ⇒
  //    `apiHost` 不同，见 `minimax-identity.ts`）。
  //    漏一处即该站静默不自愈（本仓库的既有纪律：双站点每处都要到位）。
  // ⚠️ 幂等 + 失败不阻塞启动（`repairAccountNicknames` 内部逐账号 catch）。
  void minimax.repairAccountNicknames(pool).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 MiniMax 账号的显示名（改用上游账号名）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 MiniMax 账号显示名失败：${String(error)}`)
  })

  void minimaxIntl.repairAccountNicknames(pool).then((repaired) => {
    if (repaired.length > 0) {
      ctx.logger.info(
        `[jet-hub] 已修正 ${repaired.length} 个 MiniMax 国际版账号的显示名（改用上游账号名）：${repaired.join(', ')}`,
      )
    }
  }).catch((error: unknown) => {
    ctx.logger.warn(`[jet-hub] 修正 MiniMax 国际版账号显示名失败：${String(error)}`)
  })

  // ===== MiniMax 专属 60s 续期巡检 =====
  //
  // ⚠️⚠️ **这是本次重构的核心**：全局 30min 调度器对 MiniMax 已改为
  // **只对账**（`MinimaxAuth.refreshAll` 不再发 grant，见该方法注释），
  // MiniMax 的轮换改由这里承担 —— margin 5min + 账号散列抖动 ⇒
  // 各账号续期时刻天然错开，旧形态「全池同秒过期」的结构性根因被拆除。
  //
  // ⚠️ 两个站点**各一条**（同 repair 的双站点纪律，漏一处即该站静默不续期）。
  //
  // ⚠️⚠️ **必须挂 `ctx.effect` 回收**（2026-10-27 审计修）。
  //    修前这两行是裸调用：`startRenewPatrol` 装了一个 60s `setInterval`，
  //    而**没有任何 clear 路径**（`unref` 只保证「不阻止进程退出」，不保证
  //    「fiber 卸载后停手」）。实测 `fiber.dispose()` 后推进 130s ⇒ 巡检 tick
  //    照跑，而旧实例读的是**共享 credentials 后端**（不是快照）⇒ 它会继续对
  //    **新池**发 grant；插件热重载时旧实例没死 + 新实例已起 ⇒ **两个实例并发
  //    轮换同一批一次性 RT**，输家拿到 `invalid_grant` 并把好号标死
  //    （`refreshable:false` 是单向门）—— 恰好是本 PR 自己声称要修的形态。
  //    ⚠️ 回收点必须与 `refreshScheduler.stop()`（下方 `ctx.effect`）同处：
  //    那是本文件既有的生命周期约定，别另开一套。
  ctx.effect(() => () => {
    minimax.stopRenewPatrol()
    minimaxIntl.stopRenewPatrol()
  })
  void minimax.startRenewPatrol(pool)
  void minimaxIntl.startRenewPatrol(pool)

  // ===== 多账号静默续期调度 =====
  // 替代原有的单账号 scheduleRefresh()，使用 refreshAll() 遍历所有账号续期
  const REFRESH_INTERVAL_MS = 30 * 60 * 1000  // 每 30 分钟检查一次

  /**
   * 调度器实例的**可变引用**（供 `refreshAllCredentials` 查「本轮是否已被叫停」）。
   *
   * ⚠️ 必须声明在它下面那个函数**之前**：`refreshAllCredentials` 定义在调度器
   * 构造之前，但它在 `start()` 的首轮里就会被调用 ⇒ 闭包必须引用一个**先存在**
   * 的槽位（否则会命 TDZ，形如本文件既有教训里的 `sharedExpiryProbeRef`）。
   * ⚠️ 也刻意**不**把 `scheduler` 直接传进 `refreshAllCredentials`：那会改它的
   * 签名，而仓库里有一批逐字断言 `refreshAll(pool)` 形态的接线用例。
   * 调度器尚未构造时（`current === undefined`）按「继续」处理。
   */
  const refreshSchedulerRef: { current?: MultiAccountRefreshScheduler } = {}

  /**
   * 十三个 provider 实例的续期入口（`buddy` 与 `workbuddy` 是两个实例、同一个类；
   * `qoder` 与 `qodercn` 同理）。
   *
   * ⚠️ 条数会随 provider 增长（早期写「十个」已过时）——注释里的数字**不是**契约，
   * 派生的键集合才是（见 `wiredRefreshTargets`）。
   *
   * 收成一张表是为了让「失败必须留日志」这条规则**只写一遍** —— 原先这里是
   * 十个空 catch（注释写着「静默」），把 provider 内部的告警与异常一起吞掉，
   * 「凭据一直刷不动」在日志里完全无痕（issue !IKIRTT 的可观测性条目）。
   *
   * ## ⚠️⚠️ 2026-10-08（Task 10）：改为**从能力注册表派生**，且**惰性求值**
   *
   * 原先这里**手抄 13 行**。失效形态极隐蔽：**漏一家 ⇒ 该家凭据永不自动续期**，
   * 而症状只是「每隔一段时间就要重新登录」，**日志里一个字都没有**。
   *
   * ⚠️ **必须是函数调用而不是在这里立即求值**：本行（`apply()` 中段）在
   * **注册循环之前**执行，而注册循环在 `apply()` 的**末尾**。立即求值会得到
   * **空表** ⇒ 所有 provider 都不再自动续期，而日志里只有 `isPoolEmpty`
   * 的常规输出。
   *
   * ⇒ 改为在 `refreshAllCredentials` **内部**每次调用时现取（见下）。
   * 代价是一次极廉价的 Map 遍历；收益是**与注册时机彻底解耦**。
   *
   * ⚠️ **与被删清单里的注释的关系**（2026-10-08 独立复审修正）：原先手抄的 13 行
   * 各自带注释，删除时它们被**压缩成本函数上方这段 5 项摘要**（不是「逐条上移到
   * `probeById` / `wiredRefreshTargets` 侧」—— 实测那两个符号处对这些家零命中）。
   * 摘要保留的 5 个失效模式（**不得静默丢弃**，Task 6 的主导失效类）：
   * Loomy 不可续期（只探测已过期）、raccoon 的 lead 窗口、minimax 的
   * refresh_token 轮换、zcode 静态凭据仍回写、gemini 漏挂的后果。
   * ⚠️ 其中 gemini 那条的**后果措辞已过时**：定时器自 issue IKJOZB 起已改为
   * **无条件武装**（只看池里有没有账号，不看续期表的成员资格）⇒ 漏挂 gemini 的
   * 真实后果是「**gemini 凭据永不自动续期**」，**不是**「定时器不武装」。
   */
  async function refreshAllCredentials(): Promise<void> {
    // ⚠️ **每次现取**（wiredRefreshTargets() 是函数、读注册表）：注册发生在
    //    apply() 末尾，而本函数最早在调度器 start() 的首轮就被调用 ⇒
    //    若在这里读一个**在注册前求值的常量**，会得到**空表** ⇒
    //    所有 provider 都不再自动续期，而日志里只有 isPoolEmpty 的常规输出
    //    （⚠️ 注意 WIRED_EXPIRY_PROVIDERS **不属**这一类：它是刻意保留的纯数据清单，理由见 `aggregate-expiry.ts` 自己的注释。）
    for (const [tag, refreshAll] of wiredRefreshTargets()) {
      /**
       * ★★ **在飞的那一轮必须能被叫停**（AGENTS.md §4.6 的显式要求）。
       *
       * 判据只能放在**每个条目之前**：`stop()` 通常落在「某一家的 `refreshAll()`
       * 还在等网络」的时候，此时 `clearInterval` 只保证「下一轮不来」，
       * **这一轮**会继续把剩余 provider 逐个做完。
       *
       * 真 fiber 探针实测（首轮卡在 `codearts.refreshAll` 上，`fiber.dispose()`
       * 之后放行）：`["codearts:end","buddy","buddy","trae"]` —— **四个条目全部
       * 是在卸载之后**才被调用的，每一个都在拿**已失活**的 ctx 读
       * `ctx.credentials` ⇒ 真机上就是那一串 `inactive context`。
       *
       * ⚠️ 不 `stop()` 时 `shouldContinue()` 恒 `true` ⇒ 正常路径**逐字节不变**
       * （一轮必须跑完，这是既有语义，不得被这条修复改变）。
       * `refreshSchedulerRef.current` 在 `start()` 之前就已赋值（见下），
       * 故首轮也受判据覆盖；调度器不存在时按「继续」处理。
       */
      if (refreshSchedulerRef.current?.shouldContinue() === false) {
        ctx.logger?.info?.(
          `[jet-hub] 续期调度器已停止：本轮跳过剩余 provider（已处理到 ${tag}）`,
        )
        break
      }
      try {
        await refreshAll(pool)
      } catch (error) {
        // 单个 provider 抛错不得中断其余九个（各 refreshAll 内部本就逐账号
        // try，能冒到这里的已是「整批失败」级别的异常）。
        ctx.logger?.warn?.(
          `[jet-hub] ${tag} 批量续期失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  // 启动时**无条件**武装续期调度器，并在账号入库时补一次武装。
  //
  // ⚠️ 空池判据（`isPoolEmpty`）**只用于日志措辞**，不再参与「是否武装」的决策。
  // 它的历史形态是「按 `accounts.some(a => a.refreshable)` 决定武装」——
  // 那让这个定时器**是否武装**取决于一批可能已被误标成 false 的布尔，而它存在
  // 的意义恰恰是去修正误标。本次事故实测：36 条账号只剩 3 条 `true`
  // （raccoon / minimax / cline 各一），只要那三条被删或被同样误标，
  // **codearts 的自愈与启动首轮会一起消失**，且日志里一个字都不会有。
  // 各家 `refreshAll` 内部本来就按凭据材料 / 是否过期过滤（`loomy` 只探已过期的、
  // 其余看 `refreshableOf(credential)`），故放宽判据最多多一次本地遍历。
  //
  // ⚠️ 仍然**不看 `enabled`**（AGENTS.md 既有铁律）：停用只影响自动选号，
  // 不该让凭据停止续期。早期写成 `a.refreshable && a.enabled`，于是
  // 「所有账号都被停用」时续期定时器根本不启动，凭据一路烂到 refresh_token 失效。
  //
  // ⚠️⚠️ **更不能因为「启动瞬间池为空」就不武装**（issue IKJOZB 的真实缺陷）：
  // 冷启动空池是正常态（新用户、刚清过存储），而原先的 `if (accounts.length === 0)
  // return` 让整个调度器**不被创建**、之后又没有重新武装的路径 ⇒ 该会话内登录的
  // 账号**永远不会被主动续期**（只剩请求内按需续期），凭据悄悄过期而面板仍显示
  // 「可自动续期」，且日志里一个字都没有。
  // 现在武装与池内容彻底解耦（见 `src/refresh-scheduler.ts`）：
  // ① 无条件武装；② 定时器内空池只记日志、下轮继续；③ `pool.onAccountAdded`
  // 提供「入库即补武装」这条 issue 点名缺失的路径。
  //
  // ⚠️ **必须立刻先跑一轮**（issue !IKIRTT 的主缺陷，已内建在 `start()` 里）：
  // 早先这里只有 `setInterval`，第一次处理要等满一个周期。短寿命 provider
  // （cline 1 小时、codearts 约 2 小时、raccoon 3 小时）的凭据在宿主关闭期间
  // 早就到期了，于是重启后**最长 30 分钟**一直显示「已过期」、积分行一直 401。
  // 这一轮与 lead-time 过滤配合（`src/expiry-sync.ts` 的 `shouldRefreshNow`），
  // 只对「距过期不足 1 小时」的账号发续期请求，其余只做一次本地对账 ——
  // 既补上了首轮，又不会在启动时打出几十个无谓请求。
  const refreshScheduler = new MultiAccountRefreshScheduler({
    refresh: refreshAllCredentials,
    intervalMs: REFRESH_INTERVAL_MS,
    /**
     * 首轮延后 15s（issue #20）：宿主启动时插件并发初始化，立即对全量账号
     * 发续期会和启动路径抢网络/凭据存储，日志里常见一串冷启动 `fetch failed`。
     * 周期定时器仍然立刻武装；只有首轮让路。
     */
    initialDelayMs: 15_000,
    isPoolEmpty: async () => (await pool.listAllAccounts()).length === 0,
    /**
     * ⚠️ 旧实例兜底（`ctx.effect` 之外的防线）：
     * Cordis `FiberState` 的已知失活态是 `FAILED` / `DISPOSED` / `UNLOADING`。
     * fiber 重启交错时若旧 effect 尚未回收，这里能让下一轮 30 分钟定时器
     * 立即停表，而不是继续读失活 context 的 `ctx.credentials`。
     *
     * ⚠️⚠️ **判据只能走 `isInactiveFiberState`，不得在这里写裸字面量**
     * （P2-3，独立对抗审计）：那三个数字由 `refresh-scheduler.ts` 里的
     * `FIBER_STATE_*` 常量 + `import type { FiberState }` 的**赋值断言**在
     * 编译期与上游枚举对账；把 `3` 写成 `2` 会当场 `TS2322`。
     * 若这里自己写裸字面量，断言与实际使用就**脱钩**了 —— 锁的是一组没人用的
     * 常量，上游一改枚举照样静默失效（变异实测：`state !== 2` 当失活、
     * 把 `3` 写成 `0`，全量均 **60 条全绿**）。
     */
    isContextInactive: () => isInactiveFiberState(ctx.fiber.state),
    // ⚠️ 可选链：`logger` 在极简 profile 下可能缺席，而日志不该成为续期的
    // 单点故障（与仓库既有的 `ctx.logger?.warn?.()` 一致）。
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
  })
  // ★ 把实例交给 `refreshAllCredentials` 的「是否已被叫停」判据。
  // ⚠️ 必须在 `start()` **之前**赋值：首轮就是 `start()` 里跑的，而判据要覆盖它。
  refreshSchedulerRef.current = refreshScheduler
  // ⚠️ 不 await：`apply()` 是同步函数，而 `start()` 内含首轮续期（会发网络请求，
  // 可达数十秒）。阻塞在这里会让插件启动卡住（与 opencode 能力预热同款约定）。
  void refreshScheduler.start().catch((error: unknown) => {
    // 走到这里说明 `refresh()` 或订阅通知本身出了意料之外的异常；`onTick`
    // 内部已消化常规失败，故这条只是最后一道可观测性兜底。
    ctx.logger?.warn?.(
      `[jet-hub] 多账号续期调度器启动失败（本次会话不会自动续期）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    )
  })
  // issue IKJOZB 点名缺失的那条「重新武装的路径」：账号入库（登录成功、导入、
  // 恢复备份）时若调度器未武装则补上。⚠️ 订阅点必须挂在 `AccountPool` 上，
  // 不能逐个登录流程接线 —— 全仓库十几处 `pool.addAccount` 调用点，漏一处
  // 就意味着那个 provider 静默地永不续期。
  //
  // ⚠️ **同时清空临期折算缓存**（真实缺陷，对抗审计实测证伪）：缓存原先**没有
  // 任何失效通道** ⇒ 刚登录（或限流刚解禁）的账号在**最长 60 秒内对路由不可见**，
  // 用户拿到误导性的 `MISSING_CREDENTIAL | …没有任何可用候选`（明明刚登录成功）。
  // ⚠️ 用**可变引用**（`let sharedExpiryProbeRef`）而不是直接捕获 `const` ——
  // 探针定义在**本订阅之后**（那里才够 `ctx.llm` 注册完 provider），
  // 闭包直接引用会命中 TDZ。
  let sharedExpiryProbeRef: { clear: () => void } | undefined
  // ⚠️⚠️ **候选序缓存也必须清**（真实缺陷，独立审计实测证伪：我原先只清了一半）。
  //
  // 两个缓存**不是**同一个东西：
  //   - 折算缓存：`provider → 最早失效时刻`（决定**排序**）；
  //   - 候选序缓存（`AggregateAdapter.choiceCache`）：`${model}\0${拒绝表指纹} →
  //     DispatchTarget[]`（决定**用哪几个候选**），TTL 同样 60 秒。
  //
  // 后果（审计实测）：buddy **未登录**时被剔除（只剩 codearts）⇒ 那个**非空**结果
  // 被缓存 ⇒ 用户随后**登录 buddy** ⇒ 折算缓存被清（排序值对了），但
  // **候选序仍是「只有 codearts」的旧数组** ⇒ 60 秒内 buddy 仍不被使用。
  // ⇒ 「刚登录的账号对路由不可见」只解决了一半。
  //
  // ⚠️ 候选序缓存的键含**拒绝表**指纹但**不含账号状态**，故账号变化必须**显式**清它。
  // ⚠️ 同样用可变引用（`aggregateAdapter` 定义在本订阅之后）。
  let sharedChoiceCacheRef: { clearChoiceCache: () => void } | undefined
  // ⚠️ 聚合目录的免费标记并回：`LlmRuntime.listModels()` 按白名单重建条目、丢 `isFree`，
  //    故聚合要在 `modelAdapters` 里按 id 并回 `isFree === true`。而 `modelAdapters`
  //    定义在 `registerAggregateLlm` **之后** ⇒ 同样用可变引用（TDZ）。
  let sharedRawModelCatalogsRef:
    ((provider: string) => readonly { id: string; isFree?: boolean }[] | undefined) | undefined
  const unsubscribeAccountAdded = pool.onAccountAdded(() => {
    refreshScheduler.notifyAccountAdded()
    // ⚠️ 未定义时什么都不做（订阅可能在它们建好前就触发 —— 那是正常时序）。
    sharedExpiryProbeRef?.clear()
    sharedChoiceCacheRef?.clearChoiceCache()
  })
  ctx.effect(() => () => {
    unsubscribeAccountAdded()
    refreshScheduler.stop()
    service.stop()
    buddy.stop()
    workbuddy.stop()
    lobsterai.stop()
    qoder.stop()
    qoderCn.stop()
    trae.stop()
    cline.stop()
    loomy.stop()
    zcode.stop()
    // ⚠ 必须 dispose captcha 浏览器 —— 否则会留下孤儿 chromium
    //（约 200-400 MB，且用户没有界面能关掉它）。
    zcodeAdapter.stop()
    // AStudio（讯飞）的 stop() 置 active=false，阻止在途刷新回写凭据。
    astudio.stop()
    // MonkeyCode 两站 + 百智云：`stop()` 置 `active=false`，阻止在途的
    // 浏览器登录在卸载之后继续收窗/写回凭据（`loginViaBrowser` 每轮都判它）。
    monkeycode.stop()
    monkeycodeIntl.stop()
    // AgnesCode 两站同样要 `stop()`：卸载后不该再有任何在途的凭据读写。
    agnescode.stop()
    agnescodeIntl.stop()
    today.stop()
    todayIntl.stop()
    baizhi.stop()
    // QuWork：网页登录同样可能仍在等用户；卸载后必须立刻停止轮询。
    qurwork.stop()
    // DevEco Code：两步式 OAuth 的本地回调 server 可能在等用户授权，
    // 卸载后必须软关闭（`stop()` 幂等；不关会一直占着 127.0.0.1 的端口）。
    deveco.stop()
  }, 'jet-hub: multi-account refresh scheduler')

  // 保留旧的 stop scheduler（兼容旧命令）
  ctx.effect(() => () => {
    service.stop()
    buddy.stop()
    workbuddy.stop()
    lobsterai.stop()
    qoder.stop()
    qoderCn.stop()
    trae.stop()
    cline.stop()
    loomy.stop()
    zcode.stop()
    // 同上：captcha 浏览器必须随插件一起回收。
    zcodeAdapter.stop()
    // 同上：AStudio 的在途刷新必须随插件一起回收。
    astudio.stop()
    // MonkeyCode 两站 + 百智云：`stop()` 置 `active=false`，阻止在途的
    // 浏览器登录在卸载之后继续收窗/写回凭据（`loginViaBrowser` 每轮都判它）。
    monkeycode.stop()
    monkeycodeIntl.stop()
    // AgnesCode 两站同样要 `stop()`：卸载后不该再有任何在途的凭据读写。
    agnescode.stop()
    agnescodeIntl.stop()
    today.stop()
    todayIntl.stop()
    baizhi.stop()
    qurwork.stop()
    // 同上：DevEco 的在途 OAuth 回调 server 必须随插件一起回收。
    deveco.stop()
  }, 'codearts-auth.scheduler (legacy)')

  // ===== OfficeAce（华为 ModelArts MaaS，云端直连）=====
  //
  // 形态与前面所有 provider 相同：进程内 LlmAdapter 直发远端，无子进程、无端口。
  //
  // 独有语义：**凭据完全自主** —— 登录走华为云 OAuth（PKCE + DPoP），推理用
  // `model_app_key:secret` 的 Basic 鉴权，STS 用 refresh_token 续期（30 天），
  // 积分余额与倍率经 V11 签名直读云侧。全程**不经过 OfficeAce 客户端**
  //（协议逆向见 `officeace-auth.ts` 模块头）。
  /**
   * 「启用中的 OfficeAce 账号」清单（**顺序 = 用户拖拽的手动优先级**，与
   * `getAvailableAccount` 的候选序同一份）。
   *
   * ⚠️ 锁定判定（逐账号看余额）与未锁定取号（取第一个）**必须共用这一份**：
   *    各写一遍会让「锁定遍历了谁」与「未锁定用了谁」悄悄漂移 —— 而
   *    `officeace-refresh-all.spec.ts` 的调用点普查刻意「新增即红」，正是要求
   *    每新增一处取池都要先证明它**不是第二份遍历**。这里抽成一处即为此
   *    （纯重构 ⇒ 那个普查的调用点计数**保持不变**）。
   */
  const enabledOfficeAceAccounts = () => pool.listAccountsByProvider(OFFICEACE.id)
    .filter((entry) => entry.enabled !== false)

  /**
   * 「不理会锁定」的取号路径 = **锁定前的那条原路径，逐字保留**。
   *
   * 两个用途（**同一份实现**，刻意不写第二份）：
   * 1. 未锁定态的推理取号 —— 即 `credentialProvider` 的 `resolveUnlocked`；
   * 2. **只读目录探测**（`/v2/models` + 倍率）—— 它们不扣积分，**绝不能被锁定
   *    牵连**（否则面板报「读取模型列表失败」、供应商关不掉、分组消失）。
   */
  /**
   * ★★★ **officeace 未锁定态的取凭据**（2026-11-26 上游审计 P1-c 修复）。
   *
   * ## 修前
   *
   * ```ts
   * const resolveOfficeAceCredential = async () => { … pool.getAvailableAccount(OFFICEACE.id, '') … }
   * ```
   *
   * 不接 `sessionId` ⇒ **未锁定态（默认配置）下子代理起点策略完全无效、零报错**。
   * 而锁定态那条腿（`orderAccountsForSubagent`）是接了的 ⇒ 两条腿行为分叉。
   *
   * ## 修后
   *
   * 按 `sessionId` 查出「本会话的起点」传给 `getAvailableAccount` 的
   * `rotationStartId`（池本来就支持那个参数）。
   *
   * ⚠️ **起点来源与 `credential-resolver` 同一条判据**（本仓红线：同一语义不得两套）：
   *    `activeAccountOf`（主代理实际在用）优先，缺失回落 `preferredRotationFor`。
   *    ⚠️ 但这里是**子代理自己**的 sessionId —— 子代理首次算出的起点写在
   *       `preferredRotation[子代理sessionId]`（`credential-resolver` 的首次块负责），
   *       故直接读 `preferredRotationFor(sessionId)` 就是「拉起时定死的那个号」。
   */
  const resolveOfficeAceCredential = async (sessionId?: string) => {
    /**
     * ★★★ **officeace 未锁定（= 默认配置）腿的子代理接线**（2026-11-26 第四轮审计 P0-B）。
     *
     * ## 缺陷
     *
     * 第四版之前这条腿只做两件事：读 `preferredRotationFor` + 写 `setActiveAccount`。
     * **它从来没有调过 `decideSubagentStart`** ⇒ 用户给 officeace 配的
     * `fixed` / `sequence` / `reverse` / 手选起点**全部静默无效**（实测 `seq0`、`fixed3`
     * 都落 `acc1`），而 officeace **正是原报障两家之一**。
     *
     * 作者在注释里把它登记为「已知的首次请求缺口，等 `credential-resolver` 那条腿补上」，
     * 但 **officeace 压根不走 `createCredentialResolver`**（自建选号）⇒ 那不是「首次缺口」，
     * 是**永久缺口**。
     *
     * ## 修法
     *
     * 照抄 codearts 腿（`index.ts:1548-1575`）的形态，两处都要：
     * 1. **先登记分配**（`registerSubagentStartIfNeeded`）—— 否则分配表永远空
     *    ⇒ `decideSubagentStart` 拿不到 `slot` ⇒ 策略无从谈起；
     * 2. **再按策略算起点**（`decideSubagentStart`），
     *    `mainSessionStartId` 取 `activeAccountOf(父) ?? preferredRotationFor(父)`（与 resolver 同源）。
     *
     * ⚠️ `sessionId === undefined`（目录 / 网关流量）时**一个分支都不进** ⇒ 与改动前逐字节相同。
     */
    let rotationStartId = sessionId === undefined || sessionId.length === 0
      ? undefined
      : pool.activeAccountOf?.(OFFICEACE.id, sessionId)
        ?? pool.preferredRotationFor(OFFICEACE.id, sessionId)
    if (sessionId !== undefined && sessionId.length > 0) {
      registerSubagentStartIfNeeded({
        pool,
        providerId: OFFICEACE.id,
        sessionId,
        // ⚠️ 分配表读不到时用 `resolveSubagentParent` 兜底（与 codearts 腿同策）——
        //    否则「分配表只能由登记写入、登记又要求 parent 非空」会鸡生蛋。
        parentSessionId: pool.subagentAssignmentOf?.(OFFICEACE.id, sessionId)?.parentSessionId
          ?? resolveSubagentParent(sessionId),
        setting: pool.subagentRotationFor?.(OFFICEACE.id),
      })
      const officeAceIsSubagent = pool.subagentAssignmentOf?.(OFFICEACE.id, sessionId) !== undefined
      if (officeAceIsSubagent) {
        /**
         * ★★★ **第三份副本已并入模块级函数**（2026-11-26 第五轮审计 P0）。
         *
         * 这里原先是一段**内联 IIFE**，与 `subagentMainStartIdOf`（已抽成
         * `resolveSubagentMainStartId`）、以及 `credential-resolver` 那条腿
         * 各自独立实现同一判据 —— **三份实现**，而且是唯一**缺 `try/catch`** 的一份。
         *
         * ⇒ 后果（审计实测）：这一份的**顺序反转变异全量零红**（另外两份都有守卫），
         *   而且选号路径上抛异常会直接打断每发请求的取号 —— 另两份都不会。
         *
         * ⇒ 现在统一走 {@link resolveSubagentMainStartId}：判据同源、异常同样被吞。
         */
        const mainStartId = resolveSubagentMainStartId(
          pool,
          OFFICEACE.id,
          sessionId,
          resolveSubagentParent,
        )
        const subagentStart = decideSubagentStart({
          providerId: OFFICEACE.id,
          sessionId,
          candidateIds: pool.listAccountsByProvider(OFFICEACE.id)
            .filter((account) => account.enabled)
            .map((account) => account.id),
          // ⚠️ officeace 无余额分档 ⇒ 「永久积分」概念不存在，恒 true（与 codearts 同）。
          allowPermanent: true,
          pool,
          ...(mainStartId === undefined ? {} : { mainSessionStartId: mainStartId }),
          ...(rotationStartId === undefined ? {} : { baseRotationStartId: rotationStartId }),
        })
        if (subagentStart.startId !== undefined) {
          rotationStartId = subagentStart.startId
        }
      }
    }
    const available = await pool.getAvailableAccount(
      OFFICEACE.id,
      '',
      undefined,
      rotationStartId,
    )
    /**
     * ★ **记下「本会话实际在用哪个号」**（2026-11-26 上游审计第二轮第 5 条）。
     *
     * ⚠️ 与 codearts 那条腿**同一判据**（`sessionId === undefined` 不写、
     *    `available === null` 写 `undefined` 清空）。
     * ⚠️ 未锁定态也要写 —— 那才是**默认配置**（用户根本没开锁定）。
     */
    if (sessionId !== undefined && sessionId.length > 0) {
      pool.setActiveAccount(OFFICEACE.id, sessionId, available?.entry?.id)
    }
    const ref = available?.entry?.credentialRef
      ?? enabledOfficeAceAccounts()[0]?.credentialRef
    if (ref === undefined) return officeaceAuth.readStoredCredential()
    return officeaceAuth.readCredential(ref, ctx.credentials as never)
  }

  const officeAceAdapter = registerOfficeAceLlm(ctx, {
    // ⚠️⚠️ **2026-10-23 迁移：黑名单与「关闭供应商」已由共享骨架从账号池读走**
    //
    // 本家此前**手写** `listModels`，故需要分别传 `disabledModels` / `providerClosed`
    // 两个回调（IKP8OF 那次就是靠这两行兜住的）。用户定稿「实体 provider 一律走
    // 共享骨架」后，那两个字段**已删除** —— 现在唯一入口是本行传进去的池。
    // ⚠️ **不要把它们加回来**：那会重现「同一语义两套判据」（本仓库红线）。
    accountPool: pool,
    // ⚠️ **按当前选中账号的 ref 取凭据**（2026-10-13）：凭据存在 DSH 凭据库里
    //    按 `credentialRef` 索引（与 gemini / raccoon 同款）。缺省会读兼容文件
    //    `session.json`，那份是**所有账号共用**的 ⇒ 号池轮换形同虚设。
    //
    // ⚠️⚠️ **锁定态必须在这里分道**（Gitee issue IKLTHB 第 ① 条，2026-10-12 起
    //     一直是哑锁）：`permanentLocked()` 在全仓只有 `credential-resolver.ts`
    //     的 buddy / loomy 两个分支读过，而 officeace 走的是**适配器自己的**
    //     `credentialProvider` ⇒ 面板上那个开关写进了 `permanent-locks.json`
    //     却没有任何执行代码。判定逻辑全部在 `officeace-lock.ts`（纯函数 + 注入），
    //     这里只负责装配：**未锁定态逐字保留原路径**（即上面那份
    //     `resolveOfficeAceCredential`），锁定态**绝不回落池**。
    credentialProvider: createOfficeAceCredentialProvider({
      // ★★★ 两个回调（2026-11-26 第四轮审计 P0-C / P1-D）：
      //   - `resolveSubagentParent`：锁定态登记时兜底父会话 id，否则鸡生蛋 ⇒ 整条腿死代码；
      //   - `mainStartIdOf`：锁定态子代理参照「主代理实际在用」而不是池首。
      // ⚠️ 都是可选：不传 ⇒ 行为与改动前逐字节相同（单测替身 / 旧嵌入方）。
      resolveSubagentParent: (sessionId: string) => resolveSubagentParent(sessionId),
      mainStartIdOf: (sessionId: string) => subagentMainStartIdOf(OFFICEACE.id, sessionId),
      permanentLocked: () => pool.permanentLocked(OFFICEACE.id),
      /**
       * ★ **per-provider 窗口（2026-11-19）**：锁定态的「能不能烧」判据用
       * 本渠道自己的窗口，而不是全局环境变量。
       *
       * ⚠️ 必须注入**函数**（`() =>`）而不是值：`officeace-lock.ts` 的
       * `windowMs()` 每次调用都会问一次，这样用户在面板里保存窗口后
       * 立刻对后续请求生效（不需要重启/重选模型/切会话）。
       * ⚠️ 不注入会走 `buddyExpiringWindowMs()` 的全局默认 ⇒ 面板文案与实际
       * 筛号分叉（`officeace-lock.ts:52` 的注释记的正是这个坑）。
       */
      windowMs: () => resolveCreditWindow(OFFICEACE.id, safeCreditWindowReader(pool)).windowDays * 24 * 60 * 60 * 1000,
      /**
       * ⚠️⚠️ **必须与 `windowMs` 成对注入**（2026-11-21 对抗审计 P2-4）。
       *
       * `officeace-lock.ts:138` 声明了 `imminentWindowMs?: () => number`，
       * `:274` 用 `deps.imminentWindowMs?.()` —— 但这里原先把 `imminentWindowMs`
       * **漏了**（生产零注入）⇒ 锁定态的「临期」子窗口恒取全局默认 5 天，
       * 与用户在面板里设的 `imminentDays` 分叉。
       *
       * 这正是本 PR 在 `buddy-balance-selector.ts` 里刚修过的**同型缺陷**
       *（可选参数造成静默旁路：`windowMs` 接了、`imminentWindowMs` 没接）。
       *
       * ⚠️ 今天**零可观测后果**（`split.imminent` 尚无消费方），
       *    但一旦有人接上消费方，症状就是「面板说临期、锁却按 5 天判」。
       *    所以现在就补，别留给下一个人。
       */
      imminentWindowMs: () => resolveCreditWindow(OFFICEACE.id, safeCreditWindowReader(pool)).imminentDays * 24 * 60 * 60 * 1000,
      // 锁定判定要**逐账号**看余额 ⇒ 取全部启用账号（与未锁定取号同一份清单）。
      accounts: () => enabledOfficeAceAccounts()
        .map((entry) => ({ id: entry.id, credentialRef: entry.credentialRef })),
      /**
       * ★★★ **子代理起点分配**（2026-11-25）。
       *
       * 本家**自建选号** ⇒ 用户给子代理配的起点策略原先对它**静默无效、零报错**
       *（与 `codearts` 同形态）。注入池读能力后 `officeace-lock.ts`
       * 才能调共享的 `decideSubagentStart` 算起点。
       *
       * ⚠️ `pool` 天然满足 `SubagentStartPoolLike`（4 个方法全有），
       *    故直接传它，**不包一层适配**（那会是同一语义的第二份实现）。
       */
      subagentPool: pool,
      resolveUnlocked: resolveOfficeAceCredential,
      readCredential: (ref) => officeaceAuth.readCredential(ref, ctx.credentials as never),
      readStoredCredential: () => officeaceAuth.readStoredCredential(),
      /**
       * ★★★ **锁定态也要记「实际在用账号」**（2026-11-26 上游审计第二轮第 5 条）。
       *
       * ⚠️ 未锁定态由 `resolveOfficeAceCredential` 自己写（那是默认配置的主路径）。
       * ⚠️ 这里补的是**锁定态**那条腿 —— 它逐个 `classify` 后返回，不经过
       *    `getAvailableAccount`，所以必须由本回调上报。
       */
      reportActiveAccount: (sessionId, accountId) => {
        pool.setActiveAccount(OFFICEACE.id, sessionId, accountId)
      },
      // ⚠️ **必须带 ref**（云侧 V11 直读；缺了会回落果办客户端的全局单 cookie
      //    ⇒ 多账号判成同一份余额 ⇒ 按错误的余额决定「能不能烧永久积分」）。
      summaryOf: async (credential, ref) => {
        try {
          const summary = await officeaceAuth.fetchSubscriptionSummary(48, ref, credential)
          return summary === undefined
            ? { ok: false, error: '读不到订阅摘要（未登录 / 云侧查询失败）' }
            : { ok: true, summary }
        } catch (error) {
          return { ok: false, error: `订阅摘要查询失败：${String(error)}` }
        }
      },
    }),
    // ⚠️ **目录探测必须绕开锁定**（Gitee issue IKLTHB 第 ① 条的自查连带发现）：
    //    `credentialProvider` 在「锁定 + 只剩永久桶」时会抛错，而
    //    `listModels` 的调用方全都不接这个错（`dsh-llm` 直接 `await`）⇒
    //    症状是一串与锁定无关的：面板「读取模型列表失败」、`关闭供应商` 被
    //    `remoteError` 拒、聚合静默少一个候选、模型选择器分组消失。
    //    只读端点不扣积分，没有理由被锁定牵连；见适配器 `probeCredential` 的表。
    probeCredential: resolveOfficeAceCredential,
    // ⚠️ **图片输入桥**（2026-10-13）：deepseek-v4.1-flash / kimi-k2.6 实测支持
    //    多模态（1×1 PNG 探针通过）。漏接 = 用户发图后适配器报
    //    「需要附件服务」—— 图根本到不了模型。
    readImage: makeReadImage(ctx),
    // ⚠️ **必须注入**（同其余渠道）：宿主在「登录 / 点刷新积分」等时机调它把新凭据
    //    拉进来。漏接的症状是该渠道的账号永不过期 —— 用户重新登录后旧凭据仍被
    //    继续用，且日志里一个字都没有。
    // ⚠️ **必须走账号池**（与 gemini 同款，守卫用例断言）：OfficeAce 只有一个账号
    //    条目，但仍要先按 `getAvailableAccount(provider, '')` 从池里取 ——
    //    「池筛掉后回落到单凭据 `refresh()`」正是被 `trae-model-id-selection.spec.ts`
    //    断言禁止的失效形态（那个用例的判据是「续期拿到的 ref === 被限流账号的 ref」）。
    refresh: async () => {
      // ⚠️ 必须走账号池（与 gemini / loomy 同款，守卫用例断言）：OfficeAce 只有
      //     一个账号条目，但仍要从池里取 —— 「池筛掉后回落到单凭据 `refresh()`」
      //     正是 `trae-model-id-selection.spec.ts` 明文禁止的失效形态（判据是
      //     「续期拿到的 ref === 被该模型限流的那个账号的 ref」且 fallback 计数为 0）。
      const available = await pool.getAvailableAccount(OFFICEACE.id, '')
      if (available) {
        await officeaceAuthService.refreshAccountCredential(
          available.entry.credentialRef, pool, available.entry.id,
        )
        return
      }
      // ⚠️ 池被限流标记筛空时**不能回落 `refreshAll`**：那会让被限流的账号
      //    永远等不到续期（issue 的核心）。改为从池里直接取**第一个启用账号**。
      // ⚠️ `listAccountsByProvider` 是**同步**返回数组（不是 Promise）——
      //    给它接 `.catch()` 是类型错误。
      const all = pool.listAccountsByProvider(OFFICEACE.id)
      const first = all.find((entry) => entry.enabled !== false) ?? all[0]
      if (first !== undefined) {
        await officeaceAuthService.refreshAccountCredential(
          first.credentialRef, pool, first.id,
        )
        return
      }
      // 池里真的没有账号（尚未登录）⇒ 才允许续期那一份本机凭据。
      await officeaceAuth.refreshStoredCredential().catch(() => undefined)
    },
    // ⚠️ 必须注入：DSH 的模型目录是**推送式**的（客户端把 catalog 缓存在
    //    `status === 'ready'` 的短路 store 里，只在收到 `llm/adapters-updated`
    //    等事件时才重读）。不广播 = 注册成功、`listModels` 也正常，但模型选择器
    //    里**看不到分组**（真实症状 2026-10-12）。
    onCatalogLoaded: () => { ctx.emit('llm/adapters-updated') },
  })

  // ── Codely（Unity 团结引擎）──
  // ✅ **目录 + 推理都已接通**（2026-10-20）：推理走 HTTP 自签直连
  //    （`codely-sign.ts`，与官方 npm 包源码逐字节对拍通过），**不需要任何客户端**。
  //    目录侧 `GET /api/model-status`（Bearer）实测 200、8 个模型组，同样无需签名。
  //    ⚠️ 适配器**有账号池** ⇒ 推理初始选号与失败换号都走
  //    `pool.getAvailableAccount`（手动顺序 + 跳过限流中账号），下面的
  //    `credentialProvider` 只是池缺席时的兜底（测试桩路径）。
  const codelyAdapter = registerCodelyLlm(ctx, {
    // ⚠️ 门控 + 黑名单都走账号池（共享目录骨架 `createModelCatalog` 读它）：
    //    没有已登录的 Codely 账号 ⇒ `listModels` 如实返回空目录。
    accountPool: pool,
    // ⚠️ 兜底凭据源：按账号池里第一个启用账号的 ref 取（与 officeace / gemini
    //    同款）。凭据按 `credentialRef` 索引存于 DSH 凭据库，多账号才不会共用一份。
    //    读不到（未登录 / 解析失败）一律 `undefined` ⇒ 目录回退兜底表，不抛错。
    //    ⚠️ 生产路径（推理）走的是适配器内的池选号，这里只服务「无池」场景。
    credentialProvider: async () => {
      const entries = pool.listAccountsByProvider(CODERLY.id)
      const first = entries.find((entry) => entry.enabled !== false) ?? entries[0]
      if (first === undefined) return undefined
      return readCodelyCredential(credentialRef(first.credentialRef), ctx.credentials as never)
    },
    onCatalogLoaded: () => { ctx.emit('llm/adapters-updated') },
    // 图片字节桥接：上游**确实收图**（2026-10-20 实测 `codely-basic` 认得出 1×1 PNG
    // 的颜色）。接上 `readImage` 后带图请求走 `image_url` parts；不接则明确报
    // `UNSUPPORTED_CONTENT`（不静默丢图）。
    readImage: makeReadImage(ctx),
  })
  // 冷启动也广播一次：首次目录在注册后异步就绪，不补这一发就只能等用户重启。
  ctx.emit('llm/adapters-updated')

  /**
   * Codely 的续期实例（2026-10-22 A6 接线）。
   *
   * ⚠️⚠️ **三个必选依赖都必须传**，少一个都是静默失效：
   * - `credentials`：不传 ⇒ `refreshAccountCredential` 第一行就 `return`（续期一次都不发）；
   * - `writebackExpiry`：不传 ⇒ 池里 `expiresAt` 不回写，界面「有效期」停在旧值
   *   （officeace 记过同款）；
   * - `fetcher`：传真实 `fetch` 即可（默认值就是），故省略。
   *
   * ⚠️ `writebackExpiry` 必须走 `pool.updateAccount`（与各家同形）—— 直接写
   *   `credentialRef` 对应的凭据不行：那份凭据已在 `refreshAccountCredential`
   *   里写回过，这里只补「池条目的有效期字段」。
   */
  const codelyAuth = new CodelyAuth(ctx, {
    credentials: ctx.credentials as never,
    writebackExpiry: async (accountId, expiresAtMs) => {
      await pool.updateAccount(accountId, {
        // ⚠️ `ProviderAccountEntry.expiresAt` 是**毫秒数值**（`number`），不是 ISO 字符串
        //    —— 写成 `toISOString()` 会直接编译失败（TS2345）。
        ...expiresAtMs === undefined ? {} : { expiresAt: expiresAtMs },
      })
    },
  })

  // ===== OpenCode Zen（账号槽 + 匿名槽平权混合池）=====
  //
  // 形态与前面所有 provider 相同：进程内 LlmAdapter 直发远端，无子进程、无端口。
  // 两处独有语义：
  // 1. **身份 = 槽**：账号槽（手动粘贴的 API key，可各配代理）+ 匿名槽
  //    （凭证就是字面量 `public`，永远本机出口）。免费模型下全槽**平权**轮换，
  //    收费模型只走账号槽（匿名凭证只被服务端认作免费通道）。
  // 2. **每账号可配代理**：NAT 后的多台 PC 共享一个出口 IP，而 Zen 的匿名通道
  //    按出口 IP 限流 ⇒ 要真正分开只能给各账号各配一条出口（`opencode-proxy.ts`）。
  //
  // ⚠️ 指纹派生的**唯一作用是防关联**（opencode 协议层没有机器指纹），
  // 不参与配额计算 —— 换配额桶只能靠换 key 或换代理。
  // ⚠️ 版本探测**不能**在 apply 里 await（apply 是同步函数）：那会让插件启动
  // 阻塞最多 2 秒。改为**懒加载**：首个请求要发时才探测并缓存，探测失败直接
  // 用 `OPENCODE.defaultUserAgent`（UA 只是伪装维度，服务端未校验真实性）。
  const opencodeUA = lazyOpencodeUserAgent()
  const opencodeAdapter = registerOpencodeLlm(ctx, {
    identitySlots: async () => listIdentitySlots(
      await Promise.all(pool.listAccountsByProvider(OPENCODE.id).map(async (entry) => {
        const resolved = await ctx.credentials
          .resolve(credentialRef(entry.credentialRef))
          .catch(() => undefined)
        let parsed: { api_key?: string } = {}
        if (resolved !== undefined) {
          try {
            parsed = JSON.parse(resolved.value) as typeof parsed
          } catch {
            // 凭据损坏：回退到匿名凭证，让用户看到「凭据未配置」而不是整条崩掉
          }
        }
        const apiKey = parsed.api_key ?? OPENCODE.anonymousKey
        // ⚠️⚠️ **指纹代次必须以账号池为权威重算**（本任务最容易漏的一步）：
        // 「指纹」按钮只把 generation 写进账号条目
        // （`updateOpencodeFingerprintGeneration`），凭据里的 `fingerprint`
        // 仍是添加账号时的旧值。若直接透传凭据里的 fingerprint，代次涨了而
        // project id **纹丝不动** —— 用户点了「指纹」却什么都没换，且**不报错**，
        // 是最难排查的一类静默失效。
        //
        // ⚠️ **派生收敛在 `poolEntrySnapshot`（唯一实现）**：探测路径（账号卡片
        // 「重测」）也要造同一个投影，两处各写一份就会分叉 —— 而分叉的那一侧
        // 恰好没有用例挡（identity 选错只是让多个匿名通道指纹相同，**不报错**）。
        // 池字段是权威（`opencodeProxyFor` / `opencodeFingerprintGenerationFor`）。
        return poolEntrySnapshot({
          id: entry.id,
          apiKey,
          enabled: entry.enabled,
          proxy: pool.opencodeProxyFor(entry.id),
          generation: pool.opencodeFingerprintGenerationFor(entry.id),
        })
      })),
      // 取值一次即可：`listIdentitySlots` 要的是字符串，不是惰性函数。
      // 首次调用时可能还是产品默认值（探测在后台跑），后续请求才用真机版本 ——
      // 宁可前几次 UA 用兜底值，也不让插件启动阻塞在 2 秒的子进程上。
      opencodeUA(),
    ),
    // ⚠️⚠️ **必须有超时**（真机事故 2026-10-02）：桌面版到 opencode.ai 的
    // fetch 可能**永不 settle**（与同源的 remote.session 故障都是宿主网络问题）。
    // 没有超时 → `loadOpencodeCatalog` 的 try/catch 永远走不到 →
    // `listModels` 永不返回 → **模型列表与徽标同时空白**（用户报障）。
    // 有超时则超时后回退兜底表，UI 立刻可用（只是暂时看不到付费模型）。
    fetchRemoteCatalog: (slot, signal) => getChannelFetcher(OPENCODE.id, slot.id, {
      ...(slot.rawProxy === undefined && slot.proxy === undefined
        ? {}
        : { poolAccountProxy: slot.rawProxy ?? slot.proxy?.url }),
    })(`${OPENCODE.baseUrl}${OPENCODE.modelsPath}`, {
      headers: { authorization: `Bearer ${slot.apiKey}` },
      // 组合两个信号：调用方给的（取消）+ 自己的超时（防挂死）。
      signal: signal === undefined
        ? AbortSignal.timeout(OPENCODE_CATALOG_TIMEOUT_MS)
        : AbortSignal.any([signal, AbortSignal.timeout(OPENCODE_CATALOG_TIMEOUT_MS)]),
    }),
    // ⚠️⚠️ **2026-10-23 迁移：黑名单与「关闭供应商」已由共享骨架从账号池读走**
    //
    // 本家此前**手写** `listModels`，故需要分别传 `disabledModels` / `providerClosed`
    // 两个回调（IKP8OF 那次就是靠这两行兜住的）。用户定稿「实体 provider 一律走
    // 共享骨架」后，那两个字段**已删除** —— 现在唯一入口是本行传进去的池。
    // ⚠️ **不要把它们加回来**：那会重现「同一语义两套判据」（本仓库红线），
    // 并掩盖池没接上这类缺陷。
    accountPool: pool,
    markLimited: async (slotId, modelId, resetAtMs) => {
      // 匿名条目同样落盘：它是池里的一条普通条目，限额标记在面板可见、
      // 可用「重测/清除」恢复（早期把匿名槽当进程内状态，重启即丢）。
      await pool.updateModelRateLimit(slotId, modelId, resetAtMs)
    },
    warn: (message) => ctx.logger.warn(`[codearts-auth] ${message}`),
    // ⚠️ 图片字节桥接：Zen 有多个免费模型实测支持图片输入（big-pickle /
    // space-bunny-free / mimo-v2.6 / mimo-v2.5，2026-10-02 真机验证），
    // 模态由 `opencode-capability.ts` 按远端 models.dev 播报。
    // ⚠️ 不接 `readImageRequest`（缩放桥接）：Zen 免费通道对图片体积的
    // 限制**未实测**，不凭猜测加一层压缩（Qoder/Raccoon 是实测撞到体积
    // 限制才接的）。先发原图，撞到限制再按实测加。
    readImage: makeReadImage(ctx),
  })
  // 保证至少有一条匿名通道（零账号也能用免费模型）。
  //
  // ⚠️ **不 await**：`apply()` 是同步的（不能 await），而这里是异步 IO。
  // 走 fire-and-forget —— 它只是「补一条默认条目」，失败最坏结果是用户
  // 手动点「+ 添加匿名通道」，而 `listIdentitySlots` 每次请求都实时读池，
  // 补完立即生效，不需要等它。
  void ensureDefaultAnonymousSlot(
    (entry) => pool.addAccount(entry),
    (refName, value) => ctx.credentials.set(credentialRef(refName), value),
    () => pool.listAccountsByProvider(OPENCODE.id),
    // ⚠️ 判据是「池里有没有匿名条目」而不是「有没有账号」：用户若主动
    // 删光了匿名通道，那是明确选择，不该每次启动又塞回来（删除会像失灵）。
    () => pool.listAccountsByProvider(OPENCODE.id).some((e) => e.id.startsWith(`${OPENCODE.id}-anon-`)),
  ).then((id) => {
    if (id !== '') ctx.logger.info(`[codearts-auth] 已为 OpenCode 创建默认匿名通道：${id}`)
  }).catch((error: unknown) => {
    ctx.logger.warn(`[codearts-auth] 创建默认 OpenCode 匿名通道失败：${String(error)}`)
  })

  // models.dev 本地缓存：启动预热 + **定期刷新**（用户 2026-10-17）。
  //
  // ⚠️⚠️ 三条硬约定（第一条是 2026-10-02 的真机事故）：
  // 1. 渲染路径上**只读同步缓存**，永不 await 网络 —— 我最初在 `listModels`
  //    里 await 这个拉取，而它 5 MB / 慢则 1.4s、宿主网络异常时**永不返回**，
  //    于是模型选择器一直空白（用户报障「一直卡着」）。
  // 2. 拉取完成要**广播目录变更**：能力表是能力判定的来源，DSH 已经用
  //    「纯文本」渲染过一帧，不广播它不会重算（免费模型会一直显示不支持图片）。
  // 3. **全仓唯一直读点**是 `src/models-dev-cache.ts`：opencode 的能力表与
  //    cline 的目录补全都只读它那份磁盘缓存，不再各自直连（此前两处各一套
  //    直连 + TTL + ETag，既重复又让 5 MB 的请求在插件里发生两次）。
  //
  // 首次运行磁盘没缓存时，本次刷新可能晚于首帧几十秒；那段时间能力按纯文本、
  // 目录按本地兜底表保守处理（见各模块的降级注释）。
  primeModelsDev()
  // ⚠️ 走**唯一**的广播实现（`src/catalog-broadcast.ts`）：能力表是能力判定的
  // 来源，它一变就必须让客户端重读目录 —— 与十个适配器的「目录落地」同一语义，
  // 不该各写一份 emit（审计指出此处曾是内联实现，且 `ctx.logger.warn` 缺两级
  // 可选链：logger 缺席时会抛、仅被 catch 吞）。
  //
  // ⚠️ 归一缓存（`opencode-capability.ts` 的 `normalized`）必须在刷新后作废，
  // 否则它会继续用旧的归一结果 —— 那是「改了没用，重启才好」的形态。
  refreshModelsDev(() => { broadcastCatalogChanged(ctx) }, {
    onUpdated: () => { invalidateOpencodeCapabilities() },
    warn: (message) => ctx.logger?.warn?.(message),
  })
  // ⚠️⚠️ **定期刷新**（用户要求「定期读取 models.dev」）：改前只有启动时那一次，
  //   上游新增模型后**必须重启进程**才看得见（`TtlCache` 模块头记的就是这条
  //   缺陷的同型）。周期取 TTL 的一半（3 小时）—— 比 TTL 短才能保证「最坏
  //   情况下也只落后半个 TTL」，比 TTL 长则会让每次刷新都撞在 TTL 判据上而
  //   **真的发出请求**前就返回（那样等于没有周期刷新）。
  const modelsDevTimer = setInterval(() => {
    refreshModelsDev(() => { broadcastCatalogChanged(ctx) }, {
      onUpdated: () => { invalidateOpencodeCapabilities() },
      warn: (message) => ctx.logger?.warn?.(message),
    })
  }, Math.floor(MODELS_DEV_TTL_MS / 2))
  ;(modelsDevTimer as unknown as { unref?: () => void }).unref?.()
  // ⚠️ 回收：定时器必须随插件卸载而停，否则进程退出会被它挂住
  //   （与上面 `closeAllProxyDispatchers` 的回收并列，同款约定）。
  ctx.effect(() => () => { clearInterval(modelsDevTimer) })

  // ===== 余额读数的**磁盘缓存**接线（2026-11-20，用户要求「重启后积分也快」）=====
  //
  // ## 三个写盘时机（用户明确指定，**只有这三个**）
  //
  // | 时机 | 实现 |
  // |---|---|
  // | ① 启动后首次拉取成功 | `noteDiskReading` 置脏 ⇒ 下面那个 30 分钟定时器的**首次**触发就写 |
  // | ② 每隔 30 分钟 | `setInterval` |
  // | ③ 插件卸载（退出）时 | `ctx.effect` 清理钩子 |
  //
  // ⚠️ **不在每次读数后写盘**：徽标每 60 秒轮询一次 ⇒ 每天上千次写。
  // 而余额变化频率远低于此 —— 用户明确要求「减少不必要的缓存写盘」。
  //
  // ## ⚠️ 为什么用 `flushDisk` 而不是直接写
  //
  // `flushDisk` 内部判「有没有脏数据」（`dirty`）⇒ 没有新读数就**完全不写盘**
  // （空转的定时器不产生 IO）。
  //
  // ## ⚠️ 启动时先 prime 一次
  //
  // `primeFromDisk()` 把上次的读数读进内存镜像 ⇒ `balance-cache.ts` 的
  // `readDiskReading` 才能命中。**必须在这里调**：若等第一次 `read()` 惰性触发，
  // 那次读仍然要读盘（虽然是同步的、很快），而提前 prime 让它更早可用。
  //
  // ⚠️ 顺序：**先 prime 再挂定时器**（否则定时器的首轮可能早于 prime）。
  const primedBalanceCount = primeBalanceDiskCache()
  if (primedBalanceCount > 0) {
    // ⚠️ 只记**条数**不记具体账号（余额是敏感数据，日志里不该出现 id）。
    ctx.logger?.info?.(`[jet-hub] 余额磁盘缓存已载入 ${primedBalanceCount} 条（首屏免等网络）`)
  }
  const balanceDiskFlushTimer = setInterval(() => {
    // ⚠️ 返回值刻意忽略：写失败是静默的（缓存是纯优化，见 `balance-disk-cache.ts`）。
    flushBalanceDisk()
  }, BALANCE_DISK_FLUSH_INTERVAL_MS)
  // ⚠️ `unref()`：不拦进程退出（与上面 `modelsDevTimer` 同款）。
  ;(balanceDiskFlushTimer as unknown as { unref?: () => void }).unref?.()
  ctx.effect(() => () => {
    clearInterval(balanceDiskFlushTimer)
    /**
     * ★ **退出时补最后一次**（写盘时机 ③）。
     *
     * ⚠️ 这是「尽力而为」：`ctx.effect` 的清理钩子在**插件卸载**时跑，
     * 而 DSH 被任务管理器强杀 / 系统关机 / 崩溃时**不会触发**。
     * ⇒ 有 30 分钟定时器兜底（最坏丢 30 分钟内的变化，对余额完全可接受）。
     */
    flushBalanceDisk()
  })
  // ⚠️ 这里**不再**调 `registerOpencodeRpc`：opencode 的端点已并入
  // `registerJetHubRpc` 内部的 handleMethod（见 `opencode-rpc.ts` 模块头）。
  // 代理 dispatcher 是常驻连接池：插件卸载必须回收，否则进程退出会挂住。
  // ⚠️ 用仓库既有的 `ctx.effect(() => () => …)` 回收模式；cordis 的 Events
  // 里**没有** `dispose` 事件（`ctx.on('dispose', …)` 直接类型报错）。
  ctx.effect(() => () => {
    clearChannelAccountProxyLookups()
    void closeAllChannelTransports()
    void closeAllProxyDispatchers()
  })

  // 聚合 provider：一个规范模型名挂多渠道候选表，按临期积分自动选渠道、失败自动切换
  //（见 `aggregate-adapter.ts` 模块头）。注册放在全部 provider 适配器之后：
  // 它经 ctx.llm 公开路径委托目标适配器，且目录推导要读各渠道的 listModels。
  // ⚠️ 必须传 expiryProbe：不传则所有渠道都折算成 UNUSABLE ⇒ 聚合目录虽在，
  //    但任何请求都会报「没有任何可用候选」。
  //
  // ⚠️ 聚合 provider 必须**早于** `modelAdapters` 定义注册：那张表要引用本调用返回的
  //    适配器实例（`pruned(AGGREGATE_PROVIDER, aggregateAdapter)`）。而 `modelAdapters`
  //     又必须早于 `registerJetHubRpc`（后者要拿它做设置页目录）。故聚合的注册位置
  //     比 auto 更靠前 —— 这不是笔误。
  /**
   * **共享**的临期探针（aggregate 与 auto 用同一个实例）。
   *
   * ## ⚠️ 为什么必须共享（真实缺陷，对抗审计实测证伪）
   *
   * 初版这里**直接内联** `createExpiryProbe(...)`，而 `AutoAdapter` 内部**又建一个**
   * （它自己的 `expiryProbeInstance`）⇒ **两份独立的缓存实例**，后果：
   * ① 同一渠道被折算两次（白打两次上游余额接口）；
   * ② **缓存失效必须清两次** —— 而 `clear()` 若只清到一份，另一份仍会让
   *    「刚登录的账号最长 60 秒对路由不可见」（用户拿到误导性的
   *    「没有任何可用候选」，而它其实刚登录成功）。
   *
   * ⇒ 在装配层建**一个**，两个适配器都用它；`clear()` 一次即全部生效。
   *
   * ⚠️ **共享带来的一个语义松弛 —— 它**曾经**被判定为「无害」，那个判定是错的**
   *（真实缺陷，2026-10-07 探针实测证伪）：
   *    `AutoAdapter` 自己那份 `firstModelOf` 是「跳过被禁用 + 按倍率**挑最便宜**」，
   *    而这里共享的这个是「取目录**第一个**」。共享后**两个消费者都用后者**。
   *
   *    ⚠️ 旧注释的理由是「`firstModelIdOf` 的返回值只被当作 `probeModel` 传给取号器，
   *    **不参与折算结果的任何计算**」—— 前半句对，**结论错**：`probeModel` 确实不参与
   *    「最早失效时刻」这个数值，但它**参与账号池的限流过滤**
   *   （`getAvailableAccount` 按 `entry.modelRateLimits[modelId]` 过滤），
   *    而那正是「这个模型现在还能不能用」的判据。
   *
   *    ⇒ 实测（探针）：目录为 `[glm-5.3-flash, Deepseek-V4.1-Flash · x0.1]`、
   *    账号在 `deepseek-v4.1-flash` 上额度已尽时，auto **仍选中**
   *    `codearts/deepseek-v4.1-flash` —— 因为折算问的是 `glm-5.3-flash`
   *   （未被标记），按 modelId 的过滤整体失效，请求发出去必然
   *    `InferHub.4291.200 insufficient quota`。
   *
   *    ⚠️ **已修**：两个消费者现在都**显式按将要派发的真实模型**复核账号可用性
   *   （`auto-adapter.ts` 的 `hasUsableAccountFor`、`aggregate-adapter.ts` 的
   *    `filterByModelAvailability`）—— 判据仍只有一份（账号池的 `modelRateLimits`），
   *    这两个方法只是「问对模型」。
   *
   *    ⚠️ 若将来有人让折算逻辑**依赖** `probeModel` 的**具体取值**
   *   （如「按最便宜的模型查额度」），仍需让两个消费者各自传自己的实现。
   */
/**
 * **静态回退积分表**（无 deps 版工厂）—— 供 {@link fetchBalanceReading} 在
 * runtime 缺席时兜底。模块级常量：工厂是纯函数，表在进程内不变。
 *
 * ⚠️ 与端点侧（`jet-hub-rpc.ts`）/runtime 侧（下方 `creditsTable`）**同源同构**
 *（同一个 `createProviderCredits`），差异只在 deps：本表无 deps，loomy /
 * raccoon / zcode 的条目会退到「自由函数 + 全局 fetch」—— 但这三家**有**
 * runtime，永远先命中 runtime，实际走不到这里；本表实际服务的只有
 * 「balance:true 且无 runtime」的渠道（现役仅 codely）。一致性由
 * `credits-runtime-parity.spec.ts` 的「表键集合 === registry 派生」守卫兜住。
 */
const FALLBACK_CREDITS_TABLE = createProviderCredits()

/**
 * 共享缓存的**取数原语**（从 `credits.balances` 的查表分派里抽出的那一半）。
 *
 * ## ⚠️ 为什么必须与 `credits.balances` 用同一个函数（规格 §11-1 的核实结论）
 *
 * 两条路径（面板端点 / 聚合折算）取的是**同一个数**：只有共用同一份取数实现，
 * 「面板显示的余额」与「折算据此排序的余额」才不可能分叉。若各写一份，两边
 * 对同一份报文可能得出不同的 `error` / `extra` 口径（本仓库首条红线）。
 *
 * ⚠️ 取数**不含 self-heal**：续期留在 `credits.balances` / `credits.claimAll` 的
 * **端点入口**（规格 §5.7.1 末行）—— 折算路径触发填充时不该把续期开销带进发消息路径。
 * ⚠️ opencode / qoder 族 / officeace 的**特例短路仍在端点里**（它们不走本原语）：
 * 本函数只处理「查表分派」那一段（`creditsOf` + `fetchBalance(Detailed)`）。
 *
 * @returns 解析出的 `CreditBalance`（失败时抛错 ⇒ 缓存记成 `error` 读数）。
 */
async function fetchBalanceReading(
  pool: AccountPool,
  provider: string,
  entry: BalanceCacheEntry,
): Promise<unknown> {
  const runtime = runtimeOf(provider)
  // ⚠️⚠️ **runtime 缺席时回退到静态积分表**（真实缺陷，2026-10-19 实测打穿）：
  //    codely 是全仓首例「balance:true + 无 runtime」的渠道（channel:false、
  //    无 auth 服务 ⇒ `src/index.ts` 的注册循环里没有它 ⇒ 没有 ProviderRuntime）。
  //    本原语原先只认 runtime ⇒ 对 codely 恒抛 `unsupported provider: codely` ⇒
  //    缓存记成失败读数并**兼顶旧值 15 分钟**，面板积分行显示
  //    「本次查询失败，显示的是 … 的数据（unsupported provider: codely）」——
  //    而端点侧的表里明明有它（首次成功的那次读数正是端点表查出来的）。
  //
  //    回退表用**无 deps** 的工厂：codely 的原语是纯自由函数，不依赖任何
  //    auth 实例。⚠️ 有 runtime 的渠道**永远先命中 runtime**（含 loomy /
  //    raccoon / zcode 的实例 fetchImpl 路径），本回退只在「该声明了余额能力
  //    却没注册 runtime」的渠道上生效 —— 那正是本函数原本完全无法服务的形态。
  const impl = runtime?.credits ?? creditsOf(FALLBACK_CREDITS_TABLE, provider)
  if (impl === undefined) throw new Error(`unsupported provider: ${provider}`)
  if (entry.credential === undefined) throw new Error('凭据未提供')
  // ⚠️ `ProviderCallContext` 的三个字段与 `jet-hub-rpc.ts` 里那份**同形**
  //（那里是端点闭包内的注册实例，这里是装配层的实例；实现侧只需一个形状）。
  // ⚠️ 必须与端点那份**指向同一个池**，否则折算拿到的账号集合与面板看到的不一致。
  // ⚠️ `accountId` **必须带上**（Gitee issue IKLTZ2）：Gemini 折算路径要按账号
  // 取出口代理；漏了它 ⇒ 这条路径恒直连，症状是「面板能刷新、聚合折算却失败」。
  const callContext = {
    resolveCredential: (refName: string) => ctx.credentials.resolve(credentialRef(refName)),
    warn: (message: string) => ctx.logger?.warn?.(message),
    accountPool: pool,
    accountId: entry.id,
  }
  // ⚠️ `fetchBalanceDetailed` 优先（它带 `error` / `extra`，是既有端点的口径）。
  if (impl.fetchBalanceDetailed !== undefined) {
    const detailed = await impl.fetchBalanceDetailed(entry.credential, callContext)
    /**
     * ★ ZCode 的「有 note 的空额度」：`balance: null` + 无 `error` + `extra.zcodeQuotaNote`
     * 是一个**确定结论**（正常空额度 / 有可领计划），不是查询失败（双审 F3）。
     * 统一走 `balanceReadingFromDetailed`：把 `null` 与 `extra` 一起包装成
     * `BalanceFetchValue` 进共享缓存；其它 provider 的 `extra`（如 Gemini
     * `accountTier`）也一并随读数缓存。失败仍照旧抛错。
     */
    return balanceReadingFromDetailed(detailed)
  }
  if (impl.fetchBalance === undefined) throw new Error(`unsupported provider: ${provider}`)
  const balance = await impl.fetchBalance(entry.credential, callContext)
  if (balance === null) throw new Error('余额查询失败')
  return balance
}


  const sharedExpiryProbe = createExpiryProbe(pool, async (provider) => {
    const models = await ctx.llm.listModels(provider)
    return models[0]?.id
  }, {
    /**
     * ★ zcode 的**按模型额度**判定需要全部目录模型 id（2026-10-12）。
     *
     * 上游 `capabilities` 是**小写**（`glm-5.3`），而池过滤的键是目录形态的
     * **大写**（`GLM-5.3`）⇒ 必须用这张目录去比对，否则标记写进去永远不命中
     * （静默失效，见 `zcode-entitlements.ts` 的 `exhaustedModelsOf`）。
     *
     * ⚠️ **只对 zcode 求值**：其余 6 家不调这个函数（探针里是惰性的），
     *    故它们每轮**零额外目录读取**。这里仍加 `provider === ZCODE.id` 判断，
     *    是为了让「谁需要它」在装配层一眼可见。
     *
     * ⚠️⚠️ **本段接线此前零测试守卫**（2026-10-12 对抗审计实测）：
     *    把它整段删掉，4 个相关 spec **158 条全绿**，而生产行为会退化 ——
     *    判定范围只剩 `probeModel` 一个模型 ⇒ 「两个专属桶都烧光」时
     *    **第二个模型不被标记**，直选它仍会拿到已尽的账号。
     *    ⇒ 违反的是**需求 (C) 的规模**（判据对，范围错）。
     *    `tests/unit/zcode-model-entitlements.spec.ts` 的
     *    「真实装配」段现在驱动**这一段真代码**（从 `index.ts` 里取值，
     *    不手写 `[...CATALOG]` 桩）—— 删掉本段即红。
     */
    catalogIdsOf: async (provider) => {
      if (provider !== ZCODE.id) return []
      const models = await ctx.llm.listModels(provider)
      return models.map((model) => model.id)
    },
    /**
     * ★★ **共享余额读数**（2026-10-15，规格 §5.7）。
     *
     * ## 用户原话（本模块存在的理由）
     *
     * 「为什么不能更新账号积分用共享缓存，取号逻辑只是在调用缓存的时候取舍的问题，
     * 不影响刷新账号积分缓存呢，账号积分缓存是更底层基础设置，计算怎么取号是
     * 基础设施上的使用逻辑」
     *
     * ⇒ 这里注入的是**同一个** `balanceCache` 实例（`credits.balances` 端点用的是
     * 它）—— 于是 buddy 系四家的折算**吃同一份读数**，而不是各自再打一次上游。
     * 「只给可用账号」这一取舍由 `createExpiryProbe` 自己的取号逻辑决定
     *（它本来就只遍历可用账号），与缓存无关。
     *
     * ⚠️ 返回 `undefined` ⇒ **本次没有共享读数** ⇒ 实现方回落到自己发请求
     * （`fetchBalanceWithCache`，见 `aggregate-expiry.ts:275` 的契约）：
     * 折算的**可用性**不得依赖本缓存（否则缓存不可用会静默变成「该渠道折算恒 UNUSABLE」）。
     * ⇒ 而返回 **`null`** 是「结论：这个账号现在不可用」（`sharedPackageExpiry`
     * 对 `null` 判 `UNUSABLE`，且**不**回落重查）—— 下面那条正是这一格。
     */
    balanceOf: async (provider, accountId, credential) => {
      const reading = await balanceCache.readOne(provider, accountId, { credential })
      // ★★ **陈旧读数不得参与折算**（2026-10-18）。
      //
      // 读路径改成 stale-while-revalidate 后，缓存陈旧时折算会拿到**旧值**，
      // 而 `stale` 字段原先只在 `readStale` 里判（`balance-cache.ts` 的注释记着
      // 那个限制）⇒ 折算会**静默地长期用 10 分钟前的数字排序**。
      //
      // ⚠️⚠️ **必须返回 `null` 而不是 `undefined`**（实测确证，2026-10-18）：
      //   契约（`aggregate-expiry.ts:275`）与实现（`fetchBalanceWithCache`）都规定
      //   `undefined` = 「**本次没有共享读数**⇒ 回落到自己发请求」，`null` 才是
      //   「结论：不可用」。实测（mock `fetchCreditBalance` 成功）：
      //     - 返回 `undefined` ⇒ fallback **被调用 1 次**，折算返回**上游的值**（≠ UNUSABLE）
      //     - 返回 `null`      ⇒ fallback **0 次**，折算返回 `-1`（UNUSABLE）
      //   ⇒ 写 `undefined` 会得到「陈旧账号每次折算**多打一次上游请求**」，
      //     恰恰是本条要消灭的行为（且与「读路径一个请求都不发」相悖）。
      //
      // ⚠️ 与 officeace 分支的既有约定同构（`aggregate-expiry.ts:1141`：
      // 「`summary.stale === true` ⇒ 判 `UNUSABLE`」）。同一次改动在别处新增了
      // 这条、而面板出口把两天前的快照当实时余额显示，被审计记为
      // 「**同一份数据两层结论相反**」（`jet-hub-rpc.ts:5462`）——
      // 本行就是避免复发的那一腿。
      //
      // ⚠️ **有意的行为代价（如实登记）**：折算可能因陈旧读数而少一个候选渠道，
      // 用户表现为**聚合轮换里某个渠道暂时不出现**。这比「用 10 分钟前的数字
      // 排序」安全，且与 officeace 既有行为一致（用户 2026-10-18 明确接受）。
      if (reading.stale === true) return null
      return reading.error === undefined ? reading.value : undefined
    },
  })
  // ⚠️ 赋给上面的可变引用 ⇒ 账号入库时清空折算缓存（见那里的注释）。
  sharedExpiryProbeRef = sharedExpiryProbe

  // ===== 千问办公（国内 qwenwork / 国际 qwenworkintl）实例化与四协议适配器注册 =====
  const qwenworkAuth = new QwenworkAuth(ctx, { product: QWENWORK })
  const qwenworkintlAuth = new QwenworkAuth(ctx, { product: QWENWORKINTL })
  ctx.effect(() => () => { qwenworkAuth.stop(); qwenworkintlAuth.stop() }, 'jet-hub: qwenwork auth lifecycle')
  // 两站各自的「当前活跃账号 id」可变状态（各自闭包只读自己的那份，防串站）。
  const activeQwenworkAccountId = { activeAccountId: '' }
  const activeQwenworkIntlAccountId = { activeAccountId: '' }
  const qwenworkLlmDeps = {
    ctx,
    pool,
    resolveSubagentParent,
    throwIfAllAccountsRateLimited,
    readImage: makeReadImage(ctx),
  }
  const qwenworkAdapter = makeQwenworkLlmReg(QWENWORK, qwenworkAuth, { ...qwenworkLlmDeps, state: activeQwenworkAccountId })
  const qwenworkintlAdapter = makeQwenworkLlmReg(QWENWORKINTL, qwenworkintlAuth, { ...qwenworkLlmDeps, state: activeQwenworkIntlAccountId })
  const aliasHome = resolveJetHubHome(ctx)
  const aggregateAdapter = registerAggregateLlm(ctx, {
    // ⚠️ 聚合候选的模型级门禁必须六家都判：MINIMAX / MINIMAX_INTL 的按账号会员权限，
    //    #269 的 TRAE 账号级预过滤（会员模型按账号判断）与 #271 的 LobsterAI / AgnesCode
    //    双站过滤是并列关系，删掉任何一家都会静默 fail-open（聚合候选放行该家受限模型）。
    //    接线守卫见 tests/unit/trae-model-access.spec.ts 的 modelRoutable 六家断言。
    modelRoutable: (provider, model) => {
      if (provider === MINIMAX.id) return minimaxAccess.permitted(model, true)
      if (provider === MINIMAX_INTL.id) return minimaxIntlAccess.permitted(model, true)
      if (provider === TRAE.id) return traeAccess.routable(model)
      if (provider === LOBSTERAI.id) return lobsteraiAccess.permitted(model, true)
      if (provider === AGNESCODE.id) return agnescodeAdapter.routable(model)
      if (provider === AGNESCODE_INTL.id) return agnescodeIntlAdapter.routable(model)
      return true
    },
    aliases: aliasHome ? new AggregateAliases(aliasHome, msg => ctx.logger?.warn?.(msg)) : undefined,
    accountPool: pool,
    expiryProbe: sharedExpiryProbe,
    // ⚠️ **函数**而非快照（P2）：设置面板改了拒绝表后，**下一次请求**就要生效。
    //    传快照会让用户以为开关坏了（要重启插件才生效）。
    //    `pool.listAggregateRejections()` 返回进程内权威副本（与 state.json 同步）。
    rejections: () => pool.listAggregateRejections(),
    // ⚠️ 同样是**函数**（不是快照），理由与 `rejections` 完全相同：面板改完开关，
    //    下一次请求就要生效。三张表都是「同一枚开关的不同域」，故接线必须一起给
    //   （漏一个 ⇒ 该功能整个不生效，且**完全静默**：例如漏 `allowed` 时，
    //   用户手工打开的未接入候选仍会被判成「默认不参与」）。
    allowed: () => pool.listAggregateAllowed(),
    order: () => pool.listAggregateOrder(),
    orderMode: () => pool.listAggregateOrderMode(),
    catalogModels: (provider) => sharedRawModelCatalogsRef?.(provider),
  })
  // ⚠️ 赋给上面的可变引用 ⇒ 账号入库时**也**清候选序缓存（见那里的长注释：
  //    两个缓存不同，只清折算缓存会让「刚登录的账号」在 60 秒内仍不进候选序）。
  sharedChoiceCacheRef = aggregateAdapter
  // ===== Jet Hub RPC 注册 =====
  // Jet Hub「自动」：一个 `auto` 模型名用整池，按「积分最快作废」跨 provider 选型
  // （见 `auto-adapter.ts` 模块头）。注册放在全部 provider 适配器之后：它经
  // ctx.llm 公开路径委托目标适配器，目录/凭据此时均已就绪。
  //
  // ⚠️ 位置在 `modelAdapters` 表**之前**：那张表要收它的实例（见下面的
  //    `'jet-hub-auto'` 键），而 `usage.badge` 对 `jet-hub-auto` 的改写依赖它。
  // ⚠️ 上游 `ba10f4f` 重写 aggregate 时把这条接线一并删掉了 ⇒ 旧 auto 的徽标
  //    彻底消失（用户报障 2026-10-08「也没胶囊了？」）。这里补回来。
  const autoAdapter = registerAutoLlm(ctx, {
    accountPool: pool,
    // ⚠️ **与 aggregate 共用同一个探针**（真实缺陷，对抗审计实测证伪）：
    //    不传时 `AutoAdapter` 会**自建一份**，于是有两份独立缓存 ⇒
    //    ① 同一渠道被折算两次（白打两次上游余额接口）；
    //    ② 缓存失效要清两次，漏一次就让「刚登录的账号最长 60 秒对路由不可见」。
    expiryProbe: sharedExpiryProbe,
  })
  // provider → 适配器实例：Jet Hub「显示列表」需要 `listAllModels()`（不受用户
  // 黑名单影响的全量目录，带最终展示名/倍率）。DSH 的 `ctx.llm` 只保证
  // `listModels`，不透传自定义方法，故这里显式把实例传下去。
  //
  // ⚠️⚠️ **必须走 `withDeadModelPruning`，不能直接用 `registerXxxLlm` 的返回值**
  // （致命缺陷，2026-10-06 复审 !66 实测）：那些函数返回的是 `new XxxAdapter(...)`
  // —— **原始实例**，而 `registerAdapterIdempotent` 只把**代理**注册进了 `ctx.llm`。
  // 于是 `jet-hub-rpc` 的 `model.list` 先 `await llm.listModels()`（走代理，已剔除），
  // 紧接着又用本表的 `listAllModels()` **覆盖**成全量目录（走原始，**未剔除**）⇒
  // 已失效模型被加回设置页，PR 想修的「用户仍看到下架模型」原问题**完全没修到**。
  //
  // 这里复用与注册**同一个**包装函数，确保两条路径的可见性一致。
  // ⚠️ `codearts` 不在 `modelAdapters` 的常规形态里，但它同样需要该包装。
  //
  // ⚠️ 包装失败**不阻断启动**：回退到原始实例即可（它只是显示层的收敛）。
  const pruned = <T extends object>(
    provider: string,
    adapter: T,
    options?: { enabled?: boolean },
  ): T => {
    try {
      return withDeadModelPruning([provider], adapter, options)
    } catch (error) {
      ctx.logger.warn(`[jet-hub] ${provider} 的失效模型剔除包装失败，使用原适配器: ${String(error)}`)
      return adapter
    }
  }
  // ⚠️⚠️ 类型必须是 **`ModelCatalogSource`**，不能写成 `{ listAllModels() }`（二审 P3-1）。
  //
  //    写成「只带 `listAllModels` 的结构类型」是**合法赋值**（`catalogReadyForBulkWrite`
  //    是可选成员），所以 TypeScript **不会**报错。
  //
  // ⚠️ **但类型收敛只保护「必需」成员**（2026-11-05 三审回归面 P2-2 订正）：
  //    `catalogReadyForBulkWrite` 至今仍是**可选**成员（`src/jet-hub-rpc.ts` 的
  //    `ModelCatalogSource` 里带 `?`）⇒ 把它**改名或删除仍然是合法赋值、仍然零
  //    编译错误**。类型收敛的真实收益只有「必需成员 `listAllModels` 的签名不兼容
  //    会报错」这一条，**不要**据此以为「有类型保护了，不用加运行时守卫」。
  //    真正锁住接线的是行为级用例（`tests/unit/jet-hub-rpc.spec.ts` 里对
  //    `aggregate` 冷帧 `notReady` 的那组），**不是**这个类型别名。
  //
  //    本仓库「缺一处就静默失效」的形态已经复发过多次（`SELF_HEAL_REFRESHABLE_PROVIDERS`、
  //    `WIRED_EXPIRY_PROVIDERS` 等）⇒ 凡是「靠可选成员挂钩」的表，**判据必须打在
  //    行为上**，源码/类型级断言只能当辅助。
  const modelAdapters: Record<string, ModelCatalogSource> = {
    // `codearts` 是 registerCodeArtsLlm 返回的**适配器实例**（与 CodeArtsAuth
    // 服务实例 `service` 不同名，故这里可以简写）。
    codearts: pruned(CODEARTS_PROVIDER, codearts),
    buddy: pruned('buddy', buddyAdapter),
    workbuddy: pruned('workbuddy', workbuddyAdapter),
    lobsterai: pruned(LOBSTERAI.id, lobsteraiAdapter),
    qoder: pruned(QODER.id, qoderAdapter),
    qodercn: pruned(QODER_CN.id, qoderCnAdapter),
    trae: pruned(TRAE.id, traeAdapter),
    cline: pruned(CLINE.id, clineAdapter),
    loomy: pruned(LOOMY.id, loomyAdapter),
    raccoon: pruned(RACCOON.id, raccoonAdapter),
    minimax: pruned(MINIMAX.id, minimaxAdapter),
    minimaxintl: pruned(MINIMAX_INTL.id, minimaxIntlAdapter),
    autoclaw: pruned(AUTOCLAW.id, autoclawAdapter),
    // ⚠️ 国际版与国内版**同一套实现的两个实例**，但 provider id 不同 ⇒
    //    必须各自一条（与 minimaxintl 同款）。键是 provider id `autoclawintl`
    //    （全小写），值是变量 `autoclawIntlAdapter`（驼峰）。
    autoclawintl: pruned(AUTOCLAW_INTL.id, autoclawIntlAdapter),
    accio: pruned(ACCIO.id, accioAdapter),
    gemini: pruned(GEMINI.id, geminiAdapter),
    zcode: pruned(ZCODE.id, zcodeAdapter),
    opencode: pruned(OPENCODE.id, opencodeAdapter),
    // ⚠️ **本 fork 独有**（modelscope，2026-10-16）。必须进这张表：
    //    `provider.status` 的「已关闭」判据是 `total > 0 && disabled === total`，
    //    它读的是 `listAllModels()` 那份**不套黑名单**的全量目录。表里缺它 ⇒
    //    退化到 `llm.listModels`（已按黑名单过滤）⇒ 「关闭整个 provider」时
    //    漏写黑名单 ⇒ 出现「provider 显示已关闭、模型却仍可选用」的矛盾态。
    modelscope: pruned(MODELSCOPE.id, modelscopeAdapter),
    // ⚠️ 腾讯 Marvis（2026-11-09）：必须进这张表，理由与 modelscope / qiniu
    //    逐条相同（`provider.status` 的「已关闭」判据读的是不套黑名单的全量目录）。
    marvis: pruned(MARVIS.id, marvisAdapter),
    // ⚠️ TeleAgent（天翼 AI，2026-12）：静态九档目录，同样必须进本表 ——
    //    `provider.status` 的「已关闭」判据读的是 `listAllModels()` 全量目录。
    teleagent: pruned(TELEAGENT.id, teleagentAdapter),
    // Freecode（2026-12）：目录来自官方桌面端本地中继配置；无账号/凭据，仍须进本表
    // 供 `provider.status` 读取全量目录与关闭整个 provider 的黑名单逻辑。
    freecode: pruned(FREECODE.id, freecodeAdapter),
    // ⚠️ **本 fork 独有**（qiniu，2026-10-29）。必须进这张表，理由与 modelscope
    //    逐条相同：`provider.status` 的「已关闭」判据是 `total > 0 &&
    //    disabled === total`，读的是 `listAllModels()` 那份**不套黑名单**的全量
    //    目录。表里缺它 ⇒ 退化到已过滤的 `llm.listModels` ⇒「关闭整个 provider」
    //    时漏写黑名单 ⇒「provider 显示已关闭、模型却仍可选用」的矛盾态。
    qiniu: pruned(QINIU.id, qiniuAdapter),
    // ⚠️ MonkeyCode（2026-11-02）：必须进这张表，理由与 modelscope / qiniu 逐条
    //    相同 —— `provider.status` 的「已关闭」判据是 `total > 0 &&
    //    disabled === total`，读的是 `listAllModels()` 那份**不套黑名单**的全量
    //    目录。表里缺它 ⇒ 退化到已过滤的 `llm.listModels` ⇒「关闭整个 provider」
    //    时漏写黑名单 ⇒「provider 显示已关闭、模型却仍可选用」的矛盾态。
    //    ⚠️ 它的目录是「白泽远端 + 网关常量」两段合并（`mergeWithGatewayModels`）
    //    ⇒ 即便白泽目录拉失败也有 9 条网关常量兜底，不会出现 `total === 0`。
    monkeycode: pruned(MONKEYCODE.id, monkeycodeAdapter),
    // 豆包（doubao，2026-11-22）：网页端私有协议渠道，已接目录/适配器。
    doubao: pruned('doubao', doubaoAdapter),
    // ⚠️ 国际站同样必须进这张表：理由与国内站逐条相同 —— 「关闭整个 provider」
    //    依赖 `listAllModels()` 那份**不套黑名单**的全量目录，漏了会漏写黑名单。
    monkeycodeintl: pruned(MONKEYCODE_INTL.id, monkeycodeIntlAdapter),
    // ⚠️ AgnesCode（2026-11-19）：必须进本表 —— `provider.status` 的「已关闭」
    //    判据读的是 `listAllModels()` 那份**不套黑名单**的全量目录，表里缺它
    //    ⇒「关闭整个 provider」时漏写黑名单 ⇒「显示已关闭、模型仍可选用」。
    agnescode: pruned(AGNESCODE.id, agnescodeAdapter),
    agnescodeintl: pruned(AGNESCODE_INTL.id, agnescodeIntlAdapter),
    today: pruned(TODAY.id, todayAdapter),
    todayintl: pruned(TODAY_INTL.id, todayIntlAdapter),
    // ⚠️ 百智云同样必须进这张表：理由与 monkeycode 逐条相同 ——
    //    `provider.status` 的「已关闭」判据读的是 `listAllModels()` 那份
    //    **不套黑名单**的全量目录，表里缺它 ⇒「关闭整个 provider」时漏写
    //    黑名单 ⇒「provider 显示已关闭、模型却仍可选用」的矛盾态。
    baizhi: pruned(BAIZHI.id, baizhiAdapter),
    // ⚠️ QuWork（2026-12-08）：必须进本表 —— `provider.status` 的「已关闭」判据
    //    读的是 `listAllModels()` 那份**不套黑名单**的全量目录，表里缺它
    //    ⇒「关闭整个 provider」时漏写黑名单 ⇒「显示已关闭、模型仍可选用」。
    qurwork: pruned(QURWORK.id, qurworkAdapter),
    // ⚠️ DevEco Code（2026-12-12）：必须进本表 —— `provider.status` 的「已关闭」
    //    判据读的是 `listAllModels()` 那份**不套黑名单**的全量目录，表里缺它
    //    ⇒「关闭整个 provider」时漏写黑名单 ⇒「显示已关闭、模型仍可选用」。
    deveco: pruned(DEVECO.id, devecoAdapter),
    qwenwork: pruned(QWENWORK.id, qwenworkAdapter),
    qwenworkintl: pruned(QWENWORKINTL.id, qwenworkintlAdapter),
    magicrew: pruned(MAGICREW.id, magicrewAdapter),
    // MagiCrew 国际站（2026-11-01）：与国内版同款剪枝，目录/黑名单逻辑共用。
    magicrewintl: pruned(MAGICREW_INTL.id, magicrewIntlAdapter),
    // OfficeAce（华为 MaaS 云端直连）：目录静态 + 平台侧可用性，同其余渠道。
    officeace: pruned(OFFICEACE.id, officeAceAdapter),
    // AStudio（上游 MAAS 云端直连）：目录来自 model-manager 远端 + 兜底表，同其余渠道。
    astudio: pruned(ASTUDIO.id, astudioAdapter),
    // ⚠️ **codely 进本表但 `channel` 保持 `false`**（2026-10-20 修订，用户报障
    //    「面板模型 0」后的复核结论）：本表键守卫（`refresh-targets-derived.spec.ts`
    //    ⑦）允许 `EXTRA_KEYS` 显式例外（`aggregate` 是先例），而本渠道**必须**进表
    //    —— 与 modelscope 那条同因：`provider.status` 的「模型数 / 已关闭」判据读
    //    本表的 `listAllModels()`；「关闭整个 provider」也要靠它拿全量目录写黑名单。
    //    表里缺它 ⇒ 面板恒「模型 0」，且**模型选择器里的 8 个模型关不掉**（矛盾态）。
    //    进表 ≠ 假桩：适配器是真实的（目录来自实测 200 的 `/api/model-status`，
    //    `stream()` 显式报「推理通道尚未接通」）——守卫禁的是「用假实现应付判据」，
    //    不是「有目录没推理」这个真实过渡态本身。
    //    ① 键守卫侧：已在用例 ⑦ 的 `EXTRA_KEYS` 登记理由（channel:false 例外）；
    //    ② 推理侧：`channel: true` 会被三张派生守卫当成「应有 auth / 应进聚合
    //       目录 / 应可续期」，在推理与续期落地前**仍然不翻**（那是真要假桩的地方）。
    codely: pruned(CODERLY.id, codelyAdapter),
    // ⚠️ 聚合 provider 也必须进这张表（设计文档 §5.2 的必改点）：`jet-hub-rpc.ts` 的
    // `fullCatalogIds` **优先**用本表的 `listAllModels()`（不套黑名单的全量目录），
    // 缺失时才退化到 `llm.listModels(provider)` —— 后者已被适配器按黑名单过滤。
    // 于是「关闭整个聚合 provider」时只拿到**未被关闭的** id ⇒ 已关闭的模型漏写黑名单，
    // 而 `provider.status` 的判据是 `closed = total > 0 && disabled === total`
    // ⇒ 出现「provider 显示已关闭、模型却仍可选用」的矛盾态。
    // `pruned(...)` 会包上失效模型剔除；聚合已提供**同步** `listAllModels()`，满足契约。
    // ⚠️ 但聚合必须传 `enabled: false`（**完全不参与**该机制：不记录、**也不过滤**）
    //    —— 真实缺陷（全分支终审 C2 + 审计轮次二补修的残留面）。本机制是为
    //    「**编译期兜底快照**跟不上上游下架」设计的，而聚合层的目录是**动态推导**的
    //    （上游下架后下次推导自然消失）⇒ 既不需要记录，也不该被过滤。
    //    ① **记录**的危害：外层包装观察到的是 `aggregate` + **虚拟键**（实测），于是
    //       「某一个渠道没有该 realId」被记成「**整个规范模型**失效」，而它在其余渠道
    //       上完全可用；且恢复入口 `model.clearDead` 的 UI 在设置页 provider 面板里，
    //       而客户端 `PROVIDERS` **没有 `aggregate`** ⇒ **没有任何 UI 能恢复**。
    //    ② **过滤**的危害（补修的那半）：初版只跳过记录、仍保留过滤 ⇒ 若表里**已有**
    //       旧版本写下的 `aggregate` 记录（C2 修复前跑过一次就会有），虚拟模型**仍被
    //       隐藏**，且同样无 UI 可恢复 —— 实测探针确认（预置 `aggregate/m1` 后
    //       `listModels` 只返回 `['auto','m2']`）。
    //    ⇒ 传 `enabled: false` 让本函数**直接返回原适配器**，历史遗留记录被忽略。
    aggregate: pruned(AGGREGATE_PROVIDER, aggregateAdapter, { enabled: false }),
    // ⚠️ 旧 auto 也必须进这张表：`jet-hub-rpc.ts` 的 `usage.badge` 经它取
    //    「实际转发历史 / 预测 / 倍率」（见 `ModelCatalogSource.autoState`）。
    //    ⚠️ **不能**给 `registerJetHubRpc` 加第 17 个位置参数 —— 那条派生式不变量
    //    「客户端 PROVIDERS 条数 + 1 == 形参个数」会立刻变红（实测 10 条接线断言
    //    同时失败），而它正是为了防「位置错位 = 拿 A 的实例当 B 用」。
    //    ⚠️ 同样传 `enabled: false`：auto 是**动态**的单模型（真实目标由选型决定），
    //    「编译期兜底快照跟不上上游下架」那套记录/过滤机制对它没有意义。
    'jet-hub-auto': pruned(AUTO_PROVIDER, autoAdapter, { enabled: false }),
  }
  // ⚠️ 赋给上面的可变引用 ⇒ 聚合的 `refreshCatalog` / `updateProviderCatalog`
  //    能按 id 并回 `listAllModels()` 里的 `isFree`（宿主 `listModels` 会剥掉它）。
  sharedRawModelCatalogsRef = (provider) => {
    if (!Object.hasOwn(modelAdapters, provider)) return undefined
    return modelAdapters[provider]?.listAllModels?.()
  }

  /**
   * ★ **模型目录的后台刷新器**（用户 2026-10-18 的要求）。
   *
   * 「各个模型的模型列表缓存也要带定时更新，20 分钟更新一次，如果不更新随高峰低谷
   * 变化的积分消耗倍率是更新不到实际的倍率」
   *
   * ## ⚠️ 为什么必须建在 `modelAdapters` **之后**（位置不变式）
   *
   * 它要读那张表拿实例。早于建表 ⇒ 空表 ⇒ **目录永不刷新、且零日志**
   * （与 `wiredRefreshTargets()` 前身在 2026-10-15 踩的坑同型）。
   *
   * ## ⚠️ 为什么走 `modelAdapters` 而不是 `ctx.llm`
   *
   * `ctx.llm` 是 DSH 的公开面，**不认识** `refresh()`（那是本插件给目录契约加的可选成员）。
   * 而 `modelAdapters` 的每一项都是 `pruned()` 的 Proxy —— 它对**其余成员原样透传并绑定
   * `this`**（`src/dead-model-store.ts:748-749`），故新加的 `refresh()` 能自动透出来。
   *
   * ## ⚠️ 未实现 `refresh` 的 provider 必须跳过
   *
   * `opencode` 这类本地派生渠道（零网络）本就没有远端可拉。对它们空转会让
   * 「刷新器说跑了 9 家、实际只刷了 3 家」**完全静默**。
   */
  const catalogRefresher = createCatalogRefresher({
    listProviders: () => Object.keys(modelAdapters),
    refreshOf: (provider) => {
      const adapter = modelAdapters[provider] as { refresh?: () => Promise<void> } | undefined
      const refresh = adapter?.refresh
      // ⚠️⚠️ **`undefined` 只能表示「这家没有该成员」**（2026-10-20 修正）：
      //    刷新器据此统计「本轮几家真的参与」，**零参与即 warn**
      //    （见 `createCatalogRefresher` 的注释）。故**不要**写成
      //    `return adapter?.refresh?.()` —— 那会让「成员存在但同步返回 void」
      //    与「成员根本不存在」不可区分，统计随之失真。
      //    ⚠️ 而本仓库实测的失效形态恰恰是「成员根本不存在」：`be42b25` 给
      //    `createModelCatalog` 的 config 加了 `refresh` 回调，却**没有**把它
      //    转发成适配器实例的成员，而该提交的注释误以为 `pruned()` 的 Proxy
      //    会把它透出来（Proxy 只透传适配器**自己的**成员）。
      if (typeof refresh !== 'function') return undefined
      return Promise.resolve(refresh.call(adapter)).then(() => undefined)
    },
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
  })
  // ⚠️ 生命周期挂 `ctx.effect`，与插件一致（释放后停手）——
  //    与既有 `modelsDevTimer`、余额刷新器同款约定。
  ctx.effect(() => {
    catalogRefresher.start()
    return () => { catalogRefresher.stop() }
  })

  // ★ **活动徽标的窗口边界播报**（issue #101）。
  //
  // 徽标按「此刻」求值，但宿主缓存一次目录读取的结果 ⇒ 没有这条，窗口关闭后
  // 徽标最长挂满一个后台刷新周期（20 分钟），而那正是 issue 点名的「活动过期
  // 而用户仍按优惠期选择模型」。**播报是零网络的**（理由与三条判据见
  // src/promotion-edge-broadcast.ts 的头注）。
  //
  // ⚠️ 七家共用一个播报器、各自只交一个边界 getter：一条渠道算错不会让其余
  // 六家失去保鲜（nearestPromotionEdge 逐源 try/catch）。
  // ⚠️ 生命周期挂 ctx.effect（AGENTS.md：自建定时器必须回收，unref 不算回收）。
  const promotionEdgeBroadcaster = createPromotionEdgeBroadcaster({
    edgeSources: () => [
      () => buddyAdapter.nextPromotionEdgeAt(),
      () => workbuddyAdapter.nextPromotionEdgeAt(),
      () => qoderAdapter.nextPromotionEdgeAt(),
      () => qoderCnAdapter.nextPromotionEdgeAt(),
      // TRAE 的闲时窗口（真机 2026-11-17：工作日 00:00–09:00 / 12:00–14:00 /
      // 18:00–24:00 + 周末全天）。**带星期维度**，因此它的下一次边界可能要跨到
      // 7 天后 —— nextClockInstantMs 的搜索上界因此从 4 天放宽到 8 天。
      () => traeAdapter.nextPromotionEdgeAt(),
      // LobsterAI 的限时免费（官方客户端 asar 取证：`limitedFreeStartAt/EndAt` 是
      // ISO 字符串，客户端自己算最近边界 + setTimeout 重拉）。**绝对时刻**，
      // 无每日重复 —— 与 TRAE 的星期窗口不同，边界最多两天。
      () => lobsteraiAdapter.nextPromotionEdgeAt(),
      // Raccoon 的计费活动（`billing_discounts[].start_at/end_at`，ISO 带 `Z`）——
      // 同为**绝对时刻**。⚠️ 这条腿 2026-11-18 才接上：不接的话 end_at 到点后徽标
      // 要等下一次目录刷新（20 分钟）才消失，正是 issue #101 点名的那格。
      () => raccoonAdapter.nextPromotionEdgeAt(),
    ],
    fire: () => { broadcastCatalogChanged(ctx) },
    warn: (message) => ctx.logger?.warn?.(message),
  })
  ctx.effect(() => {
    promotionEdgeBroadcaster.schedule()
    // ⚠️ **为什么要再监听 llm/adapters-updated（而不只靠 fire 后自排）**：
    //
    // 首轮 schedule() 跑在 apply() 里，那一刻 buddy / workbuddy 的远端目录**还没落地**
    // （remoteModels 是 undefined ⇒ 边界 undefined），只有 Qoder / Qoder CN 的兜底表
    // 当场就能给出边界。⇒ 两家的**远端**活动要等到下一次重算才被看见。播报器自己
    // 只在「fire 过一次之后」重新求边界，而那可能已经是 10 小时以后。
    // 目录落地时插件本来就会 emit 同一个事件（RemoteCatalogGate 的 onLoaded ⇒
    // catalog-broadcast），所以监听它 = 「目录真的变了才重算边界」，零额外定时器。
    //
    // ⚠️ 另一条**边界情况**（不是本监听存在的主要理由，但它顺带兜住了）：
    // 若首轮四家**都**没有边界（自定义产品表里没有 promotion 之类），按判据 3
    // 播报器就停表，而停表后没有任何东西会再叫它 —— 直到下一次目录落地为止。
    //
    // 重入是安全的：fire ⇒ emit ⇒ 本监听 ⇒ schedule() 撤旧表重新求边界；
    // 已过去的边界被 nearestPromotionEdge 剔掉，MIN_EDGE_FIRE_GAP_MS 挡住同毫秒自旋。
    const stop = ctx.on('llm/adapters-updated', () => { promotionEdgeBroadcaster.schedule() })
    return () => {
      try {
        stop()
      } catch { /* 监听器本身抛错不该让停表半途而废 */ }
      promotionEdgeBroadcaster.stop()
    }
  })

  // 插件卸载前把签名缓存落盘：`stream()` 每次结束都 flush，但用户可能
  // 直接关掉 DSH 而上一轮的 flush 还在排队 —— 落一次盘几乎零成本，
  // 丢的却是「下一轮工具调用能不能带上签名」。
  ctx.effect(() => () => { void geminiSigStore.flush().catch(() => {}) })

  // 冷启动的**有界目录预热**（issue IKJVTF 的冷启动自愈半条）。
  //
  // 为什么必须有：首拉失败后适配器回落到**静态兜底表**，客户端把这份兜底目录
  // 缓存成 `status: 'ready'`（它只认宿主事件），而**没有任何东西会在冷却到期后
  // 再问一次** —— 只有用户主动打开设置页/切模型才可能触发下一次 `listModels`。
  // 于是「远端目录其实早已可达，只是没人再问」会一直持续到用户碰巧触发重读。
  //
  // ⚠️ **间隔必须大于 `RemoteCatalogGate` 的 30 秒失败冷却**，否则重试被闸门
  // 原样挡回、什么也不做（等于没预热）。该约束由 `catalog-prewarm.ts` 的
  // `CATALOG_PREWARM_DELAYS_MS` 与 `tests/unit/catalog-prewarm.spec.ts` 共同守着。
  //
  // ⚠️ 走 `ctx.llm.listModels` 而不是适配器私有方法：它会走完整路径
  // （账号门控 → `ensureRemoteModels` → 闸门），目录已就绪时是**零网络**的，
  // 且对 `withDeadModelPruning` 包装透明（直接拿原始实例会绕过那层收敛）。
  //
  // ⚠️ **不 await**：`apply()` 是同步函数，预热会发网络请求（与既有的
  // opencode 能力预热同款约定）。停止函数挂 `ctx.effect`，插件释放后停手。
  //
  // ---------------------------------------------------------------------------
  // ★★★ **2026-11-20：预热只挑「有账号」的 provider**（真实启动卡顿修复）
  //
  // ## 实测（33 个 provider，冷启动第 1 轮）
  //
  // ```
  // +     8ms  22 个 provider 全部完成
  // +  1289ms  workbuddy / codearts
  // + 12586ms  cline (12585ms)   ← 独占 12.5 秒
  // ```
  //
  // ## 根因
  //
  // `providers: Object.keys(modelAdapters)` 把**全部 33 个**都拿去预热，
  // 而其中大部分**根本没有可用账号**（本机实测：60 个账号只覆盖 10 家，
  // 其余 23 家一个账号都没有）。
  //
  // ⚠️ 骨架层 `ModelCatalog.listModels` **已有账号门控**
  // （`providerCatalogVisible` → `hasLoggedInAccount`），没账号时返回 `[]`。
  // 但**门控拦不住「门控自身的成本」**：
  //
  // 1. `hasLoggedInAccount` 要**逐个解析凭据**（`ctx.credentials.resolve`
  //    + `JSON.parse`）—— 它不发网络，但对**每个** provider 都要跑一遍；
  // 2. 凭据只要**能解析**就算「已登录」⇒ **停用的账号也会通过门控**
  //    （`enabled` 刻意不参与该判据，见 `hasLoggedInAccount` 的注释）；
  // 3. 通过门控后真的去拉远端目录 —— 本机 `cline` 的账号**已停用但凭据还在**
  //    ⇒ 它会完整走完「两个端点 + models.dev 6.47MB」的链路 ⇒ **12.5 秒**。
  //
  // ## 修法
  //
  // 预热前先用**同步**判据筛一遍：只预热「账号池里至少有一个**启用**账号」的
  // provider。理由：
  //
  // - 没有启用账号 ⇒ 用户此刻用不到这家 ⇒ 目录拉下来也没人看；
  // - 与页头「供应商开关」/ 模型选择器的可见性**同源**（都是「有没有启用账号」）；
  // - 纯同步（`listAccountsByProvider` 读内存副本），不引入异步开销。
  //
  // ⚠️ **刻意不用 `hasLoggedInAccount`**：它是异步的（逐个解析凭据），
  // 33 家筛一遍反而比预热本身还慢；而且它**不看 `enabled`** —— 正是本缺陷的
  // 成因之一（停用账号照样通过）。
  //
  // ⚠️ **代价（已确认接受）**：用户新登录/重新启用一个 provider 后，它的目录
  // 不在本轮预热里 ⇒ 要等下一次 `listModels`（打开设置页 / 切模型）才拉。
  // 那是**用户主动动作触发的**，不构成卡顿。
  //
  // ⚠️ 筛选逻辑抽在 `selectPrewarmProviders`（**纯函数**，可被单测直接断言）：
  // index.ts 无法单测（装配层），把它留在这里等于这段逻辑零守卫。
  const prewarmProviders = selectPrewarmProviders(
    Object.keys(modelAdapters),
    (provider) => pool.listAccountsByProvider(provider),
  )
  ctx.effect(() => startCatalogPrewarm({
    providers: prewarmProviders,
    warm: (provider) => ctx.llm.listModels(provider),
    logger: { warn: (message) => ctx.logger?.warn?.(message) },
  }))


  // ⚠️ **命名对象**（2026-10-08 改，原为 13 个位置参数）：位置参数下改顺序/插队
  // 都会**静默错位**（症状是「某个 provider 用另一个 provider 的凭据续期」），
  // 本仓库历史上因此复发 6 次。命名对象让错位在类型层面不可能，且新增 provider
  // 只加一个键。
  //
  // ⚠️ **键是 provider id `qodercn`，值是变量 `qoderCn`** —— 两者不同名是刻意的：
  // 键必须与 `entry.provider` 同形，否则按 id 取实例会落空（`authOf(auths, id)`，
  // 见 `jet-hub-rpc.ts` 的 `JetHubAuths` 注释）。本地变量名沿用既有惯例。
  // 写成 `qoderCn:` 会编译失败（接口没有该键），这正是我们要的。
  //
  // ⚠️ **分派现状**：`account.refresh` **已**改成 `authOf(auths, entry.provider)`
  // 查表分派（Task 2 完成，见 `jet-hub-rpc.ts` 的 `account.refresh` 分支）——
  // Task 9 引入命名对象时还在的那 13 个同构 `switch (entry.provider)` case
  // （含 `requireQoderFamily` 取 Qoder 同族实例那一处）**已整体删除**。
  // 上面「键必须是 provider id」那条约定正是该查表能命中 `qodercn` 的前提。
  // ===== 积分能力表（设计文档 §3.3 / Task 3）=====
  //
  // ⚠️ **只建一份，且只挂一个消费点**：`ProviderRuntime.credits` ——
  //    给**拿不到 `auths` 形参**的跨模块消费点（Task 5 的 `aggregate-expiry.ts`、
  //    Task 8 的 `account-probe.ts`）。
  //
  // ⚠️ `credits.balances` / `credits.status` **不再读这里**（2026-10-08 设计复审 C1）：
  //    它们由 `registerJetHubEndpoints` 从**已解构的 `auths`** 现造一张等价的表。
  //    原先本处还把它当第 5 个实参传给 `registerJetHubRpc`，那既是一个纯测试接缝
  //    （生产路径上两处传的是**同一批实例**、删掉实参行为不变），又是一个
  //    可选的**位置**形参 —— 在它之前插入新形参会**静默**错位（本仓库实测复发
  //    6 次的形态）。
  //
  // ⚠️ **两处是两个独立的 `createProviderCredits` 调用**（本处 + `jet-hub-rpc.ts`），
  //    故「有人改了一处忘了另一处」在原理上仍可能。防线是**两侧各自被钉在
  //    `PROVIDER_REGISTRY` 上**，而不是「只有一份所以不可能漂移」：
  //    - 本处的表 → `provider-runtime-wiring.spec.ts` 真跑 `apply()`，
  //      断言每个有余额能力的渠道 `runtimeOf(id).credits` 都**有余额方法**；
  //    - 端点侧的表 → `credits-runtime-parity.spec.ts` 的「表里的渠道集合 ===
  //      registry 里有余额能力、且非特例的渠道」（含带 deps 的形态）。
  //    两侧同源同构，故任一侧少一家都会被点名。
  //
  // ⚠️ 三家（loomy / raccoon / zcode）的余额查询走**各自 auth 实例**上的方法
  //    （实例可能带注入的 `fetchImpl`），故必须传实例 —— 重构前 RPC 就是这么调的。
  //    其余走自由函数 + 全局 fetch。
  const creditsTable = createProviderCredits({
    loomy, raccoon, zcode,
    // ⚠️ LobsterAI 的 `clientVersion` 是签到**必填**参数且**动态**解析（带 TTL 缓存）
    //    —— 故传**惰性**解析器，不能先 await 成一个常量（那会让「缓存过期后拿到
    //    新版本」失效）。见 `ProviderCreditsDeps.lobsteraiClientVersion`。
    lobsteraiClientVersion: () => lobsterai.resolveClientVersion(),
    // ⚠️ Gemini 的按账号 fetcher（Gitee issue IKLTZ2）：**折算路径**也要走代理，
    // 否则「面板能刷新、聚合候选却恒折算失败」。
    geminiFetchFor: geminiFetchForAccount,
    // ⚠️⚠️ **MiniMax 国际站的按账号 fetcher**（PR !145 审计 P0 修法，真实缺陷）：
    // 与上面 `geminiFetchFor` **逐格同因** —— 积分行是用户点一下就等的主路径，
    // 而 `agent.minimax.io` 按出口 IP 国别分流（大陆直连恒 307 → 中国站 → 401）。
    // 不接它 ⇒ 用户配好代理后对话能用、**积分行却仍报「余额查询失败」**，
    // 症状与 issue IKMEVG 逐字相同（PR !145 当时只接了选号器，本文件这处漏了）。
    minimaxIntlFetchFor: minimaxIntlFetchForAccount,
    // DevEco 余额查询使用同一按账号网络路由。
    devecoFetchFor: (accountId) => getChannelFetcher(DEVECO.id, accountId),
  })
  /**
   * **一次性奖励**能力表（Loomy 新手任务 / raccoon 登录奖励）。
   *
   * ⚠️ 与 `creditsTable` 同款：两处（本处 + `jet-hub-rpc.ts`）是两个独立调用，
   *    防线是**两侧各自被钉在 `PROVIDER_REGISTRY` 上**，而不是「只有一份」。
   */
  const onboardingTable = createProviderOnboarding({ loomy, raccoon })

  /**
   * **临期折算**能力表（供聚合 / auto 的候选排序）。
   *
   * ⚠️ 与 `creditsTable` / `onboardingTable` 的关键区别：本表是**唯一**的一份，
   *    且它的消费点**只有** `ProviderRuntime.expiry` —— 没有任何端点侧副本
   *    （那两个域各有第二份「从 `auths` 现造」的表，本域没有：它的消费者是
   *    `src/aggregate-expiry.ts`，那是个拿不到 `auths` 形参的独立模块）。
   *
   * ⚠️ 表**建在 `src/provider-expiry.ts`**（而不是内联在这里）：几十处既有用例
   *    直接构造 `createExpiryProbe` / `AggregateAdapter`、**不调 `apply()`**，
   *    它们要验折算**值**（TTL 缓存 / 取全部账号 / `clear()`）就必须让 runtime 里
   *    有**真实**实现。表若内联在此，那些用例只能各写一份自己的映射 ⇒
   *    「同一语义两套判据」（本仓库首条红线）。生产与单测**共用同一份**。
   *
   * ⚠️ **只挂「已接入临期折算」的渠道**（`expiry` 域存在即已接入）——
   *    **刻意不在此写数字、也不抄名单**：同一事实的多份抄写必然漂移（见本文件下方
   *    `probeById` 那段教训）。`WIRED_EXPIRY_PROVIDERS` 与它的一致性由
   *    `tests/unit/expiry-runtime-parity.spec.ts` 真跑 `apply()` 锁死：
   *    未接入的渠道**不该**出现在聚合候选里。返回 `UNUSABLE` 也会被剔除，
   *    但让它压根不进目录更诚实 —— 见 `aggregate-expiry.ts` 的长注释。
   *
   * ⚠️ **这里挂的是「选哪个原语」，不是原语本身**：各家的 `*Expiry` 原语
   *    （判据与量纲各异）原样保留在 `aggregate-expiry.ts`
   *    （设计文档 §3.5.3 / §3.6 的边界）。
   *
   * ⚠️ 用 `expiryOf` 而非下标（原型链键误判），与 `creditsOf` 同因。
   */
  const expiryTable = createProviderExpiry({
    lobsteraiFetchFor: id => guardedLobsteraiFetch(pool, id),
    // ⚠️⚠️ **按账号出口必须在这里也接**（PR !145 审计 P0 修法）。
    //    `credits` 与 `expiry` 是两个独立消费域：
    //    只接 credits 那处 ⇒ 积分行能刷新、**聚合候选却恒折算失败**；
    //    只接 expiry 那处 ⇒ 反过来。
    //    ⇒ 两条腿缺一不可。
    //    ⚠️ 惰性（按 `accountId` 现取），不能固化成一份 fetcher。
    minimaxIntlFetchFor: minimaxIntlFetchForAccount,
    // ⚠️⚠️ **Qoder 的按账号出口同样必须在这里接**（2026-10-25 审计 A2-17）。
    //    上面那条注释讲的「两条腿缺一不可」，本 PR（`618a090` 的四条腿）恰好
    //    又漏了这一处：推理/搜索/选号/登录都接了代理，**折算这处没接**
    //    ⇒ 国际版在墙外折算恒失败 ⇒ `UNUSABLE` ⇒ 被 `rankCandidates` 剔除
    //    ⇒ **用户在聚合轮换列表里永远看不到 qoder / qodercn**，零报错、零日志，
    //    而面板（走选号器那条腿）看起来完全正常。
    //    ⚠️ 与 minimax 分两个键（两家的解析器是不同实例，合成一个会让
    //    「只接了一家」静默通过）。
    qoderFetchFor: qoderFetchForAccount,
  })


  // ===== 能力注册表（设计文档 §3.3）=====
  //
  // ⚠️ **本段是前瞻接线**（2026-10-08 调序后修正）：`account.refresh` 的分派
  //    **不走**这张表 —— 它查 Task 9 引入的 `auths` 形参（见 `jet-hub-rpc.ts` 的
  //    `authOf`）。本表是给**真正跨模块**的消费点用的：Task 5 的
  //    `aggregate-expiry.ts` 与 Task 8 的 `account-probe.ts` ——
  //    那两个模块拿不到 `auths` 形参。
  //
  // ⚠️ 仍必须在**所有 provider 实例都已创建之后**注册：实例要先存在。
  //
  // ⚠️ 注册的是**引用**，不是快照：`registerProviderRuntime` 只记 Map 条目，
  //    各 auth 实例的后续状态变化（凭据缓存、队列）对它透明。
  //
  // ⚠️ 这里**不注册 opencode**（它没有续期概念）与 aggregate / auto
  //    （虚拟 provider，无账号无凭据）。它们的 runtime 只有 descriptor。
  //    ⚠️ opencode 的积分也**不在** `creditsTable` 里（它的余额是本地派生的
  //    通道可用性、零网络，作为特例留在 `credits.balances` 里短路）。
  /**
   * OfficeAce 的 auth **不是 `Service` 子类**（它导出的是纯函数集合，没有实例
   * 状态需要挂到 cordis 服务上）。但仓库的统一 auth 契约（`JetHubAuthLike`）
   * 与多条守卫用例都按 **`ctx.<provider>Auth` 服务名**取实例 —— 故这里显式
   * 把命名空间包成一个服务形状的对象。
   *
   * ⚠️⚠️ **必须「复制」模块导出，不能手工枚举**（2026-10-13 事故）：
   *    早先这里是手写的一份方法清单，`persistLogin` 加入后忘了同步 ⇒
   *    `login.poll` 调 `auths.officeace.persistLogin` 得到 `undefined`，
   *    被 catch 成「登录交换失败」—— 用户看到的是**授权完却登录失败**，
   *    而日志里只有一句被吞掉的类型错误。手工枚举的清单**必然**漂移。
   *
   * ⚠️ **不能用 `Object.create(officeaceAuth)` 继承**：赋值会沿原型链走到
   *    模块命名空间的 getter-only 属性，照样抛
   *    `Cannot set property … which has only a getter`（已实测证伪）。
   *    故一次性展开复制 —— 模块导出是静态函数，复制的是引用，不会失效。
   *
   * ⚠️ **不能直接挂模块命名空间**：同上，getter-only 会让守卫用例的 spy 崩溃。
   */
  const officeaceAuthService: typeof officeaceAuth = { ...officeaceAuth }
  // ⚠️ 以下几个需要注入 `ctx.credentials`（多账号根）：凭据存在 DSH 凭据库里
  //    按 ref 索引。不传 ⇒ 走兼容文件 `session.json`，那份是**所有账号共用**
  //    的，续期会串号（2026-10-13 改造）。
  Object.assign(officeaceAuthService, {
    refreshAccountCredential: (refName: string, pool: unknown, accountId: string) =>
      officeaceAuth.refreshAccountCredential(refName, pool as never, accountId, ctx.credentials as never),
    /**
     * 批量续期：**复用 `officeace-auth.ts` 的 `refreshAccountList`**，
     * 只把「续期某一个账号」分派到本对象的 `refreshAccountCredential`。
     *
     * ⚠️⚠️ **不要再抄一份遍历逻辑**（IKLPTZ 的真实成因）：这里原先逐字复制了
     * 模块里的那份，连注释都一样，于是「把同步的 `listAccountsByProvider`
     * 当 Promise 用」这个误判被**复制了两遍**，一个 bug 要修两处、测试也要
     * 覆盖两处。收成一份之后，`refreshAccountList` 的签名就是唯一真源。
     *
     * ⚠️ **不得直接挂模块函数 `officeaceAuth.refreshAll`**：那份走的是**没有
     * `ctx.credentials`** 的兼容文件腿，多账号下会串号（2026-10-13 改造）。
     * 这里必须走本对象 —— 它的 `refreshAccountCredential` 才注入了凭据库。
     *
     * ⚠️ 守卫用例（`provider-runtime-wiring.spec.ts`）的判据是「布桩在
     * `ctx.officeaceAuth.refreshAccountCredential` 上，然后断言 `refreshAll`
     * 打到它」。故这里**必须**经 `officeaceAuthService` 取方法（走本对象），
     * 绕开它去调模块函数 ⇒ spy 收不到，用例静默少一家覆盖。
     */
    refreshAll: (pool: unknown) => officeaceAuth.refreshAccountList(
      pool,
      (account) => officeaceAuthService.refreshAccountCredential(
        account.credentialRef, pool, account.id,
      ),
    ),
  })
  {
  /**
   * OfficeAce 的 auth 服务形状包装（`officeaceAuthService`）—— 定义在下方
   * 的能力注册段里。它必须与 `ctx.provide("officeaceAuth", …)` 及
   * `registerJetHubRpc` 的 `auths.officeace` 是**同一个对象**（守卫用例布桩在
   * ctx 上，两处各建一个会让 spy 收不到调用；理由见定义处注释）。
   */
    const registry: ReadonlyArray<readonly [string, JetHubAuthLike]> = [
      ['codearts', service],
      ['buddy', buddy],
      ['workbuddy', workbuddy],
      ['lobsterai', lobsterai],
      ['qoder', qoder],
      ['qodercn', qoderCn],
      ['trae', trae],
      ['cline', cline],
      ['loomy', loomy],
      ['raccoon', raccoon],
      ['minimax', minimax],
      // ⚠️ MiniMax Code 国际版：与 `minimax` **共用同一个 `MinimaxAuth` 类**，
      //    故键与值都是它自己那个实例（`minimaxintl`）。写成 `minimax: minimaxIntl`
      //    这类错位会让国际站账号的续期去刷国内站凭据（同族串接，本仓库复发过 6 次）。
      ['minimaxintl', minimaxIntl],
      ['zcode', zcode],
      ['gemini', gemini],
      // OfficeAce（华为 MaaS 云端直连）：值是 **auth 服务形状的包装对象**
      //（`officeaceAuthService`，不是 Service 实例）—— 必须与
      // `ctx.provide('officeaceAuth', …)` 及 `registerJetHubRpc` 的
      // `auths.officeace` 是**同一个对象**，否则守卫用例布在 ctx 上的 spy
      // 收不到本循环的调用（实测症状：`续期没有分派到它自己的实例（实际：无）`）。
      ['officeace', officeaceAuthService as unknown as JetHubAuthLike],
      ['autoclaw', autoclaw],
      // ⚠️ AutoClaw 国际版：与 `autoclaw` **共用同一个 `AutoclawAuth` 类**，
      //    故键与值都是它自己那个实例（`autoclawIntl`）。写成 `autoclaw: autoclawIntl`
      //    这类错位会让国际站账号的续期去刷国内站凭据（同族串接，本仓库复发过 6 次）。
      //    漏加这一行 = 它不进注册表 ⇒ 续期/积分/探测三条链路**全部静默失效**
      //    （`provider-runtime-wiring.spec.ts` 会点名 `autoclawintl 未注册`）。
      ['autoclawintl', autoclawIntl],
      ['accio', accio],
      // AStudio（讯飞 AstronStudio）：值是 AstudioAuth 服务实例 —— 它已在构造时
      // provide 自己（服务名 astudioAuth），必须与 registerJetHubRpc 的 auths.astudio
      // 是**同一个对象**，否则守卫用例布在该实例上的 spy 收不到本循环的调用。
      // 实测签名可结构化匹配 JetHubAuthLike（refreshAccountCredential(refName, pool?,
      // accountId?) 的可选形参可接收必填实参；refreshAll(pool) 完全一致），
      // 故**不需要**上面 officeace 那样的 as unknown as JetHubAuthLike 包装。
      ['astudio', astudio],
      // ⚠️ **本 fork 独有**的 provider（上游 rc.11 仍无 modelscope）。
      //    漏加这一行 = 它不出现在注册表里 ⇒ 续期/积分/探测三条链路全部静默失效。
      ['modelscope', modelscope],
      // ⚠️ **本 fork 独有**的 provider（qiniu，2026-10-29）。
      //    漏加这一行 = 它不出现在注册表里 ⇒ 续期/积分/探测三条链路全部静默失效
      //    （`provider-runtime.ts` 的注册表是按本数组逐个 `registerProviderRuntime`
      //    建的；主循环本身不需要改）。
      ['qiniu', qiniu],
      // ⚠️ MonkeyCode（2026-11-02）：漏加这一行 = 它不出现在注册表里 ⇒
      //    续期 / 积分 / 探测三条链路全部**静默失效**（`provider-runtime.ts` 的
      //    注册表是按本数组逐个 `registerProviderRuntime` 建的，主循环本身
      //    不需要改）。
      ['monkeycode', monkeycode],
      // ⚠️ 国际站必须**单独一行**（2026-11-02）：`provider-runtime-wiring.spec.ts`
      //    与续期/积分/探测三条链路都按 provider id 取实例，漏了它 = 国际站账号
      //    的过期检测、积分刷新、重测按钮全部静默失效（与 magicrewintl 同型）。
      ['monkeycodeintl', monkeycodeIntl],
      // ⚠️ 百智云（2026-11-02）：漏加这一行 = 它不出现在注册表里 ⇒
      //    续期 / 积分 / 探测三条链路全部**静默失效**（`provider-runtime.ts`
      //    的注册表是按本数组逐个 `registerProviderRuntime` 建的）。
      ['baizhi', baizhi],
      // ⚠️ QuWork（2026-12-08）：漏加这一行 = 它不进 runtime 注册表 ⇒
      //    续期 / 积分 / 探测三条链路全部**静默失效**（面板 RPC 报 unknown provider）。
      ['qurwork', qurwork],
      // ⚠️ DevEco Code（2026-12-12）：有真实续期端点（长期 JWT → access），
      //    漏加这一行 = 它不进 runtime 注册表 ⇒ 启动首轮 + 每 30 分钟的批量续期
      //    与 `account.refresh` 分派全部**静默失效**（日志零字）。
      ['deveco', deveco],
      // ⚠️ 腾讯 Marvis（2026-11-09）：必须**单独一行**。漏加 = 它不进注册表
      //    ⇒ 续期 / 积分 / 探测三条链路全部**静默失效**。
      //    ⚠️ 位置：必须在 `['magicrew', …]` 之前（与 registry 声明序一致）。
      ['qwenwork', qwenworkAuth],
      ['qwenworkintl', qwenworkintlAuth],
      ['marvis', marvisAuth],
      // ⚠️ 超级麦吉（Magicrew，2026-10-29）：值必须是 `registerJetHubRpc` 的
      //    `auths.magicrew` 是**同一个对象**，否则守卫用例布在该实例上的 spy
      //    收不到本循环的调用（本仓库复发过 6 次）。
      //    漏加这一行 = 它不进注册表 ⇒ 续期/积分/探测三条链路全部静默失效。
      ['magicrew', magicrewAuth],
      // ⚠️ 国际站必须**单独一行**（2026-11-01）：`provider-runtime-wiring.spec.ts`
      //    与续期/积分/探测三条链路都按 provider id 取实例，漏了它 = 国际站账号
      //    的 token 永不过期检测、积分永不刷新、重测按钮点了没反应（全静默）。
      ['magicrewintl', magicrewIntlAuth],
      // ⚠️ AgnesCode（2026-11-19）：两站**各占一行**。这个循环是
      //    `registerProviderRuntime` 的唯一入口 —— 漏一行 = 该站不进 runtime 表
      //    ⇒ 续期 / 积分 / 探测三条链路全部静默失效（面板一切 RPC 报
      //    `unknown provider`）。
      ['agnescode', agnescode],
      ['agnescodeintl', agnescodeIntl],
      ['today', today],
      ['todayintl', todayIntl],
    ]
    for (const [id, auth] of registry) {
      const descriptor = descriptorOf(id)
      if (descriptor === undefined) {
        // ⚠️ 不静默跳过：registry 与这里的清单漂移会表现为「某个 provider 的功能没了」。
        ctx.logger?.warn?.(`[jet-hub] provider registry 缺少声明：${id}`)
        continue
      }
      // ⚠️ 返回值必须判：`false` 表示「已存在、跳过了本次」——
      //    那发生在 **fiber 重启竞态**（新 apply 与旧 dispose 交错），是正常现象，
      //    记一条 info 即可（不是错误）。静默忽略会让「某个 provider 的注册被跳过」
      //    在日志里无痕。
      const registered = registerProviderRuntime({
        descriptor,
        auth: {
          // ⚠️ 只传三个参数、顺序固定 —— 各家的 `refreshAccountCredential` 签名一致
          //（本插件的统一 auth 契约）。包一层而不是直接挂方法引用：直接挂会让
          // `this` 丢失（各家方法内部用 `this.product` / `this.ctx`）。
          refreshAccount: (refName, pool, accountId) =>
            auth.refreshAccountCredential(refName, pool, accountId),
          // ⚠️ **每个会写限流标记的家都要挂**：漏一家 ⇒ 该家凭据**永不自动续期**，
          //    而症状是「每隔一段时间就要重新登录」，且日志里一个字都没有。
          // ⚠️ **真正锁住这件事的只有 `provider-runtime-wiring.spec.ts`**
          //    （它真跑 `apply()`，再逐个驱动 `auth.refreshAll` 并断言打到
          //    **自己那个**实例）。2026-10-08 独立复审修正原注释：它原先点名
          //    `refresh-targets-derived.spec.ts` 与 `refresh-bootstrap-wiring.spec.ts`
          //    各有一条 —— 实测**两者都不 import `index.ts`**，
          //    它们注册的是**自己的桩**再断言桩，改坏本段循环它们照样全绿
          //    （`refresh-targets-derived.spec.ts` 的用例⑦ 现锁的是
          //    `modelAdapters` 的键，与本段无关）。
          // ⚠️ 包一层而不是直接挂方法引用：直接挂会让 `this` 丢失
          //   （各家 `refreshAll` 内部用 `this.product` / `this.ctx`）。
          refreshAll: (pool) => auth.refreshAll(pool),
        },
        // ⚠️ `creditsOf` 而非 `creditsTable[id]`：`in`/下标会命中原型链上的键
        //（如 `constructor`），与 `jet-hub-rpc.ts` 的 `authOf` 同因。
        // ⚠️ qoder 系**没有** credits 条目（形态不匹配，是特例），故这里
        //    对它们是 `undefined` —— 如实表达「该渠道不在表里」。
        credits: creditsOf(creditsTable, id),
        // ⚠️ 与 credits 同法：`onboardingOf` 而非下标（原型链键误判）。
        // ⚠️ 只有 loomy / raccoon 有条目 —— 其余如实为 `undefined`。
        onboarding: onboardingOf(onboardingTable, id),
        // ⚠️ 与 credits / onboarding 同法：`expiryOf` 而非下标（原型链键误判）。
        // ⚠️ 只有**已接入临期折算**的渠道有条目 —— 其余如实为 `undefined`
        //    （那是「未接入」的诚实表达：`credentialExpiry` 据此返回 `UNUSABLE`）。
        //    ⚠️ `WIRED_EXPIRY_PROVIDERS` **不**从这里派生（它是编译期常量），
        //    两者的一致性由 `expiry-runtime-parity.spec.ts` 真跑 `apply()` 锁死。
        expiry: expiryOf(expiryTable, id),
        // ⚠️ 与其余域同法：`probeById[id]` 用 `Object.hasOwn` 语义（下标会命中原型链）。
        // ⚠️ **`probeById` 已登记全部会写限流标记的家**（判据 = `probeById` 头注释
        //    里那两条 grep；权威清单 = `tests/helpers/provider-sets.ts` 的
        //    `WRITES_RATE_LIMIT_PROVIDERS`），
        //    其余如实为 `undefined`（`adapterForProbe` 据此抛「不支持重测」，
        //    不落回 CodeArtsAdapter）。
        //    ⚠️ **刻意不写「几家」、也不抄名单**：本句曾写「现登记 **12 家**」，
        //    实测顶层键是 13；2026-10-11 加入 `minimax`（issue IKJW32）后是 14 ——
        //    同一事实的多份抄写必然漂移（`probeById` 头注释、本段、
        //    `account-probe.ts` 的判据都各抄过一份）。数字与名单一律看
        //    `probeById` 的键与 `WRITES_RATE_LIMIT_PROVIDERS`，两边由守卫双向比对。
        //    ⚠️ 原注释写「只有 zcode / gemini / trae 注册」，那是 Task 8 计划里的
        //    **样例**被留在了原地（2026-10-08 独立复审发现）；完整名单与缺项
        //    见 `probeById` 自己的头注释（别在这里再抄一份易腐的清单）。
        ...Object.hasOwn(probeById, id) ? { probe: probeById[id] } : {},
      }, ctx.fiber)
      if (!registered) {
        ctx.logger?.info?.(
          `[jet-hub] provider runtime "${id}" 已注册（插件 fiber 重启竞态），跳过本次`,
        )
      }
    }

  /**
   * ⚠️⚠️ **codely 的 runtime 必须单独注册**（2026-10-22 合并审计修，真实可达缺陷）。
   *
   * ## 缺陷（实测）
   *
   * `probeById.codely` 已登记（上面那个模块级常量里键存在），但 `probe` 域
   * **只在上面的 `for (const [id, auth] of registry)` 循环体内**被挂上
   * （`...Object.hasOwn(probeById, id) ? { probe: probeById[id] } : {}`），
   * 而 codely **不在**那个 20 项 `registry` 数组里（它是 `channel:false`、无 auth 服务）
   * ⇒ `runtimeOf('codely') === undefined` ⇒ `adapterForProbe()` 抛
   * 「codely 没有探测适配器（该 provider 不支持重测）」。
   *
   * 实测后果：
   * - `account.retest`（重测）**恒抛错**，冒泡成「操作失败：codely 没有探测适配器」；
   * - `account.test`（测试）返回 `{"ok":false,"message":"无法确认：codely 没有探测适配器…"}`；
   * - 只有 `account.reset` 能用（它不需要 probe）。
   *
   * ⚠️ 而 `probeById.codely` 的头注释与 `provider-registry.ts` 的 codely 条目
   * 都写着「『重测 / 重置』有真实作用对象」—— **只有「重置」成立**，本次一并订正。
   *
   * ## 为什么不在 `registry` 数组里加一行
   *
   * 那个数组元素类型是 `readonly [string, JetHubAuthLike]`，而 codely **没有 auth
   * 服务**（登录与余额都是自由函数）。硬塞一个假 auth 会让 `auths.codely` 出现、
   * 进而让 `expectedProviderIdsWithAuth()` 派生出的**一批**守卫变红，且
   * `account.refresh` 会对一个没有 refresh 实现的渠道开绿灯。
   * ⇒ 用「**只注册 runtime、不带 auth**」这一最小形态：`ProviderRuntime.auth` 本就是
   * 可选字段（`provider-runtime.ts` 的 `readonly auth?:`），opencode 同样没有它。
   *
   * ## ⚠️ 守卫（本次一并补）
   *
   * `provider-runtime-wiring.spec.ts` 新增「`probeById` 的每一项都真的挂到了
   * runtime」—— 原来的存在性守卫只比 `Object.keys(probeById)` 与期望集合，
   * **不查「这一项是否真被挂上」** ⇒ `probeById.codely` 存在即算通过，尽管它
   * 永远不可达（`opencode` 是同一盲区的**存量**受害者，本次一并覆盖）。
   */

  const codelyRuntimeDescriptor = descriptorOf(CODELY_PROVIDER_ID)
  if (codelyRuntimeDescriptor !== undefined && Object.hasOwn(probeById, CODELY_PROVIDER_ID)) {
    registerProviderRuntime({
      descriptor: codelyRuntimeDescriptor,
      // ✅ **给 `auth`**（2026-10-22 A6）：`CodelyAuth` 已改为 `extends Service`、签名已符合
      //    `JetHubAuthLike`（单参 `refreshAll(pool)`），且真有 refresh 端点。
      //    ⚠️ **必须给**：`wiredRefreshTargets()` 遍历的是 runtime 里的 `auth.refreshAll`，
      //    不给它 ⇒ codely 永不进批量续期表 ⇒ 凭据过期后积分行报「未登录」且日志零字
      //    （issue IKKHL5 形态）。
      auth: {
        // ⚠️ 必须包一层（与上面主循环同因）：直接挂方法引用会丢 `this`。
        refreshAccount: (refName, pool, accountId) =>
          codelyAuth.refreshAccountCredential(refName, pool, accountId),
        refreshAll: (pool) => codelyAuth.refreshAll(pool),
      },
      // ⚠️ 这两行不能少：`creditsOf` 返回 `undefined` 时，
      //    `provider-runtime-wiring` 那条「声明了 balance 就必须挂 credits 域」就会点名。
      credits: creditsOf(creditsTable, CODELY_PROVIDER_ID),
      // ⚠️ codely **未接临期折算**（上游不下发到期时间）⇒ 本行取到 `undefined`。
      //    这与 `expiry-runtime-parity.spec.ts` 的显式豁免表一致。
      expiry: expiryOf(expiryTable, CODELY_PROVIDER_ID),
      probe: probeById[CODELY_PROVIDER_ID],
    }, ctx.fiber)
  }

  // 豆包（doubao）：无 XxxAuth 服务与续期端点，但有真实余额与临期折算 ⇒ 单独挂上
  // credits / expiry runtime 域（与 codely 同型：`ProviderRuntime.auth` 可选）。
  const doubaoRuntimeDescriptor = descriptorOf('doubao')
  if (doubaoRuntimeDescriptor !== undefined) {
    registerProviderRuntime({
      descriptor: doubaoRuntimeDescriptor,
      credits: creditsOf(creditsTable, 'doubao'),
      expiry: expiryOf(expiryTable, 'doubao'),
    }, ctx.fiber)
  }

  // TeleAgent（天翼 AI，2026-12）：无 XxxAuth 服务与续期端点（JWT 约 30 天，
  // 过期只能重新导入）⇒ 与豆包同型，只挂 credits / expiry runtime 域。
  const teleagentRuntimeDescriptor = descriptorOf(TELEAGENT.id)
  if (teleagentRuntimeDescriptor !== undefined) {
    registerProviderRuntime({
      descriptor: teleagentRuntimeDescriptor,
      credits: creditsOf(creditsTable, TELEAGENT.id),
      expiry: expiryOf(expiryTable, TELEAGENT.id),
    }, ctx.fiber)
  }

  // Freecode（freecode.sh，2026-12）：只复用官方桌面端本地中继，没有 Jet Hub auth /
  // credits / expiry 域；登记 descriptor 使其进入 provider runtime 表（状态查询与
  // `registeredRuntimeIds()` 的一致性守卫都读它）。
  const freecodeRuntimeDescriptor = descriptorOf(FREECODE.id)
  if (freecodeRuntimeDescriptor !== undefined) {
    registerProviderRuntime({ descriptor: freecodeRuntimeDescriptor }, ctx.fiber)
  }

  /**
   * ★★ **按 fiber 归属回收 runtime 表**（独立对抗审计 P1-a）。
   *
   * ## 为什么必须有这一条
   *
   * `src/provider-runtime.ts` 的 `runtimes` 是**模块级** Map（跨 fiber 共享）。
   * 修前生产路径**没有任何清理**（`clearProviderRuntimes()` 只在单测里被调用）
   * ⇒ 真 fiber `dispose A → 同进程加载 B` 之后，表里仍是 A 那批实例。B 自己的
   * 注册被「先注册者胜」挡掉，于是 **B 的续期轮读 A 的死 ctx**：每轮一句
   * `cannot get required service "credentials" in inactive context`，
   * 而「B 失活停表」判的是 B 自己的 ctx ⇒ 完全察觉不到（探针实测三轮后
   * inactive 行数 3→4、B 失活停表行数 = 0）。
   *
   * ## 为什么传 `ctx.fiber` 而不是「清空整表」
   *
   * `releaseProviderRuntimes` **只删归属完全等于本 fiber 的条目**。fiber 重启
   * 竞态里新 fiber 可能已经**接管**了这些 id ⇒ 无条件按 id 删会把**新 fiber 的**
   * 条目一起删掉，于是新 fiber 不再出现在续期表里（**所有 provider 静默停止自动
   * 续期，日志零字** —— 本仓库记录过的那类失效）。
   *
   * ⚠️ 与 `clearProviderRuntimes()` 的分工：后者是**单测隔离**用的整表清空，
   * 生产**不得**调用（它会把别的活 fiber 的条目也清掉）。
   */
  ctx.effect(() => () => {
    releaseProviderRuntimes(ctx.fiber)
  }, 'jet-hub: provider runtime registry (fiber-owned)')

  }

  /**
   * OfficeAce 的 auth **不是 `Service` 子类**（它导出的是纯函数集合，没有实例
   * 状态需要挂到 cordis 服务上）。但仓库的统一 auth 契约（`JetHubAuthLike`）
   * 与多条守卫用例都按 **`ctx.<provider>Auth` 服务名**取实例 —— 故这里显式
   * 把命名空间包成一个服务形状的对象。
   *
   * ⚠️ **必须包一层普通对象，不能直接挂模块命名空间**：ES 模块的命名空间对象
   * 只有 getter，守卫用例会把 `refreshAccountCredential` 换成 spy（`vi.fn()`）
   * ⇒ 直接挂会抛 `Cannot set property … which has only a getter`。
   *
   * ⚠️⚠️ **同一个对象必须同时用于 `ctx.provide` 与 `registerJetHubRpc` 的
   * `auths.officeace`**：守卫用例的判据是「布桩在 `ctx.officeaceAuth` 上，
   * 然后断言 `account.refresh` 打到**同一个**实例」。两处各建一个包装对象
   * 会让 spy 永远收不到调用（实测症状：`expected [] to deeply equal
   * ['officeaceAuth']`）。
   *
   * ⚠️ 不注册的话症状是「OfficeAce 的凭据永不自动续期」且日志里一个字都没有
   *（`provider-runtime-wiring.spec.ts` 真跑 apply 会红）。
   */

  registerJetHubRpc(ctx, pool, {
    codearts: service,
    buddy, workbuddy, lobsterai, qoder,
    qodercn: qoderCn,
    trae, cline, loomy, raccoon, minimax,
    // ⚠️ 键是 **provider id** `minimaxintl`，值是变量 `minimaxIntl`
    //（两者大小写不同：id 全小写、变量名带驼峰）—— 写成简写 `minimaxintl,`
    // 会去引用一个不存在的变量。与上面 `qodercn: qoderCn` 同因。
    minimaxintl: minimaxIntl,
    zcode, gemini,
    // OfficeAce（华为 ModelArts MaaS 云端直连）：值是 **auth 服务形状的包装对象**
    //（纯函数集合 + 统一 auth 契约），不是 Service 实例。
    officeace: officeaceAuthService as never,
    // ✅ **Codely 的续期对象已接**（2026-10-22 A6）：`CodelyAuth` 签名已改成
    //    契约的**单参** `refreshAll(pool)`（与各家同形，见 A5 的修）。
    //    ⚠️ 它同时进了 `SELF_HEAL_REFRESHABLE_PROVIDERS`（`jet-hub-rpc.ts`）——
    //    两处**缺一不可**：只挂 auths 而不进自愈表 ⇒ 积分行过期后报「未登录」
    //    且日志零字（issue IKKHL5 形态，均已复发四次）。
    codely: codelyAuth,
    autoclaw,
    // ⚠️ 键是 **provider id** `autoclawintl`，值是变量 `autoclawIntl` ——
    //    两者不同名（id 全小写、变量带驼峰），写成简写会引用不存在的变量。
    //    ⚠️ 值必须是**国际版实例**：写成 `autoclaw` 会让国际站账号的续期
    //    去刷国内站凭据（与 minimaxintl 的同类风险完全一致）。
    autoclawintl: autoclawIntl,
    accio,
    astudio,
    // ⚠️ **本 fork 独有**（modelscope，2026-10-16）。漏加 = 客户端把它当
    //    「客户端已登记但宿主没有同名键」⇒ zcode-wiring 的守卫会红，
    //    且 Jet Hub 的 modelscope 面板所有 RPC 全部 `unknown provider`。
    modelscope,
    // ⚠️ **本 fork 独有**（qiniu，2026-10-29）：同款陷阱第 **六** 次。漏加 ⇒
    //    客户端的 qiniu 面板所有 RPC 报 `unknown provider`，且
    //    `credits-balance-self-heal.spec.ts` 的反向守卫（JetHubAuths 每个键
    //    必须在自愈表或豁免表里）会红。
    qiniu,
    // ⚠️ MonkeyCode（2026-11-02）：值必须是 `registerProviderRuntime` 那个
    //    registry 数组里 `['monkeycode', monkeycode]` 的**同一个实例**，否则
    //    `provider-runtime-wiring.spec.ts` 布在该实例上的 spy 收不到调用。
    //    漏加 ⇒ 客户端的 monkeycode 面板所有 RPC 报 `unknown provider`。
    monkeycode,
    // ⚠️ 国际站同款陷阱：值必须是 `registerProviderRuntime` 那个 registry 数组里
    //    `['monkeycodeintl', monkeycodeIntl]` 的**同一个实例**，否则
    //    `provider-runtime-wiring.spec.ts` 布在该实例上的 spy 收不到调用。
    monkeycodeintl: monkeycodeIntl,
    // ⚠️ 百智云：值必须是上面 registry 数组里 `['baizhi', baizhi]` 的**同一个
    //    实例**，否则 `provider-runtime-wiring.spec.ts` 布在该实例上的 spy
    //    收不到调用。漏加 ⇒ 客户端的 baizhi 面板所有 RPC 报 `unknown provider`。
    baizhi,
    // ⚠️ QuWork（2026-12-08）：值必须与上面 registry 数组里 `['qurwork', qurwork]`
    //    是**同一个实例**，否则 `provider-runtime-wiring.spec.ts` 布在该实例上的
    //    spy 收不到调用；漏加 ⇒ 客户端 qurwork 面板所有 RPC 报 `unknown provider`。
    qurwork,
    // ⚠️ DevEco Code（2026-12-12）：值必须与上面 registry 数组里
    //    `['deveco', deveco]` 是**同一个实例**，否则 `provider-runtime-wiring.spec.ts`
    //    布在该实例上的 spy 收不到调用；漏加 ⇒ 客户端 deveco 面板所有 RPC 报
    //    `unknown provider`。
    deveco,
    // ⚠️ 超级麦吉（Magicrew，2026-10-29）：值必须是 `registerProviderRuntime` 那个
    //    registry 数组里 `['magicrew', magicrewAuth]` 的**同一个实例**，否则
    //    `provider-runtime-wiring.spec.ts` 布在该实例上的 spy 收不到调用。
    magicrew: magicrewAuth,
    // ⚠️ 腾讯 Marvis（2026-11-09）：值必须是上面 registry 数组里
    //    `['marvis', marvisAuth]` 的**同一个实例**，否则 spec 布在该实例上的
    //    spy 收不到调用（本仓库复发过 6 次）。
    marvis: marvisAuth,
    // ⚠️ MagiCrew 国际站（2026-11-01）：必须与上面 `['magicrewintl', magicrewIntlAuth]`
    //    是**同一个实例**，否则 spec 布在该实例上的 spy 收不到调用。
    magicrewintl: magicrewIntlAuth,
    qwenwork: qwenworkAuth,
    qwenworkintl: qwenworkintlAuth,
    // ⚠️ AgnesCode（2026-11-19）：值必须是与上面 registry 数组里
    //    `['agnescode', agnescode]` **同一个实例**，否则
    //    `provider-runtime-wiring.spec.ts` 布在该实例上的 spy 收不到调用；
    //    漏加 ⇒ 客户端 agnescode 面板所有 RPC 报 `unknown provider`。
    agnescode,
    agnescodeintl: agnescodeIntl,
    today,
    todayintl: todayIntl,
  }, modelAdapters)

  // 网关是旁路功能：这里传 `pool` 只为读设置页里的开关，其内部任何失败都已
  // 自行降级为日志，绝不会让插件 apply() 失败。
  mountOpenAiGateway(ctx, pool)
  // 思考死循环被中止后的**自动续跑**：把此前必须由用户手打「继续」的那一步
  // 自动化（真实报障 2026-10-04，见 `loop-recovery.ts` 模块头）。
  // ⚠️ 它依赖 `agents` 服务，故内部用 `ctx.inject(['agents'], …)` 挂载：
  // 该服务缺席的 profile 里本功能整体不生效，不会让插件永久 pending。
  installLoopResume(ctx)
  // 会话因**限流 / 额度**被中断后，等到解禁时刻**自动继续**（见
  // `rate-limit-resume.ts` 模块头）。与上面那个「思考死循环」是**不同失败类**：
  // 一个管病态重复，一个管号池全被限流。
  // ⚠️ 同样用 `ctx.inject(['agents'], …)` 挂载：没有 agent-loop 的 profile 里
  // 本功能整体不生效，但**记录与 RPC 状态仍然可用**（钩子要能落盘、能显示）。
  installRateLimitResume(ctx, pool)
  // 官方 `web_search` 在**支持原生搜索的渠道**下改走渠道自带后端
  //（其余渠道 `next()` 放行，官方链路逐字节不变）。
  //
  // | 渠道 | 原生后端 |
  // |---|---|
  // | buddy / workbuddy | 腾讯 `/agenttool/v1/search`（Bearer） |
  // | qoder / qodercn | Qoder `/api/v1/webSearch/oneSearch`（WASM 签名） |
  //
  // ⚠️ 传**聊天链路用的那些适配器实例**：搜索与聊天因此共用同一个
  // `resolveCredential`（enabled / 模型级限流 / 免费判定 / 余额分档 / 池兜底
  // 六步完全一致，见 `web-native.ts` 模块头）。
  // ⚠️ **不接管 `web_fetch`**：官方 fetch 走 `http` 提供方、不发送凭据、零配置，
  // 接管它是净损失（2026-10-14 实测，理由见 `web-native.ts` 模块头）。
  // ⚠️ 总开关传**函数**而不是布尔值：用户在 Jet Hub 面板里切换后必须立即生效，
  // 不能被启动时的快照钉死。
  installWebNative(
    ctx,
    {
      buddy: buddyAdapter,
      workbuddy: workbuddyAdapter,
      qoder: qoderAdapter,
      qodercn: qoderCnAdapter,
    },
    () => pool.nativeWebSearchEnabled(),
  )
  ctx.provide(resolveServiceName(ctx, 'accountPool'), pool)
  // ⚠️ 与 `registerJetHubRpc` 的 `auths.officeace` 是**同一个对象**
  //（理由见上面 `officeaceAuthService` 的注释：两处各建一个会让守卫用例的
  //  spy 收不到调用）。
  ctx.provide(resolveServiceName(ctx, 'officeaceAuth'), officeaceAuthService as never)
  // ⚠️ **本 fork 独有**（modelscope）：`ModelscopeAuth extends Service`，
  //    构造时已由 cordis 自动注册为 `ctx.modelscopeAuth`（`super(ctx, `${product.id}Auth`)`），
  //    故这里**不需要**再 provide —— 与 accio 同款（它也没有 provide 行）。
  ctx.inject(['agents'], (injected) => {
    /**
     * ① `subagent/start`：登记分配。
     *
     * ⚠️ **provider 必须从「父会话当前在用哪个 provider」反推不出来** ——
     * 事件里只有 session id，没有 provider。
     * 故这里**对全部已注册 provider 各记一条**？不行：那会让同一 sessionId
     * 在多家都占 slot。
     *
     * ⇒ 采用**惰性登记**：`subagent/start` 只把 `(sessionId → parentSessionId)`
     * 记进**模块级父子表**；真正的 provider 级分配等到第一次
     * `resolveCredential(provider, sessionId)` 时才登记（那时 provider 已知）。
     *
     * 这样 slot 的分配顺序 = 「子代理第一次真正请求的顺序」，与「拉起顺序」一致
     *（拉起后立刻就会请求）。
     */
    const stopStart = injected.on('subagent/start' as never, ((info: unknown) => {
      try {
        const evt = info as { id?: unknown; parentSessionId?: unknown }
        const childId = typeof evt?.id === 'string' ? evt.id : undefined
        const parentId = typeof evt?.parentSessionId === 'string' ? evt.parentSessionId : undefined
        if (childId === undefined || parentId === undefined) return
        rememberSubagentParent(childId, parentId)
        /**
         * ★★★ **在这里就改模型**（2026-11-24 第三次修正，前两次都失败）。
         *
         * ## 前两次为什么失败（都有实测证据）
         *
         * | 时机 | 失败原因 |
         * |---|---|
         * | `agent/pre-step` | 本 step 的 `modelSelection` **已定**，`select()` 改的是**下一个** step；而子代理**只有 step 1**（实测）⇒ 永不生效 |
         * | `agent/created` | 那时 `subagent/start` **还没到** ⇒ 父子里表 `tableSize=0`（实测 6/6）⇒ 判据恒 false |
         *
         * ## 为什么 `subagent/start` 可行
         *
         * 它**早于子代理发第一个请求**（实测：`subagent/start` → 然后才是 `pre-step`）。
         * 而 payload 虽无 agent，但 `AgentRegistry.get(id)` 能反查：
         *
         * > `get(id: SessionId): Agent | undefined`
         * > —— `dsh-agent/lib/types/index.d.ts`
         *
         * ⚠️ `get()` 返回 `undefined`（agent 还没进 registry）⇒ 静默跳过，
         * 那一轮用主代理模型，**绝不猜**。
         */
        try {
          const registry = (injected as unknown as { agents?: {
            get?: (id: string) => {
              model?: { current?: unknown, select?: unknown }
            } | undefined
          } }).agents
          const childAgent = registry?.get?.(childId)
          const current = typeof childAgent?.model?.current === 'function'
            ? (childAgent.model.current as () => { provider?: unknown, model?: unknown } | undefined)()
            : undefined
          const provider = typeof current?.provider === 'string' ? current.provider : undefined
          if (provider !== undefined && typeof childAgent?.model?.select === 'function') {
            const setting = pool.subagentRotationFor(provider)
            const model = setting?.model
            if (model !== undefined && model.length > 0 && current?.model !== model) {
              const effort = setting?.reasoningEffort
              ;(childAgent.model.select as (sel: unknown) => void)({
                provider,
                model,
                ...(effort === undefined || effort.length === 0 ? {} : { reasoningEffort: effort }),
              })
            }
          } else {
          }
        } catch (error) {
          /** ⚠️ 换模型失败绝不能让事件监听器抛错（会传染宿主）。 */
        }
      } catch (error) {
        // ⚠️ 事件监听器抛错会传染宿主，一律吞掉并留诊断日志。
        ctx.logger?.warn?.(`[jet-hub] 记录子代理 ${String(info)} 失败：${String(error)}`)
      }
    }) as never)

    /** ② `subagent/end`：标记结束（**不清分配**，见 `markSubagentEnded`）。 */
    const stopEnd = injected.on('subagent/end' as never, ((info: unknown) => {
      try {
        const evt = info as { id?: unknown }
        const childId = typeof evt?.id === 'string' ? evt.id : undefined
        if (childId === undefined) return
        forgetSubagentParent(childId)
        /**
         * ⚠️ provider 级分配**不在这里清** —— 见 `markSubagentEnded` 的注释：
         * resume 会复用同一 sessionId，清了会让它排到队尾。
         * 实际清理交给 `at` 淘汰。
         */
        /**
         * ★★★ **标记分配为「已结束」**（2026-11-24 修复缺失的调用）。
         *
         * ## 缺陷
         *
         * 上一版这里**只有注释、没有调用** —— `recordSubagentEnd()` 定义了
         * 却零调用点（死代码），实测 `state.json` 里 `ended` 永远是 `false`。
         * 这正是本仓反复记录的「注释承诺了、代码没实现」形态。
         *
         * ## ⚠️ 为什么必须反查 provider
         *
         * `subagent/end` 的 payload **只有 `id`**，没有 provider；
         * 而 `recordSubagentEnd(provider, sessionId)` 需要它。
         *
         * ⚠️ 反查可能返回**多个**（同一 sessionId 在多家各一条记录）⇒
         * 全部标记，绝不只标第一个（漏标会让那条记录永远显示「未结束」）。
         *
         * ⚠️ **fire-and-forget**：这是事件监听器，不能让它等磁盘写；
         * 而且失败绝不能上抛（会传染宿主）。
         */
        for (const providerIdOfChild of pool.providersOfSubagentSession(childId)) {
          void pool.recordSubagentEnd(providerIdOfChild, childId).catch(() => {
            /* 标记失败不影响任何功能（ended 只用于诊断） */
          })
        }
      } catch { /* 同上：监听器绝不上抛 */ }
    }) as never)

    /**
     * ③ `agent/pre-step`：按 sessionId 改写子代理的**模型**。
     *
     * ## ⚠️ 为什么每次 step 都要判一次
     *
     * `agent.model.select()` 是**持久**的（官方注释：durable model selection），
     * 理论上选一次就够。但：
     *
     * 1. 用户可能中途手动给子代理换模型 ⇒ 我们的设置要**重新生效**；
     * 2. 子代理 resume 时是新的一轮 ⇒ 再选一次保证一致。
     *
     * ⇒ 每次 pre-step 都判（对相同选择是 no-op，成本可忽略 —— 官方注释：
     *   「An equal recorded choice is a no-op」）。
     *
     * ## ⚠️ 只对**子代理**生效
     *
     * 主代理会话不在父子表里 ⇒ 这里什么都不做（零回归）。
     */
    /**
     * ★★★ **子代理模型改写：必须在 `agent/created`（不是 `pre-step`）**
     *（2026-11-24 用户实测打穿 + 宿主契约确证）。
     *
     * ## 为什么 `pre-step` 那版永远不生效
     *
     * 宿主 `Model.select()` 的契约（`runtime-types.d.ts:46-63`）逐字写着：
     *
     * > Replace the **next step's** complete selection.
     * > This read neither starts a step nor **changes an already-prepared step**.
     *
     * ⇒ 在 `pre-step` 里调 `select()` 改的是**下一个** step，
     *   而本 step 的 `modelSelection` **已经定了**，改不动它。
     *
     * 实测（探针 + Token 账本）：6 个子代理**每个只有 `step 1`** ——
     * 它们跑完一轮就结束，**没有 step 2** ⇒ select 改的那个 step 永不到来
     * ⇒ Token 账本里 6 条全是主代理的模型，**零条**目标模型。
     *
     * ## 为什么 `agent/created` 是对的
     *
     * 它在 agent **刚创建、还没跑任何 step** 时触发（`agent/created` 是
     * `undefined | Promise<undefined>` 的 serial 事件）⇒ 此时 `select()` 改的
     * 「next step」正是**第一个 step** ⇒ 生效。
     *
     * ## ⚠️ 为什么 `subagent/start` 不行
     *
     * 那个事件的 payload 只有 `{ id, parentSessionId, runId, provider, local }`
     * —— **没有 agent 对象** ⇒ 拿不到 `agent.model.select()`。
     *
     * ## ⚠️ 只对**子代理**生效
     *
     * 靠父子表判（`isSubagentSession`）。主代理不在表里 ⇒ 什么都不做（零回归）。
     */
    /** ⚠️ `agent/created` 方案已废弃：那时父子表还是空的（实测 tableSize=0）。模型改在 `subagent/start` 里做。 */

    injected.effect(() => () => {
      try { stopStart() } catch { /* 忽略 */ }
      try { stopEnd() } catch { /* 忽略 */ }
    })
  })
}
