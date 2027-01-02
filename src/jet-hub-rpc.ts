import { BUDDY_GUARD_MODES, validateBuddyGuardGapMs, type BuddyGuardHandle, type BuddyGuardMode } from './buddy-account-guard.js'
import { settingsFor, shareContextSettings, type Budget } from './context-settings.js'
/**
 * Jet Hub 多账号管理的 RPC 端点注册。
 *
 * 使用 DSH 的 connection.fetch.register() 模式注册 HTTP API 端点，
 * 与 dsh-im 的 registerManagementRpc 一致。
 * 通道名 jet-hub → 路径 /api/jet-hub
 * 端点方法：account.list / account.create / account.update / account.delete /
 *           account.reorder / account.refresh / account.retest / account.retestAll /
 *           account.test / account.reset / account.resetAll / login.poll /
 *           credits.status / credits.claimAll / credits.balances /
 *           model.list / model.setDisabled /
 *           promotion.candidates（★ 全部渠道的未决活动候选，供模型选择器那行的
 *           悬停；`single` 槽的占位者一次取全，见该 case 的三条判据）/
 *           captcha.demand / captcha.carrierUrl / captcha.contribute（内部载体，
 *           载体页见 src/zcode-carrier-page.ts 与 src/captcha-carrier-server.ts）/
 *           backup.export / backup.import / backup.status /
 *           nativeSearch.getEnabled / nativeSearch.setEnabled /
 *           loginPreferences.getEnabled / loginPreferences.setEnabled（新建账号
 *           时是否自动打开浏览器授权页；关闭后改为复制链接）/
 *           sessionBalance.getEnabled / sessionBalance.setEnabled /
 *           panelEntry.get / panelEntry.set /
 *           resume.getState / resume.setArmed / resume.setEnabled /
 *           resume.fireNow / resume.forget（限流中断后的「解禁再继续」，
 *           状态在 `src/rate-limit-resume.ts` 的模块级单例上）/
 * 另有一条 GET 路由 `/api/jet-hub/captcha-carrier`：渲染内部载体的载体页
 * （⚠ 手工诊断用；guest 加载不到它，见该路由注释里的主进程取证）。
 */

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { dedupeMinimaxAccount } from './minimax-dedup.js'
// 豆包 cookie 导入的文本归一化（2026-11-26，见 src/doubao-cookie.ts 模块头）。
import { normalizePastedCookie } from './doubao-cookie.js'
// TeleAgent（天翼 AI，2026-12）：导入本机旧连接器登录 / 粘贴 token / 判重。
import {
  fetchTeleagentUserInfo,
  generateTeleagentDeviceId,
  generateTeleagentInstallId,
  parseTeleagentCredential,
  parseTeleagentInput,
  TeleagentRequestError,
  TELEAGENT_CODE_ONLY_GUIDE,
  teleagentTokenExpiresAtMs,
  type TeleagentCredential,
  type TeleagentPastedCredential,
} from './teleagent.js'
import { codeArtsBenefitModelIds } from './models.js'
import { openIncognitoWindow, type ManualCallbackSubmitResult } from './login.js'
import { type ManualTraeCallbackSubmitResult } from './trae-oauth.js'
import { AccountPool, asProxyText, isPolicyBlockedAccount } from './account-pool.js'
import { MAX_REQUEST_INTERVAL_MS } from './rate-limit.js'
import { getChannelFetcher } from './channel-http-client.js'
import { AUTO_PROVIDER as AUTO_PROVIDER_ID } from './auto-adapter.js'
import { resolveAutoBadgeRewrite, type AutoBadgeState } from './auto-badge.js'
import { broadcastCatalogChanged } from './catalog-broadcast.js'
// ★ 余额磁盘缓存（qoder 特例分支也要用，见 credits.balances 里那段说明）。
import { noteDiskReading, readDiskReading } from './balance-disk-cache.js'
import { gatewayPublicUrl, isGatewayEnabled, isGatewayHostFromEnv } from './openai-gateway/config.js'
import { collectGatewayCatalogSnapshot, toGatewayModelIds, type GatewayModelSource } from './openai-gateway/models.js'
import {
  applyGatewayDesiredState,
  gatewayAddress,
  gatewayApiKey,
  gatewayLastError,
  isGatewayRunning,
  setGatewayDesiredAllowLan,
  setGatewayDesiredEnabled,
} from './openai-gateway/runtime.js'
import type { CodeArtsAuth } from './service.js'
import { codeartsAccountName } from './codearts-identity.js'
import type { CodeArtsCredential } from './types.js'
import type { BuddyAuth } from './buddy-auth.js'
import type { LobsteraiAuth } from './lobsterai-auth.js'
import type { QoderAuth } from './qoder-auth.js'
import type { TraeAuth } from './trae-auth.js'
import type { ClineAuth } from './cline-auth.js'
import { LOOMY } from './loomy-product.js'
/**
 * ⚠️⚠️ **这两个符号在本文件里没有直接调用，但绝不能删**（2026-11-21 实测教训）。
 *
 * 我按「死 import」删过一次，结果 `tests/unit/loomy-rpc-dispatch.spec.ts` 的
 * 「buddy 系的响应回传窗口天数」当场变红 —— 那条守卫断言的正是**本行文本**
 * `from './buddy-balance-rank.js'`（它守「窗口天数这条腿有没有接线」，
 * 判据是源码级）。`tsc` 不会报（`noUnusedLocals` 未开），定向跑也可能漏，
 * 只有**全量**才抓到。
 *
 * ⇒ 本仓已有的同型记录是「死 import 让功能静默消失」，但这里是**反向**：
 *    import 是**刻意留的接线锚点**。删之前先 `grep -rn "buddy-balance-rank" tests/`。
 */
import { buddyExpiringWindowDays, buddyImminentWindowDays } from './buddy-balance-rank.js'
import { resolveCreditWindow, safeCreditWindowReader } from './credit-window.js'
// ⚠️ **值导入**（不是类型）：一键「拒绝非临期」要把这份清单传给账号池。
//    它是一份**冻结的静态数组**（`Object.freeze([...])`），模块级求值安全 ——
//    与 `WIRED_EXPIRY_PROVIDERS` 自己那条注释里说的「不要读 runtime 注册表」不矛盾
//    （本文件只读它是为了让「谁是未接入渠道」的权威**只有一处**）。
//    ⚠️ 每一次调用都**重新读**这个导出（而不是在模块级拷成另一个常量），以后者为准会
//    在接入新渠道时静默漂移：一键按钮会开始清掉**已接入**渠道的白名单。
import { WIRED_EXPIRY_PROVIDERS } from './aggregate-expiry.js'
// ⚠️ **值导入**：`AGGREGATE_PROVIDER` 是聚合的 provider id（写入端点在下面三处要用它
//    作为 `invalidateCatalogCache` 的键）。**不**在本文件再抄一份字面量 `'aggregate'`
//    —— 那会与常量漂移（本文件另一处 `modelAdapters?.['aggregate']` 是既有写法，
//    本次只新增消费点，不改既有行）。
//    ⚠️ 依赖方向：`aggregate-adapter.ts` 不 import 本文件 ⇒ 无环。
// ⚠️ `invalidateCatalogCache`：用户主动改设置 ⇒ 该 provider 的目录读数**立即**失效
//    （规格 §6 的正确性要求，不是优化）。实现在 `model-catalog.ts`（与
//    `isCatalogFresh` 同一处，保证「多久算新鲜」只有一份判据）。
//
// ⚠️⚠️⚠️ **接线规则（2026-10-19 复审补齐，务必照此逐条自查）**
//
//   「凡是写入**目录或门控相关表**的端点，**成功之后**都要
//     `invalidateCatalogCache(req.provider)`」
//     （聚合那几处写的是 `invalidateCatalogCache(AGGREGATE_PROVIDER)` —— 只失效
//     聚合**自己**一个 provider，绝不顺手失效其余渠道，那是「改一个开关打十几个
//     上游」）。
//
//   这条规则**必须成对**满足两个条件才算接线正确：
//   ① 端点**真的写**了下面这些表之一：模型黑名单（`disabledModels`）、失效表
//      （dead models）、聚合拒绝表、聚合白名单、聚合手工顺序表、聚合排序模式；
//   ② 调用点在**写盘成功之后**（参数校验 `return`、写入抛错、目录核实不过而拒绝的
//      路径一个字都没改，失效只会白打一次上游）。
//
//   ⚠️⚠️ **`provider.setEnabled` 曾被漏掉过一次**（真实的漏网教训，2026-10-19 复审
//   发现）：它是 Jet Hub 里**最显眼**的供应商级开关（左栏每行尾的那个），写的
//   正是**同一张模型黑名单**（`clearDisabledModels` / `setModelsDisabled`），
//   症状与单条 `model.setDisabled` 逐字相同 —— 而它当时没接线。
//   ⇒ 只按「已核实的行号清单」接线必然漏；**必须按上面那条规则**逐个端点自查。
//   接线清单与理由见 `src/model-catalog.ts` 的 `invalidateCatalogCache` 注释。
import { AGGREGATE_PROVIDER } from './aggregate-adapter.js'
import { invalidateCatalogCache } from './model-catalog.js'
import { notifyAnalyzeImageEnabledChanged } from './codearts-vision.js'
// ⚠️ 类型导入：`promotionCandidates()` 的返回形状住在 `promotion-tooltip.ts`（与展示层
//    共用同一份类型，避免「服务端一套、客户端一套」的漂移）。该模块**零 DOM、
//    零网络**，宿主侧与浏览器侧都 import 它。
import type { PromotionCandidateRow } from './promotion-tooltip.js'
import type { LoomyAuth } from './loomy-auth.js'
import type { LoomyCredential } from './loomy.js'
import { RACCOON } from './raccoon-product.js'
import type { RaccoonAuth } from './raccoon-auth.js'
import type { ZcodeAuth } from './zcode-auth.js'
import { ZCODE } from './zcode-product.js'
import type { ZcodeCredential } from './zcode.js'
import { phoneFromUserId, isUsableZcodeCredential } from './zcode.js'
import { ZCODE_LOGIN_PROVIDER, type ZcodeLoginProvider } from './zcode-login.js'
import type { RaccoonCredential } from './raccoon.js'
import type { StartedRaccoonLoginFlow } from './raccoon-login-page.js'
import {
  MINIMAX,
  MINIMAX_INTL,
  MINIMAX_WEB_LOGOUT_PATH,
  type MinimaxProduct,
} from './minimax-product.js'
import type { MinimaxAuth, StartedMinimaxLoginFlow } from './minimax-auth.js'
import { isMinimaxRefreshable, minimaxCredentialExpiresAtMs } from './minimax.js'
// ⚠️ 合并 PR #131 时这里冲突过：master 侧新增了 `ROTATION_START_TIERS` /
//    `isRotationStartTier`（S6 轮换起点），PR 侧新增了 `rate-limit-resume.*` 五个
//    出口 —— 两边的 import **都要保留**（删任一侧都是静默失效：前者让轮换起点
//    判据不可用，后者让限流恢复端点整段 `unknown method`）。
import {
  PANEL_ENTRY_VALUES,
  ROTATION_START_TIERS,
  SUBAGENT_START_MODES,
  isRotationStartTier,
  isSubagentStartMode,
} from './jet-hub-store.js'
// 「限流中断后解禁再继续」的状态出口（控制器在 `rate-limit-resume.ts` 的模块级
// 单例上，见那个文件「为什么不给 registerJetHubRpc 加位置形参」的说明）。
import {
  fireRateLimitResumeNow,
  forgetRateLimitResume,
  readRateLimitResumeState,
  setRateLimitResumeArmed,
  setRateLimitResumeEnabled,
} from './rate-limit-resume.js'
import { GEMINI, geminiAccountLabel, geminiCredentialExpiresAtMs, isGeminiRefreshable } from './gemini.js'
import type { GeminiAuth, StartedGeminiLoginFlow } from './gemini-auth.js'
// OfficeAce（华为 MaaS 云端直连）：面板状态探测 / 登录流程 / 余额查询所需的
// 产品配置与鉴权模块（协议逆向见 `officeace-auth.ts` 模块头）。
import { OFFICEACE, OFFICEACE_MODELS } from './officeace-product.js'
import type * as OfficeAceAuthModule from './officeace-auth.js'
/** 以模块命名空间为类型（`startLogin` / `pollLoginCode` / `fetchSubscriptionSummary` 等纯函数）。 */
type OfficeAceAuth = typeof OfficeAceAuthModule
import type { AccioAuth } from './accio-auth.js'
import type { AutoclawAuth } from './autoclaw-auth.js'
import { AUTOCLAW, AUTOCLAW_INTL } from './autoclaw-product.js'
import { parseAutoclawCredential, isAutoclawRefreshable, autoclawDisplayNickname } from './autoclaw.js'
// ⚠️ **本 fork 独有**（modelscope，2026-10-16）。
import type { ModelscopeAuth } from './modelscope-auth.js'
// ⚠️ **本 fork 独有**（qiniu，2026-10-29）。
import type { QiniuAuth } from './qiniu-auth.js'
// ⚠️ **本 fork 独有**（monkeycode，2026-11-02）：第二家吃「粘贴 Key」的渠道
//    （主路径是浏览器登录，手工 Key 只是备用，见 `src/monkeycode-auth.ts`）。
import type { MonkeycodeAuth } from './monkeycode-auth.js'
import { normalizeAccioRegion, type StartedAccioLogin } from './accio-auth.js'
import { ACCIO } from './accio-product.js'
// AStudio（讯飞 AstronStudio）：直连上游 MAAS。**没有 OAuth 授权页** —— 凭据是客户端登录后
// **明文落盘**会话的拷贝（见 `astudio-auth.ts` 模块头），故 `account.create` 走
// `importLocalSession`（导入即完成，没有可用的 loginUrl，见该分支的 `reused`）。
// ⚠️ 本家符号**分属两个模块**：`astudioAccountNickname` 在 `astudio-auth.ts`，
//    `isAstudioRefreshable` 与凭据类型在 `astudio.ts`（产品常量在 `astudio-product.ts`）。
import { ASTUDIO } from './astudio-product.js'
// ⚠️ AgnesCode（2026-11-19）：两站 product 常量 + auth 类型（`account.create`
//    的本地导入分支按 id 分派到两个实例）。
import { AGNESCODE, AGNESCODE_INTL, type AgnescodeProduct } from './agnescode-product.js'
import { agnescodeExpiryMs, parseAgnescodeCredential, type AgnescodeCredential } from './agnescode.js'
import type { AgnescodeAuth } from './agnescode-auth.js'
import { astudioAccountNickname, type AstudioAuth } from './astudio-auth.js'
import {
  magicrewCredentialFingerprint,
  magicrewDisplayNickname,
  magicrewExpiresAtMs,
  parseMagicrewCredential,
  type MagicrewAuth,
  type MagicrewCredential,
} from './magicrew-auth.js'
// ⚠️ 2026-11-01：MagiCrew 国际版（`magicrewintl`）接入 —— 登录/导入/轮询分支
//    两站共用同一份实现，只差这个 `product` 常量（host / webOrigin / 凭据 ref 前缀）。
import { MAGICREW, MAGICREW_INTL } from './magicrew-product.js'
import { QWENWORK, QWENWORKINTL } from './qwenwork-product.js'
import { type QwenworkCredential } from './qwenwork.js'
import type { QwenworkAuth } from './qwenwork-auth.js'
// ⚠️ 腾讯 Marvis（2026-11-09，本 fork 独有）：OAuth（QQ / 微信）+ 从 magpie 导入。
import { importCredentialFromMagpie, type MarvisAuth } from './marvis-auth.js'
import { MARVIS } from './marvis-product.js'
import {
  // ⚠️ 必须改名：本文件已从 `buddy.ts` 导入了同名的 `credentialExpiresAtMs`
  //    （buddy 系的凭据是 `{expiresAt}`，Marvis 的是毫秒**字符串**）。
  credentialExpiresAtMs as marvisCredentialExpiresAtMs,
  marvisAccountLabel,
  parseMarvisCredential,
  type MarvisCredential,
} from './marvis.js'
import { isAstudioRefreshable, type AstudioCredential } from './astudio.js'
import { loginNeedsExternalAction, markLoginNeedsExternalAction } from './login-failure.js'
import {
  createAstudioWechatQrCode,
  pollAstudioWechatScan,
  bindAstudioWechatSession,
  startAstudioLoginFlow,
  type AstudioWechatQrCode,
  type StartedAstudioLoginFlow,
} from './astudio-oauth.js'
// ⚠️ **本 fork 独有**（modelscope，2026-10-16）。
import { MODELSCOPE } from './modelscope-product.js'
import { maskModelscopeKey } from './modelscope.js'
// ⚠️ **本 fork 独有**（qiniu，2026-10-29）。
import { QINIU } from './qiniu-product.js'
import { maskQiniuKey } from './qiniu.js'
// ⚠️ **本 fork 独有**（monkeycode，2026-11-02）：`maskMonkeycodeKey` 在宿主侧
//    打码（不下发明文）；`inferMonkeycodeChannel` 让卡片显示「白泽 / 网关」，
//    `parseMonkeycodeCredential` 供既有凭据的容错解析。
import { MONKEYCODE, MONKEYCODE_INTL } from './monkeycode-product.js'
import { maskMonkeycodeKey, type MonkeycodeCredential } from './monkeycode.js'
import { parseMonkeycodeCredential } from './monkeycode-auth.js'
import { CODELY_PROVIDER_ID, startCodelyDeviceLogin, decodeCodelyJwtExpMs } from './codely-auth.js'
import type { CodelyAuth } from './codely-auth-service.js'
import { CODERLY } from './codely-product.js'
import { LOBSTERAI } from './lobsterai-product.js'
import { PROVIDER_REGISTRY, descriptorOf } from './provider-registry.js'
import { createProviderCredits, creditsOf } from './provider-credits.js'
// ⚠️ 共享余额读数缓存（2026-10-15，规格 §5.7）：经**进程级注册位**取，不给
//    `registerJetHubRpc` 加第 5 个形参（那会重开「位置错位复发 6 次」的门）。
import { balanceCacheOf } from './provider-runtime.js'
// ⚠️ 只借类型：`cachedBalanceOf` 要把 `readStale` 的读数投影成端点结果，
//    判据必须读**同一份**形状（见该函数的注释）。
import type { StaleBalanceReading } from './balance-cache.js'
import { createProviderOnboarding, onboardingOf } from './provider-onboarding.js'
import type { ProviderCallContext, ProviderCredits, ProviderOnboarding } from './provider-runtime.js'
import { QODER, QODER_CN, type QoderProduct } from './qoder-product.js'
import { TRAE } from './trae-product.js'
import { CLINE } from './cline-product.js'
import {
  isLobsteraiRefreshable,
  lobsteraiCredentialExpiresAtMs,
  lobsteraiDisplayNickname,
} from './lobsterai.js'
import type { LobsteraiCredential } from './lobsterai.js'
import {
  fetchQoderUserNickname,
  isQoderRefreshable,
  qoderCredentialExpiresAtMs,
  withQoderNickname,
} from './qoder.js'
import type { QoderCredential } from './qoder.js'
import { claimQoderDailyCheckin, fetchQoderBalanceDetailed } from './qoder-credits.js'
import {
  fetchQoderWebPackages,
  loadQoderWebStore,
  recordQoderGrants,
  withQoderAddOnDetail,
  withQoderWebSessionFlag,
  type QoderAddOnDetail,
} from './qoder-web-usage.js'
import { isTraeRefreshable, traeCredentialExpiresAtMs, traeDisplayNickname } from './trae.js'
import type { TraeCredential } from './trae.js'
import { fetchClineUsageLimits } from './cline-quota.js'
import { clineUpstreamOf, readClineRequestHistory } from './cline-request-log.js'
import {
  deleteTokenLedgerDay,
  isValidTokenLedgerDayKey,
  readTokenLedger,
  readTokenLedgerDayMap,
  readTokenLedgerHistory,
  TOKEN_LEDGER_HISTORY_MAX_DAYS,
} from './token-ledger.js'
import {
  clineCredentialExpiresAtMs,
  isClineRefreshable,
  type ClineCredential,
} from './cline.js'
import { decorateLoginUrl, fetchAuthState, runBuddyLoginFlow } from './buddy-oauth.js'
import { credentialExpiresAtMs } from './buddy.js'
import type { BuddyCredential } from './buddy.js'
import {
  claimDailyCheckin,
  claimUnitOf,
  fetchCheckinStatus,
  fetchCreditBalance,
  type CheckinStatus,
  type ClaimOutcome,
  type CreditBalance,
} from './credits.js'
import { CODEBUDDY, productById, type BuddyProduct } from './product.js'
// ⚠️ CodeBuddy 限时补偿积分（2026-10-16）：一次性活动，**不接自动签到**。
// 端点走 buddy 的 `webBase`（`src/product.ts` 里是 `www.workbuddy.cn`；三个 host
// 实测均可达，见该模块头）。
import {
  claimCompensation,
  describeCompensationFailure,
  fetchCompensationStatus,
} from './buddy-compensation.js'
import { collectBuddyGrowth } from './buddy-growth.js'
export { collectBuddyGrowth }

/**
 * ⚠️ **`GROWTH_CAPABLE_PROVIDERS` 已删除**（2026-10-08 Task 4）。
 *
 * 它原是一张手抄的 `Set([CODEBUDDY.id])`，与客户端的能力表平行存在。现由
 * **能力表本身**回答「哪家有成长中心」：`runtime.credits?.afterClaim !== undefined`
 *（`src/provider-credits.ts` 只给 buddy 挂 `afterClaim`）—— 与 Task 1b 同一个理由：
 * 消除平行副本，让「哪家有成长中心」由能力注册表说了算。
 *
 * ⚠️ 客户端那一侧（`GROWTH_TASK_PROVIDERS`，决定是否传 `runTasks`）**仍然存在且必须存在**：
 * 它决定「按钮渲不渲染」，而服务端这里决定「受不受理」。两处的**取值来源**现在
 * 都是能力声明，不再有第三份手抄名单。
 */

/**
 * 整轮成长任务的时间预算缺省值（毫秒）。
 *
 * 上界由**账号数 × 逐账号预算**决定（后者缺省 10 分钟），账号多时线性增长。
 * 30 分钟约覆盖 3 个账号从容跑完；超出即如实停住并报出未跑的账号，而不是撞上
 * 宿主 RPC 的超时（该上界由 dsh 侧决定，本插件不可见也不可控）。
 */
const DEFAULT_ROUND_BUDGET_MS = 30 * 60 * 1000
import {
  captchaDemand,
  putSuppliedParam,
} from './captcha-supply.js'
import { ZCODE_CAPTCHA_FALLBACK, type ZcodeCaptchaConfig } from './zcode-captcha.js'
import { buildCarrierPageHtml } from './zcode-carrier-page.js'
import { pickTestModel,
  clearedRateLimitCount,
  needsPolicyFallbackProbe,
  resetAccount,
  resetAllAccounts,
  retestAccount,
  retestAllAccounts,
  testAccount,
} from './account-probe.js'
import { exportBackup, importBackup } from './backup.js'
import { handleOpencodeRpc } from './opencode-rpc.js'
import { handleNetworkProbeRpc } from './network-probe-rpc.js'
import { handleNetworkSettingsRpc } from './network-settings-rpc.js'
import { handleSyncRpc } from './sync-rpc.js'
import { GEMINI_LOGIN_NETWORK_FALLBACK, geminiFetchForAccount, geminiNetworkHint, isBareFetchFailure } from './gemini-proxy.js'
import { qoderFetchForAccount } from './qoder-proxy.js'
import { minimaxIntlFetchForAccount } from './minimax-proxy.js'
import { normalizeProxy } from './minimax-proxy.js'
import { handleGeminiRpc } from './gemini-rpc.js'
import { handleQoderRpc } from './qoder-rpc.js'
import { handleMinimaxIntlRpc } from './minimax-rpc.js'
import { handleModelscopeRpc } from './modelscope-rpc.js'
import { handleQiniuRpc } from './qiniu-rpc.js'
import { handleMonkeycodeRpc, monkeycodeSlotNamesOf } from './monkeycode-rpc.js'
// ⚠️ **本 fork 独有**（baizhi，2026-11-02）：第三家吃「粘贴 Key」的渠道
//    （主路径是浏览器登录 + 大模型商店取 `sk-`，手工粘贴只是备用）。
import type { BaizhiAuth } from './baizhi-auth.js'
import { BAIZHI } from './baizhi-product.js'
// ⚠️ `maskBaizhiKey` 在宿主侧打码（与 monkeycode / qiniu 同款）：客户端拿不到
// 凭据，打码规则散到客户端必然与宿主漂移。
import { maskBaizhiKey, type BaizhiCredential } from './baizhi.js'
import { parseBaizhiCredential, handleBaizhiRpc, baizhiSlotNamesOf } from './baizhi-rpc.js'
import type { TodayAuth } from './today-auth.js'
import { TODAY, TODAY_INTL } from './today-product.js'
import { handleTodayRpc } from './today-rpc.js'
// QuWork（`qurwork`，2026-12-08）：网页登录型渠道，凭据是 `llm_token`。
import type { QurworkAuth } from './qurwork-auth.js'
import { QURWORK } from './qurwork-product.js'
import { qurworkDisplayName, type QurworkCredential } from './qurwork.js'
// DevEco Code（`deveco`，2026-12-12）：华为账号网页 OAuth 型渠道。凭据是
// `access_token`（推理/目录）+ 长期 `jwt`（续期唯一材料）；refreshToken 恒空串。
// 判重按凭据里的稳定身份 `user_id`（换发的令牌不能当身份），走账号池的
// `findAccountIdByIdentityField` —— 不在这里再写一份逐账号读凭据的循环。
import type { DevecoAuth } from './deveco-auth.js'
import { DEVECO } from './deveco-product.js'
import { clearDeadModels, deadModelIdsFor } from './dead-model-store.js'
import { OPENCODE } from './opencode-product.js'
import type {
  ProviderAccountEntry,
  BackupImportMode,
  RpcBackupExportRequest,
  RpcBackupExportResponse,
  RpcBackupImportRequest,
  RpcBackupImportResponse,
  RpcBackupStatusResponse,
  RpcListAccountsRequest,
  RpcCreateAccountRequest,
  RpcPollLoginRequest,
  RpcSubmitCallbackRequest,
  RpcPollLoginResponse,
  RpcLoginSubmitCallbackRequest,
  RpcLoginSubmitCallbackResponse,
  RpcUpdateAccountRequest,
  RpcDeleteAccountRequest,
  RpcReorderAccountsRequest,
  RpcGetProviderOrderResponse,
  RpcSetProviderOrderRequest,
  RpcSetClosedProviderFollowsOrderRequest,
  RpcSetClosedProviderFollowsOrderResponse,
  RpcRefreshAccountRequest,
  RpcRetestAccountRequest,
  RpcRetestAllRequest,
  RpcTestAccountRequest,
  RpcTestAccountResponse,
  RpcResetAccountRequest,
  RpcResetAllRequest,
  RpcCreditsStatusRequest,
  RpcCreditsStatusResponse,
  RpcCreditsClaimAllRequest,
  RpcCreditsClaimAllResponse,
  RpcBuddyGrowthAccountResult,
  RpcCreditsClaimSummary,
  RpcCreditsBalancesRequest,
  RpcCreditsBalanceExtra,
  RpcCreditsBalancesResponse,
  RpcBuddyClaimCompensationRequest,
  RpcBuddyClaimCompensationResponse,
  RpcBuddyCompensationStatusRequest,
  RpcBuddyCompensationStatusResponse,
  RpcClineQuotaRequest,
  RpcClineQuotaResponse,
  RpcClineRequestLogRequest,
  RpcClineRequestLogResponse,
  RpcSendSmsRequest,
  RpcSendSmsResponse,
  RpcSubmitSmsRequest,
  RpcSubmitSmsResponse,
  RpcOnboardingStatusRequest,
  RpcOnboardingStatusResponse,
  RpcOnboardingClaimRequest,
  RpcOnboardingClaimResponse,
  RpcLoomyPermanentLockRequest,
  RpcPermanentLockRequest,
  RpcPermanentLockResponse,
  RpcModelListRequest,
  RpcModelListResponse,
  RpcModelListEntry,
  RpcModelSetDisabledRequest,
  RpcModelSetDisabledResponse,
  RpcAggregateCatalogResponse,
  RpcAggregateSetRejectedRequest,
  RpcAggregateClearRejectedRequest,
  RpcAggregateRejectionsResponse,
  RpcAggregateSetAllowedRequest,
  RpcAggregateSetOrderRequest,
  RpcAggregateSetOrderResponse,
  RpcAggregateSetOrderModeRequest,
  RpcAggregateSetOrderModeResponse,
  RpcAggregateRejectNonExpiringResponse,
  RpcAggregateActiveProviderResponse,
  RpcAggregateExpiryOrderResponse,
  RpcModelSetAllDisabledRequest,
  RpcModelSetAllDisabledResponse,
  RpcModelSetDisabledManyRequest,
  RpcModelSetDisabledManyResponse,
  RpcModelClearDeadRequest,
  RpcModelClearDeadResponse,
  RpcProviderStatusRequest,
  RpcProviderStatusResponse,
  RpcProviderSetEnabledRequest,
  RpcProviderSetEnabledResponse,
  RpcGatewayStatusResponse,
  RpcGatewaySetEnabledRequest,
  RpcGatewaySetAllowLanRequest,
  RpcNativeSearchGetEnabledResponse,
  RpcNativeSearchSetEnabledRequest,
  RpcNativeSearchSetEnabledResponse,
  RpcAnalyzeImageGetEnabledResponse,
  RpcAnalyzeImageSetEnabledRequest,
  RpcAnalyzeImageSetEnabledResponse,
  RpcReasoningDefaultGetEnabledResponse,
  RpcReasoningDefaultSetEnabledRequest,
  RpcReasoningDefaultSetEnabledResponse,
  RpcLoginPreferencesGetEnabledResponse,
  RpcLoginPreferencesSetEnabledRequest,
  RpcLoginPreferencesSetEnabledResponse,
  RpcSessionBalanceGetEnabledResponse,
  RpcSessionBalanceSetEnabledRequest,
  RpcSessionBalanceSetEnabledResponse,
  RpcStrictManualOrderGetRequest,
  RpcCreditWindowGetRequest,
  RpcCreditWindowSetRequest,
  RpcCreditWindowResponse,
  RpcStrictManualOrderGetResponse,
  RpcStrictManualOrderSetRequest,
  RpcStrictManualOrderSetResponse,
  RpcBuddyGuardResponse,
  RpcBuddyGuardSetModeRequest,
  RpcBuddyGuardSetGapRequest,
  RpcBuddyGuardSetRotatableRequest,
  RpcRequestIntervalGetRequest,
  RpcRequestIntervalSetRequest,
  RpcRequestIntervalResponse,
  RpcPanelEntryGetResponse,
  RpcPanelEntrySetRequest,
  RpcPanelEntrySetResponse,
  RpcGatewayModel,
  RpcCaptchaDemandResponse,
  RpcCaptchaCarrierUrlResponse,
  RpcCaptchaContributeRequest,
  RpcCaptchaContributeResponse,
  RpcUsageBadgeRequest,
  RpcUsageBadgePreferenceRequest,
  RpcUsageBadgePreferenceResponse,
  RpcUsageTokenLedgerRequest,
  RpcUsageTokenLedgerResponse,
  RpcUsageTokenLedgerHistoryRequest,
  RpcUsageTokenLedgerHistoryResponse,
  RpcUsageTokenLedgerDeleteDayRequest,
  RpcUsageTokenLedgerDeleteDayResponse,
  RpcUsageAutoCheckinRequest,
  RpcUsageAutoCheckinResponse,
  ProviderStatus,
  CatalogHealth,

  ProviderAccountStatus,
  RpcSubagentRotationSetting,
  RpcCreditWindowModelsRequest,
  RpcCreditWindowModelEntry,
  RpcCreditWindowModelsResponse,
} from './types.js'
import {
  BADGE_PREFERENCES,
  createBadgePreferenceStore,
} from './badge-preferences.js'
import { createReasoningPreferenceStore } from './reasoning-preferences.js'
import { createLoginPreferenceStore } from './login-preferences.js'
import { createUsageBadge, type BadgeRpcResult } from './usage-badge.js'
import { createAutoCheckin, createAutoCheckinStore } from './auto-checkin.js'
import { selectCheckinProviders } from './checkin-targets.js'

/** Jet Hub RPC API 路径 */
export const JET_HUB_API_PATH = '/api/jet-hub'
/**
 * 内部 captcha **载体页**的 GET 路径（与 GUI 同源，故 `<webview>` 能导航过来）。
 *
 * ⚠ 它挂在 `/api/` 前缀下，因而不是「随便一个静态页」：DSH 的 `/api` 路由会先过
 *   Connection 的 Host/Origin 栏与**浏览器会话认证**（`dsh-client-connection` 的
 *   `admit()` ⇒ 未认证回 401）。桌面版的 guest 与 GUI 是否同 partition、
 *   因而带得上那份会话 cookie，属 Task 5 的**实测项**，不在这里放宽。
 */
export const CAPTCHA_CARRIER_PATH = '/api/jet-hub/captcha-carrier'
/** Gateway RPC 端点名（connection.rpc.call 的 endpoint 参数） */
const JET_HUB_ENDPOINT = 'jet-hub'

/** 生成 8 字符随机短 ID（小写 hex） */
function shortId(): string {
  const buf = new Uint8Array(4)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 豆包凭据的**账号指纹**：cookie 头里 `sessionid` 的值（同一账号恒定、
 * 不同账号不同）。
 *
 * ⚠️ 取不到（cookie 缺失 / 畸形）返回 `undefined` —— 判重据此跳过，
 * **不**把「读不出指纹」的账号错判成互不相同。
 */
function doubaoSessionIdOf(credential: unknown): string | undefined {
  const cookie = (credential as { cookie?: unknown } | null | undefined)?.cookie
  if (typeof cookie !== 'string' || cookie.length === 0) return undefined
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    if (pair.slice(0, eq).trim() !== 'sessionid') continue
    const value = pair.slice(eq + 1).trim()
    return value.length > 0 ? value : undefined
  }
  return undefined
}

/**
 * OfficeAce 登录中间态的有效期（毫秒）—— **判据的唯一实现处**。
 *
 * ## 为什么必须有（Gitee issue IKM741 的 A 档：登录中止留幽灵占位账号）
 *
 * `account.create` **先** `pool.addAccount` 登记占位条目、**再**返回 `loginUrl`，
 * 此后由 `login.poll` 轮询取 code。用户**打开授权页但没完成授权就关掉**时
 * （issue 原话「好像是没回调 callback」），云侧永远不会给出 code ⇒ 占位条目
 * **永久残留**成一张「凭据未配置」的幽灵卡片，而它没有任何入口会被清理
 * （issue 原话「还要手动删一次」）。
 *
 * ⚠️ **不能判成「失败」来清理**：「用户还没授权完」与「正在轮询」必须同形 ——
 * 判成失败会**删掉正在进行的正常登录**。故判据只能是**时间**。
 *
 * 客户端自己的轮询上限是 5 分钟（`plugin-src/client/jet-hub.js` 的
 * `deadline = Date.now() + 300000`），超时后它停表并关窗 —— 那之后这个中间态
 * 在结构上已经**不可能**再拿到 code。这里取 **4 倍余量**（20 分钟），让
 * 「慢网络 / 用户在多个窗口间切换」都还有救，而残留最多存活 20 分钟。
 *
 * `DSH_OFFICEACE_PENDING_TTL_MS` 可覆盖（**测试与 e2e 用**：判据必须是
 * 「确定时刻」可驱动的，见 `healExpiredAccounts` 的 `now` 注入点那条教训）。
 * ⚠️ 非法值（NaN / ≤0）回落默认值：`parseInt(x) || default` 那种写法会把
 * **显式传 0** 也吃掉，而 0 在这里是合法且有意义的值（「立即收口」）。
 */
export function officeacePendingTtlMs(): number {
  const raw = process.env.DSH_OFFICEACE_PENDING_TTL_MS
  if (raw === undefined || raw.trim().length === 0) return OFFICEACE_PENDING_TTL_MS_DEFAULT
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < 0) return OFFICEACE_PENDING_TTL_MS_DEFAULT
  return parsed
}

/** {@link officeacePendingTtlMs} 的默认值（20 分钟 = 客户端轮询上限的 4 倍）。 */
export const OFFICEACE_PENDING_TTL_MS_DEFAULT = 20 * 60_000

/**
 * 判「这份 OfficeAce 登录中间态是否已被用户中止」—— **判据的唯一实现处**。
 *
 * 抽成纯函数（而不是内联在收口循环里）的理由与 `officeacePendingTtlMs` 同源：
 * 边界（恰好 TTL、TTL 前 1ms）必须能被**确定地**测到 —— 内联时判据隐含在
 * 一次 `Date.now()` 调用里，用例只能靠跨毫秒的运气命中（本仓库已实测过
 * 「20 次只有 10 次变红」的同型事故）。
 *
 * ⚠️ **中间态缺失 ⇒ 判定为「已中止」**（`pending === undefined` 返回 true）：
 * 那种形态是「宿主重启过，中间态（内存 Map）丢了，而池里的占位条目还在盘上」
 * —— 它同样拿不到 code（state 已随进程消失），属于**必须收口**的残留。
 * ⚠️ 但收口**仍要过凭据那道闸**（见 `sweepAbandonedOfficeAceLogins`）：重启后
 * 若凭据早已落库，条目必须保留。
 *
 * ## ⚠️⚠️ 「在途」是**显式状态**，不是时间推断（2026-10-17 红队 P2 + P4 两轮打穿）
 *
 * 判据演化（每一步都由可复现探针推动）：
 *
 * | 版本 | 判据 | 红队打穿的形态 |
 * |---|---|---|
 * | 初版 | `now - pending.at > TTL`，且落库**前**就删 pending | **P2**：落库中任何 `account.list` 都删号（不需要 TTL 到期） |
 * | 二版 | 把 `delete` 挪到落库**之后** | **P4**：落库**耗时 > TTL** 时，`pending` 虽在仍判「已中止」⇒ 同样删号 |
 * | 三版（本版） | **`settling` 显式在途标记**：为真时**无条件**返回 false | —— |
 *
 * ⚠️ 我一度想用「`login.poll` 每次刷新 `at`」这个更省的替代（红队也提了）：
 *    它对**真机**有效（客户端每 1 秒轮询），但**结构上仍不严密** ——
 *    只要 `account.list` 在两次轮询之间到达、且 `at` 恰好已过 TTL，判据仍会误判。
 *    红队探针（只调 `account.list`、不调 `login.poll`）正是这样打穿它的。
 *    ⇒ 「在途」必须是**离散可分**的状态，**不能靠任何时间判据近似**。
 *
 * @param pending - 该账号的中间态（`undefined` = 没有 / 已随重启丢失）。
 * @param nowMs - 「现在」的毫秒时刻（**入参化**，不在这里读时钟）。
 */
export function isAbandonedOfficeAceLogin(
  pending: { at: number; settling?: boolean } | undefined,
  nowMs: number,
): boolean {
  if (pending === undefined) return true
  /**
   * ⚠️⚠️ **落库进行中 ⇒ 绝不判「已中止」**（与 TTL 无关）。
   *
   * 这一格是「不可逆删除必须建立在**确证**上」的最后一道：该账号此刻正把凭据
   * 写进库，删掉它就是**销毁用户刚完成授权的登录**（`removeAccount` 连带
   * `credentials.unset`，不可逆且用户零提示）。
   * ⚠️ 判据放在 TTL 之前 —— 顺序即语义：**在途优先于超时**。
   */
  if (pending.settling === true) return false
  // ⚠️ 用 `>`（严格大于）：恰好等于 TTL 时**仍算进行中** —— 边界方向与
  //    `healExpiredAccounts` 的 `now() >= deadlineAt`（反向）刻意不同，
  //    因为这里的「收口」是不可逆的删除，宁可多留一轮。
  return nowMs - pending.at > officeacePendingTtlMs()
}

/**
 * ZCode 登录渠道的白名单归一。
 *
 * ## 为什么要有这道
 *
 * `account.create` 的载荷来自**客户端自报**（RPC 入口没有 schema 校验），
 * 而 `ZcodeLoginProvider` 只是个 TypeScript 联合类型 —— 运行时任何字符串都能进来。
 * 原先只写 `req.zcodeProvider ?? 'bigmodel'`：缺省兜底是对的，但**没有校验**，
 * 传入 `zhiPu` / `ZAI`（大小写不同）这类未登记值会被原样送进
 * `startZcodeLogin` → 打到一个不存在的授权端点，表现为
 * 「授权页打不开」或「轮询到超时」这类极难定位的失败。
 *
 * ## 为什么**回落**而不是报错
 *
 * 回落方向与既有的 `?? 'bigmodel'` 兜底一致：老客户端、新客户端、
 * 手改过载荷的用户都还能登录（只是用缺省渠道）。且前端只会下发下拉框里的
 * 两个值，正常路径永远走不到这条分支 —— 它是**兜底**不是**主路径**。
 * 真正非法的输入会留一条 `console.warn`（与本文件其余告警同一惯例），
 * 便于事后发现是哪个客户端在发怪值。
 *
 * @param raw 客户端自报的渠道（可能未登记）
 * @returns 可安全交给 `zcode.startLogin` 的渠道
 */
export function normalizeZcodeLoginProvider(raw: string | undefined): ZcodeLoginProvider {
  if (raw === 'zai') return 'zai'
  if (raw !== ZCODE_LOGIN_PROVIDER) {
    // ⚠ 只在**非缺省**时记 warn：`undefined` 是绝大多数调用方的形态（老客户端不传），
    //   对它刷日志等于每建一个账号多一行噪音，会把真正的异常埋掉。
    if (raw !== undefined) {
      console.warn(
        `[jet-hub] 未登记的 zcode 登录渠道 ${JSON.stringify(raw)}，已回落到 ${ZCODE_LOGIN_PROVIDER}`,
      )
    }
  }
  return ZCODE_LOGIN_PROVIDER
}

/** 解析 Buddy 凭据 JSON；解析失败返回 undefined。 */
function parseBuddyCredential(raw: string): BuddyCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as BuddyCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 解析 CodeArts 凭据 JSON；解析失败返回 undefined。 */
function parseCodeArtsCredential(raw: string): CodeArtsCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as CodeArtsCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_key_id === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 解析 LobsterAI 凭据 JSON；解析失败返回 undefined。 */
function parseLobsteraiCredential(raw: string): LobsteraiCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as LobsteraiCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 解析 Qoder 凭据 JSON；解析失败返回 undefined。 */
function parseQoderCredential(raw: string): QoderCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as QoderCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 解析 TRAE 凭据 JSON；解析失败返回 undefined。 */
function parseTraeCredential(raw: string): TraeCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as TraeCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 解析 Cline 凭据 JSON；解析失败返回 undefined。 */
function parseClineCredential(raw: string): ClineCredential | undefined {
  try {
    const parsed = JSON.parse(raw) as ClineCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 构造 Raccoon 账号的**展示名**：`账号 A (1100)`。
 *
 * ## 为什么要追加手机号尾号
 *
 * 服务端的 `name` 是**自动生成的默认名**（实测本机账号的默认名形如
 * 「Raccoon」+ 随机串；昵称已脱敏，原为真实账号）。实证：
 *
 * - `GET /user_info` 的 `data.name = "账号 A"`；
 * - JWT payload 里同样带 `name: "账号 A"`（官方客户端就是读这个：
 *   `M = () => { ... userName: t.name, id: t.sid }`）；
 * - `wechat_bindings` 只有 `[{id, bound_at}]` —— **没有微信昵称/头像**。
 *   微信扫码走 `snsapi_login`（只给 openid），要昵称需额外申请
 *   `snsapi_userinfo`，这里显然没申请。
 *
 * 所以「显示 `账号 A`」本身与官方一致、**不是取错字段**；但它是默认名，
 * 注册第二个账号时服务端很可能又给一个相近的名字 → 多账号重名、无法区分。
 *
 * 修法参考 Loomy（`Loomy 2222`）：这边有真实名字可用，故**保留原名再挂尾号**，
 * 兼顾「看得出服务端原名字」与「多账号可区分」。
 *
 * 退化顺序：昵称 + 手机号尾号 → 昵称 + 用户 id → 昵称 → 账号 id。
 * ⚠️ 手机号取**后 4 位**（够区分且不完整暴露号码）。
 */
export function buildRaccoonNickname(
  credential: Pick<RaccoonCredential, 'nickname' | 'phone' | 'user_id'>,
  fallbackId: string,
): string {
  const nickname = typeof credential.nickname === 'string' ? credential.nickname.trim() : ''
  const phone = typeof credential.phone === 'string' ? credential.phone.trim() : ''
  const userId = typeof credential.user_id === 'string' ? credential.user_id.trim() : ''

  // 消歧后缀：优先手机号尾号（更利于用户辨认是哪个号），否则用户 id
  const suffix = phone.length >= 4
    ? phone.slice(-4)
    : userId.length > 0 ? userId : ''

  if (nickname.length > 0) {
    // 已有该后缀时不重复追加（例如服务端名字里本就带手机号尾号）
    return suffix.length > 0 && !nickname.includes(suffix) ? `${nickname} (${suffix})` : nickname
  }
  if (suffix.length > 0) return `Raccoon ${suffix}`
  return fallbackId
}

/**
 * 支持「锁定永久积分」的 provider 白名单。
 *
 * ⚠️ **必须与前端 `plugin-src/client/jet-hub.js` 的 `supportsPermanentLock` 一致**：
 * 前端拿它决定要不要渲染按钮、要不要发读取请求；后端拿它拒绝越权写入。
 * 两边不一致的后果是「按钮出现但点了报错」或「功能存在却点不出来」。
 *
 * 登记条件：**余额响应里能拿到逐包的到期时间**（归一化到 `deductionEndTime`），
 * 从而分出「快到期」与「不会马上作废」两桶。判据见
 * `buddy-balance-rank.ts` 的 `splitBuddyCreditsByExpiry` —— 它只读通用的
 * `packages[].{ active, remaining, deductionEndTime }`，**与 provider 无关**。
 *
 * | provider | 分桶依据 |
 * |---|---|
 * | Loomy | 服务端直接给 `dailyBalance`（当日到期）与 `balance`（永久）两个命名池 |
 * | CodeBuddy / WorkBuddy | 资源包列表的 `DeductionEndTime` 距今是否满窗口天数 |
 * | TRAE（字节） | 资源包列表的**条目级** `expire_time`（秒级 Unix 时间戳） |
 * | LobsterAI（有道） | 资源包列表的 `expiresAt`（ISO 8601） |
 *
 * ⚠️ TRAE / LobsterAI **不区分「每日额度」与「永久积分」两个命名池**，但同样能按
 * 到期时间分桶 —— 对锁定功能而言，判据只需「会不会马上作废」，与池的名字无关。
 * 拿不到到期时间的包归入**永久桶**（保守方向：宁可锁定时少用一个号，
 * 也不要把长期积分误当快到期烧掉，见 `splitBuddyCreditsByExpiry` 注释）。
 *
 * 仍未登记的渠道（CodeArts / Qoder / Cline / Raccoon / Minimax / ZCode / Gemini /
 * OpenCode）：余额响应里没有逐包到期时间，或根本没有资源包列表 ——
 * 分不出两桶，登记进来只会多一个无效开关。
 *
 * ## ⚠️ 2026-10-08 起从 `PROVIDER_REGISTRY` 派生
 *
 * 原先这是一份手抄 `Set`，而客户端 `supportsPermanentLock` 读的是 registry 的
 * `permanentLock` 字段 ⇒ **两处必须一致**（不一致会出现「按钮渲染出来了，
 * 点了却报 bad-request」）。现在两侧同出一个字段，不再可能漂移。
 * 上面那张「分桶依据」表已随值迁移到 registry 里各条的注释。
 *
 * ⚠️ **本常量是模块级、但这里安全**：它只读 `PROVIDER_REGISTRY`（Task 1 的
 * **静态数据**），**不读 runtime 注册表** —— 后者要到 `apply()` 才填充，
 * 模块级求值会得到空集（`WIRED_EXPIRY_PROVIDERS` 那条注释记的正是这个陷阱，
 * 但那里是**刻意**保持常量的，理由见 `aggregate-expiry.ts`）。
 * 判据是「读的是不是静态数据」，不是「是不是模块级常量」。
 */
export const PERMANENT_LOCK_PROVIDERS: ReadonlySet<string> = new Set(
  PROVIDER_REGISTRY.filter((d) => d.permanentLock === true).map((d) => d.id),
)

/**
 * 汇总一次批量领取的结果。
 * 纯函数，便于单测；inactive（无资格/活动结束）与 failed 分开计数，
 * 因为前者是正常的业务状态、后者才是需要用户关注的问题。
 *
 * ★ **按单位分开累加**（2026-10-04，真实缺陷）：`totalCredit` 这个标量会把
 * 不同量纲加在一起（ZCode 的 1 亿 token + 100 积分 = `100000100`），单位信息
 * 一旦在这一层丢掉，下游无论怎么写文案都只能标一个「积分」。故同时产出
 * `totalByUnit`，消费方一律用它（见 `RpcCreditsClaimSummary.totalByUnit`）。
 *
 * ⚠️ `totalCredit` **保留原语义**（跨单位求和），只为不破坏既有契约；
 * **不要**在展示路径上用它 —— 那正是本缺陷的成因。
 */
export function computeClaimSummary(outcomes: readonly ClaimOutcome[]): RpcCreditsClaimSummary {
  const summary: RpcCreditsClaimSummary = {
    claimed: 0, totalCredit: 0, alreadyClaimed: 0, inactive: 0, failed: 0, coversToday: 0,
    totalByUnit: { token: 0, credit: 0 },
  }
  for (const outcome of outcomes) {
    switch (outcome.kind) {
      case 'claimed':
        summary.claimed += 1
        summary.totalCredit += outcome.credit
        // ⚠️ 单位缺省按 `credit`（与 `ClaimOutcome.unit` 的声明一致）——
        // 只有 ZCode 显式传 `'token'`，其余 11 个渠道逐字不变。
        summary.totalByUnit[claimUnitOf(outcome.unit)] += outcome.credit
        // ⚠️ 只有**覆盖今天**的领取才算「今天已处理」。`coversToday:false` 是
        // 渠道自己标的（当前是 Qoder 刷新前那一轮），见 `credits.ts` 的字段说明。
        if (outcome.coversToday !== false) summary.coversToday += 1
        break
      case 'already-claimed':
        summary.alreadyClaimed += 1
        if (outcome.coversToday !== false) summary.coversToday += 1
        break
      case 'inactive':
        summary.inactive += 1
        break
      case 'failed':
        summary.failed += 1
        break
      default: {
        // 编译期穷尽性检查：ClaimOutcome 未来新增 kind 时此处会报错，
        // 迫使作者显式决定它该计入哪一栏，而不是被静默漏计。
        const exhaustive: never = outcome
        void exhaustive
        // 运行期兜底：类型声明与运行时不符（未知 kind）时按 failed 计入，
        // 宁可多报一个失败，也不让结果凭空消失。
        summary.failed += 1
        break
      }
    }
  }
  return summary
}

/**
 * 积分端点的可注入依赖。
 *
 * 抽出这一层是为了让「逐账号处理」能脱离 `ctx.connection.fetch` 注册流程
 * 单独单测：端点内不做任何业务判断，只负责取账号列表并转交下面的纯函数。
 *
 * **对凭据/产品类型做泛型化**（而非写死 Buddy 系类型）：LobsterAI 的协议
 * 完全不同（无签名、三步签到、身份字段是 keyfrom），但「逐账号顺序执行、
 * 单个失败不中断、凭据解析在 try 之内」这套编排逻辑是**通用**的。
 * 泛型化让 `collect*` 三兄弟只写一遍，两套协议各自注入自己的下钻函数。
 * 默认类型参数保持 Buddy 系，故既有调用点与测试一行都不用改。
 */
export interface CreditsEndpointDeps<
  TCredential = BuddyCredential,
  TProduct = BuddyProduct,
> {
  /**
   * 解析凭据引用。
   * 按设计该接口**不可信**（凭据可能已被外部删除、provider 后端异常），
   * 实现允许抛错，调用方必须把异常算在单个账号头上。
   */
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
  /** 查询签到状态；默认使用真实的 fetchCheckinStatus。 */
  fetchStatus?: (credential: TCredential, product: TProduct, accountId?: string) => Promise<CheckinStatus | null>
  /**
   * `collectCreditsStatus` 的**并发度**；默认 3。
   *
   * 只影响 `credits.status` 这一趟逐账号查询（见该函数的长注释）。
   * `1` = 完全串行（升级前语义）；测试与将来调参用。
   */
  concurrency?: number
  /** 执行签到领取；默认使用真实的 claimDailyCheckin。 */
  claim?: (credential: TCredential, product: TProduct, entry: ProviderAccountEntry) => Promise<ClaimOutcome>
  /**
   * 领取之后的下钻钩子，返回值原样带进 {@link RpcCreditsClaimAllResponse} 的
   * `growth` 字段。
   *
   * 存在的理由：成长中心任务与签到**共用同一趟逐账号循环**才能避免把凭据解析
   * 做两遍（凭据可能被外部删除，解析两次会得到两次不同的失败路径）。而它又
   * **不能**混进 `claim` 本身 —— `claim` 的返回类型是 `ClaimOutcome`，装不下
   * 22 项任务的逐项判据。
   *
   * ⚠️ **只有 buddy 注入**（`workbuddy` 后端没有成长中心，见 `src/product.ts`
   * 的 `WORKBUDDY` 注释）；其余 provider 不传，行为逐字不变。
   *
   * ⚠️ 2026-10-08（Task 4）：**「哪家有成长中心」不再由本文件的手抄集合判定**
   *（原 `GROWTH_CAPABLE_PROVIDERS` 已删除），改由「该家是否提供
   * `ProviderCredits.afterClaim`」回答。本钩子仍是**同一个骨架接缝**，
   * 只是调用侧的门控换成了能力表。
   */
  afterClaim?: (
    credential: TCredential,
    product: TProduct,
    entry: ProviderAccountEntry,
    outcome: ClaimOutcome,
    /**
     * 整轮共享的截止时刻（`Date.now()` 口径），或 `undefined` 表示不限时。
     *
     * ⚠️ 逐账号预算是**每账号**上限，N 个账号会线性累加；宿主 RPC 的超时上界
     * 由 dsh 侧决定，本插件不可见也不可控。故另给一个整轮预算，让「账号很多」
     * 时也能**如实停住并报出哪些账号没跑**，而不是撞上宿主超时后前端只看到一个
     * 无来由的失败。
     */
    roundDeadlineAt: number | undefined,
  ) => Promise<RpcBuddyGrowthAccountResult | undefined>
  /**
   * 签到收尾的**附加提示**（可选；对 `claimed` 与 `already-claimed` **都会跑**）。
   *
   * ## 为什么需要它（2026-10-20 用户报障，真机截图）
   *
   * TRAE 的「1024 打卡抽奖」应该在**点签到按钮**时触发。第一版把抽奖挂在
   * `claimTraeDailyCheckin` 内部 ⇒ **几乎永不触发**：本家 `precheckStatus: true`，
   * `credits.claimAll` 会先查状态，今天已签到就直接回 `already-claimed`、
   * **根本不调 `claim`**（见上面 `precheck` 那段）。而「已签到」恰恰是最该抽奖的
   * 时机（签到后才解锁抽奖）⇒ 用户实测 4 个账号全显示「今天已签到」、
   * 一条抽奖信息都没有。
   *
   * ## 契约
   *
   * - 返回**字符串** ⇒ 追加到该账号的 `outcome.message`（客户端已经渲染这一行）；
   * - 返回 `undefined` ⇒ 什么都不加（**不该抽的情形必须回 undefined**，
   *   报「今天本来就不该抽」只会制造噪声）；
   * - **永不抛**：抽奖是不可逆写操作且会因「今日已参与 / 窗口外 / 无资格」失败，
   *   那些都**不是**签到失败（本仓库有两轮「登录成功却因记账失败被报成失败」事故史）。
   *
   * ⚠️ 目前有两家注入：`trae`（抽奖）与 `workbuddy` 国际版（活跃上报）。
   * ⚠️ **第四参 `outcome` 是必需的**（PR #87 审计 P1-1/P1-2）：接线层要是只映射
   * 前三个参数，实现里两种结局（`inactive` / `failed`）与两种执行
   * （`claimed` / `already-claimed`）行为会**逐字相同** —— 领取失败照样产生
   * 用户可见副作用（在人家账号里建会话），而且日志零字，结构上查不出来。
   * 其余 provider 不传 ⇒ 行为逐字不变。
   */
  afterClaimNote?: (
    credential: TCredential,
    product: TProduct,
    entry: ProviderAccountEntry,
    outcome: ClaimOutcome,
  ) => Promise<string | undefined>
  /** 查询积分余额；默认使用真实的 fetchCreditBalance。 */
  fetchBalance?: (credential: TCredential, product: TProduct, accountId?: string) => Promise<CreditBalance | null>
  /**
   * 余额查询的**带原因**版本（优先于 {@link fetchBalance}）。
   *
   * 为什么需要它：`fetchBalance` 只用 `null` 表达「查不到」，调用方统一回
   * 「余额查询失败」。但 CodeArts 还有第三种情形 —— **非积分计费账户**
   * （Token 计费）：它不是故障，如实显示「余额查询失败」会把用户引向错误的
   * 排查方向。该钩子让实现能带回精确文案，同时仍复用本函数的逐账号编排
   * （顺序执行、单账号失败不中断、凭据解析在 try 之内）。
   */
  fetchBalanceDetailed?: (
    credential: TCredential,
    product: TProduct,
    accountId?: string,
  ) => Promise<{ balance: CreditBalance | null; error?: string; extra?: RpcCreditsBalanceExtra }>
  /**
   * 整轮（全部账号）的时间预算（毫秒）。缺省 30 分钟。
   *
   * 与逐账号的 `budgetMs`（`afterClaim` 内透传）是**两个独立闸门**：前者管
   * 「账号很多」，后者管「单个账号卡住」。传0 或负数表示不限时。
   */
  roundBudgetMs?: number
  /** 单账号异常时的告警出口（不参与控制流）。 */
  warn?: (message: string) => void
  /**
   * **共享余额读数缓存**的回写出口（2026-10-15，规格 §5.7）。
   *
   * ## ⚠️ 为什么是「回写」而不是「改读」（本端点的响应形状约束）
   *
   * 本端点的响应是 `{ balance, error?, extra? }`，比折算路径要的 `CreditBalance`
   * **多两个字段**（Gemini 的 `extra` 来自另一个端点）⇒ 让本端点「读」缓存会**丢字段**。
   * ⇒ 本端点继续用自己的取数（**响应逐字节不变**），但把拿到的 `balance`
   * **写回**缓存 —— 于是聚合折算能命中面板刚查过的那一条。
   *
   * ⚠️ 省略时本端点行为与升级前**逐字节相同**（未接线 = 无回写）。
   */
  writeBalance?: (accountId: string, balance: CreditBalance | null, extra?: RpcCreditsBalanceExtra) => void
  /**
   * ★ **共享余额读数缓存**的**读**出口（2026-10-16，issue IKMCOO 缺陷 1 + 用户要求）。
   *
   * ## 为什么需要它（与上面 `writeBalance` 互补）
   *
   * `writeBalance` 只让**别的消费者**命中本端点的读数；本端点自己**每次调用
   * 仍逐账号打上游**。而本端点有**多个调用方**（面板渲染、用量徽标的分钟级
   * 轮询——见 `usage.badge` 内部直接调 `credits.balances`），于是同一个账号在
   * 一分钟里被查 N 次：上游抖动时一失败就整批拖住，用户看到「面板加载很久」。
   *
   * ⇒ 本钩子让端点**先吃共享读数**（含陈旧兼顶），命中即零网络请求。
   *
   * ## ⚠️ 形状约束：`extra` 现在**随读数一起缓存**（双审 F3）
   *
   * 返回 `{ balance, stale, at, error?, extra? }`；`extra` 是上次成功读数
   * 真实带回来的（ZCode `zcodeQuotaNote` / Gemini `accountTier`），不是编造。
   *
   * @param accountId - 账号池条目 id。
   * @param force - `true` 时跳过缓存（含兼顶），强制回源 —— 面板「刷新」按钮。
   * @returns 读数（成功/兼顶旧值都可能）；`undefined` ⇒ **本次没有可用的缓存读数**，
   *   调用方**照常发请求**（折叠的可用性不得依赖缓存是否接线）。
   *
   * ⚠️ **`balance: null` 是「确定失败」不是「没读到」**（2026-12-12 独立对抗审计 P1-3）：
   *   `force` 下 `readStale` 已经回源过一次，失败读数原样交回来（见 `cachedBalanceOf`）
   *   ⇒ 调用方**不得**再回源一次（否则上游抖动时每个账号打两次上游）。
   *   判据是 `undefined` 与否，**不是** `balance` 是否为空。
   */
  readCachedBalance?: (
    accountId: string,
    options: { force?: boolean },
  ) => Promise<CachedCreditBalance | undefined>
  /**
   * 载荷里的 `force`（面板「刷新积分」按钮）。
   *
   * ⚠️ **必须透传给 {@link CreditsEndpointDeps.readCachedBalance}**（审计 P1-1）：
   *   不传 ⇒ 「刷新」退化成「再读一次缓存」，且在兼顶场景下**看起来成功**
   *   （返回旧值 + 一句「本次查询失败」），比报错更误导。
   */
  force?: boolean
  /**
   * 领取前是否先查一次签到状态（默认 `true`）。
   *
   * CodeBuddy 系拆成「查状态 + 领取」两个独立端点，先查可以省掉一次无效的
   * 领取请求（活动未开 / 今天已领时直接短路）。
   *
   * ⚠️ **本骨架只认这个布尔，不认 provider**：各家的取值由能力表给出
   *（`ProviderCredits.precheckStatus`，见 `src/provider-runtime.ts` 的完整
   * 「哪家 true / 哪家 false 及各自实测理由」）。本文件**不重复那张表**
   * —— 一处语义两套判据必然漂移（本仓库首条红线）。
   *
   * ⚠️ 调用方若省略它，骨架会回落到**默认的 buddy 式** `fetchCheckinStatus`。
   * 对**没有同构状态端点**的渠道（如 loomy）那是**发错端点的必然失败请求** ——
   * 故那些家**必须显式传 `false`**，而不是靠「没配 fetchStatus 就会跳过」这种
   * 想当然的推断（骨架不看 `fetchStatus` 是否存在）。
   */
  precheckStatus?: boolean
  /**
   * 默认实现（`fetchCheckinStatus` / `claimDailyCheckin` / `fetchCreditBalance`）
   * 使用的 fetch。
   *
   * ⚠️ **必须经此注入，不要在调用点直接 `fetch(...)`**：这些默认实现的真实签名是
   * `(credential, product, fetcher)`，而本模块的历史写法是
   * `deps.claim ?? (claimDailyCheckin as unknown as …)`，把三参函数硬转成
   * 「只传两个参数」的类型 —— 于是调用点写 `claim(credential, product, entry)`
   * 时，`entry` 落进了 `fetcher` 位置，运行时抛
   * **`TypeError: fetcher is not a function`**（真实缺陷：用户一键领取 4 个
   * CodeBuddy 账号全部失败）。
   *
   * 现改为**显式包装**默认实现（见下面的 `resolveClaim` 等），既保留 `entry`
   * 给需要它的 provider（TRAE 用 `entry.id` 取签到设备代次），又把 fetcher
   * 正确送进第三参。未提供时用全局 `fetch`。
   */
  fetcher?: typeof fetch
}

/**
 * `credits.status` 逐账号查询的**默认并发度**。
 *
 * 3 的依据与代价见 `collectCreditsStatus` 函数体内那段注释（**不要**用「浏览器
 * 默认 6」来论证 —— 那是不同量纲）。
 */
export const DEFAULT_CREDITS_STATUS_CONCURRENCY = 3

/**
 * `credits.status` 逐账号查询的**并发硬上界**。
 *
 * ## ⚠️ 为什么必须有它（2026-10-22 审计打穿）
 *
 * 初版的上界是 `accounts.length`：
 *
 * ```ts
 * Math.max(1, Math.min(deps.concurrency ?? 3, accounts.length || 1))
 * ```
 *
 * 于是 `deps.concurrency = 1e10`（任何 ≥ 账号数的安全整数）⇒ 并发度 = 账号数
 * ⇒ **31 个账号 = 31 个并发请求打同一上游**（实测峰值 31）。注释说的「3 个并发
 * 压力很低」这个保护**只由 `accounts.length` 约束，没有任何硬顶**。
 *
 * ⇒ 上界改为本常量。它同时给「将来有人把默认值调大」加了一道闸。
 *
 * ⚠️ 取值 8：足够覆盖「账号很多」的正常情形（3 是默认，8 是天花板），且远低于
 * 任何一家上游会当成爬虫的量级。调它需要重新核对 `fetchStatus` 各家的限流策略。
 */
export const MAX_CREDITS_STATUS_CONCURRENCY = 8

/**
 * 解析 `credits.status` 的并发度（**纯函数，可直接单测**）。
 *
 * 逐格行为（2026-10-22 审计逐格实测确认）：
 *
 * | 传入 | 结果 | 说明 |
 * |---|---|---|
 * | `undefined` / `0` / `-1` / `NaN` / `1.5` / `Infinity` / 字符串 | 3 | 非「正整数」一律回落默认 |
 * | `1` | 1 | 恢复旧的完全串行语义 |
 * | `4` | 4 | |
 * | `1e10` / `MAX_SAFE_INTEGER` | **8** | 被 {@link MAX_CREDITS_STATUS_CONCURRENCY} 硬顶（初版这里会变成账号数） |
 * | `accounts.length === 0` | 1 | 起 1 个 worker 立刻返回 -1（**不能**是 0 —— 那会让 `results` 全是空洞） |
 *
 * ⚠️ `concurrency: 0` 的语义是「**回落默认 3**」，**不是**「串行」——要串行请传 `1`。
 *    这条在初版注释里没写，是审计点出来的语义空隙。
 */
export function resolveCreditsStatusConcurrency(raw: unknown, accountCount: number): number {
  const wanted = typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : DEFAULT_CREDITS_STATUS_CONCURRENCY
  const capped = Math.min(wanted, MAX_CREDITS_STATUS_CONCURRENCY)
  // ⚠️ `Math.max(1, …)` 不可省：账号数为 0 时 `Array.from({length: 0})` 会让
  //    `Promise.all([])` 立即 resolve，`results` 保持全空洞（返回 `[undefined,…]`）。
  return Math.max(1, Math.min(capped, accountCount || 1))
}

/**
 * ★★★ **校验「子代理专属模型 + 思考强度」是否真实可用**（2026-11-24）。
 *
 * ## 为什么必须是**导出的纯函数**（上游原话）
 *
 * > 「`subagent/model-validation` 的用例是**纯源码文本**，`if (false)` 注入仍 6/6 绿。」
 *
 * 我第一版把这段校验写在 `credits.window.set` 的 `case` 体里，用例只能在源码里
 * 找字符串 —— 而 `if (false && …)` 短路后**字面量仍在**，断言照样绿。
 *
 * ⇒ 抽成本函数后，用例可以**直接调用**它并断言返回值。
 *
 * ## 校验三条（判据与 `credits.window.models` 下拉框**同源**）
 *
 * | 判据 | 来源 |
 * |---|---|
 * | 模型存在且**已启用** | `listEnabledModelIds()`（= `llm.listModels` − 黑名单）|
 * | 思考档位属于该模型 | `listEffortsOf(model)` |
 *
 * ## ⚠️ 两条刻意的宽容（**不是漏洞**）
 *
 * | 情况 | 行为 | 理由 |
 * |---|---|---|
 * | 目录读不到（离线 / 适配器未就绪）| **跳过**存在性校验 | 宁可接受一个可能过期的 id，也不要让离线环境完全无法保存 |
 * | 模型**没声明档位**（`efforts` 为空）| **跳过**档位校验 | 那种模型配 `reasoningEffort` 本来就不会被用（`select()` 忽略）|
 *
 * ⚠️ 注意「跳过」的表示是 **`undefined`**，不是 `[]` ——
 *    `[]` 会让 `includes()` 恒 false ⇒ **离线时所有保存都被拒**（我第一版就写错过）。
 *
 * @returns `undefined` = 通过；字符串 = 拒绝原因（调用方回 `bad-request`）
 */
export async function validateSubagentModelChoice(input: {
  /** 用户配置的模型 id（调用方已保证是非空字符串）。 */
  readonly model: string
  /** 用户配置的思考档位（可选）。 */
  readonly reasoningEffort?: string
  /**
   * 该渠道**已启用**的模型 id 列表。
   * `undefined` = 目录读不到 ⇒ 跳过存在性校验。
   */
  readonly listEnabledModelIds: () => Promise<readonly string[] | undefined>
  /**
   * 某模型的合法思考档位 id 列表。
   * `undefined` = 解析失败 ⇒ 跳过档位校验。
   */
  readonly listEffortsOf: (modelId: string) => Promise<readonly string[] | undefined>
}): Promise<string | undefined> {
  const enabledIds = await input.listEnabledModelIds()
  if (enabledIds !== undefined && !enabledIds.includes(input.model)) {
    return `subagent.model「${input.model}」不在该渠道已启用的模型中`
      + `（可选 ${enabledIds.length} 个；请在设置里启用该模型后重试）`
  }
  /** ⚠️ 目录读不到时**不校验档位** —— 判断不了就别拦。 */
  if (input.reasoningEffort === undefined || enabledIds === undefined) return undefined

  const efforts = await input.listEffortsOf(input.model)
  if (efforts === undefined) return undefined
  /** ⚠️ 空 `efforts` = 该模型没有思考档位 ⇒ 不校验（配了也不会被用）。 */
  if (efforts.length === 0) return undefined
  if (!efforts.includes(input.reasoningEffort)) {
    return `subagent.reasoningEffort「${input.reasoningEffort}」`
      + `不是模型「${input.model}」的合法档位（可选 ${efforts.join(' / ')}）`
  }
  return undefined
}

/**
 * 逐账号收集签到状态（**有限并发**，默认 3；见函数体内 `concurrency` 的说明）。
 *
 * ⚠️ **原实现是纯串行**，注释写「顺序执行，避免并发触发风控」。2026-10-22 改成
 * 有限并发，理由与代价见函数体内那段长注释 —— **别再照旧注释改回串行**。
 *
 * **包含已停用账号**：停用只影响账号池的自动选择与限流切换，不改变账号本身
 * 是否已签到。用户要看到的是「这个账号今天领了没」，因此这里不过滤 enabled。
 *
 * 关键约束：**凭据解析也在 try 之内**。`credentialRef()` 会对名称做正则校验
 * （非法名称抛 TypeError），`deps.resolve()` 也可能抛错。若把它们留在 try
 * 之外，任一账号的异常都会冒泡到 handleMethod 外层 catch，使整批请求以
 * `jet-hub/handler-failed` 失败——违背「单个账号失败不中断整体」的设计。
 */
export async function collectCreditsStatus<TCredential = BuddyCredential, TProduct = BuddyProduct>(
  accounts: readonly ProviderAccountEntry[],
  product: TProduct,
  deps: CreditsEndpointDeps<TCredential, TProduct>,
): Promise<RpcCreditsStatusResponse['accounts']> {
  // 与 collectClaimResults 同款：显式包装默认实现把 fetcher 送进第三参，
  // 不用 `as unknown as` 掩盖签名差异（见 CreditsEndpointDeps.fetcher 的说明）。
  const fetcher = deps.fetcher ?? fetch
  const fetchStatus = deps.fetchStatus
    ?? (async (credential: TCredential, product: TProduct): Promise<CheckinStatus | null> =>
      fetchCheckinStatus(
        credential as unknown as BuddyCredential,
        product as unknown as BuddyProduct,
        fetcher,
      ))
  /**
   * **有限并发**（2026-10-22，真实故障）。
   *
   * ## 为什么不再「完全串行」
   *
   * 原实现是纯顺序循环，注释写「避免并发触发风控」。但账号池随用户增删账号
   * **线性增长**，而单账号上游超时是 30 s 级 ⇒ 单渠道耗时 = 账号数 × 单账号耗时
   * ⇒ 「打开 Jet Hub 设置页」的等待被账号数线性放大。同一时刻 `model.list` 只要
   * 毫秒级（⇒ 慢的不是读目录，是这里）。
   *
   * ## 为什么是 3（以及**推翻**了哪条既有理由）
   *
   * 原注释的理由是「顺序查询避免并发触发风控」。逐项核对后的**真实依据**是：
   *
   * - **实际能走到这里的渠道极少**：只有注册了 `ProviderCredits.fetchStatus` 的
   *   渠道才会调本函数（`credits.status` 端点先判 `statusImpl?.fetchStatus` ——
   *   实测判据在 `creditsOf(credits, req.provider)` 之后、`undefined` 即短路返回），
   *   **本仓库是 4 家**：`minimax` / `minimaxintl`（`fetchMinimaxSigninStatus`）与
   *   `buddy` / `workbuddy`（`fetchCheckinStatus` → `postJson`）；其余渠道走
   *   「如实回 null」的短路分支，**零请求**。
   *   ⚠️ 上游 86e3591 这里写的是「**两家** `minimax` / `minimaxintl`」—— 那是
   *   **他们**那份仓库的事实（其 `provider-credits.ts` 里没有 buddy / workbuddy 条目）。
   *   **本仓库不适用**：`buddy` 有签到状态端点，`workbuddy` 那条是**刻意注册**的
   *   （国际版**有**签到端点，2026-11-15 更正，见 `provider-credits.ts` 里
   *   `workbuddy.fetchStatus` 的注释）⇒ 四家都是**只读状态查询、一次/账号**。
   * - **429 不会被放大**：`minimax` 的 `minimaxFetchWithRetry` 只重试**传输错误**，
   *   而 `buddy` 系走的 `credits.ts` `postJson` **同样不重试 HTTP 状态**
   *   （实测：该文件里 `429` / `retry` 零命中）⇒ 3 并发撞限流只是 3 条同时失败，
   *   不会变成重试风暴；
   * - 签到（**写操作**）走的是 `collectClaimResults`，那里**仍是串行**，本改动不碰它。
   *
   * ⚠️ 因此**不要**照「3 远低于浏览器默认的 6」那条类比来论证安全性（浏览器并发
   * 与服务端风控不是同一量纲，那是初版注释的推理错误）。要论证就按上面三条。
   *
   * ## 顺序与逃逸
   *
   * - 结果**按 `accounts` 原序**写回（`new Array(len)` + 下标），UI 不跳序；
   * - 单账号的凭据缺失 / JSON 损坏 / 名称非法 / 网络失败都只影响它自己；
   * - ⚠️ `deps.warn` 抛错**不得**逃逸成整批失败（初版会：它在 catch 里调用，
   *   一抛就把 worker 的 promise reject 掉）⇒ 已包 try。
   *
   * ⚠️ 并发度可通过 `deps.concurrency` 覆盖（测试与将来调参用）；
   *    `1` 即恢复旧的完全串行语义。上界是 {@link MAX_CREDITS_STATUS_CONCURRENCY}
   *    （**不是** `accounts.length` —— 那会让 31 个账号变成 31 并发）。
   */
  const concurrency = resolveCreditsStatusConcurrency(deps.concurrency, accounts.length)
  const results: RpcCreditsStatusResponse['accounts'] = new Array(accounts.length)
  let cursor = 0
  /** 取下一个待处理下标；无剩余返回 -1（同步自增，单线程下无需加锁）。 */
  const take = (): number => (cursor < accounts.length ? cursor++ : -1)
  const worker = async (): Promise<void> => {
    for (let index = take(); index !== -1; index = take()) {
      const entry = accounts[index] as ProviderAccountEntry
      /**
       * ⚠️ `accountId` / `nickname` 必须在 try **之外**取也会抛（`entry` 是外部对象，
       * 可能是带 getter 的代理 / 冻结对象）。初版把它们的读取放在 `results[index] = …`
       * 那一行 —— 而那一行在 catch **之后**、不受保护 ⇒ 一次抛错就让 worker 的
       * promise reject ⇒ `Promise.all` 短路 ⇒ **整批失败**（违背本函数的设计约定）。
       * ⇒ 先取到局部变量并各自兜底，写结果那一行只做纯赋值。
       */
      let accountId: string | undefined
      let nickname: string | undefined
      let status: CheckinStatus | null = null
      try {
        accountId = entry.id
        nickname = entry.nickname
        let resolved = await deps.resolve(credentialRef(entry.credentialRef))
        // ⚠️ `product` 在生产调用点是 `undefined` ⇒ 必须可选链，否则「凭据未配置」那一格会抛
        //    `Cannot read properties of undefined (reading 'id')`。**旧码**
        //    （变异验证时还原成这个）：`(product as { id?: string }).id === ASTUDIO.id`。
        //    ⚠️ 本处症状**在界面上看不出来**：下面的 `catch` 把异常吞成 `status = null`
        //    + 一条 warn，与「查询失败」同形 ⇒ 判据只能打在 `deps.warn` 上
        //    （断言 `status === null` 在变异态下恒绿，实测过）。
        //    长注释与影响面见 `collectCreditBalances` 同名处。
        if (resolved === undefined && (product as { id?: string } | undefined)?.id === ASTUDIO.id) {
          resolved = await deps.resolve(credentialRef(ASTUDIO.defaultCredentialRef))
        }
        if (resolved !== undefined) {
          const credential = JSON.parse(resolved.value) as TCredential
          status = await fetchStatus(credential, product, entry.id)
        }
      } catch (error) {
        // 单个账号的凭据缺失 / JSON 损坏 / 名称非法 / 网络失败都不影响其余账号。
        // ⚠️ `deps.warn` 自己抛错也**不得**逃逸（初版会让整批失败）——
        //    告警是尽力而为，它坏了不该让用户看不到其余账号的签到状态。
        status = null
        try {
          deps.warn?.(`[jet-hub] credits.status 账号 ${String(accountId ?? entry.id)} 失败: ${String(error)}`)
        } catch {
          // 告警失败只能静默：这里已经没有更外层的可观测通道了。
        }
      }
      // ⚠️ 纯赋值，不得再抛（`Promise.all` 会因 worker reject 而短路整批）。
      results[index] = { accountId, nickname, status } as RpcCreditsStatusResponse['accounts'][number]
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  return results
}

/**
 * 逐账号执行一键领取（顺序执行，单个账号失败不中断整体）。
 *
 * **包含已停用账号**：签到领取与「是否参与账号池自动选择」无关 —— 停用的
 * 账号同样有当日积分可领，用户点「一键领取」时期望所有账号都尝试一遍。
 * 停用只影响限流切换时的候选集合，不影响这里。
 *
 * 与 collectCreditsStatus 同理：凭据解析位于每个账号自己的 try 之内，
 * 异常只让该账号记为 failed。
 */
export async function collectClaimResults<TCredential = BuddyCredential, TProduct = BuddyProduct>(
  accounts: readonly ProviderAccountEntry[],
  product: TProduct,
  deps: CreditsEndpointDeps<TCredential, TProduct>,
): Promise<RpcCreditsClaimAllResponse> {
  // ⚠️ **默认实现必须显式适配，不能 `as unknown as` 硬转。**
  //
  // 真实签名是 `(credential, product, fetcher)`，而本接口把 `claim` 声明为
  // `(credential, product, entry)`（TRAE 需要 `entry.id` 取签到设备代次）。
  // 历史写法用 `as unknown as` 把这个不匹配「压」过去 —— TypeScript 于是不再
  // 报错，但调用点传的第三个实参是 `entry`，它落进 `fetcher` 位置，运行时抛
  // **`TypeError: fetcher is not a function`**。
  // **真实缺陷**：用户一键领取 4 个 CodeBuddy 账号全部失败，报错就是这句。
  //
  // 修法：显式包装 —— 把 `deps.fetcher`（或全局 `fetch`）送进第三参，
  // `entry` 只交给真正需要它的 provider（它们在自己的分支里注入 `claim`）。
  const fetcher = deps.fetcher ?? fetch
  const fetchStatus = deps.fetchStatus
    ?? (async (credential: TCredential, product: TProduct): Promise<CheckinStatus | null> =>
      fetchCheckinStatus(
        credential as unknown as BuddyCredential,
        product as unknown as BuddyProduct,
        fetcher,
      ))
  const claim = deps.claim
    ?? (async (credential: TCredential, product: TProduct): Promise<ClaimOutcome> =>
      claimDailyCheckin(
        credential as unknown as BuddyCredential,
        product as unknown as BuddyProduct,
        fetcher,
      ))
  // 默认保留预检（CodeBuddy 系需要）；LobsterAI 显式传 false 跳过。
  const precheck = deps.precheckStatus !== false
  const results: RpcCreditsClaimAllResponse['results'] = []
  const outcomes: ClaimOutcome[] = []
  /** 仅在 deps.afterClaim 存在时非空；见该钩子的说明。 */
  const growth: RpcBuddyGrowthAccountResult[] = []
  // 整轮共享截止时刻。0 / 负数 / 非有限值一律视为不限时（本地排障用）。
  const rawRound = deps.roundBudgetMs === undefined
    ? DEFAULT_ROUND_BUDGET_MS
    : Number(deps.roundBudgetMs)
  const roundBudgetMs = Number.isFinite(rawRound) ? rawRound : 0
  const roundDeadlineAt = roundBudgetMs > 0 ? Date.now() + roundBudgetMs : undefined
  for (const entry of accounts) {
    let outcome: ClaimOutcome
    try {
      const resolved = await deps.resolve(credentialRef(entry.credentialRef))
      if (resolved === undefined) {
        outcome = { kind: 'failed', code: -1, message: '凭据未配置' }
      } else {
        const credential = JSON.parse(resolved.value) as TCredential
        if (!precheck) {
          // 领取流程自带状态判断（LobsterAI 的 slot/context 检查在 claim 内部）。
          outcome = await claim(credential, product, entry)
        } else {
          // 先查状态：活动未开启或今日已领则跳过领取请求，减少无效调用
          const status = await fetchStatus(credential, product, entry.id)
          if (status !== null && !status.active) {
            outcome = { kind: 'inactive', message: '签到活动未开启' }
          } else if (status !== null && status.todayCheckedIn) {
            outcome = {
              kind: 'already-claimed',
              message: '今天已签到',
              ...(status.actionRequired === true ? { actionRequired: true } : {}),
              ...(status.taskProgress ? { taskProgress: status.taskProgress } : {}),
            }
          } else {
            // 状态查询失败（status 为 null）时仍然尝试领取：
            // 无法确认不代表不能领，交给领取接口以响应体 code 定夺。
            outcome = await claim(credential, product, entry)
          }
        }
      }
    } catch (error) {
      deps.warn?.(`[jet-hub] credits.claimAll 账号 ${entry.id} 失败: ${String(error)}`)
      outcome = {
        kind: 'failed', code: -1,
        message: error instanceof Error ? error.message : String(error),
      }
    }
    outcomes.push(outcome)
    results.push({ accountId: entry.id, nickname: entry.nickname, provider: entry.provider, outcome })
    // ★ **签到收尾的附加提示**（2026-10-20）：本条对 `claimed` 与 `already-claimed`
    //   **都会跑** —— 后者正是「今天已签到」的账号（本家 precheck 直接回它、
    //   连 `claim` 都不调），而它恰恰最该抽奖。见 `afterClaimNote` 的契约说明。
    //   ⚠️ 必须在 `results.push` **之后**改写（改的是同一对象引用）——
    //      放到之前也行，但那时 `outcome` 还没定稿，语义容易读错。
    if (deps.afterClaimNote !== undefined) {
      try {
        const resolvedForNote = await deps.resolve(credentialRef(entry.credentialRef))
        if (resolvedForNote !== undefined) {
          const credentialForNote = JSON.parse(resolvedForNote.value) as TCredential
          const note = await deps.afterClaimNote(
            credentialForNote, product, entry, outcome,
          )
          if (typeof note === 'string' && note.length > 0) {
            // ⚠️ 只改**这一条** outcome 的 message（客户端渲染的就是它）。
            //    `claimed` 结局原本没有 message 字段 ⇒ 这里补上；
            //    `already-claimed` / `inactive` / `failed` 则是追加在原文案之后。
            const target = results[results.length - 1]!.outcome as { message?: string }
            target.message = typeof target.message === 'string' && target.message.length > 0
              ? `${target.message} · ${note}`
              : note
          }
        }
      } catch (error) {
        // ⚠️ 抽奖的任何异常都不得影响签到结果（契约见 `afterClaimNote`）。
        deps.warn?.(`[jet-hub] credits.claimAll 账号 ${entry.id} 收尾提示失败: ${String(error)}`)
      }
    }
    // 成长中心等「领取之后」的下钻：与签到共用这一趟循环，避免把凭据解析做两遍。
    // 它的异常只让该项自己失败，不影响已定稿的签到 outcome。
    if (deps.afterClaim !== undefined) {
      try {
        const resolvedForGrowth = await deps.resolve(credentialRef(entry.credentialRef))
        if (resolvedForGrowth !== undefined) {
          const credentialForGrowth = JSON.parse(resolvedForGrowth.value) as TCredential
          const extra = await deps.afterClaim(
            credentialForGrowth, product, entry, outcome, roundDeadlineAt,
          )
          if (extra !== undefined) {
            growth.push(extra)
          }
        }
      } catch (error) {
        deps.warn?.(`[jet-hub] credits.claimAll 账号 ${entry.id} 成长任务失败: ${String(error)}`)
      }
    }
  }
  return {
    results,
    summary: computeClaimSummary(outcomes),
    ...(growth.length > 0 ? { growth } : {}),
  }
}

/**
 * 逐账号收集积分余额（顺序执行，避免并发触发风控）。
 *
 * 与 {@link collectCreditsStatus} 的关键差异：**这里保留失败原因**。
 * 余额查不到时用户最需要知道"为什么"（凭据过期？网络不通？），把它降级成
 * 一个 null 会让账号卡片显示成空白或 0 分，反而误导。因此失败时带上 error 文案。
 *
 * **包含已停用账号**：停用只影响账号池的自动选择，与"这个账号还剩多少积分"
 * 无关——用户就是想在同一个列表里看全部账号的余额。
 *
 * 凭据解析同样位于每个账号自己的 try 之内：单个账号的凭据缺失/损坏/名称非法
 * 都不会冒泡中断整批。
 */
/**
 * 共享缓存的读数为 {@link CreditsEndpointDeps.readCachedBalance} 的投影结果。
 *
 * `balance: null` 是**新增**的一格：`force` 下本次回源**确定失败**（不是「缓存未命中」），
 * 见 {@link cachedBalanceOf}。
 */
export interface CachedCreditBalance {
  /** 折叠后的余额；`null` = 这次确定查不到（只有 `force` 的失败读数会给出这一格）。 */
  balance: CreditBalance | null
  /** 该值是否来自上一次的缓存（`true` = 陈旧）。 */
  stale: boolean
  /** 值本身取到的时刻（毫秒）。 */
  at: number
  /** 失败原因（人话）；成功时为 `undefined`。 */
  error?: string
  /** 读数附带的 `extra`（ZCode note / Gemini accountTier 等；双审 F3）。 */
  extra?: RpcCreditsBalanceExtra
}

/**
 * ★★ 把共享缓存读数投影成端点的「缓存命中」结果
 *（2026-12-12 独立对抗审计 P1-3）。
 *
 * ## 缺陷（探针实测 `fetchCount = 2/账号`）
 *
 * 原实现只判 `reading.value === undefined` ⇒ 直接 `return undefined`，而
 * `collectCreditBalances` 把 `undefined` 读成「**缓存未命中**」⇒ 回退到
 * `fetchBalance` **再查一次上游**。
 *
 * 但 `force: true` 下 `readStale` **已经替我们回源过一次**（它绕开内存与磁盘、
 * 直接 `cache.get({ force: true })`）⇒ 此刻的 `error` 是「本次真实失败」，
 * 不是一个可以「再试一次就有」的空档。结果就是：上游 503 时**每个账号打两次
 * 上游**，而 PR #242 之后每次签到都会走到这条强刷路径 ⇒ 抖动直接翻倍。
 *
 * ## 判据：只在 `forced && error` 时把失败读数原样交出去
 *
 * | 情形 | 返回 |
 * |---|---|
 * | 有 `value`（新鲜 / 磁盘 / 兼顶）| 折叠成 `{ balance, stale, at, error? }` |
 * | `force` 且**有 `error`** | `{ balance: null, stale: true, at, error }` ⇒ 调用方**不得**再回源 |
 * | 其余（无值、非 force）| `undefined`（保持既有「缓存未命中 ⇒ 回源」语义） |
 *
 * ⚠️ **非 force 路径与成功路径逐字节不变**：这是本条审计的硬约束 ——
 *    `readStale` 在非 force 下的 `undefined` 仍可能意味着「上游失败且无旧值」，
 *    但那里保持原样（回源重试一次是既有且有益的行为，不在本条修法范围内）。
 */
export function cachedBalanceOf(
  reading: StaleBalanceReading | undefined,
  forced: boolean,
): CachedCreditBalance | undefined {
  if (reading === undefined) return undefined
  if (reading.value !== undefined) {
    return {
      balance: reading.value as CreditBalance,
      stale: reading.stale === true,
      at: reading.at,
      ...reading.extra === undefined ? {} : { extra: reading.extra as RpcCreditsBalanceExtra },
      ...reading.error === undefined ? {} : { error: reading.error },
    }
  }
  if (forced && reading.error !== undefined) {
    return { balance: null, stale: true, at: reading.at, error: reading.error }
  }
  return undefined
}

/**
 * 自动签到后强刷余额的**单次上限**（毫秒，2026-12-12 独立对抗审计 P2）。
 *
 * 比客户端手动路径的 15 秒宽 5 秒：宿主侧这一发是**逐账号串行**的余额查询
 * （多账号渠道天然更慢），15 秒在多账号时容易误判成「卡住」。
 */
const AUTO_CHECKIN_BALANCE_REFRESH_TIMEOUT_MS = 20_000

/** `handleMethod` 的最小形状（只为让本工厂可脱离 connection 上下文单测）。 */
type MethodDispatcher = (method: string, payload: unknown) => Promise<unknown>

/**
 * ★★ 自动签到后的**余额强刷**（2026-12-12 独立对抗审计 P2，issue #241 的另一半）。
 *
 * ## 为什么是「调同一个端点」而不是另写一份刷新
 *
 * 手动一键签到走的是客户端 → `credits.balances` + `{ force: true, afterMutation: true }`：
 * `afterMutation` 屏障（先等领取前已在飞的查询结束）与 `force` 强刷全在端点里。
 * 自动签到在**宿主侧**执行（同一进程、同一份共享余额缓存），故这里直接调
 * **同一个**端点、带**同样的**载荷 —— 零复制，两条路的语义不可能漂移。
 *
 * ## 失败与超时纪律（为什么必须自己兜底）
 *
 * - `handleMethod` 的第三个形参在现实现里**未被使用**（命名 `_signal`）⇒ 只传
 *   `AbortSignal` 不会真的中止请求，必须自己 race 一个上限。
 * - 用 `setTimeout` 而不是 `AbortSignal.timeout()`：**后者给不了句柄**，
 *   每轮会留一个孤儿定时器（`CHECKIN_SAVE_TIMEOUT_MS` 那条兜底踩过同款）。
 * - 失败/超时**只记日志、不上抛**：余额是只读刷新，绝不能影响签到结果与水位线
 *   （水位线没推进 ⇒ 下一轮重打**写操作**签到，代价高得多）。
 *
 * @param dispatch - 内部方法派发器（生产传 `handleMethod`）。
 * @param warn - 日志出口（生产传 `ctx.logger?.warn`）。
 * @returns `AutoCheckinDeps.refreshBalances` 的实现。
 */
export function createCheckinBalanceRefresh(
  dispatch: MethodDispatcher,
  warn: (message: string) => void,
): (provider: string) => Promise<void> {
  return (provider) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`余额强刷超时（${AUTO_CHECKIN_BALANCE_REFRESH_TIMEOUT_MS / 1000} 秒未响应）`)),
        AUTO_CHECKIN_BALANCE_REFRESH_TIMEOUT_MS,
      )
      timer.unref?.()
    })
    return Promise.race([
      dispatch('credits.balances', { provider, force: true, afterMutation: true }),
      timeout,
    ])
      .then(
        () => { /* 余额刷新结果不参与任何判定 */ },
        (error) => {
          warn(`[jet-hub] 自动签到后强刷 ${provider} 余额失败（签到结果不受影响）：${String(error)}`)
        },
      )
      .finally(() => {
        // ⚠️ 必须清：`Promise.race` 只决定「谁先 settle」，不会清另一侧。
        if (timer !== undefined) clearTimeout(timer)
      })
  }
}

export async function collectCreditBalances<TCredential = BuddyCredential, TProduct = BuddyProduct>(
  accounts: readonly ProviderAccountEntry[],
  product: TProduct,
  deps: CreditsEndpointDeps<TCredential, TProduct>,
): Promise<RpcCreditsBalancesResponse['accounts']> {
  // 同 collectClaimResults：显式包装，避免 `as unknown as` 掩盖签名差异。
  const fetcher = deps.fetcher ?? fetch
  const fetchBalance = deps.fetchBalance
    ?? (async (credential: TCredential, product: TProduct): Promise<CreditBalance | null> =>
      fetchCreditBalance(
        credential as unknown as BuddyCredential,
        product as unknown as BuddyProduct,
        fetcher,
      ))
  const fetchDetailed = deps.fetchBalanceDetailed
  const results: RpcCreditsBalancesResponse['accounts'] = []
  /**
   * ⚠️ **这里仍是串行**（与 `collectCreditsStatus` 的有限并发**刻意不同**）。
   *
   * `collectCreditsStatus` 于 2026-10-22 改成有限并发（默认 3），本函数**没有**跟着改，
   * 理由是两者接的上游不同：那个只服务 `minimax` / `minimaxintl` 的**只读 GET**，
   * 而本函数是面板「刷新积分」的主路径，各家余额接口都有速率限制（且部分带写语义，
   * 例如 astudio 的 `importLocalSession`、minimax 的积分端点），并发收益不明而风险
   * 更高。⇒ 要改这里必须**逐家**核对限流策略，不能因为「隔壁改了」就跟着改。
   *
   * ⚠️ 也别把「顺序查询避免并发触发风控」当成通用铁律 —— 它对**写操作**
   * （`collectClaimResults`，签到）与**余额查询**（本函数）成立，对
   * `credits.status` 那种只读单发的状态查询不成立（依据见 `collectCreditsStatus`）。
   */
  for (const entry of accounts) {
    let balance: CreditBalance | null = null
    let error: string | undefined
    let extra: RpcCreditsBalanceExtra | undefined
    /**
     * 共享缓存是否已经对**本账号**给过确定结论（有读数、或 `force` 下确定失败）。
     *
     * ⚠️ 只影响「要不要再回源一次」这一条判据（见下方 `if (balance === null && !cachedSettled)`）。
     */
    let cachedSettled = false
    /**
     * ★ 先吃共享读数（2026-10-16）：命中即**零网络请求**。
     *
     * ⚠️ **必须排在解析凭据之前**：缓存命中时我们压根不需要凭据 ——
     * 而「凭据读不到」正是最该显示旧值的那种失败（凭据可能被并发续期覆盖）。
     * ★ 命中时 `extra` **随读数一起还原**（双审 F3：缓存现在会存 `extra`，
     *   见 `readCachedBalance` 注释）—— ZCode 的 `zcodeQuotaNote` 才不会在
     *   命中缓存后丢失并被改写成「余额查询失败」。
     * ⚠️ 兼顶读数（`stale: true`）**照样回传**，并带上 `error` 让 UI 标注
     *    「本次查询失败，显示的是 HH:MM 的数据」—— 这正是用户 2026-10-16 的要求：
     *    拿不到新数据就读旧数据，而不是直接返回错误。
     */
    if (deps.readCachedBalance !== undefined && entry.id !== undefined) {
      // ⚠️⚠️ **`force` 必须透传下去**（2026-10-16 审计 P1-1 实测确认的回归）：
      //   这里原写死 `{}` ⇒ `readOptions.force` 恒 `undefined` ⇒ 端点虽然读了
      //   `payload.force`，但**这一腿永远传不到** ⇒ 面板「刷新积分」按钮在
      //   120 秒 TTL 内点了等于没点，而按钮 title 写着「点此可刷新」—— 假的。
      //   ⇒ 载荷的 `force` 经 `collectCreditBalances` 的 deps 一路透到这里。
      const cached = await deps.readCachedBalance(entry.id, { force: deps.force === true })
      if (cached !== undefined) {
        balance = cached.balance
        // ★ 缓存的 extra 也要还原（ZCode note / Gemini accountTier；双审 F3）：
        //   否则「有 note 的空额度行」命中缓存后会丢掉 note，甚至被改写成
        //   「余额查询失败」。
        extra = cached.extra
        /**
         * ★ **缓存层已经给过确定结论 ⇒ 本账号不再回源**
         *（2026-12-12 独立对抗审计 P1-3）。
         *
         * `readCachedBalance` 返回 `undefined` 之外的东西，意味着它**要么**拿到了
         * 可用的读数、**要么**（`force` 下）本次已经回源并确定失败。两种都不该
         * 再 `fetchBalance` 一次：
         *
         * - 有读数 ⇒ `balance !== null`，本来就进不去下面的回源分支；
         * - `force` 下失败（`balance === null` + `error`）⇒ 再回源一次就是
         *   **同一个请求打两遍**（探针实测 `fetchCount = 2/账号`，上游 503 时翻倍）。
         *
         * ⚠️ **非 force 路径不受影响**：那里失败读数一律返回 `undefined`
         *   （「缓存未命中 ⇒ 回源」的既有语义），故 `cachedSettled` 仍是 `false`。
         */
        cachedSettled = true
        /**
         * ★★★ **只有「真实失败」才设 `error`，缓存命中不设**
         *（2026-11-21 真实回归修复）。
         *
         * ## 回归现象（用户截图实测）
         *
         * 7 个 qodercn 账号的积分行全部显示成：
         *
         * ```
         * 积分  显示的是 2026/11/21 20:16:10 的缓存读数
         * ```
         *
         * 而用户要的是**积分数字**，不是「数据来源」。
         *
         * ## 机理
         *
         * 客户端的 `CreditBalanceRow` 是**二选一**渲染：
         *
         * ```js
         * if (error || !balance) {
         *   return <dd data-tone="warn">{error}</dd>   // ← 只显示 error，积分不渲染
         * }
         * // 有 balance 才往下画积分
         * ```
         *
         * ⇒ 只要 `error` 有值，**积分数字根本不出现**。
         *
         * ## 为什么原来设 error 是对的、现在不对
         *
         * 本段逻辑原本只服务**兼顶**（`getServingStale` 的「上游失败、拿上次成功值顶上」）——
         * 那种情况确实该告诉用户「这是旧数据，因为查失败了」。
         *
         * 但我新加的**磁盘缓存命中**也返回 `stale: true`（语义是「这是上次会话的数据」），
         * 它**不是失败** —— 它是**正常且预期**的首屏路径。
         * 两者共用同一个 `stale` 标记 ⇒ 被这段逻辑一视同仁地当成失败。
         *
         * ## 判据：`cached.error !== undefined`
         *
         * | 来源 | `stale` | `error` | 该不该提示 |
         * |---|---|---|---|
         * | 兼顶（上游失败）| true | **有值** | ✅ 该提示「本次查询失败」 |
         * | **磁盘缓存命中** | true | **无值** | ❌ **不该提示**（用户要积分）|
         * | 正常新鲜值 | false | 无值 | ❌ 不提示 |
         *
         * ⇒ 只有「带 `error` 的 stale」才是真失败。
         *
         * ⚠️ 这与用户 2026-10-16 的原始要求**不矛盾**：他当时要的是
         * 「**查失败时**拿旧数据顶上并说明原因」，不是「每次命中缓存都说明来源」。
         * 且他在 2026-11-21 明确说：「期间都是后台静默完成，**前端也不必要显示任何信息**」。
         */
        if (cached.stale && cached.error !== undefined) {
          // ⚠️ `balance === null` 是「`force` 下本次回源确定失败」（P1-3 新增的那一格）：
          //    此刻**没有**旧值可展示，文案不能再写「显示的是 HH:MM 的数据」。
          error = cached.balance === null
            ? `余额查询失败（${cached.error}）`
            : `本次查询失败，显示的是 ${new Date(cached.at).toLocaleString('zh-CN')} 的数据（${cached.error}）`
        }
      }
    }
    if (balance === null && !cachedSettled) {
      try {
        let resolved = await deps.resolve(credentialRef(entry.credentialRef))
        /**
         * ⚠️⚠️ **`product` 是 `undefined`，必须用可选链读 `.id`**（2026-11-02 真机报障修）。
         *
         * **`src/` 里的生产调用点都传 `undefined`**（`collectCreditBalances(accounts, undefined, {...})`，
         * product 由各 provider 的 impl 闭包住）。⚠️ 别写成「所有调用点」——
         * `tests/unit/jet-hub-rpc.spec.ts` 里有一批老用例传的是 `WORKBUDDY`（真值），
         * 正因为如此这个缺陷**逃过了既有用例**（它们走不进 `resolved === undefined` 那一格）。
         * 而 `resolved === undefined` 恰恰是「**凭据未配置**」—— 最典型的来源是
         * **新建账号时的占位条目（面板显示「登录中…」）**：它已经在池里、但凭据还没落盘。
         *
         * **旧码**（变异验证时还原成这个）：
         * `(product as { id?: string }).id === ASTUDIO.id` —— 短路求值到右边就抛
         * `Cannot read properties of undefined (reading 'id')` ⇒ 被下面 `catch` 转成
         * 「积分：Cannot read properties of undefined (reading 'id')」直接显示在面板上
         * （用户 2026-11-02 的截图：AutoClaw 国际版「登录中…」卡片，积分行就是这串）。
         * 影响面 = **所有经本函数取余额的 provider**（任何「占位条目 / 凭据丢失」的账号都会这样），
         * 只是以前没人盯着 pending 卡片的积分行看。⚠️ 别在这里写具体家数：
         * 本文件的「家数」随 `PROVIDER_REGISTRY` 变动，写死必然腐坏。
         *
         * ⚠️ 同因的另一处是 `collectCreditsStatus`（**签到状态**，不是 `collectClaimResults` ——
         * 后者体内没有这个写法，别照着改错地方）。那处的症状不同：`catch` 把它吞成
         * `status = null` + 一条 warn，界面上与「查询失败」同形 ⇒ 它的判据只能打在 warn 上。
         *
         * ⚠️⚠️ **这个 ASTUDIO 兜底分支本身当前恒不可达**（2026-11-02 审查用 git 证实）：
         * 调用点早在 `ea5e64d`（2026-10-10）就改成传 `undefined`，而兜底是
         * `96f2001`（2026-10-17）才引入 ⇒ **自引入起就永远进不去**；一旦被触及
         * （product 为 `undefined` / `null`）它只会抛，正是这次的报障。所以本次 `?.`
         * 的净效果是「把抛中止」，**不是**「让兜底生效」—— 要不要恢复兜底是另一个决定
         * （得让调用点把 product 传进来；通用分派路径上它不可得，见调用点注释）。
         * 刻意保留死分支而不是删掉：删了将来恢复就没有落点，且删它要动所有调用点。
         */
        if (resolved === undefined && (product as { id?: string } | undefined)?.id === ASTUDIO.id) {
          resolved = await deps.resolve(credentialRef(ASTUDIO.defaultCredentialRef))
        }
        if (resolved === undefined) {
          error = '凭据未配置'
        } else {
          const credential = JSON.parse(resolved.value) as TCredential
          if (fetchDetailed !== undefined) {
            // 带原因的查询：实现自己决定「非积分账户」等业务状态的文案。
            // ⚠️ `entry.id` 必须透传（Gitee issue IKLTZ2）：Gemini 要按**账号**
            // 取出口代理，而账号 id 无法由 `credentialRef` 反查。
            const detailed = await fetchDetailed(credential, product, entry.id)
            balance = detailed.balance
            error = detailed.error
            extra = detailed.extra
            if (balance === null && error === undefined && !extra?.zcodeQuotaNote) error = '余额查询失败'
          } else {
            balance = await fetchBalance(credential, product, entry.id)
            // 查询函数以 null 表示"查不到"（网络/业务码异常），与"余额为 0"不同
            if (balance === null) error = '余额查询失败'
          }
        }
      } catch (caught) {
        deps.warn?.(`[jet-hub] credits.balances 账号 ${entry.id} 失败: ${String(caught)}`)
        error = caught instanceof Error ? caught.message : String(caught)
        balance = null
      }
    }
    results.push({
      accountId: entry.id,
      nickname: entry.nickname,
      balance,
      ...error === undefined ? {} : { error },
      ...extra === undefined ? {} : { extra },
    })
    // ⚠️ **回写共享读数**（规格 §5.7）：只写**成功**的余额 —— 于是聚合折算能命中
    //    面板刚查过的那一条（同一个 `(provider, accountId)` 键）。
    //    ⚠️ 失败**不写**：失败是瞬时的，写进去会让折算侧把「刚失败过一次」当结论
    //    （`balance-cache.ts` 的 `write` 也自带这道守卫，两处一致）。
    if (balance !== null || (error === undefined && extra !== undefined)) {
      // ★ `balance === null` 也可写：只要它是**无 error 的确定结论**（ZCode 的
      //   正常空额度 / 有可领计划的 note 行），共享缓存要能把 extra 一起存下来
      //   （双审 F3）。失败读数（error 有值）仍然绝不写。
      deps.writeBalance?.(entry.id, balance, extra)
    }
  }
  return results
}

/** `ctx.llm` 上本模块实际用到的部分。 */
type LlmServiceLike = {
  listProviders?(): readonly { id: string }[]
  listModels(provider: string): Promise<Array<{ id: string; name: string }>>
  listAllModels?(provider: string): readonly { id: string; name: string }[]
  /**
   * 可选：解析单个模型的精确元信息（**思考档位**只在这里）。
   *
   * ⚠️ 声明为可选：网关的档位对照表是附加能力，宿主没提供时目录照常返回，
   * 只是每个模型不带档位字段。
   */
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

/**
 * 读取 `ctx.llm` 用于枚举 provider 的模型目录。
 *
 * ## ⚠️ 必须**优先属性访问** `ctx.llm`
 *
 * `src/index.ts` 里 `mountOpenAiGateway` 传的是 `ctx.llm`（属性），而本模块
 * 原先只走 `ctx.get('llm')`。在 connection 上下文里后者可能拿不到
 * `listProviders` —— 结果是**同一时刻**两个页面给出矛盾答案：
 * `/v1/models` 正常返回 36 个模型，而设置页的清单恒为 0 个。
 * 两处服务来源不一致还会让「纠错建议里给的 ID」与「网关实际接受的 ID」可能不同。
 *
 * 用 `ctx.get`（而非插件级 `inject`）作回退：Jet Hub 的账号管理是主要职责，
 * 模型开关只是附加能力；llm 服务完全缺失时账号面板仍应可用。
 *
 * `listAllModels` 是本插件适配器额外提供的**不受用户黑名单影响**的完整目录
 * （见各适配器的同名方法）。DSH 的 `llm` 服务只保证 `listModels`，故它与
 * `listProviders` 都声明为可选。
 */
/**
 * 读「对外地址」，任何失败都降级为 `null`（与 `gateway.getEnabled` 里
 * `degrade('对外地址', …)` 同口径）。
 *
 * ⚠️ **三个网关 RPC 都必须回传该字段**（`gateway.getEnabled` /
 * `gateway.setEnabled` / `gateway.setAllowLan`）：客户端 `setGatewayStatus(res)`
 * 拿到响应就整份覆盖本地状态（`plugin-src/client/jet-hub.js` 三处），漏一处
 * ⇒ 用户拨一下开关，面板就把「对外地址」冲成 `undefined`，地址退回
 * `0.0.0.0` 并重新弹出「把 0.0.0.0 换成本机局域网 IP」的提示（PR #54 审计 P1）。
 *
 * 三个 RPC 统一走本函数（而不是各自 `try/catch`）是刻意的：口径分叉过一次，
 * 分叉的代价就是上面那条静默失效。
 */
function gatewayPublicUrlOrNull(logger: { warn: (message: string) => void }, step: string): string | null {
  try {
    return gatewayPublicUrl(process.env)
  } catch (error) {
    logger.warn(`[jet-hub] ${step} 的「对外地址」读取失败，该字段降级为默认值：${String(error)}`)
    return null
  }
}

function llmServiceOf(ctx: Context): LlmServiceLike | undefined {
  const direct = (ctx as unknown as { llm?: LlmServiceLike }).llm
  if (direct !== undefined && direct !== null) return direct
  return ctx.get('llm') as LlmServiceLike | undefined
}

/**
 * 采集网关目录（**含思考档位视图**）。
 *
 * ⚠️ 两个 RPC 分支（`gateway.getEnabled` / `gateway.setEnabled`）必须共用本函数：
 * 设置页看到的档位与 `/v1/reasoning-efforts` 返回的必须同源，各算一遍必然漂移，
 * 而漂移的症状是「照着设置页填的对不上网关实际接受的」—— 本功能存在的全部理由
 * 就是消灭这种对照错误，自己再造一个就毫无意义了。
 *
 * 档位要逐模型 `resolveModelInfo` 才拿得到（`listModels` 不带），成本是每个模型
 * 一次**读缓存**的调用（远端目录刚被 `listModels` 拉过），与 DSH 自己
 * `buildModelCatalog` 的形状一致。
 */
async function collectGatewayCatalog(
  llm: LlmServiceLike | undefined,
  providers: readonly { id: string }[],
  onError: (provider: string, error: unknown) => void,
): Promise<RpcGatewayModel[]> {
  if (llm === undefined) return []
  // ⚠️ 必须走 collectGatewayCatalogSnapshot（带 30 秒缓存），不要在这里自己
  // 组一个 GatewayModelSource 再裸采集：`source` 每次新建会让缓存 key 永远
  // 不命中（WeakMap 里攒一堆死条目），而且设置页每次打开都会重新打 12 个
  // `listModels` + 每个模型一次 `resolveModelInfo`（实测 369 次）。
  //
  // `LlmServiceLike` 与 `GatewayModelSource` 结构等价，只差 `listProviders`
  // 在本模块是可选的 —— 所以这里用断言，并把兜底清单作为 `providers` 传进去
  // （`collectGatewayModels` 会优先用它，不再调 `llm.listProviders()`）。
  const source = llm as unknown as GatewayModelSource
  const catalog = await collectGatewayCatalogSnapshot(source, { providers, onError })
  // ⚠️ 刻意不 applyGatewayContextWindows：`RpcGatewayModel` 没有 `contextWindow`
  // 字段（设置页不展示窗口），带上去只是多传数据。
  return toGatewayModelIds(catalog.groups, catalog.details.effortViews)
}

/**
 * 列出可用于枚举目录的 provider。
 *
 * ⚠️ `listProviders` 取不到时**用已注册适配器的 key 兜底** —— 那些 key 就是本
 * 插件注册的 provider 全集，比「什么都没有」有用得多。仍取不到才返回
 * `undefined`（调用方据此给出明确原因，而不是显示一个空清单让用户去猜）。
 */
function providerIdsOf(
  llm: LlmServiceLike | undefined,
  modelAdapters: Readonly<Record<string, ModelCatalogSource>> | undefined,
): readonly { id: string }[] | undefined {
  if (llm?.listProviders !== undefined) {
    try {
      const listed = llm.listProviders()
      if (Array.isArray(listed) && listed.length > 0) return listed
    } catch {
      // 落到下面的兜底。
    }
  }
  const keys = Object.keys(modelAdapters ?? {})
  return keys.length > 0 ? keys.map((id) => ({ id })) : undefined
}

/**
 * 注册 Jet Hub 管理 API 端点。
 *
 * `connection` 服务只存在于 Web bundle；这里用**惰性注入**而非插件级静态
 * `inject`，因此在 headless / CLI profile 下本模块正常加载、只是不注册端点，
 * 而不是把整个插件树卡在 pending（那会让 profile 启动直接失败）。
 */
/**
 * 各 provider auth 实例的**共同部分**（结构化类型），使 `authOf` 不必依赖
 * 各家具体类（逐个 import 会把它们全拖进依赖图）。
 *
 * ⚠️ **名字里的 `JetHub` 比实际语义窄（2026-10-08 独立复审 M-5 实测）**：
 * 本接口有两个**不同层次**的使用方，第二个并不在 JetHub RPC 里 ——
 *
 * | 成员 | 谁在用 |
 * |---|---|
 * | `refreshAccountCredential` | **`jet-hub-rpc.ts` 自己**（`account.refresh` 端点，实测该文件里有真调用） |
 * | `refreshAll` | **`index.ts` 的 runtime 注册循环**（填 `ProviderRuntime.auth.refreshAll`，即 `wiredRefreshTargets()` 的派生依据）。实测本文件里**只有声明、零调用** |
 *
 * ⇒ 读到这里别以为 `refreshAll` 有 JetHub 调用方；它的价值是「让注册循环能用
 * 一个统一的形状遍历各家的实例」。**没有改名**是刻意的：改名要动 `index.ts` 的
 * import 与类型标注，而收益只是名字更准；**语义澄清写在这里即可**。
 */
export interface JetHubAuthLike {
  refreshAccountCredential(refName: string, pool: AccountPool, accountId: string): Promise<void>
  /**
   * 批量续期该 provider 的全部账号。
   *
   * ⚠️ 2026-10-08（Task 10）：`index.ts` 的注册循环用它填
   * `ProviderRuntime.auth.refreshAll`，而后者是 `wiredRefreshTargets()` 的派生依据。
   * 实测各家签名**完全一致**（`(pool) => Promise<void>`）⇒ 无需逐家适配。
   */
  refreshAll(pool: AccountPool): Promise<void>
}

/**
 * 各 provider 的 auth 实例（`registerJetHubRpc` 的命名对象形参）。
 *
 * ⚠️ **键必须是 provider id，不是变量名**：
 * - provider id 是 `qodercn`（无连字符、全小写），而 `index.ts` 里的**变量名**
 *   是 `qoderCn`。若键用变量名，`authOf(auths, 'qodercn')` 就**查不到**中国版
 *   （键 `qoderCn` ≠ id `qodercn`），症状是「中国版账号续期报
 *   `Unknown provider: qodercn`」—— 与本仓库历史上的 `workbuddy` 漏接是同一形态。
 * - 键用 id 后，`account.refresh` 可以直接 `authOf(auths, entry.provider)` 分派。
 *
 * ⇒ 调用点写 `qodercn: qoderCn`（**键是 id、值是变量**），这是刻意的。
 *
 * ⚠️ **每个字段都必须保留具体类型**（不要都改成 `JetHubAuthLike`）——
 * 那会丢掉「全部键必须都在」的类型检查，而「漏接一个 provider 就编译不过」
 * 正是本次改名的核心价值。
 *
 * ⚠️ **刻意不写「N 个字段」**：条数随 provider 增删必然腐坏（本仓库已多次
 * 记录「注释里的数字先烂」），且「数字对不上」会让人怀疑整段约定。
 * 权威条数以本接口的字段为准，一致性由
 * `tests/unit/zcode-wiring.spec.ts` 的「接口键 === 调用点键」锁死。
 */
export interface JetHubAuths {
  readonly codearts: CodeArtsAuth
  readonly buddy: BuddyAuth
  readonly workbuddy: BuddyAuth
  readonly lobsterai: LobsteraiAuth
  readonly qoder: QoderAuth
  /** ⚠️ 键是 **provider id**（`qodercn`），值是 `index.ts` 里的 `qoderCn` 实例。 */
  readonly qodercn: QoderAuth
  readonly trae: TraeAuth
  readonly cline: ClineAuth
  readonly loomy: LoomyAuth
  readonly raccoon: RaccoonAuth
  readonly minimax: MinimaxAuth
  /**
   * MiniMax Code **国际版**（key 是 provider id `minimaxintl`）。
   *
   * ⚠️ 与 `minimax` **共用同一个 `MinimaxAuth` 类**（两站只差产品配置），故这里
   * 的类型相同、只是**另一个实例** —— 与 `qoder` / `qodercn` 同型。
   * 两站账号不互通、凭据 ref 前缀不同（`MINIMAX_*` / `MINIMAXINTL_*`），
   * 若这里的**键与值接错**，症状是「国际站账号的续期去刷了国内站凭据」，
   * 而按 id 查表（`authOf`）会把国际站账号分派到**国内站实例**上。
   */
  readonly minimaxintl: MinimaxAuth
  /** 千问办公国内站与国际站实例（独立 provider id）。 */
  readonly qwenwork?: QwenworkAuth
  readonly qwenworkintl?: QwenworkAuth
  /**
   * Codely（Unity）的续期实例 —— **可选键**（2026-10-22 A6 接线）。
   *
   * ⚠️ 为何是**可选**而不是必填：它的接线需要同时改到 `index.ts` 的
   * `auths` 对象、`SELF_HEAL_REFRESHABLE_PROVIDERS`、`jet-hub-store.ts` 的前缀表，
   * 以及多张从注册表派生的守卫。写成**必填**会让下一个加 provider 的人
   * 被迫同时改所有消费方（而那些消费方本来就应该按 `channel` 派生）。
   * 缺它时：存在的 `refreshAccountCredential` / `refreshAll` 路径会跳过 codely（与各家同形）。
   */
  readonly codely?: CodelyAuth
  /**
   * ⚠️ **Codely 的键暂不在此声明**（2026-10-20）：接线必须**四处同时**做——
   * ① 本接口加 `codely`；② `index.ts` 的 auths 对象传值；
   * ③ `SELF_HEAL_REFRESHABLE_PROVIDERS` 加 `CODERLY.id`；
   * ④ `jet-hub-rpc-auth-wiring.spec` 的 17→18 与 `refreshAll` 14→15 计数。
   * 缺任一处都会让「接口↔运行时交叉校验」变红（本轮实测：只加接口 ⇒ 2 条红）。
   * 续期实现已就绪（`src/codely-auth-service.ts` 的 `CodelyAuth`），
   * 推理与目录都不依赖它 ⇒ 不接也不影响使用。
   */
  readonly zcode: ZcodeAuth
  readonly gemini: GeminiAuth
  /**
   * OfficeAce（华为 ModelArts MaaS 云端直连）。
   *
   * ⚠️ 值是 **auth 模块命名空间**（`import * as officeaceAuth`），不是 Service 实例
   * —— 该模块导出的是纯函数（`startLogin` / `pollLoginCode` / `completeLogin` /
   * `fetchSubscriptionSummary`），没有类实例。见 `officeace-auth.ts` 模块头。
   */
  readonly officeace: OfficeAceAuth
  readonly accio: AccioAuth
  /**
   * AStudio（讯飞 AstronStudio，2026-10-16）。
   *
   * ⚠️ 与其余各家**不同**：本家没有 `startLogin`、不开回调服务器、没有
   * `authorizeUrl`。`account.create` 用 `importLocalSession(refName)` 把**本机 AStudio
   * 客户端已登录的会话**（磁盘明文 `modelBearerToken`，fact 399/402）读进 DSH 凭据库
   * —— 一次做完的同步路径 ⇒ 返回体靠 `reused: true` 走前端的成功出口。
   */
  readonly astudio: AstudioAuth
  /**
   * 超级麦吉（Magicrew，2026-10-29）。
   *
   * ⚠️ 值必须是 `index.ts` 里 `registerProviderRuntime` 那个 `registry` 数组中
   * `['magicrew', magicrewAuth]` 的**同一个对象**，否则守卫用例布在该实例上的
   * spy 收不到注册循环的调用（本仓库复发过 6 次）。
   */
  readonly magicrew: MagicrewAuth
  /**
   * **MagiCrew 国际站**（`magicrewintl`，2026-11-01 用户要求）。
   *
   * ⚠️ 与 `magicrew` **共用同一个 `MagicrewAuth` 类**（两站只差产品配置），
   * 故类型相同、只是**另一个实例** —— 与 `minimax` / `minimaxintl`、
   * `qoder` / `qodercn` 同型。
   * ⚠️ 两站账号体系**物理隔离**（同一个 Go 服务的两个数据面）、凭据 ref 前缀不同
   * （`MAGICREW_*` / `MAGICREWINTL_*`）。若这里的**键与值接错**，症状是
   * 「国际站账号的续期去刷了国内站凭据」，而 `authOf` 会把国际站账号
   * 分派到**国内站实例**上。
   * ⚠️ 值必须是 `index.ts` 里 `registerProviderRuntime` 的 `registry` 数组中
   * `['magicrewintl', magicrewIntlAuth]` 的**同一个对象**（同 `magicrew` 那条）。
   */
  readonly magicrewintl: MagicrewAuth
  readonly autoclaw: AutoclawAuth
  /**
   * **AutoClaw 国际版**（`autoclawintl`）。
   *
   * ⚠️⚠️ **键与值必须严格对应**：它的值是 `index.ts` 里那个用
   * `product: AUTOCLAW_INTL` 构造的 `AutoclawAuth` 实例。
   * ⚠️ 本段注释**不得出现右花括号字符**：`credits-balance-self-heal.spec.ts` 的
   *    `jetHubAuthsKeys()` 用「找第一个右花括号」的方式截取接口体，注释里出现
   *    该字符会让它**提前截断** ⇒ 后续所有键被判为「不存在」（实测踩过两次）。
   * 若写成 `autoclawintl: autoclaw`（指向国内实例），症状是
   * 「国际站账号的续期去刷了国内站凭据」—— 因为续期用的是**实例上的 product**，
   * 而按 id 查表（`authOf`）会把国际站账号分派到国内站实例上。
   * 这与 `minimaxintl` 的同类风险完全一样（见上方注释）。
   */
  readonly autoclawintl: AutoclawAuth
  /**
   * ModelScope（魔搭）—— **本 fork 独有**（上游 rc.11 仍无此 provider）。
   *
   * ⚠️ 值是 `ModelscopeAuth` **Service 实例**（与 accio 同款），不是命名空间。
   */
  readonly modelscope: ModelscopeAuth
  /**
   * 七牛云 AI（Qiniu）—— **本 fork 独有**（上游 rc.11 仍无此 provider）。
   *
   * ⚠️ 值是 `QiniuAuth` **Service 实例**，与 modelscope 同款。
   */
  readonly qiniu: QiniuAuth
  /**
   * MonkeyCode —— **本 fork 独有**（2026-11-02）。
   *
   * ⚠️ 值是 `MonkeycodeAuth` **Service 实例**，与 modelscope / qiniu 同款。
   * ⚠️ 它与 qiniu 都是「无 refresh 端点」的静态 Key 渠道 ⇒ 刻意**不进**
   * `SELF_HEAL_REFRESHABLE_PROVIDERS`，而是登记在
   * `tests/unit/credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT`
   * 豁免表里（带可核对理由）。漏登记即红 —— 那张表是反向守卫。
   */
  readonly monkeycode: MonkeycodeAuth
  /**
   * MonkeyCode 国际站（`monkeycode-ai.net`，2026-11-02）—— 与国内站**独立部署**：
   * 账号池、会话 cookie、网关凭据完全不通用（实测国内 cookie 打国际站回 401）。
   *
   * ⚠️ 与 `monkeycode` 是**同一个类的两个实例**（只差 `product`）⇒
   * `probeById` / `WRITES_RATE_LIMIT_PROVIDERS` / ref 前缀表 / 积分表每处都要
   * 两站到位，漏一处静默失效（与 `minimax` / `minimaxintl` 同型）。
   * ⚠️ 同样**不进** `SELF_HEAL_REFRESHABLE_PROVIDERS`，在
   * `SELF_HEAL_EXEMPT` 里登记理由。
   */
  readonly monkeycodeintl: MonkeycodeAuth
  /**
   * 百智云（`baizhi`，2026-11-02）—— 静态 `sk-…` Key 直连
   * `ai-models.app.baizhi.cloud`，**按量计费**、无每日额度/积分/签到。
   *
   * ⚠️ 它与 monkeycode 两站、qiniu 同为「无 refresh 端点」的静态 Key 渠道 ⇒
   *    刻意**不进** `SELF_HEAL_REFRESHABLE_PROVIDERS`，由
   *    `tests/unit/credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT` 记录理由。
   */
  readonly baizhi: BaizhiAuth
  /**
   * QuWork（`qurwork`，2026-12-08）—— **本 fork 独有**。
   *
   * ⚠️ 凭据 `llm_token` 只在网页登录响应里下发一次，**没有 refresh 端点**
   *    ⇒ 与 monkeycode / qiniu 同格：刻意**不进**
   *    `SELF_HEAL_REFRESHABLE_PROVIDERS`，由
   *    `tests/unit/credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT` 记录理由。
   */
  readonly qurwork: QurworkAuth
  /**
   * DevEco Code（`deveco`，2026-12-12）—— 华为 DevEco Studio 内置免费模型通道。
   *
   * ⚠️ 两步式登录：`startLogin` 起本地回调 server 并**立即**返回 authorize URL，
   *    而凭据落盘与池内对账在 `result` resolve **之前**已完成（宿主只等它收口，
   *    不要在结果回调里重复写凭据 —— 会把续期竞态里刚更新的那份覆盖回旧值）。
   * ⚠️ `refreshable` 的判据是**长期 JWT 是否存在**，不是 refresh_token 非空 ——
   *    上游 `refreshToken` 实测恒为空串，照抄别家判据会把每个账号标成不可续期，
   *    而那是单向门（永不自愈）。
   * ⚠️ 它**有**真实续期端点（长期 JWT 换 access），但**不进**
   *    `SELF_HEAL_REFRESHABLE_PROVIDERS`：那个集合服务的是「积分操作前自愈」，
   *    而本家没有余额能力（registry 里 `credits.balance: false`）⇒ 自愈链永远
   *    不会为它触发。它的续期走 `wiredRefreshTargets` 的启动首轮 + 每 30 分钟批量
   *    （以及适配器的 AUTH 兜底）。豁免理由登记在
   *    `tests/unit/credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT`，
   *    漏登记即红（那张表是反向守卫）。
   */
  readonly deveco: DevecoAuth
  /**
   * 腾讯 Marvis（`marvis`，2026-11-09）—— **本 fork 独有**。
   *
   * ⚠️ 值是 `MarvisAuth` **Service 实例**（与 modelscope / qiniu 同款）。
   * ⚠️ 它**有**真实 refresh 端点（`POST /marvis_client_login/marvis_refresh_token`）
   *    ⇒ **必须**登记进 `SELF_HEAL_REFRESHABLE_PROVIDERS`（漏了症状是积分行
   *    恒「未登录」而上游其实只需一次 refresh，且日志零字 —— issue IKKHL5）。
   */
  readonly marvis: MarvisAuth
  /**
   * AgnesCode 国内站（`agnescode`，2026-11-19）—— **本 fork 独有**。
   *
   * ⚠️ 凭据是**本机桌面客户端登录态**（`%APPDATA%\AgnesCode`，Chromium
   *    `os_crypt` + DPAPI），不是可粘贴的 Key ⇒ 本家的 `account.create`
   *    走「导入本机会话」分支（与 AStudio 同族）。
   * ⚠️ **没有** refresh 端点 ⇒ 与 monkeycode / qiniu 同格：刻意**不进**
   *    `SELF_HEAL_REFRESHABLE_PROVIDERS`，而是在 `SELF_HEAL_EXEMPT` 里登记理由。
   */
  readonly agnescode: AgnescodeAuth
  /**
   * AgnesCode 国际站（`agnescodeintl`）—— 与国内站是**两套独立账号体系**
   *（`*.agnes-ai.cn` / `*.agnes-ai.com`），实现完全共用、只差 `product`。
   *
   * ⚠️ 与 `agnescode` 是**同一个类的两个实例** ⇒ `probeById` /
   *    `WRITES_RATE_LIMIT_PROVIDERS` / ref 前缀表 / 积分表 / registry 数组 /
   *    本接口每处都要两站到位，漏一处静默失效
   *（minimax / monkeycode 都复发过同一形态）。
   */
  readonly agnescodeintl: AgnescodeAuth
  readonly today: TodayAuth
  readonly todayintl: TodayAuth
}

/**
 * 按 provider id 取 auth 实例。
 *
 * ⚠️ **键是 provider id**（`qodercn`），不是变量名（`qoderCn`）——
 * 这是 `JetHubAuths` 的接口约定（见其注释）。
 *
 * ⚠️ 用 `Object.hasOwn` 而非 `in`：`in` 会命中原型链上的键（如 `'constructor'`），
 * 把 `entry.provider` 为怪值时误判成「有该 provider」。
 */
export function authOf(auths: JetHubAuths, provider: string): JetHubAuthLike | undefined {
  if (!Object.hasOwn(auths, provider)) return undefined
  return (auths as unknown as Record<string, JetHubAuthLike>)[provider]
}

/**
 * 账号卡片的 `expiresAt` 补丁（**唯一一份判据**，见 `magicrewExpiresAtMs`）。
 *
 * ⚠️ 拿不到时刻时返回**空对象**（不是 `{ expiresAt: undefined }`）：后者会在内存
 * 池条目上留下一个「值为 undefined 的键」—— 与「从来没有过这个键」在展示上等价，
 * 却让「读不到就**不写**」这条纪律在数据里看不出区别。空对象最诚实。
 *
 * ⚠️ 为什么必须在**登录那一刻**就写进池（2026-11-04 真机报障「有效期 未知」）：
 *    `account.list` 的 `expiresAt` 只来自**池条目**（`ProviderAccountEntry.expiresAt`），
 *    **不读凭据文件**。登录只 `credentials.set` 而不 `pool.updateAccount({ expiresAt })`
 *    ⇒ 卡片读到 `undefined` ⇒ 恒显示「未知」，且**永远不会自己补上**
 *    （OfficeAce / Codely / Magicrew 三条都踩过同一个坑）。
 */
function magicrewExpiresAtPatch(credential: MagicrewCredential): { expiresAt?: number } {
  const expiresAt = magicrewExpiresAtMs(credential)
  return expiresAt === undefined ? {} : { expiresAt }
}


/**
 * 腾讯 Marvis 的 `expiresAt` 补丁（与 {@link magicrewExpiresAtPatch} 同形）。
 *
 * ⚠️ `MarvisCredential.expires_at` 是**毫秒时间戳字符串**（上游 `Set-Cookie` 的
 * `access_token_expire_time` 原样），`credentialExpiresAtMs` 负责「秒 / 毫秒」
 * 两种口径的归一（`> 1e12` 当毫秒，否则 ×1000）。
 */
function marvisExpiresAtPatch(credential: MarvisCredential): { expiresAt?: number } {
  const expiresAt = marvisCredentialExpiresAtMs(credential)
  return expiresAt === undefined ? {} : { expiresAt }
}

/**
 * 在账号池里找「**同一个 Marvis 账号**」的既有条目 —— 唯一一份判重实现。
 *
 * ## 判据：`openid`
 * `account.create` 每次都生成新的 `${provider}-${shortId()}` 与
 * `MARVIS_ACCOUNT_${suffix}`，而同一个 QQ / 微信账号反复登录拿到的是**同一个
 * `openid`**（它是账号的稳定身份；`access_token` 会随重登轮换、
 * `guid` 每次登录都是新造的虚拟设备）⇒ 只有 `openid` 能判重。
 *
 * ⚠️ 与 magicrew 的三条边界逐条同款：读不到凭据的账号**跳过**（无法判定 ≠ 失配）、
 *    非 JSON / 缺 `openid` 的条目**跳过**、`skipAccountId` 排除本次自己的占位条目。
 */
async function findMarvisAccountByOpenid(params: {
  ctx: Context
  pool: AccountPool
  openid: string
  /** 网页版登录腿：跳过**本次自己**的占位条目。 */
  skipAccountId?: string
}): Promise<ProviderAccountEntry | undefined> {
  const { ctx, pool, openid, skipAccountId } = params
  if (openid.length === 0) return undefined
  for (const existing of pool.listAccountsByProvider(MARVIS.id)) {
    if (existing.id === skipAccountId) continue
    const resolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
      .catch(() => undefined)
    // ⚠️ 边界 ①：读不到 ⇒ 跳过（既不判「重复」也不判「不重复」）。
    if (resolved === undefined) continue
    const parsed = parseMarvisCredential(resolved.value)
    if (parsed !== undefined && parsed.openid === openid) return existing
  }
  return undefined
}

/**
 * 在账号池里找「**同一次桌面登录**」的既有 AgnesCode 条目 —— 判重实现。
 *
 * 为什么要判重（2026-11-19 二次自查）：`account.create` 每次生成新的
 * `${provider}-${shortId()}` 与 `AGNESCODE_ACCOUNT_${suffix}`，而「导入本机登录态」
 * 读的是**同一份** `code-auth-session*.v1` ⇒ 用户连点两次就得到两张指向**同一个号**
 * 的卡片。症状不只是重复显示：推理轮换会把它当两个槽，「换号」换到的其实是同一枚
 * token（429 照旧撞墙），积分也被画两遍。
 *
 * 判据优先级（与其余判重实现同纪律：边界 ⇒ 跳过，绝不猜）：
 *   ① `user_id` 两边都非空且相等 ⇒ 同一个账号（重登会换 token，但 user_id 稳定）；
 *   ② 否则比 **token 全等**（同一次桌面会话导出的就是同一枚 JWT）。
 * 读不到凭据的条目、解析失败的条目一律**跳过**（无法判定 ≠ 失配）。
 */
async function findAgnescodeAccountDuplicate(params: {
  ctx: Context
  pool: AccountPool
  product: AgnescodeProduct
  credential: AgnescodeCredential
  /** 本次新建的占位条目（必须排除，否则永远命中自己）。 */
  skipAccountId: string
}): Promise<ProviderAccountEntry | undefined> {
  const { ctx, pool, product, credential, skipAccountId } = params
  const myUser = credential.user_id ?? ''
  for (const existing of pool.listAccountsByProvider(product.id)) {
    if (existing.id === skipAccountId) continue
    const resolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
      .catch(() => undefined)
    if (resolved === undefined) continue
    const parsed = parseAgnescodeCredential(resolved.value, product)
    if (parsed === undefined) continue
    const otherUser = parsed.user_id ?? ''
    if (myUser !== '' && otherUser !== '' && myUser === otherUser) return existing
    if (parsed.access_token === credential.access_token) return existing
  }
  return undefined
}

/**
 * 在账号池里找「**同一个 TeleAgent 账号**」的既有条目。
 *
 * 判据：`account_id`（`cowork/user_info` 返回的稳定账号 id）。同一个账号重新
 * 登录 / 重新粘贴 token 会换 JWT，但 `account_id` 不变 ⇒ 只有它能判重。
 *
 * 边界（与 marvis / agnescode 判重同纪律）：读不到凭据、非 JSON、解析失败、
 * 缺 `account_id` 的条目一律**跳过**（无法判定 ≠ 失配）。
 */
async function findTeleagentAccountByAccountId(params: {
  ctx: Context
  pool: AccountPool
  accountId: string
}): Promise<ProviderAccountEntry | undefined> {
  const { ctx, pool, accountId } = params
  if (accountId.length === 0) return undefined
  for (const existing of pool.listAccountsByProvider('teleagent')) {
    const resolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
      .catch(() => undefined)
    if (resolved === undefined) continue
    const parsed = parseTeleagentCredential(resolved.value)
    if (parsed !== undefined && parsed.account_id === accountId) return existing
  }
  return undefined
}

/**
 * 在账号池里找「**同一个超级麦吉账号**」的既有条目 —— **唯一一份判重实现**。
 *
 * ## 判据：凭据指纹（`magicrewCredentialFingerprint` = `sha256(jwt)` 前 16 位）
 *
 * ⚠️ 账户身份必须按**凭据**判，不能按 ref 名 / 账号 id：`account.create` 每次生成
 * 新的 `${provider}-${shortId()}` 与 `MAGICREW_ACCOUNT_${suffix}`，而**同一个上游账号**
 * 反复导入（本机浏览器 → 网页登录 → 再导入）拿到的是同一份 jwt ⇒ 指纹相同。
 * 这也是**新建之前**判重的意义：不判就会攒出多张指向同一个号的卡片
 *（用户看到重复卡片 + 积分重复显示），而「读取侧去重 / UI 过滤」是治标。
 *
 * ## 三条边界（都在真实数据上踩过）
 *
 * 1. **读不到凭据的账号要跳过**（`resolved === undefined`、或值不是合法 JSON、
 *    或没有 `jwt`）。这是本仓库的既定口径：**无法判定 ≠ 失配** —— 判成「不重复」
 *    会造出重复卡片，判成「重复」会**覆盖掉别人的凭据**（后者更不可逆）。
 *    ⚠️ 逐账号按**它自己的** `credentialRef` resolve：多账号广播（拿 A 的凭据判 B）
 *    在本仓库已复发多次。
 * 2. **ref 名不参与判据**：`importFromLocalBrowser` 会把凭据写到默认 ref
 *    （`MAGICREW_ACCESS_TOKEN`），若池里恰好有一条账号用的就是那个 ref / 那份凭据，
 *    它**照样是命中** —— 因为本函数遍历的是**该 provider 名下全部**条目
 *    （`pool.listAccountsByProvider(provider)`，`provider` 由调用方按站传入）并各自
 *    resolve，而不是只看 `MAGICREW_ACCOUNT_*` 形态的 ref。
 *    ⚠️ 2026-11-01 二审更正：本段此前写「遍历**全部** `provider === 'magicrew'` 的条目」，
 *    那是接入国际站**之前**的描述。现在按传入的 provider 过滤，两站互不可见
 *    —— 否则国际站账号会被国内站那条腿判成「已存在」而不落库。
 * 3. `skipAccountId` 只给**网页版登录**腿用：那条腿先登记了自己的占位条目
 *    （`login.poll` 要靠它知道这个 id 存在），判重时必须把它自己排除，
 *    否则「新建的占位条目」会被判成「已存在的同账号」。
 *
 * ⚠️ 判据是 **jwt 指纹**，而同一账号**重新登录会拿到新的 jwt**（实测同一账号
 * 两把 jwt：`iat` 差 56 秒、`jti` 不同）⇒ 这种情形**拦不住**，会各成一张卡。
 * 这是已知边界，见本次报障报告（要真正闭合需要上游的稳定账号标识）。
 */
async function findMagicrewAccountByFingerprint(params: {
  ctx: Context
  pool: AccountPool
  /**
   * ⚠️ **必填**（2026-11-01 接入国际站时补）：按 provider 分别判重。
   * 两站的 jwt 来自不同 host（`i-magic-service.letsmagic.cn` / `magic-service.magicrew.ai`），
   * 指纹本来不会撞；但**不限定 provider 就会跨站扫池** —— 一旦将来指纹口径变化
   * （例如都退化成「同手机号」），就会出现「登录国际站却把国内站的卡改掉」这种错位。
   */
  provider: string
  fingerprint: string
  /** 网页版登录腿：跳过**本次自己**的占位条目（见上面边界 ③）。 */
  skipAccountId?: string
}): Promise<ProviderAccountEntry | undefined> {
  const { ctx, pool, provider, fingerprint, skipAccountId } = params
  if (fingerprint.length === 0) return undefined
  for (const existing of pool.listAccountsByProvider(provider)) {
    if (existing.id === skipAccountId) continue
    const resolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
      .catch(() => undefined)
    // ⚠️ 边界 ①：读不到 ⇒ 跳过（既不判「重复」也不判「不重复」）。
    if (resolved === undefined) continue
    let same = false
    try {
      const parsed = JSON.parse(resolved.value) as { jwt?: unknown }
      same = typeof parsed.jwt === 'string'
        && magicrewCredentialFingerprint(parsed.jwt) === fingerprint
    } catch { /* 凭据不是合法 JSON ⇒ 跳过该账号（同上） */ }
    if (same) return existing
  }
  return undefined
}

/**
 * ⚠️ 2026-10-08 改：各 provider 形参从**位置传参**改为**命名对象**（`auths`）。
 *
 * 原注释记录「历史上已因少传/插队错位复发 **6 次**」—— 位置参数天生有这个缺陷
 *（改签名顺序、插一个新 provider 都会静默错位，而症状是「某个 provider 在用
 * 另一个 provider 的凭据续期」）。命名对象让错位在**类型层面不可能**，
 * 且新增 provider 只加一个键。
 *
 * ## ⚠️ 积分能力表**不是形参**（2026-10-08 设计复审 C1）
 *
 * Task 3 初版曾在本函数末尾加**第 5 个形参** `credits?: Readonly<Record<string,
 * ProviderCredits>>`，现已删除。三条理由（复审报告 `.superpowers/sdd/
 * task-3-design-eval.md` §4/§6）：
 *
 * 1. **它在生产路径上不承载任何信息** —— `src/index.ts` 传进来的正是
 *    `createProviderCredits({ loomy, raccoon, zcode })`，而这三个实例就是本函数
 *    形参 `auths` 里的 `loomy` / `raccoon` / `zcode`；`registerJetHubEndpoints`
 *    自己现造的那份**逐字节等价**。删掉实参生产行为不变 ⇒ 它是**纯测试接缝**，
 *    而「形参一侧 === 生产分派」这件事**没有任何测试守着**。
 * 2. **它重开了 Task 9 刚关掉的门** —— 一个可选的**位置**形参：在它之前插入
 *    任何新的可选形参，调用点 `(…, modelAdapters, creditsTable)` 就会**静默**
 *    把表落进新形参（本仓库实测复发 6 次的位置错位形态）。`modelAdapters` 与
 *    `credits` 值类型不同，互换会被 `tsc` 抓到，但**插入**不会。
 * 3. ⇒ 改为**从 `auths` 派生**（见 `registerJetHubEndpoints` 里的 `credits`），
 *    签名回到 4 个形参。
 *
 * ⚠️ **全局注册表（`ProviderRuntime.credits`）仍然保留且必须保留** —— 那是
 * Task 5 的 `aggregate-expiry.ts` / Task 8 的 `account-probe.ts` 这类
 * **拿不到 `auths` 形参**的跨模块消费点的唯一入口，由 `src/index.ts` 的
 * `registerProviderRuntime` 挂上。它与本函数现造的表**同源同构**
 *（同一个工厂、同一批实例），只是消费方不同。
 *
 * ⚠️ 端点级「表真的驱动分派」的测试改由模块替身注入
 *（`tests/unit/credits-runtime-parity.spec.ts` 的 `vi.mock('provider-credits')`）——
 * 断言仍打在**端点响应**上，判别力与原形参方案逐条等价。
 */

export function registerJetHubRpc(
  ctx: Context,
  pool: AccountPool,
  /** ⚠️ 命名对象，不是位置参数。键是 provider id（见 `JetHubAuths`）。 */
  auths: JetHubAuths,
  /**
   * provider → 适配器实例（可选）。
   *
   * 用于「显示列表」拿到**不受用户黑名单影响**的全量目录（`listAllModels`），
   * 使被关闭的模型也能显示正确的展示名（含倍率），而不是退化成裸 id。
   * 省略时退化为只用 `ctx.llm.listModels()` 的历史行为。
   */
  modelAdapters?: Readonly<Record<string, ModelCatalogSource>>,
  /**
   * buddy 账号守护句柄（`pool.buddyGuard`）。省略时 RPC 层直接从 `pool` 取，
   * 保留第三/四参调用方（测试替身池没有该属性时守护端点报 `handler-failed`，其余端点不受影响）。
   */
  buddyGuard?: BuddyGuardHandle,
): void {
  ctx.inject(['connection'], (connectionCtx) => {
    shareContextSettings(ctx, connectionCtx as Context)
    registerJetHubEndpoints(connectionCtx as Context, pool, auths, modelAdapters, buddyGuard)
  })
}

/**
 * 「显示列表」所需的最小适配器接口：能给出**不套用户黑名单**的完整目录。
 *
 * 只声明用到的方法（结构化类型），避免让本模块依赖五个具体适配器类。
 */
export interface ModelCatalogSource {
  /**
   * 手动刷新优先走独立钩子，否则复用已有的后台刷新能力。
   *
   * 返回 `false` 表示「调用了刷新，但这一轮没有拿到可信的远端目录」（上游失败 /
   * 只拿到编译期兜底子集）：调用方保留旧目录，**不得**用这次读数覆盖聚合快照。
   * 返回 `true` 或 `void`（既有实现）按「刷新成功」处理。
   */
  refreshForPanel?(): Promise<boolean | void>
  refresh?(): Promise<void>
  updateProviderCatalog?(provider: string, models: readonly { id: string; name?: string }[]): Promise<void>
  /**
   * 全量目录（同步、零网络）。
   *
   * ⚠️ **可能滞后一个刷新周期**：它读的是「上一次目录读数」的快照，不自己发请求，
   * 因此 `accountRestrictions[].resetAt` 这类**随时间失效**的字段可能仍是旧值
   * （`model.list` 因为先走 `listModels()` 的自愈路径，看到的是已刷新的那一份）。
   * 需要「此刻的权威读数」时用 `listModels()` / `refreshCatalog()`；
   * 这里刻意**不做二次刷新**，否则每次面板渲染都会打一遍全部账号的目录请求。
   */
  listAllModels(): readonly Pick<RpcModelListEntry, 'id' | 'name' | 'isFree' | 'description' | 'accountRestrictions'>[]
  /**
   * ★ 本家目录里的**未决**活动候选（方案 A 的悬停出口）。
   *
   * ## 为什么必须有它
   *
   * 宿主徽标契约只有 `{ text, tone }`（实测 dsh-llm 0.2.2-rc.3：badge 的白名单只
   * 写出这两格，`hover` / `tooltip` / `title` 在该文件里各 0 次命中），而上游那句
   * 活动说明与有效期是**另一个字段**。于是 `conversation.input.model.label` 的
   * 占位者要画悬停，只能自己拿到候选表。
   *
   * ⚠️ 交出去的是**未决候选**（`ModelPromotion` 原样），不是挑好的徽标：把徽标
   * 在装配时刻定死并缓存正是 issue #101 要修的形态。渲染侧每次读自己的时钟。
   *
   * ⚠️ **同步、零网络**：读的是已落缓存的目录（与 `listAllModels()` 同一约束,
   * 面板/选择器渲染路径会调它）。
   *
   * ⚠️ **可选成员**：只有目录里真的带活动数组的家实现（buddy 系 + qoder 系）。
   * 其余家不实现 ⇒ 该 provider 不出现在结果里，客户端因此**回落到宿主自己的
   * 徽标数据面**（`props.model.badge`），行为与加这条判据之前一致。
   */
  promotionCandidates?(): readonly PromotionCandidateRow[]
  /**
   * 「我这份 `listAllModels()` **确认**来自远端完整读取」的适配器自报钩子。
   *
   * ## 用途（`model.list` 的「已下架」判据）
   *
   * `model.list` 补回黑名单条目时，只补**仍在售**的（否则上游已下架、
   * 用户曾关掉的模型会永久留在设置页、点开必然 404）。
   * 但「不在 `listAllModels()` 里」**不足以**证明已下架：冷缓存 / 远端降级时
   * 它返回的是各家**编译期兜底表**（远端目录的**子集** —— Issue IKJW33 实测
   * `cline` 冷缓存 3 条 vs 远端 460 条）。拿子集当在售集合会把用户关掉的
   * **在售**模型判成已下架 ⇒ 从设置页彻底消失、无法重新打开。
   *
   * ⇒ 只有本方法返回 `true` 时才允许隐藏；返回 `false` / 未实现（`undefined`）
   * 一律**放弃判据**（照旧补回）。方向与 `dead-model-store.ts` 的
   * 「不从残缺目录反推」一致：**宁可留幽灵，不可删在售**。
   *
   * ⚠️ **可选**：只有能证明自己目录来源的家实现它（当前只有 codearts ——
   * 它有两个目录端点、且由接线层的 `catalogComplete` 上报两来源成败）。
   * 其余家不实现 ⇒ 行为与加这条判据之前逐字节一致。
   */
  catalogConfirmedRemote?(): boolean
  /**
   * 聚合目录（**可选** —— 只有聚合适配器实现它）。
   *
   * ⚠️ 必须是**只读且零余额查询**的（规格 §8.3）：面板挂载时会调它。
   * 其余 14 家不实现本方法，故这里声明为可选（结构化类型，不影响它们）。
   */
  describeCatalog?(force?: boolean, signal?: AbortSignal): Promise<RpcAggregateCatalogResponse>
  setAlias?(payload: unknown): Promise<void>
  editAliases?(action: import('./aggregate-aliases.js').GroupAction, payload: unknown): Promise<void>
  gateKey?(canonicalId: string, provider: string, realId: string): string
  /**
   * 清空选型缓存（**可选** —— 只有聚合适配器实现它）。
   *
   * ⚠️ 改了拒绝表之后调它可立即释放内存。但**正确性不依赖它**：
   * 聚合适配器的缓存键含拒绝表指纹，故改了表就自动不命中旧条目
   *（见 `AggregateAdapter.routingFingerprint` —— 2026-10-15 起为四项：拒绝表 + 白名单
   *  + 手工顺序表 + 排序模式）。
   */
  clearChoiceCache?(): void
  /**
   * 目录健康快照（**可选** —— 只有目录来自**多个外部来源**的适配器实现它，
   * 目前只有 `cline`：它的 `cline-pass/*` 条目与图片能力**只由 models.dev 提供**，
   * 而那是 5.39 MB 的外部站点、经常拉不到）。
   *
   * ⚠️ 必须**零 IO**：`provider.status` 在设置页挂载时对**每个**供应商都会调它，
   * 一旦它触发网络请求，首屏会被拖慢（本端点全程只用同步内存副本正是为此）。
   * ⚠️ 抛错会被调用点吞掉（诊断不得反噬主流程），故实现方可以放心地
   * 「读到什么就报什么」。
   */
  describeCatalogHealth?(): CatalogHealth
  /**
   * 「**目录是否已可用于批量写操作**」的本地探测（**可选** —— 目前只有聚合适配器实现它）。
   *
   * ## ⚠️⚠️ 为什么需要它（Critical：Task 7 的目录非阻塞把 IKJW33 缺陷重新打开了）
   *
   * `fullCatalogIds` 的判据是「**远端读到即可**」（`remoteError` 为空 ⇒ 认为成功）。
   * 对**其余 19 家**，目录是**固定 / 编译期兜底表 + 远端覆盖**，「读到」与「读全」
   * 基本等价。而聚合的目录是**逐渠道动态推导**的，且 Task 7 之后它的 `listModels`
   * **不再同步等上游** ⇒ 冷启动时它**立刻**返回 `['auto']` ⇒ 远端那一半「读成功」
   * 但只含 1 条 ⇒ 用户点「关闭聚合供应商」只关掉 `auto`，
   * `provider.setEnabled` 却返回 `ok:true` / `changedCount:1`，另外两个虚拟模型
   * **仍然可选**（`provider.status` 则把这帧错判成 `closed:true`）。
   *
   * ⇒ 有实现时，**两个端点都先问它**；`ready === false` 时按「目录不完整」处理
   *（`setEnabled` 拒绝、`status` 报安全方向 `closed:false`）。
   *
   * ⚠️ 必须**同步且零 IO**：`provider.status` 在设置页挂载时对每个供应商都调，
   *    一旦它触发网络请求会拖慢首屏（本接口其它成员的同一约束）。
   * ⚠️ 抛错会被调用点吞掉（按「不可用」处理，即安全方向），故实现方可以放心报。
   */
  catalogReadyForBulkWrite?(): { ready: boolean; reason?: string }
  /**
   * 清空**临期折算缓存**（**可选** —— 只有聚合适配器实现它）。
   *
   * ## ⚠️⚠️ 为什么领取（claim）之后必须调它（真实缺陷，对抗审计实测证伪，2026-10-07）
   *
   * `createExpiryProbe` 的折算缓存（TTL 60 秒）**也缓存 `UNUSABLE`** —— 这是刻意的
   * （见 `aggregate-expiry.ts` 的 `cacheAndReturn`：一个渠道「现在没账号」60 秒内不会变）。
   *
   * 但 `UNUSABLE` 现在**新增了一个来源**：`zcodeExpiry` 把「余额为 0」判成 `UNUSABLE`
   *（修掉「额度已尽仍被 auto 选中」的真实缺陷）。而 zcode 的每日赠送额度**要先领取
   * 才进 `balances` 桶** ⇒ 于是出现这个时序：
   *
   * 1. 用户请求 → 余额 0 → 写入 `UNUSABLE`（缓存 60 秒）；
   * 2. 用户去面板点「一键领取」→ **领取成功、余额进桶**；
   * 3. 用户立刻用 auto → **仍命中第 1 步的 `UNUSABLE`** ⇒ 报「没有任何可用候选」。
   *
   * ⇒ 用户会以为「签到没用」或「auto 坏了」，而账号其实已经好了。
   *
   * ⚠️ 旧实现不会暴露这个问题：它那时在「余额 0 但有可领活动」时返回**当日**
   *（可当选），根本不写 `UNUSABLE`。是本次收窄**引入了**这个时序。
   *
   * ⚠️ 已有的两个清理入口（`pool.onAccountAdded` 与拒绝表变更）**都不覆盖领取** ——
   * 领取既不新增账号、也不改拒绝表。故必须在领取成功后**显式**清一次。
   */
  clearExpiryCache?(): void
  /**
   * 「上次**实际**转发成功的渠道」（**可选** —— 只有聚合适配器实现它）。
   *
   * ⚠️ 必须是**纯内存读、零网络零余额查询**（规格 §6.3 的 P2）：用量徽标在
   * **门控阶段**就要拿到它（重定向必须发生在 `supportsCreditBalance` 门控之前），
   * 查网络会让外层渲染抖动。
   *
   * @param canonicalId - 省略时返回「最近一次任意虚拟模型的转发渠道」。
   */
  activeProvider?(canonicalId?: string, sessionId?: string): string | null
  /**
   * 「按临期排序」用的候选到期时刻（**可选** —— 只有聚合适配器实现它）。
   *
   * ⚠️ 这是**唯一**会做余额探测的面板方法，**只在用户显式点「按临期排序」时**调用
   *（`describeCatalog` 的零查询契约不受影响，见那里的注释）。
   *
   * @param force - `true` 绕过探针的 60 秒折算缓存（面板每 5 分钟自动重探 / 手动点击时用）。
   */
  describeExpiryOrder?(signal?: AbortSignal, force?: boolean): Promise<Record<string, number>>
  /**
   * auto 的**实际转发历史**与选型入口（**可选** —— 只有 `jet-hub-auto` 实现它）。
   *
   * ## ⚠️ 为什么放在 `modelAdapters` 表里，而不是给 `registerJetHubRpc` 加一个位置参数
   *
   * 那个函数是**位置传参**，其形参列表有成文警告「历史上已因少传/插队错位复发 6 次」，
   * 且 `zcode-wiring.spec.ts` 有一条**派生式不变量**：
   * 「客户端 `PROVIDERS` 条数 + 1 == 形参个数」。
   * 加第 17 个位置参数会直接打破它（实测：10 条接线断言同时变红），而那条不变量
   * 正是为了防「中间某个 provider 位置错位 = 拿 A 的实例当 B 用」这类真实故障。
   *
   * ⇒ 走**按 id 键控**的 `modelAdapters` 表：加一个键不影响任何位置，也不影响
   *   那条不变量（它只数形参）。聚合 provider 同样在这张表里（见 `index.ts`）。
   *
   * ⚠️ 返回类型复用 `auto-badge.ts` 的 `AutoBadgeState`（**唯一权威**）——
   *    在 `usage.badge` 里再声明一份同样的形状必然漂移。
   */
  autoState?(): AutoBadgeState
  /**
   * 删号回收（**可选** —— 目前只有 qwenwork / qwenworkintl 适配器实现它）。
   *
   * `account.delete` 删除账号后调用，清掉适配器内按 accountId 缓存的 token / broker /
   * 目录条目（qwenwork-adapter.ts 的 evictAccount）。实现方必须幂等且零 IO。
   */
  evictAccount?(accountId: string): void
}

/**
 * 广播「模型目录可能已变化」。
 *
 * ⚠️ 实现已抽到 `src/catalog-broadcast.ts`（issue IKJVTF）：那里是**唯一**的
 * 广播实现，十个适配器的「远端目录落地」也走它。此前本文件另有一份
 * `try { ctx.emit(...) } catch`，与适配器侧完全独立 —— 两份实现必然漂移，
 * 故现改为同名导入。
 *
 * ## 为什么改黑名单后必须广播
 *
 * 否则「关闭后选择器里仍能看到该模型，重启后才消失」（真实缺陷，用户报障）。
 * 根因在客户端而非适配器：`dsh-client-ui-model-selection` 的
 * `ModelCatalogDirectory` 把 `modelCatalog` 响应存进一个 `status === 'ready'`
 * 即**短路返回缓存**的 store，只在四个转发的宿主事件上 `refresh()`：
 * `llm/adapters-updated` / `settings/document-updated` /
 * `credentials/record-updated` / `credentials/reference-updated`。
 *
 * 0.1.7 起黑名单落在插件自有文档 `$DSH_HOME/jet-hub/state.json`（不再经 settings
 * 文档，见 jet-hub-store.ts），因此写开关**不会**触发上述任何一个事件 → 客户端
 * 一直复用旧目录，直到重启（`connection/reset` → `resetGeneration()`）才重拉。
 *
 * 四者中 `llm/adapters-updated` 最贴合：按契约它是**无载荷**的「目录可能变了，
 * 请重新读 listModels」通知（dsh-llm README：*consumers re-read the registries*），
 * 正是这里要表达的语义。它也在 `API_REMOTE_FORWARDED_EVENTS` 白名单里，故会真的
 * 送达浏览器。不改变拓扑，故 dsh-llm 的 invariant 监听（对每个 provider 读一次
 * `retryPolicy`）必然通过，不会误报 INVARIANT。
 *
 * ⚠️ **通知失败不能反噬已经落盘的开关**：否则用户看到「切换失败」而实际已生效，
 * 再点一次又因幂等而看似「无效」，比不提示更难排查。故 `catalog-broadcast.ts`
 * 自行吞掉异常只记日志。
 */

/**
 * `fullCatalogIds` 的返回值。
 *
 * ⚠️ **刻意是「部分成功」的形状**，因为三个调用点对目录的**完整度要求不同**
 *（这是本函数不能再返回单一 `{ ids } | { error }` 的原因）：
 *
 * | 调用点 | 需求 | 对「远端那一半缺失」的动作 |
 * |---|---|---|
 * | `model.setAllDisabled` | **有新增项时必须完整**（要写黑名单） | 判 `complete`：**拒绝且不落盘**；⚠️ 例外：`closeProvider === false`（模型列表屏）且 `notReady === undefined` 时**放行**（只关可见项、传 `'keep'` 不动意图） |
 * | `provider.setEnabled` | **远端读成功即可**（要写黑名单） | 判 `remoteError`：读失败**拒绝**；读到但为空**照常关闭**；**适配器自报未就绪（`notReady`）拒绝** |
 * | `provider.status` | 只要「能否证明已关闭」 | `remoteError` 或 `notReady` ⇒ **保守报未关闭**（安全方向） |
 * | `account.test` | **尽力而为**（只要一个 id 就能测） | 用拿到的那些照常测 |
 *
 * ⚠️ `provider.setEnabled` 刻意**不**与 `model.setAllDisabled` 同判据：
 * 前者是**供应商级**开关，「远端读到但为空」（无账号门控）时并集只剩适配器
 * 兜底表，而该供应商本来就没有账号 ⇒ 模型选择器里一条都选不到，用兜底表写黑名单
 * 不会造成「显示已关闭而模型仍可选」；若按 `complete` 拒绝，**无账号的供应商
 * 将永远无法关闭**。后者是模型级批量操作，语义上要求目录完整 —— **唯一例外是
 * 「模型列表屏」**（`closeProvider: false`）：那一屏用户的意图就是「关掉这家看得见
 * 的模型」，而屏幕上那几条恰恰来自适配器兜底表（正是并集本身），拒绝它等于
 * 「界面列着 5 个、点全关却说没有可关闭的模型」（2026-11-04 真机报障）。
 * ⚠️ 该例外**必须排除** `notReady`（聚合冷启动，目录只有 `auto` 一条）：那是不确定
 * 状态，放行会写出残缺黑名单。
 * ⚠️ 两者共用 {@link fullCatalogIds}（目录来源只此一处），差异只在失败时的动作。
 */
interface FullCatalogResult {
  /** **并集**（适配器目录 ∪ 远端目录），已去重。 */
  ids: string[]
  /**
   * **远端目录读出且非空**（即「完整目录」）。
   *
   * ⚠️ 它**不能**被就地替换成「`ids` 是否为空」：冷缓存下适配器兜底表会让
   * `ids` 看起来非空，而它只是**子集**。
   *
   * ⚠️ 它刻意**合并了两种**「目录不完整」形态：
   *
   * 1. **远端读失败**（超时 / 抛错 / 无 llm 服务）⇒ 见 {@link remoteError}；
   * 2. **远端读到但为空** —— `createModelCatalog` 在「无已登录账号」时门控
   *    返回 `[]`，含义是「**看不到**」而**不是**「该 provider 一个模型都没有」。
   *    ⚠️ 此时适配器兜底表**仍可能有内容**，照它写「关闭全部」的黑名单就是
   *    **同一个缺陷的另一个入口**（实测：远端 `[]` + 兜底表 1 条 ⇒ 「关闭全部」
   *    只关那 1 条并返回成功）。⚠️ 这一种**没有** `remoteError`（它不是错误）。
   *
   * ⚠️⚠️ **调用方按各自语义选择判据，不要盲目统一**（两个写黑名单的端点
   * **刻意不同判据**，理由见 {@link FullCatalogResult} 的表）：
   *
   * - `model.setAllDisabled`（模型级批量）⇒ 判 **`complete`**，不完整即拒绝；
   * - `provider.setEnabled`（供应商级）⇒ 判 **`remoteError`**，因为形态 2 下
   *   该供应商没有账号、模型选择器本就选不到任何东西，用兜底表落盘是自洽的，
   *   且按 `complete` 拒绝会让无账号供应商**永远无法关闭**；
   * - `readableCatalogIds`（提示层）⇒ 判 `complete`，不完整即放弃核对。
   */
  complete: boolean
  /**
   * 目录不完整的**原因**；仅当是「远端读失败」时有值。
   *
   * ⚠️ 为 `undefined` 而 `complete === false` ⇒ 就是上面第 2 种形态
   *（远端读到但为空）。`provider.setEnabled` 据此决定「照常关闭」，
   * 提示层据此放弃核对。
   * ⚠️ **它不承载第 3 种形态**（适配器自报「目录尚未就绪」）—— 那一种见
   * {@link notReady}，因为两者的**用户动作不同**（那个要等 / 重试，这个要登录）。
   */
  remoteError?: string
  /**
   * **适配器自报「目录尚未就绪」**（只有实现 `catalogReadyForBulkWrite` 的适配器
   * 会给出值，目前只有聚合）。
   *
   * ## ⚠️⚠️ 这是第 3 种「目录不完整」形态，**判据与处置都与前两种不同**
   *
   * | 形态 | `remoteError` | `notReady` | `provider.setEnabled` 的动作 |
   * |---|---|---|---|
   * | 远端读失败（超时/抛错） | 有值 | 无 | **拒绝**（既有守卫） |
   * | 远端读到但为空（无账号门控） | 无 | 无 | **照常关闭**（既有取舍，否则无账号供应商永远关不掉） |
   * | **适配器说「我这份目录还不是全的」** | 无 | **有值** | **拒绝**（本字段引入的原因） |
   *
   * 为什么第 3 种**不能**塞进 `remoteError`：那个字段的语义是「远端**读失败**」，
   * 而这里远端**读成功了**（`listModels` 正常返回了 `['auto']`）—— 把它记成读失败
   * 会让排障者去查网络，而真相是「聚合目录的逐渠道推导还没跑完」。
   * 为什么**不能**塞进 `complete === false`：那会让它落进第 2 种形态的「照常关闭」，
   * 正是本次要修的缺陷（只关掉 `auto` 却返回成功）。
   */
  notReady?: string
}

/**
 * 取某 provider 的**模型 id**（两个目录来源的并集），供「关闭全部」「关闭供应商」
 * 与「测试账号选模型」共用。
 *
 * ## ⚠️⚠️ 并集是必须的，不能「优先 `listAllModels()`」（真实缺陷）
 *
 * 本仓库有两个「目录」来源，**并不总是同源**：
 *
 * | 来源 | 形态 |
 * |---|---|
 * | `modelAdapters[provider].listAllModels()` | 不套黑名单；**冷缓存下是编译期兜底表（子集）** |
 * | `llm.listModels(provider)` | **真实远端目录 − 黑名单**；异步、可能失败 |
 *
 * 原实现是「**优先** `listAllModels()`，只要它存在就短路、根本不看 `listModels()`」，
 * 而冷缓存下兜底表是**子集**（`model-catalog.ts` 的 `cached ?? config.syncCatalog()`；
 * 实测 `cline` 冷缓存只有 **3** 条，远端有 **460** 条）⇒ 两个关闭方向都会写出
 * **只含兜底表条目**的黑名单，而端点返回「成功」：
 *
 * - `model.setAllDisabled`：用户以为整个供应商已关闭，而**几百个模型仍可选**；
 * - `provider.setEnabled`：更重 —— `provider.status` 的 `closed` 判据是
 *   `total > 0 && disabled === total`，而 `total` 也取自 `listAllModels()`
 *   ⇒ 界面**显示为已关闭**，对话框里那几百条却**仍能选中**。这正是该端点注释里
 *   列为**必须避免**的「账号全停用但模型仍可见」形态的镜像。
 *
 * 用户报障路径**恰恰是冷缓存**（脚本/设置页首次打开就点「关闭全部」）。
 * ⚠️ 既有注释其实早已立下约定「失败时**不落盘** —— 否则会写入一个不完整的
 * 黑名单，用户看到『关了一半』且无从判断原因」，但 `listAllModels()` 冷缓存返回
 * 子集时它**不算失败**，于是绕过了那条守卫。并集把那个缺口补上。
 *
 * ## ⚠️ 适配器那一半**不能丢**（即使远端成功）
 *
 * `listModels()` 会把**已被用户关闭**的模型过滤掉，而适配器目录带着它们。
 * 漏掉会让 `provider.setEnabled` 的 `ids.length === 0` 判据在「全部已关闭」时
 * 误判成「没有可关闭的模型」而拒绝操作。
 *
 * ## ⚠️ 与 `readableCatalogIds` 的分工：**目录来源只此一处**
 *
 * 两者共用本函数取目录，区别只在**失败时的动作**：写黑名单的调用方**拒绝操作**，
 * 提示层（`readableCatalogIds`）**放弃核对**。
 * ⚠️ **不要在这里或那里再各写一份目录来源逻辑** —— 本仓库踩过「一文件两套同义
 * 判据必然先腐坏一套」（IKJW33 修复时实测出内层判据在生产路径上不可达）。
 *
 * ⚠️ **远端读取带超时**（{@link CATALOG_READ_TIMEOUT_MS}）：这是写操作的前置读取，
 * 不能把用户点开关的等待无限拉长。
 *
 * @param ctx - 取 `llm` 服务用。
 * @param modelAdapters - 设置页目录来源（并集的一半，同步、不产生网络请求）。
 * @param provider - 目标 provider。
 * @returns 见 {@link FullCatalogResult}（**部分成功**是合法结果）。
 */
async function fullCatalogIds(
  ctx: Context,
  modelAdapters: Readonly<Record<string, ModelCatalogSource>> | undefined,
  provider: string,
): Promise<FullCatalogResult> {
  // ── 来源一：适配器目录（同步；但**冷缓存下是兜底子集**）──
  // ⚠️ 它抛错**不独自决定成败**：远端那一半仍可能成功，故单独吞掉。
  const adapterIds: string[] = []
  try {
    // ⚠️ **必须校验形状**（2026-11-05 四审端到端 P2-2）：适配器的类型契约是
    // `LlmModelInfo[]`，但那是**编译期**保证。运行期若某个第三方/桩实现返回
    // 字符串数组，`.id` 会取到 `undefined` ⇒ 黑名单被写成 `{"undefined":true}`
    //（静默落盘、且 `total` 随之虚高）。实测：桩返回 `['a','b']` ⇒ 黑名单
    // `{"a":true,"b":true,"undefined":true}`、状态 `{total:3,disabled:3}`。
    // 过滤是**零成本**的（正常实现每条都过），故不必区分「该不该防」。
    // ⚠️ 同样不能裸取键：`modelAdapters?.['__proto__']` 是 `Object.prototype`。
    const adapter = modelAdapters !== undefined && Object.hasOwn(modelAdapters, provider)
      ? modelAdapters[provider]
      : undefined
    for (const model of adapter?.listAllModels() ?? []) {
      if (typeof model?.id === 'string' && model.id.length > 0) adapterIds.push(model.id)
    }
  } catch {
    /* 适配器异常不该让整个读取失败：远端目录仍可用 */
  }

  // ── 来源二：远端真实目录（权威；冷缓存下会真发一次拉取）──
  const llm = llmServiceOf(ctx)
  if (llm === undefined) {
    // ⚠️ 远端拿不到 ⇒ 只剩兜底子集 ⇒ **不可用于写黑名单**（`complete: false`）。
    return { ids: adapterIds, complete: false, remoteError: 'llm 服务不可用' }
  }
  let remoteIds: string[]
  try {
    // ⚠️ 同样校验形状（理由见上面 `adapterIds` 处；远端那份更值得防 —— 它是
    // **网络来的**数据，上游一次改契约就会让 `undefined` 混进黑名单）。
    remoteIds = (await withTimeout(llm.listModels(provider), CATALOG_READ_TIMEOUT_MS))
      .map((model) => model?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ids: adapterIds, complete: false, remoteError: `读取模型列表失败：${reason}` }
  }

  // ⚠️⚠️ **第 3 种形态：适配器自报「我这份目录还不是全的」**（Critcal，Task 7 引入）。
  //
  // 上面那一步「远端读到」对**动态目录**的 provider（目前只有聚合）**不再等价于
  // 读全**：Task 7 之后聚合的 `listModels` 立刻返回**已知**目录（冷启动时只有
  // `auto`），逐渠道推导转后台 ⇒ 这里会看到「读成功、但只有 1 条」。
  //
  // 不拦的后果（控制方实测）：
  // ```
  // setEnabled(false) 结果 = {"written":["auto"],"changedCount":1}   ← 只关了 auto！
  // 稳态对照       = {"written":["auto","deepseek-v4-1-flash","glm-5-3"],"changedCount":3}
  // ```
  // 用户点「关闭聚合供应商」→ 提示「已关闭 1 个模型」、返回 `ok:true`，而另外两个
  // 虚拟模型**仍可选** —— 正是本文件 `provider.setEnabled` 注释里明文禁止的缺陷形态。
  //
  // ⚠️ **必须排在「远端读到但为空」那一步之前**判：冷帧下聚合的远端也会是
  // `['auto']`（非空）⇒ 不加这一步会一路落到下面「成功」分支。
  // ⚠️ 探测**抛错按「不可用」处理**（保守方向：宁可拒绝一次关闭，也不要写出残缺
  // 黑名单后仍报成功）。
  try {
    const readiness = modelAdapters?.[provider]?.catalogReadyForBulkWrite?.()
    if (readiness !== undefined && readiness.ready !== true) {
      return {
        ids: [...new Set([...adapterIds, ...remoteIds])],
        complete: false,
        notReady: readiness.reason ?? '目录尚未就绪',
      }
    }
  } catch {
    return {
      ids: [...new Set([...adapterIds, ...remoteIds])],
      complete: false,
      notReady: '目录就绪状态探测失败',
    }
  }

  // ⚠️⚠️ **远端读到但为空 ⇒ 同样不可用于写黑名单**（`complete: false`，且**无**
  // `remoteError` —— 它不是错误）。含义是「看不到」（无账号门控），不是
  // 「该 provider 一个模型都没有」；此时适配器兜底表仍可能有内容，照它写黑名单
  // 就是同一个缺陷的另一个入口（见 `FullCatalogResult.complete` 的长注释）。
  return {
    ids: [...new Set([...adapterIds, ...remoteIds])],
    complete: remoteIds.length > 0,
  }
}

/**
 * 核对目录时的读取预算（毫秒）。
 *
 * 开关是**写操作**，不该被远端目录拉取拖住（见 `readableCatalogIds` 的注释）。
 * 取 2 秒：缓存已热时是纯内存读、立即返回；冷缓存下的正常远端读取也在秒级内
 * 完成，超过它说明上游正卡着 —— 此时放弃核对、照常写入开关。
 * ⚠️ 不要为了「多拿到几次核对」而调大：这条预算**直接加在用户点开关的等待上**。
 */
const CATALOG_READ_TIMEOUT_MS = 2000

/**
 * 给一个 Promise 加超时；超时即 reject（调用方按「读不到」处理）。
 *
 * ⚠️ **不取消底层请求**（`listModels` 不接受 signal）：只是不再等它。
 * 这是刻意的 —— 底层那次拉取的结果仍会填进 `ModelCatalog` 的缓存，
 * 对后续的 `model.list` 有用，取消反而浪费。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`catalog read timed out after ${ms}ms`)), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

/**
 * 核对一批 id 是否**真的在**当前模型目录里，为「静默空操作」生成 warnings。
 *
 * ## 解决的报障（Issue IKJW33，2026-10-08）
 *
 * 对**已从上游目录消失**的模型 id 调 `on`/`off`，旧实现返回「成功 1」却
 * **什么都没发生、且没有任何警告**。用户实测两例：
 * `cline/cline-free/deepseek-v4.1-flash` 与 `cline/stealth/space-bunny-alpha`
 * 在 10-05 记录「上游 model not found」后已从 cline 目录消失（490 → 489）。
 * 后果：① 脚本/AI 助手据「成功 1」误判开关已生效；② 黑名单里残留幽灵条目，
 * 模型在 GUI 已看不见、关闭记录却还挂着，导入号池时还会被一起搬走。
 *
 * ## ⚠️⚠️ 判据必须是**两个目录来源的并集**（两个方向都已被实测证伪）
 *
 * 本仓库有两个「目录」来源，**它们并不总是同源**：
 *
 * | 来源 | 谁在用 | 形态 |
 * |---|---|---|
 * | `llm.listModels(provider)` | 对话框模型选择器 | **真实远端目录 − 黑名单** |
 * | `modelAdapters[provider].listAllModels()` | **设置页**（`model.list`） | 不套黑名单；**冷缓存下是编译期兜底表** |
 *
 * 只取任一个都被实测证伪：
 *
 * - **只取 `listAllModels()`**（本修复第一版）⇒ 冷缓存下兜底表是**子集**：
 *   实测 `cline` 冷缓存只返回 **3** 条（`fallbackModels`），远端却有 **460** 条
 *   ⇒ 远端任意正常模型都被误报。而 issue 的复现路径**恰恰是冷缓存**
 *   （脚本直接调 `on`，从未先跑 `list`）。
 * - **只取 `listModels()`**（第二版）⇒ 在 `opencode` 上**反向**误报：它的
 *   `listAllModels()` **恒返回**编译期兜底表（永不读远端），而 `listModels()`
 *   在**只有匿名槽**时还会 `filter(isFree)` ⇒ 设置页看得见的付费模型在
 *   `listModels()` 里**一个都没有**。审计实测：无付费账号时关闭 13 个设置页
 *   可见的模型，**13/13 全部收到假警告**（「该模型可能已被上游下架」，
 *   而它并没有下架，只是当前匿名身份看不到）。
 *
 * ⇒ 取**并集**。方向刻意是「宁漏勿误」：`known` 越大 ⇒ `missing` 越小 ⇒
 * 误报越少。提示类信息的**误报比漏报糟得多**（用户会对整类提示脱敏），
 * 故宁可漏报（少一条提示）也不能误报（把正常模型说成已下架）。
 *
 * ## ⚠️⚠️ `listModels()` 失败**必须整体放弃核对**，不得退化成「只用兜底表」
 *
 * `listModels()` 是**唯一**能反映远端真实目录的来源（`listAllModels()` 在
 * 冷缓存与 opencode 上都可能是编译期快照）。它读不到（超时 / 抛错 / 空目录）时
 * 若仍拿 `listAllModels()` 去核对，就**退化回第一版的误报形态**。
 * ⇒ 直接返回 `undefined`（放弃核对），开关照常写入、不带任何警告。
 *
 * ⚠️ **这是刻意的取舍，不是漏写**：代价是「远端目录首次拉取就失败」时
 *（凭据过期 / 上游抖动）连兜底表也不用来核对 ⇒ issue 的原始场景
 *（脚本冷启动直调 `on`）恰好最可能命中这条**漏报**面。
 * 接受它，因为反向（拿快照当权威）会把**正常模型**说成已下架。
 *
 * ## ⚠️ 黑名单必须在**本函数内部**、于 `await` **之后**读
 *
 * 下面把黑名单里 `true` 的 id **并回** `known`：那是「在目录里、但被用户关着」，
 * 用户能重新打开它 ⇒ 不能判成「不在目录」。
 *
 * ⚠️⚠️ **这个读取刻意放在 `await listModels()` 之后**（真实缺陷，审计实测）：
 * 若由调用方在 `await` **之前**取快照传进来，则「快照」与「实际写入」之间隔着
 * 一次 `listModels`（冷缓存下最长 {@link CATALOG_READ_TIMEOUT_MS}）—— 期间
 * 另一路 RPC 的写入会让快照失真，实测出现「**实际产生了变更却报『本次没有产生
 * 任何变更』**」（与 issue 要消除的误导同型）。放在这里之后，从读黑名单到写入
 * 全是**同步代码、无 await** ⇒ 窗口归零。
 *
 * ## ⚠️ `dead` 表里的 id 算「不在目录」，但文案必须可操作
 *
 * 失效模型被 `withDeadModelPruning` 从**两个来源**同时剔除（`llm.listModels`
 * 与 `modelAdapters.listAllModels` 都是 pruned 代理），而 `model.list` 又把它们
 * 补回设置页（带 `dead:true`）供用户点「重新显示」⇒ 它们天然落在判据的
 * 「目录外」。issue 的两例正是这个形态。只说「不在目录」不够 ——
 * 必须告诉用户去点「重新显示」（`model.clearDead`），否则他无从下手。
 *
 * ## ⚠️ 放弃核对（返回 undefined）的三种情况
 *
 * 1. **`listModels()` 读失败**（超时 / 抛错）—— 理由见上，这是**关键**一条；
 * 2. **`listModels()` 返回空**：`createModelCatalog` 在「无已登录账号」时返回
 *    `[]`（门控隐藏整个 provider）⇒ 空目录意味着「看不到」而非「全部下架」；
 * 3. **`llm` 服务缺失**：拿不到远端目录，无从核对。
 *
 * ⚠️ **目录来源取自 `fullCatalogIds`，本函数不自己再取一遍** ——
 * 两处各写一份「哪个来源优先」的判据，就是本仓库踩过的
 * 「一文件两套同义判据必然先腐坏一套」（那次实测出内层判据在生产路径上**不可达**）。
 * 这里只负责把它的**失败**翻译成「放弃核对」（提示层错了不如不说），
 * 而两个关闭方向把同一个失败翻译成「拒绝操作」（写黑名单必须完整）。
 *
 * ⚠️ **必须带超时**：`listModels()` 在**冷缓存**下会真的发一次远端拉取
 *（`loadCatalog()`），于是「开关」这个原本纯本地的写操作多了一条网络依赖。
 * 开关**绝不能**被远端拖住 —— 用户点一下开关却转圈几十秒，比少一条提示糟得多。
 * 故核对是**尽力而为**：超时（{@link CATALOG_READ_TIMEOUT_MS}）即放弃核对。
 * ⚠️ GUI 路径上缓存通常已热（用户先看到模型列表才会去点开关），此时是纯内存读、
 * 无新增延迟；只有「脚本冷启动直接调开关」才可能等一次拉取。
 *
 * @param ctx - 取 `llm` 服务用。
 * @param pool - 读黑名单（**在 await 之后**，理由见上）。
 * @param modelAdapters - 设置页目录来源（并集的一半）。
 * @param provider - 目标 provider。
 * @returns `known` = 可核对的目录 id 集合；`undefined` = **放弃核对**（三种情况见上）。
 *          `catalog` = {@link fullCatalogIds} 的**原始并集结果**（不并黑名单）。
 *          ⚠️ 两者**不可混用**：`known` 是 `catalog.ids` **并回黑名单**后的派生值，
 *          拿它判「本次写入是否覆盖该家全量目录」**恒真**（等于「关一个模型就关掉
 *          整个供应商」）—— 那个判据只能用 `catalog.ids`，见 `model.setDisabledMany`。
 *          ⚠️ 顺带返回 `catalog` 是为了让关闭方向**不必再取一次目录**
 *          （`fullCatalogIds` 冷缓存下真的会发远端拉取，多调一次就多一条网络依赖）。
 */
async function readableCatalogIds(
  ctx: Context,
  pool: AccountPool,
  modelAdapters: Readonly<Record<string, ModelCatalogSource>> | undefined,
  provider: string,
): Promise<{ known: ReadonlySet<string> | undefined; catalog: FullCatalogResult }> {
  const catalog = await fullCatalogIds(ctx, modelAdapters, provider)
  // ⚠️⚠️ **目录不可用 ⇒ 整体放弃核对**（判 `complete`，它同时覆盖
  // 「远端读失败」「远端读到但为空」「**适配器自报未就绪**（`notReady`）」三种形态
  // —— 见该字段的长注释）。第三种是 Task 7 引入的（聚合的 `listModels` 不再同步
  // 等上游 ⇒ 冷帧只有 `auto`）：那时并集是残缺的，拿它核对会**大面积误报**
  // 「该模型可能已被上游下架」。
  // 不得退化成「只用 listAllModels 兜底表」：那会退回第一版的大面积误报。
  // 提示层错了不如不说。
  if (!catalog.complete) return { known: undefined, catalog }
  const known = new Set(catalog.ids)
  // ⚠️ 并回「被关着」的 id —— **必须在 await 之后读**（理由见函数头）。
  // ⚠️ `fullCatalogIds` 的并集**已含**适配器目录里那些被关闭的 id，
  // 但**不含**「既不在适配器目录、也不在远端目录」的历史死键（那些只存在于
  // 黑名单里）。它们必须并回来：打开方向正是清理它们的唯一路径。
  for (const [id, disabled] of Object.entries(pool.listDisabledModels(provider))) {
    if (disabled === true) known.add(id)
  }
  return { known, catalog }
}

/**
 * 为「静默空操作」生成 warnings（纯函数，判据与取舍见 {@link readableCatalogIds}）。
 *
 * @param known - 可核对的目录 id 集合（**已含**黑名单里的 id）；`undefined` = 放弃核对。
 * @param provider - 目标 provider（查 dead 表给可操作指引）。
 * @param ids - 本次操作的模型 id（已去重）。
 * @param disabled - 目标状态：true = 关闭，false = 打开。
 * @returns 警告文案（无警告时为空数组）。
 */
function catalogWarnings(
  known: ReadonlySet<string> | undefined,
  provider: string,
  ids: readonly string[],
  disabled: boolean,
): string[] {
  if (known === undefined) return []
  const missing = ids.filter((id) => !known.has(id))
  if (missing.length === 0) return []

  const dead = deadModelIdsFor(provider)
  /** 失效模型的正确动作是「重新显示」，必须给出这条可操作指引。 */
  const hint = (id: string): string => dead.has(id)
    ? '（已被判为失效，可在模型列表里点「重新显示」恢复）'
    : '（该模型可能已被上游下架）'

  return missing.map((id) => disabled
    // 关闭方向：写入生效了，但它本来也不在可选列表里，故不影响实际可选集合。
    ? `${id} 不在当前模型目录，本次关闭不影响可选列表${hint(id)}。`
    // 打开方向：黑名单里没有它（有的话已被 `readableCatalogIds` 并回 `known`）
    // ⇒ 本次既没写也没删，是纯空操作。
    : `${id} 不在当前模型目录，且黑名单里没有它 —— 本次没有产生任何变更${hint(id)}。`)
}

/** 注册 Jet Hub 管理 API 端点。使用 ctx.connection.fetch.register() 注册 HTTP POST 端点。 */
function registerJetHubEndpoints(
  ctx: Context,
  pool: AccountPool,
  auths: JetHubAuths,
  modelAdapters?: Readonly<Record<string, ModelCatalogSource>>,
  buddyGuard?: BuddyGuardHandle,
): void {
  // ⚠️ 解构一次，函数体其余部分**逐字不动** —— 这样本次改动的 diff 面最小，
  //    评审能一眼看出「只是换了个入口」。
  //
  // ⚠️ **`qodercn` 必须重命名绑定**：`JetHubAuths` 的键是 provider id
  //   （`qodercn`），而函数体内部一直用变量名 `qoderCn`。用 `qodercn: qoderCn`
  //   把 id 键绑到本地名，**函数体一个字都不用改**。
  //   ⚠️ 若写成 `qoderCn`（键=变量名）会**编译失败**（接口没有该键）——
  //   那正是我们要的：键必须是 id，否则 `authOf(auths, provider)` 查不到中国版。
  const {
    codearts, buddy, workbuddy, lobsterai, qoder,
    qodercn: qoderCn,
    trae, cline, loomy, raccoon, minimax,
    // ⚠️ `minimaxintl` 的变量名与键同名（没有驼峰差异），故直接简写解构。
    minimaxintl,
    zcode, gemini, accio, autoclaw,
    astudio,
    // ⚠️ AutoClaw 国际版（`autoclawintl`）—— 与 `autoclaw` 是**两个实例**。
    autoclawintl,
  } = auths
  /**
   * 在飞的目录核实（single-flight 去重，键 = provider id）。
   *
   * ⚠️⚠️ **为什么需要**（2026-11-05 四审端到端 P2-1）：`withTimeout` 只
   * reject 外层 Promise、**不取消**底层请求（`listModels` 不接受 signal，
   * 见 `withTimeout` 的注释）。而 `provider.status` 会被反复调用
   *（挂载即发 + 每次 `toggleProvider` 后 + 用户点「重试」），每次都对
   * 「派生判据说已关闭」的家发一轮核实 ⇒ 上游 5s 才返回时，连发两次就有
   * **56 个在飞请求**（28 家 × 2 轮，实测：`峰值并发 = 56`、
   * `listModels 总调用 = 56 次`）。
   *
   * 后果是正反馈：请求越多越容易 429，而 429 又会产出 `remoteError`。
   *
   * ⇒ 对同一 provider 的在飞核实去重：后来者 `await` 同一个 Promise。
   * 语义等价（同一时刻的同一份目录），只是不再重复发请求。
   *
   * ⚠️ **必须完成后立即清除**（成功与失败都清）：目录是**可变**的，
   * 缓存超过一次「在飞窗口」就会让用户看到过期目录。
   * ⚠️ 作用域在 `registerJetHubEndpoints` 内（**不是模块级**）：测试会创建
   * 多个实例，模块级 Map 会让它们互相复用对方的 Promise（假绿/假红）。
   */
  const catalogVerifyInFlight = new Map<string, Promise<FullCatalogResult>>()
  /**
   * 对同一 provider 的目录核实做 single-flight（见 `catalogVerifyInFlight`）。
   *
   * ⚠️ 只在**同一时刻**去重，不跨请求复用结果 —— 这正是「在飞」而非「缓存」
   * 的含义。要缓存请另做（本仓库的目录缓存另有其事，见
   * `src/model-catalog.ts` 的 `invalidateCatalogCache`）。
   */
  const verifyCatalogOnce = (provider: string): Promise<FullCatalogResult> => {
    const existing = catalogVerifyInFlight.get(provider)
    if (existing !== undefined) return existing
    const pending = fullCatalogIds(ctx, modelAdapters, provider)
      .finally(() => { catalogVerifyInFlight.delete(provider) })
    catalogVerifyInFlight.set(provider, pending)
    return pending
  }
  /**
   * 积分能力表。
   *
   * ⚠️ **从 `auths` 现造，没有第 5 个形参**（2026-10-08 设计复审 C1，见
   * `registerJetHubRpc` 的注释）：三家（loomy / raccoon / zcode）的余额查询走
   * **本次注册持有的 auth 实例**上的方法（它们可能带注入的 `fetchImpl`），
   * 其余走自由函数。这正是 `src/index.ts` 显式传参时用的**同一批实例**，
   * 故生产行为与传参时代**逐字节等价**。
   *
   * ⚠️ 结构化类型收窄在**这里**完成（不是把 `ProviderCreditsDeps` 放宽到
   * `unknown`）：`JetHubAuths` 的字段是三个具体 auth 类，它们**天然**满足
   * `ProviderCreditsDeps` 只要求的那三个方法 —— 无需 `as`，改坏签名会被 `tsc` 抓到。
   */
  const credits: Readonly<Record<string, ProviderCredits>> = createProviderCredits({
    loomy, raccoon, zcode,
    // ⚠️ **`credits.claimAll` 走的就是这张表**（Task 4 起），故 LobsterAI 的
    //    `clientVersion` 必须在这里也接上：它是签到接口的**必填** query 参数，
    //    且要**动态**解析（带 TTL 缓存）—— 漏掉它会让签到退回产品的兜底常量，
    //    而兜底值可能已过期（那正是「集中在此避免三处各自拉取」要防的）。
    //    用惰性调用（不能先 await 成常量：缓存过期后拿到新版本这件事会失效）。
    lobsteraiClientVersion: () => lobsterai.resolveClientVersion(),
    // ⚠️ Gemini 的按账号 fetcher（Gitee issue IKLTZ2）：`credits.balances`
    // 是**用户点一下就等**的主路径，配了账号代理却不接 ⇒ 积分行恒报
    // 「配额查询网络失败」，而推理路径却正常 —— 症状割裂、极难对应。
    geminiFetchFor: (accountId) => geminiFetchForAccount(accountId),
    // ⚠️⚠️ **MiniMax 国际站的按账号 fetcher**（PR !145 审计 P0 修法）：
    // 与上面 `geminiFetchFor` **逐格同因** —— 积分行是用户点一下就等的主路径，
    // 而 `agent.minimax.io` 按出口 IP 国别分流（大陆直连恒 307 → 中国站 → 401）。
    // 不接它 ⇒ 配好代理后对话能用、**积分行与一键签到却仍失败**，
    // 症状与 issue IKMEVG 逐字相同。
    // ⚠️ 与 `src/index.ts` 的 `creditsTable` 是**两个独立调用**，必须同改
    minimaxIntlFetchFor: (accountId) => minimaxIntlFetchForAccount(accountId),
    // DevEco 余额查询使用同一按账号网络路由。
    devecoFetchFor: (accountId) => getChannelFetcher(DEVECO.id, accountId),
  })
  /**
   * **一次性奖励**能力表（Loomy 新手任务 / raccoon 登录奖励）。
   *
   * ⚠️ 与 `credits` 同法：从 `auths` 现造、**没有第 5 个形参**（理由见
   * `registerJetHubRpc` 的注释与设计复审 C1）。两家都走**实例方法**
   *（实例可能带注入的 `fetchImpl`），与 `src/index.ts` 用的是**同一批实例**。
   *
   * ⚠️ 只有 loomy 需要传实例（raccoon 也传，因为它的领取/状态在实例上）。
   */
  const onboarding: Readonly<Record<string, ProviderOnboarding>> = createProviderOnboarding({
    loomy,
    raccoon,
  })
  /**
   * 传给各家 credits 实现的调用上下文。
   *
   * ⚠️ 与 Task 5/8 的 `ProviderCallContext` **同形但不同源**：本函数在
   * `registerJetHubEndpoints` 的闭包里，持有的是**本次注册的** ctx / pool，
   * 而全局注册表那条路要等 `index.ts` 装配。两者的字段含义一致
   *（凭据解析 / 日志 / 账号池），故实现侧只需一个形状。
   */
  const callContext: ProviderCallContext = {
    resolveCredential: (refName) => ctx.credentials.resolve(credentialRef(refName)),
    warn: (message) => ctx.logger?.warn?.(message),
    accountPool: pool,
    /**
     * 刷新**轮换**出的凭据写回（2026-10-27 Gitee PR #153 审计 P0）。
     *
     * ⚠️ 与 `resolveCredential` **同一个 ref 约定**（都经 `credentialRef(...)` 归一）
     * —— 实现侧传的是 `entry.credentialRef`，正是 `collectClaimResults` 里
     * `deps.resolve(credentialRef(entry.credentialRef))` 用的那一个，
     * 两条腿必须看到**同一份**凭据。
     *
     * ⚠️ 与既有续期腿 `autoclaw-auth.ts` 的 `credentials.set(ref, …)` **同源**
     * —— 那是本仓库唯一被验证过的凭据回写路径，不要再写第二套。
     */
    persistCredential: async (refName, value) => {
      await ctx.credentials.set(credentialRef(refName), value)
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const connection = (ctx as any).connection ?? ctx.get('connection')
  if (!connection || typeof connection.fetch?.register !== 'function') {
    ctx.logger.warn('[jet-hub] connection.fetch not available, RPC endpoints not registered')
    return
  }

  /**
   * Qoder **同协议族**成员：国际版与中国版共用同一组 RPC 实现，只换 `product`
   * 与 `auth` 实例。
   *
   * 为什么用注册表而不是给每个 provider 各加一条 `|| provider === X.id`：
   * 本文件里 Qoder 相关分支有**四处**（登录 / 单账号续期 / 余额 / 领取）。
   * 平行 case 的数量与「漏接一处」的概率同向增长 —— 本插件在 `workbuddy` 上
   * 就真漏过一次（`account.refresh` 端点对它一直报 `Unknown provider`）。
   * 注册表把「同族」这件事表达成数据结构，加第 N 个同族产品只改这一处。
   */
  interface QoderFamilyMember {
    readonly product: QoderProduct
    readonly auth: QoderAuth
  }
  const qoderFamily: readonly QoderFamilyMember[] = [
    { product: QODER, auth: qoder },
    { product: QODER_CN, auth: qoderCn },
  ]
  /** 该 provider 是否属于 Qoder 同族（国际版或中国版）。 */
  const isQoderFamily = (provider: string): boolean =>
    qoderFamily.some((member) => member.product.id === provider)
  /**
   * 取同族成员；不存在时抛错。
   *
   * ⚠️ 调用方**必须**先用 `isQoderFamily()` 判定。这里抛错而不是返回
   * `undefined`，是为了让分支内部不必写 `!` 或 `as` —— 那两类断言会在
   * 将来有人把判定改成别的条件时静默失效。
   */
  const requireQoderFamily = (provider: string): QoderFamilyMember => {
    const member = qoderFamily.find((item) => item.product.id === provider)
    if (member === undefined) throw new Error(`Unknown Qoder family provider: ${provider}`)
    return member
  }

  /**
   * MiniMax Code **同族**成员：中国版与国际版共用同一组 RPC 实现，只换
   * `product` 与 `auth` 实例。
   *
   * ⚠️ 与 `qoderFamily` **同因**（见上方注释）：本文件里 MiniMax 相关分支有
   * 三处（`account.create` / 逐家积分表 / 逐家续期表），平行 case 越多、
   * 「漏接一处」的概率越高。收成一个表，加第三个站点只改这一处。
   *
   * ⚠️ **为什么不是「一个 provider 加一个站点参数」**：两站账号不互通，
   * 且**凭据 ref 前缀与 API 主机都不同** ⇒ 是两个 provider（理由见
   * `src/minimax-product.ts` 文件头的双站点对照表）。
   */
  interface MinimaxFamilyMember {
    readonly product: MinimaxProduct
    readonly auth: MinimaxAuth
  }
  const minimaxFamily: readonly MinimaxFamilyMember[] = [
    { product: MINIMAX, auth: minimax },
    { product: MINIMAX_INTL, auth: minimaxintl },
  ]
  /** 取同族成员；不存在时抛错（调用方须先判定，理由同 `requireQoderFamily`）。 */
  const requireMinimaxFamily = (provider: string): MinimaxFamilyMember => {
    const member = minimaxFamily.find((item) => item.product.id === provider)
    if (member === undefined) throw new Error(`Unknown MiniMax family provider: ${provider}`)
    return member
  }

  /**
   * **真正支持按需续期**的 provider 集合（有 refresh 端点的）。
   *
   * ⚠️ 这是「跳过」与「报错」的分界线，两者的区别是**本质的**：
   * - **不在**本集合里（loomy / zcode / opencode）＝ 该渠道**设计上**没有续期能力，
   *   自愈应当**静默跳过**（不发请求、不记日志）—— 它不是失败，是「无需处理」。
   * - 在集合里但查表失败/续期抛错 ＝ 真失败，必须记 warn。
   *
   * ⚠️ **不能用 `throw` 来表达「不支持」**（对抗审计实测到的真实缺陷）：
   * heal 的 catch 会把异常记成 `自愈续期失败：loomy 不支持…`
   * —— 一条**每次刷新面板都会重复**的误导性告警（loomy 的池内 `expiresAt` 是
   * 本地按 14 天推算的固定值、14 天后必然过期 ⇒ 确定可达），
   * 而它其实什么都没失败。AGENTS.md 已记「重复同一行会把有用信息埋掉」。
   *
   * - loomy / zcode：没有 refresh 端点，其 `refreshAccountCredential` 做的是
   *   **有效性探测**，拿来当续期用只会白发请求；
   * - opencode：匿名通道，无凭据可续（且它**不在** `JetHubAuths` 里）。
   *
   * ⚠️ 本集合的**成员关系**必须与 `JetHubAuths` 的键一致，**只去掉设计上不该
   * 自愈的那些家** —— 口径见 `credits-balance-self-heal.spec.ts` 的
   * `SELF_HEAL_EXEMPT`（反向守卫：`JetHubAuths` 的每个键都必须在集合或豁免表里，
   * 漏登记即点名变红）。当前豁免分三类：
   * ① 没有 refresh 端点的（loomy / zcode 等）；
   * ② 静态 Key / 浏览器 Cookie 型、没有「快过期」概念的（monkeycode 两站 /
   *    qiniu / baizhi / today 两站 / agnescode 两站 / qurwork / modelscope）；
   * ③ 有真实续期端点且余额查询启用的 provider（含 DevEco）：积分入口会调用其续期链，
   *    不应因之前 balance:false 时的豁免理由继续排除。
   * 合并 2026-10-08 的 provider 抽象重构后用 {@link authOf} 查表，
   * 故这里只是**能力判据**（该不该尝试自愈），不是分派表本身。
   *
   * ⚠️⚠️ **这个「只去掉两家」的方向此前没有守卫**（2026-10-12 复审实测）：
   * `credits-balance-self-heal.spec.ts` 原先只锁「本集合 ⊆ `JetHubAuths` 的键」
   * （挡住假 id），**反向没有** —— 于是新 provider 进了 `JetHubAuths` 却忘了
   * 登记到这里时**全绿**，而它的过期账号**永不自愈**（issue IKKHL5 的形态：
   * 积分行报「未登录」而上游其实只需一次 refresh）。现该文件已补上反向用例
   * （逐键点名 + 显式豁免表），新增 provider 漏登记会**点名变红**。
   */
  const SELF_HEAL_REFRESHABLE_PROVIDERS: ReadonlySet<string> = new Set([
    'codearts',
    'buddy',
    'workbuddy',
    LOBSTERAI.id,
    QODER.id,
    QODER_CN.id,
    TRAE.id,
    CLINE.id,
    RACCOON.id,
    MINIMAX.id,
    // ⚠️ minimaxintl（MiniMax Code 国际版，2026-10-15）：与 `minimax` 共用同一个
    //    auth 类，**有**真实 refresh 端点（`/oauth2/token` 的 refresh_token 授权）
    //    ⇒ 不属 loomy / zcode 那类「设计上没有 refresh 端点」的豁免。
    //    漏登记的后果与 issue IKKHL5 逐字相同：积分行报「未登录」而上游其实
    //    只需一次 refresh，且**日志零字**。
    MINIMAX_INTL.id,
    QWENWORK.id,
    QWENWORKINTL.id,
    GEMINI.id,
    // DevEco access token 由长期 JWT 续期；其余额能力已启用，必须参与积分前自愈。
    DEVECO.id,
    // ⚠️ officeace（2026-10-13 审计补）：STS 寿命**约 2 小时**，正落在
    // 「睡眠/挂起恢复后到定时器补触发那一轮之间」这个窗口内 ⇒ 漏登记的症状
    // 与 issue IKKHL5 逐字相同（卡片红「已过期」+ 积分行 HTTP 401 + 窗口内
    // 无手动自救），且**日志零字**。
    // 同款陷阱已发生过一次（accio），见 `docs/agent-notes/providers-accio.md`
    // 的「接线陷阱（新 provider 通用）」。⚠️ 它有真实 refresh 端点
    // （`officeace-auth.ts` 的 `doRefreshCredential` 打华为 STS），故不属于豁免。
    OFFICEACE.id,
    // ⚠️ accio **有** refresh 端点（`accio-auth.ts` 的 `refreshCredential`）且
    // 池内 `expiresAt` 确实会被写 ⇒ 不属 loomy / zcode 那类豁免。
    // 漏登记的后果是「凭据明明能续，面板却报未登录」（2026-10-12 复审发现）。
    ACCIO.id,
    // ⚠️ astudio（讯飞 AstronStudio，2026-10-16）**有**可用的续期链，故不属于
    // loomy / zcode 那类「设计上没有 refresh 端点」的显式豁免：
    // · 触发点唯一 = 上游 MAAS 返回 **HTTP 401**（fact 401：客户端的
    //   `refreshAstronSessionCredentialAfterUnauthorized` 也仅挂这一点）；流内
    //   1002/1005 与 502 model_not_found / no_valid_authorization **不得**挂自愈，
    //   否则对确定性失败白刷。
    // · `AstudioAuth.refreshAccountCredential` 内部幂等重跑纯读端点
    //   `GET /xingchen-studio/bot/models/configs`（api_key 不轮换，fact 399），
    //   只重取一次、并发去重，且**绝不回写**客户端的 astron-session.json。
    // · 会话真失效 = HTTP 200 + code=80000 ⇒ 走 `AstudioRefreshTokenExpiredError`
    //   一次性终态「需人工重新登录」，不进重试循环。
    // 漏登记的后果与 accio 同款：凭据其实只需一次重取，面板却永报「未登录」。
    ASTUDIO.id,
    // ⚠️ 腾讯 Marvis（2026-11-09）：**有**真实 refresh 端点
    //    （`POST /marvis_client_login/marvis_refresh_token`，body 的
    //    `loginType` 恒 Marvis 这个字面量、不是 QC/WX 码）⇒ 不属
    //    「设计上没有 refresh 端点」的那类豁免。
    //    ⚠️ 本注释**不得**出现带单引号的 Marvis 字面量 —— 对应的守卫会扫
    //    Set 体里的单引号字符串，注释里的引号会被当成一个 Set 成员（实测踩过）。
    //    ⚠️ 上游的 access_token **不变**、只重置有效期 ⇒ 续期必须把新的
    //    `expires_at` 写回池（否则调度器永不武装）。
    MARVIS.id,
    AUTOCLAW.id,
    // ⚠️ autoclawintl（AutoClaw 国际版，2026-10-20）：与 `autoclaw` 共用同一个
    //    auth 类，**有**真实 refresh 端点（`/userapi/v1/refresh`，实测国际站
    //    续期成功）⇒ 不属 loomy / zcode 那类「设计上没有 refresh 端点」的豁免。
    //    漏登记的后果与 issue IKKHL5 逐字相同：积分行报「未登录」而上游其实
    //    只需一次 refresh，且**日志零字**。
    AUTOCLAW_INTL.id,
    // ⚠️⚠️ codely（Unity，2026-10-22 A6 接线）：**有**真实 refresh 端点
    //    `POST /auth/refresh {refresh_token}`（实测 200，且 `refresh_token` **不轮换**）
    //    ⇒ 不属 loomy / zcode 那类「设计上没有 refresh 端点」的豁免。
    //    凭据形态：`access_token` 是 JWT（实测寿命约 365 天）+ `refresh_token`，
    //    与各家同形 ⇒ 过期后靠本表自愈，而不是用户手动重登。
    //    ⚠️ 漏登记的后果与 issue IKKHL5 逐字相同：积分行报「未登录」而上游其实
    //    只需一次 refresh，且**日志零字**。
    //    ⚠️ 它之前不在本表里的**真正**原因不是「不需要」，而是「`CodelyAuth` 当时连
    //    契约都没对上（`refreshAll` 是 2 参）」—— 见 A5 的修。
    CODERLY.id,
    // ⚠️ 超级麦吉（Magicrew，2026-10-29）：`mgw_` api_key 寿命 **2 小时**，
    //    正落在「睡眠/挂起恢复后到定时器补触发那一轮之间」这个窗口内。
    //    漏登记的后果与 issue IKKHL5 逐字相同：积分行报「未登录」而上游其实
    //    只需一次 refresh（本家有 `PUT /api/v1/model-gateway/tokens` 端点），且**日志零字**。
    //    ⚠️ 与 `JetHubAuths.magicrew` 必须**同时**到位（`credits-balance-self-heal.spec.ts`
    //    有正反两条守卫，只做一个会红另一条）。
    'magicrew',
    // ⚠️ MagiCrew 国际版（`magicrewintl`，2026-11-01）：与国内站**同一份实现、
    //    同一个 2 小时 `mgw_` api_key 寿命、同一个 refresh 端点**
    //    ⇒ 必须与 `JetHubAuths.magicrewintl` **同时**到位。
    //    漏登记的症状与国内站逐字相同：积分行报「未登录」而上游其实只需一次
    //    refresh，且**日志零字**（issue IKKHL5 的形态）。
    'magicrewintl',
    // Today（国内版 / 国际版）不进自愈集合（PR #185 审结补正）：
    // 浏览器 session cookie 凭据无 OAuth refresh 端点，短寿命 API JWT 仅在请求期
    // 内存按需换取，refreshAccountCredential 只做零网络的对账，不发 HTTP 亦不写池。
    // 与 doubao / agnescode 同型：余额能读不等于凭据能续 ⇒ 显式豁免于
    // credits-balance-self-heal.spec.ts。
    // ⚠️ **本 fork 独有**（modelscope，2026-10-17 改判）**仍刻意不在本表里**：
    //    ⚠️ 原注释写「它是 `balance: false`（魔搭没有额度 API）⇒ 积分端点压根不会
    //    为它走这条链」——**那条已被证伪**：魔搭**有**魔粒余额端点
    //    （`/openapi/v1/magicubes/balance`，带 API Key 返 200，实测随消耗下降），
    //    `balance` 已改为 `true` ⇒ **积分端点现在确实会为它触发**。
    //    ⇒ 仍豁免的依据只剩一条，且比 loomy / zcode 更根本：它的凭据是**长期有效的
    //    静态 API Key**（`expires_at` 可选、实测默认不过期）⇒ 没有「快过期」，
    //    自愈链对它无事可做；`refreshAccountCredential` 只做本地有效性对账、
    //    不发网络请求，调它等于白跑一趟。
    //    ⚠️ **「余额能读」与「凭据能续」是两件事** —— 正因为余额现在能读了，
    //    才更需要显式留下这条豁免，否则后人会当成「忘了登记」而补进去。
    //    显式豁免登记在 `credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT`。
    // ⚠️ **qiniu（七牛云，2026-10-29）同样刻意不在本表里**，理由是 modelscope 那条
    //    的**加强版**：七牛云的凭据本身就是长期有效的静态 API Key（官方明示
    //    `sk-` 开头、无过期语义、无 refresh 端点），且 `credits.balance: false`
    //    （**没有余额端点** ⇒ 积分端点压根不会为它走自愈链）⇒ 两层独立理由都指向
    //    「无事可做」。它的 `refreshAccountCredential` 只做本地有效期对账、不发
    //    网络请求，调它等于白跑一趟。
    //    ⚠️ 显式豁免登记在 `credits-balance-self-heal.spec.ts` 的 `SELF_HEAL_EXEMPT`
    //    —— 那张表是**反向守卫**（JetHubAuths 每个键都必须在自愈表或豁免表里），
    //    漏登记会红。
    // ⚠️ **豆包（doubao）不进本表的理由**（2026-11-04 由守卫点名后核实）：
    //    它的凭据是**浏览器 cookie 串**（`sessionid` 等），上游**没有** refresh
    //    端点，续期的唯一方式是人工重扫码 ⇒ 自愈链对它无事可做。
    //    与 loomy / zcode / modelscope / qiniu 同属「设计上没有 refresh 端点」，
    //    故显式豁免登记在 `credits-balance-self-heal.spec.ts` 的
    //    `NO_REFRESH_ENDPOINT`（那里是**反向守卫**，漏登记会红）。
  ])

  /**
   * 自愈的**在飞去重**表（key = 账号 id）—— 同一账号的并发自愈共享同一次续期。
   *
   * ⚠️ **必须有**（对抗审计实测证实的真实缺陷）：本端点是**用户可反复触发**的
   * （客户端 `plugin-src/client/jet-hub.js` 的 `loadCredits` 有四个调用点：
   * 面板挂载、签到成功后、领取成功后、「刷新积分」按钮，且**没有重入闸门** ——
   * 对比 `claimCredits` 的 `claimInFlightRef`；按钮的 `disabled: creditsLoading`
   * 是异步 state，连点两次即并发）。宿主还有第二条独立入口：用量徽标每 60 秒
   * 轮询 `usageBadge.read` → 同一个 `handleMethod('credits.balances')`。
   *
   * 而**续期会轮换 refresh_token**（`AGENTS.md` 记过 codearts 那次「三条续期入口
   * 并发消费同一份 refresh_token，1 个成功、其余 invalid_grant」的事故），
   * 并发自愈存在「后写的把先写的新 token 覆盖成已失效旧 token」的风险。
   *
   * ⚠️ 本表只防**进程内、本入口**的并发。跨入口（定时器 `refreshAll`、按需续期）
   * 与跨进程的互斥由各家自己兜（codearts / gemini 有 per-ref `SerialQueue`，
   * 其余几家是既有状态，非本次引入）。
   */
  const balanceHealInFlight = new Map<string, Promise<void>>()

  /**
   * 自愈的续期分派：**复用 `account.refresh` 同一处查表**（{@link authOf}）。
   *
   * ⚠️ 2026-10-10（issue IKKHL5 合并 master）：本函数原先自己持一张
   * `provider → auth 实例` 的 switch。合并时发现 master 的 provider 抽象重构
   *（Task 2）已把 `account.refresh` 的那张 switch 收成 `authOf(auths, provider)`
   * ——**正是本函数当初想要的「分派只能有一份」**。故这里改为直接调它，
   * 而不是留两份平行实现（留两份就是本函数注释开头警告的那个缺陷本身）。
   *
   * ⚠️ 仍然**不含 `enabled` 判据**（AGENTS.md 铁律）：停用只影响自动选号。
   */
  const refreshAccountByProvider = async (
    provider: string,
    credentialRefName: string,
    accountId: string,
  ): Promise<void> => {
    const auth = authOf(auths, provider)
    // ⚠️ 抛错还是跳过由**调用方**决定：自愈侧先用
    // {@link SELF_HEAL_REFRESHABLE_PROVIDERS} 过滤，故走到这里为空说明
    // 「本以为是可续期的，实际没注册」—— 那是真异常，必须留痕。
    if (auth === undefined) throw new Error(`Unknown provider: ${provider}`)
    await auth.refreshAccountCredential(credentialRefName, pool, accountId)
  }

  /**
   * 积分查询前的**按需自愈**（Gitee issue IKKHL5 建议 C）。
   *
   * ## 缺陷
   *
   * 系统睡眠/挂起数小时后恢复，**宿主进程全程没退出**，于是
   * `state.json` 里的 `expiresAt`（= 上次续期时刻 + 令牌寿命）落在过去，
   * 而客户端判据只有一次本地比较（`plugin-src/client/jet-hub.js` 的
   * `account.expiresAt <= Date.now()`）⇒ 卡片显示红色「已过期 · 自动续期」；
   * `credits.balances` 又只 resolve 凭据后直连上游、**全程不续期**
   * ⇒ 积分行报「账户信息查询失败：HTTP 401」。该窗口内**没有任何手动
   * 自救手段**（「重测」的 refresh 是刻意 no-op）。
   *
   * ## 为什么这一层是对症的（而不是 issue 建议的 A：墙钟跳变检测）
   *
   * 实测（`NtSuspendProcess` 真实挂起 8 秒 = 等比 4 小时）：libuv 定时器基于
   * **单调时钟**，睡眠时长 > interval 时**恢复瞬间就补触发**一轮；所以
   * 「睡几小时」并不需要墙钟检测来抢救。真正的缺口是**恢复后的第一轮要等
   * 最多一个 interval**，而短寿命 provider（minimax 1h / codearts 2h /
   * raccoon 3h）在这个窗口里必然显示「已过期」。
   *
   * 本函数让**积分查询这个用户主动发起的动作**自带续期：不必等定时器，
   * 一次刷新面板就同时消灭「已过期」显示与 401。
   */
  const healExpiredAccountBeforeBalance = async (
    entry: ProviderAccountEntry,
    /** 「现在」的注入点（只供测试；见 {@link healExpiredAccounts} 的说明）。 */
    now: () => number = Date.now,
  ): Promise<void> => {
    // ⚠️ 判据与客户端**逐字一致**（同一个表达式），否则会出现「面板说没过期、
    // 这里却发续期请求」或反之的无谓请求。
    //
    // ⚠️ **`typeof` 检查不是冗余**（对抗审计实测的测试盲区）：`expiresAt` 可从
    // **用户可编辑的备份文件**导入，而 `sanitizeAccounts` **不过滤**该字段。
    // 池里若是数字字符串 `'1791559805000'`：保留 `typeof` → 不续期
    // （与客户端判据一致）；删掉 `typeof` 则被 JS 强制转换判为过期 →
    // 宿主与 UI **行为分叉**。
    const expired = typeof entry.expiresAt === 'number'
      && entry.expiresAt > 0
      && entry.expiresAt <= now()
    // ⚠️ **不判 `entry.refreshable`**（issue IKKHL5 建议 C 的原文写的是
    // 「已过期且 refreshable」）：那个布尔是**凭据材料的镜像**、可能被误标，
    // 而本插件已有一条铁律——误标过一次就永不自愈（见 AGENTS.md「账号池的
    // refreshable 只是凭据材料的镜像」）。各家 `refreshAccountCredential`
    // 内部自己按凭据材料判断能否续期（缺 refresh_token 时抛「请重新登录」），
    // 由它给出真终态；这里不预判。
    if (!expired) return
    // ⚠️ **设计上没有续期能力的渠道静默跳过**（不抛错、不记日志）：
    // 用异常表达「跳过」会让每次刷新面板都留下一条误导性告警（loomy 的池内
    // `expiresAt` 是本地按 14 天推算的固定值，14 天后必然过期 ⇒ 确定可达）。
    // 详见 {@link SELF_HEAL_REFRESHABLE_PROVIDERS}。
    if (!SELF_HEAL_REFRESHABLE_PROVIDERS.has(entry.provider)) return

    // ⚠️ **在飞去重**：同一账号的并发自愈共享同一次续期请求。
    // 积分端点与领取端点都会被用户反复触发（连点「刷新积分」/「一键领取」、
    // 徽标每 60 秒轮询走同一条 `handleMethod`），而续期**会轮换 refresh_token**，
    // 并发会让「后写的把先写的新 token 覆盖成已失效的旧 token」。
    // 详见 {@link balanceHealInFlight}。
    const existing = balanceHealInFlight.get(entry.id)
    if (existing !== undefined) {
      await existing
      return
    }

    const task = (async (): Promise<void> => {
      try {
        await refreshAccountByProvider(entry.provider, entry.credentialRef, entry.id)
      } catch (error) {
        // ⚠️ **绝不上抛**：续期失败不是「余额/领取失败」——凭据本来就已过期，
        // 直连上游必然 401，让整条积分行报「续期失败：…」反而比原来的
        // 「账户信息查询失败：HTTP 401」更难懂。照常往下走、由上游给出真原因。
        // ⚠️ 文案**刻意不写「余额」**：本函数已同时服务 `credits.balances`
        // 与 `credits.claimAll` 两个端点，「照常查余额」在领取路径上是错的。
        ctx.logger?.warn?.(
          `[jet-hub] 积分操作前的自愈续期失败（账号 ${entry.id}，照常继续）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })()

    balanceHealInFlight.set(entry.id, task)
    try {
      // ⚠️ **必须 `await`**：本函数的存在意义就是「**先续期、再查余额**」——
      // 不 await 就等于没修（对抗审计实测：改成 `void task` 后 12 条测试全绿，
      // 说明该顺序语义原先没有任何守护；现已由
      // `credits-balance-self-heal.spec.ts` 的「顺序」用例锁住）。
      await task
    } finally {
      // ⚠️ 必须在 `finally` 里删除：续期失败时也要放行下一次自愈，
      // 否则一次失败会把该账号的自愈**永久焊死**（与 `SerialQueue` 的
      // 「失败也必须放行下一个」同一条教训）。
      // ⚠️ 只删自己这一条：并发时后来者读到的是同一个 task，删掉的也应是它
      //（用值比较而不是无条件 delete，避免把「后来者刚建的新 task」误删）。
      if (balanceHealInFlight.get(entry.id) === task) {
        balanceHealInFlight.delete(entry.id)
      }
    }
  }

  /**
   * 自愈的**整轮预算**（毫秒）。
   *
   * ⚠️ **必须有**（对抗审计实测的真实缺陷）：本自愈是**逐账号顺序 await，
   * 每个账号一个真实 HTTP 续期**，而各家 `AbortSignal.timeout` 是
   * 20~60 秒（codearts / buddy / raccoon 60s，lobsterai / qoder / trae /
   * cline / minimax 30s，gemini 20s）。池里 39 个账号全过期且全部超时时，
   * 最坏 **39 × 60s ≈ 39 分钟**，而这发生在**用户点一下就等**的
   * `credits.balances` / `credits.claimAll` 入口上（徽标还会每 60 秒轮询
   * 走同一个 `handleMethod`）。
   *
   * 原有的 `DEFAULT_ROUND_BUDGET_MS`（30 分钟）**管不到这里** —— 它只在
   * `collectClaimResults` 的成长任务路径（`afterClaim`）里被消费。
   * 若不设闸门，症状会从「积分行报 HTTP 401」**恶化成「整个端点超时、
   * 余额与领取结果一起丢」** —— 比原缺陷更糟。
   *
   * ⚠️ 语义与 `collectClaimResults` 的 `roundBudgetMs` 保持一致：
   * 到点后**停止继续自愈、但不失败**（余下账号留给下一轮/定时器），
   * 因为「没来得及续期」远好于「整个端点拿不到任何结果」。
   */
  const SELF_HEAL_ROUND_BUDGET_MS = 60_000

  /**
   * 逐账号**顺序**执行自愈（供 `credits.balances` 与 `credits.claimAll` 共用）。
   *
   * ⚠️ **必须串行、不得改 `Promise.all`**（对抗审计实测的测试盲区：改成并行后
   * 测试全绿，而「顺序执行避免并发触发风控」是本端点的既有约定，见
   * `collectCreditBalances` 的注释；并发续期还有轮换 token 的覆盖风险）。
   * 由 `credits-balance-self-heal.spec.ts` 的**双账号**顺序用例锁住
   *（单账号时串行与并行不可区分 —— 那正是它当初漏掉的原因）。
   *
   * ⚠️ **受 {@link SELF_HEAL_ROUND_BUDGET_MS} 约束**：到点即停，余下账号
   * 交给下一轮（见该常量的说明 —— 不能让自愈把端点本身拖超时）。
   * ⚠️ 预算判据在**每个账号之前**检查：已经开始的续期不打断
   *（它有自己的 20~60 秒超时兜底），故实际耗时上界是
   * `预算 + 单个续期超时`，而不是「预算 + N × 超时」。
   */
  const healExpiredAccounts = async (
    accounts: readonly ProviderAccountEntry[],
    /**
     * 「现在」的注入点。⚠️ **只供测试**注入确定时刻 ——
     * 生产不传即用 `Date.now()`。
     *
     * 存在的理由（对抗审计实测的高危点）：`<=` 边界用例原先在自己体内取
     * `const now = Date.now()`，而 heal 内部**再调一次** `Date.now()`，
     * 两者跨毫秒才检出 ⇒ 实测单文件 20 次只有 **10 次**变红（50%），
     * 全量 CI 下 **0 检出**。注入 now 后边界判定变得确定。
     */
    now: () => number = Date.now,
  ): Promise<void> => {
    const deadlineAt = now() + SELF_HEAL_ROUND_BUDGET_MS
    for (const entry of accounts) {
      // ⚠️ 到点即停、**不失败**：已开始的续期不打断（见函数注释）。
      if (now() >= deadlineAt) {
        ctx.logger?.warn?.(
          `[jet-hub] 自愈续期已达整轮预算（${SELF_HEAL_ROUND_BUDGET_MS}ms），`
          + `本轮停止继续续期（余下账号交给下一轮/定时器）`,
        )
        return
      }
      await healExpiredAccountBeforeBalance(entry, now)
    }
  }

  /**
   * Loomy 短信登录的中间状态（账号 id → { phone, msgid }）。
   *
   * 为什么放内存而不是凭据存储：msgid 是**一次性的中间态**（5 分钟有效），
   * 登录完成后即无意义；写进 `ctx.credentials` 会污染凭据命名空间，
   * 且它不含任何秘密（不能用于认证）。
   */
  const pendingSmsMsgid = new Map<string, { phone: string; msgid: string }>()

  /**
   * OfficeAce 登录的中间状态（账号 id → `{ state, codeVerifier, dpopPrivateJwk }`）。
   *
   * 华为云 OAuth 需要三件东西跨「发起登录」与「轮询取码」两次 RPC 保持：
   * - `state`：云侧签发的一次性状态（**必须**来自 `POST /v1/claw/auth/state`，
   *   自制 state 会在轮询时 404 —— 实测踩过）；
   * - `codeVerifier`：PKCE 原文（换 token 时用）；
   * - `dpopPrivateJwk`：DPoP 的 ES256 私钥（换 token 时签名，且**刷新要复用**）。
   *
   * ⚠️ 放内存而不落盘：`state` 与 `code` 都是**分钟级一次性**凭据，登录完成即无意义；
   *    落盘只会留下无用的秘密副本。真正需要持久化的凭据在 `persistLogin` 之后
   *    由 **DSH 凭据库**接管（按 `credentialRef` 索引，见 `officeace-auth.ts`）。
   *
   * ⚠️ `credentialRef` **必须跟着走**：登录完成时按它把凭据写进**这一个账号**
   *    的槽位。缺了它，新凭据就落到公共 `session.json` 覆盖了别人（2026-10-13）。
   */
  type PendingOfficeAceState = {
    state: string
    codeVerifier: string
    dpopPrivateJwk: import('./officeace-auth.js').DpopPrivateJwk
    credentialRef: string
    /**
     * 本次登录的**发起时刻**（Gitee issue IKM741 修法，2026-10-16）。
     *
     * 用途：判定一份中间态是否已经**远超登录窗口**（见 {@link OFFICEACE_PENDING_TTL_MS}），
     * 从而把「用户中途关掉授权页」的残留占位条目收口。**只用于判定过期**，
     * 不参与任何凭据/状态判定。
     */
    at: number
    /**
     * ⚠️⚠️ **「落库进行中」的显式标记**（2026-10-17 红队 P2 + P4 两轮打穿后新增）。
     *
     * 为 `true` 时 {@link isAbandonedOfficeAceLogin} **无条件**返回 `false`
     * ⇒ 并发的 `account.list` **不可能**把这次登录判成「已中止」而删号。
     *
     * ## 为什么必须是**显式状态**而不是时间判据
     *
     * 判据演化史（每一步都由可复现探针推动，登记在 `isAbandonedOfficeAceLogin`）：
     * - 初版：落库**前**就删 pending ⇒ **P2**（落库中任何 `account.list` 都删号，不需要 TTL 到期）；
     * - 二版：把删挪到落库**后** ⇒ **P4**（落库**耗时 > TTL** 时仍判「已中止」⇒ 同样删号）；
     * - 三版（本字段）：在途 = **离散状态**，与任何时间判据无关。
     *
     * ⚠️ 别退回「靠 `login.poll` 刷新 `at`」那种近似（我试过、红队当场证伪）：
     *    只要 `account.list` 落在两次轮询之间且 `at` 恰好过期，误判照旧。
     *    「在途」这件事**只有落库代码自己知道**，所以标记也必须由它来打。
     */
    settling?: boolean
  }

  const pendingOfficeAceState = new Map<string, PendingOfficeAceState>()

  /**
   * **手动回调链接**的在途表：占位账号 id → 本轮的提交入口。
   *
   * ## 为什么需要它
   *
   * 两家 provider 的 OAuth 回调都被定向到宿主本机
   * （codearts `http://127.0.0.1:<port>/oauth/callback?code=…`、
   * trae `http://127.0.0.1:<port>/authorize?refreshToken=…`）。用户在
   * **另一台设备**（常见：手机）上完成登录时，那个浏览器打不开宿主的
   * `127.0.0.1` ⇒ 跳转失败，但地址栏里留下一条**合法**的回调链接。
   * `account.submitCallback` 把这条链接交回来，由这里存下的**同一轮**收码器
   * 完成换取 —— 端口 / PKCE / DPoP / machineId 都是授权时那一份。
   *
   * ⚠️ 与 `pendingOfficeAceState` 同一纪律：**只在本进程内存里**。
   *    宿主重启后这张表空了 ⇒ `account.submitCallback` 报「会话已失效」，
   *    前端据此提示用户重建账号，而不是让用户对着一条永远用不上的链接反复粘贴。
   *
   * ⚠️ **值的类型就是「提交入口」本身**，不带 provider 字段：转调在**登记**
   *    那一刻就绑定好了（各 provider 分支把自己那个闭包塞进来），读取侧不需要
   *    再判一次 provider —— 判了也只能得到「登记时已知」的同一答案，属于死字段
   *    （PR #58 正向审计）。
   */
  const pendingManualCallbacks = new Map<string, (raw: unknown) => ManualCallbackSubmitResult>()

  /**
   * OfficeAce 登录中间态的有效期（毫秒）。
   *
   * ## 为什么必须有（Gitee issue IKM741 的 A 档：登录中止留幽灵占位账号）
   *
   * 现状（本机实测复现）：`account.create` **先** `pool.addAccount` 登记占位条目、
   * **再**返回 `loginUrl`，此后由 `login.poll` 轮询取 code。用户**打开授权页但没
   * 完成授权就关掉**时（issue 原话「好像是没回调 callback」），云侧永远不会给出
   * code ⇒ 占位条目**永久残留**：卡片显示「凭据未配置」，而它没有任何入口会被清理
   * （`failLogin` 只在**失败终态**触发，而「用户还没授权完」与「进行中」必须同形
   * —— 不能判成失败，否则正在轮询的正常登录会被删号）。
   *
   * ⇒ 判据只能是**时间**：客户端自己的轮询上限是 5 分钟（`jet-hub.js` 的
   * `deadline = Date.now() + 300000`），超时后它会停表并关窗 —— 那之后这个
   * 中间态在结构上已经**不可能**再拿到 code。这里取 **4 倍余量**（20 分钟），
   * 让「慢网络 / 用户在两三个窗口间切换」都还有救，而残留最多存活 20 分钟。
   *
   * ⚠️ **收口时机刻意选在 `account.list`**（面板每次刷新账号列表都调它），
   * 而不是加一个新的定时器：本仓库已有「启动首轮 + 30 分钟定时器」的续期调度器，
   * 再加一条独立后台链会多一个需要隔离的生命周期（见 `setup-isolation.ts` 的
   * 教训：后台链会在用例结束后继续跑，抢不过 env 覆盖）。`account.list` 恰好是
   * 「用户能看见那张幽灵卡片」的唯一入口，在这里顺手收口最省且必然被执行。
   *
   * ⚠️⚠️ **绝不能按「有没有凭据」收口**（那是 `failLogin` 的判据）：
   * 用户的授权可能刚好在超时后才完成落库 —— 那时凭据在、条目也必须在。
   * 故本收口**先判凭据是否已落库，在 ⇒ 只更新中间态/保留条目，绝不删**。
   */
  const OFFICEACE_PENDING_TTL_MS = officeacePendingTtlMs()

  /**
   * 收口「登录已中止」的 OfficeAce 占位条目（Gitee issue IKM741 修法 A）。
   *
   * 判据三条**必须同时**（少任何一条都会误杀正在进行的登录）：
   *
   * | # | 判据 | 漏掉的后果 |
   * |---|---|---|
   * | 1 | 该账号在池里**且该 provider 是 `officeace`** | 不去动别的渠道的条目 |
   * | 2 | 中间态缺失**或**已超过 {@link OFFICEACE_PENDING_TTL_MS} | 把正在轮询的登录删掉（用户正常授权反而失败） |
   * | 3 | 该账号的凭据**确实未落库** | 把**刚登好**的账号连凭据一起删掉（不可逆） |
   *
   * ⚠️ **第 3 条是方向性的安全闸**：删除不可逆（`removeAccount` 会连带
   * `credentials.unset`），而「超时」只是**推断**「用户不会再来」—— 若他其实
   * 完成了授权，凭据就在库里。故先查凭据，在就不删（这正是 `failLogin` 里
   * `loginCredentialLanded` 的同一条判据，**不另写一份**）。
   *
   * ## ⚠️⚠️ 判据 2 的**跨进程**分支（2026-10-17 红队 **P5**，结构必然、零实测）
   *
   * `pendingOfficeAceState` 是**本进程的** Map，而 `state.json` 与凭据库是**同机共享**的
   *（AGENTS.md 明确记着「dsh web 与 desktop 两个实例各自持锁」⇒ 两进程并存是**声明支持**的形态）。
   * ⇒ 进程 A 看到进程 B 刚建的占位条目时，`pending` 必然缺失 ⇒ 旧判据 2 **恒判「已中止」**，
   * 窗口是**整个登录等待期**（分钟级，不是毫秒）：用户还在授权页上填密码，另一进程
   * 一次 `account.list` 就把占位条目删掉 ⇒ 本进程 `login.poll` 报 `{done:false}` ⇒
   * 用户干等 5 分钟超时；若恰好压在落库那几秒 ⇒ 与 P2 同样的数据丢失。
   *
   * 修法（**不新增持久化字段**，复用池条目自带的、**跨进程可见**的 `createdAt`）：
   * 条目**太新**（建了不到 TTL）就不动它 —— 一个刚创建的占位条目，无论属于哪个进程，
   * 都更可能是「正在登录」而不是「重启残留」。
   * ⚠️ 代价如实登记：另一进程崩溃留下的、**年轻时**的残留要多等一个 TTL 才被收口
   *（原来立刻）。方向与既有语义一致：`createdAt` 早于重启点的残留照样立刻收。
   *
   * ⚠️ 与既有 `failLogin` 的分工：`failLogin` 处理**显式失败**（交换被拒、
   * 账号未订阅等），它在**失败那一刻**就删；本收口处理**没有失败、也没有成功**
   * 的静默中止（用户关窗），它只能靠时间判定。两者判据不同、互不重叠。
   *
   * @param now - 「现在」的注入点（**只供测试**；生产不传即 `Date.now()`）。
   *   ⚠️ 存在的理由与 `healExpiredAccounts` 的 `now` 参数**同因**（AGENTS.md
   *   记过：边界用例在自己体内取 `Date.now()` 而实现内部再取一次 ⇒ 跨毫秒
   *   才检出，单文件 20 次只有 10 次变红）。注入后边界判定是确定的。
   * @returns 被收口的账号 id 列表（供日志与用例观测）。
   */
  async function sweepAbandonedOfficeAceLogins(now: () => number = Date.now): Promise<string[]> {
    const swept: string[] = []
    let accounts: readonly ProviderAccountEntry[]
    try {
      accounts = await pool.listAllAccounts()
    } catch {
      // 读不到池 ⇒ **什么都不做**（不可逆的删除不该建立在一次失败的读上）。
      return swept
    }
    for (const entry of accounts) {
      if (entry.provider !== OFFICEACE.id) continue
      const pending = pendingOfficeAceState.get(entry.id)
      /**
       * ⚠️⚠️ **跨进程兜底：条目太新就不动它**（2026-10-17 红队 **P5**）。
       *
       * `pendingOfficeAceState` 是**本进程的** Map，而池/凭据是**同机共享**的
       *（AGENTS.md 明确记着「dsh web 与 desktop 两个实例各自持锁」⇒ 两进程并存
       * 是**声明支持**的形态）。⇒ 本进程看到**另一个进程**刚建的占位条目时，
       * `pending` 必然缺失 ⇒ 判据 2 旧逻辑**恒判「已中止」**，窗口是**整个登录
       * 等待期**（分钟级）：用户还在授权页填密码，另一进程一次 `account.list`
       * 就把他的占位条目删掉 ⇒ 本进程 `login.poll` 报 `{done:false}` ⇒ 干等 5 分钟；
       * 若恰好压在落库那几秒 ⇒ 与 P2 同样的数据丢失。
       *
       * 判据用池条目自带的 `createdAt`（**跨进程可见**、无需新增持久化字段）：
       * 一个**刚建出来**的占位条目，无论它属于哪个进程，都更可能是「正在登录」
       * 而不是「宿主重启后的残留」。
       * ⚠️ 代价如实登记：另一进程崩溃留下的、**年轻时**的残留要多等一个 TTL 才收
       *（原来立刻）。方向与既有语义一致 —— `createdAt` 早于重启点的残留照样立刻收。
       */
      if (pending === undefined && now() - entry.createdAt <= OFFICEACE_PENDING_TTL_MS) continue
      // 判据 2：中间态还在且未超时 ⇒ 这是**正在轮询**的正常登录，绝不碰。
      if (!isAbandonedOfficeAceLogin(pending, now())) continue
      // 判据 3：凭据已落库 ⇒ 这次登录其实成了，保留条目（并继续保留中间态）。
      // ⚠️ 复用 `loginCredentialLanded`：**不另写一份同义判据**（本仓库已记过
      //    「一文件两套同义判据必然漂移」）。
      //
      // ⚠️⚠️ **`'unknown'` 必须 `continue`，不能继续往下删**（2026-10-17 红队打穿的 P0）：
      //    原实现只有一个布尔，**读凭据失败**与**确证没有凭据**同样为 `false`
      //    ⇒ 库里其实有凭据（只是 `resolve` 抛错）时，这个**静默的定时收口**会把
      //    一个**健康账号连凭据一起删掉**（`removeAccount` 连带 `credentials.unset`），
      //    不可逆、且用户没有任何提示。红队探针实测：条目 0、凭据键 `[]`。
      //    取向与上面「读不到池 ⇒ 什么都不做」**同一条**：不可逆的删除必须建立在**确证**上。
      const landed = await loginCredentialLanded(entry.id)
      if (landed === 'yes' || landed === 'unknown') {
        if (landed === 'unknown') {
          ctx.logger?.warn?.(
            `[jet-hub] OfficeAce 收口跳过 ${entry.id}：读凭据失败（无法确证"没有凭据"）`
            + ' ⇒ 不做不可逆的删除（宁可留一张卡片）',
          )
        }
        continue
      }
      // 三条判据齐备 ⇒ 静默中止的残留：删占位条目（`removeAccount` 同时 unset 凭据，
      // 而这里已确认该账号本来就没有凭据 ⇒ 不会销毁任何可用数据）。
      try {
        await pool.removeAccount(entry.id)
        swept.push(entry.id)
      } catch (error) {
        ctx.logger?.warn?.(
          `[jet-hub] 收口 OfficeAce 中止登录的占位条目失败（${entry.id}）：${String(error)}`,
        )
        continue
      }
      // ⚠️ 删条目后**必须清中间态**：否则同一 id 的残留会让下一次登录的
      //    `login.poll` 读到**旧的** state（云侧已失效）而永远拿不到 code。
      pendingOfficeAceState.delete(entry.id)
    }
    if (swept.length > 0) {
      ctx.logger?.info?.(
        `[jet-hub] 已收口 ${swept.length} 个 OfficeAce 中止登录留下的占位账号：`
        + `${swept.join(', ')}（用户未完成授权即关闭授权页；这些条目没有凭据）`,
      )
    }
    return swept
  }

  /**
   * 收口「网页版登录用户已放弃」留下的 magicrew 占位条目。
   *
   * ## 为什么需要（与 OfficeAce 收口同因，但判据**不同**）
   *
   * 用户在宿主起的窗口里登到一半直接关掉窗口时：`login.poll` 会收到那一轮任务的
   * 终态（`waitForCredential` 看到浏览器已退出 ⇒ `undefined` ⇒ `failLogin` 删条目），
   * 所以**正常路径不需要本收口**。
   *
   * 本函数只兜**一种**残留：**宿主进程重启/崩溃**。那时
   * `magicrewBrowserLoginInFlight` / `magicrewBrowserLoginPendingAt` 是内存表、
   * 一起消失了，而池里的占位条目还在盘上 ⇒ 它会变成一张「凭据未配置」的幽灵卡片，
   * 没有任何入口会被清理（与 OfficeAce 那个 issue 的观感逐字相同）。
   *
   * ## 判据三条**必须同时**
   *
   * | # | 判据 | 漏掉的后果 |
   * |---|---|---|
   * | 1 | provider 属于**浏览器登录五家**（`magicrew` / `magicrewintl` / `monkeycode` / `monkeycodeintl` / `baizhi`，见下方 `if`）且**没有在途任务** | 把正在等用户的登录删掉（用户正常登录反而失败） |
   * | 2 | 中间态缺失**或**已超过 {@link MAGICREW_BROWSER_PENDING_TTL_MS} | 把刚开始的登录删掉（同 1） |
   * | 3 | 凭据**确实未落库** | 把刚登好的账号连凭据一起删掉（不可逆） |
   *
   * ⚠️ 判据 3 复用 `loginCredentialLanded`（**不另写一份**）：`'unknown'` 时同样
   * **不删** —— 不可逆的删除必须建立在**确证**上（这条取向在 OfficeAce 处有红队取证）。
   *
   * @param now 「现在」的注入点（**只供测试**；生产不传即 `Date.now()`）。
   *   边界用例必须能确定地驱动时刻，不能靠跨毫秒的运气（本仓库记过同型事故）。
   * @returns 被收口的账号 id 列表（供日志与用例观测）。
   */
  async function sweepAbandonedMagicrewBrowserLogins(now: () => number = Date.now): Promise<string[]> {
    const swept: string[] = []
    let accounts: readonly ProviderAccountEntry[]
    try {
      accounts = await pool.listAllAccounts()
    } catch {
      // 读不到池 ⇒ **什么都不做**（不可逆的删除不该建立在一次失败的读上）。
      return swept
    }
    const at = now()
    for (const entry of accounts) {
      // ⚠️ 两站都要扫（2026-11-01 接入国际站）：占位条目是**按 provider 建的**，
      //    只扫国内站会让国际站的「网页登录中途关窗」留下永久幽灵卡片。
      if (
        entry.provider !== 'magicrew' && entry.provider !== 'magicrewintl'
        // ⚠️ MonkeyCode 两站同款：浏览器登录的占位条目若中途关窗就永久残留成
        //    「凭据未配置」的幽灵卡片。`monkeycode.*` 的三段式也登记了
        //    `magicrewBrowserLoginPendingAt` ⇒ 这里必须一起收口（否则注释与实现分叉）。
        && entry.provider !== MONKEYCODE.id
        && entry.provider !== MONKEYCODE_INTL.id
        // ⚠️ 百智云同款：它的三段式（`baizhi.startSession` 走的是另一个入口，
        //    但 `account.create { mode:'browser' }` 那条同样登记了 pendingAt）。
        && entry.provider !== BAIZHI.id
        // ⚠️ 腾讯 Marvis 同款（2026-11-09 评审 I1）：它的 `account.create
        //    { mode:'browser' }` 分支同样登记 `magicrewBrowserLoginPendingAt`。
        //    漏这一家 ⇒ 宿主崩溃/重启后那张「凭据未配置」的幽灵卡片**永不收口**，
        //    用户只能自己删号（且删除会连带清掉可能已写好的凭据）。
        && entry.provider !== MARVIS.id
        // ⚠️ QuWork（2026-12-08）同款：`account.create { mode:'browser' }` 也登记
        //    `magicrewBrowserLoginPendingAt`；漏这一家会让「登录中途关窗」的占位卡片
        //    永不收口。
        && entry.provider !== QURWORK.id
        // ⚠️ DevEco Code（2026-12-12）：两步式 OAuth 的本地回调 server 可能一直等
        //    不到用户（关窗 / 宿主重启）⇒ 占位条目同样必须能被 TTL 收口。
        && entry.provider !== DEVECO.id
      ) continue
      // 判据 1：有在途任务 ⇒ 用户可能正在窗口里登录，绝不碰。
      if (magicrewBrowserLoginInFlight.has(entry.id)) continue
      const pendingAt = magicrewBrowserLoginPendingAt.get(entry.id)
      /**
       * 判据 2：**从未登记过中间态**（本进程从没起过它 ⇒ 重启残留）也走这里；
       * 登记过但还年轻 ⇒ 跳过（同进程里正在登录的那一轮）。
       *
       * ⚠️ 但「从未登记过」**不能**单独当成「已中止」的充分条件：`local-browser`
       * 分支建的账号同样不在表里。⇒ 必须靠判据 3 兜底（凭据在就不删）。
       * 而 `local-browser` 建的账号**恒有凭据**（它读到才建）⇒ 判据 3 会放行它。
       */
      if (pendingAt !== undefined && at - pendingAt <= MAGICREW_BROWSER_PENDING_TTL_MS) continue
      const landed = await loginCredentialLanded(entry.id)
      if (landed === 'yes' || landed === 'unknown') {
        if (landed === 'unknown') {
          ctx.logger?.warn?.(
            `[jet-hub] magicrew 收口跳过 ${entry.id}：读凭据失败（无法确证「没有凭据」）`
            + ' ⇒ 不做不可逆的删除（宁可留一张卡片）',
          )
        }
        continue
      }
      try {
        await pool.removeAccount(entry.id)
        magicrewBrowserLoginPendingAt.delete(entry.id)
        swept.push(entry.id)
      } catch (error) {
        // ⚠️ 用 `entry.provider` 而非写死「magicrew」：本函数已覆盖五家，
        //    写死会让百智云 / 国际站的失败日志指向错的助手（三审 F🟢-3）。
        ctx.logger?.warn?.(`[jet-hub] ${entry.provider} 收口 ${entry.id} 失败：${String(error)}`)
      }
    }
    if (swept.length > 0) {
      ctx.logger?.info?.(
        // ⚠️ 不再写「超级麦吉」：五家都会走这条路径（三审 F🟢-3）。
        `[jet-hub] 已收口 ${swept.length} 个浏览器登录中止留下的占位账号：`
        + `${swept.join(', ')}（用户未完成登录即关闭窗口 / 宿主重启残留；这些条目没有凭据）`,
      )
    }
    return swept
  }
  /**
   * OfficeAce 交换的**单飞表**（accountId → 正在进行的交换结果）。
   *
   * ## 为什么必须有（2026-10-14 独立审计查出的净回归）
   *
   * 客户端 `plugin-src/client/jet-hub.js` 的 `setInterval(..., 1000)` **没有
   * in-flight 闸门**（只挡「再点一次新建」），而一次交换含多次网络往返
   *（取 code → 换 token → modelInfo → 落库），通常远超 1 秒 ⇒ **两拍重叠几乎必然**。
   * 同一个 `code` 只能换一次，于是后一拍必然失败 —— 若各拍独立走失败收尾，
   * 后一拍会把**前一拍刚登好的账号与凭据删掉**（实测：修前池 `[]` + 凭据键 `[]`，
   * 而正确的结局是一次成功登录）。
   *
   * ⇒ 后一拍**复用**前一拍的 promise，而不是各自去换。
   * ⚠️ 这只覆盖「真正重叠」的那一段；**顺序**重放同一条 code（前一次已结束）
   * 仍会走到失败分支，由 `hasOfficeAceCredential` 那道护栏兜住 —— 两道都要在。
   */
  const officeAceExchangeInFlight = new Map<
    string,
    Promise<{ done: boolean; success?: boolean; error?: string }>
  >()

  interface PendingAstudioScanState {
    fd: string
    credentialRef: string
  }

  const pendingAstudioScanState = new Map<string, PendingAstudioScanState>()
  const pendingAstudioFlowState = new Map<string, StartedAstudioLoginFlow>()

  const astudioExchangeInFlight = new Map<
    string,
    Promise<{ done: boolean; success?: boolean; error?: string }>
  >()

  /**
   * 登录**终态失败**记录（账号 id → `{ message, at }`；`message` 即下发给前端的原文）。
   *
   * ## 为什么必须有这张表（Gitee issue IKLI7J，真实缺陷）
   *
   * `login.poll` 原先**只有一条**终态通道：`done:true`，而它**只在成功时下发**。
   * 失败侧走的是「删掉占位条目」的清理路径 ⇒ 下一次轮询命中
   * `if (!entry) return {done:false}`，把
   * 「账号尚未登记（用户还没授权完）」与「登录已被拒绝并清理」**混成同一个返回**。
   * 前端只会判 `done`，于是**任何 provider 的登录失败都变成静默转圈 5 分钟**
   * （5 分钟是客户端自己的轮询上限，不是服务端超时），用户分不清是网络问题、
   * 账号未开通服务、自己关掉了弹窗，还是插件 bug。
   *
   * 实测代价（issue 附件）：OfficeAce 因「账号未订阅 ModelArts MaaS」失败时，
   * 云侧早已用 `HTTP 200 + subscription:null` 讲清原因，而用户只能看到转圈 ——
   * 报告方为此改宿主代码加文件日志才定位。
   *
   * ## 生命周期
   *
   * 写入：各 provider 后台登录失败后的收尾（统一走 `failLogin`，**不要**各自
   * 手写 `removeAccount` —— 漏一处就是「那一家失败时前端仍静默转圈」且完全无痕）。
   * 读取：`login.poll` **在查账号池之前**先查这里。顺序是刻意的：
   * `failLogin` 先同步记原因、再异步删条目，故「记录已写、条目未删」的窗口里
   * 也必须能报出终态。
   *
   * ⚠️ **读后不删**（与 `pendingOfficeAceState` 的一次性中间态不同）：终态原因
   * 要**幂等**——客户端 1 秒一次轮询、`setInterval` 的异步回调可能重叠，若
   * 「读到即清」，一次丢包/慢响应就把唯一次原因吃掉，又退回静默转圈。
   * 记录按**账号 id** 索引，而 id 由 `account.create` 每次新生成（`shortId()`），
   * 不存在「旧记录被下一次登录读到」的可能，故保留无害。过期与容量由
   * `LOGIN_FAILURE_TTL_MS` / `LOGIN_FAILURE_LIMIT` 兜住。
   */
  const loginFailures = new Map<string, { message: string; at: number }>()

  /**
   * **超级麦吉网页版登录**的在途表（`accountId` → 那一轮等待的后台任务）。
   *
   * ## ⚠️⚠️ 为什么网页版登录必须走**两步式**（`account.create` 只开窗，`login.poll` 收尾）
   *
   * 它是全仓**唯一**「用户在**宿主起的那个**浏览器窗口里操作」的登录（其余各家的
   * 授权页在用户自己的浏览器里，所以宿主能在拿到 URL 后立刻返回）。而用户在窗口里
   * 扫码 / 输密码要 **2–5 分钟** —— 若在 `account.create` 里同步等：
   *
   * | # | 同步等的后果 |
   * |---|---|
   * | 1 | `account.create` 是**一条 RPC**，客户端与宿主各有超时/重试语义 ⇒ 分钟级挂住会被判成「网络失败」，用户看到「新建账号失败」而窗口还开着 —— **两边状态彻底错开** |
   * | 2 | 客户端 `createAccount` 的 `finally` 无条件释放 `creating` 闸门 ⇒ 按钮变可点 ⇒ 再点一次 = **两个浏览器窗口** + 两条登录腿抢同一个派生语义 |
   * | 3 | 与其余十余家的既有契约（先返回 `accountId` → `login.poll` 三态）不同形 ⇒ 前端要为它写第二套流程（而 `login.poll` 的三态修法 IKLI7J 刚刚才全部收口） |
   *
   * ⇒ 走既有两步式：本表存「那一轮等待的后台任务」，`login.poll` **单飞**地
   * `await` 它（与 `officeAceExchangeInFlight` **同一条纪律**：客户端 `setInterval`
   * 没有 in-flight 闸门，两拍重叠若各开一轮就会抢同一个 id / 各起一个浏览器）。
   *
   * ⚠️ **只在本进程内存里**（不落盘）：宿主重启后这张表空了 ⇒ `login.poll` 退化成
   * `{done:false}`、由客户端自己的 5 分钟表收口。可接受 —— 那时浏览器窗口也已随
   * 宿主进程树一起没了（`ChromiumSession` 的 `detached: false` / 进程组语义），
   * 而占位条目由 {@link sweepAbandonedMagicrewBrowserLogins} 按时间收口。
   */
  const magicrewBrowserLoginInFlight = new Map<
    string,
    Promise<{ done: boolean, success?: boolean, error?: string }>
  >()

  /**
   * 网页版登录**等待中**的中间态（`accountId` → 开始时刻）。
   *
   * ⚠️ 与 `magicrewBrowserLoginInFlight` 分开存是刻意的：后者是「那一轮任务」、
   * 任务一结束就要 `delete`（否则表无界增长），而「这个账号是一个正在等用户的
   * 占位条目」这个**事实**必须比任务活得久一点 —— 任务结束（成功/失败）时两者
   * 一起清；只有 `account.list` 的收口需要它来判断「够老了吗」。
   */
  const magicrewBrowserLoginPendingAt = new Map<string, number>()
  /** 千问网页授权登录的 close 句柄（按占位 accountId 索引，登录收尾或删号时清理并中止轮询）。 */
  const qwenworkBrowserFlows = new Map<string, () => void>()
  /**
   * 百智云「补登录态」在途表（2026-11-02）。
   *
   * ⚠️ **不能**复用 `magicrewBrowserLoginInFlight`：那张表的语义是「占位账号
   * 正在变成真账号」，会连带影响 `login.poll` 的终态判定；补登录态的账号
   * **本来就是真账号**，塞进去会让 `login.poll` 误判。
   */
  const baizhiSessionInFlight = new Map<string, Promise<void>>()

  /**
   * 「登录成功但被判定为重复、占位条目已合并进旧卡」的重定向表（2026-11-02 二审 C🟡-2）。
   *
   * ## 为什么需要它
   *
   * 判重命中时后台任务会 `removeAccount(占位 id)`，把凭据写进旧卡。若这一步发生在
   * 客户端**首拍 `login.poll` 之前**（用户本来就在登录态，开窗即取到 cookie ⇒ 秒过），
   * 那么之后每一拍 poll 都会命中 `!entry` ⇒ 回 `{done:false}` ⇒ 前端一路转圈到
   * 客户端 5 分钟上限，而卡其实早已建好（与 IKLJ7J 同款「静默转圈」形态，只是触发
   * 条件更窄）。
   *
   * ⇒ 合并时记下「占位 id → 旧卡 id」，poll 首拍就能立刻回 `done:true` 并清掉记录。
   *
   * ⚠️ 只在 poll 命中时 `delete`，所以正常情况下每个占位 id 最多驻留一拍；
   *    用户中途关掉面板时残留的那条由 `sweepAbandonedMagicrewBrowserLogins` 按 TTL 清理。
   */
  const loginMergedRedirect = new Map<string, { targetId: string; at: number }>()

  /**
   * `loginMergedRedirect` 的 TTL 与容量上限（2026-11-02 三审 F🟡-6）。
   *
   * ⚠️ 为什么必须有：这张表原来是**只增不减**的 —— 正常情况下 `login.poll`
   * 命中一次就 `delete`，但用户把面板一关、前端不再 poll，那条记录就永久驻留；
   * 每次「浏览器登录判重合并」都会再添一条 ⇒ 长期使用是缓慢的泄漏，
   * 而 `at` 字段写了却**零处读取**（写了不读 = 该字段没有存在理由）。
   * 对照 `loginFailures` 有 `LOGIN_FAILURE_TTL_MS = 30 * 60_000` → 这里取同一个 30 分钟。
   */
  const LOGIN_MERGED_REDIRECT_TTL_MS = 30 * 60_000

  /** 容量护栏：即使有人在 30 分钟内刷出成百上千个占位条，也不让这张表无限长。 */
  const LOGIN_MERGED_REDIRECT_LIMIT = 200

  /**
   * 记下「占位 id → 旧卡 id」的合并重定向，并顺带清掉过期/超限的记录。
   *
   * ⚠️ 调用方**不要**再直接 `loginMergedRedirect.set(...)` —— 直接 set 会绕过 TTL
   * 与上限，重现 F🟡-6 那个只增不减的形态。
   */
  function rememberLoginMergedRedirect(id: string, targetId: string): void {
    const now = Date.now()
    for (const [key, value] of loginMergedRedirect) {
      if (now - value.at > LOGIN_MERGED_REDIRECT_TTL_MS) loginMergedRedirect.delete(key)
    }
    while (loginMergedRedirect.size >= LOGIN_MERGED_REDIRECT_LIMIT) {
      const oldest = loginMergedRedirect.keys().next()
      if (oldest.done === true) break
      loginMergedRedirect.delete(oldest.value)
    }
    loginMergedRedirect.set(id, { targetId, at: now })
  }

  /**
   * 读一条未过期的合并重定向（过期即删）。
   *
   * ⚠️ 过期记录**必须**当不存在处理：`login.poll` 拿到一条三天前的记录会
   * 谎报 `done:true, success:true`，而那张旧卡可能早就被删了。
   */
  function takeFreshLoginMergedRedirect(id: string): { targetId: string; at: number } | undefined {
    const entry = loginMergedRedirect.get(id)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > LOGIN_MERGED_REDIRECT_TTL_MS) {
      loginMergedRedirect.delete(id)
      return undefined
    }
    return entry
  }

  /**
   * 已尝试过**昵称回填**的账号 id（`account.list` 的自愈路径用）。
   *
   * ⚠️ 为什么需要这个闸门：回填昵称要**发一次上游资料请求**。若不记，每次
   * `account.list`（客户端 1 秒一拍、且每个面板挂载都会拉）都会对**同一个**
   * 取不到昵称的账号重试一次 —— 那是一条稳定的、每秒一次的无用上游流量。
   * ⇒ 每账号**每进程只试一次**；失败留给下次启动（进程重启即清空）。
   * ⚠️ 只对**成功**也记：成功后再进这里也没有意义（`credential.nickname` 已存在）。
   */
  const magicrewProfileTried = new Set<string>()

  /**
   * 网页版登录占位条目的**最短保留时长**（收口阈值）。
   *
   * 客户端自己的轮询上限是 5 分钟、宿主侧等待上限 4 分钟（
   * `MAGICREW_BROWSER_LOGIN_TIMEOUT_MS`）⇒ 取 **10 分钟**（2 倍余量）：
   * 只有「明显超过任何正常等待」的占位条目才收口。
   *
   * ⚠️ 与 OfficeAce 的 20 分钟刻意不同：本家没有「交换 code」那一步（凭据不需要
   * 再换一次），失败是立刻可见的（后台任务自己 `failLogin`），故收口只需要兜
   * 「宿主崩溃/重启」这一种残留。
   */
  const MAGICREW_BROWSER_PENDING_TTL_MS = 10 * 60_000

  /** 终态失败记录的保留时长。客户端轮询上限是 5 分钟，留 6 倍余量。 */
  const LOGIN_FAILURE_TTL_MS = 30 * 60_000

  /**
   * 条数上限（写入时按插入序淘汰最旧的）：挡住异常路径下的无界增长。
   *
   * ⚠️ 必须**远大于任何可能的「同时在轮询的登录数」**：淘汰会把一条**仍在被轮询**
   * 的失败记录挤掉 ⇒ 那条登录退回静默（只剩客户端超时文案兜底）。客户端同一时刻
   * 只允许一轮登录（`pollRef` 闸门），但 `login.poll` 可被外部脚本调用 ——
   * 独立审计实测「连做 65 次失败登录」即可触发 64 上限的淘汰。真正的内存边界
   * 是 `LOGIN_FAILURE_TTL_MS`（30 分钟），上限只是护栏。
   */
  const LOGIN_FAILURE_LIMIT = 256

  /**
   * 失败收尾路径专用：dispose 后日志通道不可用时静默，绝不让收尾函数把进程带走。
   *
   * ## 为什么需要（issue #233 第 3 点）
   *
   * `ctx.credentials` 与 `ctx.logger` 都是 cordis 注入服务，走**同一套**
   * inactive-context 机制：宿主 shutdown / fiber 失活之后，取用注入服务会**同步**
   * 抛 `cannot get required service "..." in inactive context`。
   * `ctx.credentials` 的取值已在 `loginCredentialLanded` 里罩进 try/catch（d4887314）；
   * 而 `failLogin` 收尾路径上的 `ctx.logger.warn(...)` 仍在保护之外 —— `failLogin`
   * 是十余处 `void failLogin(...)` / `.catch()` 的收尾目标，它一抛就**同步逃逸**成
   * unhandled rejection，被宿主判成 fatal load failure ⇒ 整机退出。
   * 收尾函数**不该**因为「记日志失败」而把进程带走。
   *
   * ⚠️ 用 `?.` 双保险：logger 本身缺席（单测桩）或没有 `warn` 方法时也静默，
   *   与文件里其它 `ctx.logger?.warn?.(...)` 的取向一致。
   * ⚠️ 只覆盖 `failLogin` 收尾路径，**不扩散**到模块内其它 logger 调用
   *   （那些不在 dispose 竞态的收尾腿上，扩大改动面没有收益）。
   */
  function safeWarn(message: unknown): void {
    try { ctx.logger?.warn?.(message) } catch { /* 忽略：dispose 后日志通道不可用 */ }
  }

  /**
   * 归一化异常为可读文案。
   *
   * ⚠️ **必须显式挡 `undefined` / `null`**：`String(undefined)` 不报错，会拼出
   * 字面量 `"undefined"`（`docs/agent-notes/misc.md` §2 记过同型缺陷）——
   * 那会让用户看到「登录失败：undefined」这种零线索文案。
   */
  function loginReasonText(reason: unknown): string {
    if (reason === undefined || reason === null) return '未知错误'
    const text = reason instanceof Error ? reason.message : String(reason)
    return text.trim().length > 0 ? text : '未知错误'
  }

  /**
   * 终端失败对用户可见的文案。
   *
   * ⚠️ **只此一处构造**：首次报出（各 provider 的失败收尾 / OfficeAce 的交换失败）
   * 与后续轮询读表，必须是**逐字相同**的一句话 —— 两处各写一份必然漂移，
   * 用户会看到「第一次说 A、再点一次说 B」。
   */
  /**
   * ★★★ **Gemini 登录失败的可操作包装**（2026-11-26，issue #170）。
   *
   * ## 报障
   *
   * 面板只显示「登录失败：**fetch failed**。请重新点击「+ 新建账号」。」
   * —— 两句话**都是死路**：`fetch failed` 不带任何原因（真因在 `error.cause`），
   * 而 Gemini 登录失败**重试一百次也不会成功**（Google 在墙外、插件进程不读系统代理）。
   *
   * ## 修法
   *
   * 1. 用 `geminiNetworkHint`（全仓唯一一份判据）把「为什么」和「怎么办」接上 ——
   *    文案明写「浏览器能授权是因为浏览器读系统代理，插件进程不读」，
   *    这正是用户最困惑的那一点（浏览器明明成功了）。
   * 2. 标 `markLoginNeedsExternalAction` ⇒ `loginFailureMessage` 会**去掉**
   *    「请重新点击「+ 新建账号」」那半句假出路（与 OfficeAce / AStudio 同款）。
   *
   * ⚠️ hint 为 `undefined`（不是网络类失败）⇒ **原样返回**，不加任何东西
   *   —— 「拿不准就别标」是 `login-failure.ts` 的既定纪律。
   */
  function geminiLoginFailure(error: unknown): unknown {
    // ① 先走全仓唯一判据（吃 cause 链的错误码，更有信息量）；
    // ② 拿不到码、但确实是 `fetch failed` ⇒ 用 Gemini 专属兜底
    //    （用户报障截图里正是**裸**的 `fetch failed`，不加这条修复会静默空跑）。
    const hint = geminiNetworkHint(error, false)
      ?? (isBareFetchFailure(error) ? GEMINI_LOGIN_NETWORK_FALLBACK : undefined)
    if (hint === undefined) return error
    const base = error instanceof Error ? error : new Error(String(error))
    return markLoginNeedsExternalAction(new Error(`${base.message}；${hint}`))
  }

  function loginFailureMessage(reason: unknown): string {
    const text = loginReasonText(reason)
    // ⚠️⚠️ **「请重新点击「+ 新建账号」」只在重试可能有意义时才加**（2026-10-20 用户报障）。
    //
    // 有一类失败的**出路在外部**：OfficeAce「尚未开通 ModelArts MaaS」⇒ 去**果办客户端**
    // 点开通并同意授权；AStudio 会话失效 ⇒ 去 **AStudio 桌面端**重新微信扫码。
    // 那些情形重新点「+ 新建账号」只会重走一遍授权、然后**再失败一次** ⇒ 那半句是
    // **假出路**：它把用户锚在一个永远不会成功的动作上，还把内层那句唯一有用的指路
    // 冲淡了（与 `docs/agent-notes/client-ui.md` 的 IKLBSH 同向：文案本身就是出路）。
    //
    // ⚠️ 判据是**抛错方打的标记**（`src/login-failure.ts`），**不是**匹配文案 ——
    //    后者一改就失效，且属本仓库明令的「一文件两套同义判据」形态。
    // ⚠️ fail-closed 方向：**未标记一律照旧加后缀** —— 误留后缀只是不精确，
    //    误删后缀会让用户不知道该做什么。
    if (loginNeedsExternalAction(reason)) return `登录失败：${text}`
    return `登录失败：${text}。请重新点击「+ 新建账号」。`
  }

  /**
   * 记一条登录终态失败，并**返回**落库的文案（调用方可据此立即回终态，与后续轮询一致）。
   */
  function recordLoginFailure(accountId: string, reason: unknown): string {
    const message = loginFailureMessage(reason)
    if (accountId.length > 0) {
      const now = Date.now()
      // ⚠️ **先 delete 再 set**：Map 的迭代序是**插入序**，覆盖已存在的 key
      //    不会把它移到末尾 —— 少了这一步，淘汰序会停在「第一次失败的时刻」。
      loginFailures.delete(accountId)
      loginFailures.set(accountId, { message, at: now })
      for (const [key, value] of loginFailures) {
        if (now - value.at > LOGIN_FAILURE_TTL_MS) loginFailures.delete(key)
      }
      while (loginFailures.size > LOGIN_FAILURE_LIMIT) {
        const oldest = loginFailures.keys().next()
        if (oldest.done === true) break
        loginFailures.delete(oldest.value)
      }
    }
    return message
  }

  /** 读某账号的终态失败文案（不过期就不删，见 `loginFailures` 的说明）。 */
  function loginFailureOf(accountId: string): string | undefined {
    const record = loginFailures.get(accountId)
    if (record === undefined) return undefined
    if (Date.now() - record.at > LOGIN_FAILURE_TTL_MS) {
      loginFailures.delete(accountId)
      return undefined
    }
    return record.message
  }

  /**
   * 该账号此刻的池内条目；**读不到时返回 `'unknown'`**（≠「没有这个账号」）。
   *
   * ⚠️ 为什么要区分「没有」与「读不到」：`failLogin` 会**删账号 + unset 凭据**，
   * 那是不可逆的。池实现抛错（或测试替身没实现 `findAccount`）时若被当成
   * 「账号不存在 / 没有凭据」，就会把一次**可能已经成功**的登录销毁 ——
   * 正是 `failLogin` 要防的事。⇒ 读不到时**不删**（宁可留一张卡片让用户自己删；
   * 反过来则无法恢复）。
   */
  function poolEntryOf(accountId: string): { credentialRef: string } | undefined | 'unknown' {
    try {
      const find = (pool as unknown as { findAccount?: (id: string) => unknown }).findAccount
      if (typeof find !== 'function') return 'unknown'
      return find.call(pool, accountId) as { credentialRef: string } | undefined
    } catch {
      return 'unknown'
    }
  }

  /**
   * 这次登录**是否已经真的成了**（该账号的凭据已落库）。
   *
   * ## 为什么失败收尾必须先问这一句（2026-10-14 两轮独立审计查出的**净回归**）
   *
   * 各 provider 后台 `.then` 里，**记账**（`pool.updateAccount` → `state.json` 落盘）
   * 排在**凭据落盘之后**；而 `AccountPool` 的落盘失败会**抛错**
   *（`account-pool.ts` 的 `writeAccounts` —— 本仓库自己记过「落盘抛错时账号
   * **已经是可用状态**」）。于是「登录其实成了、只是记账失败」会走进 `.catch`
   * ⇒ `failLogin` ⇒ **删号 + 报「登录失败」**，用户被误导去重新登录
   *（同一个上游账号会变成两条）。红队实测：codearts 一支在 `credentials.set`
   * 之后让 `updateAccount` 抛错，修前回 `success:true`，改后回 `success:false`
   * 而账号与凭据其实都在。
   *
   * ⇒ 判据：**凭据在 ⇒ 这次登录就是成了**。`failLogin` 据此把「登录真的失败」与
   * 「登录成功后的记账失败」分开（后者只记日志，不删号、不报失败）。
   *
   * ⚠️ 这个判据**只此一处实现**：OfficeAce 那条一度另写了一份同义判据 ——
   * 一个文件两套同义判据必然漂移（`docs/agent-notes/misc.md` §1）。
   *
   * ## ⚠️⚠️ 返回 `'unknown'` 的那一格是**为了不误删**（2026-10-17 红队打穿的 P0）
   *
   * 本函数原先只有一个 `boolean`：**读凭据失败**（`resolve` 抛错 / 后端抖动）与
   * **确证没有凭据**都返回 `false` ⇒ 调用方把「读不到」当成「没有」。
   * 对 `failLogin` 那类"删号"收尾，这会**误删健康账号**；对
   * `sweepAbandonedOfficeAceLogins` 更糟 —— 它是**静默的定时收口**，
   * 红队探针实测：凭据**确实在**库里但 `resolve` 抛错 ⇒ 账号被删、凭据被 unset
   *（不可逆，且用户没有任何提示）。
   *
   * ⇒ 三态（与 `poolEntryOf` 的 `'unknown'` **同一取向**：读不到 ≠ 没有）：
   * - `'yes'`：**确证**凭据在；
   * - `'no'`：**确证**读完所有候选 ref 都没有凭据；
   * - `'unknown'`：**中途读失败** ⇒ 无法确证 ⇒ 调用方**不得**据此做不可逆操作。
   *
   * ⚠️ 只有「一次都没读失败」才允许回 `'no'`：候选 ref 有多个（entry + pending），
   *    其中一个成功读到「没有」、另一个读失败时，仍是 `'unknown'`
   *   （"确证"必须是全部确证）。
   *
   * ## ⚠️ 调用面比「登录失败」宽得多（issue #233 真机日志）
   *
   * 本函数是 `failLogin` 的第一道判据，但**不要**把 `failLogin` 的调用面
   * 理解成"网络失败重试耗尽"那种收窄场景：报障者提供的真机崩溃日志显示，
   * **崩溃前 2 小时没有任何 `fetch failed`**（refresh-journal 最后一条
   * minimax ENOTFOUND 距崩溃约 2 小时，且崩溃前后巡逻无新条目），
   * 调用栈也只有 `failLogin → loginCredentialLanded`、**无第二层包装**。
   * ⇒ `failLogin` 的真实调用面更宽：它也可能是超时 / 清理 / 上一轮延迟收尾
   * 的路径。因此本函数在**任何** `failLogin` 分支下都不允许在 dispose 之后抛错
   * —— 守卫必须在这里，而不是依赖调用方恰好是「网络失败」。
   */
  async function loginCredentialLanded(accountId: string): Promise<'yes' | 'no' | 'unknown'> {
    const refs = new Set<string>()
    const entry = poolEntryOf(accountId)
    /**
     * ⚠️⚠️ **`'unknown'`（读不到池）必须直接判「无法确证」**（2026-10-17 独立审计打穿的 **P0-3**）。
     *
     * 原先只是「不把它加进 `refs`」，于是 `refs` 可能**一个都没有** ⇒ 下面的循环
     * 一次都不跑 ⇒ `readFailed` 保持 `false` ⇒ 返回 `'no'`（=「确证没有凭据」）
     * ⇒ 收口走 `removeAccount`（连带 `unset`，不可逆）。
     *
     * ⚠️ 这与本文件 `poolEntryOf` 自己的契约**直接矛盾**（它的注释逐字写着
     * 「读不到时不删（宁可留一张卡片）」），也与 `failLogin` 里**单独**处理
     * `entry === 'unknown'` 的做法自相矛盾 —— 同一文件两套取向。
     *
     * ⇒ 判据：**一次凭据都没能读**（池读不到 ⇒ 连该查哪个 ref 都不知道）
     *    就不是「确证没有」，而是「无法确证」。这与 `'no'` 的语义必须分开。
     */
    if (entry === 'unknown') return 'unknown'
    if (entry !== undefined) refs.add(entry.credentialRef)
    // OfficeAce 的凭据按 `pending.credentialRef ?? entry.credentialRef` 落库 ⇒ 两个都查
    //（正常路径同值；改造期存量数据可能只有其一）。
    const pending = pendingOfficeAceState.get(accountId)
    if (pending !== undefined) refs.add(pending.credentialRef)
    const pendingAstudio = pendingAstudioScanState.get(accountId)
    if (pendingAstudio !== undefined) refs.add(pendingAstudio.credentialRef)
    let readFailed = false
    for (const name of refs) {
      if (name.length === 0) continue
      /**
       * ⚠️⚠️ **凭据库之外，还要认「本 ref 的兼容文件」**
       *（2026-10-17 红队打穿的 P1b）。
       *
       * `readCredential(ref, credentials)` 的兜底腿会读 `session-<ref>.json`
       *（`officeace-auth.ts` 的兼容路径）⇒ **只有兼容文件的账号照样可用**。
       * 而本函数原先只看凭据库 ⇒ 那个账号被判成「没有凭据」⇒ 静默收口把它删掉
       *（红队探针实测：条目 0）。⇒ 判据必须与 `readCredential` **同源**：
       * 直接调它（它自己会先查库、再回落兼容文件），避免"两套同义判据漂移"。
       */
      const own = await (async () => {
        // ⚠️ 用 try/catch 而不是 `.catch()`：替身 / 老实现可能**没有** `readCredential`
        //    方法，那时 `undefined(...)` 是**同步** TypeError，`.catch()` 接不住
        //   （本仓库记过同型：`pool.listAccountsByProvider` 被当 Promise 用 ⇒
        //    同步 throw 逃逸成一条 warn）。
        try {
          const fn = (auths.officeace as { readCredential?: unknown }).readCredential
          if (typeof fn !== 'function') return undefined
          return await (fn as (r: string, c: unknown) => Promise<unknown | undefined>)(
            name,
            ctx.credentials as never,
          )
        } catch {
          readFailed = true
          return undefined
        }
      })()
      if (own !== undefined) return 'yes'
      /**
       * ⚠️⚠️ **`ctx.credentials` 的取值本身也会同步抛，`.catch()` 接不住**
       *（GitHub issue #233；真实 P0：宿主 shutdown 竞态下整机退出）。
       *
       * 宿主 shutdown / fiber 失活之后，cordis 的注入服务在取用时是**同步**抛
       * `cannot get required service "credentials" in inactive context`。
       * 旧写法把属性取值放在 Promise **之前**
       *（`ctx.credentials.resolve(...).catch(...)`）⇒ 那一抛发生在 Promise
       * 产生之前，**根本走不到 `.catch()`**，于是从本函数逃逸成一条
       * unhandled rejection，被宿主当成 fatal load failure ⇒ 整个进程退出。
       *
       * ⇒ 与上面 `own` 分支**同一取向、同一形态**：把取值一起罩进 try/catch。
       * 读失败 ⇒ `readFailed = true` ⇒ 本函数最终回 `'unknown'`
       *（**不是** `'no'`：`failLogin` 据此走「不删账号、只记终态」的安全腿）。
       * ⚠️ 不得退回 `.catch()` —— 它只接 Promise 的拒绝，接不住 getter 的同步 throw。
       */
      const resolved = await (async () => {
        try {
          return await ctx.credentials.resolve(credentialRef(name))
        } catch {
          // ⚠️ **不要**把失败并进 `undefined`（那样就退化成"没有凭据"）。
          readFailed = true
          return undefined
        }
      })()
      if (resolved !== undefined && resolved.value.length > 0) return 'yes'
    }
    return readFailed ? 'unknown' : 'no'
  }

  /**
   * 登录失败的**统一收尾**：先判「其实是否已经成功」→ 真失败才记终态 + 删占位条目。
   *
   * 十余处 provider 后台 `.catch()` 都走这里，**不要各自手写两行** ——
   * 漏接的那一家会继续静默转圈（计数断言锁死接线），而「失败不留幽灵账号」
   * 这条腿也**只由这里**保证（除 raccoon 外没有任何行为用例覆盖它）。
   *
   * @returns 需要报给前端的失败文案；**`undefined` = 这次登录其实已经成功**
   *（凭据已落库，只是后续记账失败）—— 调用方**不得**把它当作失败。
   */
  async function failLogin(accountId: string, error: unknown): Promise<string | undefined> {
    const landed = await loginCredentialLanded(accountId)
    /**
     * ⚠️ **失败收尾路径上的日志一律走 `safeWarn`**（issue #233 第 3 点，已保护）。
     *    `ctx.credentials` 已由 `loginCredentialLanded` 的 try/catch 挡住；
     *    `ctx.logger` 与它同走 cordis inactive-context 机制（dispose 后取用会**同步**抛），
     *    若裸调 `ctx.logger.warn` 同样会从那十余处 `void failLogin(...)` 逃逸成
     *    unhandled rejection ⇒ 宿主判 fatal load failure ⇒ 整机退出。收尾函数不该把
     *    进程带走，故 `failLogin` 内**所有** logger 调用都经 `safeWarn`。
     */
    if (landed === 'yes') {
      safeWarn(
        `[jet-hub] ${accountId} 登录已拿到凭据、后续记账失败（按成功处理：不记失败、不删账号）：`
        + `${loginReasonText(error)}`,
      )
      return undefined
    }
    const entry = poolEntryOf(accountId)
    if (entry === 'unknown' || landed === 'unknown') {
      // 读不到池 / 读不到凭据库（实现抛错 / 替身缺方法）：**不当成失败去删**（不可逆）。
      safeWarn(
        `[jet-hub] ${accountId} 登录收尾时读不到${entry === 'unknown' ? '账号池' : '凭据库'}，`
        + `已记终态但**不删账号**（宁可留卡片）：${loginReasonText(error)}`,
      )
      return recordLoginFailure(accountId, error)
    }
    // 条目已被（用户）删除：不要把内部错误串（`Account xxx not found`）丢给用户。
    if (entry === undefined) {
      return recordLoginFailure(accountId, new Error('该账号条目已被删除（可能是你手动删掉了它）'))
    }
    const message = recordLoginFailure(accountId, error)
    const pendingFlow = pendingAstudioFlowState.get(accountId)
    if (pendingFlow !== undefined) {
      pendingAstudioFlowState.delete(accountId)
      void pendingFlow.close().catch(() => {})
    }
    void pool.removeAccount(accountId).catch(() => {})
    return message
  }

  /**
   * 跑完一次 OfficeAce 交换：取 code → 换 token → 落库 → 回填账号条目。
   * 返回 `login.poll` 的 value（**由调用方包进 `{ ok: true, value }`**）。
   *
   * ⚠️⚠️ **三段式：交换 / 落库 / 回填各有自己的失败语义**
   *（2026-10-14 独立审计查出的**净回归**，真实缺陷，**别退回单 `try`**）。
   *
   * 拆开之前：一个 `try` 罩住 `completeLogin` + `persistLogin` +
   * `pool.updateAccount`，catch 一律当「code 过期 / 交换失败」并 `failLogin`
   * （= **删账号**，而 `AccountPool.removeAccount` 会连带 unset 凭据）。
   * 两个真实可达的后果（都已实测）：
   *
   * ① **回填**（`updateAccount`）抛错 ⇒ 凭据**已经写好**，却连账号带凭据一起被删：
   *    池 `[]` + 凭据键 `[]` + 前端看到「登录失败」。
   * ② **两拍重叠** ⇒ 后一拍必然换失败（同一 code 只能用一次），却把**前一拍刚登好的
   *    账号与凭据删掉**：修前实测池 `[]` + 凭据键 `[]` + 持续报失败，
   *    而正确的结局是一次成功登录。
   *
   * ⇒ 判据：**凭据在 ⇒ 这次登录就是成了**（与 `login.poll` 的成功判据同源），
   * 此后任何一步失败都**不许**再删号/删凭据。
   */
  async function exchangeOfficeAceLogin(
    accountId: string,
    entry: { credentialRef: string },
    pending: PendingOfficeAceState,
  ): Promise<{ done: boolean; success?: boolean; error?: string }> {
    const code = await auths.officeace.pollLoginCode(pending.state).catch(() => undefined)
    if (code === undefined) {
      // 未就绪（用户还没完成授权）：继续轮询。
      return { done: false }
    }
    const exchanged = await auths.officeace
      .completeLogin(code, pending.codeVerifier, pending.dpopPrivateJwk)
      .then(
        (credential) => ({ ok: true as const, credential }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    if (!exchanged.ok) {
      /**
       * ⚠️ **失败收尾统一走 `failLogin`**（它内部先判「凭据是否其实已落库」）：
       * 并发的另一拍可能**已经用同一个 code 换成功**（本拍拿到的错误恰恰是
       * 「code 已被使用」）⇒ 那种情况下 `failLogin` 返回 `undefined`，
       * 我们必须按成功回，**绝不能删号/删凭据**。这与上面的单飞表是**两道**，
       * 缺一不可：单飞只挡真正重叠的那一段，顺序重放（前一次已结束）要这道兜。
       *
       * code 过期 / 交换失败：授权 code 一次性，保留 state 继续轮询没有意义
       *（云侧不会再给新 code）—— 清中间态，用户需重新发起登录。
       */
      const failure = await failLogin(accountId, exchanged.error)
      pendingOfficeAceState.delete(accountId)
      if (failure === undefined) return { done: true, success: true }
      /**
       * ⚠️⚠️ **失败是业务终态，必须 `done:true` + `success:false`**
       *（Gitee issue IKLI7J 根因 1，真实缺陷）。
       *
       * 原先是 `{done:false, error}` —— 意图是「把原因交给前端」，
       * 但**前端在 `!pollRes.done` 时直接 `return`**（它只判 `done`），
       * ⇒ 这句唯一指路的原因（本例是「账号未订阅 ModelArts MaaS」）
       * 从未到达用户眼前，只剩 5 分钟静默转圈。
       * 实测取证：本仓库探针跑真 `registerJetHubRpc`，交换失败时第 1 次
       * 轮询确实回 `{done:false,error}`、第 2 次起连 `error` 都没有
       *（`pendingOfficeAceState` 已删 ⇒ 退化成普通 `{done:false}`）。
       *
       * ⚠️ 只把 `done` 改成 `true` 还不够、也**不能**只改前端：
       * 两侧必须同改（前端不判 `success` 就仍读不到原因）。
       * ⚠️ `failLogin` **顺手删掉占位条目**：授权 code 一次性、state 已清，
       * 该条目永远不会再拿到凭据 —— 与其余十二家的失败收尾一致
       *（原先不删，用户会看到一张「凭据未配置」的幽灵卡片）。
       */
      return { done: true, success: false, error: failure }
    }
    const credential = exchanged.credential
    /**
     * ⚠️⚠️ **标记「落库进行中」**（红队 P2 修法 + P4 修法的落点）。
     *
     * 从这一刻起、到落库阶段彻底结束（四个返回点各清一次）为止，
     * `isAbandonedOfficeAceLogin` 会**无条件**返回 false ⇒ 并发的
     * `account.list` **不可能**把这次登录判成「已中止」而删号。
     *
     * ⚠️ 为什么还需要 `pending` 本身（而不是只靠 `settling`）：`settling` 是
     *    `pending` 上的字段；若把 pending 删掉，收口会走「中间态缺失 ⇒ 已中止」
     *    那条腿。故 pending 必须活到落库结束 —— 两者是**一件事的两面**。
     *
     * ⚠️ 只翻转**现有对象**的字段（`pending` 是 `pendingOfficeAceState` 里的值，
     *    引用同一对象）⇒ 不引入第二份状态、也不需要重新 `set`。
     */
    pending.settling = true
    /**
     * ⚠️ **落库走 DSH 凭据库（标准范式）**：与 gemini / raccoon /
     *    minimax 的 `persistLogin(credential, { refName })` 同款 ——
     *    凭据按 `credentialRef` 索引 ⇒ 每个账号一份，互不覆盖。
     *    这是号池多账号能成立的根（自己写 session.json 的版本
     *    必然串号，2026-10-13 改造）。
     *
     * ⚠️ 它抛错**不等于没落库**（可能写成功后才抛，例如凭据库实现了写后校验）
     *    ⇒ 先看凭据在不在，**只有确实没有凭据**才判失败。
     */
    let accountLabel = credential.accountId ?? ''
    try {
      const persisted = await auths.officeace.persistLogin(credential, {
        refName: pending.credentialRef ?? entry.credentialRef,
        credentials: ctx.credentials as never,
      })
      accountLabel = persisted.accountId ?? credential.accountId ?? ''
    } catch (error) {
      // ⚠️ `persistLogin` 抛错**不等于没落库**（可能写成功后才抛）⇒ 交给
      //    `failLogin` 的通用判据（它先看凭据是否已落库）；返回 `undefined`
      //    就说明凭据在 ⇒ 按成功继续。
      const failure = await failLogin(accountId, error)
      // ⚠️ **落库阶段结束**才允许清 pending（P2/P4 修法）：失败收尾也要清，
      //    否则 `failLogin` 删掉条目后这条 pending 会一直挂着（内存泄漏 +
      //    让同 id 的后续登录读到旧 state）。
      pendingOfficeAceState.delete(accountId)
      if (failure !== undefined) return { done: true, success: false, error: failure }
    }
    /**
     * ⚠️⚠️ **落库之后若账号条目已被删除 ⇒ 立刻 unset 这份刚写下的凭据**
     * （Gitee issue IKM741 修法 B「有凭据、无账号」，2026-10-16 探针实测确证）。
     *
     * ## 为什么必须在**这里**收口（而不是像 A 档那样扫描全池）
     *
     * B 档的产生路径**精确且只有一个**（探针实测复现）：
     *
     * ```
     * 用户点「+ 新建账号」→ 占位条目就位 → 授权 → 宿主开始 persistLogin 落库
     *   ⇒ 用户**恰好在此刻**点了「删除」那张卡片
     *   ⇒ removeAccount 先 unset（此刻凭据还没写，是空操作）再删条目
     *   ⇒ persistLogin 随后才把凭据写进去
     *   ⇒ 结果：凭据在库里、而**没有任何账号条目引用它**
     * ```
     *
     * 探针实测的三个时点：落库开始时条目 = 1、删卡片后键 = `[]`、
     * 落库完成时条目 = **0** 而键 = `["OFFICEACE_ACCOUNT_…"]` —— 孤儿就此诞生，
     * 且**没有任何入口**会清理它（`removeAccount` 只 unset 有账号条目的 ref）。
     *
     * ## ⚠️ 为什么**不做**「启动时扫描全池清理孤儿凭据」
     *
     * 那样做会**误伤备份合并导入**：`importBackup` 是**先写凭据、后合并账号**
     * （`src/backup.ts` 的 `credentials.set` 循环 → `pool.mergeAccounts`），
     * 两者之间的窗口里，即将被合并进来的账号凭据**恰好长得和孤儿一模一样**。
     * 一个启动期的全量扫描会把它们删掉 ⇒ 用户导入备份后账号在、凭据没了。
     * ⇒ 「删除不可逆」这条铁律下，只在**孤儿刚产生的那一刻**按**本次登录的 ref**
     *    精确收口；存量孤儿不自动删（见下方「存量孤儿」注释）。
     *
     * ## ⚠️ 安全闸（与 `failLogin` 同源，**不另写一份判据**）
     *
     * 只有**确证**条目不存在（`poolEntryOf` 返回 `undefined`，**不是** `'unknown'`）
     * 才 unset。读不到池时什么都不做 —— 否则一次读池抖动就会把用户刚登好、
     * 账号也还在的凭据删掉。
     */
    const landedRef = pending.credentialRef ?? entry.credentialRef
    if (poolEntryOf(accountId) === undefined) {
      // ⚠️ **落库已结束** ⇒ 清 pending（P2 修法：这次登录不再"在途"）。
      pendingOfficeAceState.delete(accountId)
      try {
        await ctx.credentials.unset(credentialRef(landedRef))
        ctx.logger.info(
          `[jet-hub] officeace 登录完成时账号条目 ${accountId} 已被删除，`
          + `已回收刚写入的凭据 ${landedRef}（否则它会成为永不清理的孤儿凭据）`,
        )
      } catch (error) {
        ctx.logger.warn(
          `[jet-hub] officeace 回收孤儿凭据失败（${landedRef}）：${String(error)}`,
        )
      }
      // 条目已不存在 ⇒ 回填与 `login.poll` 的「账号已在」语义都不成立，
      // 如实回成功（凭据确实换到了），前端会刷新列表并看到该卡片已不在。
      return { done: true, success: true }
    }
    /**
     * ⚠️⚠️ **按云侧身份查重**（IKM741 追补，2026-10-16 **真机复现的真实缺陷**）。
     *
     * ## 症状（实测三条）
     *
     * 同一个华为号连登两次 ⇒ 号池出现**两张同账号卡片**，`accountId` / `modelAppKey` /
     * MaaS 网关**三项逐字符完全相同**（真实值**不入库**：`accountId` 是用户的**稳定身份标识**，
     * 哪怕截断也是泄露 —— 用 `acct-A…`/`acct-B…` 这类**纯代称**记录即可），
     * 只有 `credentialRef` 与 `refreshToken` 不同。
     *
     * ## 为什么必须治（不只是「多一张卡」）
     *
     * OfficeAce 的 `refresh_token` 是**一次性**的（模块头的 `STS5.1806 has been used` 教训）。
     * 两张同账号的卡各持一份 token，而**两者都会参与批量续期**
     *（`refreshAll` / `refreshAccountList` 只看 `refreshable`、**不看 `enabled`**，
     * 见 AGENTS.md 明令）⇒ 谁先续期谁赢，后到的那张 token **立刻作废**；
     * 若「重复卡」先跑，被废掉的恰恰是**那张可用卡** ⇒ 面板上表现为
     * 「账号突然凭证过期 / 积分查询失败」。用户 2026-10-16 截图里的第 3 张卡正是这一格。
     *
     * ## 处置（照 **zcode 范式**，三件事都要做）
     *
     * 1. **不删条目**：`login.poll` 靠「条目还在 + 凭据已写」判成功，删了会让它显示成
     *    「登录失败」，与事实**相反**（登录成功了，只是这个账号已存在）⇒ 只**停用 + 改名**，
     *    用户一眼能看出发生了什么、可自行删除；原来那条（`existingDuplicateId`）不动；
     * 2. **把新凭据转写到已有条目的 ref**：新凭据更新鲜，让那张**可用卡**保持最新
     *   （顺带回填它的 `expiresAt`）；
     * 3. **清掉重复条目自己的凭据**：否则两份一次性 token 会互相作废（上面那条危害）。
     *    ⚠️ 只有第 2 步**确认成功**才清 —— 否则宁可留着（凭据比「干净」重要，
     *    且 unset **不可逆**）。
     *
     * ⚠️ 判重字段是凭据里的 `accountId`（云侧下发的账号身份）。缺失 ⇒ **放弃去重**
     *    （`findAccountIdByIdentityField` 对空值直接返回 `''`），**不猜**。
     * ⚠️ 该方法返回的**可能是自己**（新条目是追加的；老条目若缺该字段会被跳过）——
     *    「返回自己」即「无重复」，与 zcode 同一读法。
     *
     * ⚠️⚠️ **读池失败必须与「无重复」分开**（我第一版把它 `.catch(() => '')` 吞了，
     *    当场被 `login-poll-terminal-failure.spec.ts` 的替身池打红 —— 那正是这行的价值）：
     *    - 「**确证**无重复」(`''`) ⇒ 正常回填；
     *    - 「**读不到**」(抛错 / 替身池没这个方法) ⇒ 记 warn 后**照常回填**，
     *      不当成重复 —— 依赖不可用不该改变登录结论（与 `poolEntryOf` 的
     *      `'unknown'` 同一条取向：读不到 ≠ 没有）。
     *
     * ⚠️ **这条语义由「初值 + 只在成功时赋值」承担，刻意不加 `duplicateLookupFailed`
     *    之类的额外闸门**（2026-10-17 变异验证实测）：我第一版加过，它**与没有它
     *    逐字节等价**（catch 里不赋值 ⇒ 变量仍是 `''` ⇒ 后面 `length > 0` 本就为假）
     *    —— 独立审计会把这种"看着像防御、实际无牙"的码记为**死代码**。
     *    可观测性交给下面 catch 里的 warn（用例 ⑧ 锁「登录结论不受影响」）。
     */
    const cloudId = typeof credential.accountId === 'string' ? credential.accountId : ''
    let existingDuplicateId = ''
    if (cloudId.length > 0) {
      try {
        existingDuplicateId = await pool.findAccountIdByIdentityField(OFFICEACE.id, 'accountId', cloudId, accountId)
      } catch (error) {
        ctx.logger.warn(
          `[jet-hub] officeace 查重失败（按 accountId 读账号池）⇒ 本次**不做去重**、照常回填：${String(error)}`,
        )
      }
    }
    if (existingDuplicateId.length > 0 && existingDuplicateId !== accountId) {
      const existingEntry = pool.findAccount(existingDuplicateId)
      const existingDuplicateRef = existingEntry?.credentialRef ?? ''
      /**
       * ⚠️⚠️ **命中一张「已停用」的原卡时，不能让新卡也停用**（2026-10-17 独立审计的 P2）。
       *
       * 症状（两个提交都复现）：用户**手动停用**某张 OfficeAce 卡片（既有语义：
       * 不参与自动选号）之后，用**同一个华为号**重新登录 ⇒ 查重命中那张停用卡
       * ⇒ 新条目也被置 `enabled: false` ⇒ 池里**零可用卡**，而 `login.poll` 报
       * `{done:true, success:true}`（用户以为登好了，实际该渠道没有可用账号 ——
       * 若它是唯一账号，模型选择器会因门控整组消失）。
       *
       * ⚠️ `findAccountIdByIdentityField` **刻意不看 `enabled`**（那是 zcode 的正确性
       * 要求：停用账号仍占位、重复添加仍是重复）⇒ **不能改那个方法**，判据补在这里。
       *
       * 处置（采纳审计推荐的方案 ①，语义 =「用户想要这个号可用」）：
       * 反转为「**新卡可用、老卡标重复并停用**」；凭据仍转写到新卡（它是本次登录
       * 刚换的、最新鲜的那份）。
       */
      const existingDisabled = existingEntry !== undefined && existingEntry.enabled === false
      let handedOver = false
      const handoverRef = existingDisabled ? landedRef : existingDuplicateRef
      if (handoverRef.length > 0) {
        try {
          await auths.officeace.persistLogin(credential, {
            refName: handoverRef,
            credentials: ctx.credentials as never,
          })
          handedOver = true
          await pool.updateAccount(existingDisabled ? accountId : existingDuplicateId, {
            refreshable: true,
            expiresAt: new Date(credential.expiresAt).getTime(),
          })
        } catch (error) {
          ctx.logger.warn(
            `[jet-hub] officeace 重复账号：新凭据转写回 ${handoverRef} 失败`
            + `（保留重复条目自己的凭据，不做不可逆清理）：${String(error)}`,
          )
        }
      }
      // ⚠️ 只有「把凭据交给**另一张**卡」时才清本卡的凭据；反转形态下凭据
      //    本来就留在本卡（`handoverRef === landedRef`），**不能 unset 自己**。
      if (handedOver && handoverRef !== landedRef) {
        try {
          await ctx.credentials.unset(credentialRef(landedRef))
        } catch (error) {
          ctx.logger.warn(
            `[jet-hub] officeace 重复账号：清重复凭据 ${landedRef} 失败`
            + `（无害：那张卡已停用、不参与选号；只是它若被续期会白失败一次）：${String(error)}`,
          )
        }
      }
      if (existingDisabled) {
        /** 反转：老卡退位（标重复 + 停用），新卡承接可用性。 */
        ctx.logger.warn(
          `[jet-hub] officeace 该账号（accountId=${cloudId.slice(0, 8)}…）的原卡片 ${existingDuplicateId}`
          + `**已被用户停用** ⇒ 改为「新卡 ${accountId} 可用、原卡标重复并停用」`
          + '（否则会出现「登录报成功但该渠道零可用卡」）',
        )
        await pool.updateAccount(existingDuplicateId, {
          nickname: `OfficeAce ${accountLabel.slice(0, 8)}（重复，已停用）`,
          enabled: false,
        }).catch((error: unknown) => {
          ctx.logger.warn(`[jet-hub] officeace 原卡片改标失败（${existingDuplicateId}）：${String(error)}`)
        })
        await pool.updateAccount(accountId, {
          nickname: `OfficeAce ${accountLabel.slice(0, 8)}`,
          enabled: true,
        }).catch((error: unknown) => {
          ctx.logger.warn(`[jet-hub] officeace 新卡片启用失败（${accountId}）：${String(error)}`)
        })
        pendingOfficeAceState.delete(accountId)
        return { done: true, success: true }
      }
      ctx.logger.warn(
        `[jet-hub] officeace 该账号（accountId=${cloudId.slice(0, 8)}…）已存在于 ${existingDuplicateId}：`
        + `新条目 ${accountId} 已停用${handedOver ? '、新凭据已转写回原账号' : ''}（不参与选号）`,
      )
      await pool.updateAccount(accountId, {
        nickname: `OfficeAce ${accountLabel.slice(0, 8)}（重复，已停用）`,
        enabled: false,
      }).catch((error: unknown) => {
        ctx.logger.warn(`[jet-hub] officeace 重复条目停用失败（${accountId}）：${String(error)}`)
      })
      // ⚠️ **落库已结束** ⇒ 清 pending（P2 修法）。
      pendingOfficeAceState.delete(accountId)
      return { done: true, success: true }
    }

    /**
     * **回填展示字段**：失败**不改变登录结论**（凭据已落盘），只记日志。
     *
     * ⚠️ 池里的 `refreshable` / `expiresAt` 是凭据的镜像，下一轮 `refreshAll`
     *    对账会自愈（见 `src/expiry-sync.ts`），故这里**绝不**因回填失败去删账号。
     */
    try {
      await pool.updateAccount(accountId, {
        nickname: accountLabel.length > 0 ? `OfficeAce ${accountLabel.slice(0, 8)}` : accountId,
        refreshable: true,
        // ⚠️ **必须回填 expiresAt**（与 gemini / zcode 同款）：漏写时
        //    卡片「有效期」永远显示「未知」（真实症状 2026-10-13，
        //    用户重登成功后面板仍显示未知）。STS 寿命 2 小时，
        //    `credential.expiresAt` 是 ISO 字符串。
        expiresAt: new Date(credential.expiresAt).getTime(),
      })
    } catch (error) {
      ctx.logger.warn(
        `[jet-hub] officeace 登录成功但回填账号条目失败（凭据已在，不判失败）：${String(error)}`,
      )
    }
    // ⚠️ **落库已结束** ⇒ 清 pending（P2 修法）。放在最后而不是最初：
    //    在此之前任何一次 `account.list` 都必须能看出这次登录"在途"。
    pendingOfficeAceState.delete(accountId)
    return { done: true, success: true }
  }

  /**
   * 执行一次 AStudio 微信扫码登录轮询与凭据交换。
   */
  async function exchangeAstudioScanLogin(
    accountId: string,
    entry: { credentialRef: string },
    pending: PendingAstudioScanState,
  ): Promise<{ done: boolean; success?: boolean; error?: string }> {
    const scanResult = await pollAstudioWechatScan(pending.fd, {
      fetcher: auths.astudio.fetchImpl,
    }).catch(() => ({ status: 'pending' as const }))
    if (scanResult.status === 'pending') {
      return { done: false }
    }

    if (scanResult.status === 'unbound' || scanResult.status === 'error') {
      const msg = scanResult.message || '微信扫码登录已失效或失败，请重新发起登录'
      const failure = await failLogin(accountId, new Error(msg))
      pendingAstudioScanState.delete(accountId)
      return { done: true, success: false, error: failure ?? msg }
    }

    if (scanResult.status === 'scanned') {
      const bound = await bindAstudioWechatSession(pending.fd, scanResult.account, {
        fetcher: auths.astudio.fetchImpl,
      })
        .then(() => true)
        .catch(() => false)
      if (!bound) {
        ctx.logger.warn(`[jet-hub] AStudio wechat session bind returned non-ok for ${accountId}`)
      }

      let credential: AstudioCredential
      try {
        credential = await auths.astudio.completeLogin(
          scanResult.account,
          pending.credentialRef ?? entry.credentialRef,
        )
      } catch (error) {
        const failure = await failLogin(accountId, error)
        pendingAstudioScanState.delete(accountId)
        if (failure === undefined) return { done: true, success: true }
        return { done: true, success: false, error: failure }
      }

      pendingAstudioScanState.delete(accountId)
      try {
        await pool.updateAccount(accountId, {
          nickname: astudioAccountNickname(credential, accountId),
          expiresAt: undefined,
          refreshable: isAstudioRefreshable(credential),
        })
      } catch (error) {
        ctx.logger.warn(`[jet-hub] astudio 回填账号条目失败：${String(error)}`)
      }
      return { done: true, success: true }
    }

    return { done: false }
  }

  /**
   * 用量徽标的显示偏好（`$DSH_HOME/jet-hub/ui-preferences.json`）。
   *
   * ⚠️ 与账号池**分开**的独立文档：`state.json` 是整体替换语义，同机另一条工作区
   * 里的旧版本代码整体重写它时不会带上不认识的键 —— 理由与后果见
   * `badge-preferences.ts` 的文件头。
   */
  const badgePreferences = createBadgePreferenceStore(ctx)

  /**
   * 「默认取最强思考档」偏好（独立文档 `reasoning-preferences.json`，2026-11-11）。
   *
   * ⚠️ 与 `index.ts` 里接线给 `configureStrongestReasoningEnabled` 的**不是同一个
   * 实例**：两处各自 `createReasoningPreferenceStore(ctx)`，但都读写**同一个文件**、
   * 且 `index.ts` 那侧是**每次现读**（回调）⇒ 这里写完盘，下一轮请求立刻读到新值。
   * 刻意不共享实例是既有的做法（`createProviderCredits` 也是两处独立调用，见
   * 其注释「两处是两个独立调用，语义相同、不共享状态」）：这里更简单，因为
   * 唯一的状态就在磁盘上。
   */
  const reasoningPreferences = createReasoningPreferenceStore(ctx)

  /**
   * 「新建账号时自动打开浏览器授权页」偏好（独立文档 `login-preferences.json`，2026-11-23）。
   *
   * ⚠️ 与 `index.ts` 里接线给 `configureAutoOpenBrowserEnabled` 的**不是同一个
   * 实例**，但都读写**同一个文件**、缓存按路径共享 ⇒ 这里写完盘，宿主闸门
   * （`login.ts` / raccoon 授权页）下一轮立刻读到新值，**不必重启**。
   */
  const loginPreferences = createLoginPreferenceStore(ctx)

  /**
   * 「每日首次启动自动签到」（独立文档 `auto-checkin.json`）。
   *
   * ⚠️ **不维护第二份「哪些渠道能签到」的名单**：判据交给下面的 `claim` ——
   * `credits.claimAll` 对不支持的渠道会**不发上游请求**就返回明确错误，本执行体
   * 把它计为「跳过」。客户端的能力表（`credits-capabilities.js`）仍是唯一权威。
   *
   * ⚠️ 「有账号的渠道」由账号池派生（`pool.listAllAccounts()` 只是同步内存副本
   * 的异步外壳），不遍历**没有账号**的那些渠道 —— 那些调下去只会拿到空结果。
   */
  const autoCheckin = createAutoCheckin({
    store: createAutoCheckinStore(ctx),
    listProviderIds: async () => {
      const accounts = await pool.listAllAccounts()
      const candidates = [...new Set(accounts.map((entry) => entry.provider))].sort()
      return selectCheckinProviders(
        pool,
        candidates,
        autoCheckin.state().onlyOpenProviders,
        (message) => ctx.logger?.warn?.(message),
      )
    },
    hasAccountCandidates: async () => (await pool.listAllAccounts()).length > 0,
    claim: (provider) =>
      handleMethod('credits.claimAll', { provider }).then((result) => {
        // ⚠️ 自动签到路径**绕过**了 RPC 请求入口那处清理（它直接调 `handleMethod`）
        //    ⇒ 必须在这里也清一次，否则「启动时自动签到成功 → 用户马上用 auto」
        //    仍会撞上缓存里的 `UNUSABLE`（见 `ModelCatalogSource.clearExpiryCache`）。
        modelAdapters?.['aggregate']?.clearExpiryCache?.()
        return result as BadgeRpcResult<RpcCreditsClaimAllResponse>
      }),
    /**
     * ★★ **自动签到领到新积分后强刷余额**（2026-12-12 独立对抗审计 P2，issue #241 的另一半）。
     *
     * ## 为什么直接在这里调端点（不需要给客户端发信号）
     *
     * 自动签到与余额缓存**都在宿主进程里**：本文件装配执行体（`createAutoCheckin`），
     * `src/balance-cache.ts` 是同一进程的共享缓存。故这里直接调**同一个**
     * `credits.balances` 端点、带**同样的** `{ force: true, afterMutation: true }`
     * 载荷 —— 与手动一键签到（客户端 `checkinAll`）**逐字同一条代码路径**：
     * `afterMutation` 屏障、`force` 强刷、只对真领到的渠道刷，全部复用，零复制。
     * 客户端下一次读余额（打开面板 / 切渠道 / 手动刷新）就命中新值。
     *
     * ## 超时与失败纪律
     *
     * - `handleMethod` 的第三个形参在现实现里**未被使用**（命名 `_signal`），
     *   只传 `AbortSignal` 不会真的中止请求 ⇒ 要「不拖住自动签到」只能自己 race
     *   一个**带 `clearTimeout` 的上限**（`AbortSignal.timeout()` 给不了句柄，
     *   每轮会留一个孤儿定时器）。
     * - 失败/超时**只记日志**：余额是只读刷新，绝不能影响签到结果与水位线
     *   （水位线没推进 ⇒ 下一轮重打**写操作**签到，代价高得多）。
     */
    refreshBalances: createCheckinBalanceRefresh(
      (method, payload) => handleMethod(method, payload),
      (message) => ctx.logger?.warn?.(message),
    ),
    warn: (message) => ctx.logger?.warn?.(message),
  })
  // 启动时排定一轮（延迟 30s；内部自己判开关与「今天是否已跑」）。
  autoCheckin.start()
  /**
   * ⚠️ `ctx.effect` 必须**可选调用**：本文件此前没用过它，而大量单测的 ctx 桩是
   * 最小化的（没有 `effect`）—— 直接调用会让 138 条无关用例报
   * `ctx.effect is not a function`（2026-10-02 实测到）。真实宿主里它一定存在，
   * 故这里的降级只影响桩环境，不影响生产环境的清理语义。
   */
  ctx.effect?.(() => () => autoCheckin.stop(), 'jet-hub: auto checkin')

  /**
   * 用量徽标读数服务（宿主侧 TTL 缓存 + 只保留启用账号 + 附加订阅读数）。
   *
   * ⚠️ **取数直接复用内部 `handleMethod`**，不另写 provider 分派：
   * `credits.balances` 的分派（Task 3 后是 `credits` 表查表 + opencode / qoder
   * 两个特例；此前是 12 段 `if`）是唯一口径 —— 含 codearts 的
   * 「Token 计费账户」文案、zcode 的逐桶折算等，复制一份必然漂移。
   * 第三个参数是 `AbortSignal` 且在当前实现里未被使用，故这里传 `undefined`
   *（该形参是下划线命名 = 有意未用）。
   *
   * ⚠️ 订阅窗口**只对 Cline** 存在（能力矩阵里的 `subscriptionQuota`）—— 这个
   * 「哪个渠道有窗口」的判断留在装配层，`usage-badge.ts` 因此不认识任何具体渠道。
   */
  const usageBadge = createUsageBadge({
    // ⚠️ `accountIds` 原样透传（2026-10-15，规格 §7-8）：徽标只要启用账号的读数。
    //    ⚠️ **省略时不得传 `undefined` 之外的键**：端点以「键存在与否」区分
    //    「查全部」与「查空集」—— `accountIds: undefined` 会被 JSON 丢掉，
    //    故两种写法在这里等价（但显式展开更安全，见下面那行）。
    collectBalances: (provider, accountIds) =>
      handleMethod('credits.balances', {
        provider,
        ...accountIds === undefined ? {} : { accountIds: [...accountIds] },
      }).then((raw): BadgeRpcResult<RpcCreditsBalancesResponse> => {
        /**
         * ★★ **统一在此补 `locked`**（用户 2026-11-18 报障的修法）。
         *
         * ## 缺陷
         *
         * 客户端「可用积分 = 短期 + 临期」的显示依赖 `value.locked`，
         * 但 `credits.balances` 的**六个返回分支**（表分派 / qoder / officeace /
         * 各特例 / 无账号 / 默认）**没有任何一个回传它**
         * ⇒ `value.locked` 恒 `undefined`
         * ⇒ 用户明明在面板里锁定了永久积分，胶囊与弹窗右上角的「可用/总」
         *    却始终不显示（本次报障）。
         *
         * ## 为什么补在这里而不是六个分支各加一行
         *
         * 六个分支分散在 9380~9840 行、形态各异（`satisfies` / 裸对象 /
         * 空数组早退）。逐处加必然漏（本仓反复记录过这种形态）。
         * 而 `collectBalances` 是**徽标读数的唯一入口** ⇒ 在这里包一层
         * 一次性覆盖全部路径。
         *
         * ⚠️ 只对 `ok: true` 且有 `value` 的结果注入；失败结果原样返回
         *    （失败时前端本就退回「用量不可用」，不该凭空补字段）。
         * ⚠️ `locked` 用**同一次 read** 从 pool 取，与选号层同源
         *    （`pool.permanentLocked` 是进程内缓存，读它不产生 IO）。
         */
        const result = raw as BadgeRpcResult<RpcCreditsBalancesResponse>
        if (result.ok === true && result.value !== null && typeof result.value === 'object') {
          return {
            ...result,
            value: { ...result.value, locked: pool.permanentLocked(provider) === true },
          }
        }
        return result
      }),
    collectQuota: (provider) =>
      provider === CLINE.id
        ? handleMethod('cline.quota', { provider }) as Promise<BadgeRpcResult<RpcClineQuotaResponse>>
        : undefined,
    listAccounts: (provider) => pool.listAccountsByProvider(provider),
    /**
     * ★ 「锁定永久积分」状态（2026-11-18 补，用户报障）。
     *
     * 客户端「可用积分 = 短期 + 临期」用它决定是否显示「可用/总」。
     * ⚠️ `pool.permanentLocked` 读的是**进程内缓存**（`permanentLockCache`），
     *    不产生 IO，可以放心在每次徽标读数时调用。
     * ⚠️ 与 `collectBalances` 那层注入**双保险**：那层覆盖 `credits.balances`
     *    直连调用方，这层覆盖徽标快照（`usageBadge.read` 走的是自己的
     *    `loadSnapshot`）。两条路都要有，否则面板与胶囊显示不一致。
     */
    readLocked: (provider) => pool.permanentLocked(provider) === true,
    readPreference: () => badgePreferences.load(),
    readAutoCheckin: () => autoCheckin.state(),
    warn: (message) => ctx.logger?.warn?.(message),
  })

  connection.fetch.register({
    path: JET_HUB_API_PATH,
    methods: ['POST'],
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 })
      }
      const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }

      let message: Record<string, unknown>
      try {
        message = await request.json() as Record<string, unknown>
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }

      const rpcId = typeof message.rpcId === 'string' ? message.rpcId : 'invalid-request'
      const call = message.payload as Record<string, unknown> | undefined
      if (
        message.type !== 'client-request' || typeof message.rpcId !== 'string'
        || message.method !== JET_HUB_ENDPOINT
        || !call || typeof call.method !== 'string'
        || !Object.prototype.hasOwnProperty.call(call, 'payload')
      ) {
        return reply(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'Invalid Jet Hub management request.' } })
      }

      try {
        const result = await handleMethod(call.method as string, call.payload, request.signal)
        // ⚠️ 领取成功后清**临期折算缓存**（见 `ModelCatalogSource.clearExpiryCache`
        //    的长注释）：zcode 的每日额度要先领取才进 `balances` 桶，而「余额为 0」
        //    现在会被折算成 `UNUSABLE` 并被缓存 60 秒 ⇒ 不清就会让用户「签到成功了，
        //    但 60 秒内 auto 仍说没有可用候选」。
        if (call.method === 'credits.claimAll') {
          modelAdapters?.['aggregate']?.clearExpiryCache?.()
        }
        return reply(rpcId, result)
      } catch (error) {
        // 必须返回规范的 RPC 错误响应（而不是裸 500 文本），
        // 否则客户端 unwrapRpcResult 无法识别错误，表现为"点击无反应"。
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`[jet-hub] ${String(call.method)} failed: ${message}`)
        return reply(rpcId, {
          ok: false,
          error: {
            // ⚠️ **保留底层错误码**（2026-11-05 四审契约 P2-2）：
            // `EACCES`（改权限）/ `ENOENT`（文件不在）/ `EISDIR` /
            // `SyntaxError`（文档损坏）的用户动作**完全不同**，全塌成
            // `handler-failed` 会让客户端无法分支处理，也只能给出「未知故障」。
            // ⚠️ 客户端目前对 `handler-failed` **零分支**（`grep` 只命中本仓
            // src 的注释）⇒ 这是纯增量，不会破坏既有契约。
            code: (error as NodeJS.ErrnoException)?.code ?? 'jet-hub/handler-failed',
            message,
          },
        })
      }
    },
  })

  /**
   * 载体页要用的 captcha 配置：**远端优先、拉不到就兜底**。
   *
   * ⚠ 远端那次请求**不是**在 GET 处理里现加的额外开销 —— `fetchCaptchaConfig()`
   * 自带 60 秒 TTL 缓存（`src/zcode-auth.ts` 的 `captchaConfigCacheInstance`），
   * 与推理侧 `index.ts` 走的是同一份缓存实例。
   * ⚠ 拉不到（无凭据 / 网络失败 / 该形态的 zcode 实例没有这个方法）一律回落
   *   `ZCODE_CAPTCHA_FALLBACK`：载体页**必须**给得出去。回 500 的话，client 那边
   *   表现为「导航成功但没有 `window.__zcodeCaptcha`」，比配置旧一点难查得多。
   */
  async function carrierCaptchaConfig(): Promise<ZcodeCaptchaConfig> {
    try {
      const remote = await zcode.fetchCaptchaConfig()
      return remote ?? ZCODE_CAPTCHA_FALLBACK
    } catch {
      return ZCODE_CAPTCHA_FALLBACK
    }
  }

  /**
   * 内部载体的载体页（**旧路由：已不是 guest 的入口**，见下面的取证）。
   *
   * ## ⚠⚠ 它**不可能**被 `<webview>` guest 加载（评审 C1/C2，2026-10-02 实测取证）
   * 这条路由挂在应用自己的 host 上，而桌面版主进程对 guest 有两道硬闸
   * （DSH Desktop 0.2.0-rc.2，`resources/app.asar/lib/main.js`）：
   * - `allowedNavigation(value)` = http(s) + 无账号密码 + `!isApplicationHost(url)`；
   * - `isApplicationHost(url)` = **`url.port === host.port` 且（主机相同或回环）**；
   * - `configureSession().onBeforeRequest` 对命中者直接 `callback({ cancel: true })`；
   * - guest 的 partition 是 `dsh-sidebar-browser-${randomUUID()}`（**无 `persist:`**），
   *   Host 的会话 cookie 在 `defaultSession` 里 ⇒ 即便加载到了也过不了 `/api/*` 的认证。
   *
   * ⇒ 内部载体的真正入口是**独立回环端口上的小服务**
   * （`src/captcha-carrier-server.ts`，地址由 `captcha.carrierUrl` 这条 RPC 给）。
   *
   * ## 那为什么还留着这条
   * ① 它是**手工诊断**用的：web 版下 GUI 就是 `http://127.0.0.1:<port>`，
   *   在浏览器标签里直接打开这一页可以验证「载体页本身能不能产 param」；
   * ② 表达式只有这一份（`buildCarrierPageHtml`），删路由不会让逻辑分叉；
   * ③ 保留 = 不破坏既有 `CAPTCHA_CARRIER_PATH` 契约（`tests/unit/zcode-carrier-rpc.spec.ts`）。
   * ⚠ **别再把 client 导航指回这里** —— 那正是评审 C1/C2 指出的「收益恒为 0」的成因。
   *
   * ⚠ 只读、无凭据：这条 GET 不接收任何参数，输出里不含 JWT / token；
   *   产出的 param 由 guest 自己经 `captcha.contribute` 回传，**不**经这条路由。
   */
  connection.fetch.register({
    path: CAPTCHA_CARRIER_PATH,
    methods: ['GET'],
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      /**
       * ⚠ 真实挂载下这条**永远轮不到**：dsh 的分发器按 `methods` 集合筛过才调本 handler
       * （`@deepseek-ai/dsh-client-connection` 里 `fetchRoutes.get(pathname)` +
       * `methods.has(request.method)`）。留着它不是防御性装饰，是为了**不依赖挂载假设**：
       * 直接调 handler 的用例（本仓库的 connection 替身就是这么跑的）要能自己判 405，
       * 且将来有人把 `methods` 放宽成含 POST 时，这里不会静默把 RPC 流量当页面接走。
       */
      if (request.method !== 'GET') {
        return new Response('method not allowed', { status: 405 })
      }
      const html = buildCarrierPageHtml(await carrierCaptchaConfig())
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          // 每次都现渲染：配置跟着远端 60 秒 TTL 变，缓存这份只会让载体页拿旧 SceneId。
          'cache-control': 'no-store',
        },
      })
    },
  })

  /**
   * 给 `account.list` 的返回项补上**只存在于凭据里**的展示字段（账号名 / 手机号）。
   *
   * ## 为什么只能在 RPC 层补
   *
   * 账号池（`jet-hub/state.json`）的条目只有 `id`/`provider`/`nickname`/
   * `credentialRef` 等字段，**没有**账号名与手机号 —— 它们在**凭据**里
   * （`user_info.displayName` 与由 17 位 `user_id` 派生的手机号）。
   * 且 `sanitizeAccounts`（`src/jet-hub-store.ts`）只保留三个字段，
   * 写回池也会被丢掉。故每次列表时从**各账号自己的 ref** 现读。
   *
   * ## ⚠ 只对 zcode 做，且逐条独立失败
   *
   * - 只认 `zcode`：其余 11 个 provider 的凭证形状不同，通读一遍纯属浪费
   *   （`account.list` 是进面板就发的热路径）。
   * - 单条解析失败**不影响整行**：拿不到就不补字段，绝不让账号列表整体失败
   *   （列表可用性远比这两个展示字段重要）。
   *
   * ## 取值顺序：先信凭据里已存的，再现场派生
   *
   * 新凭据由 `startLogin` 直接写入 `account_name` /
   * `phone`；**旧凭据**（本次改动之前登录的）没有这两个字段，故现场兜底：
   * 手机号从 `user_id` 派生、账号名回退到**不像占位串**的 `account_label`。
   */
  async function enrichAccountIdentity(
    accounts: readonly ProviderAccountStatus[],
    provider: string,
  ): Promise<ProviderAccountStatus[]> {
    if (provider === ZCODE.id) return enrichZcodeIdentity(accounts)
    if (provider === 'codearts') return enrichCodeartsIdentity(accounts)
    // Qoder：卡片要知道该账号是否已存网页会话（只下发布尔，不下发 Cookie）。
    if (isQoderFamily(provider)) return withQoderWebSessionFlag(accounts, ctx.credentials)
    // ⚠️⚠️ **本 fork 独有**（modelscope，2026-10-17）：卡片要显示**打码**的
    //    API Key 并提供「编辑」入口（`modelscope.setApiKey`）。
    //    ⚠️ **只下发打码串，绝不下发明文** —— 凭据经 RPC 明文下发等于把它
    //    摊到客户端的 devtools / 日志 / 崩溃上报里（本仓库对凭据一贯的要求）。
    //    ⚠️ 打码在**宿主**做完（`maskModelscopeKey`）而不是客户端：
    //    两端各写一份打码必然漂移，且客户端那份一旦漏判形状就会回显原文。
    if (provider === MODELSCOPE.id) {
      const out: ProviderAccountStatus[] = []
      for (const account of accounts) {
        try {
          const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
          if (!resolved) { out.push(account); continue }
          const parsed = JSON.parse(resolved.value) as { access_token?: unknown }
          const masked = typeof parsed.access_token === 'string'
            ? maskModelscopeKey(parsed.access_token)
            : ''
          out.push({ ...account, ...(masked === '' ? {} : { modelscopeKeyMask: masked }) })
        } catch {
          // 凭据损坏/未配置：保留原条目（卡片的「积分」栏会自行报错说明）。
          out.push(account)
        }
      }
      return out
    }
    // ⚠️⚠️ **本 fork 独有**（qiniu，2026-10-29）：与 modelscope 同款 —— 卡片要显示
    //    **打码**的 API Key 并提供「编辑」入口（`qiniu.setApiKey`）。
    //    ⚠️ **只下发打码串，绝不下发明文**（凭据经 RPC 明文下发等于把它摊到客户端
    //    的 devtools / 日志 / 崩溃上报里）。⚠️ 打码在**宿主**做完（`maskQiniuKey`）
    //    而不是客户端：两端各写一份必然漂移，且客户端那份一旦漏判形状就会回显原文。
    if (provider === QINIU.id) {
      const out: ProviderAccountStatus[] = []
      for (const account of accounts) {
        try {
          const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
          if (!resolved) { out.push(account); continue }
          const parsed = JSON.parse(resolved.value) as { access_token?: unknown }
          const masked = typeof parsed.access_token === 'string'
            ? maskQiniuKey(parsed.access_token)
            : ''
          out.push({ ...account, ...(masked === '' ? {} : { qiniuKeyMask: masked }) })
        } catch {
          // 凭据损坏/未配置：保留原条目（卡片自行报错说明）。
          out.push(account)
        }
      }
      return out
    }
    // ⚠️⚠️ **本 fork 独有**（monkeycode，2026-11-02）：与 qiniu 同款 —— 卡片要显示
    //    **打码**的 API Key 并提供「编辑」入口（`monkeycode.setApiKey`）。
    //    ⚠️ **只下发打码串，绝不下发明文**（凭据经 RPC 明文下发等于把它摊到客户端
    //    的 devtools / 日志 / 崩溃上报里）。
    //    ⚠️ 顺带下发 `monkeycodeHasSession`：客户端拿不到凭据，「有没有 web 会话」
    //    必须由宿主算好 —— 让客户端按 `oma_` 前缀自己猜判据，两端必然漂移。
    //    ⚠️ 2026-11-02 三审 F🟡-9：本处原还写「下发 `monkeycodeChannel`」。
    //    那个字段在拆站时**已删**（一个账号只可能属于其中一个 provider），
    //    这里实际只下发 `monkeycodeKeyMask` 与 `monkeycodeHasSession`。
    if (provider === MONKEYCODE.id || provider === MONKEYCODE_INTL.id) {
      const out: ProviderAccountStatus[] = []
      for (const account of accounts) {
        try {
          const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
          if (!resolved) { out.push(account); continue }
          const parsed = parseMonkeycodeCredential(resolved.value)
          if (parsed === undefined) { out.push(account); continue }
          const masked = maskMonkeycodeKey(parsed.access_token)
          out.push({
            ...account,
            ...(masked === '' ? {} : { monkeycodeKeyMask: masked }),
            monkeycodeHasSession: typeof parsed.session_cookie === 'string'
              && parsed.session_cookie.length > 0,
          })
        } catch {
          // 凭据损坏/未配置：保留原条目（卡片自行报错说明）。
          out.push(account)
        }
      }
      return out
    }
    // ⚠️⚠️ **本 fork 独有**（baizhi，2026-11-02）：与 qiniu / monkeycode 同款 ——
    //    卡片要显示**打码**的 API Key 并提供「编辑」入口（`baizhi.setApiKey`）。
    //    ⚠️ **只下发打码串，绝不下发明文**（凭据经 RPC 明文下发等于把它摊到
    //    客户端 devtools / 日志 / 崩溃上报里）。
    if (provider === BAIZHI.id) {
      const out: ProviderAccountStatus[] = []
      for (const account of accounts) {
        try {
          const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
          if (!resolved) { out.push(account); continue }
          const parsed = parseBaizhiCredential(resolved.value)
          if (parsed === undefined) { out.push(account); continue }
          const masked = maskBaizhiKey(parsed.access_token)
          const hasSession = typeof parsed.session_cookie === 'string' && parsed.session_cookie.length > 0
          out.push({
            ...account,
            ...(masked === '' ? {} : { baizhiKeyMask: masked }),
            baizhiHasSession: hasSession,
          })
        } catch {
          // 凭据损坏/未配置：保留原条目（卡片自行报错说明）。
          out.push(account)
        }
      }
      return out
    }
    return [...accounts]
  }

  /** ZCode 专有的身份补全（自 `enrichAccountIdentity` 原样搬出，见其文档）。 */
  async function enrichZcodeIdentity(accounts: readonly ProviderAccountStatus[]): Promise<ProviderAccountStatus[]> {
    const out: ProviderAccountStatus[] = []
    for (const account of accounts) {
      try {
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (!resolved) { out.push(account); continue }
        const credential = JSON.parse(resolved.value) as ZcodeCredential
        const accountName = typeof credential.account_name === 'string'
          && credential.account_name.trim().length > 0
          ? credential.account_name.trim()
          // 旧凭据没有 account_name：只有 `account_label` 不是占位串时才能当名字用。
          // `id:xxxxxx` 与 `设备xxxxxxxx` 都是兜底产物，展示它们等于没展示。
          : (typeof credential.account_label === 'string'
            && credential.account_label.trim().length > 0
            && !/^id:/.test(credential.account_label)
            && !/^设备/.test(credential.account_label)
            ? credential.account_label.trim()
            : undefined)
        const phone = typeof credential.phone === 'string' && credential.phone.trim().length > 0
          ? credential.phone.trim()
          : phoneFromUserId(credential.user_id)
        out.push({
          ...account,
          ...(accountName !== undefined ? { accountName } : {}),
          ...(phone !== undefined ? { phone } : {}),
        })
      } catch {
        // 凭据损坏/未配置：保留原条目（这些账号在卡片上会由额度那一栏报错说明）。
        out.push(account)
      }
    }
    return out
  }

  /**
   * CodeArts 专有的身份补全：真实 IAM 用户名。
   *
   * ## 为什么必须在 RPC 层补，而不是写进账号池
   *
   * 账号池条目（`~/.dsh/jet-hub/state.json`）只有 `id`/`provider`/`nickname`/
   * `credentialRef` 等字段，而登录时写进去的是**占位**池 id（`codearts-xxxxxxxx`）。
   * 卡片渲染走 `nickname || id`，占位串非空 ⇒ 真名**永远显示不出来**。
   * 而名字只在**凭据**里（`refresh_token` 的 `user_profile`，见
   * `src/codearts-identity.ts`）。
   *
   * ## ⚠️ 只改**本次列表的返回值**，不写池
   *
   * 这是与 `enrichZcodeIdentity` 同款的取舍，也是本改动能「零迁移」的原因：
   * - **不写 `state.json`** ⇒ 不存在「旧进程下次落盘把回填盖回去」那个坑
   *   （本仓库在 trae/lobsterai 的昵称回填上踩过，见 `providers-buddy.md` 末节）；
   * - **不需要启动期 `repairAccountNicknames`** ⇒ 少一条会污染用户数据的写路径；
   * - 存量账号（本机 9 个）与将来登录的账号**走同一条代码**。
   *
   * ## 三条纪律
   *
   * 1. **只改「占位昵称」那一格**：`nickname === id` 才动。用户手动改过昵称
   *    （`account.update`，值是任意字符串）时**原样返回、连凭据都不读** ——
   *    否则会把用户起的名字覆盖成 IAM 用户名，属无谓且有害的写入；
   * 2. **逐条独立失败**：凭据读不到 / JSON 坏 / 解不出名字 ⇒ 保留原条目
   *    （卡片回落显示 id）。列表可用性远比这一个展示字段重要；
   * 3. **同时给 `accountName`**：它是上游既有的「只存在于凭据里的展示名」字段
   *    （见 `ProviderAccountStatus.accountName`），与 zcode 分支同口径。
   *    ⚠️ 本仓**当前没有任何读取者**（`grep -rn 'accountName' src/ plugin-src/`
   *    只有 zcode 自己的赋值与类型定义；客户端卡片走 `nickname || id`，见
   *    `jet-hub.js` 的 `accountDisplayName`），所以它是**预留字段**、不是当前收益；
   *    给上的理由只是「两家同型字段别一家有一家没有」，将来加消费方时不必再来改。
   */
  async function enrichCodeartsIdentity(
    accounts: readonly ProviderAccountStatus[],
  ): Promise<ProviderAccountStatus[]> {
    const out: ProviderAccountStatus[] = []
    for (const account of accounts) {
      // 已有真昵称（人起的或上次登录写进去的）⇒ 一行都不动、不读凭据。
      if (account.nickname !== account.id) { out.push(account); continue }
      try {
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (!resolved) { out.push(account); continue }
        const credential = parseCodeArtsCredential(resolved.value)
        if (credential === undefined) { out.push(account); continue }
        const name = codeartsAccountName(credential)
        // 解不出 ⇒ 保留原条目（`nickname` 仍是池 id，卡片显示 id，与改动前一致）。
        if (name === undefined) { out.push(account); continue }
        out.push({ ...account, nickname: name, accountName: name })
      } catch {
        // 凭据损坏/未配置：保留原条目（卡片由额度那一栏自行报错说明）。
        out.push(account)
      }
    }
    return out
  }

  // 同一宿主、同一渠道的并发点击共用一次刷新。普通读取不主动触发目录请求。
  type ManualCatalog = {
    models: Array<{ id: string; name: string; description?: string }>
    mode: NonNullable<RpcModelListResponse['refreshMode']>
  }
  const manualCatalogs = new Map<string, Promise<ManualCatalog>>()
  async function refreshModels(provider: string, source: ModelCatalogSource, llm: LlmServiceLike): Promise<ManualCatalog> {
    const pending = manualCatalogs.get(provider)
    if (pending) return pending
    const job = (async (): Promise<ManualCatalog> => {
      const refresh = source.refreshForPanel ?? source.refresh
      // 先让共用目录时效判据的内层缓存失效（例如 TRAE 的 30 秒缓存）——
      // 必须在 refresh 调用**之前**：refresh 内部的 30s 内层缓存（TRAE auth 等）
      // 要看到失效时刻；放到后面就白等一个缓存周期。
      // ⚠️ aggregate 自己就是「重算聚合」：它刚写完 catalogAt，若同毫秒再被失效
      // ⇒ isCatalogFresh 的 `at <= invalidatedAt` 判旧 ⇒ 之后的 listModels('aggregate')
      // 会多余地再起一轮全渠道后台刷新。故 aggregate 跳过失效。
      if (provider !== AGGREGATE_PROVIDER) invalidateCatalogCache(provider)
      let trusted = true
      if (refresh) {
        const outcome = await refresh.call(source)
        // 只有显式 `false` 才算降级（旧实现返回 void 仍按成功处理）。
        if (outcome === false) trusted = false
      }
      const models = await llm.listModels(provider)
      // 只有「可信成功」且非空的目录才能覆盖聚合快照：上游 500 时 Today/Agnes
      // 会保留旧条目（models 仍非空），但 refreshForPanel 已返回 false ⇒ 不写；
      // 其余渠道失败时退回编译期兜底子集（子集！）同样不得写进聚合。
      const trustworthy = trusted && models.length > 0
      if (provider !== AGGREGATE_PROVIDER && trustworthy) {
        await modelAdapters?.[AGGREGATE_PROVIDER]?.updateProviderCatalog?.(provider, models)
      }
      const mode = !refresh
        ? 'list'
        : provider === AGGREGATE_PROVIDER
          ? 'aggregate'
          : trustworthy ? 'catalog' : 'degraded'
      return { models, mode }
    })()
    manualCatalogs.set(provider, job)
    try {
      return await job
    } finally {
      manualCatalogs.delete(provider)
    }
  }

  /**
   * 分发端点方法到对应的处理器。
   *
   * ⚠️ **opencode 的方法在此之前先试一次**（2026-10-02 修）。
   *
   * 背景：`opencode-rpc.ts` 曾自己调 `rpc.register('jet-hub', …)`，以为能与
   * 本文件的 handler 并存。真机报障「添加失败：unknown method:
   * opencode.addAnonymous」—— Jet Hub **只有这一条通道**（本函数的
   * `connection.fetch.register`），它的 `switch` 穷举所有方法，
   * `default` 直接回 `unknown method` 且不让路。
   *
   * ⚠️ 顺序很重要：必须放在 `switch` **之前**、且 `handleOpencodeRpc` 对不认识
   * 的方法返回 `undefined` —— 否则 opencode 的方法名永远落不到这里，
   * 反过来（switch 先匹配）又会被别的 provider 的 case 误吞。
   */
  /**
   * buddy 守护句柄：路由注入优先，否则落到池上懒建的同一个实例。
   * ⚠️ 只在 `buddyGuard.*` 分支里解析 —— 若在每个 RPC 入口都读 `pool.buddyGuard`，
   * 懒建会触发启动对账/写盘，让无关端点（如只读校验拒绝路径）也产生落盘副作用。
   */
  const resolveBuddyGuard = (): BuddyGuardHandle =>
    buddyGuard ?? (pool as unknown as { buddyGuard: BuddyGuardHandle }).buddyGuard

  async function handleMethod(method: string, payload: unknown, _signal?: AbortSignal): Promise<unknown> {
    /**
     * buddy 守护句柄：优先用显式注入的（测试替身），否则用池上的 `buddyGuard`。
     * 端点只对 buddy 生效；其它 provider 行为零变化。
     */
    if (method.startsWith('opencode.')) {
      const handled = await handleOpencodeRpc(ctx, pool, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ Gitee issue IKLTZ2：`gemini.*` 走**同样的前缀改道**（理由见上面
    // opencode 那一段：Jet Hub 只有一条 RPC 通道，主 switch 的 `default` 不让路）。
    if (method.startsWith('gemini.')) {
      const handled = await handleGeminiRpc(ctx, pool, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ 真实报障 2026-10-21：Qoder 国际版 `openapi.qoder.sh` 被 SNI 阻断，
    //    而它此前是**唯一有墙外端点却没有 per-账号代理按钮**的渠道
    //    （opencode / Gemini 都有）。⇒ `qoder.*` 走同样的前缀改道。
    if (method.startsWith('qoder.')) {
      const handled = await handleQoderRpc(ctx, pool, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ MiniMax 国际站的**出口代理**端点同款前缀改道（写 `setMinimaxIntlProxy`）。
    //    前缀用 `minimaxintl.` 而不是 `minimax.`：① 与 provider id 逐字一致；
    //    ② `minimax.` 前缀一旦被这里接管，将来中国站若加同名端点就会被本分支
    //    误吞（两家语义不同，见 `minimax-proxy.ts` 的模块头）。
    if (method.startsWith('minimaxintl.')) {
      const handled = await handleMinimaxIntlRpc(ctx, pool, method, payload)
      if (handled !== undefined) return handled
    }
    if (['context.list', 'context.save', 'context.reset'].includes(method)) {
      const store = settingsFor(ctx)
      if (!store) return { ok: false, error: { code: 'bad-request', message: '当前宿主无法读取上下文设置' } }
      try {
        if (method !== 'context.list') {
          const rule = payload as Budget
          if (method === 'context.save') {
            if (!modelAdapters || !Object.hasOwn(modelAdapters, rule.provider)) throw Error('未知渠道')
            const adapter = modelAdapters[rule.provider] as { resolveModel?: (p: string, m: string) => Promise<{context?: {contextWindow?: number}}> }
            const info = await adapter.resolveModel?.(rule.provider, rule.model)
            const capacity = info?.context?.contextWindow
            if (!capacity || rule.window > capacity) throw Error(capacity ? '超出模型窗口 ' + capacity : '该模型没有可核实的窗口容量')
          }
          await store.saveWithRetry(rule, method === 'context.reset')
        }
        return { ok: true, value: { rules: store.rules, status: store.status, recovery: store.recovery, backup: store.backup, observations: store.observations } }
      } catch (e) {
        return { ok: false, error: { code: 'bad-request', message: e instanceof Error ? e.message : '设置失败' } }
      }
    }
    if (method.startsWith('network.')) {
      const settings = await handleNetworkSettingsRpc(pool, method, payload)
      if (settings !== undefined) return settings
      const probe = await handleNetworkProbeRpc(ctx, pool, method, payload)
      if (probe !== undefined) return probe
    }
    // ⚠️ **本 fork 独有**（modelscope，2026-10-17 审计 P0 修复）：魔搭与 opencode
    //    同属「不跳浏览器、手工粘贴 API Key」的 provider ⇒ 走各自的前缀改道分支。
    //    ⚠️ 本分支此前**不存在**，而 `handleModelscopeRpc` 已导出却零调用点 ⇒
    //    `modelscope.addAccount` 落进 `default` 回 `unknown method`，
    //    而客户端 `account.create` 也无 modelscope 分支 ⇒ 报 `unknown provider:
    //    modelscope`。**症状是「面板出现但永远加不了账号、零日志」** ——
    //    即 `docs/agent-notes/providers-accio.md` 记的「接线陷阱（新 provider 通用）」
    //    复发。判定依据同上面 opencode：必须在 `switch` 之前、且对不认识的方法
    //    返回 `undefined` 让主 switch 继续匹配。
    if (method.startsWith('modelscope.')) {
      const handled = await handleModelscopeRpc(ctx, pool as never, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ **本 fork 独有**（qiniu，2026-10-29）：与 modelscope 同款 —— 「不跳浏览器、
    //    手工粘贴 API Key」的 provider 必须有自己的前缀改道分支，且必须在 `switch`
    //    之前、对不认识的方法返回 `undefined` 让主 switch 继续匹配。
    //    ⚠️ 漏本分支的症状是「面板出现但永远加不了账号、零日志」：
    //    `qiniu.addAccount` 落进 `default` 回 `unknown method`，而客户端
    //    `account.create` 也没有 qiniu 分支 ⇒ 报 `unknown provider: qiniu`。
    if (method.startsWith('qiniu.')) {
      const handled = await handleQiniuRpc(ctx, pool as never, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ **本 fork 独有**（monkeycode，2026-11-02）：同一形态的第二个入口。
    //    ⚠️ 漏本分支的症状同样是「面板出现但永远加不了账号、零日志」：
    //    `monkeycode.addAccount` 落进 `default` 回 `unknown method`，而客户端
    //    `account.create` 也没有 monkeycode 分支 ⇒ 报 `unknown provider: monkeycode`。
    //    ⚠️ `handleMonkeycodeRpc` 对不认识的方法**必须返回 `undefined`**（不是
    //    抛错/失败对象），否则主 switch 会被这里短路。
    if (method.startsWith('monkeycode.')) {
      const handled = await handleMonkeycodeRpc(ctx, pool as never, method, payload, MONKEYCODE)
      if (handled !== undefined) return handled
    }
    // ⚠️ **本 fork 独有**（2026-11-11）：「把网关模型目录一键同步到 pi / ZCode」。
    //    同款前缀改道（Jet Hub 只有一条 RPC 通道，主 switch 的 `default` 不让路）。
    //    ⚠️ 前缀用 `sync.`：现有方法名里没有这一族（`model.*` / `account.*` /
    //    `gateway.*` / `credits.*` 均不以此开头），故不会误吞。
    if (method.startsWith('sync.')) {
      const handled = await handleSyncRpc(ctx, method, payload)
      if (handled !== undefined) return handled
    }
    // ⚠️ 国际站（2026-11-02）：`monkeycodeintl.` **不会**被上面的
    //    `startsWith('monkeycode.')` 命中（第 11 个字符是 `i` 不是 `.`），
    //    所以必须是独立分支 —— 漏了它，国际站面板的「添加 Key / 编辑 / 清空会话」
    //    全部回 `unknown method`，而卡片会照常显示（静默半可用）。
    if (method.startsWith('monkeycodeintl.')) {
      const handled = await handleMonkeycodeRpc(ctx, pool as never, method, payload, MONKEYCODE_INTL)
      if (handled !== undefined) return handled
    }
    // ⚠️ **本 fork 独有**（baizhi，2026-11-02）：与 qiniu / monkeycode 同形态的
    //    第三个入口 —— 前端在最前面改道，直接调 `baizhi.addAccount`。没有本分支
    //    的话它会落进 `default` 回 `unknown method`，而客户端 `account.create`
    //    也没有 baizhi 分支 ⇒ 报 `unknown provider: baizhi`。
    //    ⚠️ `handleBaizhiRpc` 对不认识的方法**必须返回 `undefined`**（不是
    //    抛错/失败对象），否则主 switch 会被这里短路。
    /**
     * ⚠️ **本 fork 独有**（百智云「补登录态」，2026-11-02 二版）。
     *
     * 与 `account.create` 的区别：**不建号**，只给一个**已有**账号补
     * `session_cookie`（积分要靠它）。因为没有新账号要「诞生」，所以不需要
     * 占位条目 / `login.poll` 那一套 —— 客户端用一个短轮询看
     * `account.list` 的 `baizhiHasSession` 翻真即可。
     *
     * ⚠️ 必须排在 `startsWith('baizhi.')` **之前**：否则会被
     * `handleBaizhiRpc` 当成未知方法返回 `undefined` 落到主 switch 的
     * `default`，报「unknown method」。
     */
    if (method === 'baizhi.startSession') {
      const req = (payload ?? {}) as { accountId?: string }
      const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
      if (accountId.length === 0) {
        return { ok: false, error: { code: 'bad-request', message: '缺少 accountId' } }
      }
      const entry = pool.listAccountsByProvider(BAIZHI.id).find((a) => a.id === accountId)
      if (entry === undefined) {
        return { ok: false, error: { code: 'not-found', message: `未找到百智云账号 ${accountId}` } }
      }
      // 同一账号只允许一轮在跑：两次开窗会各写一次凭据，后写的覆盖先写的。
      if (!baizhiSessionInFlight.has(accountId)) {
        const task = (async (): Promise<void> => {
          const session = await auths.baizhi.loginSessionViaBrowser()
          if (session === undefined) return
          // ⚠️ **合并**写回，不能覆盖：`access_token`（sk-）是用户手填的推理 Key，
          //    丢了它账号就再也发不出消息（而且用户没有任何提示）。
          const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
          let previous: Record<string, unknown> = {}
          if (resolved !== undefined) {
            try {
              const parsed = JSON.parse(resolved.value) as unknown
              if (parsed !== null && typeof parsed === 'object') {
                previous = parsed as Record<string, unknown>
              }
            } catch {
              // 旧值不是 JSON ⇒ 只保留新登录态，后面的 `parseBaizhiCredential` 会兜。
            }
          }
          await ctx.credentials.set(credentialRef(entry.credentialRef), JSON.stringify({
            ...previous,
            session_cookie: session.session_cookie,
            ...(session.nickname === undefined ? {} : { nickname: session.nickname }),
            ...(session.user_id === undefined ? {} : { user_id: session.user_id }),
          }))
          await pool.updateAccount(accountId, {
            ...(session.nickname === undefined ? {} : { nickname: session.nickname }),
          })
        })().catch((error: unknown) => {
          ctx.logger?.warn?.(
            `百智云：补登录态失败（${error instanceof Error ? error.message : String(error)}）`,
          )
        })
        baizhiSessionInFlight.set(accountId, task)
        void (async () => {
          try {
            await task
          } catch {
            // 上面已 catch，这里只兜清理。
          }
          baizhiSessionInFlight.delete(accountId)
        })()
      }
      return { ok: true, value: { accountId } }
    }
    if (method.startsWith('baizhi.')) {
      const handled = await handleBaizhiRpc(ctx, pool as never, method, payload)
      if (handled !== undefined) return handled
    }
    if (method.startsWith('today.')) {
      const handled = await handleTodayRpc(ctx, pool as never, method, payload, TODAY)
      if (handled !== undefined) return handled
    }
    if (method.startsWith('todayintl.')) {
      const handled = await handleTodayRpc(
        ctx,
        pool as never,
        method,
        payload,
        TODAY_INTL,
        undefined,
        { fetchFor: (accountId) => getChannelFetcher(TODAY_INTL.id, accountId) },
      )
      if (handled !== undefined) return handled
    }
    switch (method) {
      case 'account.list': {
        const req = payload as RpcListAccountsRequest
        // ⚠️ **先收口「登录中止」的 OfficeAce 占位条目**（Gitee issue IKM741 修法 A）：
        //    用户打开授权页却没完成授权就关掉时，占位条目会永久残留成一张
        //    「凭据未配置」的幽灵卡片（用户可以看见、却没有任何入口清理它，
        //    issue 原话「还要手动删一次」）。判据与安全闸见
        //    `sweepAbandonedOfficeAceLogins`。
        //
        // ⚠️ 放在 `pool.listAccounts` **之前**是刻意的：这里要读的是「收口后」的
        //    列表 —— 否则用户刷新一次仍会看到那张刚被删掉的卡片（观感是「没生效」，
        //    必须再刷新一次）。
        // ⚠️ 只在查 officeace 时才跑：别的面板不该为它付代价，也避免无关路径上
        //    出现一次全池读（`listAllAccounts`）。
        if (req.provider === OFFICEACE.id) {
          await sweepAbandonedOfficeAceLogins()
        }
        /**
         * ⚠️ **超级麦吉网页版登录的占位条目收口**（与上面 OfficeAce 那条同因，
         * 判据见 `sweepAbandonedMagicrewBrowserLogins`）。
         *
         * ⚠️ 同样放在 `pool.listAccounts` **之前**：用户刷新一次就该看到收口后的列表。
         * ⚠️ 只在**会走浏览器登录**的 provider 上跑（别的面板不该付代价）。
         * ⚠️⚠️ 这份集合必须与 sweep 内部判据、与各三段式登记处**同源**
         *    （2026-11-02 审查发现：内部判据已含 MonkeyCode 两站，但这里只认
         *    magicrew ⇒ 那段判据永不执行；baizhi 则两边都缺 ⇒ 幽灵卡片永久残留）。
         */
        if (
          req.provider === 'magicrew' || req.provider === 'magicrewintl'
          || req.provider === MONKEYCODE.id || req.provider === MONKEYCODE_INTL.id
          || req.provider === BAIZHI.id
          || req.provider === QURWORK.id
          // ⚠️ DevEco Code（2026-12-12）：它的 `account.create { mode:'browser' }`
          //    同样登记 `magicrewBrowserLoginPendingAt`，三处名单必须同源。
          || req.provider === DEVECO.id
        ) {
          await sweepAbandonedMagicrewBrowserLogins()
        }
        const accounts = await pool.listAccounts(req.provider)
        // ⚠️ OfficeAce 自愈回填（2026-10-13 修正）：`expiresAt` 回填是后加的
        //    （`6fb110f`），修复前登录留下的池条目缺这个字段 ⇒ 卡片恒显示
        //    「未知」且不会自己补上。列表时若发现缺失，从凭据文件读真实
        //    有效期补上并**写回池**（一次性自愈，之后走正常的登录/续期回填）。
        //
        // ⚠️⚠️ **必须逐账号按 ref 读凭据**（2026-10-13 审计修正，原为广播缺陷）：
        //    原实现调 `readOfficeAceCredential()`（**无 ref** ⇒ 读共享的
        //    `session.json`，即「最后一次登录的那个账号」）再把同一个值写给
        //    **所有**缺 `expiresAt` 的账号 ⇒ 多账号下 A 的有效期显示成 B 的，
        //    方向还可能相反（把好账号显示成已过期）。
        //    这是 AGENTS.md「位置/键错位」防线复发的那一类（已复发 7 次）。
        if (req.provider === OFFICEACE.id && accounts.some((a) => a.expiresAt === undefined)) {
          for (const account of accounts) {
            if (account.expiresAt !== undefined) continue
            // ⚠️ 逐账号 resolve：该账号自己的 credentialRef（**不是** ref 名）。
            // ⚠️⚠️ credentialRef() 对非法形态**同步抛错**，.catch() 接不住
            //    ⇒ 必须包 try（否则一条脏 ref 会让整个 ccount.list 抛 500）。
            let resolved: { value?: string } | undefined
            try {
              resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
            } catch { resolved = undefined }
            if (resolved?.value === undefined) continue
            let expiresAt = Number.NaN
            try {
              // ⚠️ `expiresAt` 是 STS 的 ISO 8601 字符串（不是数值时间戳 ——
              //    华为这侧没有 buddy / accio 那条秒/毫秒混淆，故无需归一化）。
              const credential = JSON.parse(resolved.value) as { expiresAt?: unknown }
              if (typeof credential.expiresAt === 'string') {
                expiresAt = Date.parse(credential.expiresAt)
              }
            } catch { /* 凭据不是合法 JSON ⇒ 跳过该账号 */ }
            // ⚠️ 解析不出来就**跳过这个账号**（绝不广播、也绝不写 NaN：
            // `updateAccount` 落盘时 `JSON.stringify` 会整个丢弃 `undefined`，
            // 写 NaN 则会让卡片显示「已过期」——两者都比「显示未知」更糟）。
            if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
            account.expiresAt = expiresAt
            void pool.updateAccount(account.id, { expiresAt }).catch(() => undefined)
          }
        }
        // ⚠️ **Codely 自愈回填**（2026-10-19，OfficeAce 同款「列表时补算」）：
        //    `expiresAt` 回填是修复「卡片恒显示未知」时加的，修复前登录的
        //    池条目缺这个字段（凭据里也没有 `expires_at`）。判据有两层：
        //    ① 新凭据（修复后落盘）带 `expires_at`（ISO 字符串）⇒ 直接解析；
        //    ② 旧凭据（修复前落盘）没有该字段 ⇒ 解码 access_token 的 JWT
        //       `exp`（上游自己签发的权威过期时刻，不是猜测）。
        //    两层都拿不到才跳过（绝不写 NaN / 0，那会让卡片显示「已过期」）。
        // ⚠️ 与 OfficeAce 同款纪律：**逐账号按自己的 ref resolve**（多账号
        //    广播 = A 的有效期显示成 B 的，本仓库已复发过 7 次的那类错位）。
        if (req.provider === CODELY_PROVIDER_ID && accounts.some((a) => a.expiresAt === undefined)) {
          for (const account of accounts) {
            if (account.expiresAt !== undefined) continue
            const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
              .catch(() => null)
            if (!resolved) continue
            let expiresAt = Number.NaN
            try {
              const credential = JSON.parse(resolved.value) as { expires_at?: unknown; access_token?: unknown }
              if (typeof credential.expires_at === 'string') {
                expiresAt = Date.parse(credential.expires_at)
              }
              // 旧凭据没有 expires_at：退回解码 access_token 的 JWT exp。
              if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
                const decoded = typeof credential.access_token === 'string'
                  ? decodeCodelyJwtExpMs(credential.access_token)
                  : undefined
                if (decoded !== undefined) expiresAt = decoded
              }
            } catch { /* 凭据不是合法 JSON ⇒ 跳过该账号 */ }
            if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
            account.expiresAt = expiresAt
            void pool.updateAccount(account.id, { expiresAt }).catch(() => undefined)
          }
        }
        /**
         * ⚠️⚠️ **超级麦吉的 `expiresAt` 自愈回填**（2026-10-29 真机报障：卡片「有效期 未知」）。
         *
         * 与上面 OfficeAce / Codely 两条**同因同形**：回填是后加的，修复前（以及
         * `api_key_expires_at` 缺失时）落下的池条目没有这个字段 ⇒ 卡片**恒**显示
         * 「未知」，而且不会自己补上。列表时发现缺失就从**凭据**算出真实时刻并写回池
         * （一次性自愈，之后走正常的登录 / 续期回填）。
         *
         * 判据是 {@link magicrewExpiresAtMs}（**唯一一份**）：`apiKeyExpiresAt` 优先、
         * 否则解 JWT 的 `exp`（30 天的**登录会话**寿命）、都拿不到就**跳过**
         * —— 绝不写 0/NaN（那会让卡片显示成「已过期」）。
         *
         * ⚠️ **逐账号按它自己的 ref resolve**（多账号广播 = 拿 A 的有效期写给 B，
         * 本仓库已复发 7 次的那类错位）。
         */
        /**
         * ⚠️ **超级麦吉自愈回填**（2026-10-30）：`expiresAt` + `nickname`。
         *
         * 「修复前登录的账号」凭据里既没有 `nickname`（卡片恒显示「超级麦吉」
         * —— 那是 `magicrewDisplayNickname` 在无 phone 时回落到 `product.displayName`
         * 的结果），也可能没有 `apiKeyExpiresAt`（卡片恒显示「有效期未知」）。
         *
         * ⚠️⚠️ **两者都只在「登录那一刻」才取** ⇒ 不在这里补算的话，用户必须
         * **重新登录一次**才能看到自己的名字（真机报障 2026-10-30：昵称修复已上线，
         * 但那张**已存在**的卡仍是「超级麦吉」）。
         *
         * ⚠️ 昵称要**发一次上游请求**（资料端点）⇒ 用 `magicrewProfileTried` 做
         * **每账号每进程只试一次**的闸门：失败不重试（否则每次 `account.list` 都
         * 打一次上游），下次进程启动再来。
         * ⚠️ 逐账号按**自己的 ref** resolve（多账号广播 = A 的名字显示成 B 的，
         * 本仓库已复发过 7 次的那类错位）。
         * ⚠️ 回填**只写 `nickname`**，不写 `phone`：上游给的 phone 是 **10 位本地号**，
         * 与 `magicrewDisplayNickname` 的 11 位脱敏判据**不同形**，写进去会得到错位掩码。
         */

        if (req.provider === 'magicrew' || req.provider === 'magicrewintl') {
          for (const account of accounts) {
            const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
              .catch(() => undefined)
            if (resolved === undefined) continue
            let credential: MagicrewCredential | undefined
            try {
              credential = parseMagicrewCredential(JSON.parse(resolved.value))
            } catch { /* 凭据不是合法 JSON ⇒ 跳过该账号 */ }
            if (credential === undefined) continue
            // ① 有效期：纯本地解码，无网络，可以每轮都补
            if (account.expiresAt === undefined) {
              const expiresAt = magicrewExpiresAtMs(credential)
              if (expiresAt !== undefined) {
                account.expiresAt = expiresAt
                void pool.updateAccount(account.id, { expiresAt }).catch(() => undefined)
              }
            }
            // ② 昵称：要发请求 ⇒ 每账号每进程只试一次
            if (credential.nickname === undefined && !magicrewProfileTried.has(account.id)) {
              magicrewProfileTried.add(account.id)
              // ⚠️ 走 **auth 的注入点**（`readProfileNickname`）而不是直接调
              //    `fetchMagicrewProfile`：单测要能注入假取数器，且超时/告警纪律
              //    与登录那条腿只有**一份**（本仓库「一语义一套判据」的红线）。
              // ⚠️ 它自己不抛（读不到 ⇒ `undefined`），并已留痕 ⇒ 这里不需要 catch。
              //
              // ⚠️⚠️ **必须按灶取实例**（2026-11-01 接入国际站时补）：此前写死
              //    `auths.magicrew`，而本分支现在同时服务 `magicrewintl` ——
              //    用国内站的实例去取国际账号的昵称，打的是
              //    `i-magic-service.letsmagic.cn`（两个数据面账号体系隔离）⇒
              //    恒 401、昵称永远回填不上，而且**没有任何报错**（该函数读不到
              //    只返回 `undefined`）⇒ 症状是「国际站卡片一直是默认名」。
              const profileAuth = req.provider === 'magicrewintl'
                ? auths.magicrewintl
                : auths.magicrew
              const got = await profileAuth.readProfileNickname({
                jwt: credential.jwt,
                organizationCode: credential.organizationCode,
              })
              if (got !== undefined) {
                const enriched = { ...credential, nickname: got }
                await ctx.credentials.set(credentialRef(account.credentialRef), JSON.stringify(enriched))
                const nickname = magicrewDisplayNickname(enriched, req.provider === MAGICREW_INTL.id ? MAGICREW_INTL : MAGICREW)
                account.nickname = nickname
                void pool.updateAccount(account.id, { nickname }).catch(() => undefined)
              }
            }
          }
        }
        return { ok: true, value: { accounts: await enrichAccountIdentity(accounts, req.provider) } }
      }

      /**
       * 手动提交回调链接（codearts 华为云 / trae 字节跳动）。
       *
       * 仅在 `account.create` 的**对应 provider 分支**登记过的占位账号可提交：
       * - codearts：链接里必须带本机回调端口（`redirect_uri` 要与授权时逐字一致），
       *   解析由 `login.ts` 的 `parseManualCallbackUrl` 一处完成；
       * - trae：回调**直传 token 材料**（`refreshToken` / `userInfo` / `userJwt`），
       *   交换不带 `redirect_uri` ⇒ 端口不一致不影响，解析由
       *   `trae-oauth.ts` 的 `normalizeTraeManualCallbackText` +
       *   `parseTraeCallbackDetailed` 完成。
       *
       * 转调哪个提交入口在**登记时**就绑定好了（见 `pendingManualCallbacks`），
       * 本 case 不需要再判 provider。
       *
       * ⚠️ 失败一律 `ok:false` + 可读原因，**不抛** ——
       *    用户输入错误不该让宿主进程异常退出。
       */
      case 'account.submitCallback': {
        const req = payload as RpcSubmitCallbackRequest
        const accountId = typeof req?.accountId === 'string' ? req.accountId : ''
        const callbackUrl = typeof req?.callbackUrl === 'string' ? req.callbackUrl : ''
        if (accountId.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: '未指定账号 id（accountId）' } }
        }
        const pending = pendingManualCallbacks.get(accountId)
        if (pending === undefined) {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: '这轮登录已经结束或不在本进程内（宿主重启 / 超时 / 已成功）。'
                + '请重新点击「+ 新建账号」后再粘贴回调链接。',
            },
          }
        }
        const outcome = pending(callbackUrl)
        if (outcome.ok !== true) {
          return {
            ok: false,
            error: { code: 'bad-request', message: outcome.message ?? '回调链接无法使用（未给出原因）' },
          }
        }
        return { ok: true, value: { accepted: true } }
      }

      case 'account.create': {
        const req = payload as RpcCreateAccountRequest
        const { provider } = req
        const id = `${provider}-${shortId()}`
        const suffix = shortId().toUpperCase()
        const refName = `${provider.toUpperCase()}_ACCOUNT_${suffix}`
        /**
         * ## Magicrew 两站（2026-11-01）
         *
         * 国内站（`magicrew` / `MAGICREW`）与国际站（`magicrewintl` / `MAGICREW_INTL`）
         * 的登录 / 导入 / 轮询**协议完全相同**（同一个 Go 服务的两个数据面），
         * 只有 host、webOrigin、凭据 ref 前缀不同 ⇒ 下面各分支全部按这几个派生
         * 变量分流，**不复制两份代码**（复制会让「改一处漏一处」变成必然，
         * 本仓库已记录过多次同型事故）。
         *
         * ⚠️ `magicrewSite` 为 `undefined` 表示「不是 Magicrew 系」，下方各分支一律跳过。
         * ⚠️ 两个 id 与展示名**都从 product 常量派生**（`MAGICREW_INTL.id` /
         *    `.displayName`），不写字面量：本文件的纪律是「两站只差一个 product 常量」，
         *    把 id 写死成 `'magicrewintl'` 会让「改常量时漏改这里」变成静默缺陷。
         */
        const magicrewIntlId = MAGICREW_INTL.id
        const magicrewSite: 'magicrew' | 'magicrewintl' | undefined
          = provider === 'magicrew' || provider === magicrewIntlId
            ? provider as 'magicrew' | 'magicrewintl'
            : undefined
        const magicrewIntl = magicrewSite === magicrewIntlId
        const magicrewAuthOf: MagicrewAuth | undefined = magicrewSite === undefined
          ? undefined
          : magicrewIntl ? auths.magicrewintl : auths.magicrew
        /**
         * 展示名（错误文案用）—— 两站必须可区分，否则用户不知道是哪个站没登。
         *
         * ⚠️ **两站都从 product 常量取**（2026-11-01 二审）：原先国内那一支写死
         * `'超级麦吉'`，与上面「两个 id 与展示名都从 product 常量派生」的自述不符。
         * 今天两处恰好相等所以看不出问题，但 `displayName` 一改就会**静默分叉**
         *（错误文案还叫旧名，用户按旧名去找不到站点）。
         */
        const magicrewSiteName = magicrewIntl ? MAGICREW_INTL.displayName : MAGICREW.displayName
        /** 展示名回落用（无 nickname / 无 11 位手机号时）—— 两站必须各自取值。 */
        const magicrewDisplayProduct = magicrewIntl ? MAGICREW_INTL : MAGICREW

        /**
         * ⚠️⚠️ **超级麦吉：从本机浏览器导入已登录态**（`mode: 'local-browser'`）。
         *
         * 这是本家三条登录路径里**零门槛**的一条：用户只要在自己的 Edge / Chrome 里
         * 登录过 `www.letsmagic.cn`，凭据就已经明文躺在浏览器的 localStorage
         * （leveldb）里 ⇒ 不开窗口、不收手机号密码。依据与读法见
         * `magicrew-local-browser.ts`（只读，不碰 cookie、不改浏览器数据）。
         *
         * 与下面那条「手机号 + 密码」分支的关系：**两条独立的入口**，本分支刻意写在
         * 它**之前**且只按 `req.mode` 分流 —— 既有分支一行未动。
         *
         * ⚠️ 读不到 ⇒ **不建账号**、返回可读错误（绝不留占位条目：本家没有「等用户去
         * 浏览器完成」那一步，占位条目只会变成幽灵账号）。
         * ⚠️ **幂等**：同一份凭据反复导入不得造出多个账号 ⇒ 按 **jwt 指纹**判重
         * （`magicrewCredentialFingerprint`，不能用 `apiKey`：它 2 小时一换，
         * 会把同一个账号认成新账号）。命中既有账号时把新凭据写回**它自己的 ref**
         * 并回填昵称 / 有效期，返回**原来的** `accountId`。
         */
        /**
         * ## 腾讯 Marvis（2026-11-09）
         *
         * 两条登录路径，按 `req.mode` 分流：
         *
         * | mode | 形态 | 时长 | 失败形态 |
         * |---|---|---|---|
         * | `'browser'` | 开隔离浏览器 → QQ / 微信 授权 → 回调带 `code` → 兑换 | 分钟级（等用户） | 先建占位条目，`login.poll` 报终态并**删掉**它 |
         * | `'magpie-import'` | **宿主自己读**本机 magpie 的 `plugin-auth.json`（凭据已含 access/refresh/openid/guid） | 毫秒级（无上游请求） | 立刻回可读错误、**不建账号** |
         *
         * ⚠️ 判重按 **`openid`**（不是 `access_token`）：Marvis 续期**不换**
         *    access_token 只重置有效期，但重登会签发新的 ⇒ 用 token 判重会
         *    「每登一次多一张卡」（`src/account-pool.ts` 里 AutoClaw 的同型事故）。
         * ⚠️ `guid` 每次登录都**新造**（token 与设备绑定，用本机 svid 会让多个
         *    账号互相顶号）⇒ 它绝不能当身份判据。
         */
        /** 千问办公（国内 qwenwork / 国际 qwenworkintl）：网页授权、桌面端导入、PAT 三条路径。 */
        if (provider === QWENWORK.id || provider === QWENWORKINTL.id) {
          const qwProduct = provider === QWENWORK.id ? QWENWORK : QWENWORKINTL
          const qwAuth = provider === QWENWORK.id ? auths.qwenwork : auths.qwenworkintl
          if (qwAuth === undefined) return { ok: false as const, error: { code: 'bad-request' as const, message: `unsupported provider: ${provider}` } }
          const rawMode = typeof req.qwenworkMode === 'string' ? req.qwenworkMode : (typeof req.mode === 'string' ? req.mode : 'web')
          const reqExtra = req as { token?: unknown; pat?: string }
          const patValue = [reqExtra.pat, reqExtra.token, req.password].find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim() ?? ''
          const qwMode: 'pat' | 'local' | 'web' = patValue !== '' || rawMode === 'pat' ? 'pat' : rawMode === 'local' ? 'local' : 'web'
          // 同身份卡反查（防御兜底）：底层 saveLoginCredential 正常已合并并回填，仅当
          // 传入 refName/accountId 未命中时按 user_id/sub 再扫一遍池内同 provider 条目；
          // 单次登录仅在异常兜底路径调用，非热路径，遍历条目逐条 currentCredential 的
          // 异步读开销可接受（通常池内仅个位数账号）。
          const findAccountByIdentity = async (cred: QwenworkCredential, excludeId?: string): Promise<ProviderAccountEntry | undefined> => {
            const uid = (cred.user_id ?? cred.sub ?? '').trim()
            if (uid === '') return undefined
            for (const item of pool.listAccountsByProvider(qwProduct.id)) {
              if (excludeId !== undefined && item.id === excludeId) continue
              const parsed = await qwAuth.currentCredential(item.credentialRef).catch(() => undefined)
              if (parsed !== undefined && (parsed.user_id ?? parsed.sub ?? '').trim() === uid) return item
            }
            return undefined
          }
          if (qwMode !== 'web') {
            try {
              if (qwMode === 'pat' && patValue === '') throw new Error('请填写个人令牌 PAT')
              const cred = qwMode === 'pat'
                ? await qwAuth.loginWithPat(patValue, { pool, refName, accountId: id })
                : await qwAuth.importDesktopLogin({ pool, refName, accountId: id })
              // 优先本次传入的占位 id（saveLoginCredential 按 options.accountId 建/更卡），
              // 其次同 refName 条目（命中身份合并时实际落库的旧卡），最后按同身份反查兜底。
              const realEntry = pool.findAccount(id)
                ?? pool.listAccountsByProvider(qwProduct.id).find((item) => item.credentialRef === refName)
                ?? await findAccountByIdentity(cred)
              if (realEntry !== undefined) {
                const missingNickname = !realEntry.nickname || realEntry.nickname === id
                const needsPatch = missingNickname || realEntry.expiresAt === undefined
                if (needsPatch) {
                  await pool.updateAccount(realEntry.id, {
                    ...(missingNickname && cred.nickname ? { nickname: cred.nickname } : {}),
                    ...(realEntry.expiresAt === undefined ? { expiresAt: cred.expires_at } : {}),
                    refreshable: Boolean(cred.refresh_token),
                  }).catch(() => undefined)
                }
                return {
                  ok: true as const,
                  value: { accountId: realEntry.id, done: true, success: true, ...(realEntry.id !== id ? { reused: true } : {}) },
                }
              }
              // 防御兜底：底层未能写入账号池时按原逻辑建条目。
              await qwAuth.saveCredential(refName, cred)
              try {
                await pool.addAccount({
                  id, provider, nickname: cred.nickname || id, enabled: true, credentialRef: refName,
                  createdAt: Date.now(), expiresAt: cred.expires_at, refreshable: Boolean(cred.refresh_token),
                })
              } catch (addErr) {
                await ctx.credentials.unset(credentialRef(refName)).catch(() => undefined)
                throw addErr
              }
              return { ok: true as const, value: { accountId: id, done: true, success: true } }
            } catch (err) {
              return { ok: false as const, error: { code: 'bad-request', message: err instanceof Error ? err.message : String(err) } }
            }
          }
          // 网页授权（PKCE）：建占位（不写占位凭据！login.poll 只判凭据非空），后台等 startLogin.persisted 落库。
          await pool.addAccount({ id, provider, nickname: id, enabled: true, credentialRef: refName, createdAt: Date.now(), refreshable: true })
          let started: ReturnType<QwenworkAuth['startLogin']>
          try {
            started = qwAuth.startLogin({ accountId: id, refName, pool })
          } catch (err) {
            await pool.removeAccount(id).catch(() => undefined)
            recordLoginFailure(id, err)
            return { ok: false as const, error: { code: 'bad-request', message: err instanceof Error ? err.message : String(err) } }
          }
          qwenworkBrowserFlows.set(id, started.close)
          const persisted = started.persisted
            ?? started.result.then((cred) => ({ credential: cred, refName, accountId: id }))
          void persisted.then(async ({ refName: actualRef, accountId: actualAccountId }) => {
            const mergedAccountId = actualAccountId ?? id
            const mergedElsewhere = actualRef !== refName || mergedAccountId !== id
            if (!mergedElsewhere) return
            // 合并到已有卡（目标 id 不是本次占位）：先确认目标卡存在，再清理孤儿占位卡，最后记重定向
            // （与 login.poll 的 !entry 顺序配合；同 ref 共用时绝不删占位，防误 unset 刚写好的凭据）。
            if (mergedAccountId !== id) {
              if (pool.findAccount(mergedAccountId) === undefined) return
              if (pool.findAccount(id)?.credentialRef !== actualRef) {
                await pool.removeAccount(id).catch(() => undefined)
              }
              rememberLoginMergedRedirect(id, mergedAccountId)
            }
          }).catch((err) => { void failLogin(id, err) }).finally(() => {
            if (qwenworkBrowserFlows.get(id) === started.close) qwenworkBrowserFlows.delete(id)
          })
          const browserOpened = (await started.browserOpened) !== false
          return { ok: true as const, value: { accountId: id, loginUrl: started.loginUrl, browserOpened } }
        }

        if (provider === MARVIS.id && req.mode === 'magpie-import') {
          /**
           * ## 为什么默认由**宿主**去读文件
           *
           * 2026-11-09 用户报障：弹窗里放 textarea 让用户自己打开
           * `~/.config/magpie/plugin-auth.json` 抄一段 JSON —— 而这个文件就在
           * 本机、插件自己就能读。把「找文件 + 精确复制」外包给用户没有任何收益，
           * 只会多出「漏一个括号就报凭据不完整」的失败面。
           *
           * `req.magpieCredential` 仍然接受（自动化脚本 / 老客户端），但**空串与
           * 缺省都当作「没给」**⇒ 走文件读取。判据必须是 `trim() !== ''`：
           * 客户端如果发来空串（表单没填就点了按钮），不能把它当成「用户提供了
           * 一段空 JSON」而报解析失败 —— 那样用户看到的原因是错的。
           */
          const pasted = typeof req.magpieCredential === 'string' ? req.magpieCredential.trim() : ''
          const imported = pasted === ''
            ? auths.marvis.readMagpieCredential()
            : (() => {
                const credential = importCredentialFromMagpie(pasted)
                return credential === undefined
                  ? { error: '没有从粘贴内容里读到 Marvis 凭据：需要 access / refresh / metadata.openid / metadata.guid 四个字段。' }
                  : { credential }
              })()
          if ('error' in imported) {
            // ⚠️ 读不到 ⇒ **不建账号**（占位条目只会变成幽灵卡片）。
            //
            // ⚠️⚠️ `error` **必须是对象**（`{code,message}`），不能是字符串：
            //     `reply()` 会用 `{...result.error, details:{}}` 归一化，而展开
            //     一个字符串得到的是 `{"0":"没","1":"有",…}` ⇒ 客户端拿不到
            //     `code`/`message`，直接抛
            //     `connection: invalid server-response failure`（2026-11-09 真机
            //     报障：弹窗里只有这一句，用户看不出是「文件没读到」）。
            return { ok: false, error: { code: 'bad-request', message: imported.error } }
          }
          const credential = imported.credential
          // ⚠️ 顺序：先写凭据、再建/改账号（与 magicrew 的 local-browser 分支同款）。
          const existing = await findMarvisAccountByOpenid({
            ctx,
            pool,
            openid: credential.openid,
            skipAccountId: id,
          })
          if (existing !== undefined) {
            await ctx.credentials.set(credentialRef(existing.credentialRef), JSON.stringify(credential))
            await pool.updateAccount(existing.id, {
              nickname: marvisAccountLabel(credential.nickname, credential.login_type),
              ...marvisExpiresAtPatch(credential),
            })
            return { ok: true, value: { accountId: existing.id, loginUrl: '', reused: true } }
          }
          await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
          await pool.addAccount({
            id,
            provider: MARVIS.id,
            nickname: marvisAccountLabel(credential.nickname, credential.login_type),
            enabled: true,
            credentialRef: refName,
            refreshable: true,
            createdAt: Date.now(),
            ...marvisExpiresAtPatch(credential),
          })
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        if (provider === MARVIS.id && req.mode === 'browser') {
          /**
           * ① 占位条目：**先登记再开窗**。顺序不可颠倒 —— `login.poll` 在这之后
           *    任何一刻到达都必须能查到它（客户端 1 秒一拍，而开浏览器要几百毫秒）。
           */
          await pool.addAccount({
            id,
            provider: MARVIS.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: true,
            createdAt: Date.now(),
          })
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          /** 登录渠道：缺省 QQ（`'1'`），`'2'` = 微信。 */
          const loginType = req.marvisLoginType === '2' ? '2' as const : '1' as const
          /**
           * ② 后台任务（**不 await**）：开窗 → 等用户扫码/点授权 → 截获回调 →
           *    兑换凭据 → 落库。与 magicrew / monkeycode 同一条纪律。
           */
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let credential: MarvisCredential | undefined
            try {
              credential = await auths.marvis.loginViaBrowser(loginType)
            } catch (error) {
              // 抛错 = 真失败（浏览器起不来 / 兑换被拒）。文案原样交给 `failLogin`。
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            if (credential === undefined) {
              // `undefined` = 用户没登完（超时 / 关窗）。仍是**终态**：
              // 占位条目留着就是幽灵卡片（IKLI7J 的形态）⇒ 同样走 `failLogin`。
              const message = await failLogin(id, new Error('网页登录未完成（超时或窗口已关闭）'))
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 这一步之后凭据已在库里 ⇒ 任何失败都**不得**再删号（`failLogin` 自己会判）。
            const existing = await findMarvisAccountByOpenid({
              ctx,
              pool,
              openid: credential.openid,
              skipAccountId: id,
            })
            if (existing !== undefined) {
              /**
               * ⚠️⚠️ **必须**先记合并重定向（2026-11-09 评审 C1，IKLI7J 同型）。
               *
               * 本分支会删掉自己的占位条目 ⇒ `login.poll` 的四道出口全部落空：
               * `loginFailureOf`(undefined) → `accounts.find`(占位已删) →
               * `takeFreshLoginMergedRedirect`(从没记过) →
               * `magicrewBrowserLoginInFlight.has`(任务已结束) ⇒ 永远
               * `{done:false}`。用户看到的是「授权成功、账号也建好了，弹窗却转
               * 5 分钟圈然后报超时」，且该路径不 `loadAccounts()` ⇒ 卡片不刷新。
               *
               * 这是**主路径**：`findMarvisAccountByOpenid` 按 openid 判重，
               * 同一账号第二次登录必然命中本分支。
               */
              rememberLoginMergedRedirect(id, existing.id)
              /**
               * ⚠️ **顺序不能反：先删自己的占位，再写旧卡的凭据**（2026-11-02 二审自纠）。
               *
               * `account-pool.removeAccount` 内部会 `credentials.unset(自己条目的 ref)`。
               * 正常情况两张卡的 ref 由不同的 Key 派生、不会相同；但**万一相同**
               * （上游哪天改成复用同一把 Key），先写后删就会把刚写进旧卡的那份凭据
               * 一起清掉 —— 表现为旧卡突然「凭据未配置」，且没有任何错误日志。
               * 反过来先删，最坏只是旧卡没写成、占位已消失，用户重登一次即可。
               */
              await pool.removeAccount(id).catch(() => undefined)
              await ctx.credentials.set(credentialRef(existing.credentialRef), JSON.stringify(credential))
              await pool.updateAccount(existing.id, {
                nickname: marvisAccountLabel(credential.nickname, credential.login_type),
                ...marvisExpiresAtPatch(credential),
              })
              return { done: true, success: true }
            }
            await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
            await pool.updateAccount(id, {
              nickname: marvisAccountLabel(credential.nickname, credential.login_type),
              ...marvisExpiresAtPatch(credential),
            })
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          /**
           * ③ 任务结束后**必须**清两张表（`finally` 而不是 `.then`）：否则一次失败
           *    就把这个 id 永久钉在表里（表无界增长、同一 id 再也开不了新一轮）。
           */
          void (async () => {
            try {
              await task
            } catch {
              // 不该发生：上面两个分支都把异常收成了返回值。仍要兜住 ——
              // 一次未捕获拒绝会跳过下面的清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        if (magicrewSite !== undefined && magicrewAuthOf !== undefined && req.mode === 'local-browser') {
          let credential: MagicrewCredential | undefined
          try {
            credential = await magicrewAuthOf.importFromLocalBrowser()
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            // ⚠️ 读盘 / 签发失败与「本机没有登录态」是两件事，文案必须分开
            //    （否则用户被引导去重新登录一个其实已经登录过的站点）。
            throw new Error(`${magicrewSiteName}：读取本机浏览器登录态失败：${reason}`)
          }
          if (credential === undefined) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `未在本机浏览器里找到${magicrewSiteName}的登录态`
                  + `（请先在 Edge/Chrome 里登录 ${magicrewIntl ? 'www.magicrew.ai' : 'www.letsmagic.cn'} 后重试）`,
              },
            }
          }
          /**
           * ⚠️⚠️ **新建之前先判重**（用户 2026-10-29 明确要求）：判据是**凭据指纹**
           * （同一个超级麦吉账号），命中就**只刷新那一条**（同一个 id、同一个 ref），
           * 不再新建 —— 而不是先造一张卡、再靠读取侧或 UI 去滤重。
           *
           * ⚠️ 判重实现只此一份（`findMagicrewAccountByFingerprint`），网页版登录腿
           * 走同一个函数：两份拷贝必然漂移（本仓库已记过「一文件两套同义判据」的事故）。
           */
          const existing = await findMagicrewAccountByFingerprint({
            ctx,
            pool,
            provider: magicrewSite,
            fingerprint: magicrewCredentialFingerprint(credential.jwt),
          })
          if (existing !== undefined) {
            // 同一个账号 ⇒ 只刷新它的凭据与展示字段，**不新增条目**。
            await ctx.credentials.set(
              credentialRef(existing.credentialRef),
              JSON.stringify(credential),
            )
            await pool.updateAccount(existing.id, {
              nickname: magicrewDisplayNickname(credential, magicrewDisplayProduct),
              ...magicrewExpiresAtPatch(credential),
            })
            return { ok: true, value: { accountId: existing.id, loginUrl: '' } }
          }
          // 新账号：凭据写到它**自己的** ref（与下面那条手机号密码分支同形），
          // 池条目也照它的写法（`refreshable: true`：本家有真实续期端点）。
          await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
          await pool.addAccount({
            id,
            provider: magicrewSite,
            nickname: magicrewDisplayNickname(credential, magicrewDisplayProduct),
            enabled: true,
            credentialRef: refName,
            refreshable: true,
            createdAt: Date.now(),
            ...magicrewExpiresAtPatch(credential),
          })
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * ⚠️⚠️ **超级麦吉：网页版登录**（`mode: 'browser'`）—— 三步式的**第一步**。
         *
         * ## 这个分支只做三件事，**不 await 用户**
         *
         * 1. 先登记一条**占位条目**（无凭据）—— `login.poll` 靠它知道「这个 id 存在」；
         * 2. 起一个**后台任务**去开窗 + 等用户 + 签发 + 落库（`loginViaBrowser` 那一条
         *    完整的腿，含它在 `finally` 里的收窗）；
         * 3. **立刻**返回 `{ accountId, loginUrl: '' }`。
         *
         * ⚠️⚠️ 为什么不能同步等（2–5 分钟的阻塞 RPC）：完整理由见
         * `magicrewBrowserLoginInFlight` 上方那张表 —— 一句话是「客户端的按钮闸门
         * 会提前释放 ⇒ 用户再点一次就开第二个窗口」。
         *
         * ## 与 `mode: 'local-browser'` 的区别（两者都是「读登录态」）
         *
         * | | `local-browser` | `browser` |
         * |---|---|---|
         * | 开窗 | 否 | **是**（独立 profile，可见） |
         * | 时长 | 毫秒级 | **分钟级**（等用户） |
         * | 失败形态 | 立刻回错误、不建账号 | 先建占位条目，`login.poll` 报终态并**删掉**它 |
         *
         * ⚠️ 失败收尾**必须走 `failLogin`**（不自己 `removeAccount`）：它先判
         * 「凭据是否其实已落库」（登录成功后的记账失败不得删号），再记终态供
         * `login.poll` 报出原因。十余家 provider 走同一条，别在这里手写第二份。
         *
         * ⚠️ **单飞**：同一 `accountId` 只会有一轮（`account.create` 每次新生成 id，
         * 故这里防的是「同一 id 被重复创建」这种异常路径 —— 幂等保护，不是正常流）。
         */
        if (magicrewSite !== undefined && magicrewAuthOf !== undefined && req.mode === 'browser') {
          // ① 占位条目：**先登记再开窗**。顺序不可颠倒 —— `login.poll` 在这之后
          //    任何一刻到达都必须能查到它（客户端 1 秒一拍，而开浏览器要几百毫秒）。
          await pool.addAccount({
            id,
            provider: magicrewSite,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: true,
            createdAt: Date.now(),
          })
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          /**
           * ② 后台任务。**不 await**（见上）。
           *
           * ⚠️ 三段式（与 `exchangeOfficeAceLogin` 同一条纪律）：`loginViaBrowser`
           * 内部已经把「等用户 → 签发 → 落库」串完，但它**不写账号池**
           *（凭据只落 `defaultCredentialRef`，账号 id/ref 是 RPC 层的事）⇒ 回填这一步
           * 在本函数里做，且**必须在落库之后**。
           */
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let credential: MagicrewCredential | undefined
            try {
              credential = await magicrewAuthOf.loginViaBrowser()
            } catch (error) {
              /**
               * ⚠️ 抛错 = **真失败**（浏览器起不来 / 签发网络异常）。文案要可读：
               * `browserNotFoundMessage` 那段多行提示就是这个 try 带出来的。
               */
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            if (credential === undefined) {
              /**
               * ⚠️ `undefined` = **用户没登完**（超时 / 自己关了窗口）。这不是
               * 异常路径，但仍是一条**终态**：占位条目留着就是幽灵卡片，
               * 而「静默转圈到客户端 5 分钟超时」正是 IKLI7J 要根治的那个形态。
               * ⇒ 同样走 `failLogin`（记终态 + 删占位条目）。
               */
              const message = await failLogin(
                id,
                new Error('网页登录未完成（超时或窗口已关闭）'),
              )
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 这一步之后凭据已在库里 ⇒ 任何失败都**不得**再删号（`failLogin` 自己会判）。
            /**
             * ⚠️⚠️ **判重与 `mode: 'local-browser'` 走同一个函数**（唯一一份实现）：
             * 「同一个超级麦吉账号已经有一张卡」⇒ 把新凭据写到**它**的 ref，并删掉
             * 自己那张占位条目（否则用户看到两张卡指向同一个号）。
             *
             * ⚠️ `skipAccountId: id` 不可省：本条腿的占位条目已经在池里，不排除自己
             * 就会把「我刚建的占位」判成「已存在的同账号」（若它恰好已带上凭据）。
             */
            const existing = await findMagicrewAccountByFingerprint({
              ctx,
              pool,
              provider: magicrewSite,
              fingerprint: magicrewCredentialFingerprint(credential.jwt),
              skipAccountId: id,
            })
            if (existing !== undefined) {
              /**
               * ⚠️ 顺序：先写凭据、再删条目。反过来的话删条目（连带 `unset`）
               * 会把唯一那份刚写好的凭据一起清掉。
               *
               * ⚠️ 占用位条目自己的 ref 上的凭据也要清掉（`loginViaBrowser` 只写
               * `defaultCredentialRef`，但占位 ref 上本来就没有值 —— 这里显式
               * `unset` 是为了万一将来那条腿改了写入位置时不留孤儿凭据）。
               */
              await ctx.credentials.set(credentialRef(existing.credentialRef), JSON.stringify(credential))
              await pool.updateAccount(existing.id, {
                nickname: magicrewDisplayNickname(credential, magicrewDisplayProduct),
                ...magicrewExpiresAtPatch(credential),
              })
              await ctx.credentials.unset(credentialRef(refName)).catch(() => undefined)
              await pool.removeAccount(id).catch(() => undefined)
              return { done: true, success: true }
            }
            // 新账号：凭据写到它**自己的** ref（与 `local-browser` 分支同形）。
            await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
            await pool.updateAccount(id, {
              nickname: magicrewDisplayNickname(credential, magicrewDisplayProduct),
              ...magicrewExpiresAtPatch(credential),
            })
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          /**
           * ⚠️ 任务结束后**必须**清两张表（`finally` 而不是 `.then`）：否则一次失败
           * 就把这个 id 永久钉在表里（`login.poll` 会对它一直 `await` 一个已结束的
           * promise —— 那本身无害，但表会无界增长、且同一 id 再也开不了新一轮）。
           */
          void (async () => {
            try {
              await task
            } catch {
              // 不该发生：上面两个分支都把异常收成了返回值。仍要兜住 ——
              // 一次未捕获拒绝会跳过下面的清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * ⚠️⚠️ **MonkeyCode：网页版登录**（`mode: 'browser'`）—— 两步式的**第一步**。
         *
         * 用户明确要求（2026-11-02）：「新建账号是浏览器登录」。手工粘三格
         * （API Key / Signing Secret / Session Cookie）被判为不符合插件范式 ——
         * 尤其 `monkeycode_ai_session` 是 **HttpOnly**，用户在浏览器里根本拿不到。
         *
         * 三段式与 magicrew 同型（理由逐条相同，见上一分支的注释）：
         * ① 先登记占位条目（`login.poll` 靠它知道 id 存在）；
         * ② 起后台任务：开窗 → 等用户登 → 读 cookie → 换网关凭据 → 落库；
         * ③ **立刻**返回 `{ accountId, loginUrl: '' }`，客户端走 `login.poll` 轮询。
         *
         * ⚠️ **绝不 await 用户**：等登录是分钟级的，同步等会让客户端按钮闸门提前释放，
         *    用户再点一次就开第二个窗口。
         * ⚠️ 失败**一律走 `failLogin`**：它先判「凭据是否其实已落库」（登录成功后的
         *    记账失败不得删号），再记终态供 `login.poll` 报出原因。
         */
        const monkeycodeProduct = provider === MONKEYCODE.id
          ? MONKEYCODE
          : provider === MONKEYCODE_INTL.id ? MONKEYCODE_INTL : undefined
        const monkeycodeAuthOf = monkeycodeProduct === undefined
          ? undefined
          : monkeycodeProduct.id === MONKEYCODE.id ? auths.monkeycode : auths.monkeycodeintl
        if (monkeycodeProduct !== undefined && monkeycodeAuthOf !== undefined && req.mode === 'browser') {
          await pool.addAccount({
            id,
            provider: monkeycodeProduct.id,
            nickname: monkeycodeProduct.displayName,
            enabled: true,
            credentialRef: refName,
            /**
             * ⚠️ 恒 `false`：MonkeyCode 的凭据是**静态材料**（网关 key 由平台签发、
             * 没有 refresh 端点）。写 `true` 会让续期调度把它当成可续期的账号。
             */
            refreshable: false,
            createdAt: Date.now(),
          })
          /**
           * ⚠️ 这两张表按 `accountId` 键、**与 provider 无关**（名字里的 magicrew 是
           * 历史原因，表本身是通用的）。登记它们有两个用处：
           * ① 首页列表能标出「登录中」；② `sweepAbandonedMagicrewBrowserLogins`
           * 的判据 1 会放过「有在途任务」的条目（否则会删掉正在登录的账号）。
           */
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let credential: MonkeycodeCredential | undefined
            try {
              credential = await monkeycodeAuthOf.loginViaBrowser()
            } catch (error) {
              /**
               * ⚠️ 抛错 = **真失败**（浏览器起不来 / 换凭据被拒）。文案要可读：
               * `loginViaBrowser` 已经把上游原因拼进 message，这里原样交给 `failLogin`。
               */
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            if (credential === undefined) {
              /**
               * ⚠️ `undefined` = **用户没登完**（超时 / 自己关了窗口）。这不是异常路径，
               * 但仍是一条**终态**：占位条目留着就是幽灵卡片，而「静默转圈到客户端
               * 5 分钟超时」正是 IKLI7J 要根治的形态 ⇒ 同样走 `failLogin`。
               */
              const message = await failLogin(id, new Error('网页登录未完成（超时或窗口已关闭）'))
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 这一步之后凭据已在库里 ⇒ 任何失败都**不得**再删号（`failLogin` 自己会判）。
            /**
             * ⚠️⚠️ 判重（2026-11-02 审查 B🟡-5，同日二版更正）：**必须按 `user_id` 判**。
             *
             * ## 为什么不能用 `access_token` 派生（第一版就是这么写的，恒不命中）
             *
             * `monkeycodeSlotNamesOf` 按 `access_token` **尾 8 位**派生 id 与 ref（见
             * `src/monkeycode-rpc.ts`），而浏览器登录**每次都重新兑换**并签发
             * **新的一对**（`src/monkeycode-credits.ts` 的 `exchangeBaizhiSessionForKey`
             * 注释：「兑换每次都签发新的一对，上游没有幂等键」）⇒ 同一账号第二次登录
             * 拿到的新 key 必然算出**不同**的 ref ⇒ `duplicate` 恒 `undefined`，
             * 这一整块是死代码，「同一账号多张卡」根本没修好。
             *
             * 这正是 `src/account-pool.ts` 里 AutoClaw 的同型事故（「拿每次轮换的
             * `access_token` 当身份判据 ⇒ 同一账号每登一次多一张卡」）。
             *
             * ## 稳定身份从哪来
             *
             * 兑换接口的返回值带 `id`（`value.id`），`MonkeycodeAuth.loginViaBrowser`
             * 已把它写进凭据的 `user_id`（见 `src/monkeycode-auth.ts`）⇒ 用它与
             * 已有账号逐条比对（要 `credentials.resolve`，因为 `user_id` 在凭据 JSON 里）。
             *
             * ⚠️ `user_id` 缺失（旧凭据 / 上游没给）时**不做判重**，宁可多一张卡也不能
             * 把两个不同账号误并成一个（那会把别人的 Key 覆盖掉）。
             */
            const duplicateUser = credential.user_id
            let duplicate: { id: string; credentialRef: string } | undefined
            if (typeof duplicateUser === 'string' && duplicateUser !== '') {
              for (const entry of pool.listAccountsByProvider(monkeycodeProduct.id)) {
                if (entry.id === id) continue
                const raw = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
                if (raw === undefined) continue
                // ⚠️ `resolve()` 返回的是 `{ value }` 包装，不是裸字符串。
                let parsed: unknown
                try {
                  parsed = JSON.parse(raw.value)
                } catch {
                  continue
                }
                if (typeof parsed !== 'object' || parsed === null) continue
                const otherUserId = (parsed as { user_id?: unknown }).user_id
                if (otherUserId === duplicateUser) {
                  duplicate = { id: entry.id, credentialRef: entry.credentialRef }
                  break
                }
              }
            }
            if (duplicate !== undefined) {
              // 让可能早于本任务结束的 `login.poll` 直接拿到成功终态（见 `loginMergedRedirect` 注释）。
              rememberLoginMergedRedirect(id, duplicate.id)
              /**
               * ⚠️ **顺序不能反：先删自己的占位，再写旧卡的凭据**（2026-11-02 二审自纠）。
               *
               * `account-pool.removeAccount` 内部会 `credentials.unset(自己条目的 ref)`。
               * 正常情况两张卡的 ref 由不同的 Key 派生、不会相同；但**万一相同**
               * （上游哪天改成复用同一把 Key），先写后删就会把刚写进旧卡的那份凭据一起
               * 清掉 —— 表现为旧卡突然「凭据未配置」，且没有任何错误日志。
               * 反过来先删，最坏只是旧卡没写成、占位已消失，用户重登一次即可。
               */
              await pool.removeAccount(id)
              await ctx.credentials.set(
                credentialRef(duplicate.credentialRef),
                JSON.stringify(credential),
              )
              // ⚠️ 昵称优先沿用**旧卡自己的**（`credential.nickname` 是平台给的账号名，
              //    已包含在凭据里）：命中判重时把昵称重置成 `displayName` 会冲掉用户
              //    自定义的名字（baizhi 那条用的是 `?? displayName`，这里对齐）。
              await pool.updateAccount(duplicate.id, {
                ...(typeof credential.nickname === 'string' && credential.nickname !== ''
                  ? { nickname: credential.nickname }
                  : {}),
              })
              return { done: true, success: true }
            }
            await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
            await pool.updateAccount(id, { nickname: monkeycodeProduct.displayName })
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          /**
           * ⚠️ 任务结束后**必须**清两张表（`finally` 而不是 `.then`）：否则一次失败
           * 就把这个 id 永久钉在表里（表会无界增长、且同一 id 再也开不了新一轮）。
           */
          void (async () => {
            try {
              await task
            } catch {
              // 不该发生：上面两个分支都把异常收成了返回值。仍要兜住 ——
              // 一次未捕获拒绝会跳过下面的清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * 百智云（2026-11-02 二版）**浏览器登录**：开窗让用户登进控制台，
         * 读控制台 cookie（`sl-session` + `baizhi_session`），用 cookie 换 `sk-` Key。
         *
         * ## 为什么要这一步（用户报障驱动的设计）
         *
         * 第一版只做「粘贴 API Key」，结果两侧都不对：
         * ① 用户要去控制台复制 Key（纯负担）；
         * ② 卡片上**没有积分** —— 因为积分在控制台 `baizhi.cloud`，只认 cookie，
         *    `sk-` 走 `x-api-key` 打过去 401。
         *
         * 实测 `GET /api/v1/user/api-keys`（cookie 认证）直接返回明文
         * `{"items":[{"key":"sk-…"}]}` ⇒ 一次登录既拿到 Key 又拿到积分能力。
         *
         * ## 三段式（与 magicrew / monkeycode 完全同构）
         *
         * ① 先登记占位条目（让 `login.poll` 知道这个 id 存在）；
         * ② 后台任务**不 await**（等登录是分钟级的，同步等会让客户端按钮闸门
         *    提前释放 ⇒ 用户再点一次开第二个窗口），失败/未完成一律走 `failLogin`；
         * ③ 立刻返回 `{ accountId, loginUrl: '' }`。
         */
        if (provider === BAIZHI.id && req.mode === 'browser') {
          await pool.addAccount({
            id,
            provider: BAIZHI.id,
            nickname: BAIZHI.displayName,
            enabled: true,
            credentialRef: refName,
            // 静态 Key + 网页登录态，两者都没有 refresh 端点。
            refreshable: false,
            createdAt: Date.now(),
          })
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let credential: BaizhiCredential | undefined
            try {
              credential = await auths.baizhi.loginViaBrowser()
            } catch (error) {
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            if (credential === undefined) {
              // 用户没登完（超时 / 自己关窗）也是终态：占位条目留着就是幽灵卡片。
              const message = await failLogin(id, new Error('网页登录未完成（超时或窗口已关闭）'))
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 这一步之后凭据已在库里 ⇒ 任何失败都不得再删号（`failLogin` 自己会判）。
            /**
             * ⚠️ 判重（同 monkeycode 两站，2026-11-02 审查 B🟡-5；二审补强）：
             * 百智云每次浏览器登录**通常**读回同一把 `sk-`（此时按 ref 判重就够），
             * 但用户在控制台**重建过 API Key** 之后 key 变了、`user_id` 没变 ⇒
             * 只按 ref 判会多出一张卡。故**先按 `user_id` 比，再退回按 ref 比**。
             *
             * 与 monkeycode 的差异：百智云的 `user_id` 来自控制台 `GET /api/v1/user/profile`
             * 的 `id`（`BaizhiAuth.loginViaBrowser` 写入），同样是平台下发的稳定身份。
             */
            const duplicateUser = credential.user_id
            const slotNames = baizhiSlotNamesOf(credential.access_token)
            let duplicate = pool.listAccountsByProvider(BAIZHI.id)
              .find((entry) => entry.id !== id && entry.credentialRef === slotNames.refName)
            if (
              duplicate === undefined
              && typeof duplicateUser === 'string' && duplicateUser !== ''
            ) {
              for (const entry of pool.listAccountsByProvider(BAIZHI.id)) {
                if (entry.id === id) continue
                const raw = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
                if (raw === undefined) continue
                let parsed: unknown
                try {
                  parsed = JSON.parse(raw.value)
                } catch {
                  continue
                }
                if (typeof parsed !== 'object' || parsed === null) continue
                if ((parsed as { user_id?: unknown }).user_id === duplicateUser) {
                  duplicate = entry
                  break
                }
              }
            }
            if (duplicate !== undefined) {
              rememberLoginMergedRedirect(id, duplicate.id)
              // ⚠️ 先删自己占位再写旧卡（同 monkeycode 的理由：`removeAccount` 会 unset 自己 ref）。
              await pool.removeAccount(id)
              await ctx.credentials.set(
                credentialRef(duplicate.credentialRef),
                JSON.stringify(credential),
              )
              // 旧卡已有名字就留着，别用平台账号名把它冲掉。
              await pool.updateAccount(duplicate.id, {
                ...(typeof credential.nickname === 'string' && credential.nickname !== ''
                  ? { nickname: credential.nickname }
                  : {}),
              })
              return { done: true, success: true }
            }
            await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
            await pool.updateAccount(id, {
              nickname: credential.nickname ?? BAIZHI.displayName,
            })
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          void (async () => {
            try {
              await task
            } catch {
              // 不该发生：上面两个分支都把异常收成了返回值；仍兜住以免跳过清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * QuWork（`qurwork`，2026-12-08）**网页登录**（`mode: 'browser'`）
         * —— 两步式的第一步。
         *
         * 与 baizhi / monkeycode 同构：
         * ① 先登记占位条目（`login.poll` 靠它知道 id 存在）；
         * ② 后台任务开可见浏览器，等用户在 `quwork.cn/chat/login` 登完，
         *    从 `localStorage['quwork-chat-auth'].session.llmToken` 读回模型令牌；
         * ③ 立刻返回 `{ accountId, loginUrl: '' }`，客户端走 `login.poll` 轮询。
         *
         * ⚠️ **绝不 await 用户**：登录是分钟级的，同步等会让客户端按钮闸门
         *    提前释放，用户再点一次就开第二个窗口。
         * ⚠️ 失败 / 未完成一律走 `failLogin`：它先判「凭据是否其实已落库」，
         *    再记终态供 `login.poll` 报出原因并清掉占位条目。
         */
        if (provider === QURWORK.id && req.mode === 'browser') {
          await pool.addAccount({
            id,
            provider: QURWORK.id,
            nickname: QURWORK.displayName,
            enabled: true,
            credentialRef: refName,
            // `llm_token` 没有换发端点 ⇒ 诚实标记为不可续期。
            refreshable: false,
            createdAt: Date.now(),
          })
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let credential: QurworkCredential | undefined
            try {
              credential = await auths.qurwork.loginViaBrowser()
            } catch (error) {
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            if (credential === undefined) {
              const message = await failLogin(id, new Error('网页登录未完成（超时或窗口已关闭）'))
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 这一步之后凭据已在库里 ⇒ 任何失败都不得再删号（`failLogin` 自己会判）。
            /**
             * ⚠️ 判重按 **`user_id`**：`llm_token` 虽然看起来长期有效，但上游有权
             * 在重新登录时换发；拿它当身份会在「同一账号重登」时多出一张卡
             * （AutoClaw / MonkeyCode 都踩过同型事故）。拿不到 `user_id` 时
             * **不做判重**（宁可多一张卡，也不误并两个不同账号）。
             */
            const duplicateUser = credential.user_id
            let duplicate: { id: string, credentialRef: string } | undefined
            if (typeof duplicateUser === 'string' && duplicateUser !== '') {
              for (const entry of pool.listAccountsByProvider(QURWORK.id)) {
                if (entry.id === id) continue
                const raw = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
                if (raw === undefined) continue
                try {
                  const parsed = JSON.parse(raw.value) as { user_id?: unknown }
                  if (parsed.user_id === duplicateUser) {
                    duplicate = { id: entry.id, credentialRef: entry.credentialRef }
                    break
                  }
                } catch {
                  continue
                }
              }
            }
            if (duplicate !== undefined) {
              rememberLoginMergedRedirect(id, duplicate.id)
              // ⚠️ 先删自己的占位条目，再写旧卡：`removeAccount` 会 unset 自己的 ref，
              //    反过来会误删刚写进旧卡的那份凭据。
              await pool.removeAccount(id)
              await ctx.credentials.set(credentialRef(duplicate.credentialRef), JSON.stringify(credential))
              await pool.updateAccount(duplicate.id, { nickname: qurworkDisplayName(credential) })
              return { done: true, success: true }
            }
            await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
            await pool.updateAccount(id, { nickname: qurworkDisplayName(credential) })
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          void (async () => {
            try {
              await task
            } catch {
              // 上面两个分支都把异常收成了返回值；仍兜住以免跳过清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * DevEco Code（`deveco`，2026-12-12）**华为账号网页 OAuth**
         * （`mode: 'browser'`）—— 两步式的第一步。
         *
         * 与上面 QuWork 同构（占位条目 + 后台任务 + **立刻**返回），但有一处
         * 关键差异：本家有真实的 `authorize` URL，必须把它**一并返回**给前端。
          * ⚠️ 浏览器**由宿主侧打开**，与其余浏览器登录渠道同款走**无痕独立窗口**
          *    （`openIncognitoWindow`：每次全新 profile ⇒ 不带用户日常浏览器里的
          *    登录状态，连续新建两个账号也不会被静默复用成同一个号）。
          *    - 拉起成功 ⇒ `incognitoOpened: true`，前端**不再**自己开窗（再开一次
          *      用户会同时看到两个登录页），直接进入 `login.poll` 轮询；
          *    - 拉起失败（读不到默认浏览器 / 面板关了「自动打开浏览器」/ spawn 失败）
          *      ⇒ `incognitoOpened: false`，前端按 `loginUrl` 打开普通窗口，或
          *      （自动开窗被关闭时）把链接交给用户 —— 与 codearts 分支同一条语义。
          * 
          * ⚠️ 这里**必须**给 `startLogin` 传 `openBrowser: false`：登录入口默认会
          *    自己调系统默认浏览器，不关掉的话它先开一个标签页、这里再开一个无痕窗
          *    ⇒ 用户同时面对两个登录页。
         *
         * ⚠️ 与 QuWork 的第二处差异：`auths.deveco.startLogin()` 返回的 `result`
         *    在 resolve **之前**已把凭据写进库、并把 `expiresAt` / `refreshable` /
         *    昵称回写池（见 `DevecoAuth.startLogin` 的落盘收口）⇒ 成功路径
         *    **不要**再写一次凭据（重复写会覆盖续期竞态里刚更新的那一份）。
         * ⚠️ 占位条目**必须先登记再开窗**：客户端 1 秒一拍 `login.poll`，
         *    而 `startLogin` 要几百毫秒才返回 URL。
         */
        if (provider === DEVECO.id && req.mode === 'browser') {
          await pool.addAccount({
            id,
            provider: DEVECO.id,
            nickname: DEVECO.displayName,
            enabled: true,
            credentialRef: refName,
            // 凭据尚未到手 ⇒ 此刻确实不可续期（占位条目）。登录成功后
            // `DevecoAuth.startLogin` 会按「有没有长期 JWT」回写成 true。
            refreshable: false,
            createdAt: Date.now(),
          })
          magicrewBrowserLoginPendingAt.set(id, Date.now())
          let started: Awaited<ReturnType<typeof auths.deveco.startLogin>>
          try {
            started = await auths.deveco.startLogin({ refName, pool, accountId: id, openBrowser: false })
          } catch (error) {
            // 连本地回调 server 都没起来（端口/权限）：占位条目必须收掉。
            const message = await failLogin(id, error)
            return message === undefined
              ? { ok: true, value: { accountId: id, loginUrl: '' } }
              : { ok: false, error: { code: 'bad-request', message } }
          }
          const task = (async (): Promise<{ done: boolean, success?: boolean, error?: string }> => {
            let tokenSet: Awaited<typeof started.result>
            try {
              tokenSet = await started.result
            } catch (error) {
              // 超时 / 用户关窗 / 换证失败：文案由 `deveco-oauth.ts` 产出，可直接展示。
              const message = await failLogin(id, error)
              return message === undefined
                ? { done: true, success: true }
                : { done: true, success: false, error: message }
            }
            // 凭据已在库、池内元数据也已回填 ⇒ 此后任何一步失败都不该报「登录失败」。
            try {
              /**
               * ⚠️ 判重按 **`user_id`**（`access_token` / 长期 JWT 每次登录都可能
               * 换发，不能当身份）。拿不到 `user_id` 时
               * `findAccountIdByIdentityField` 返回空串 ⇒ 按它自己的约定
               * **不做判重**（宁可多一张卡，也不误并两个不同账号）。
               */
              const duplicateId = await pool.findAccountIdByIdentityField(
                DEVECO.id,
                'user_id',
                typeof tokenSet.userId === 'string' ? tokenSet.userId : '',
                id,
              )
              if (duplicateId.length > 0) {
                const existing = pool.listAccountsByProvider(DEVECO.id)
                  .find((entry) => entry.id === duplicateId)
                if (existing !== undefined) {
                  const own = pool.findAccount(id)
                  // ① 先把本次凭据写到旧卡的 ref（顺序不能反：`removeAccount`
                  //    会 unset **自己**那个 ref）。
                  const mine = await ctx.credentials
                    .resolve(credentialRef(refName))
                    .catch(() => undefined)
                  if (mine !== undefined) {
                    await ctx.credentials.set(credentialRef(existing.credentialRef), mine.value)
                  }
                  // ② 旧卡承接到期时刻 / 可续期 / 昵称：直接取占位条目上刚由
                  //    `startLogin` 对账好的值（不在这里重算第二份）。
                  await pool.updateAccount(existing.id, {
                    ...own === undefined ? {} : {
                      refreshable: own.refreshable,
                      ...own.expiresAt === undefined ? {} : { expiresAt: own.expiresAt },
                      ...own.nickname.length === 0 ? {} : { nickname: own.nickname },
                    },
                  })
                  // ③ 让 `login.poll` 对**占位 id** 仍报成功（条目即将被删）。
                  rememberLoginMergedRedirect(id, existing.id)
                  await pool.removeAccount(id)
                }
              }
            } catch (error) {
              // 判重/合并失败**不得**报成「登录失败」：凭据已经在库、卡片也在，
              // 最坏只是多一张指向同一账号的卡（用户可手动删）。
              ctx.logger?.warn?.(
                `[jet-hub] deveco 登录成功但判重合并失败（账号 ${id} 照常保留）：${String(error)}`,
              )
            }
            return { done: true, success: true }
          })()
          magicrewBrowserLoginInFlight.set(id, task)
          void (async () => {
            try {
              await task
            } catch {
              // 上面所有分支都把异常收成了返回值；仍兜住以免跳过清理。
            }
            magicrewBrowserLoginInFlight.delete(id)
            magicrewBrowserLoginPendingAt.delete(id)
          })()
          // 无痕窗**在用户点击的同步窗口内**拉起（上面没有任何等待），失败时
          // `openIncognitoWindow` 自己返回 `false`（不抛），由前端回退。
          const incognitoOpened = openIncognitoWindow(started.loginUrl)
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl, incognitoOpened } }
        }

        /**
         * ⚠️ 超级麦吉（Magicrew）**没有「手机号 + 密码」登录**（2026-10-29 删除）。
         *
         * 上游 `phone_password` 端点确实存在（magpie 的 `api.mjs` 实测过 200），但
         * 参考实现里那个 `login()` **零调用者** —— 它是未被采用的探索代码；
         * 真实入口是短信验证码，而短信必须先解「旋转验证码」⇒ 要识图模型。
         * ⇒ 本家只走两条**无门槛**的路（都在上面/下面各一个 `mode` 分支）：
         *    · `mode: 'local-browser'` —— 读本机 Edge/Chrome 的登录态（免开窗）
         *    · `mode: 'browser'` —— 开窗让用户在网页里登录，再读回来
         * 不带 `mode` 落到这里 ⇒ 明确报错，不要静默降级成别的登录方式。
         */
        if (magicrewSite !== undefined) {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: `${magicrewSiteName}请用「从本机浏览器导入」或「网页登录」，不支持手机号密码登录`,
            },
          }
        }

        /**
         * ## 豆包（Doubao）登录：**无浏览器两条腿**（2026-11-25 起）
         *
         * | mode | 形态 | 需要浏览器 |
         * |---|---|---|
         * | `'qr'`（**缺省**） | 宿主调 passport 接口取码 → 面板内画二维码 → 轮询扫码状态 | **不需要** |
         * | `'cookie'`（2026-11-26） | 用户粘贴浏览器里的 `Cookie` 头 → 解析 `sessionid` → 落库 | **不需要** |
         *
         * ⚠️ 2026-11-25 起**浏览器腿已删除**：这条实现需要运行环境里有可驱动的
         *    Chromium，容器 / 无桌面服务器上不可用（不特指某一种部署形态）。
         *
         * ⚠️ 为什么后来加了 `'cookie'`：豆包扫码在**扫码后**强制要求 SDK 现场算的
         *    `sign` / `qs` / `a_bogus`（三者绑定当次请求的 query，纯 HTTP 造不出来），
         *    无浏览器环境必然卡在 `error_code=2156 服务繁忙`。扫码前一切正常，因此
         *    症状是「二维码能出、能扫、扫完永远不消失」。粘 cookie 不经过 passport
         *    的强校验，是同一份登录态的另一条入口。
         */
        /**
         * 落库（两条腿共用）：按 `sessionid` 判重 → 刷新既有条目或写自己的 ref。
         *
         * ⚠️ 判重键是 **`sessionid`**（账号稳定身份），不是整串 cookie：重登会换
         * `ttwid` / `sid_tt` 等，拿整串判重会「每登一次多一张卡」。
         */
        const landDoubaoCredential = async (credential: unknown): Promise<void> => {
          const fingerprint = doubaoSessionIdOf(credential)
          if (fingerprint !== undefined) {
            for (const existing of pool.listAccountsByProvider('doubao')) {
              if (existing.id === id) continue
              let existingFingerprint: string | undefined
              try {
                const resolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
                existingFingerprint = resolved === undefined
                  ? undefined
                  : doubaoSessionIdOf(JSON.parse(resolved.value))
              } catch { existingFingerprint = undefined }
              if (existingFingerprint !== fingerprint) continue
              await ctx.credentials.set(credentialRef(existing.credentialRef), JSON.stringify(credential))
              await pool.updateAccount(existing.id, { nickname: '豆包账号' })
              await ctx.credentials.unset(credentialRef(refName)).catch(() => undefined)
              await pool.removeAccount(id).catch(() => undefined)
              return
            }
          }
          await ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
          await pool.updateAccount(id, { nickname: '豆包账号' })
        }

        /**
         * ★★ **豆包 cookie 导入**（`mode: 'cookie'`，2026-11-26）。
         *
         * 用户在自己浏览器登录 www.doubao.com 后，把 `Cookie` 头整段粘进面板；
         * 这里解析 `sessionid`（账号稳定身份）、探活一次、然后与扫码腿共用
         * `landDoubaoCredential` 落库（同一 `sessionid` 会刷到既有卡上，不重复建号）。
         *
         * 探活是**只读**的（`landing/get`，不发签到）：有效会话回 `code:0`，
         * 失效会话回 `710012001 登录已过期`。⚠️ 探活**失败但不确定**时放行 ——
         * 一次网络抖动不该把有效 cookie 拒掉，真失效留到首次签到暴露。
         */
        /**
         * ★★ **TeleAgent（天翼 AI，2026-12）登录入口**。
         *
         * 两条路：
         * - `mode: 'import-existing'`：只读本机旧连接器的 `TELEAGENT_ACCESS_TOKEN`
         *   （**不覆盖**该 ref，保留回滚能力）；设备 id 优先沿用旧 ref
         *   `TELEAGENT_INSTALL_ID` / `TELEAGENT_DEVICE_ID`；
         * - `mode: 'token'`：解析粘贴的 token / deeplink / 旧凭据 JSON。
         *
         * 两边都先调 `cowork/user_info` 校验，再按稳定 `account_id` 判重：
         * 同一账号再次导入只更新原卡片与凭据，不新建重复卡。凭据写入新 ref
         * `TELEAGENT_ACCOUNT_*` 失败时撤回刚建的卡（与豆包同款）。
         * 没有 refresh 端点（JWT 约 30 天），过期只能重新导入。
         */
        if (provider === 'teleagent') {
          const log = (message: string) => { ctx.logger?.info?.(`[jet-hub] ${message}`) }
          if (req.mode !== 'token' && req.mode !== 'import-existing') {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: 'TeleAgent 只支持导入本机已有登录（mode: "import-existing"）或粘贴登录 token（mode: "token"）。',
              },
            }
          }
          const readLegacyRef = async (name: string): Promise<string | undefined> => {
            try {
              const resolved = await ctx.credentials.resolve(credentialRef(name))
              const value = resolved?.value?.trim()
              return value !== undefined && value !== '' ? value : undefined
            } catch {
              return undefined
            }
          }
          let pasted: TeleagentPastedCredential
          if (req.mode === 'import-existing') {
            const legacy = await readLegacyRef('TELEAGENT_ACCESS_TOKEN')
            if (legacy === undefined) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: '没有在本机找到旧的 TeleAgent 登录（TELEAGENT_ACCESS_TOKEN）。请先在旧连接器里登录 TeleAgent，或改用粘贴 token。',
                },
              }
            }
            const parsed = parseTeleagentCredential(legacy)
            if (parsed === undefined) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: '本机旧的 TeleAgent 登录凭据格式无法识别。请改用粘贴 token（可从官方客户端登录后的 teleai-cowork:// 链接获取）。',
                },
              }
            }
            pasted = {
              token: parsed.access_token,
              ...(parsed.install_id !== undefined ? { install_id: parsed.install_id } : {}),
              ...(parsed.device_id !== undefined ? { device_id: parsed.device_id } : {}),
              ...(parsed.account_id !== undefined ? { account_id: parsed.account_id } : {}),
              ...(parsed.nickname !== undefined ? { nickname: parsed.nickname } : {}),
              ...(parsed.expires_at !== undefined ? { expires_at: parsed.expires_at } : {}),
            }
          } else {
            const parsed = parseTeleagentInput(req.token)
            if ('reason' in parsed) {
              const message = parsed.kind === 'code-only'
                ? `${parsed.reason}。${TELEAGENT_CODE_ONLY_GUIDE}`
                : `无法解析 TeleAgent 登录内容：${parsed.reason}。请粘贴登录 token、teleai-cowork:// 登录链接，或旧连接器导出的凭据 JSON。`
              return { ok: false, error: { code: 'bad-request', message } }
            }
            pasted = parsed.credential
          }
          const token = pasted.token
          // 设备 id 一经生成不更换（否则签名 / 风控指纹变化导致 40103/40104）。
          const installId = pasted.install_id ?? await readLegacyRef('TELEAGENT_INSTALL_ID')
            ?? generateTeleagentInstallId()
          const deviceId = pasted.device_id ?? await readLegacyRef('TELEAGENT_DEVICE_ID')
            ?? generateTeleagentDeviceId()
          const expiresAt = teleagentTokenExpiresAtMs(token) ?? pasted.expires_at
          let info: { accountId: string; nickname: string }
          try {
            info = await fetchTeleagentUserInfo({
              access_token: token,
              install_id: installId,
              device_id: deviceId,
            })
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            const status = error instanceof TeleagentRequestError ? error.status : undefined
            const hint = status === 401 || status === 403
              ? '请重新登录官方 TeleAgent 客户端后再导入或粘贴新的 token。'
              : '请检查网络连接后重试。'
            return {
              ok: false,
              error: { code: 'bad-request', message: `TeleAgent 登录校验失败：${reason}。${hint}` },
            }
          }
          const existing = await findTeleagentAccountByAccountId({ ctx, pool, accountId: info.accountId })
          /**
           * ⚠️⚠️ **同一 account_id 的再次导入必须沿用既有的 `install_id` / `device_id`**（GitHub #348
           * 双审 P1，2026-12-30）：上游把这两个 id 当设备指纹（`teleagent.ts` 模块头也写明
           * 「一经生成不能更换，否则 40103/40104」）。旧写法对**裸 token** 每次走
           * `generateTeleagentInstallId()` ⇒ 重登就换一套指纹 —— 既违反自身契约，也可能触发风控。
           * 只在「本次没有显式带设备 id（`pasted.install_id` / `pasted.device_id` 为 undefined）」时回填。
           */
          let effectiveInstallId = installId
          let effectiveDeviceId = deviceId
          if (existing !== undefined) {
            const prevResolved = await ctx.credentials.resolve(credentialRef(existing.credentialRef))
              .catch(() => undefined)
            const prev = prevResolved === undefined ? undefined : parseTeleagentCredential(prevResolved.value)
            if (pasted.install_id === undefined && prev?.install_id !== undefined) effectiveInstallId = prev.install_id
            if (pasted.device_id === undefined && prev?.device_id !== undefined) effectiveDeviceId = prev.device_id
          }
          const credential: TeleagentCredential = {
            access_token: token,
            install_id: effectiveInstallId,
            device_id: effectiveDeviceId,
            account_id: info.accountId,
            nickname: info.nickname,
            ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
          }
          const targetId = existing?.id ?? id
          const targetRef = existing?.credentialRef ?? refName
          if (existing === undefined) {
            await pool.addAccount({
              id: targetId,
              provider: 'teleagent',
              nickname: info.nickname,
              enabled: true,
              credentialRef: targetRef,
              refreshable: false,
              createdAt: Date.now(),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            })
          }
          try {
            await ctx.credentials.set(credentialRef(targetRef), JSON.stringify(credential))
          } catch (error) {
            // 先建卡再写凭据：写失败必须撤卡，否则留下永远点不动的幽灵卡。
            if (existing === undefined) await pool.removeAccount(targetId).catch(() => undefined)
            log('[teleagent] 凭据写入失败，已撤回刚建的占位卡片')
            return {
              ok: false,
              error: {
                code: 'store-failed',
                message: `TeleAgent 登录已验证，但写入凭据库失败：${error instanceof Error ? error.message : String(error)}。请检查磁盘空间/权限后重试。`,
              },
            }
          }
          if (existing !== undefined) {
            await pool.updateAccount(targetId, {
              nickname: info.nickname,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            }).catch(() => undefined)
          }
          log(`[teleagent] 已${existing === undefined ? '新建' : '更新既有'}账号 ${info.nickname}（account_id=${info.accountId}）`)
          return { ok: true, value: { accountId: targetId, loginUrl: '' } }
        }

        if (provider === 'doubao' && req.mode === 'cookie') {
          const log = (message: string) => { ctx.logger?.info?.(`[jet-hub] ${message}`) }
          const cookie = normalizePastedCookie(req.cookie)
          if (cookie.length === 0) {
            return {
              ok: false,
              error: { code: 'bad-request', message: '没有收到 cookie 内容：请把浏览器里的 Cookie 请求头整段粘贴进来（形如 sessionid=…; ttwid=…）' },
            }
          }
          const sessionid = doubaoSessionIdOf({ cookie })
          if (sessionid === undefined) {
            return {
              ok: false,
              error: { code: 'bad-request', message: '粘贴的 cookie 里没有 sessionid（豆包靠它识别登录态）。请确认是在已登录 www.doubao.com 的浏览器里复制的 Cookie 头。' },
            }
          }
          const credential = { cookie, accountKey: sessionid }
          // 探活 = 一次只读的签到状态请求（带 `a_bogus`，由 node:vm 沙箱签），
          // 只为识别「cookie 已过期」。网络/签名不稳一律放行，不拦用户建号。
          const { probeDoubaoSession } = await import('./doubao-signin.js')
          const probe = await probeDoubaoSession(JSON.stringify(credential), { log })
          if (probe.sessionOk === false) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `豆包认为这份 cookie 已失效（${probe.code ?? '?'} ${probe.message ?? ''}）。请重新登录 www.doubao.com 后再复制一份新的 Cookie。`,
              },
            }
          }
          await pool.addAccount({
            id,
            provider: 'doubao',
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          /**
           * ## ⚠️ **写凭据失败必须撤卡**（2026-11-26 双审 P2，已实测复现）
           *
           * 顺序是「先 `pool.addAccount` 建卡、再 `landDoubaoCredential` 写凭据」。
           * 旧代码**没有兜底**：`landDoubaoCredential` 一旦抛错（磁盘满、凭据库只读、
           * `credentialRef` 冲突……），卡片已经落库而凭据没有 ⇒ 界面上留一张
           * **永远点不动的幽灵卡**，且：
           *
           * - 旧扫码路径有 `failLogin` 兜底，本分支是新写的、**没有接那条腿**；
           * - `doubao` 也**不在**统一收口白名单里（那白名单只管别的 provider）。
           *
           * ⇒ 这里显式 try/catch，失败就把刚建的卡**撤掉**，并如实回 `ok:false`。
           *   宁可让用户重贴一次，也不要留一张坏卡 —— 后者用户根本不知道该怎么办。
           */
          try {
            await landDoubaoCredential(credential)
          } catch (error) {
            await pool.removeAccount(id).catch(() => undefined)
            log('[doubao-cookie] 凭据写入失败，已撤回刚建的占位卡片')
            return {
              ok: false,
              error: {
                code: 'store-failed',
                message: `cookie 已解析成功，但写入凭据库失败：${error instanceof Error ? error.message : String(error)}。请检查磁盘空间/权限后重试。`,
              },
            }
          }
          log(`[doubao-cookie] 已导入 cookie（sessionid 判重）${probe.sessionOk === true ? '，探活通过' : '，未探活成功（按放行处理）'}`)
          return { ok: true, value: { accountId: id, loginUrl: '' } }
        }

        /**
         * 豆包**只有粘 cookie 一条路**（`mode: 'cookie'`，2026-11-26）。
         *
         * 原来的「面板内扫码」已于 2026-11-26 整体删除：豆包 passport 在**扫码后**
         * 强制要求 SDK 现场算的 `sign` / `qs` / `a_bogus`（三者绑定当次请求的
         * query），纯 HTTP 环境造不出来 ⇒ 必然卡在 `error_code=2156 服务繁忙`。
         * 四种请求形态逐一实测过，全部 2156；把浏览器原始签名抄过来也不认。
         *
         * ⇒ 这里对「不传 mode / `qr` / `browser`」的老客户端**明确报错**，告诉它
         *   改用 `mode: 'cookie'`，不静默降级、也不假装还在扫码。
         */
        if (provider === 'doubao') {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: '豆包只支持粘贴 cookie 登录（`mode: "cookie"`）：扫码登录已移除（扫码后上游强制要求签名，纯 HTTP 无法完成）。请点「+ 新建账号」→ 在弹窗里粘贴浏览器 Cookie。',
            },
          }
        }

        // CodeBuddy 系（buddy / workbuddy）共用两步登录流程：
        // 只获取 loginUrl 和 state 立即返回，后台用同一个 state 异步执行
        // 完整登录流程。两者的差异只在产品配置（platform、登录 URL 附加
        // 参数、X-Product-Code、User-Agent），全部由 product 承载。
        const product = productById(provider)
        if (product !== undefined) {
          const loginFetcher = product.id === 'workbuddy' ? getChannelFetcher('workbuddy', id) : undefined
          let state: string
          let authUrl: string
          try {
            const authState = await fetchAuthState(loginFetcher, undefined, product)
            state = authState.state
            // WorkBuddy 的登录 URL 需要追加 version 与 loginSessionId
            authUrl = decorateLoginUrl(authState.authUrl, product)
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法获取 ${product.displayName} 登录地址（Host 网络请求失败）：${reason}`)
          }
          const ref = credentialRef(refName)
          // 先在 pool 中添加启用的占位条目（无凭据），方便客户端 login.poll 检测到
          await pool.addAccount({
            id,
            provider: product.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          // 后台异步执行完整登录流程，使用同一个 state
          runBuddyLoginFlow({
            openBrowser: () => {},
            state,
            product,
            ...(loginFetcher === undefined ? {} : { fetcher: loginFetcher }),
          }).then(async (flow) => {
            await ctx.credentials.set(ref, flow.access)
            // 续期定时器归属该产品自己的服务实例
            ;(product.id === CODEBUDDY.id ? buddy : workbuddy).scheduleRefresh()
            const credential = parseBuddyCredential(flow.access)
            /**
             * ★★ **同账号去重**（2026-11-03 合并 PR #30 时按审计重写）。
             *
             * ## 症状
             *
             * 同一账号点两次「添加账号」（或授权页复用已有会话直接放行）会得到
             * **两条独立条目**：各自参与选号、各自消耗额度，UI 上昵称一样无从分辨。
             *
             * ## 判据：`user_id`（稳定身份），不是 `access_token`
             *
             * `buildCredential` 已把服务端下发的 `account.uid` 存进凭据
             * （JWT `sub` 兜底，见 `buddy.ts`）；`access_token` **每次登录都换**，
             * 拿它判重等于「每次登录都是一张新卡」（autoclaw 的原始缺陷形态）。
             *
             * ## 处置：**把新凭据并入旧卡、删除占位**（与 monkeycode / baizhi /
             * autoclaw 同型），不改用 zcode 的「停用 + 改名」
             *
             * PR #30 原实现是「停用新卡、保留旧卡」，审计实测三个后果：
             * 1. **旧卡不吃新 token**：用户按 `refreshAll` 的「refresh_token 已失效，
             *    请重新登录」重登后，旧卡凭据逐字节不变 ⇒ 这条唯一出路变成空操作；
             * 2. **旧卡已被用户停用 ⇒ 两条都停用**（`findAccountIdByIdentityField`
             *    刻意不看 `enabled`）⇒ 登录成功却零可用号；删掉旧卡后，剩下的停用
             *    重复卡仍会被判重命中 ⇒ **每次重登再停用一次**，死循环；
             * 3. 停用卡仍会被 `credits.balances` / `claimAll` 覆盖 ⇒ 同一上游账号
             *    在积分面板出现两行、一键签到打两次。
             *
             * ⇒ 采用仓库已用三次的「合并进旧卡」语义：
             * ① 先把**新凭据写到旧卡的 ref**（顺序不能反：`removeAccount` 会清掉
             *    占位自己的 ref，先删就丢掉唯一的新 token）；
             * ② 旧卡更新 `nickname` / `expiresAt` / `refreshable`，若它被用户停用过
             *    则**反转**（重新启用）——用户刚主动登录这个号，语义就是「想让它可用」；
             * ③ `rememberLoginMergedRedirect` 让 `login.poll` 对**占位 id** 仍报成功
             *    （条目已删，poll 靠重定向判成功，不会转圈 5 分钟）；
             * ④ 最后删占位条目。
             *
             * ⚠️ 查重**必须排除本次占位 id**：凭据在查重前已写入（上一行 set），
             *    不排除就会「自己匹配自己」，而方法只返回第一个匹配 ⇒ 判重退化成
             *    「旧卡恰好排在新卡前面」（一次拖动排序即静默失效，对抗审计实测）。
             */
            const userId = credential?.user_id
            if (typeof userId === 'string' && userId.length > 0) {
              let duplicateId = ''
              try {
                duplicateId = await pool.findAccountIdByIdentityField(
                  product.id,
                  'user_id',
                  userId,
                  id,
                )
              } catch (error) {
                // ⚠️ 读不到池 ≠ 没有重复 ⇒ 不做任何破坏性动作，照常回填。
                ctx.logger.warn(
                  `[jet-hub] ${product.id} 查重失败（按 user_id 读账号池）`
                  + `⇒ 本次不去重、照常回填：${String(error)}`,
                )
              }
              if (duplicateId.length > 0) {
                const existing = pool.listAccountsByProvider(product.id)
                  .find((entry) => entry.id === duplicateId)
                if (existing !== undefined) {
                  /**
                   * ⚠️⚠️ **合并段必须有失败补偿**（2026-11-03 对抗审计 P1）：
                   * 这一段里任何一步抛错都会冒到外层 `.catch → failLogin`，而
                   * `failLogin` 看到占位自己的凭据早已落库（`loginCredentialLanded
                   * === 'yes'`）会按「登录成功」处理、**不删占位** ⇒ 结果是
                   * 「旧卡 + 占位都启用、都持新凭据」，判重白做且用户无感。
                   * ⇒ 自己接住：已把凭据交给旧卡就**无条件删占位**；没交出去则
                   * 保留占位（它是唯一活凭据）但标注失败原因，绝不静默。
                   */
                  let handedOver = false
                  try {
                    // ① 新凭据写到旧卡（先写，后删占位）。
                    await ctx.credentials.set(credentialRef(existing.credentialRef), flow.access)
                    handedOver = true
                    // ② 旧卡承接到期/续期/昵称；被停用过则反转启用。
                    const wasDisabled = existing.enabled === false
                    const expiresAt = credential ? credentialExpiresAtMs(credential) : undefined
                    const hasRefreshToken = typeof credential?.refresh_token === 'string'
                      && credential.refresh_token.length > 0
                    await pool.updateAccount(existing.id, {
                      ...(typeof credential?.nickname === 'string' && credential.nickname.length > 0
                        ? { nickname: credential.nickname }
                        : {}),
                      // ⚠️ 只在**算得出来**时才写：`updateAccount` 是浅合并，
                      //    显式 `undefined` 会冲掉旧卡原本有效的 `expiresAt`
                      //    （2026-11-03 功能审计 P2）。
                      ...expiresAt === undefined ? {} : { expiresAt },
                      // 同理：新凭据没有 refresh_token 时**不要**把它改回 false，
                      // 否则旧卡可能握着可续期的新凭据却被静默标成不可续期。
                      ...hasRefreshToken ? { refreshable: true } : {},
                      ...(wasDisabled ? { enabled: true } : {}),
                    })
                    // ③ 占位 id 的 login.poll 走重定向报成功。
                    rememberLoginMergedRedirect(id, existing.id)
                    // ④ 删占位（会清掉占位自己的 ref；新凭据已在旧卡上）。
                    await pool.removeAccount(id)
                    ctx.logger.info?.(
                      `[jet-hub] ${product.id} 该账号（user_id=${userId}）已存在于 ${existing.id}，`
                      + `新凭据已并入该条目并删除占位 ${id}`
                      + `${wasDisabled ? '（原卡此前被停用，已重新启用）' : ''}`,
                    )
                    return
                  } catch (error) {
                    ctx.logger.warn(
                      `[jet-hub] ${product.id} 该账号（user_id=${userId}）合并到 ${existing.id} 失败：${String(error)}`,
                    )
                    if (handedOver) {
                      // 旧卡已拿到新凭据 ⇒ 占位必须删，否则两张同凭据启用卡。
                      await pool.removeAccount(id).catch(() => undefined)
                      rememberLoginMergedRedirect(id, existing.id)
                    } else {
                      // 凭据没搬走 ⇒ 占位是唯一活凭据，保留；但标注原因，不静默。
                      await pool.updateAccount(id, {
                        nickname: `（合并失败，请重试）${credential?.nickname ?? id}`,
                      }).catch(() => undefined)
                    }
                    return
                  }
                }
              }
            }
            await pool.updateAccount(id, {
              nickname: credential?.nickname ?? id,
              // Buddy 的 expires_at 是字符串形式的毫秒时间戳，
              // 必须用 credentialExpiresAtMs 解析（Date.parse 对纯数字串会得到 NaN）。
              expiresAt: credential ? credentialExpiresAtMs(credential) : undefined,
              refreshable: Boolean(credential?.refresh_token),
            })
          }).catch((err) => {
            ctx.logger.warn(`[jet-hub] background ${product.id} login failed for ${id}: ${err}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, err)
          })
          return { ok: true, value: { accountId: id, loginUrl: authUrl } }
        } else if (provider === 'codearts') {
          // CodeArts 也是**回调式**登录（本地回调服务器收授权码），但同样必须
          // 走两步式：先返回 loginUrl 让前端立刻 window.open，后台再等回调。
          //
          // 为什么不能像早期那样 await 整个流程（真实缺陷）：浏览器只在用户
          // 点击后的短暂窗口（transient activation，约 5 秒）内允许 window.open。
          // 阻塞数十秒后才返回 URL，弹窗必被拦截并返回 null，前端兜底逻辑
          // 便执行 `window.location.href = loginUrl`，把整个设置页跳走
          // ——用户报的「主页面直接跳转过去了」正是此因。
          const started = await codearts.startLogin({ refName })
          // 先登记启用的占位条目（无凭据），使前端 login.poll 能立即看到该账号；
          // 登录成功后再回填昵称/有效期等真实字段。
          await pool.addAccount({
            id,
            provider: 'codearts',
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (loginResult) => {
            const credential = parseCodeArtsCredential(loginResult.access)
            await pool.updateAccount(id, {
              /**
               * ⚠️ **名字的真源是 `refresh_token`，不是 `credential.user_name`**
               * （2026-11-12，真实报障「CodeArts 卡片只显示 `codearts-xxxxxxxx`，
               * 多账号无法区分」）。
               *
               * 新式 IAM OAuth 换来的凭据**没有**顶层 `user_name` —— 那个字段只有
               * 老 ticket 流程（`src/login.ts` 的 `parseCredentialResponse`）才写。
               * 于是原来的 `credential.user_name ?? id` 对今天登录的账号**恒为 id**，
               * 而卡片渲染走 `nickname || id` ⇒ 占位串永远盖住真名。
               *
               * 名字一直在 `refresh_token`（JWT）的 `user_profile` 里，见
               * `src/codearts-identity.ts` 的模块头（含为什么没有可用的在线端点）。
               *
               * ⚠️ 解不出时**必须**回落 `id`（而不是空串）：空串会让卡片渲染成
               * 空白行，而 `id` 至少可读、可搜、可用于删号确认。
               */
              nickname: (credential === undefined ? undefined : codeartsAccountName(credential)) ?? id,
              expiresAt: credential?.expires_at !== undefined
                ? (Number.isNaN(Date.parse(credential.expires_at)) ? undefined : Date.parse(credential.expires_at))
                : undefined,
              refreshable: Boolean(credential?.refresh_token),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background codearts login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          }).finally(() => {
            // ⚠️ 无论成败都摘掉本轮的「手动回调链接」提交入口：
            //    成功后再留着，后续误提交会撞上已落定的收码器、回一句误导性的
            //    「这轮登录已经结束」；失败/超时后留着更是纯内存泄漏。
            pendingManualCallbacks.delete(id)
          })

          // 登记本轮的「手动回调链接」提交入口。
          // ⚠️ 必须在 `started` 到手后、**返回 accountId 之前**登记：
          //    客户端拿到 accountId 就可能立刻提交，中间不能有空窗。
          pendingManualCallbacks.set(id, started.submitManualCallback)

          // ⚠️⚠️ **宿主侧直接拉起无痕窗口**（2026-10-21，用户报障「新建账号会缓存
          //    上一个账号的登录信息并自动登录」）：与 OfficeAce（2026-10-13）**完全
          //    同型** —— CodeArts 的授权页也在华为云 SSO 域（新式 IAM OAuth 是
          //    `codearts.huaweicloud.com/portal/authorize`，老 ticket 流程则是
          //    `auth.huaweicloud.com/authui/login.html`），华为 authui 会**静默复用
          //    浏览器已有会话** ⇒ 客户端 `window.open` 带着上一账号的 cookie 打开
          //    授权页直接放行、看不到登录框 ⇒「新建账号」永远只能建出同一个号。
          //
          //    ## 为什么无痕窗口 = 本需求里的「彻底清除缓存与登录状态」
          //
          //    授权页会话的全部载体（cookie、localStorage、sessionStorage、HTTP
          //    cache）都活在 **cookie jar（profile 目录）**里 ⇒ 换 jar = 清零：
          //    独立 `--user-data-dir` + `--incognito` 的全新 profile 里这些存储
          //    **天生为空**（不是「事后删」，是「从未有过」），上一账号的任何信息
          //    都不可能被复用或自动填充。
          //
          //    ## 刻意**不做**的两件事（与 OfficeAce 同款取舍）
          //
          //    - **不清账号池/凭据**：已登录的 CodeArts 账号照常可用，本修复只保证
          //      「新建」这一条流程是全新会话 —— 清凭据会把用户在用的账号一起毁掉；
          //    - **不走 `authui/logout`**：它的作用域是整个华为云域（实测
          //      `Set-Cookie` 含 `cloud_verify_ticket` 清除、`IAMIdentity` 重写），
          //      会**连带登出用户日常浏览器里的华为云控制台**。
          //
          //    ## 时机与顺序（两步式不变）
          //
          //    `startLogin`（生成 PKCE / 回调端口）→ `addAccount` 占位 → 注册后台
          //    收口 → **此处同步拉起无痕窗**（仍在用户点击的 transient activation
          //    窗口内，无额外等待）→ 返回 `loginUrl + incognitoOpened`。客户端按
          //    `incognitoOpened === true` 跳过自己的 `window.open`、直接进入轮询。
          //
          //    ⚠️ 客户端**无法**自己做这件事：`window.open` 不能请求无痕模式（那是
          //    进程级启动参数），故必须由宿主 `spawn` 浏览器可执行文件。
          //    ⚠️ 打开失败（读不到默认浏览器 / spawn 失败）时返回 `false`，客户端
          //    据此回退到自己的 `window.open` —— 不让「换个打开方式」变成
          //    「开不了窗口」。
          const incognitoOpened = openIncognitoWindow(started.loginUrl)

          return {
            ok: true,
            value: { accountId: id, loginUrl: started.loginUrl, incognitoOpened },
          }
        } else if (provider === LOBSTERAI.id) {
          // LobsterAI 与 codearts 同款：回调式登录 + 两步式返回，
          // 理由见上面的 codearts 分支（弹窗拦截导致主页面被跳转）。
          const started = await lobsterai.startLogin({ refName })
          await pool.addAccount({
            id,
            provider: LOBSTERAI.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (loginResult) => {
            const credential = parseLobsteraiCredential(loginResult.access)
            await pool.updateAccount(id, {
              // ⚠️ 用 `lobsteraiDisplayNickname`：服务端把**手机号本身**当昵称
              // 下发且只脱敏到「露末 4 位」，需归一化为末 2 位（用户要求）。
              nickname: lobsteraiDisplayNickname(credential, id),
              expiresAt: credential !== undefined ? lobsteraiCredentialExpiresAtMs(credential) : undefined,
              refreshable: credential !== undefined && isLobsteraiRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${LOBSTERAI.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (isQoderFamily(provider)) {
          // Qoder 同族（国际版 / 中国版）与 codearts / lobsterai 同款两步式，
          // 但登录机制不同：它是**设备码轮询**（不开本地回调服务器，见 src/qoder-oauth.ts），
          // 同样必须在用户授权前返回 loginUrl，理由见上面的 codearts 分支。
          //
          // ⚠️ 分支内一律用 `product` / `auth`，**不要**出现 `QODER` 字面量 ——
          // 否则中国版会拿国际版的域名与 client_id 发请求。
          const { product, auth } = requireQoderFamily(provider)
          /**
           * ⚠️⚠️ **必须在 `startLogin` 之前把代理预置进池**（真实报障 2026-10-21）。
           *
           * `startQoderLoginFlow` 的**第一步就是打设备码端点**（`openapi.qoder.sh`，
           * 与国际版余额/推理**同一台被 SNI 阻断的主机**）⇒ 墙外环境下没有出口
           * 连登录都起不来。而出口是账号维度的、只能从池里那条**占位条目**读
           * ⇒ 顺序必须是「先入库（带代理）→ 再 startLogin」。
           *
           * ⚠️ 原实现是**先 `startLogin`、后 `addAccount`** —— 那时池里没有这个
           * 账号，解析器只能拿空 id 去查 `QODER_PENDING_PROXY_KEY`（登录取不到
           * 代理时的唯一兜底）。两处都失效（用户没配 pending + 条目还没入库）
           * ⇒ 国际版登录**恒失败**，报的还是 `UND_ERR_CONNECT_TIMEOUT`，与
           * 「凭据失效」在 UI 上完全同形 ⇒ 用户只会反复重登。
           *
           * ⚠️ 代理来源两级（与 gemini 分支同款取舍）：
           * ① 载荷显式带（将来 UI 提供「在此输入代理」时用）；
           * ② **从同 provider 的已有账号继承** —— 当前实际生效路径，因为
           *    「refresh_token 失效 ⇒ 删号重登」是面板明示的既定动作，而重登
           *    造的是**全新 id** ⇒ 旧号上的代理必然丢失。
           *    继承只在**恰好一个账号带代理**时生效（多个时无法判断该继承哪个，
           *    宁可直连也不要猜错出口把凭据发到错误的代理上）。
           */
          // 仅国际版 Qoder（qoder）支持代理；严禁从池内已有账号借用兜底，未配置时回到渠道级/全局默认（默认直连）。
          const qoderProxyInput = product.id === QODER.id && typeof req.qoderProxy === 'string'
            ? req.qoderProxy.trim()
            : ''
          // 先登记启用的占位条目（无凭据），使前端 login.poll 能立即看到该账号；
          // 登录成功后再回填昵称/有效期等真实字段。
          await pool.addAccount({
            id,
            provider: product.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          if (product.id === QODER.id && qoderProxyInput !== '') {
            if (qoderProxyInput.toLowerCase() === 'direct') {
              await pool.setQoderProxy(id, 'direct')
            } else {
              const normalizedQoderProxy = normalizeProxy(qoderProxyInput)
              if (!normalizedQoderProxy.ok) {
                // 删掉刚建的占位条目：不留「有账号但配置非法」的幽灵卡片。
                void pool.removeAccount(id).catch(() => {})
                return {
                  ok: false,
                  error: {
                    code: 'bad-request',
                    message: `出口代理地址无效：${normalizedQoderProxy.reason}`,
                  },
                }
              }
              await pool.setQoderProxy(id, normalizedQoderProxy.proxy.url)
            }
          }
          // ⚠️ **现在才 startLogin**（顺序见上）：池里已有带代理的占位条目，
          // 解析器按 `accountId` 就能取到出口。
          const started = await auth.startLogin({ refName, accountId: id })
          started.result.then(async (loginResult) => {
            const credential = parseQoderCredential(loginResult.access)
            // ⚠️ 设备码轮询响应**不带 `user_name`**，故 `credential.nickname` 恒为空
            // —— 必须补一次 userinfo 才能拿到真实名字，否则账号卡片只能显示
            // `qodercn-xxxx`（多账号无法区分）。见 `fetchQoderUserNickname` 的说明。
            //
            // ⚠️ **失败不阻塞登录**：昵称只是展示信息，拿不到就退回账号 id
            //（与 `toLoginFlowResult` 对过期时间的处理同原则）。
            let nickname = credential?.nickname
            if ((nickname === undefined || nickname.length === 0) && credential !== undefined) {
              // ⚠️ **userinfo 也在 `openapi.qoder.sh` 上 ⇒ 必须走该账号的出口代理**
              // （真实缺口，2026-10-21 随代理接线发现）。漏接的症状极具误导性：
              // 国际版账号登录**本身成功了**（登录走 `startLogin` 的 fetcher，已接），
              // 卡片却永远显示 `qoder-xxxx` 而不是真实昵称 —— 看起来像「上游没下发
              // 用户名」，实则是这一次 userinfo 直连超时、被 `fetchQoderUserNickname`
              // 按设计安静吞掉（它失败返回 `undefined`，不抛错）。
              // 代理按**账号 id** 取：此刻占位条目已入库（见上文顺序说明）。
              nickname = await fetchQoderUserNickname(credential, product, qoderFetchForAccount(id))
              // 写回**凭据**（不只账号条目）：账号条目会随 Jet Hub 的账号操作
              // 整体重写，而凭据里存一份才能在续期后与其它面板都稳定拿到。
              if (nickname !== undefined && loginResult.access.length > 0) {
                const updated = withQoderNickname(credential, nickname)
                await ctx.credentials.set(credentialRef(refName), JSON.stringify(updated))
              }
            }
            await pool.updateAccount(id, {
              nickname: nickname !== undefined && nickname.length > 0 ? nickname : id,
              expiresAt: credential !== undefined ? qoderCredentialExpiresAtMs(credential) : undefined,
              refreshable: credential !== undefined && isQoderRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${product.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === TRAE.id) {
          // TRAE 回调式登录 + 两步式返回（与 LobsterAI / codearts 同因）。
          const started = await trae.startLogin({ refName })
          // 先登记启用的占位条目（无凭据），使前端 login.poll 能立即看到该账号；
          // 登录成功后再回填昵称/有效期等真实字段。
          await pool.addAccount({
            id,
            provider: TRAE.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (loginResult) => {
            const credential = parseTraeCredential(loginResult.access)
            await pool.updateAccount(id, {
              // ⚠️ 用 `traeDisplayNickname`（手机号优先）而非直接取 `nickname`：
              // 服务端 ScreenName 是**按 uid 自动生成的默认名**，多账号无法区分
              // （用户报障 2026-09-27）。见该函数的说明。
              nickname: traeDisplayNickname(credential, id),
              expiresAt: credential !== undefined ? traeCredentialExpiresAtMs(credential) : undefined,
              refreshable: credential !== undefined && isTraeRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${TRAE.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          }).finally(() => {
            // ⚠️ 无论成败都摘掉本轮的「手动回调链接」提交入口：
            //    成功后留着，后续误提交会撞上已落定的换取；失败/超时后留着是纯泄漏。
            pendingManualCallbacks.delete(id)
          })

          // 登记本轮的「手动回调链接」提交入口（与 codearts 同一端点、同一张表）。
          // ⚠️ 必须在返回 accountId 之前登记：客户端拿到 accountId 就可能立刻提交。
          pendingManualCallbacks.set(id, started.submitManualCallback)
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === CLINE.id) {
          // Cline 是 **WorkOS 设备码轮询**登录（见 src/cline-oauth.ts）：
          // 与 Qoder 同为「不开本地回调服务器」的轮询式，但判据形态不同 ——
          // Qoder 看 HTTP 404，Cline 看响应体的 `error: authorization_pending`。
          //
          // ⚠️ 与 Qoder 的另一处差异：`startLogin` 内部要先发一次
          // `POST {workOsBase}/user_management/authorize/device` 拿到设备码，
          // 才能返回 loginUrl（Qoder 的 URL 是纯本地构造的）。那只是一次
          // 快速 POST，仍远快于浏览器手势窗口，故两步式的理由与 Qoder 一致。
          const started = await cline.startLogin({ refName })
          // 先登记启用的占位条目（无凭据），使前端 login.poll 能立即看到该账号；
          // 登录成功后再回填昵称/有效期等真实字段。
          await pool.addAccount({
            id,
            provider: CLINE.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (loginResult) => {
            const credential = parseClineCredential(loginResult.access)
            await pool.updateAccount(id, {
              nickname: credential?.nickname !== undefined && credential.nickname.length > 0
                ? credential.nickname
                : id,
              expiresAt: credential !== undefined ? clineCredentialExpiresAtMs(credential) : undefined,
              refreshable: credential !== undefined && isClineRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${CLINE.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === LOOMY.id) {
          // Loomy 走**微信扫码**登录（与其余 provider 同为「两步式」）：
          // 起本地服务器承载弹窗页（内联二维码 + 轮询 + 首次绑手机号表单），
          // 立即返回 `loginUrl` 让前端 `window.open`。
          //
          // ⚠️ **真实缺陷**（用户报障「新建账号失败：Loomy 短信登录需要手机号」）：
          // 早期实现要求 `account.create` **必须带 phone**，但表单要等它返回
          // `loginMode:'sms'` 才渲染 —— 用户根本没机会输入手机号，直接报错，
          // 表单永远出不来。**顺序死锁**。改用微信扫码后此矛盾消失：
          // 手机号只在「首次扫码」时由弹窗页自己收集。
          //
          // ⚠️ 先登记**占位条目**（无凭据），使前端 `login.poll` 能立即看到该账号；
          // 登录成功后再回填昵称/有效期。
          await pool.addAccount({
            id,
            provider: LOOMY.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          let started
          try {
            started = await loomy.startWechatLogin()
          } catch (error) {
            // 取二维码 uuid 失败（网络/页面结构变化）：删掉占位条目，不留幽灵账号。
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 Loomy 微信登录（获取二维码失败）：${reason}`)
          }

          started.result.then(async (login) => {
            const result = await loomy.persistWechatLogin(login, { refName })
            const credential = JSON.parse(result.access) as LoomyCredential
            await pool.updateAccount(id, {
              // 用手机号尾号让多账号可区分（Loomy 无独立昵称接口；
              // 微信昵称可能有，优先用它）。
              nickname: login.nickname !== undefined && login.nickname.length > 0
                ? login.nickname
                : credential.phone.length >= 4
                  ? `Loomy ${credential.phone.slice(-4)}`
                  : id,
              expiresAt: result.expires > 0 ? result.expires : undefined,
              // ⚠️ 恒 false：Loomy 无续期端点。
              refreshable: false,
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${LOOMY.id} wechat login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })

          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === RACCOON.id) {
          // raccoon 走**本地页承载**的微信扫码 / 短信双路径登录（与 Loomy 同型）：
          // `startLogin` 立即返回指向 127.0.0.1 的 `loginUrl`，后台 await 结果。
          //
          // ⚠️ 绝不能在用户授权完成后才返回 loginUrl —— `window.open` 只在
          //    用户手势窗口内有效，那时手势早已过期、弹窗必被拦截。
          //
          // ⚠️ 先登记**占位条目**（无凭据），使前端 `login.poll` 能立即看到该账号；
          //    登录成功后再回填昵称与 refreshable。失败则删除占位条目。
          await pool.addAccount({
            id,
            provider: RACCOON.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          let raccoonStarted: StartedRaccoonLoginFlow
          try {
            raccoonStarted = await raccoon.startLogin()
          } catch (error) {
            // 起本地服务器失败：删掉占位条目，不留幽灵账号。
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 Raccoon 登录（本地登录页启动失败）：${reason}`)
          }

          raccoonStarted.result.then(async (credential) => {
            const result = await raccoon.persistLogin(credential, { refName })
            const saved = JSON.parse(result.access) as RaccoonCredential
            await pool.updateAccount(id, {
              // ⚠️ 服务端的 `name` 是**自动生成的默认名**（本机账号是形如
              // 「Raccoon」+ 随机串的默认名；昵称已脱敏，原为真实账号），
              // 微信扫码**不回传微信昵称**
              //（`wechat_bindings` 只有绑定 id 与时间，无昵称/头像）。
              // 它是账号的**正式名字**（JWT payload 里也有 `name`，官方客户端
              // 就显示它），故**保留**；但若注册第二个账号，服务端很可能又给一个
              // 相近的默认名 → 多账号重名、无法区分。
              //
              // 故追加**手机号尾号**消歧：`账号 A (1100)`。
              // 与 Loomy 的 `Loomy 2222` 同策略（那边没有真实名字可用，
              // 这边有，所以保留原名再挂尾号）。
              nickname: buildRaccoonNickname(saved, id),
              expiresAt: result.expires > 0 ? result.expires : undefined,
              // ⚠️ raccoon **有** refresh 端点，与 Loomy（恒 false）不同。
              refreshable: result.refreshable,
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${RACCOON.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })

          return { ok: true, value: { accountId: id, loginUrl: raccoonStarted.loginUrl } }
        } else if (provider === MINIMAX.id || provider === MINIMAX_INTL.id) {
          /**
           * MiniMax Code 走 **OAuth 设备码 + PKCE**（与 Qoder 同型：不起本地监听
           * 端口，`startLogin` 立即返回 `verification_uri_complete`，后台轮询换
           * token）。
           *
           * ## ⚠️ 两个站点合用一个分支（表驱动）
           *
           * 国内站（`minimax`）与国际站（`minimaxintl`）**账号不互通、主机不同**，
           * 但登录流程逐步骤相同（只差 product 配置）⇒ 照 `qoderFamily` 的做法
           * 收成一张表，**不复制**第二个分支体。
           * 复制会让「登录成功后要回填哪些字段」「失败要删占位条目」这类约定
           * 修一处漏一处（本仓库在 workbuddy / qodercn 上各踩过一次）。
           */
          // 分支内一律用 `product` / `auth`，**不要**出现 `MINIMAX` 字面量 ——
          // 否则国际站会拿中国版的域名与凭据 ref 前缀发请求（与上面 Qoder 分支同因）。
          const { product: minimaxProduct, auth: minimaxAuth } = requireMinimaxFamily(provider)
          //
          // ⚠️ 绝不能在用户授权完成后才返回 loginUrl —— `window.open` 只在
          //    用户手势窗口内有效，那时手势早已过期、弹窗必被拦截。
          //
          // ⚠️ 先登记**占位条目**（无凭据），使前端 `login.poll` 能立即看到该账号；
          //    登录成功后再回填昵称与 `expiresAt`。失败则删除占位条目。
          //    写法照 `RACCOON.id` 分支（那是已验证的形态）。
          await pool.addAccount({
            id,
            provider: minimaxProduct.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          /**
           * ⚠️⚠️ **国际站：登录前必须让占位条目带上代理**（与 Gemini 的
           * IKLTZ2 审计 P2-1 是同一个死锁形态）。
           *
           * 设备码申请与轮询换 token 都发生在凭据落盘**之前**，此时**只有这条
           * 占位条目**认得这个账号 ⇒ 代理只能从这里读。不带 ⇒ 大陆网络下国际站
           * **登录恒失败**，而用户**没法给一个还不存在的账号配代理**（面板的
           * 「代理」按钮按 `accountId` 打开）⇒ 只能导出 `HTTPS_PROXY` 绕过。
           *
           * 触发路径很常见：refresh_token 失效的既定动作就是「删号重登」，
           * 而重登造的是**全新 id** ⇒ 旧号上的代理配置必然丢失。
           *
           * **代理来源两级**（与 Gemini 同款）：
           * ① 载荷显式带（将来 UI 提供输入时用）；
           * ② **从同 provider 的已有账号继承** —— 当前的实际生效路径。
           *    ⚠️ 只在**恰好一个账号带代理**时生效（多账号时无法判断该继承
           *    哪个，宁可直连也不要猜错出口把凭据发到错误的代理上）。
           *
           * ⚠️ **只对国际站做**（中国站直连才是最优），且走
           * `setMinimaxIntlProxy` 而不是直接塞字段：那里有「空串删键」的口径。
           *
           * ⚠️ 查池必须过 `typeof pool.listAccountsByProvider === 'function'`
           * （同款防御）：单测/旧接线可能传**只实现了一部分方法**
           * 的池替身，直接调会在那种替身上抛 `TypeError`（实测：
           * `minimax-intl.spec.ts` 的登录组替身只有 `listAccounts`）——
           * 读不到池时**宁可跳过继承**，也不能让登录直接崩。
           */
          // 严格三级优先级：账号级（仅本次创建显式指定时写入）→ 渠道级（channels.minimaxintl.proxy / C2A_PROXY_MINIMAXINTL）→ 全局默认，
          // 不再从池内已有 MiniMax 国际站账号借用代理。
          if (minimaxProduct.id === MINIMAX_INTL.id) {
            const intlProxyInput = typeof req.minimaxIntlProxy === 'string'
              ? req.minimaxIntlProxy.trim()
              : ''
            if (intlProxyInput !== '') {
              if (intlProxyInput.toLowerCase() === 'direct') {
                await pool.setMinimaxIntlProxy(id, 'direct')
              } else {
                const normalized = normalizeProxy(intlProxyInput)
                if (!normalized.ok) {
                  // ⚠️ 删掉刚建的占位条目：不留「有账号但配置非法」的幽灵卡片。
                  void pool.removeAccount(id).catch(() => {})
                  return {
                    ok: false,
                    error: {
                      code: 'bad-request',
                      message: `出口代理地址无效：${normalized.reason}`,
                    },
                  }
                }
                await pool.setMinimaxIntlProxy(id, normalized.proxy.url)
              }
            }
          }

          let minimaxStarted: StartedMinimaxLoginFlow
          try {
            // ⚠️ **必须传 `accountId`**：换 token 那一次请求发生在凭据落盘
            // **之前**，此时只有池里的占位条目认得这个账号 —— 不传就拿不到它的
            // 代理 ⇒ 大陆网络下国际站**登录恒失败**，症状与「凭据无效」同形。
            minimaxStarted = await minimaxAuth.startLogin({ accountId: id })
          } catch (error) {
            // 设备码申请失败：删掉占位条目，不留幽灵账号。
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 MiniMax 登录（设备码申请失败）：${reason}`)
          }

          minimaxStarted.result.then(async (credential) => {
            // ⚠️ 同 `startLogin`：身份查询也要走该账号的出口。
            const result = await minimaxAuth.persistLogin(credential, { refName, accountId: id })
            /**
             * 昵称：两站必须可区分（同一面板左右没有，但**账号列表与用量徽标**
             * 都会显示它，而两站账号可能出现在同一个聚合候选里）。
             *
             * ## ⚠️⚠️ 2026-10-23（Gitee IKP8UA）：昵称来源已改为**真身份查询**
             *
             * 原实现在这里退化成内部 id，理由写的是「`accountId` 对真实凭据恒
             * `undefined`，这是预期行为」—— 那句话说对了一半：`access_token`
             * 确实**不是 JWT**（`mmoat_` 前缀、60 字符、0 个点，`decodeJwtSub` 恒空），
             * 但**账号名是拿得到的**（`GET /v1/api/user/info`，真机实测两站都有）。
             * ⇒ 「已知拿不到身份」的正确处置是**另找来源**，而不是把内部 id 当展示名。
             *
             * 现在身份由 `persistLogin` 内部查询并回传（`result.nickname`），
             * 登录路径与启动自愈共用那一份实现。
             *
             * 三级回退（**顺序不可颠倒**）：
             * ① `result.nickname`（真身份，最常见）；
             * ② 老形态的 `accountId`（万一上游改发 JWT）；
             * ③ 内部 id（含国际站的 `MiniMax 国际版` 前缀，与既有口径一致）。
             */
            const nickname = result.nickname
              ?? (result.accountId === undefined
                ? (provider === MINIMAX_INTL.id ? `MiniMax 国际版 ${id}` : id)
                : `MiniMax ${result.accountId.slice(0, 8)}`)
            await pool.updateAccount(id, {
              // ⚠️ `result.accountId` 对真实凭据**恒为 `undefined`**（token 非 JWT），
              // 故实际生效的是 `result.nickname` 或内部 id。
              nickname,
              // ⚠️ **必须用 `minimaxCredentialExpiresAtMs`**（优先 `expires_at`，
              // 它由 OAuth 响应的 `expires_in` 自算）—— 不能指望从 token 解 JWT，
              // 那样会得到 `undefined`，UI 永远显示「未知」。
              expiresAt: minimaxCredentialExpiresAtMs(credential),
              // ⚠️ MiniMax **有** refresh 端点（与 Loomy 恒 false 不同）。
              refreshable: isMinimaxRefreshable(credential),
            })
            /**
             * ★★ **同账号去重**（2026-10-24）。
             *
             * ## 为什么 minimax 必须有（它是唯一缺这条的 provider）
             *
             * `zcode` / `officeace` / `autoclaw` 都有这段，minimax 没有 ⇒ 同一个号
             * 点两次「新建账号」就是**两张卡片、两份 token**，各自参与选号与续期。
             * 而 MiniMax 的授权页会**静默复用浏览器已有会话**（见下方
             * `forcedLoginUrl` 的注释）⇒「点了两次」在本家几乎是**常态**。
             *
             * ## 判据必须是 `user_id`
             *
             * `access_token` / `refresh_token` 每次登录都变；`nickname` 可改可重复。
             * `user_id` 是服务端下发的稳定标识（`persistLogin` 里落进凭据）。
             * ⚠️ 拿不到 `user_id`（老凭据 / 身份查询失败）时**放弃去重**，绝不猜。
             *
             * ## 处置照 `zcode`：**不删条目**，标停用 + 改名
             *
             * `login.poll` 靠「条目在 + 凭据已写」判成功；删掉会让它显示成
             * 「登录失败」，而事实恰恰相反（登录成功了，只是这个号已经有了）。
             * ⚠️ 保留**原来那张**（它可能已承载排序/改名/限流记录），新条目停用。
             */
            const userId = result.userId
            /**
             * ⚠️⚠️ **整块交给 `dedupeMinimaxAccount`**（2026-10-25 合并审计补修）。
             *
             * 改前这里只做了 officeace 三件套的**第 1 件**（查重 + 新卡停用），
             * 缺「新鲜凭据转写回保留卡」「清重复卡凭据」「原卡已停用则反转」。
             * 后果实测两条：
             * ① 原卡被用户手动停用 ⇒ 两张卡全停用 ⇒ `getAvailableAccount()`
             *    返回 `null`（它按 `enabled` 过滤），而 `login.poll` 报登录成功
             *    ⇒ 该渠道**零可用号**；
             * ② 续期调度器**不看 `enabled`** ⇒ 同一上游账号两条续期链，
             *    refresh_token 轮换时互相作废（正是本 PR 要治的「旧号掉登录」）。
             *
             * ⚠️ 该函数**永不抛错**（登录已成功，去重失败不得改写结论）；
             *    仍包一层 try 是防御性的（例如池替身缺 `findAccount`）。
             */
            try {
              await dedupeMinimaxAccount(
                { pool, credentials: ctx.credentials, logger: ctx.logger },
                {
                  providerId: minimaxProduct.id,
                  newAccountId: id,
                  newCredentialRefName: refName,
                  identity: userId,
                  nickname,
                  expiresAtMs: minimaxCredentialExpiresAtMs(credential),
                  refreshable: isMinimaxRefreshable(credential),
                },
              )
            } catch (error) {
              ctx.logger.warn(
                `[jet-hub] ${minimaxProduct.id} 去重流程异常（不影响登录结论）：${String(error)}`,
              )
            }
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${minimaxProduct.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })

          /**
           * ⚠️⚠️ **宿主侧拉起无痕窗口**（2026-10-24，用户报障「登录链接一打开就
           * 自带旧 session 登录态」）。
           *
           * ## 与 OfficeAce / CodeArts 同型，但会话载体不同
           *
           * 那两家是**服务端**复用了华为 / 阿里的 SSO 会话；MiniMax 是**页面脚本**
           * 读自己的网页会话（`/oauth2/device/authorize` 带 cookie 即放行），症状
           * 逐字相同：点「新建账号」→ 打开授权页 → 直接显示上一个号的「授权」按钮。
           *
           * ## ⚠️⚠️ 本分支**刻意不调 `openIncognitoWindow`**（2026-10-24 用户决策）
           *
           * 用户明确要求：「宿主开窗那一套废弃掉，只要 token 过期这件工作」。
           *
           * 现实原因（本轮真实事故）：**宿主能开窗 ≠ 用户能看见窗口**。本机是
           * 无头部署（只有 Xvfb `:99`，用户经隧道用远端浏览器访问），宿主开窗后
           * 返回 `incognitoOpened: true`，客户端照契约**跳过自己的 `window.open`**
           * ⇒ 窗口画在没人看的虚拟屏上 ⇒ 用户报「点击新增账号不会跳转登录页了」。
           *
           * ⇒ 只下发 `forcedLoginUrl`，由**客户端在用户自己的浏览器里**打开：
           *   - 它解决了「登录链接自带旧会话」（上游「切换账号」等价链接 —— 普通
           *     窗口打开也一定会要求重新登录，因为服务端无 cookie 时回的是
           *     `401 login_required` + `login_url`）；
           *   - 它**根除**了「宿主认领开窗」这一类事故（返回值里不再有
           *     `incognitoOpened` ⇒ 客户端恒走既有 `window.open` 通用路径，
           *     与其余 12 家 provider 完全一致）。
           *
           * ⚠️ 为什么不用 `loginUrl`：其 `user_code` 不含身份，带旧 cookie 打开
           * 就复用旧账号（本 bug 的根因）。
           */
          /**
           * ⚠️⚠️ **登出地址**（方案 A：「登出 → 授权页」两跳，2026-10-24 用户决策）
           *
           * 为什么 `forcedLoginUrl` 还不够：它只保证这条链接**要求**登录，却
           * **不注销**浏览器里已存在的会话。用户实测症状是「登录完成后要手动清理
           * 浏览器 token，不然还是会带上个账号的登录态」—— 那正是旧 `_sid` 仍在。
           *
           * 上游 `GET {accountHost}/oauth2/logout`（两站同形，实测 2026-10-24）：
           * `302 → /unified-login` + `Set-Cookie: _sid=; …; HttpOnly`。
           * ⚠️ 它**不接受回跳参数**（11 个参数名全被忽略，`Location` 恒为
           * `/unified-login`）⇒ 只能两跳，客户端负责顺序。
           * ⚠️ 它清的是**整个 account 域**的网页会话（会连带登出用户的 MiniMax 网页版）
           * ⇒ 客户端**必须先给提示**再执行，不得静默。
           * ⚠️ 只在「新建账号」这条路径下发；其它 provider 的授权页不在该 cookie 域。
           */
          const logoutUrl = `${minimaxProduct.accountHost}${MINIMAX_WEB_LOGOUT_PATH}`

          return {
            ok: true,
            value: {
              accountId: id,
              loginUrl: minimaxStarted.loginUrl,
              ...minimaxStarted.forcedLoginUrl === undefined
                ? {}
                : { forcedLoginUrl: minimaxStarted.forcedLoginUrl },
              // ⚠️ 只有真的拿到了 `forcedLoginUrl` 才给登出地址：否则登出完却没有
              //    可去的授权页，等于把用户登出后留在空白登录页（更糟）。
              ...minimaxStarted.forcedLoginUrl === undefined ? {} : { logoutUrl },
            },
          }
        } else if (provider === ZCODE.id) {
          /**
           * zcode 走**两步式**（与 codearts / qoder 等同型）：
           * 立刻返回官方授权 URL 让前端弹窗，后台轮询等服务端回调完成。
           *
           * ⚠ 必须**先返回 URL 再等结果** —— `window.open` 只在用户手势
           * 窗口内有效（`AGENTS.md` 记过 CodeArts 早期「主页面被跳转」的
           * 缺陷就是等授权完才返回 URL 导致的）。
           *
           * ## ⚠ 本分支**不再读官方客户端的本机凭据**（2026-10-05 用户决策）
           *
           * 早先有两道「先复用本机已有账号」的短路（孤儿条目收编 + 同 `user_id`
           * 去重返回），它们依赖解密 `~/.zcode/v2/credentials.json` ——
           * **已整体删除**（理由见 `src/zcode.ts` 文件头）。⇒ 现在点「添加账号」
           * **一律**新起一轮 OAuth。
           *
           * ⚠ 「点一次多一条」仍由**登录成功后**的去重兜住（下方
           * `loginResult` 分支里的 `findAccountIdByIdentityField`）——
           * 判据是插件自己拿到的 `user_id`，不再依赖本机文件。
           */
          const started = await zcode.startLogin({
            refName,
            // ⚠️ 缺省 `'bigmodel'`（既有行为不变）；`'zai'` 走 chat.z.ai 国际版。
            // ⚠️ 必须过白名单（真实修复，Gitee issue IKJLK3 E2）：`req` 是**客户端
            //   自报**的（RPC 载荷没有 schema 校验），原先只做 `?? 'bigmodel'` 兜底，
            //   任何其它字符串都会被原样送进 `startZcodeLogin` → 打到一个不存在的
            //   授权端点，表现为「授权页打不开 / 轮询到超时」这类难以定位的失败。
            //   未登记值一律回落到缺省渠道并记日志（不报错，见下）。
            provider: normalizeZcodeLoginProvider(req.zcodeProvider),
          })
          // 先登记占位条目（无凭据），使前端 `login.poll` 能立即看到该账号；
          // 登录成功后再回填昵称。失败则删除占位条目。
          await pool.addAccount({
            id,
            provider: ZCODE.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            // ⚠ 静态凭据（JWT 无 exp），没有 refresh 端点 —— 恒 false。
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (saved) => {
            /**
             * ★★ **重复账号去重**（真实缺陷，2026-10-02）。
             *
             * ## 为什么必须做
             *
             * 同一账号点两次「添加账号」会得到**两条独立条目** ——
             * 它们各自参与选号、各自消耗额度，而 UI 上看起来像两个账号
             * （昵称也一样，无从分辨）。此前 `user_id` 甚至**没有被存进
             * 凭据**，连判据都没有。
             *
             * ## 判据必须是 `user_id`，不能用 `device_mid`
             *
             * `device_mid` 在插件登录路径下由我们**随机生成**
             * （`generateDeviceMid()`，实测其值不被服务端绑定校验）——
             * **同一账号每次重新登录都会变**。拿它判重会把同一账号
             * 判成不同账号，反而**永远去重不掉**。
             * `user_id` 是**服务端下发**的稳定标识，才正确。
             *
             * ## 时机：必须在**登录成功之后**
             *
             * 登录前只有占位条目（无凭据、无 `user_id`），无从判断 ——
             * 故去重放在这个回调里，不在 `addAccount` 之前。
             *
             * ## ⚠ 处置：**不删条目**，而是把它标成**停用**并改名
             *
             * 为什么不直接 `removeAccount(id)`：前端 `login.poll` 是靠
             * 「条目还在 + 凭据已写入」判断登录成功的。
             * **删掉条目会让它显示成「登录失败」**，而事实恰恰相反
             * （登录成功了，只是这个账号已存在）—— 那会误导用户去反复重试。
             *
             * 停止则该条目：① 仍在列表里（`login.poll` 如实报告成功）；
             * ② `enabled: false` ⇒ **不参与自动选号**（这是去重的实际效果）；
             * ③ 昵称写明「重复」⇒ 用户一眼能看出发生了什么、可自行删除。
             *
             * ⚠ 保留**原来那条**（`existingId`）继续可用，不动它：它可能
             * 已被排序、改名或承载限流记录，删它损失更大。
             */
            const userId = saved.credential.user_id
            const label = saved.credential.account_label ?? id
            if (typeof userId === 'string' && userId.length > 0) {
              const existingId = await pool.findAccountIdByIdentityField(
                ZCODE.id,
                'user_id',
                userId,
                id,
              )
              if (existingId.length > 0 && existingId !== id) {
                ctx.logger.warn(
                  `[jet-hub] zcode 该账号（user_id=${userId}）已存在于 ${existingId}，`
                  + `新条目 ${id} 已自动停用（不参与选号）`,
                )
                await pool.updateAccount(id, {
                  nickname: `ZCode ${label}（重复，已停用）`,
                  enabled: false,
                })
                return
              }
            }
            await pool.updateAccount(id, { nickname: `ZCode ${label}` })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${ZCODE.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === GEMINI.id) {
          /**
           * Gemini（Cloud Code Assist）走**浏览器回调式 OAuth**（本地
           * `createServer` 监听 `127.0.0.1` 的 `/oauth-callback`）。
           *
           * ⚠️ 与 zcode / codearts 同型：**必须先返回 URL 再等结果** ——
           * `window.open` 只在用户手势窗口内有效，等授权完成才返回 URL
           * 会让弹窗被浏览器拦截（AGENTS.md 记过 CodeArts 的同类缺陷）。
           * `GeminiAuth.startLogin` 内部已保证「立即返回」，这里不得 `await result`。
           *
           * ⚠️ 先登记**占位条目**（无凭据），使前端 `login.poll` 能立即看到
           * 该账号；登录成功后再回填昵称与 `expiresAt`。失败则删除占位条目，
           * 不留幽灵账号（照 MINIMAX.id 分支的已验证形态）。
           *
           * ⚠️⚠️ **必须带上客户端传来的代理**（IKLTZ2 审计 P2-1，真实死锁）：
           * 换 token 那一次请求（下一步）发生在凭据落盘**之前**，此时**只有这条
           * 占位条目**认得这个账号 ⇒ 代理只能从这里读。不带 ⇒ 墙外环境下
           * **登录恒失败**，而用户**没法给一个还不存在的账号配代理**（面板的
           * 「代理」按钮按 `accountId` 打开）⇒ 只能导出 `HTTPS_PROXY` 绕过。
           * 触发路径很常见：refresh_token 失效的既定动作就是「删号重登」，
           * 而重登造的是**全新 id** ⇒ 旧号上的代理配置必然丢失。
           *
           * ⚠️ 走 `setGeminiProxy` 而不是直接塞字段：那里有「空串删键」与
           * 形状校验的既有口径，直接塞会绕过它们。
           * ⚠️ `raw.trim()` 是**防御**（载荷无 schema 校验，见 `accioRegion`
           * 的同款注释）；不传时 `req.geminiProxy` 是 `undefined` ⇒ 直连。
           */
          // ⚠️ 走 `setGeminiProxy`（而不是直接往 addAccount 塞字段）：那里有
          // 「空串删键 + 最新快照合并」的既有口径，直接塞会绕过它们。
          //
          // ⚠️⚠️ **代理来源有两级**（IKLTZ2 审计 P2-1 的死锁修复）：
          // ① 载荷显式带（将来 UI 提供输入时用）；
          // ② **从同 provider 的已有账号继承** —— 这是当前的实际生效路径，
          //    因为「refresh_token 失效 ⇒ 删号重登」是面板明示的既定动作
          //    （见 `plugin-src/client/jet-hub.js`），而重登造的是**全新 id**
          //    ⇒ 旧号上的代理必然丢失 ⇒ 换 token 那一步恒直连 ⇒ 墙外环境下
          //    **登录恒失败**；用户又**没法给还不存在的账号配代理**（面板的
          //    「代理」按钮按 `accountId` 打开）⇒ 死锁。
          //    继承只在**恰好一个账号带代理**时生效（多账号时无法判断该继承
          //    哪个，宁可直连也不要猜错出口把凭据发到错误的代理上）。
          //
          // ⚠️ `typeof` 与 `trim()` 是**防御**：载荷无 schema 校验
          // （同 `accioRegion` 的注释）。
          // 严格三级优先级：账号级（仅本次创建显式指定时写入）→ 渠道级（channels.gemini.proxy / C2A_PROXY_GEMINI）→ 全局默认，
          // 不再从池内已有 Gemini 账号借用或继承代理。
          const requestedGeminiProxy = typeof req.geminiProxy === 'string' ? req.geminiProxy.trim() : ''
          if (requestedGeminiProxy !== '' && requestedGeminiProxy.toLowerCase() !== 'direct') {
            const checked = normalizeProxy(requestedGeminiProxy)
            if (!checked.ok) {
              throw new Error(`Gemini 代理地址无效（${checked.reason}）`)
            }
          }
          await pool.addAccount({
            id,
            provider: GEMINI.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          if (requestedGeminiProxy !== '') {
            await pool.setGeminiProxy(
              id,
              requestedGeminiProxy.toLowerCase() === 'direct'
                ? 'direct'
                : (normalizeProxy(requestedGeminiProxy) as { ok: true; proxy: { url: string } }).proxy.url,
            )
          }

          let geminiStarted: StartedGeminiLoginFlow
          try {
            // ⚠️ **必须传 `accountId`**（Gitee issue IKLTZ2）：换 token 那一次
            // 请求发生在凭据落盘**之前**，此时只有池里的占位条目认得这个账号 ——
            // 不传就拿不到它的代理 ⇒ 墙外环境下**登录恒失败**，症状与
            // 「client_secret / redirect_uri 配错」同形，极易误判。
            geminiStarted = await gemini.startLogin({ accountId: id })
          } catch (error) {
            // 回调端口占用/网络失败：删掉占位条目，不留幽灵账号。
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 Gemini 登录（本地回调服务启动失败）：${reason}`)
          }

          geminiStarted.result.then(async (credential) => {
            // ⚠️ 不接收 `persistLogin` 的返回值：它给的是 OIDC `sub`，只适合当稳定
            // 标识。展示名一律走 `geminiAccountLabel`（见下）。
            await gemini.persistLogin(credential, { refName })
            await pool.updateAccount(id, {
              // ⚠️ 用 `geminiAccountLabel`（邮箱优先）而非 `accountId.slice(0, 8)`：
              // `sub` 是 21 位数字，截前 8 位得到 `Gemini 10500520` 这种**不可辨认**
              // 的展示名（用户报障 2026-10-03）。`sub` 的价值是「稳定标识」，不是
              // 「显示名」—— 展示要的是可辨识，邮箱正好。
              // 取不到邮箱时该函数回退 `sub`，两者都无则退化为池 id。
              nickname: geminiAccountLabel(credential) ?? id,
              // ⚠️ **必须用 `geminiCredentialExpiresAtMs`**：它认 `expiry`
              //（RFC3339）与 `expires_in`，取不到就返回 `undefined` ——
              // 传 `undefined` 是「不知道」，不会被写成 0 而让 UI 显示「已过期」。
              expiresAt: geminiCredentialExpiresAtMs(credential),
              // ⚠️ Google OAuth 默认 `access_type=offline`，故 refresh_token
              // 必定下发；这里仍按凭据本体如实判定，不写死 true。
              refreshable: isGeminiRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${GEMINI.id} login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            // ★ 附可操作提示 + 去掉假出路（issue #170）：`fetch failed` 本身零信息量，
            //   而「重新点新建账号」对墙外失败是死路（Google 在墙外，插件进程不走系统代理）。
            void failLogin(id, geminiLoginFailure(error))
          })

          return { ok: true, value: { accountId: id, loginUrl: geminiStarted.loginUrl } }
        } else if (provider === OFFICEACE.id) {
          /**
           * OfficeAce（华为 ModelArts MaaS）走**华为云 OAuth（PKCE + DPoP）**，
           * 全程**不依赖 OfficeAce 客户端**（协议逆向见 `officeace-auth.ts` 模块头）。
           *
           * ⚠️ 两步式（同 zcode / gemini）：`window.open` 只在用户手势窗口内有效，
           * 等授权完成才返回 URL 会被浏览器拦截 —— 这里先返回 authorizeUrl，
           * 后台轮询 `code` 再换 token（`login.poll` 里做）。
           *
           * ⚠️ 华为 SSO 通常**自动重定向**（无需扫码 / 无需输密码），用户开页即完成。
           *
           * ⚠️ `state` **必须**用云侧签发的那一个（`POST /v1/claw/auth/state`）：
           * 自制 state 会在轮询时 404（实测踩过）。`codeVerifier` 与 `dpopPrivateJwk`
           * 与 state 同批生成，必须一起暂存到 `pendingOfficeAceState` 供 `login.poll` 使用。
           */
          await pool.addAccount({
            id,
            provider: OFFICEACE.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          let started: Awaited<ReturnType<OfficeAceAuth['startLogin']>>
          try {
            started = await auths.officeace.startLogin()
          } catch (error) {
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 OfficeAce 登录（华为云授权状态获取失败）：${reason}`)
          }
          pendingOfficeAceState.set(id, {
            state: started.state,
            codeVerifier: started._internal.codeVerifier,
            dpopPrivateJwk: started._internal.dpopPrivateJwk,
            // ⚠️ **必须带上 ref**：`completeLogin` 按它分文件落盘。缺省会让
            //    新账号的凭据写进公共 `session.json`，覆盖其他账号的凭据
            //    （多账号共存的前提，2026-10-13 改造）。
            credentialRef: refName,
            // ⚠️ **必须记发起时刻**（Gitee issue IKM741）：它是
            //    `sweepAbandonedOfficeAceLogins` 判定「用户已中止」的唯一依据。
            //    漏写 ⇒ 收口判据永远拿不到时间 ⇒ 幽灵条目照样永久残留。
            at: Date.now(),
          })

          // ⚠️ **宿主侧直接拉起无痕窗口**（2026-10-13，用户要求）：
          //    华为 authui 会静默复用浏览器已有会话 ⇒ 带 cookie 打开授权页
          //    看不到登录框 ⇒ 「新建账号」永远只能建出同一个号。无痕窗口是
          //    全新 cookie jar，天然无会话，且**不碰用户日常浏览器里的
          //    华为云控制台会话**（对比 `authui/logout`：它的作用域是整个
          //    域，会连带登出控制台）。实测依据见 `login.ts` 的
          //    `openIncognitoWindow` 注释。
          //
          // ⚠️ 客户端**无法**自己做这件事：`window.open` 不能请求无痕模式
          //    （那是进程级启动参数），故必须由宿主 `spawn` 浏览器可执行文件。
          //
          // ⚠️ 打开失败（读不到默认浏览器 / spawn 失败）时返回 `false`，
          //    客户端据此回退到自己的 `window.open` —— 保持原行为不变，
          //    不让「换个打开方式」变成「开不了窗口」。
          const incognitoOpened = openIncognitoWindow(started.authorizeUrl)

          return {
            ok: true,
            value: { accountId: id, loginUrl: started.authorizeUrl, incognitoOpened },
          }
        } else if (provider === AUTOCLAW.id || provider === AUTOCLAW_INTL.id) {
          // ⚠️⚠️ **按 provider 取对应实例**（2026-10-20）：国际版与国内版是
          //    两个实例，写死 `autoclaw` 会让国际版的「一键导入」去读
          //    **国内版的 userData 目录** ⇒ 读不到（国际版在
          //    `AutoClaw-oversea-official`）⇒ 报「请先登录」。
          const isIntl = provider === AUTOCLAW_INTL.id
          const autoclawAuthForProvider = isIntl ? autoclawintl : autoclaw
          const autoclawProduct = isIntl ? AUTOCLAW_INTL : AUTOCLAW
          const id = `${provider}-${shortId()}`
          // ⚠️ refName 前缀必须按产品派生（与 `importLocalAccount` 同口径）：
          //    国际版写 `AUTOCLAWINTL_ACCOUNT_*`，否则会被
          //    `REF_PREFIX_TO_PROVIDER` 判成国内账号。
          const refName = `${autoclawProduct.defaultCredentialRef.replace(/_DEFAULT$/, '_')}${shortId().toUpperCase()}`
          const autoclawMode = (payload as { autoclawMode?: string })?.autoclawMode

          // 1. 如果用户显式选择“一键导入本机桌面端凭据”（autoclawMode === 'local'）：
          if (autoclawMode === 'local') {
            const localCred = await autoclawAuthForProvider.probeLocal()
            if (!localCred) {
              return { ok: false, error: '未检测到本地 AutoClaw 桌面端有效登录凭据，请先在 AutoClaw 中登录' }
            }
            try {
              await autoclawAuthForProvider.importLocalAccount(pool, { accountId: id, refName })
              return { ok: true, value: { accountId: id } }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              return { ok: false, error: reason }
            }
          }

          // 2. 其它情况（用户选择手机验证码登录，或弹窗页自由选择）：
          // 登记占位条目
          await pool.addAccount({
            id,
            provider: autoclawProduct.id,
            nickname: 'AutoClaw (登录中...)',
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          let started
          try {
            started = await autoclawAuthForProvider.startLogin({ refName, accountId: id })
          } catch (error) {
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 AutoClaw 登录服务：${reason}`)
          }

          started.result.then(async ({ credential }) => {
            /**
             * ⚠️⚠️ **落盘前必须做归属校验**（2026-10-20 审计 P0 实测复现）。
             *
             * 本回调是凭据落盘的**第二条腿**：登录页上的「⚡ 一键读取本机凭据」
             * 走 `/autoclaw/import-local`，结果经 `started.result` 到这里。
             * 原先这里**直接 `credentials.set`**，而归属校验只写在
             * `importLocalAccount()` 里 ⇒ 这条腿完全绕过它。
             *
             * 审计实测：以 `AUTOCLAW_INTL` 起 flow 后请求该端点，读到的是
             * **国内** `AutoClaw-official` 目录里的凭据 ⇒ 国内凭据被写进
             * `AUTOCLAWINTL_ACCOUNT_*`，界面显示「国际版卡片里是国内手机号」，
             * 全程零报错（PR 声称已修的那次事故原样复发）。
             *
             * ⇒ 判据与文案复用 `AutoclawAuth.verifyCredentialSite()`（与
             *   `importLocalAccount` **同一份实现**，不写第二份）。
             *   失败则抛错 → 落到下面的 `.catch` → `failLogin()` 记终态，
             *   占位条目被清理，用户看到指向性错误而不是一条死凭据。
             */
            await autoclawAuthForProvider.verifyCredentialSite(credential, id)
            const ref = credentialRef(refName)
            /**
             * ⚠️⚠️ **同账号去重**（2026-11-02 加，接的是 2026-10-19 那次真机报障的同款防线）。
             *
             * 历史事故（`login.poll` 那条腿的注释）：同一个手机号出现 **3 次**、积分被
             * **重复累加 62416**。根因是 `access_token` 是 JWT、**每次登录都轮换** ⇒
             * 拿它当身份判据时同一账号每登一次就算新账号；而 `user_id` 是稳定值。
             *
             * 短信路径之所以兜住了，是因为它有「用户再提交一次验证码」这**第二次交互**
             * （去重写在 `login.submitSms` 分支里）；而 **OAuth 在回调里一次做完，
             * 没有第二次机会** ⇒ 必须在这里补一份，否则用户连点两次「+ 新建账号」
             * 并用同一个 Z.ai 账号授权，就会得到两张卡片、两份凭据、积分翻倍。
             *
             * ⚠️ provider 必须用 `autoclawProduct.id`：短信那条硬编码了 `AUTOCLAW.id`，
             *    对国际版**恒查不到**（这正是本仓「同一事实抄两份」的老形态）。
             * ⚠️ 判据缺失（老凭据没 `user_id`）时 `identity` 为空 ⇒ 退化成「不去重」，
             *    **不猜**（与短信路径同口径）。
             */
            const identity = credential.user_id === undefined ? '' : String(credential.user_id).trim()
            /**
             * ⚠️⚠️ **读池失败必须与「无重复」分开**（2026-11-02 自查补；与 officeace 那条同款教训）：
             * 这里在 `started.result.then(...)` 链上，**任何抛错都会走 `.catch` ⇒ `failLogin(id)` ⇒ 删账号**。
             * 而此刻凭据**已经换到手了** —— 把「查重时依赖不可用」判成「登录失败」，用户会看到
             * 「登录失败」而实际授权成功，且占位条目连同凭据一起被清掉，只能重来一次。
             * ⇒ 读池失败记 warn 后**照常落库**（读不到 ≠ 没有，与 `poolEntryOf` 的 `'unknown'` 同取向）。
             */
            let duplicateId = ''
            if (identity !== '') {
              try {
                duplicateId = await pool.findAccountIdByIdentityField(autoclawProduct.id, 'user_id', identity, id)
              } catch (error) {
                ctx.logger.warn(
                  `[jet-hub] ${autoclawProduct.id} 查重失败（按 user_id 读账号池）⇒ 本次**不去重**、照常落库：${String(error)}`,
                )
              }
            }
            if (duplicateId !== '' && duplicateId !== id) {
              /**
               * 把**本次的新凭据**写到已存在那条的 ref 上，再删掉本次的占位条目。
               *
               * 顺序不能反：先删占位会把 `refName` 那份凭据一并清掉（`removeAccount`
               * 会清理它自己的凭据），但此时新凭据还没写给老条目 ⇒ 老条目拿着**旧 token**、
               * 新 token 也没了 ⇒ 账号永久失效且用户看不到原因。
               *
               * ⚠️ OAuth 是后台完成的，没有「向用户返回错误」的机会 ⇒ 这里**静默并入**并
               *    留一条 info 日志（面板上表现为「新卡片消失、老卡片刷新」）。
               */
              const existing = pool.listAccountsByProvider(autoclawProduct.id)
                .find((entry) => entry.id === duplicateId)
              if (existing !== undefined) {
                await ctx.credentials.set(credentialRef(existing.credentialRef), JSON.stringify(credential))
                /**
                 * ⚠️⚠️ **命中一张「已被用户停用」的原卡时，必须把它重新启用**（2026-11-02 自查补；
                 * 与 officeace 那条 P2 同型，是同一个坑的第二个入口）。
                 *
                 * 症状：用户手动停用某张国际版卡片 → 用**同一个 Z.ai 账号**重新授权 ⇒
                 * 本段把新卡并入老卡并删掉新卡 ⇒ **老卡仍是停用** ⇒ 面板上「新卡片消失、老卡片
                 * 依旧灰着」，用户以为没登上；若那是唯一账号，还会因「无已启用账号」整组隐藏。
                 *
                 * 处置口径与 officeace 一致：**语义 = 用户刚刚主动用这个号登录过，就是想让它可用**
                 * ⇒ 并入时一并启用（并留 warn 说明这处被动改写）。
                 */
                const wasDisabled = existing.enabled === false
                await pool.updateAccount(existing.id, {
                  nickname: autoclawDisplayNickname(credential, existing.id),
                  expiresAt: credential.expires_at,
                  refreshable: isAutoclawRefreshable(credential),
                  ...(wasDisabled ? { enabled: true } : {}),
                })
                if (wasDisabled) {
                  ctx.logger.warn(
                    `[jet-hub] ${autoclawProduct.id} 的账号 ${identity} 原卡片 ${existing.id} 处于**停用**状态，`
                    + '本次登录已一并重新启用（否则会出现「登录成功但该渠道零可用卡」）',
                  )
                }
                await pool.removeAccount(id)
                ctx.logger?.info?.(
                  `[jet-hub] ${autoclawProduct.id} 的账号 ${identity} 已存在（${duplicateId}），`
                  + `新凭据已并入该条目并删除占位 ${id}`,
                )
                return
              }
            }
            await ctx.credentials.set(ref, JSON.stringify(credential))
            const nickname = autoclawDisplayNickname(credential, id)
            await pool.updateAccount(id, {
              nickname,
              expiresAt: credential.expires_at,
              refreshable: isAutoclawRefreshable(credential),
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${autoclawProduct.id} login failed for ${id}: ${String(error)}`)
            void failLogin(id, error)
          })

          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else if (provider === ACCIO.id) {
          /**
           * Accio（阿里）走**浏览器回调式 OAuth 2.0 + PKCE**（本地
           * `createServer` 监听 `127.0.0.1` 的 `/api/oauth/callback`）。
           *
           * ⚠️ 与 codearts / lobsterai / gemini 同型：**必须先返回 URL 再等结果**
           * —— `window.open` 只在用户手势窗口内有效，等授权完成才返回 URL 会让
           * 弹窗被拦截（AGENTS.md 记过 CodeArts 的同类缺陷）。
           *
           * ## ⚠️⚠️ 本分支**刻意不调 `pool.addAccount`**（与其余十家**相反**）
           *
           * 既有模式是「RPC 登记占位条目、`auth.startLogin` 不碰池」（本文件
           * 十余处；gemini 的 `startLogin()` 甚至不接收 `pool`）。而
           * `AccioAuth.startLogin` **自己**登记占位条目（见
           * `accio-auth.ts` 的 `startLoginFlow`：它要保证「返回 loginUrl 时占位
           * 条目已就位」，否则前端 `login.poll` 会先看到一个不存在的账号）。
           *
           * ⇒ 这里再 `addAccount` 就是**同 id 的两次写入**：会被
           * `writeAccounts` 的 dedup 兜住并打一条 warn —— 功能上无害，但那条
           * 日志会**误导排查**（看起来像「RPC 与 auth 都登记了，谁才是对的」）。
           * 故本分支必须把 `pool` / `accountId` **透传给 `startLogin`**，
           * 由它登记；失败时也由它 `removePlaceholder` 清掉。
           *
           * ⚠️ `region` 必须过白名单（`normalizeAccioRegion`）：它来自**客户端
           * 自报**的 RPC 载荷（无 schema 校验），且决定登录域名与凭据里的
           * `region` —— 未登记值回落 `'cn'` 并留痕（与 zcode 的
           * `normalizeZcodeLoginProvider` 同因，issue IKJLK3 E2）。
           */
          let accioStarted: StartedAccioLogin
          try {
            accioStarted = await accio.startLogin({
              refName,
              region: normalizeAccioRegion(req.accioRegion),
              pool,
              accountId: id,
            })
          } catch (error) {
            // ⚠️ 占位条目由 `startLogin` 自己清理（`fail()` 里的
            //    `removePlaceholder`），这里**不得**再 removeAccount ——
            //    那是同 id 的第二次写入，且会与它自己的清理竞争。
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 Accio 登录（本地回调服务启动失败）：${reason}`)
          }

          // ⚠️ **不接收 result 的解析值**：`AccioAuth` 的 `result` 是
          // `Promise<void>` —— 凭据落盘、账号池回填、昵称与有效期全部在
          // `finishLogin` 里做完（与其余家「RPC 回填」的分工相反）。
          // 这里只挂日志与失败清理。
          accioStarted.result.catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background ${ACCIO.id} login failed for ${id}: ${String(error)}`)
            /**
             * ⚠️ **只记终态、不删条目**（与其余十二家不同）：
             * Accio 的占位条目由 `AccioAuth.startLogin` 的 `fail()` 自己清
             *（且它保证了「先删完再 reject」），这里再 `removeAccount` 是
             * **同 id 的第二次写入**，会与它自己的清理竞争（见上方 Accio 分支的长注释）。
             * 用户关掉弹窗 / 授权被拒都走这条路 ⇒ 前端 `login.poll` 得以立刻报出原因，
             * 而不是静默转圈 5 分钟（Gitee issue IKLI7J）。
             */
            recordLoginFailure(id, error)
          })

          return { ok: true, value: { accountId: id, loginUrl: accioStarted.loginUrl } }
        } else if (provider === AGNESCODE.id || provider === AGNESCODE_INTL.id) {
          /**
           * AgnesCode（2026-11-19）—— **没有 OAuth 授权页**可返回。
           *
           * 凭据是**本机桌面客户端**的登录态：`%APPDATA%\AgnesCode\code-auth-session*.v1`
           *（Chromium `os_crypt` + DPAPI）⇒ 建账号 = 「导入本机会话」，与 AStudio
           *（`astron-session.json`）是同一族但**不同种**（本家是 AES-GCM 包在
           * `Local State` 的 DPAPI key 上）。
           *
           * ⚠️ 与 AStudio 同纪律：本分支**自己** `addAccount`、失败**自己**
           *    `removeAccount`（Accio 那种「auth 内部自己登记」的形态在这里不成立 ——
           *    `AgnescodeAuth` 刻意把「读」与「落」分开：`importLocal()` 不写库）。
           *
           * ⚠️ 返回值靠 `reused: true` + 空 `loginUrl` 命中前端成功出口
           *（`jet-hub.js` 的 `if (res.reused)`），与 AStudio 同款偏离。
           *
           * ⚠️ 只做「导入本机登录态」这条腿。扫码设备码 + 本地回环回调
           *（跨平台，`docs/AGNESCODE-SCAN-LOGIN.md`）**尚未接** ⇒ 非 Windows
           *    平台会如实报 `UNSUPPORTED_PLATFORM` 的原因串，而不是假装成功。
           */
          const product = provider === AGNESCODE_INTL.id ? AGNESCODE_INTL : AGNESCODE
          const auth = provider === AGNESCODE_INTL.id ? auths.agnescodeintl : auths.agnescode

          await pool.addAccount({
            id,
            provider: product.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            // 本家**没有** refresh 端点（与 monkeycode / qiniu 同格）。
            refreshable: false,
            createdAt: Date.now(),
          })

          let imported: Awaited<ReturnType<typeof auth.importLocal>>
          try {
            imported = await auth.importLocal()
          } catch (error) {
            // ⚠️ 采集层抛错（DPAPI 子进程失败等）也必须清掉占位条目，
            //    否则池里永久留一张「导入中」的空卡。
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`导入本机 AgnesCode 登录态失败：${reason}`)
          }

          if (!imported.ok) {
            void pool.removeAccount(id).catch(() => {})
            // ⚠️ 逐档原因原样透出：本家失败形态**极多**（没有目录 / 没有 Local
            //    State / key 不合法 / v10 解不开 / JWT 过期），压成一句
            //    「导入失败」会让用户与排查者都无从下手。
            const why = imported.attempts
              .map((attempt) => `${attempt.tier}${attempt.file === null ? '' : `（${attempt.file}）`}: ${attempt.detail}`)
              .join('；')
            throw new Error(`导入本机 AgnesCode 登录态失败：${why === '' ? '没有找到可用的会话文件' : why}`)
          }

          // ⚠️⚠️ 判重（2026-11-19 二次自查）：本机导入读的是**同一份**
          //    `code-auth-session*.v1`，连点两次就会得到两张指向同一个号的卡片 ——
          //    推理轮换把它当两个槽（「换号」换来的是同一枚 token，429 照旧撞墙），
          //    积分也被画两遍。命中既有条目 ⇒ 复用那一张、删掉本次占位。
          //    ⚠️ 判重必须排在「写本次 ref」之前：否则先写一枚随后被 `removeAccount`
          //    删掉的临时凭据（纯浪费，且在两次写之间有个窗口能读到它）。
          const duplicate = await findAgnescodeAccountDuplicate({
            ctx, pool, product, credential: imported.credential, skipAccountId: id,
          })
          if (duplicate !== undefined) {
            if (!await auth.saveCredential(imported.credential, duplicate.credentialRef)) {
              void pool.removeAccount(id).catch(() => {})
              throw new Error('导入本机 AgnesCode 登录态失败：插件正在停用，登录态未写入凭据库（请重试）')
            }
            await pool.updateAccount(duplicate.id, {
              nickname: imported.credential.nickname ?? imported.credential.user_id ?? duplicate.id,
              expiresAt: agnescodeExpiryMs(imported.credential),
              refreshable: false,
            })
            await pool.removeAccount(id)
            return { ok: true, value: { accountId: duplicate.id, loginUrl: '', reused: true } }
          }
          // 「读」与「落」分开 ⇒ 这里才写库（写到本次账号的 ref，不是默认 ref）。
          // ⚠️ 返回值必须判：采集期间插件被停用 ⇒ `saveCredential` 刻意不落库
          //    （它回 `false`）。此时**不能**接着 `updateAccount` 并报成功，
          //    否则池里留下一张「有账号、没凭据」的幽灵卡，点一次导入多一张。
          if (!await auth.saveCredential(imported.credential, refName)) {
            void pool.removeAccount(id).catch(() => {})
            throw new Error('导入本机 AgnesCode 登录态失败：插件正在停用，登录态未写入凭据库（请重试）')
          }
          await pool.updateAccount(id, {
            nickname: imported.credential.nickname ?? imported.credential.user_id ?? id,
            // ⚠️ 必须用 `agnescodeExpiryMs` 算：采集写进凭据的 JSON **没有**
            //    `expires_at` 字段（只有 access_token / bff_base / user_id / nickname），
            //    直接读 `credential.expires_at` 恒 `undefined` ⇒ 新建账号的到期信息
            //    要等启动后首轮 `refreshAll()` 对账才有（面板上先显示「未知」）。
            expiresAt: agnescodeExpiryMs(imported.credential),
            refreshable: false,
          })
          // ⚠️ 这里**必须**是 `reused: false`（不是 AStudio 那种恒 true）：前端
          //    看到 `reused` 就提示「已复用本机已有的账号凭据，**未新建账号**」，
          //    而本路径刚刚真的建了一张卡 —— 用户会以为没建成、再点一次，
          //    正好喂给上面那条判重的「重复卡片」缺陷。
          //    `reused: false` + 空 `loginUrl` 落到前端「已成功导入账号凭据。」那格。
          return { ok: true, value: { accountId: id, loginUrl: '', reused: false } }
          return { ok: true, value: { accountId: id, loginUrl: '', reused: true } }
        } else if (provider === ASTUDIO.id) {
          /**
           * AStudio（讯飞 AstronStudio）**没有 OAuth 授权页**：推理凭据是**本机客户端
           * 已登录会话的明文拷贝**（磁盘 `astron-session.json` 的 `modelBearerToken`，
           * fact 399/402；服务端 `Set-Cookie Max-Age=31536000`，bundle 内**不存在任何
           * 程序化续期接口**）⇒ 没有「授权页 + 回调」这一步可返回 URL。
           *
           * ⚠️⚠️ 与其余各家一致、与**上面的 Accio 分支相反**：本分支**必须自己**
           * `pool.addAccount` 登记条目、失败时**必须自己** `pool.removeAccount` 清掉。
           * Accio 那段「刻意不调 addAccount」成立的前提是 `AccioAuth.startLogin`
           * 内部自己登记占位条目；而 `AstudioAuth` **没有** `startLogin` ⇒ 照抄 Accio
           * 会一个账号都建不出来（gemini L3195-3203 / officeace L3256-3264 是范式）。
           *
           * ⚠️ 返回值靠 `reused: true` + 空 `loginUrl` 命中前端的成功出口
           *（`jet-hub.js` 的 `if (res.reused)`：接受空 loginUrl、直接 loadAccounts）。
           * `RpcCreateAccountResponse.loginUrl` 是**必填 string**，故空串是唯一能同时满足
           * 类型契约与「不弹窗」的做法；代价是提示文案对本家略失真（写「复用已有账号」
           * 而实际是「导入本机会话」）—— 已知偏离，本轮刻意不改 types.ts / jet-hub.js
           * 以缩小热点面。新增的 `loginMode: 'url'` 缺省行为不受影响。
           */
          await pool.addAccount({
            id,
            provider: ASTUDIO.id,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })

          const reqAstudio = req as { astudioLoginMethod?: string }
          const loginMethod = reqAstudio.astudioLoginMethod

          if (loginMethod !== 'web') {
            let imported: AstudioCredential | undefined
            try {
              imported = await astudio.importLocalSession(refName)
            } catch (error) {
              if (loginMethod === 'local') {
                void pool.removeAccount(id).catch(() => {})
                const reason = error instanceof Error ? error.message : String(error)
                throw new Error(`导入本机 AStudio 会话失败：${reason}`)
              }
              imported = undefined
            }

            if (imported !== undefined) {
              await pool.updateAccount(id, {
                nickname: astudioAccountNickname(imported, id),
                expiresAt: undefined,
                refreshable: isAstudioRefreshable(imported),
              })
              return { ok: true, value: { accountId: id, loginUrl: '', reused: true } }
            }
          }

          // 本地无会话或选择网页登录：启动 AStudio Carrier 载体页服务（三合一：手机短信/账号密码/微信扫码）
          let astudioStarted: StartedAstudioLoginFlow
          try {
            astudioStarted = await startAstudioLoginFlow({
              product: ASTUDIO,
              fetcher: astudio.fetchImpl,
            })
          } catch (error) {
            void pool.removeAccount(id).catch(() => {})
            const reason = error instanceof Error ? error.message : String(error)
            throw new Error(`无法启动 AStudio 网页登录（本地 Carrier Server 启动失败）：${reason}`)
          }

          pendingAstudioFlowState.set(id, astudioStarted)

          astudioStarted.result
            .then(async (credential) => {
              pendingAstudioFlowState.delete(id)
              try {
                await astudio.persistLogin(credential, { refName })
              } catch (error) {
                const failure = await failLogin(id, error instanceof Error ? error : new Error(String(error)))
                if (failure !== undefined) {
                  ctx.logger.warn(`[jet-hub] astudio 凭据回填写入凭据库失败已清理占位账号：${failure}`)
                }
                return
              }
              try {
                await pool.updateAccount(id, {
                  nickname: astudioAccountNickname(credential, id),
                  expiresAt: undefined,
                  refreshable: isAstudioRefreshable(credential),
                })
              } catch (error) {
                ctx.logger.warn(`[jet-hub] astudio 回填账号条目失败：${String(error)}`)
              }
            })
            .catch(async (error) => {
              pendingAstudioFlowState.delete(id)
              const failure = await failLogin(id, error)
              if (failure !== undefined) {
                ctx.logger.warn(`[jet-hub] astudio 本地 Carrier 登录流程异常终止：${failure}`)
              }
            })

          return { ok: true, value: { accountId: id, loginUrl: astudioStarted.loginUrl } }
        } else if (provider === CODELY_PROVIDER_ID) {
          // Codely（Unity 团结引擎）是**设备码轮询**登录（与 Qoder / Cline 同款：
          // 不开本地回调服务器，用户在浏览器完成 Unity 账号授权）。
          // 协议三步：initiate → poll（status 状态机）→ exchange，
          // 证据与字段名见 `src/codely-auth.ts` 的模块头（2026-10-19 实测/逆向）。
          //
          // ⚠️ 两步式（先返回 loginUrl 再后台轮询）理由与 codearts 同款：
          //    `window.open` 只在用户手势窗口内有效。loginUrl 用
          //    `verification_uri_complete`（带 user_code，用户免手输）。
          //
          // ⚠️ **本分支没有 XxxAuth 服务**（registry 里 codely `channel:false`、
          //    `JetHubAuths` 无键）：登录本身不依赖 auth 服务，直接调
          //    `startCodelyDeviceLogin` 纯函数，凭据也由它落盘（传完整 ref）。
          //    接线清单见 `provider-registry.ts` 里 codely 条目的注释。
          const started = await (async () => {
            try {
              return await startCodelyDeviceLogin({
                ref: credentialRef(refName),
                credentials: ctx.credentials,
              })
            } catch (error) {
              // initiate 本身就失败（网络不可达 / 服务端异常）：此时占位条目
              // **尚未登记**，直接报错即可，不留任何需要清理的中间态。
              // 文案点明 provider，排障者不用猜是哪一跳失败（与 codearts /
              // accio 分支的包装同款）。
              const reason = error instanceof Error ? error.message : String(error)
              throw new Error(`无法启动 Codely 登录（设备码授权请求失败）：${reason}`)
            }
          })()
          // 先登记启用的占位条目（无凭据），使前端 login.poll 能立即看到该账号；
          // 登录成功后再回填昵称等真实字段。
          await pool.addAccount({
            id,
            provider: CODELY_PROVIDER_ID,
            nickname: id,
            enabled: true,
            credentialRef: refName,
            refreshable: false,
            createdAt: Date.now(),
          })
          started.result.then(async (loginResult) => {
            await pool.updateAccount(id, {
              nickname: loginResult.nickname !== undefined && loginResult.nickname.length > 0
                ? loginResult.nickname
                : id,
              // ⚠️ access_token 的 JWT `exp`（见 decodeCodelyJwtExpMs）——
              //    缺省时**不写**（卡片如实显示「未知」，不编造过期时间）。
              ...(loginResult.expiresAt === undefined ? {} : { expiresAt: loginResult.expiresAt }),
              // ⚠️ `refreshable` 刻意恒 false：`account.refresh` 的分派查
              //    `authOf(auths, 'codely')`（`JetHubAuths` 的键），现在没有 ——
              //    置 true 会让续期按钮发出必然报「不支持续期」的请求。
              //    适配器接线、`JetHubAuths` 加键时一并改（见 registry 注释清单）。
            })
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] background codely login failed for ${id}: ${String(error)}`)
            // 登录失败：记终态原因（供 login.poll 报给前端）+ 移除占位条目，不留幽灵账号
            void failLogin(id, error)
          })
          return { ok: true, value: { accountId: id, loginUrl: started.loginUrl } }
        } else {
          return { ok: false, error: { code: 'bad-request', message: `unknown provider: ${provider}` } }
        }
      }

      case 'account.update': {
        const req = payload as RpcUpdateAccountRequest
        /**
         * ⚠️⚠️ **patch 必须白名单化**（2026-10-25 合并审计 P2 修法）。
         *
         * `RpcUpdateAccountRequest.patch` 在**类型**上只有
         * `nickname / enabled / expiresAt / refreshable` 四个键，但它是**无 schema
         * 校验的客户端载荷**：`{qoderProxy:'ftp://host:21'}` 会被
         * `AccountPool.updateAccount` 的 `{...entry, ...patch}` **原样展开进池**
         * ⇒ 绕过 `sanitizeAccounts` 的代理 scheme 闸 ⇒ 该账号此后取 fetcher 恒抛
         * 「代理地址无效」（实测：`AFTER-UPDATE qoderProxyFor = "ftp://host:21"`）。
         *
         * ⇒ 只放行那四个键。多余键**丢字段而不是丢请求**（删一个字段可逆，
         * 删一条账号不可逆），并留一条 warn 便于发现 UI 打错。
         */
        const allowed = ['nickname', 'enabled', 'expiresAt', 'refreshable'] as const
        const safePatch: Record<string, unknown> = {}
        for (const key of allowed) {
          const value = (req.patch as Record<string, unknown> | undefined)?.[key]
          if (value !== undefined) safePatch[key] = value
        }
        const dropped = Object.keys((req.patch ?? {}) as Record<string, unknown>)
          .filter((key) => !(allowed as readonly string[]).includes(key))
        if (dropped.length > 0) {
          ctx.logger.warn(
            `[jet-hub] account.update 收到不支持的字段，已忽略：${dropped.join(', ')}`
            + '（这类字段必须走各自专用端点，否则会绕过写入闸门）',
          )
        }
        await pool.updateAccount(req.accountId, safePatch as never)
        /**
         * ★★ **账号级开关也必须广播**（对抗审计 P1-2，真缺陷）。
         *
         * `provider.setEnabled` 那边有 `invalidateCatalogCache` + `broadcastCatalogChanged`
         * 两句，而账号级这条路径**什么都没有** —— 后果：
         *
         * ① 用户启用某家的**第一个**账号后，模型选择器**无限期缺席**
         *    （客户端的 `status=ready` 短路让它不再重查）；
         * ② 停用某家**最后一个**账号时，客户端那句承诺
         *    「取消则只停用账号，模型保持现状」（`jet-hub/client/jet-hub.js`）
         *    变成**假话** —— 下次刷新模型全消失。
         *
         * ⚠️ 只广播、**不** `invalidateCatalogCache`：本层拿不到该账号的 provider
         * （`pool.updateAccount` 只按 id 找条目、不回传 provider），而给池加
         * `providerOfAccount()` 会引入 `account-pool → model-catalog` 的新依赖方向
         * （目前池不 import 它）。目录重拉仍由 `hasEnabledLoggedInAccount` 门控
         * 在下次 `listModels` 时重算驱动；**若该 provider 的目录被「空结果」缓存过，
         * 要等 20 分钟 TTL** —— 这一格如实登记为未修。
         */
        if (safePatch.enabled !== undefined) broadcastCatalogChanged(ctx)
        return { ok: true, value: undefined }
      }

      case 'account.delete': {
        const req = payload as RpcDeleteAccountRequest
        const pendingFlow = pendingAstudioFlowState.get(req.accountId)
        if (pendingFlow !== undefined) {
          pendingAstudioFlowState.delete(req.accountId)
          void pendingFlow.close().catch(() => {})
        }
        const qwClose = qwenworkBrowserFlows.get(req.accountId)
        if (qwClose !== undefined) {
          qwenworkBrowserFlows.delete(req.accountId)
          try {
            qwClose()
          } catch {
            // close 仅中止本地轮询，抛错不阻断删号。
          }
        }
        // 千问办公删号墓碑：先打墓碑并清凭据，防止删号后迟到刷新/登录写回复活。
        const qwTarget = pool.findAccount(req.accountId)
        if (qwTarget !== undefined && (qwTarget.provider === QWENWORK.id || qwTarget.provider === QWENWORKINTL.id)) {
          const sharedRef = pool.listAccountsByProvider(qwTarget.provider)
            .some((a) => a.id !== qwTarget.id && a.credentialRef === qwTarget.credentialRef)
          if (!sharedRef) {
            const qwAuth = qwTarget.provider === QWENWORK.id ? auths.qwenwork : auths.qwenworkintl
            if (qwAuth !== undefined) await qwAuth.invalidateRef(qwTarget.credentialRef).catch(() => undefined)
          }
        }
        await pool.removeAccount(req.accountId)
        // 删号回收：清掉 qwenwork / qwenworkintl 适配器按 accountId 缓存的 token/broker/目录条目。
        for (const provider of [QWENWORK.id, QWENWORKINTL.id]) {
          const adapter = modelAdapters !== undefined && Object.hasOwn(modelAdapters, provider)
            ? modelAdapters[provider]
            : undefined
          try {
            adapter?.evictAccount?.(req.accountId)
          } catch { /* 回收失败不阻断删号 */ }
        }
        return { ok: true, value: undefined }
      }

      // 拖拽排序：重写该 provider 账号在池中的顺序。
      // 该顺序是自动选号与限流换号的候选优先级，因此不是纯 UI 操作。
      /**
       * 「轮换起点」读取（用户 2026-11-10 需求）。
       *
       * 返回该 provider 的**全部**账号，每个带 `eligible`（当前能否作为起点）与
       * `reason`（不能的原因）。客户端按 `eligible` 决定是否 `disabled`，
       * 并把原因写进选项后缀 —— **不弹 toast**（原生 `disabled` 项点不动、拿不到事件）。
       *
       * ## `position` 的口径
       *
       * = **策略排序后的位次**（1-based），**不是**数组下标。
       * 用户看到「账号 3」就对应「起点 = 策略第 3 位」，与旋转的实际起点一致。
       *
       * ⚠️ **全部账号统一连续编号**（含不可用的）：不跳号，避免用户误以为「账号 3 不存在」。
       *
       * ## `eligible` 的三条判据（与选号层逐字一致）
       *
       * 1. `enabled === false` ⇒ `disabled`
       * 2. 封禁标记存在 ⇒ `policy-blocked`
       * 3. 锁定永久积分 且 `expiring === 0` ⇒ `no-expiring`
       * 4. 该模型限流未到期 ⇒ `rate-limited`
       *
       * ⚠️ 第 3 条需要**余额**（只有 buddy 系有余额概念）。本端点**不查余额**
       *（那会变成每次打开面板都打一轮上游）⇒ 对无余额概念的渠道恒为可用；
       * 对余额分档渠道，用**面板已有的 `credits.balances` 读数**在**客户端**判 ——
       * 见 `usage-badge.js` 的 `eligibleOf()`。服务端只回 `enabled` / 封禁 / 限流三条。
       */
      case 'account.getRotation': {
        const req = payload as { provider?: unknown, sessionId?: unknown, modelId?: unknown }
        if (typeof req.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        if (typeof req.sessionId !== 'string' || req.sessionId.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'sessionId 必填（本功能只在会话内可用）' } }
        }
        const modelId = typeof req.modelId === 'string' && req.modelId.length > 0 ? req.modelId : undefined
        const all = await pool.listAllAccounts()
        /**
         * ⚠️ **只返回启用账号**（用户 2026-11-10 要求）。
         *
         * 积分窗口只显示启用账号（`usage.badge` 用 `enabledIds` 过滤），
         * 若下拉框含停用的 ⇒ 两边集合不同 ⇒ **位次错位、无法对照**。
         * ⇒ 两边同口径：只数启用账号。
         */
        const mine = all.filter((a) => a.provider === req.provider && a.enabled !== false)
        /**
         * ⚠️⚠️ **这里曾堆了三段互相矛盾的 JSDoc，已重写为下面这一段**（2026-11-27）。
         *
         * ⚠️ 是「重写」不是「合并成一个块」—— 上面 `mine` 那段 JSDoc 仍在（它讲的是
         * 「两边同口径只数启用账号」，与本段无关），本段替换的是**原先堆在这里的三段**。
         *
         * | 段 | 曾声称 | 实际 |
         * |---|---|---|
         * | 1 | 「子代理的账号记在 `pinnedAccountId` 里，用 pin 的 id 当起点」| ❌ 该机制已删 |
         * | 2 | 「三级优先级：`userPickedAccountId` > `pinnedAccountId` > `preferredRotationFor`」| ❌ 前两级已删 |
         * | 3 | 「统一存在 `preferredRotation`」| ◐ **仅「有档位的付费腿」成立**（见下）|
         *
         * ⚠️ **第 3 段那句话也是过度概括**（2026-11-27 正向审计实测）：真正落到
         * `preferredRotation` 的**只有「有档位的付费腿」**。其余三处各有去路 ——
         *
         * | 情形 | 实际存哪 |
         * |---|---|
         * | 无档位 provider | `setSubagentStartPosition`（**生产零读者**）|
         * | codearts / officeace | **逐请求现算**，不落盘 |
         * | buddy 免费腿 | **不落盘**（`:774`）|
         *
         * ⇒ 引用这句话时要带这个限定，别当成「所有 provider 都统一了」。
         *
         * 前两段是 `ff7cf8f9`（「子代理起点统一为 preferredRotation —— 净删 1422 行」）
         * **之前**的形态。`AccountPool` 上已无 `pinSubagentAccount` /
         * `setUserPickedAccount`（`subagent-dead-residuals.spec.ts` 有守卫盯着）。
         *
         * ⇒ 三段叠罗汉正是「同一语义多套说法」的温床：读代码的人无法判断哪份可信。
         *   **过时注释比没有注释更糟。**
         */
        /**
         * ★★★ **子代理起点只读 `preferredRotation` 一处**（2026-11-25 重构后）。
         *
         * ## 用户原话
         *
         * > 「我想知道，可以做到在打开子代理对话页面时，下面积分胶囊可以做到：
         * >   子代理被拉起时是哪个帐号拉起的，积分胶囊就显示哪个帐号吗？
         * >   ……我想要子代理对话页面，达到跟主代理对话页面一样的效果，
         * >   从页面就能看出这个对话是跟哪个帐号在进行的」
         *
         * ## 实现
         *
         * 子代理的起点（含「用户手选」）**统一存在 `preferredRotation`** ——
         * 与主代理**同一个地方** ⇒ 读它一处即可，没有第二级、第三级。
         */
        const selectedId = pool.preferredRotationFor(req.provider, req.sessionId) ?? null
        /**
         * ⚠️ **`selectedPosition` 是客户端要用的那个**（下拉框 value = 位次）。
         *
         * 为什么同时保留 `selected`（accountId）：
         * - `stale` 判据需要它（判断账号是否还在池里）；
         * - 老客户端可能有依赖（本 PR 内就改了，但保留成本极低）。
         *
         * ⚠️ 位次从 `mine`（已过滤停用、已按池序）现算 —— 与下拉框同口径。
         */
        const selectedPosition = selectedId === null
          ? null
          : (() => {
            const index = mine.findIndex((a) => a.id === selectedId)
            return index < 0 ? null : index + 1
          })()
        /**
         * 锁定永久积分：`true` 时「只剩永久积分」的账号不能作为起点
         * （与 `buddyBalanceTier(..., {allowPermanent:false})` 返回 `none` 等价）。
         */
        const locked = pool.permanentLocked(req.provider) === true
        /**
         * ⚠️⚠️ **账号显示名必须补全**（用户 2026-11-16 报障：
         * 「华为云帐号显示问题，之前已经修复过在 jet hub 的设置页面显示问题了，
         *  但是忘记在积分选择界面也同步修复了」）。
         *
         * ## 原缺陷
         *
         * 本端点此前直接 `nickname: a.nickname` 下发账号池里的原始昵称，
         * 而 codearts 账号池里存的 `nickname` **就是池 id**（本机实测 9 个账号
         * 全是 `codearts-b3076aa8` 这种形态）⇒ 下拉框显示「位次 4 · codearts-679b1dfe」。
         *
         * ## 修法：与 `account.list`（设置页）走**同一条**补全链路
         *
         * `enrichAccountIdentity()` 是设置页用的那个函数，codearts 分支
         * （`enrichCodeartsIdentity`）从 refresh_token 内嵌的 `user_profile`
         * base64 里解出真实 IAM 用户名（`src/codearts-identity.ts`，**纯本地解析、
         * 不发网络**）。
         *
         * ⚠️ **两处必须共用同一个函数**：本仓反复记录过「同一语义两处实现必然漂移」。
         * 设置页已经用它，这里若自己写一份解名字逻辑，将来 codearts 凭据形态一变
         * 就会只有一边坏。
         *
         * ⚠️ 性能：与 `account.list` 完全同量级（每个账号一次
         * `credentials.resolve` + 一次 base64 解析），且本端点本来就是
         * 「打开面板读一次」的轻量查询 —— 设置页能接受，这里也能。
         *
         * ⚠️ 补全只改 `nickname` / `accountName`，**不动 `id`**：
         * 下拉框的 `value` 是位次（见客户端 `accountOptionLabel`），
         * 而 `selected` 仍按 `id` 比对，故补全不影响选中态。
         */
        const enriched = await enrichAccountIdentity(mine, req.provider)
        /**
         * ★★★ **当前模型的显示名**（2026-11-24 用户要求）。
         *
         * ## 用户原话
         *
         * > 「模型名字要跟主代理的模型列表一模一样，
         * >   也就是跟档次窗口模型下拉框的一模一样呀」
         *
         * ## 缺陷
         *
         * 会话快照里只有 `model`（**id**，如 `hy4flash-free`），而档次窗口
         * 下拉框显示的是 `name`（如 `Hy4 flash · x0.00→免费 FREE`）。
         * ⇒ 胶囊直接显示 id 时，**同一个模型出现两个名字**（用户已实测发现）。
         *
         * ## 为什么放本端点
         *
         * 胶囊组件**拿不到 `rpcCall`**（props 只有 `readRotation` /
         * `writeRotation` / `resolveDirectory` 等注入项）⇒ 无法自己调
         * `credits.window.models`。而本端点**已经**收到 `modelId`
         * （客户端传的 `currentModel`）⇒ 顺手回 `modelName` 最省。
         *
         * ⚠️ 取宿主目录的 `name`（与 `credits.window.models` **同一个取数路径**
         *   `ctx.llm.listModels`），**不自己拼**（id + 倍率）—— 拼法必然漂移。
         *
         * ⚠️ 目录里没有该模型 / 目录未就绪 ⇒ 省略该键 ⇒ 客户端回落显示 id
         *   （至少有信息，不空白）。
         */
        let modelDisplayName: string | undefined
        if (modelId !== undefined && ctx.llm !== undefined) {
          try {
            const list = await ctx.llm.listModels(req.provider)
            const hit = list.find((m) => m.id === modelId)
            const name = typeof hit?.name === 'string' ? hit.name.trim() : ''
            if (name.length > 0) modelDisplayName = name
          } catch {
            /* 目录读不到 ⇒ 省略（客户端回落显示 id） */
          }
        }
        /**
         * ★ **选中账号的显示名**（2026-11-24 用户要求「方案 B」）。
         *
         * ## 用户原话
         *
         * > 「我想要子代理对话页面，达到跟主代理对话页面一样的效果，
         * >   从页面就能看出这个对话是跟哪个帐号在进行的」
         *
         * 用户在同一次对话里选了 **B 方案**：胶囊显示 `位次 3 · 陈水广`
         * 而不是只显示 `位次 3`。
         *
         * ## 为什么由服务端下发
         *
         * 客户端只拿到 `selected`（accountId），而**账号显示名需要补全**
         *（codearts 的池内 `nickname` 就是池 id、qoder 系要读网页会话等）——
         * 补全链路 `enrichAccountIdentity()` 在服务端。
         *
         * ⚠️ 客户端**不要**自己从 `accounts` 数组里 find：
         * 那个数组里的 `nickname` 也已补全，能 find 到 —— 但
         * 「选中项的名字」是**一个独立事实**，由服务端一次给出，
         * 免得客户端在两处各写一遍 find（本仓红线：同一语义两处实现必然漂移）。
         *
         * ⚠️ 取不到（账号已被删/停用）⇒ `undefined`（省略该键）⇒
         * 客户端回落成只显示「位次 N」，与改动前逐字相同。
         */
        /**
         * ⚠️⚠️ **只在子代理会话下发账号名**（2026-11-24 用户第二次定案）。
         *
         * ## 用户原话
         *
         * > 「主对话会面不需要显示帐号名，只要原来的位次就行，跟子代理对话页面不同」
         *
         * ## 为什么两个页面要区别对待
         *
         * | 页面 | 用户关心什么 | 显示 |
         * |---|---|---|
         * | **主代理** | 「我选的起点生效了吗」| `位次 2` —— 只反映**用户的选择** |
         * | **子代理** | 「这个子代理在用哪个号」| `位次 2 · 177****4916` |
         *
         * ⚠️ 主代理页面显示账号名反而有害：那里的位次是**用户自己选的**，
         * 加个名字会让人以为「系统给我换了个号」，而实际上位次就是全部信息。
         *
         * ## 判据：`subagentAssign !== undefined`
         *
         * 分配表**只登记子代理**（主代理永不登记）——
         * 这与 `credential-resolver.ts` 里选号用的判据**完全同源**，
         * 不另写一套（本仓红线：同一语义不得两套判据）。
         *
         * ⚠️ 子代理也可能**暂时没有分配记录**（首轮还没登记完）
         * ⇒ 那时也不下发名字 ⇒ 显示 `位次 N`
         *（但子代理首轮通常 `selectedPosition` 也是 `null` ⇒ 显示「默认」）。
         */
        /**
         * ⚠️ **判据直接查分配表**（2026-11-25 重构后 `subagentAssign` 变量已删）。
         *
         * 分配表**只登记子代理** ⇒ 查得到就是子代理。
         * 主代理没有记录 ⇒ `undefined` ⇒ 不下发账号名（只显示位次）。
         */
        const isSubagentSessionForBadge =
          pool.subagentAssignmentOf?.(req.provider, req.sessionId) !== undefined
        const selectedAccountName = selectedId === null || !isSubagentSessionForBadge
          ? undefined
          : (() => {
            const hit = enriched.find((a) => a.id === selectedId)
            const name = typeof hit?.nickname === 'string' ? hit.nickname.trim() : ''
            return name.length === 0 ? undefined : name
          })()
        return {
          ok: true,
          value: {
            selected: selectedId,
            selectedPosition,
            ...(modelDisplayName === undefined ? {} : { modelName: modelDisplayName }),
            ...(selectedAccountName === undefined ? {} : { selectedAccountName }),
            locked,
            /**
             * ★ **起点选定时的档位快照**（S6，2026-11-20）。
             *
             * `null` = 没有快照（老数据 / 未设置）⇒ 客户端/服务端都回落 S5。
             * 客户端用它判断「是否该提示用户重选一次以启用新规则」
             *（旧快照缺失时，S6 对这条起点不生效）。
             */
            tierAtSelection: pool.rotationStartTierFor(req.provider, req.sessionId) ?? null,
            /** 选中的账号已不在**启用**列表里（被删/被停用）⇒ 客户端显示「已失效」。 */
            stale: selectedId !== null && selectedPosition === null,
            accounts: enriched.map((a, i) => {
              // ⚠️ 逐模型限流：与 `AccountPool.candidateAccounts` 第四个 filter 同判据
              //（`resetAt` 为 0 或已过期都算不受限）。`modelId` 缺省时不判。
              const resetAt = modelId === undefined ? undefined : a.modelRateLimits?.[modelId]
              const rateLimited = typeof resetAt === 'number' && resetAt !== 0 && Date.now() < resetAt
              return {
                id: a.id,
                nickname: a.nickname,
                /**
                 * 账号位次（1-based）。
                 *
                 * ## ⚠️ 口径：**账号池数组序列**，不是「策略排序后的位次」
                 *
                 * 余额分档渠道（buddy 系 / trae / qoder …）在实际选号时会**按积分档位
                 * 重排**（临期在前），故本字段与「策略位次」可能不同：
                 *
                 * ```
                 * 数组序： 1.账号A  2.账号B(仅永久)  3.账号C(临期)
                 * 策略序： 1.账号A  2.账号C          3.账号B
                 * ```
                 *
                 * ⇒ 用户看到「账号 2」选中的是**账号 B 本身**（功能正确），
                 *   但 B 在策略序里可能是第 3 位。
                 *
                 * ## 为什么不改成「策略位次」
                 *
                 * 那需要**查一遍余额**（可能触网、还要 60s 缓存），而本端点是
                 * 「打开面板就读」的轻量查询。为了一个纯展示的序号打一轮上游
                 * 不划算；且「账号 N」在用户心智里首先对应**面板上第 N 张卡片**
                 *（那正是数组序），改了反而更困惑。
                 *
                 * ⚠️ **只数启用账号**（mine 已过滤停用的）⇒ 与积分窗口同口径。
                 * ⚠️ 本字段是「**位次**」（默认顺序的第 N 位），不是账号标识：
                 *    改轮换起点会让**显示顺序**变，但位次**永远按默认顺序**算、不变。
                 */
                position: i + 1,
                enabled: a.enabled !== false,
                policyBlocked: isPolicyBlockedAccount(a),
                rateLimited,
              }
            }),
          },
        }
      }

      /**
       * 「轮换起点」写入；`accountId: null` = 恢复默认起点。
       *
       * ⚠️ 回传**落盘后重读的值**（不做乐观更新，与 `gateway.setEnabled` 同取向）。
       */
      case 'account.setRotation': {
        const req = payload as {
          provider?: unknown
          sessionId?: unknown
          position?: unknown
          tierAtSelection?: unknown
        }
        if (typeof req.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        if (typeof req.sessionId !== 'string' || req.sessionId.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'sessionId 必填' } }
        }
        /**
         * ⚠️ **`position: null` = 恢复默认**；其余必须是正整数（1-based 位次）。
         *
         * ⚠️ 这里收**位次**而不是 `accountId`（用户 2026-11-10 要求「跟随位次」）：
         *    用户选「第 1 位」后去管理界面拖拽，回来仍是「第 1 位」= 新的那个号。
         *    代价是插入/删除账号会让位次指向别的号（已确认接受）。
         */
        if (req.position !== null
          && (typeof req.position !== 'number' || !Number.isInteger(req.position) || req.position < 1)) {
          return { ok: false, error: { code: 'bad-request', message: 'position 必须是正整数或 null' } }
        }
        /**
         * ★ **档位快照**（S6，2026-11-20）：**缺省合法**（老客户端不传 ⇒ 回落 S5），
         * 但**传了就必须是合法枚举**。
         *
         * ⚠️ 非法值一律 `bad-request`，**不静默丢弃**：静默丢弃会让用户以为
         * 「新规则已生效」（他确实重选了起点），实际走的还是 S5 老语义
         * —— 症状是「我重选了起点，还是先烧自己的短期」，且零报错、无从排查。
         * ⇒ 宁可拒绝这次写入，让用户看到明确错误。
         */
        const rawTier = req.tierAtSelection
        if (rawTier !== undefined && rawTier !== null && !isRotationStartTier(rawTier)) {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: `tierAtSelection 必须是 ${ROTATION_START_TIERS.join(' / ')} 之一或省略（收到 ${JSON.stringify(rawTier)}）`,
            },
          }
        }
        const tierAtSelection = isRotationStartTier(rawTier) ? rawTier : undefined
        /**
         * ⚠️ **写入前校验位次在范围内**：否则用户会得到一个「选了永远不生效」的设置
         *（`preferredRotationFor` 越界回落默认，全程零提示）。
         */
        if (typeof req.position === 'number') {
          const all = await pool.listAllAccounts()
          const enabledCount = all.filter((a) => a.provider === req.provider && a.enabled !== false).length
          if (req.position > enabledCount) {
            return {
              ok: false,
              error: { code: 'bad-request', message: `position ${req.position} 超出范围（共 ${enabledCount} 个启用账号）` },
            }
          }
        }
        try {
          await pool.setPreferredRotation(
            req.provider,
            req.sessionId,
            typeof req.position === 'number' ? req.position : null,
            tierAtSelection,
          )
          /**
           * ⚠️⚠️ **这里原来有一整段「必须额外写 `userPickedAccountId`」的 JSDoc，
           * 已删除**（2026-11-27）。
           *
           * ## 为什么删
           *
           * 它描述的是 `ff7cf8f9`（「子代理起点统一为 preferredRotation —— 净删 1422 行」）
           * **之前**的三级优先级：
           *
           * ```
           * userPickedAccountId > pinnedAccountId > slot 现算
           * ```
           *
           * 而重构之后：
           *
           * - `AccountPool` 上**没有** `setUserPickedAccount` / `pinSubagentAccount`；
           * - 用户手选**直接写 `preferredRotation`**（就是上面那个 `setPreferredRotation`）；
           * - ⇒ 那段「必须额外写 `userPickedAccountId`」的论证**指向一个不存在的动作**。
           *
           * ## 为什么必须删（不是「留着无害」）
           *
           * 紧邻的那段注释（**不写行号** —— 它会随改动漂移，写死反而变成新的债）写着正确的话：
           *
           * > 「子代理的起点（含「用户手选」）现在**统一存在这里** ——
           * >   与主代理同一个地方 ⇒ 不再有 `userPickedAccountId` 这一级」
           *
           * ⇒ 两段**自相矛盾**的注释挨在一起。这正是本仓反复记录的
           *   「同一语义两套说法」的温床：读代码的人无法判断哪份是对的。
           *   **过时注释比没有注释更糟。**
           */
        } catch (error) {
          return {
            ok: false,
            error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) },
          }
        }
        /**
         * ⚠️ **返回值直接读 `preferredRotationFor`**（2026-11-25 重构）。
         *
         * 子代理的起点（含「用户手选」）现在**统一存在这里** ——
         * 与主代理同一个地方 ⇒ 不再有 `userPickedAccountId` 这一级
         * ⇒ 回传的 `selected` 就是**实际生效**的那个号。
         */
        return {
          ok: true,
          value: {
            selected: pool.preferredRotationFor(req.provider, req.sessionId) ?? null,
            /** ⚠️ 回传落盘后的档位（客户端据此确认新规则已生效）。 */
            tierAtSelection: pool.rotationStartTierFor(req.provider, req.sessionId) ?? null,
          },
        }
      }

      case 'account.reorder': {
        const req = payload as RpcReorderAccountsRequest
        if (typeof req.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        if (!Array.isArray(req.orderedIds) || req.orderedIds.some(id => typeof id !== 'string')) {
          return { ok: false, error: { code: 'bad-request', message: 'orderedIds 必须是字符串数组' } }
        }
        try {
          await pool.reorderAccounts(req.provider, req.orderedIds)
        } catch (error) {
          // 集合不一致（前端列表过期）是可预期的并发情况，回可读错误让用户
          // 刷新重试，而不是抛成 jet-hub/handler-failed 那种「未知故障」。
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        return { ok: true, value: undefined }
      }

      case 'account.refresh': {
        const req = payload as RpcRefreshAccountRequest
        try {
          const accounts = await pool.listAllAccounts()
          const entry = accounts.find((a) => a.id === req.accountId)
          if (!entry) throw new Error(`Account ${req.accountId} not found`)

          // 按 **entry.provider** 查 `auths` 命名对象分派，并调用**按凭据 ref 的**
          // 续期入口 —— 三处都是修复既有缺陷的关键：
          //
          // 1. 原实现只处理 codearts / buddy，`workbuddy` 会落到 else 抛
          //    `Unknown provider` —— 即 `account.refresh` 端点**对 WorkBuddy 完全不可用**；
          // 2. 原实现调的是 `service.refresh()`，它读写的是该 provider 的
          //    **默认单凭据 ref**（如 BUDDY_ACCESS_TOKEN），而要刷的是池内条目的
          //    BUDDY_ACCOUNT_XXX —— 于是「刷这个账号」实际刷的是另一个凭据，
          //    结果要么报错要么静默改了错的对象。
          // 3. ⚠️ **分派必须传 `pool` + `entry.id`**（issue !IKIRTT）：
          //    续期成功后要把新的 `expiresAt` 写回账号池，UI 才不再显示
          //    「已过期」。早先只有 raccoon 分支传了，其余七个分支漏传，
          //    凭据续好了、界面纹丝不动，用户没有任何自救手段。
          //
          // ⚠⚠ **本端点没有面板入口**（issue IKJOZA 取证）：账号卡片上并没有
          // 「刷新」按钮（按钮是 测试/重测/重置/停用/代理/指纹/删除），
          // 调用方是仓库外的脚本/手工 RPC。下面三处历史注释曾把它写成
          // 「账号卡片的刷新按钮」——那是失实的，会把排障的人引到不存在的 UI。
          //
          // ⚠️ 2026-10-08 改（Task 2）：原先这里是一个 13 个 case 的 switch，
          // 而**每个分支体都是同一行调用**（`auth.refreshAccountCredential(
          // entry.credentialRef, pool, entry.id)`），只有实例名不同 —— 纯粹重复，
          // 且历史上漏接过 `workbuddy`（它对 `account.refresh` 一直报
          // `Unknown provider`）。分支越多，漏接概率越高。
          //
          // ⚠️ **查 `auths` 形参，不查全局注册表**（`provider-runtime.ts`）：
          //    `auths` 是 Task 9 引入的命名对象，其**键就是 provider id**
          //    （含 `qodercn`，注意不是变量名 `qoderCn`）。用形参而非全局 Map
          //    的三个好处：① 测试仍可**直接传桩**控制分派（零全局可变状态）；
          //    ② 不会与「真跑 apply()」的测试互相污染；③ 闭包捕获的是**本次注册
          //    的那批实例**，语义上更紧。全局注册表留给**真正跨模块**的消费点
          //    （Task 5 的 aggregate-expiry、Task 8 的 account-probe）。
          const auth = authOf(auths, entry.provider)
          if (auth === undefined) {
            // ⚠️ 文案必须保持**可读且指明原因**，不要退化成泛化的 unsupported：
            //    opencode 是「该产品没有续期概念」（凭据是静态 API key），
            //    而未知 id 是「没注册」。两者都要让排查者看懂。
            throw new Error(
              descriptorOf(entry.provider) === undefined
                ? `Unknown provider: ${entry.provider}`
                : `Provider ${entry.provider} 不支持续期（它的凭据不是可续期类型）`,
            )
          }
          await auth.refreshAccountCredential(entry.credentialRef, pool, entry.id)
          return { ok: true, value: { success: true } }
        } catch (error) {
          /**
           * ⚠⚠ **失败必须回 `ok: false`**，不得包成 `ok:true + value.success:false`
           * （Gitee issue IKJOZA，真实缺陷）。
           *
           * ## 原来的行为与代价
           * 本分支的 catch 曾把异常包进**成功**响应
           * （`{ok:true, value:{success:false, error}}`）。而客户端的
           * `unwrapRpcResult`（`plugin-src/management-rpc.mjs`）只判 `ok === true`
           * 就返回 `value` —— 于是**只判 `ok` 的调用方会把续期失败读成成功**。
           * 实测代价：报告方一个工具首版只判 `ok`，18 个「✅」里 **17 个实为失败**，
           * 真实原因是 `codearts 400 STS5.1806 invalid refresh token:
           * 'the refresh token has been used'` / `minimax refresh_token 已失效` /
           * `raccoon 登录态已过期`。
           *
           * ## 为什么这里不能学那四处「catch 仍回 ok:true」
           * 本文件确有四处 catch 后仍 `ok:true`，它们**都有额外的判别字段**，
           * 调用方不判它就会误读，本端点没有 —— 逐条对照：
           *
           * | 位置 | 形态 | 为何安全 |
           * |---|---|---|
           * | `login.poll` | `{done:false}`（进行中）／`{done:true, success:false, error}`（终态失败） | 有 `done` + `success` 两个判别字段，前端两者都判（2026-10-14 按 issue IKLI7J 补齐终态腿） |
           * | `login.submitSms` | `{done:false, error}` | 验证码输错可重试；⚠️ 随包客户端**从不调用**它（备用路径，`plugin-src/` 零命中），故它的失败文案可见性**未被真实使用验证** |
           * | `credits.permanentLock` | 广播失败仍 `ok:true` | 广播失败不影响已落盘 |
           * | `credits.claimAll` | 单号失败进 `results[]` | 「单个失败不中断整体」是设计语义 |
           *
           * 本分支只有 `success` 一个布尔：**失败是业务终态，不是可自愈的中间态**，
           * 与上述四者不同类。
           *
           * ## 为什么 `ok:false` 不会打破仓库内任何调用方
           * `account.refresh` **全仓库零调用方**：面板 `plugin-src/client/jet-hub.js`
           * 的 42 处 `rpcCall(` 里没有它（账号卡片的按钮是 测试/重测/重置/停用/代理/
           * 指纹/删除，**没有「刷新」**）；另两处 `rpcCall(变量)` 的实参经追溯只有
           * `opencode.*` 四个方法。它从来就是给仓库外脚本/手工 RPC 用的端点。
           * ⇒ 这是**对外部调用方的破坏性契约变更**：原先误判的调用方会从「静默错」
           * 变成 `unwrapRpcResult` 抛错，属预期的「提前炸」。成功路径仍是
           * `ok:true + value.success:true`，未变。
           *
           * ⚠⚠ **复现这条取证不要用 `git log -S "rpcCall('account.refresh'"`**：
           * 本注释自身引用了该字面量，`-S` 会**自匹配修复提交本身**（返回 `68fb567`），
           * 那正是 `AGENTS.md` 明令禁止的「注释与实测脱节」。在 `origin/master`
           * （修复前）上该命令零命中，这本身是它曾有效的证据。稳定写法是只搜
           * **不含注释**的客户端源码：
           * `Select-String -Path plugin-src\client\*.js -Pattern "rpcCall\('account\."`
           * （应零命中；`account.refreshable` 是另一个字段名，不是端点）。
           *
           * 回归用例在 `tests/unit/lobsterai-rpc-dispatch.spec.ts` 的
           * 「issue IKJOZA」段（锁死「失败不得是 ok:true」+「失败必须带原因」）。
           */
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
      }

      case 'login.poll': {
        const req = payload as RpcPollLoginRequest
        /**
         * ⚠️⚠️ **终态失败必须先于一切「进度」判据被检查**（Gitee issue IKLI7J）。
         *
         * 失败侧各 provider 都会删掉占位条目，而 `if (!entry)` 原先与
         * 「账号尚未登记（用户还没授权完）」**同形** ⇒ 前端只能干等到 5 分钟上限。
         *
         * 放在 `listAllAccounts()` **之前**是刻意的：`failLogin` 是「先同步写记录、
         * 再异步删条目」，落在「记录已写、条目还在」的窗口里也必须能报出终态。
         * 正常路径不会误命中 —— 占位条目在 `account.create` 返回**之前**就已登记
         *（十几处分支逐一核对过，含 accio 由 `startLogin` 自己登记），故「条目在」
         * 期间不会有本账号 id 的失败记录。
         */
        const failure = loginFailureOf(req.accountId)
        if (failure !== undefined) {
          return {
            ok: true,
            value: { done: true, success: false, error: failure } satisfies RpcPollLoginResponse,
          }
        }
        /**
         * ⚠️ 两件事必须排在 `!entry` 早退**之前**（2026-11-02 二审 C🟡-2）：
         * ① 判重合并会让占位条目消失（`removeAccount`），但那是**成功**；
         * ② 后台任务在途时条目理应还在，但万一有人先删了卡，也要继续等而不是报完。
         * 原先 `!entry` 在最前面 ⇒ 「秒过」场景下前端每拍都回 `done:false`，
         * 一路转圈到 5 分钟上限，而账号其实已经建好。
         */
        const accounts = await pool.listAllAccounts()
        const entry = accounts.find((a) => a.id === req.accountId)
        if (!entry) {
          /**
           * ⚠️ 条目**已经不在了**时才看这两条（2026-11-02 二审 C🟡-2 的修法位置很重要）：
           * 不能把「在途」判据提到 `entry` 之前 —— 条目还在时**凭据是否落库**才是
           * 更可靠的终态信号（既有用例正是靠它判 `done:true`：`account.create`
           * 返回后任务往往还没跑完，此时 `inFlight.has(id)` 仍为真）。
           */
          const merged = takeFreshLoginMergedRedirect(req.accountId)
          if (merged !== undefined) {
            // 判重合并 ⇒ 成功（凭据已写进 `merged.targetId`），但 id 已经不是本次这个。
            // ⚠️ 不再这里另记一次 `loginMergedRedirect.delete`：`takeFreshLoginMergedRedirect`
            //    已经把过期项删掉并返回了未过期项（四审自查：原写法是多余的重复删除）。
            return { ok: true, value: { done: true, success: true } }
          }
          // 还在途 ⇒ 继续等（别让前端以为「什么都没发生」而提前收工）。
          if (magicrewBrowserLoginInFlight.has(req.accountId)) {
            return { ok: true, value: { done: false } }
          }
          return { ok: true, value: { done: false } }
        }
        // 检查凭据是否已实际写入（占位条目没有凭据）。
        //
        // ⚠ **不能只判「resolve 出了非空字符串」**（审查发现）：占位条目被
        //   `credentials.set` 写入过一段**残缺 JSON** 时（例如只有 `zcode_jwt`、
        //   没有 `device_mid`），`resolve` 照样返回字符串，UI 就会弹「账号已添加」
        //   而实际上该账号一发请求就 `凭据无效`。这里对 zcode 追加**形状校验**。
        const ref = credentialRef(entry.credentialRef)
        const resolved = await ctx.credentials.resolve(ref)
        if (!resolved) {
          /**
           * OfficeAce 的占位条目走**凭据缺失即未完成**：这里代为轮询云侧 code。
           * 用户授权完成后云侧立即返回 `code` → 换 token → 凭据落盘 → `done`。
           *
           * ⚠️ `code` 是**秒级时效** —— 轮询到必须**立刻** `completeLogin`
           *（内部一次性完成 token 交换 + modelInfo + 落盘），不能延后。
           */
          if (entry.provider === OFFICEACE.id) {
            const pending = pendingOfficeAceState.get(req.accountId)
            if (pending !== undefined) {
              /**
               * ⚠️⚠️ **每次轮询都把 `at` 刷新成「最近一次活动时刻」**（P4 修法，见
               * `isAbandonedOfficeAceLogin` 的注释）。这一行是「在途」与「已中止」
               * 的**唯一区分来源**：客户端每 1 秒摸一次 ⇒ 只要登录在被轮询，
               * 收口的 TTL 判据就永远放行；用户关掉页面后 `at` 停止刷新，TTL 照常生效。
               *
               * ⚠️ 必须写在**取到 `pending` 之后、任何 await 之前**的同步段里，
               *    否则单飞复用那条返回（下面 `shared !== undefined`）会跳过它。
               */
              pending.at = Date.now()
              /**
               * ⚠️ **单飞**：客户端 `setInterval` 没有 in-flight 闸门，而一次交换含多次
               * 网络往返（通常 > 1 秒）⇒ 两拍重叠几乎必然。同一个 `code` 只能换一次，
               * 让后一拍**复用**前一拍的 promise，而不是各自去换、后失败者把成功者删掉。
               */
              const shared = officeAceExchangeInFlight.get(req.accountId)
              if (shared !== undefined) return { ok: true, value: await shared }
              const task = exchangeOfficeAceLogin(req.accountId, entry, pending)
              officeAceExchangeInFlight.set(req.accountId, task)
              void (async () => {
                try {
                  await task
                } catch {
                  // 不该发生：`exchangeOfficeAceLogin` 自身吞掉全部异常并返回 value。
                  // 这里仍要兜住，否则一次未捕获拒绝会连带跳过后面那行 `delete`。
                }
                officeAceExchangeInFlight.delete(req.accountId)
              })()
              return { ok: true, value: await task }
            }
          }
          if (entry.provider === ASTUDIO.id) {
            const pending = pendingAstudioScanState.get(req.accountId)
            if (pending !== undefined) {
              const shared = astudioExchangeInFlight.get(req.accountId)
              if (shared !== undefined) return { ok: true, value: await shared }
              const task = exchangeAstudioScanLogin(req.accountId, entry, pending)
              astudioExchangeInFlight.set(req.accountId, task)
              void (async () => {
                try {
                  await task
                } catch {
                }
                astudioExchangeInFlight.delete(req.accountId)
              })()
              return { ok: true, value: await task }
            }
          }
          /**
           * ⚠️⚠️ **超级麦吉网页版登录：把「等用户」交给后台任务**（`mode: 'browser'`）。
           *
           * ## 为什么这一格是「占位条目在、凭据还没有」的**正常形态**
           *
           * 其余十几家走到这里意味着「拿不到凭据 ⇒ 还没授权完」，而本家是**真的**
           * 在等一个可见浏览器窗口里的用户操作（分钟级）。⇒ 不能像别家那样干等，
           * 必须去 `await` `account.create` 里起的那一轮任务（**单飞**：
           * 客户端 1 秒一拍、`setInterval` 没有 in-flight 闸门，两拍重叠若各起一轮
           * 就会抢同一个账号 —— 与 OfficeAce 的 `officeAceExchangeInFlight` 同因）。
           *
           * ⚠️ 任务结束后**它自己会从表里删掉**（`account.create` 那段 `finally`）；
           * 这里 `return await task` 拿到的是已经算好的三态，不会再起第二次。
           *
           * ⚠️ 顺序：本格必须在「凭据缺失 ⇒ 直接 `{done:false}`」那行**之前**判，
           * 否则它永远轮不到（占位条目按定义就没有凭据）。
           */
          // ⚠️ 两站共用同一张在途表（键是 `accountId`，两站 id 前缀不同不会撞）。
          if (
            entry.provider === 'magicrew'
            || entry.provider === 'magicrewintl'
            // ⚠️ MonkeyCode 两站共用同一张在途表（键是 `accountId`，两站 id 前缀
            //    不同不会撞）。漏了这两站 ⇒ 「登录中点刷新」会落到下面的
            //    `{done:false}`，而真正在跑的那一轮已经成功 —— 用户看到的是
            //    「转圈到 5 分钟超时」，卡却已经建好了（IKLI7J 同款形态）。
            || entry.provider === MONKEYCODE.id
            || entry.provider === MONKEYCODE_INTL.id
            // ⚠️ 百智云的 `account.create { mode:'browser' }` 也进这张表
            //    （`baizhi.startSession` 用的是 `baizhiSessionInFlight`，另一张）。
            || entry.provider === BAIZHI.id
            // ⚠️ QuWork 的 `account.create { mode:'browser' }` 同样进这张表。
            || entry.provider === QURWORK.id
            // ⚠️ DevEco Code 的 `account.create { mode:'browser' }` 同样进这张表
            //    （两步式 OAuth：登录中点刷新要能 await 到后台那一轮的三态，
            //    否则会落到下面的「凭据缺失 ⇒ 直接 done:false」而转圈到 5 分钟）。
            || entry.provider === DEVECO.id
          ) {
            const shared = magicrewBrowserLoginInFlight.get(req.accountId)
            if (shared !== undefined) return { ok: true, value: await shared }
            /**
             * ⚠️ 表里没有这一轮（宿主重启过 / 兜底轮询到了别人的 id）⇒ 回
             * `{done:false}` 交给客户端自己的 5 分钟表收口，**不要**在这里猜成功或失败：
             * 猜成功会把一张没有凭据的卡片报成「已添加」，猜失败会删掉一张可能
             * 正在登录的卡（`magicrewBrowserLoginInFlight` 只在**成功或失败落定后**
             * 才删自己，故走到这里一定意味着没有在途任务）。
             *
             * ⚠️ 但**不能**无限挂着：占位条目由 `account.list` 的
             * `sweepAbandonedMagicrewBrowserLogins` 按 TTL 收口。
             */
            return { ok: true, value: { done: false } }
          }
          /**
           * 豆包（`mode: 'cookie'`）：导入是一次同步完成的，**不存在**「占位条目
           * 在、凭据还没到」的在途形态。走到这里说明那张占位卡是异常残留
           * （宿主重启 / 导入中断）⇒ 回 `{done:false}` 让客户端自己的 5 分钟表
           * 收口，判据保持"不猜成功也不猜失败"。
           */
          if (entry.provider === 'doubao') {
            return { ok: true, value: { done: false } }
          }
          return { ok: true, value: { done: false } }
        }
        if (entry.provider === ZCODE.id) {
          let parsed: unknown
          try {
            parsed = JSON.parse(resolved.value)
          } catch {
            return { ok: true, value: { done: false } }
          }
          if (!isUsableZcodeCredential(parsed)) return { ok: true, value: { done: false } }
        }
        return { ok: true, value: { done: true, success: true } }
      }

      /**
       * 手动提交 OAuth 回调地址（**远程访问 DSH 时的唯一登录出路**）。
       *
       * ## 为什么必须由宿主代跑
       *
       * 回调式 provider 都把浏览器重定向到 `http://127.0.0.1:<port>/<各自的回调路径>`
       * 这个回环地址**只在运行 DSH 的那台机器上有效**。
       *
       * ⚠️ **各家路径互不相同**（PR #8 审计 P2-1 实测，别照抄任何一家）：
       * codearts `/oauth/callback`（`src/oauth.ts` 的 `REDIRECT_PATH`，**只有它用这个常量**）、
       * gemini `/oauth-callback`（`src/gemini-oauth.ts` 的 `GEMINI_CALLBACK_PATH`，
       * 且 host 是 `localhost` 而非 `127.0.0.1`）、
       * lobsterai 与 accio `/auth/callback`、autoclaw 国际版 `/auth/callback-zai`、
       * trae `/authorize`。
       *
       * 用户经外网（反向代理 / 端口转发 / 远程桌面）访问 DSH 时，浏览器在**用户本机**，
       * `127.0.0.1` 指向用户自己的电脑 ⇒ 回调打到一台没有监听端口的机器上，浏览器报
       * 「拒绝连接」，宿主永远收不到 `code` ⇒ 前端只能干等到 5 分钟上限后报「登录超时」。
       * **这是网络拓扑问题，不是任何 provider 的协议缺陷。**
       *
       * ## 修法：宿主代替用户去访问那条地址
       *
       * 宿主就在那台机器上，回调服务器正在 `127.0.0.1:<port>` 上监听。于是各 provider 的
       * `createServer` 处理器**一行都不用改** —— 它们本来就在等这个请求：
       *
       * - `code` 分支（codearts / gemini / trae / lobsterai / accio …）→ 换 token
       * - `secret` 分支（codearts 旧流程回退）→ 轮询 ticket
       * - `token` / `fingerprint` 分支（`startCallbackServer` 的老流程）→ 直接落凭据
       *
       * 换 token、写凭据、`login.poll` 报 `done` 的既有链路**原样复用**，
       * 这也是本端点刻意做成「一次 HTTP GET」而不是「按 provider 各写一遍」的原因。
       *
       * ⚠️ **但「不存在第二份清单」是假话**（PR #8 审计 P2-2）：客户端
       * `plugin-src/client/jet-hub.js` 的 `PROVIDERS_WITH_LOOPBACK_CALLBACK` **就是**
       * 第二份，而且它是「粘贴框对某家是否可见」的唯一开关 —— 新增回环渠道时
       * **两处都要加**，漏客户端那处功能从产品静默消失（宿主端点还在、但没人能调到）。
       * 宿主侧这一半不需要按 provider 登记（这正是本端点复用的价值）。
       *
       * ## ⚠️ 本端点成功 ≠ 登录成功
       *
       * 返回的 `status` 只是**回调服务器回给宿主的 HTTP 状态码**。真正的成功判据仍是
       * `login.poll` 报 `{done:true, success:true}`：`code` 换 token 是异步的，
       * 宿主这一侧只负责把请求送达。客户端**必须**继续轮询，不得据 `status` 收尾。
       */
      case 'login.submitCallback': {
        /**
         * 把回调服务器的状态码翻成**可操作**的文案（见下方 `response.status >= 400`）。
         */
        const describeCallbackRejection = (status: number, path: string): string => {
          if (status === 404) {
            return '本地回调服务返回 404：这条地址的路径不是本次登录的回调路径，'
              + '请确认粘贴的是浏览器地址栏里的完整回调地址。'
          }
          if (status === 400) {
            return '本地回调服务拒绝了这条地址（400）：`state` 与本次登录不匹配，'
              + '多半是**过期**的回调地址。请重新点「+ 新建账号」，'
              + '拿到新的授权页后尽快完成授权并粘贴回调地址。'
          }
          if (status >= 500) {
            return `本地回调服务接收了回调，但换取凭据失败（${status}）：`
              + '请查看宿主日志里的上游错误，或重新点「+ 新建账号」再试一次。'
          }
          return `本地回调服务拒绝了这次请求（${status}，路径 ${path}）：`
            + '请确认粘贴的是本次登录的回调地址。'
        }
        const req = payload as RpcLoginSubmitCallbackRequest
        const raw = typeof req.url === 'string' ? req.url.trim() : ''
        if (raw.length === 0) {
          return {
            ok: false,
            error: { code: 'bad-request', message: '回调地址为空，请把浏览器地址栏里的完整地址粘贴进来' },
          }
        }
        /**
         * ⚠️ **长度上限**（PR #8 对抗审计 P3-①）：真实回调地址 < 2 KB，而不设限时
         * 一条 1 MB 的「地址」会被原样发成本机请求行 —— 既是资源消耗，也让日志被刷屏。
         * 上限给足余量（4 KB），正常地址不可能触到。
         */
        if (raw.length > 4096) {
          return {
            ok: false,
            error: { code: 'bad-request', message: `回调地址过长（${raw.length} 字符），请只粘贴浏览器地址栏里的那一行。` },
          }
        }
        let target: URL
        try {
          target = new URL(raw)
        } catch {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: '回调地址不是合法 URL（应形如 http://127.0.0.1:端口/oauth/callback?code=…）',
            },
          }
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          return {
            ok: false,
            error: { code: 'bad-request', message: `回调地址协议不支持：${target.protocol}` },
          }
        }
        /**
         * ⚠️ **拒绝带用户名/口令的地址**（PR #8 对抗审计 P3-②）。
         *
         * `http://user:pw@127.0.0.1:1/x` 的 `hostname` 确实是回环，故旧闸放行 ——
         * 然后 `fetch` 会把它变成 `Authorization: Basic …` 发到本机**任意端口**。
         * 虽然 Node 的 `fetch` 自己也会拒绝（`Request cannot be constructed from a
         * URL that includes credentials`），但那条报错对用户毫无意义；这里先给出
         * 可读原因，且**不**依赖运行时的隐式拒绝（换实现即失效）。
         */
        if (target.username !== '' || target.password !== '') {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: '回调地址里不应带用户名/口令（`user:pass@`）。请粘贴浏览器地址栏里那条完整地址。',
            },
          }
        }
        /**
         * ⚠️ **只接受回环地址**，这是本端点的安全边界（它不是通用 HTTP 代理）。
         *
         * 不加这道闸，任何能调 RPC 的客户端都能让宿主向**任意内网/本机端口**发 GET
         * —— 一个 SSRF 入口，且宿主的网络位置往往比浏览器更靠内。
         *
         * ⚠️ 逐字列出回环写法（含 IPv6 方括号形态）：`URL.hostname` 对
         * `http://[::1]:1/` 返回 `[::1]`（**带方括号**）—— 实测 Node 26 对
         * `[0:0:0:0:0:0:0:1]` 也归一成 `[::1]`，故**只写带方括号那一支**；
         * 裸 `'::1'` 永远不可能匹配（PR #8 对抗审计 M30 实测死代码，已删）。
         * ⚠️ 这里**不**做「认不出来就放行」——认不出来一律拒（fail-closed）。
         * 该判据已被 28 条敌对输入实测（子域伪装 / `@` 混淆 / 反斜杠 / `0.0.0.0` /
         * `[::]` / 八进制 / 十进制 / 十六进制 / 尾点 / `%00` / 换行），零越权。
         */
        const callbackHost = target.hostname.toLowerCase()
        const isLoopback = callbackHost === '127.0.0.1'
          || callbackHost === 'localhost'
          || callbackHost === '[::1]'
        if (!isLoopback) {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: `只接受本机回调地址（127.0.0.1 / localhost），收到的是 ${callbackHost}。`
                + '请粘贴**授权完成后浏览器地址栏**里那条地址，不要粘贴授权页本身的地址。',
            },
          }
        }
        try {
          /**
           * ⚠️ `redirect: 'manual'`：回调服务器在 `secret` 分支会回 307 跳转到
           * portal 结果页（`buildPortalLoginResultUrl`）。那个跳转对宿主毫无意义
           *（目标是外网页面），跟随它只会多一次出站请求，还可能把状态码变成 200
           * 从而**掩盖真实结果**。
           */
          const response = await fetch(target, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(15_000),
          })
          /**
           * ⚠️ **响应体必须丢弃并 cancel**（PR #8 对抗审计 P3-⑦）：本端点只关心
           * 状态码，回调服务器那两张 HTML 结果卡片（成功 / 失败）对宿主毫无用处；
           * 不读也不 cancel 会让连接挂在 keep-alive 池里等超时。
           */
          await response.body?.cancel()
          /**
           * ⚠️⚠️ **非 2xx/3xx 必须走失败分支**（PR #8 对抗审计 P2-1，2026-11-13
           * 实测 301/302/307/400/401/403/409/410/429/500/502/503）。
           *
           * 旧写法只把 `404` 当失败、其余一律 `ok: true`，而那恰恰是**真实失败**的
           * 形态：`400` = `state` 与本次登录不匹配（`src/gemini-oauth.ts:499-503`、
           * `src/lobsterai-oauth.ts:264-267`、`src/accio-auth.ts:502-517`）、
           * `500` = 换凭据失败（`src/lobsterai-oauth.ts:284`）。
           *
           * 后果链（实测）：客户端 `await rpcCall(...)` **不读返回值**、且刻意不释放
           * `busy`（终态由 `login.poll` 收口）⇒ 失败被包成成功 ⇒ 输入框永久停在
           * 「提交中…」⇒ 5 分钟后报「登录超时或未完成」= **错误归因**（真因是
           * `state` 不匹配，重贴正确地址立刻能成），并把用户推去白烧一轮授权。
           * ⇒ 与 issue IKJOZA「RPC 的 catch 不得把失败包成 ok:true」同型，必须修。
           *
           * `ok:false` 会在客户端抛错、走到输入框的**行内**错误（不走
           * `setError` + `setPhase('error')`），界面与轮询都不受影响。
           */
          if (response.status >= 400) {
            return {
              ok: false,
              error: {
                /**
                 * ⚠️ **`404` 保持 `bad-request`**（既有契约：路径贴错属于**入参**
                 * 问题，客户端据此把错误显示在输入框旁）；其余状态码是「回调服务器
                 * 有监听但拒绝/失败」，用独立码 `jet-hub/callback-rejected` 便于排障
                 * 时一眼区分「地址根本不存在」与「地址存在但这轮已过期」。
                 */
                code: response.status === 404 ? 'bad-request' : 'jet-hub/callback-rejected',
                message: describeCallbackRejection(response.status, target.pathname),
              },
            }
          }
          const value: RpcLoginSubmitCallbackResponse = { status: response.status }
          return { ok: true, value }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          /**
           * 最常见的三种失败必须给出**可操作**的区分提示 —— 否则用户只会看到一句
           * `fetch failed`，无法判断是超时、贴错、还是贴了一条旧地址：
           *
           * 1. `ECONNREFUSED` —— 该端口没有监听。九成是**本次登录已超时**
           *    （回调服务器随流程结束而 `close()`），需重新点「+ 新建账号」。
           * 2. `TimeoutError` —— 端口有监听但 15 秒没响应，通常是把别的本机服务
           *    端口贴进来了。
           * 3. 其它 —— 原样透出，便于排障。
           */
          const code = error && typeof error === 'object' && 'cause' in error
            ? (error.cause as { code?: unknown } | undefined)?.code
            : undefined
          const refused = code === 'ECONNREFUSED' || /ECONNREFUSED/.test(message)
          const timedOut = (error instanceof Error && error.name === 'TimeoutError')
            || /aborted|timeout/i.test(message)
          /**
           * ⚠️ `bad port` / 端口越界（PR #8 对抗审计 P3-⑤）：`fetch` 对
           * 「禁止访问的端口」（如 `:1`）抛 `TypeError: fetch failed`，`cause.message`
           * 是 `bad port`、`cause.code` 是 `undefined` ⇒ 旧代码落到「其它」分支，
           * 给用户一句 `fetch failed`，无法判断是贴错了端口还是地址不完整。
           */
          const causeMessage = error && typeof error === 'object' && 'cause' in error
            ? String((error.cause as { message?: unknown } | undefined)?.message ?? '')
            : ''
          const badPort = /bad port|invalid port|ERR_SOCKET_BAD_PORT/i.test(message)
            || /bad port|invalid port|ERR_SOCKET_BAD_PORT/i.test(causeMessage)
          let hint: string
          if (badPort) {
            hint = '这条地址的端口号不可用（Node 禁止访问该端口，或端口越界）：'
              + '请确认粘贴的是本次登录回调地址里的端口（授权页一般会显示）。'
          } else if (refused) {
            hint = '该端口上没有服务在监听：多半是本次登录已超时结束。'
              + '请重新点「+ 新建账号」，拿到新的授权页后尽快完成授权并粘贴回调地址。'
          } else if (timedOut) {
            hint = '本地回调服务 15 秒内没有响应：请确认粘贴的是本次登录的回调地址'
              + '（不是其它本机服务的地址）。'
          } else {
            hint = `请确认回调地址完整、且本次登录窗口仍然有效（${message}）。`
          }
          return {
            ok: false,
            error: { code: 'jet-hub/callback-unreachable', message: hint },
          }
        }
      }

      /**
       * 下发短信验证码（**仅 Loomy，备用登录路径**）。
       *
       * ⚠️ 主路径是**微信扫码**（`account.create` 返回本地弹窗页）。
       * 本端点与 `login.submitSms` 保留为**可独立调用的备用路径** ——
       * 不依赖 `account.create` 的中间态（早期版本从内存表取手机号，
       * 改微信登录后那张表不再被填充，会退化成坏死的死代码）。
       *
       * 手机号由**本端点自己接收**，故可脱离 `account.create` 单独使用。
       */
      case 'login.sendSms': {
        const req = payload as RpcSendSmsRequest
        if (req.provider !== LOOMY.id && req.provider !== AUTOCLAW.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
        }
        const phone = typeof req.phone === 'string' ? req.phone.trim() : ''
        if (!/^1[3-9]\d{9}$/.test(phone)) {
          return { ok: false, error: { code: 'bad-request', message: '需要 11 位有效手机号（phone）' } }
        }
        if (req.provider === AUTOCLAW.id) {
          const sendRes = await autoclaw.sendVerificationCode(phone, req.accountId)
          if (!sendRes.ok) {
            return { ok: false, error: { code: 'send-failed', message: sendRes.error ?? '验证码发送失败' } }
          }
          pendingSmsMsgid.set(req.accountId, { phone, msgid: 'autoclaw-sms' })
          return { ok: true, value: { msgid: 'autoclaw-sms' } satisfies RpcSendSmsResponse }
        }
        const msgid = await loomy.sendSmsCode(phone)
        // 暂存在内存，供 submitSms 取用（一次性中间态，不写凭据存储）。
        pendingSmsMsgid.set(req.accountId, { phone, msgid })
        return { ok: true, value: { msgid } satisfies RpcSendSmsResponse }
      }

      /**
       * 提交短信验证码完成登录（**仅 Loomy，备用登录路径**）。
       *
       * 成功后：写凭据 → 回填账号昵称/有效期 → 清理中间态。
       */
      case 'login.submitSms': {
        const req = payload as RpcSubmitSmsRequest
        if (req.provider !== LOOMY.id && req.provider !== AUTOCLAW.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
        }
        const pending = pendingSmsMsgid.get(req.accountId)
        if (pending === undefined || pending.msgid.length === 0) {
          return {
            ok: true,
            value: { done: false, error: '请先发送验证码' } satisfies RpcSubmitSmsResponse,
          }
        }
        const account = pool.findAccount(req.accountId)
        if (account === undefined) {
          return {
            ok: true,
            value: { done: false, error: '账号不存在（可能已被删除）' } satisfies RpcSubmitSmsResponse,
          }
        }
        if (req.provider === AUTOCLAW.id) {
          try {
            const loginRes = await autoclaw.loginWithCode(pending.phone, req.code, account.credentialRef, req.accountId)
            if (!loginRes.ok || !loginRes.credential) {
              return {
                ok: true,
                value: { done: false, error: loginRes.error ?? 'AutoClaw 验证码登录失败' } satisfies RpcSubmitSmsResponse,
              }
            }
            const cred = loginRes.credential
            const nickname = autoclawDisplayNickname(cred, req.accountId)

            // ⚠️⚠️ **同账号去重**（2026-10-19 真机报障：同一手机号出现 3 次、
            //    积分被重复累加 62416）。
            //
            //    根因：AutoClaw 的 `access_token` 是 JWT，**每次登录/续期都轮换**
            //    ⇒ 拿它当身份判据时，同一账号每续一次就被当成新账号。
            //    而 `user_id` 是稳定值（JWT payload 里，与 `/userapi/v1/user-profile`
            //    同源），故以它为判据。
            //
            //    ⚠️ 用 `findAccountIdByIdentityField` 而不是 `findAccountIdByCredential`：
            //    后者写死「codearts 用 access_key_id、其余用 access_token」
            //    （见 account-pool 的方法注释），对 autoclaw 恒回空串。
            //    ⚠️ 它**刻意不看 `enabled`**：停用的同账号条目同样占位置，
            //    重复添加它仍是重复。
            //    ⚠️ 判据缺失（老凭据没 `user_id`）时 `identity` 为空 ⇒ 该方法直接
            //    返回 `''`，**不猜**，退化成「不去重」而不是误删。
            const identity = cred.user_id === undefined ? '' : String(cred.user_id).trim()
            const duplicateId = identity === ''
              ? ''
              : await pool.findAccountIdByIdentityField(AUTOCLAW.id, 'user_id', identity, req.accountId)
            if (duplicateId !== '' && duplicateId !== req.accountId) {
              /**
               * ⚠️⚠️ **必须真删占位条目，并把新凭据交给已存在的那条**
               * （2026-10-20 审计 P1，实测真缺陷）。
               *
               * 原实现只 `return` 一句错误文案，**什么都没改**，而
               * `loginWithCode` 早已把这次的新凭据写进 `req.accountId` 的 ref
               *（`autoclaw-auth.ts` 的 `credentials.set`）。实测后果：
               *
               * ```
               * 条目数 = 2
               *   autoclaw-old  187****9406            ref = AUTOCLAW_ACCOUNT_OLD  ← 旧凭据（可能已轮换）
               *   autoclaw-new  AutoClaw (登录中...)    ref = AUTOCLAW_ACCOUNT_NEW  ← 有效凭据
               * ```
               *
               * ⇒ 面板上留一条**「AutoClaw (登录中...)」幽灵条目**，而它持有着
               *   唯一有效的凭据；老条目反而拿着可能已失效的 token。用户看到
               *   「登录失败」+ 一个永远转圈的卡片，且**再登一次又是同样结果**
               *   （占位条目越堆越多）。
               *
               * 定稿做法（与注释原本声称的语义一致）：
               * 1. 把本次的新凭据写到**已存在那条**的 ref 上（它的 token 才是最新的）；
               * 2. 删掉本次新建的占位条目（`removeAccount` 会一并清掉它那份凭据）；
               * 3. 返回可读错误，让用户知道「已经加过了，不用重复添加」。
               */
              try {
                const existing = pool.listAccountsByProvider(AUTOCLAW.id)
                  .find((entry) => entry.id === duplicateId)
                if (existing !== undefined) {
                  await ctx.credentials.set(
                    credentialRef(existing.credentialRef),
                    JSON.stringify(cred),
                  )
                  await pool.updateAccount(existing.id, {
                    nickname: autoclawDisplayNickname(cred, existing.id),
                    expiresAt: cred.expires_at,
                    refreshable: isAutoclawRefreshable(cred),
                  })
                }
              } catch (error) {
                ctx.logger?.warn?.(
                  `[autoclaw] 并入已存在条目 ${duplicateId} 失败（不影响本次提示）：`
                  + (error instanceof Error ? error.message : String(error)),
                )
              }
              // 删占位条目（连带清掉它那份重复凭据）；失败只记 warn。
              await pool.removeAccount(req.accountId).catch((error: unknown) => {
                ctx.logger?.warn?.(
                  `[autoclaw] 清理重复占位条目 ${req.accountId} 失败：${String(error)}`,
                )
              })
              pendingSmsMsgid.delete(req.accountId)
              ctx.logger?.warn?.(
                `[autoclaw] 该账号已存在（user_id=${identity}，条目 ${duplicateId}）`
                + `—— 本次登录已并入原条目并清理占位条目 ${req.accountId}`,
              )
              return {
                ok: true,
                value: {
                  done: false,
                  error: `该 AutoClaw 账号（user_id=${identity}）已在账号列表中，无需重复添加`,
                } satisfies RpcSubmitSmsResponse,
              }
            }

            await pool.updateAccount(req.accountId, {
              nickname,
              expiresAt: cred.expires_at,
              refreshable: isAutoclawRefreshable(cred),
            })
            pendingSmsMsgid.delete(req.accountId)
            return { ok: true, value: { done: true } satisfies RpcSubmitSmsResponse }
          } catch (error) {
            return {
              ok: true,
              value: {
                done: false,
                error: error instanceof Error ? error.message : String(error),
              } satisfies RpcSubmitSmsResponse,
            }
          }
        }
        try {
          const result = await loomy.loginWithSmsCode(pending.phone, req.code, pending.msgid, {
            refName: account.credentialRef,
          })
          const credential = JSON.parse(result.access) as LoomyCredential
          await pool.updateAccount(req.accountId, {
            // Loomy 无昵称接口，用手机号尾号让多账号可区分（比 `loomy-xxxx` 有用）。
            nickname: credential.phone.length >= 4
              ? `Loomy ${credential.phone.slice(-4)}`
              : req.accountId,
            expiresAt: result.expires > 0 ? result.expires : undefined,
            // ⚠️ 恒 false：Loomy 无续期端点。
            refreshable: false,
          })
          pendingSmsMsgid.delete(req.accountId)
          return { ok: true, value: { done: true } satisfies RpcSubmitSmsResponse }
        } catch (error) {
          // ⚠️ 登录失败**不删除占位条目**：用户可能只是验证码输错，
          // 保留条目让他能重试（`login.sendSms` 会重新发码）。
          return {
            ok: true,
            value: {
              done: false,
              error: error instanceof Error ? error.message : String(error),
            } satisfies RpcSubmitSmsResponse,
          }
        }
      }

      /**
       * 查询新手任务 / 一次性奖励状态（**Loomy** 的新手任务、**raccoon** 的登录奖励，只读）。
       *
       * ⚠️ 只读：**不得**在此触发任何 `complete`/`claim`（面板挂载时会调用它）。
       *
       * ⚠️ **2026-10-08 改（Task 4）：两段 `if (req.provider === X.id)` 收敛成查表**
       *   —— 分支体里**没有一行协议逻辑**（协议早已封装在 `loomy-onboarding.ts` 与
       *   `raccoon-credits.ts` 内）。表在 `src/provider-onboarding.ts`，
       *   各家实现逐字搬迁、**一行未改**（含 raccoon 那条「映射成 Loomy 那套任务
       *   形状的一项」的语义）。
       *
       * ⚠️ 判据从「provider 属于 {loomy, raccoon}」改为「**该家是否提供
       *   `onboarding.status`**」：那张手抄的 `!== LOOMY.id && !== RACCOON.id`
       *   与能力表是**两份可漂移的东西**（新增一家要同时改两处，漏一处就静默
       *   失效）。表由 `auths` 现造，与 `credits.*` 同法。
       */
      case 'onboarding.status': {
        const req = payload as RpcOnboardingStatusRequest
        const impl = onboardingOf(onboarding, req.provider)
        // ⚠️ 未登记 / 无该能力的 provider 回**可读的** bad-request（兜底契约）。
        if (impl?.status === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
        }
        const account = pool.findAccount(req.accountId)
        if (account === undefined) {
          return { ok: false, error: { code: 'bad-request', message: '账号不存在' } }
        }
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (!resolved) {
          return { ok: false, error: { code: 'bad-request', message: '凭据未配置' } }
        }
        // ⚠️ 凭据解析在**守卫之后**、在 try 之外，与旧实现逐字一致：
        //    这里只有**一个**账号（不是批量循环），故失败应如实冒泡成端点错误，
        //    不该被吞成某个账号的 failed。
        const credential = JSON.parse(resolved.value) as unknown
        const value = await impl.status(credential, callContext)
        return { ok: true, value: value satisfies RpcOnboardingStatusResponse }
      }

      /**
       * 「锁定永久积分」开关（读 / 写，**provider 维度**）。
       *
       * **用户需求**：锁定后选号只允许消耗**会近期作废**的积分，永久积分不参与 ——
       * 只剩永久积分的账号在锁定期间等同于不可用（「锁定后没有临时积分后找
       * 可用账号就是没有可用账号」）。解锁后恢复「没临时积分就用永久积分」。
       *
       * 三个 provider 都有这件事，但「什么算永久积分」不同（Loomy 看服务端的每日
       * 池字段；两个 buddy 看资源包扣费截止距今是否满 15 天，判据见
       * `buddy-balance-rank.ts`）。**语义相同、判据不同**，故共用一个端点与一张
       * 持久化表，而不是各加一条 case —— 平行分支越多，漏接概率越高。
       *
       * ⚠️ 开关是 **provider 级**（不分账号），持久化在
       * `$DSH_HOME/jet-hub/permanent-locks.json` 的 `locks` 表里（**不放 state.json**：
        * 那份文档同机多 profile 共享，另一条工作区的旧版本整体重写它时不会带上
        * 自己不认识的键 —— 理由见 `src/permanent-lock-store.ts` 文件头）
       * （`loomyPermanentLocked` 是同一值的兼容副本，见 `jet-hub-store.ts`）。
       *
       * ⚠️ `locked` 省略时**只读**（供面板初始化），给出布尔值才写入。
       */
      case 'credits.permanentLock':
      /**
       * Loomy 的历史端点名 —— 与上面**同一实现**，只是 provider 固定为 loomy
       * （老客户端 bundle 仍在调它，直接删会让 Loomy 面板的按钮静默失效）。
       */
      case 'loomy.permanentLock': {
        const req = payload as RpcPermanentLockRequest & RpcLoomyPermanentLockRequest
        // 老端点不认 provider 参数：即便载荷里带了也别照着执行。
        const provider = method === 'loomy.permanentLock'
          ? LOOMY.id
          : (typeof req.provider === 'string' ? req.provider.trim() : '')
        if (!PERMANENT_LOCK_PROVIDERS.has(provider)) {
          return {
            ok: false,
            error: { code: 'bad-request', message: `该 provider 不支持锁定永久积分：${provider || '(空)'}` },
          }
        }
        /**
         * 组装响应。
         *
         * ⚠️ **按到期时间分桶的 provider 必须回传当前生效的窗口天数**：窗口可被
         * `DSH_BUDDY_EXPIRING_WINDOW_DAYS` 覆盖，前端文案若继续写死 15 就会
         * 与真实判据不一致（用户看到「只烧 15 天内的」而实际按 31 天筛号）。
         *
         * ⚠️ 判据是「**是否按到期时间分桶**」，不是「是不是 buddy」：TRAE 与
         * LobsterAI 走同一套 `splitBuddyCreditsByExpiry`，同样受该窗口影响
         * （它们的余额面板早已用同一个窗口分「长期 / 临时」，见 `credits.balances`
         * 分支的注释），故必须一并回传。
         *
         * Loomy 没有窗口概念（服务端直接给两个命名池）→ 不带该字段。
         */
        // ⚠️ 2026-10-08 改：判据从四连 `||` 改为查 registry 的 `usesExpiryWindow`
        //   —— 判据**本身不变**（仍是「是否按到期时间分桶」，**不是**「是不是 buddy」：
        //   TRAE 与 LobsterAI 走同一套 `splitBuddyCreditsByExpiry`，同样受
        //   `DSH_BUDDY_EXPIRING_WINDOW_DAYS` 影响）。改的只是**取值来源**。
        //   ⚠️ loomy 刻意不在此列：它没有窗口概念（服务端直接给两个命名池）。
        const usesExpiryWindow = descriptorOf(provider)?.usesExpiryWindow === true
        const lockResponse = (): RpcPermanentLockResponse => ({
          provider,
          locked: pool.permanentLocked(provider),
          /**
           * ⚠️ 两个窗口**必须成对回传**：只给 `windowDays` 会让前端
           * `normalizeImminentDays(undefined)` 退化成「临期窗口 = 总窗口」
           * ⇒ 面板的「临期」段恒为 0、临时积分全落「短期」段。
           * 那是刻意的向后兼容，但**不能一半一半**（否则同一面板上
           * 「锁定文案写 15 天内」而分档段只有三段，用户会以为是缺陷）。
           */
          ...(usesExpiryWindow
            ? (() => {
              // ★ per-provider 窗口（2026-11-19）：走 resolveCreditWindow 唯一取值点。
              // ⚠️ 必须与选号路径同源，否则「面板说临期、选号当短期」。
              const w = resolveCreditWindow(provider, safeCreditWindowReader(pool))
              /**
               * ★★★ **两个积分阈值必须一起回传**（2026-11-27 上游审计 D2/D5）。
               *
               * ⚠️ 不回传的后果：客户端拿不到 ⇒ 回落 0 ⇒ **所有客户端档位判据
               *   都退化成「阈值关闭」** ⇒ 面板显示与实际选号分叉。
               * ⚠️ 与上面两个天数**必须成对**（同一条理由：只给一半会让
               *   前端一半按旧口径、一半按新口径）。
               */
              return {
                windowDays: w.windowDays,
                imminentDays: w.imminentDays,
                imminentFloor: w.imminentFloor,
                expiringFloor: w.expiringFloor,
              }
            })()
            : {}),
        })
        if (req.locked === undefined) {
          return { ok: true, value: lockResponse() }
        }
        if (typeof req.locked !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: 'locked 必须是布尔值' } }
        }
        await pool.setPermanentLocked(provider, req.locked)
        // ⚠️ 与 `model.setDisabled` 同理：本次写入会改变**选号结果**
        // （进而改变哪些账号会被使用），故广播一次让界面重新读取状态。
        // ⚠️ 走**唯一**的广播实现（`src/catalog-broadcast.ts`）：它自带
        // 「失败只记日志、不反噬已落盘的开关」与两级可选链 logger（审计指出
        // 此处曾是内联实现，`ctx.logger.warn` 在 logger 缺席时会抛、仅被 catch 吞）。
        broadcastCatalogChanged(ctx)
        return { ok: true, value: lockResponse() }
      }

      /**
       * 领取新手任务 / 一次性奖励（**Loomy** 的新手任务、**raccoon** 的登录奖励，一次性）。
       *
       * ⚠️ 这是**写**操作，且**每号只能领一次** —— 与 `credits.claimAll`
       *（每日签到）语义完全不同，故独立端点。
       *
       * ⚠️ **2026-10-08 改（Task 4）：两段 `if (req.provider === X.id)` 收敛成查表**
       *   —— 与 `onboarding.status` 同法（见那里的注释）。表在
       *   `src/provider-onboarding.ts`，含 raccoon 那条
       *   「**已领时 `earned` 报满分、不是 0**」的实测语义（真实报障：
       *   UI 显示「✅ 1 个此前已完成 / 累计已领 0 / 3000」自相矛盾）。
       */
      case 'onboarding.claim': {
        const req = payload as RpcOnboardingClaimRequest
        const impl = onboardingOf(onboarding, req.provider)
        if (impl?.claim === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
        }
        const account = pool.findAccount(req.accountId)
        if (account === undefined) {
          return { ok: false, error: { code: 'bad-request', message: '账号不存在' } }
        }
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (!resolved) {
          return { ok: false, error: { code: 'bad-request', message: '凭据未配置' } }
        }
        const credential = JSON.parse(resolved.value) as unknown
        let value: RpcOnboardingClaimResponse
        try {
          value = await impl.claim(credential, callContext)
        } catch (error) {
          // ⚠️ 实现侧用**上抛**表达「领取失败」（而不是返回一条
          //    「成功但没领到」的响应）—— 这里翻译成既有的可读 bad-request
          //    （`code: 'bad-request'` + 服务端原文）。
          //
          // ⚠️ **2026-10-08 更正（Task 4 复审 Finding 2）：本注释原先写「与旧实现
          //    逐字一致」，那是错的** —— 逐字一致只对 **raccoon** 成立（它的旧分支
          //    自己 catch 了 `outcome.kind === 'failed'` 并回 `bad-request`）；
          //    **loomy 的旧分支没有 try/catch**，`claimOnboardingTasks` 一抛错就
          //    冒到外层处理器，变成 `jet-hub/handler-failed`（「未知故障」，
          //    用户看不出是领取失败）。
          //
          // ⇒ 现在两家**统一** `bad-request`，即 loomy 的**错误码变了**
          //    （`jet-hub/handler-failed` → `bad-request`），这是一处 **G3 例外**
          //    （见 Task 4 报告 §5 的 G3-4），**方向是改善**：失败原因不再被
          //    降级成「未知故障」。用户可见影响为零 —— 客户端只渲染
          //    `error.message`，而 message 逐字未变（仍是服务端原文）。
          //    ⚠️ 故**不要**为了「零行为变更」把 loomy 改回上抛。
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        return { ok: true, value: value satisfies RpcOnboardingClaimResponse }
      }

      // ── 限流标记：重测（发真实请求验证）──
      // 标记只反映"上一次 429 时的快照"，服务端常在重置时间前提前放行。
      // 重测发一次最小对话请求：正常返回才清除标记，仍受限则保留并回报原因。
      case 'account.retest': {
        const req = payload as RpcRetestAccountRequest
        // 账号仅有 `policyBlockedAtMs`（如 raccoon [200109]）而没有模型冷却时，
        // 补测目录里**有该模型标记优先、否则前 3 个**模型；全部通过才清账号级封禁。
        const entry = pool.findAccount(req.accountId)
        const needPolicyProbe = entry !== undefined && needsPolicyFallbackProbe(entry)
        const blockedFallbackModels = needPolicyProbe
          ? (await fullCatalogIds(ctx, modelAdapters, entry.provider)).ids.slice(0, 3)
          : undefined
        const account = await retestAccount(pool, req.accountId, {
          ...blockedFallbackModels === undefined ? {} : { blockedFallbackModels },
        })
        return {
          ok: true,
          value: { accounts: [account], clearedCount: clearedRateLimitCount(account) },
        }
      }

      // 重测该 provider 下的全部账号。**包含已停用账号**——用户明确要求
      // 停用账号也能重测（停用只影响自动选择，不影响手动排查）。
      //
      // ⚠️ 账号级封禁（如 raccoon [200109]）没有 `modelRateLimits`，不注入目录模型
      //    时纯 policy 账号会被 `retestAccount` 直接短路（tested=0、永远清不掉封禁）。
      //    与 `account.retest` 同口径：每个 provider 只读一次目录、取前 3 个模型；
      //    没有纯 policy 账号时不读目录（不让普通重测白等目录 I/O）。
      case 'account.retestAll': {
        const req = payload as RpcRetestAllRequest
        const entries = pool.listAccountsByProvider(req.provider)
        const fallbackByProvider = new Map<string, readonly string[]>()
        for (const entry of entries) {
          if (!needsPolicyFallbackProbe(entry) || fallbackByProvider.has(entry.provider)) continue
          fallbackByProvider.set(
            entry.provider,
            (await fullCatalogIds(ctx, modelAdapters, entry.provider)).ids.slice(0, 3),
          )
        }
        const value = await retestAllAccounts(pool, req.provider, {
          ...(fallbackByProvider.size === 0
            ? {}
            : { blockedFallbackModels: (entry: { provider: string }) => fallbackByProvider.get(entry.provider) }),
        })
        return { ok: true, value }
      }

      // ── 限流标记：测试（**无条件**发一次真实请求）──
      //
      // ⚠️ 与 `account.retest` 的区别是**触发条件**，不是措辞：
      // `retestAccount` 只测那些已经有 `modelRateLimits` 标记的模型，没有标记时
      // 在 `modelIds.length === 0` 处提前返回、一次请求都不发。于是「这个账号
      // 到底还能不能用」在**没有历史 429** 时没有手动探活入口 —— 用户点「重测」
      // 看到瞬间返回，会以为按钮失灵（真实报障：「重测按钮你确认过会发请求吗，
      // 为什么响应这么快？」）。`account.test` 补齐的就是这个缺口。
      //
      // ⚠️ 它**不写任何存储**：不清标记、不写回新的重置时刻。测出「仍受限」只
      // 如实回报给用户看，不落盘 —— 落盘会把「一次手动探活」变成「改变选号
      // 状态」，那是重测的语义。
      case 'account.test': {
        const req = payload as RpcTestAccountRequest
        const accountId = req.accountId
        if (typeof accountId !== 'string' || accountId === '') {
          return { ok: false, error: { code: 'bad-request', message: '缺少 accountId' } }
        }
        const entry = pool.findAccount(accountId)
        if (entry === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `账号 ${accountId} 不存在` } }
        }

        // 模型推断：显式指定 > 已有的限流标记（用户最可能想看的就是它）> 全量目录第一个。
        // ⚠️ 只有前两者都拿不到时才去读目录 —— 若无条件先读它，一个「明明有标记可测」
        // 的账号会因为目录服务暂时不可用而被拒，属于自造的失败。
        //
        // ⚠️⚠️ **本调用点对目录是「尽力而为」，与两个关闭方向刻意不同**：
        // 它只要**一个** id 就能测，故远端读失败时**不拒绝**，用拿到的（适配器兜底表
        // 或空）照常继续。⚠️ 这与 `model.setAllDisabled` 的「必须完整 ⇒ 拒绝」是
        // **两种不同的完整度要求**，不是同一条判据的两个写法（实测：若这里也拒绝，
        // 「适配器有目录 + llm 临时故障」会从「能测」退化成 bad-request）。
        //
        // 目录也读不出来时如实报错，**不**猜一个模型名发出去（猜错会得到与账号
        // 无关的 404，把「账号不可用」和「模型名不对」两件事混成一条报错）。
        let modelId = pickTestModel(entry, [], req.modelId)
        if (modelId === '') {
          const catalog = await fullCatalogIds(ctx, modelAdapters, entry.provider)
          modelId = pickTestModel(entry, catalog.ids, req.modelId)
          // ⚠️ 一个 id 都挑不出来**且远端也读失败**时才报「无法确定」并带上原因；
          // 远端成功但目录为空 ⇒ 落到下面那句「没有可测试的模型」（两件事不同：
          // 前者是「读不到」，后者是「读到了但里面没有模型」）。
          if (modelId === '' && catalog.remoteError !== undefined) {
            return {
              ok: false,
              error: { code: 'bad-request', message: `无法确定要测试的模型：${catalog.remoteError}` },
            }
          }
        }
        if (modelId === '') {
          return {
            ok: false,
            error: { code: 'bad-request', message: `${entry.provider} 没有可测试的模型` },
          }
        }

        const value: RpcTestAccountResponse = await testAccount(pool, accountId, modelId)
        /**
         * ⚠️⚠️ **不要**在这里清任何标记 —— 包括账号级封禁标记（2026-11-01 对抗
         * 审计打穿了第一版「成功即清」的写法）。
         *
         * 原因不是「少一个便利」，而是**判据强度不够**：
         * - `testAccount` 只测**一个**模型（`pickTestModel` = 请求里的 modelId >
         *   `Object.keys(modelRateLimits)[0]`（**插入序最老的那个键**）> 目录第一个）；
         * - 客户端「测试」按钮**从不传 modelId**（`rpcCall('account.test', { accountId })`）；
         * - 而封禁与限流是两笔账：最老的键可能是历史 429 的模型，与被 11140 拦下的
         *   模型无关。实测（对抗审计 `zzatk3.spec.ts`）：`modelRateLimits = {glm-5.2:
         *   旧429, deepseek-v4.1-flash: 11140}` 时 `pickTestModel ⇒ glm-5.2`，那个
         *   模型换模型立刻 200 ⇒ `ok:true` ⇒ **整号封禁被洗白** ⇒ 池立刻选回它 ⇒
         *   下一发再 403（mark/clear 抖动，每次烧一发真实请求 + 2 次写盘）。
         *
         * 清除只留给**证据强度足够**的路径：`account.retest`（要求**所有**带标记的
         * 模型都实测通过）与 `account.reset`（用户显式「我确认它好了」，不做验证）。
         * 这与上面「它不写任何存储」的原有纪律一致 —— 第一版把它破例了，现撤销。
         */
        return { ok: true, value }
      }

      // ── 限流标记：重置（不发请求，直接清除）──
      case 'account.reset': {
        const req = payload as RpcResetAccountRequest
        const value = await resetAccount(pool, req.accountId)
        return { ok: true, value }
      }

      case 'account.resetAll': {
        const req = payload as RpcResetAllRequest
        const value = await resetAllAccounts(pool, req.provider)
        return { ok: true, value }
      }

      // ── 每日签到（积分领取）──
      // 查询某 provider 下全部启用账号的签到状态。
      //
      // ⚠️ **2026-10-08 改（Task 3）：7 段分支收敛成「有则真查、无则如实 null」**。
      //    原先 5 段（codearts / lobsterai / trae / cline / loomy）是**逐字同构**的
      //    「手工拼 `{accountId, nickname, status: null}`」，另 2 段（minimax /
      //    buddy 系）真查。现在判据统一为「该渠道有没有注册 `fetchStatus`」：
      //    - 未注册 ⇒ 共享分支如实回 null（与它们原先的行为**逐字等价**）；
      //    - 已注册 ⇒ 走 `collectCreditsStatus` 真查。
      //
      //    ⚠️ 那 5 家**不注册** `fetchStatus` 是**诚实**的，不是偷懒：它们确实
      //    没有与 `CheckinStatus` 同构的状态端点 —— 要么根本没有签到端点
      //    （cline），要么要走两步且字段语义不同（codearts / lobsterai），
      //    要么由 claim 流程自带幂等判据（trae / loomy）。臆造一份
      //    `{streakDays: 0, dailyCredit: 0}` 会让面板显示「连续 0 天」这种
      //    **看起来像真实读数**的假数据。
      //
      //    ⚠️ 与「不支持」的区别：本端点**支持**（返回 200 + 账号列表），
      //    只是状态本身未知。故**不是**错误（与 claimAll 的守卫不同）。
      //
      //    ⚠️⚠️ **本改造对 5 家是行为变更（如实登记，别当成等价重构）**：
      //    `qoder` / `qodercn` / `raccoon` / `zcode` / `gemini` 原先落到
      //    `productById()` 的兜底、回 `bad-request: unsupported provider`，
      //    现在回 `ok: true` + `status: null`。这是**放宽**（把「端点不支持」
      //    改成「端点支持但状态未知」），与上面那条语义一致，且**无回归风险**：
      //    - 客户端**零调用**本端点（`plugin-src/client/` 里搜不到
      //      `credits.status`），自动签到走的是 `credits.claimAll`；
      //    - 它的实际消费者是外部脚本 / 直接 RPC 调用（见
      //      `docs/implementation-notes.md`）。
      //    判据由 `credits-runtime-parity.spec.ts` 的
      //    「credits.status 对 registry 里的每个渠道都被接受」锁死；
      //    **未知** provider 仍回 bad-request（兜底契约不变）。
      case 'credits.status': {
        const req = payload as RpcCreditsStatusRequest
        const accounts = await pool.listAccounts(req.provider)
        const statusImpl = creditsOf(credits, req.provider)

        if (statusImpl?.fetchStatus === undefined) {
          // ⚠️ 未知 provider 与「已登记但无状态端点」必须**分开**：
          //    前者是 bad-request（兜底契约），后者是「如实 null」。
          //    registry 是权威判据（不是另立一份 provider 名单 —— 两份必然漂移）。
          if (descriptorOf(req.provider) === undefined) {
            return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
          }
          return {
            ok: true,
            value: {
              accounts: accounts.map((entry) => ({
                accountId: entry.id,
                nickname: entry.nickname,
                status: null,
              })),
            } satisfies RpcCreditsStatusResponse,
          }
        }

        // ⚠️ `collectCreditsStatus` 逐账号 try/catch —— 单账号失败**不中断整体**，
        //    这是该骨架已验证的语义，**不要重写**。
        //
        // ⚠️⚠️ **它已不是「顺序查询」了**（2026-10-22 改成有限并发，默认 3）：
        //    原注释写「这与『顺序查询避免并发风控』同属该骨架已验证的语义，不要重写」
        //    —— 而函数**就在那之后被重写了**，那条注释因此变成误导（下一个读者会照它
        //    改回串行）。并发度的依据与代价见 `collectCreditsStatus` 函数体内那段注释。
        //    签到（写操作）仍在 `collectClaimResults` 里**串行**，那一条没变。
        //
        // ⚠️ 第二参（product）统一传 `undefined`：它**只被透传给 `fetchStatus`**，
        //    而 `fetchStatus` 现在由 credits 表提供、自带各自的 product 配置，
        //    不再需要调用侧转发（原先 buddy 系传 `productById()`、minimax 传
        //    `undefined`，是历史形态）。
        const value = await collectCreditsStatus(accounts, undefined, {
          resolve: (ref) => ctx.credentials.resolve(ref),
          fetchStatus: (credential, _product, accountId) =>
            statusImpl.fetchStatus!(credential, accountId === undefined ? callContext : { ...callContext, accountId }),
          warn: (msg) => ctx.logger?.warn?.(msg),
        })
        return { ok: true, value: { accounts: value } satisfies RpcCreditsStatusResponse }
      }

      // 一键领取：逐账号顺序执行（并发易触发风控），单个账号失败不中断整体。
      //
      // ⚠️ **2026-10-08 改（Task 4）：14 段 `if (req.provider === X.id)` 收敛成查表**
      //   —— 那些分支体里**没有一行协议逻辑**（协议早已封装在各家
      //   `claimXxxDailyCheckin` 内），RPC 层看到的只是「选哪个函数」。
      //   表在 `src/provider-credits.ts`，各家实现逐字搬迁、**一行未改**。
      //   ⚠️ 编排仍留在共享骨架 `collectClaimResults` 里，**一行不重写**
      //   （「顺序执行避免并发风控」「单账号失败不中断」「凭据解析在 try 之内」
      //    都是实测结论）。
      //
      // ⚠️ **表从 `auths` 现造，不查全局注册表**（与 `credits.balances` 同法，
      //   理由见 `registerJetHubRpc` 的注释与设计复审 C1）：本函数持有本次注册的
      //   auth 实例，查全局表会让测试无法注入桩、并重开「位置/时序错位」那扇门。
      // 手动全部签到先读取目标；onlyOpenProviders=false 时保持原候选集合。
      case 'credits.claimTargets': {
        const req = payload as { providers?: unknown }
        if (!Array.isArray(req.providers) || req.providers.some((id) => typeof id !== 'string' || id.length === 0)) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'providers 必须是字符串数组' },
          }
        }
        const providers = await selectCheckinProviders(
          pool,
          req.providers as string[],
          autoCheckin.state().onlyOpenProviders,
          (message) => ctx.logger?.warn?.(message),
        )
        return { ok: true, value: { providers } }
      }
      case 'credits.claimAll': {
        const req = payload as RpcCreditsClaimAllRequest
        /**
         * ⚠️⚠️ **这是 `claimAll` 下唯一的账号枚举点，也是它下面三段遍历的共同入口**。
         *
         * `case 'credits.claimAll'` 里有**三段互不复用的遍历**（2026-11-23 核对）：
         *
         * 1. **ZCode 特例**（紧跟本行之后）：自己遍历账号 + plan，每号**现产 captcha**，
         *    不走 `collectClaimResults` 那套「一个凭据一次 claim」的形状
         *    （它假设「今日是否已领」可由 `precheckStatus` 判定，而 ZCode 没有这个端点）；
         * 2. **Qoder 同族**：走 `collectClaimResults`；
         * 3. **表分派**（其余各家）：也走 `collectClaimResults`。
         *
         * ⇒ **任何「只在这三段的骨架里改一次」的动作都会漏掉 ZCode 那一段。**
         *    要改「哪些账号参与领取」这类语义，必须落在**本行（枚举点）**，
         *    而不是某个遍历的循环体里。反过来，若只改 `collectClaimResults` 内部，
         *    症状是「ZCode 上的行为与其它家不一致」—— 而且它**静默**（无报错、无日志）。
         *
         * ## ⚠️⚠️ 为什么**不要**在这里按 `enabled` 过滤（2026-11-23 定案，PR #146 因此关闭）
         *
         * 「停用账号」在本仓库承重的是**另一个语义**：**不消耗（不进推理轮换），
         * 但仍然照常签到（继续攒积分）** —— 这是**刻意的设计**，不是缺陷。
         * 用户停用豆包的真实目的正是「别烧额度但别停签到」。
         *
         * ⇒ 写成 `.filter((entry) => entry.enabled !== false)` 会**破坏这个用法**。
         *    （顺带记：那个写法本身是对的 —— 用 `!== false` 而不是真值判断，
         *    因为老账号的 `enabled` 是 `undefined`，`filter(e => e.enabled)` 会误杀它们。
         *    所以它是「对的写法、错的用法」。）
         *
         * 将来若真需要「某些场景跳过停用账号」，**另加显式开关**，不要复用 `enabled`：
         * 同一字段承重两个相反语义，改一边必然踩到另一边。
         *
         * ## ⚠️⚠️ 想在这里加过滤时，还有一条**成文铁律**会挡住你
         *
         * `healExpiredAccounts(accounts)` 也吃**本份列表** —— 而续期**不得**按 `enabled` 过滤：
         * 那是**两次真实缺陷**的教训，已是本仓库的成文约定，三处引用同一句：
         * - `docs/adding-a-new-provider.md:137`「续期不得按 `enabled` 过滤；也**不得**按 `refreshable` 过滤」
         * - `src/types.ts:1023`
         * - `src/usage-badge.ts:133`
         *
         * ⇒ 在这里加过滤会**顺带**让停用账号停止续期 = 违反铁律（凭据会烂）。
         *   而且 `credits.balances` 那条腿传的是 `allAccounts`（不过滤）⇒
         *   同一个 `healExpiredAccounts` 会**两套判据**，比不加过滤更糟。
         *
         * 2026-11-23 对抗审计实测：PR #146 原意「顺带修掉续期」正是踩到这一条
         * （它的 `heal(allAccounts)` 与 `balances:9887` 的调用口径不一致）。
         */
        const accounts = await pool.listAccounts(req.provider)
        // ⚠⚠ **领取前也要按需自愈**（issue IKKHL5，与 `credits.balances` 同一层）。
        //
        // 用户报障的场景里，「积分行报 HTTP 401」旁边**就挂着「一键领取积分」
        // 按钮** —— 睡眠/挂起恢复后点它，撞的是**同一个** 401：凭据已过期，
        // 而领取流程同样只 resolve 凭据后直连上游、全程不续期。
        // 若只修余额查询，「用户点刷新能看到余额了、点领取却还是 401」，
        // 症状会变得自相矛盾、更难排查。
        //
        // ⚠️ 放在**端点入口**（与余额端点同因）：本 case 下有十几家 provider
        // 分支（qoder/codearts/lobsterai/trae/cline/workbuddy/raccoon/minimax/
        // zcode/gemini/buddy 系…），逐分支加必漏。
        // ⚠️ 顺序执行、失败不上抛，见 {@link healExpiredAccounts}。
        await healExpiredAccounts(accounts)
        // ⚠️ **ZCode 是唯一保留的特例**（与余额侧的 opencode / qoder 同族理由）：
        //    它的「一键领取」= 补激活上报 → preview → **逐个 plan** claim，
        //    且**每个 plan 都要重新产一个 captcha**（captcha 一次性，复用会得
        //    `3007`，这条路径每个 plan 都现产新的）—— 故**不能**复用
        //    `collectClaimResults` 那套「一个凭据一次 claim」的形状（它假设
        //    `claim()` 内部自己处理幂等），这里自己遍历账号与 plan。
        //
        //    ⚠️ ZCode **没有**独立的「今日是否已领」端点，故不走 `precheckStatus`
        //    （`claimDailyWith` **自带**激活上报与 preview 查询，重复调用只会多发
        //    一次无谓请求）。
        // ⚠️ **Qoder 同族也是保留的特例**（与 `credits.balances` 同因）：
        //    `claimQoderDailyCheckin` 只吃 `QoderCredential` + `QoderProduct`，
        //    形态与「表里的实现自带 product 配置」不匹配。它的领取流程**自带活动
        //    列表查询**（`loadCampaigns` → 逐个 claim），故 `precheckStatus: false`
        //    跳过外部那次检查 —— 否则会重复发一次 GET（与 LobsterAI 传 false 同因）。
        //
        //    ⚠️ 幂等判据是响应体的 `replayed:true`（重复领取同样返回 HTTP 200），
        //       已在 `claimQoderDailyCheckin` 内部处理。
        //
        //    ⚠️ 这两家**刻意不在** credits 表里（`credits-runtime-parity.spec.ts` 的
        //       「表里的渠道集合」与 `provider-runtime-wiring.spec.ts` 的
        //       「形态不匹配的特例」两条守卫都要求它们缺席）—— 故这里保持特例分支，
        //       而不是把它们塞进表里再放宽那两条守卫。
        if (isQoderFamily(req.provider)) {
          const { product } = requireQoderFamily(req.provider)
          const value = await collectClaimResults<QoderCredential, undefined>(accounts, undefined, {
            resolve: (ref) => ctx.credentials.resolve(ref),
            // ⚠️ 第三参是每个账号自己的 `entry`（不是 `fetcher` —— 那个
            // 错位正是 2026-10-08「一键领取 4 个 CodeBuddy 账号全失败：
            // TypeError: fetcher is not a function」的成因，见
            // `collectClaimResults` 方法头的长注释）。
            //
            // 签到端点同样走 `openapi.qoder.sh` ⇒ 国际版**必须**有出口代理，
            // 否则一键领取对 qoder 恒失败、对中国版恒成功，看上去像「厂商
            // 不让我们领」。代理按账号取，与中国版直连互不干扰。
            claim: async (credential, _product, entry) => {
              const qoderFetcher = product.id === QODER.id ? qoderFetchForAccount(entry.id) : undefined
              const outcome = await claimQoderDailyCheckin(credential, product, qoderFetcher)
              // 记下每笔的到期，供「资源包」逐笔到期推算；失败不影响领取结果。
              if (outcome.kind === 'claimed' && outcome.grants !== undefined) {
                await recordQoderGrants(ctx.credentials, entry.credentialRef, outcome.grants)
                  .catch((error: unknown) => ctx.logger.warn(
                    `[jet-hub] ${product.id} 账号 ${entry.id} 领取记录写入失败：${String(error)}`,
                  ))
              }
              return outcome
            },
            precheckStatus: false,
            warn: (msg) => ctx.logger?.warn?.(msg),
          })
          return { ok: true, value: value satisfies RpcCreditsClaimAllResponse }
        }
        if (req.provider === ZCODE.id) {
          const results: RpcCreditsClaimAllResponse['results'] = []
          const outcomes: ClaimOutcome[] = []
          for (const account of accounts) {
            let accountOutcomes: ClaimOutcome[]
            /**
             * ★ 逐账号 try/catch（双审 F2 必改）：
             * `fetchZcodeClaimablePlans` 对 401/429、业务码非 0、结构异常与网络错误
             * 按 issue #285 一律**抛**；`fetchAllClaimablePlans` 仅在 marketing 非空时
             * 吞掉 preview 错误，否则原样 rethrow ⇒ 一个账号 preview 失败就会让整个
             * `credits.claimAll` reject，其余账号的领取结果全丢。
             * ⇒ 与 `collectClaimResults` 同款：resolve 与 claimDailyFor 一起罩在
             *   per-account try 里，异常只影响该账号（failed/-1），继续下一个账号。
             */
            try {
              const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
              if (!resolved) {
                accountOutcomes = [{ kind: 'failed', code: -1, message: '凭据未配置' }]
              } else {
                let credential: ZcodeCredential | undefined
                try {
                  credential = JSON.parse(resolved.value) as ZcodeCredential
                } catch {
                  credential = undefined
                }
                if (credential === undefined) {
                  accountOutcomes = [{ kind: 'failed', code: -1, message: '凭据解析失败' }]
                } else {
                  /**
                   * captcha 回调：每次都现产一个新 param。
                   * 缺浏览器时抛错由 `claimDailyFor` 内部转成可读的
                   * failed outcome（不让整个端点失败）。
                   *
                   * ⚠⚠ **必须原样把 `config` 透传给 `mintCaptcha`**（真实缺陷，
                   * Gitee issue IKJNPS）。region 与 param 必须是**同一份配置**签出来的：
                   * 阿里云验签成对校验二者，不一致即 `400 / 3007`。此前这里**自己**去
                   * 拉一份 captcha 配置（拿到的是服务端真实 region，如 `sgp`），
                   * 而 `claimDailyFor` 的 region 走兜底常量 `cn` ⇒ 非 cn 区账号
                   * 「一键领取」100% 失败（用户报障：15/15 全部 captcha 校验失败）。
                   * 现在配置由 `claimDailyWith` 解析一次并传进来，两边天然同源。
                   */
                  accountOutcomes = await zcode.claimDailyFor(credential, async (config) => {
                    return await zcode.mintCaptcha(config)
                  })
                }
              }
            } catch (error) {
              ctx.logger?.warn?.(`[jet-hub] credits.claimAll 账号 ${account.id} 失败: ${String(error)}`)
              accountOutcomes = [{
                kind: 'failed', code: -1,
                message: error instanceof Error ? error.message : String(error),
              }]
            }
            // ⚠ 一个账号可能有多条 outcome（多个 plan）——
            // `RpcCreditsClaimAccountResult` 只装一条，故逐条展开。
            for (const outcome of accountOutcomes) {
              results.push({ accountId: account.id, nickname: account.nickname, provider: req.provider, outcome })
              outcomes.push(outcome)
            }
          }
          return {
            ok: true,
            value: { results, summary: computeClaimSummary(outcomes) } satisfies RpcCreditsClaimAllResponse,
          }
        }

        const impl = creditsOf(credits, req.provider)
        if (impl?.claim === undefined) {
          // ⚠️ 措辞必须**指明是"该产品无此能力"**，不能退化成「provider 没注册」
          // —— 后者会让排查者去查注册表，而真相是产品没有这个接口。
          //
          // ⚠️ 文案由**表**给（`claimUnavailableReason`），不在端点里拼模板：
          //    三条文案是实测报障修来的、各自信息量不同（raccoon 那条含可操作
          //    指引「登录奖励请在『新手任务』中领取」），压成一句泛化模板会丢掉它。
          //    两个真实例子（各自的历史注释都记录了这一点）：
          //      - cline：对整个 sidecar 做字符串扫描，无任何 checkin/campaign 端点；
          //      - workbuddy：2026-11-15 起有签到（端点同形，只是 baseURL 不同）。
          //    ⚠️ workbuddy 这条守卫**必须有**：没有它时会落到下面的通用分支，
          //       用**国际版**凭据去发**国内版**的签到请求 —— 必然失败，而且是一次
          //       真实的上游请求。而「每日首次启动自动签到」正是靠「调 claimAll、
          //       按返回的信封判跳过」来决定遍历范围的，它**不维护第二份能力名单**。
          //
          // ⚠️ 表里**没有专属文案**的已登记渠道（gemini / opencode / aggregate）
          //    仍回**旧的** `unsupported provider: X` —— 那是**刻意不动**的行为
          //    （改成「不支持每日签到」是一处需批准的 G3 例外，见 Task 4 报告）。
          //    未登记的 id 同样落进这里（兜底契约不变）。
          if (impl?.claimUnavailableReason !== undefined) {
            return {
              ok: false,
              error: { code: 'bad-request', message: impl.claimUnavailableReason },
            }
          }
          return {
            ok: false,
            error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` },
          }
        }
        // ⚠️ 第二参（product）统一传 `undefined`：它只被透传给骨架的 `claim` /
        //    `fetchStatus` 入参，而这两者现在由 credits 表提供、**自带各自的
        //    product 配置**，不再需要调用侧转发（原先 buddy 系传
        //    `productById()`、其余传 `undefined`，是历史形态）。
        //
        // ⚠️ `afterClaim`（成长中心）**必须留在这趟循环里**（见
        //    `CreditsEndpointDeps.afterClaim` 的长注释）：它与签到共用同一趟
        //    逐账号循环，凭据只解析一遍。漏掉它的症状**只是**「成长中心不工作了」，
        //    日志里没有错误。
        const value = await collectClaimResults(accounts, undefined, {
          resolve: (ref) => ctx.credentials.resolve(ref),
          // ⚠️ 骨架的 `claim` 是 `(credential, product, entry)` —— 第三参才是
          //    `entry`（TRAE 用它取签到设备代次）。产品配置由表里的实现闭包捕获，
          //    故这里把 `product` 丢掉。
          claim: (credential, _product, entry) => impl.claim!(credential, entry, callContext),
          // ⚠️ 由能力表驱动，不再散落 provider 字面量。
          ...impl.precheckStatus === undefined ? {} : { precheckStatus: impl.precheckStatus },
          // ★ 签到收尾的附加提示（TRAE 的 1024 打卡抽奖走这里）。
          //   ⚠️ **必须透传**：漏了它症状是「抽奖永远不触发」且**日志零字**
          //   —— 与 `afterClaim` 漏接线同型（那格已复发过一次）。
          ...impl.afterClaimNote === undefined
            ? {}
            : {
                // ⚠️⚠️ 第 4 参 `outcome` **必须透传**（PR #87 对抗审计 P1-1/P1-2）：
                //  workbuddy 国际版靠它区分「本次真领到 / 已领过」与
                //  「活动未开 / 领取失败」—— 后者绝不能再发活跃上报（那会在用户
                //  账号里造会话）；漏传的症状是「四种结局行为逐字相同」且零日志。
                afterClaimNote: (
                  credential: unknown,
                  _product: unknown,
                  entry: unknown,
                  outcome: unknown,
                ) => {
                  const accountId = (entry as ProviderAccountEntry | undefined)?.id
                  const noteCall = accountId === undefined ? callContext : { ...callContext, accountId }
                  return impl.afterClaimNote!(
                    credential,
                    entry as never,
                    noteCall,
                    outcome as never,
                  )
                },
              },
          // ⚠️ 预检优先用 `claimStatus`，缺席时回落到 `fetchStatus`
          //（buddy / minimax 的预检与面板读数是同一个端点，只声明一次）。
          ...(impl.claimStatus ?? impl.fetchStatus) === undefined
            ? {}
            : {
                fetchStatus: (credential: unknown, _product: unknown, accountId?: string) =>
                  (impl.claimStatus ?? impl.fetchStatus)!(
                    credential,
                    accountId === undefined ? callContext : { ...callContext, accountId },
                  ),
              },
          // 成长中心任务：与签到**共用这一趟逐账号循环**（见 CreditsEndpointDeps
          // .afterClaim），故凭据只解析一遍。
          //
          // ⚠️ `runTasks` 缺省为 false：这条路径同时是「每日首次启动自动签到」的
          // 执行体（见上方 createAutoCheckin 的 claim 回调），而成长一轮单账号实测
          // 90～270s、全串行、任务间 1.5s 节流。默认开启等于每次启动自动打几十个
          // 上游请求。只有用户手点「一键领取积分」时才传 true。
          //
          // ⚠️ 门控是「**该家是否提供 `afterClaim`**」—— 原先的
          //    `GROWTH_CAPABLE_PROVIDERS` 手抄集合已删除（Task 1b 同因：
          //    消除平行副本，让「哪家有成长中心」由能力注册表说了算）。
          ...req.runTasks !== true || impl.afterClaim === undefined
            ? {}
            : {
                afterClaim: (credential, _product, entry, _outcome, roundDeadlineAt) =>
                  impl.afterClaim!(credential, entry, { budgetMs: req.budgetMs, roundDeadlineAt }, callContext),
              },
          warn: (msg) => ctx.logger?.warn?.(msg),
        })
        if (req.provider === MODELSCOPE.id && value.summary.claimed + value.summary.alreadyClaimed > 0) {
          balanceCacheOf()?.clear(MODELSCOPE.id)
        }
        return { ok: true, value: value satisfies RpcCreditsClaimAllResponse }
      }

      // 积分余额（Credits Balance）：逐账号顺序查询。
      //
      // 独立于 account.list 的原因：余额要为每个账号发一次网络请求，而
      // account.list 是打开面板就会调的轻量操作。混在一起会让账号列表被
      // 网络耗时拖慢，且一次查询失败会让整份列表都取不到。
      //
      // ⚠️ **2026-10-08 改（Task 3）：11 段 `if (req.provider === X.id)` 收敛成查表**
      //   —— 那些分支体里**没有一行协议逻辑**（协议早已封装在各家
      //   `fetch*Balance` 内），RPC 层看到的只是「选哪个函数」。表在
      //   `src/provider-credits.ts`，各家实现逐字搬迁、**一行未改**。
      //   ⚠️ 编排仍留在共享骨架 `collectCreditBalances` 里，**一行不重写**
      //   （「顺序查询避免并发触发风控」「单账号失败不中断」都是实测结论）。
      case 'credits.balances': {
        const req = payload as RpcCreditsBalancesRequest
        /**
         * ★★★ **本次查询是否有账号命中磁盘缓存**（2026-11-21）。
         *
         * 用于回传 `fromCache`，让客户端知道「首帧可能是旧值，2~3 秒后要补读一次」。
         *
         * ⚠️ 为什么由 `readCachedBalance` 闭包**写外部变量**而不是改返回值：
         * `collectCreditBalances` 的返回类型（`RpcCreditsBalanceAccount[]`）
         * 被多处消费，改它影响面大；而本标记只服务本端点的一次响应。
         *
         * ⚠️ **只记「磁盘缓存命中」**（stale 且无 error），不记「上游失败兼顶」——
         * 后者补读只会再失败一次、白打一轮请求。
         */
        let sawDiskCacheHit = false
        /**
         * ★ 共享读数槽要用的**凭据**（2026-10-16）。
         *
         * ⚠️ 为什么不能直接用 `accounts` 里现成的：那些条目只有 `credentialRef`，
         *    而 `fetchBalanceReading` 需要**已解析**的凭据（`JSON.parse` 之后）。
         * ⚠️ **解析失败返回 `undefined`**：缓存命中时压根不发请求（不需要凭据），
         *    未命中时 `fetchBalanceReading` 会抛「凭据未提供」⇒ 被记成失败读数 ⇒
         *    面板照常显示「凭据未配置」的错误路径。**不会**把凭据问题伪装成余额。
         */
        const resolveCredentialForCache = async (accountId: string): Promise<unknown> => {
          const entry = accounts.find((a) => a.id === accountId)
          if (entry === undefined) return undefined
          const resolved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
          if (resolved === undefined) return undefined
          try {
            return JSON.parse(resolved.value)
          } catch {
            return undefined
          }
        }
        // ⚠️ 载荷里的 `accountIds` 是**可选裁剪**（用量徽标只要启用账号，见 types.ts
        //    的那段注释）。⚠️ 必须在**自愈之前**读它、但只用于**余额查询**那一段：
        //    自愈仍对**全部**账号跑（AGENTS.md：「续期不得按 enabled 过滤」）。
        const requestedIds = Array.isArray(req?.accountIds)
          ? new Set(req.accountIds.filter((id): id is string => typeof id === 'string'))
          : undefined
        const allAccounts = await pool.listAccounts(req.provider)
        const accounts = requestedIds === undefined
          ? allAccounts
          : allAccounts.filter((entry) => requestedIds.has(entry.id))
        // ⚠⚠ **先按需自愈、再查余额**（Gitee issue IKKHL5 建议 C）。
        //
        // 缺陷：系统睡眠/挂起数小时后恢复，**宿主进程全程没退出** ⇒
        // `state.json` 的 `expiresAt`（上次续期时刻 + 令牌寿命）落在过去，
        // 卡片显示红色「已过期 · 自动续期」，而本端点 resolve 凭据后
        // **直连上游、全程不续期** ⇒ 积分行报「HTTP 401」。该窗口内没有任何
        // 手动自救手段（「重测」的 refresh 是刻意 no-op）。
        //
        // 为什么要放在**端点入口**而不是每个 provider 分支里：本端点上有
        // 「特例短路（opencode / qoder）+ 查表分派」两段，且查表那段对
        // **所有**落在表里的渠道共用一行调用 —— 在入口加**一处**就覆盖全部，
        // 逐分支加必然漏（仓库在 `workbuddy` 上漏过一次：`account.refresh`
        // 端点对它一直报 `Unknown provider`）。
        //
        // ⚠️ **顺序执行**且失败不上抛（见该函数）：积分查询是逐账号顺序
        // 查询（避免并发触发风控），这里保持同一形状。
        //
        // ⚠️⚠️ **自愈用 `allAccounts`（全部账号），不是被 `accountIds` 裁剪过的
        //    `accounts`**（2026-10-15 加裁剪时同步加这条注释）：
        //    本仓库有成文铁律「**续期不得按 `enabled` 过滤**」—— 停用只影响自动选号，
        //    与「凭据是否需要保持新鲜」无关。用量徽标为了省几个余额请求而传
        //    `accountIds`（只含启用账号）时，**停用账号的凭据仍必须被续期** ——
        //    否则它们会在停用期间一路放到失效，用户重新启用后拿到死凭据、
        //    只能重新登录（真实缺陷，见 AGENTS.md 的那一节）。
        await healExpiredAccounts(allAccounts)

        // ⚠️ **两个形态与骨架不匹配的特例，先于查表短路**：
        //    - `opencode`：余额是**本地派生的通道可用性**（读账号池的
        //      `modelRateLimits`），**零网络请求**。套进
        //      `fetchBalance(credential, …)` 形状会逼它去发一个不存在的上游请求
        //      （实测 Zen 的 15 个候选余额路径全部 404）。
        //    - `qoder` 系：`fetchQoderCreditBalance` 只吃 `QoderCredential`，
        //      且 product 来自同族注册表，**不走** `collectCreditBalances` 的
        //      `(credential, product)` 泛型。
        // 保留特例而非强行套骨架：套上去会丢语义（设计文档 §3.5 的边界 ——
        // 抽象的是「选哪个函数」，不是「函数内部怎么做」）。
        if (req.provider === OPENCODE.id) {
          // ⚠️⚠️ **这里不查远端余额**（设计决定，2026-10-02，与用户确认走「限额状态」路 A）。
          //
          // ## 为什么
          //
          // OpenCode Zen **没有公开的余额查询端点**：实测 `/zen/v1/` 下的
          // `balance` / `credits` / `usage` / `billing` / `quota` / `limits` /
          // `subscription` / `workspace` 等 15 个候选路径**全部 404**
          // （返回官网页面 HTML，不是 API 的 JSON 404）。
          // 它确实有额度概念（余额耗尽回 `402 Insufficient account funds`），
          // 但那个数字只在控制台网页里看，没有 API 可查。
          //
          // ⇒ 徽标展示**我们真正测得到的东西**：每个通道（账号槽 / 匿名通道）
          // 当前是否可用、是否处于限额冷却。数据全部来自**本地状态**
          // （账号池的 `modelRateLimits` 与 `enabled`），**零网络请求**。
          //
          // ## 语义映射（不伪装成「余额」）
          //
          // `CreditBalance.total` 在此表示「**当前可用通道数**」，单位固定
          // 「通道」；限额中的通道数放进 `expiredTotal`，面板据此显示
          // 「另有 N 限额中」——与其它 provider 的「已失效资源包」口径一致，
          // 徽标的 UI 逻辑不用改。
          const values = accounts.map((account) => {
            const now = Date.now()
            const limits = Object.entries(account.modelRateLimits ?? {})
            const limitedUntil = limits.reduce((max, [, resetAt]) => Math.max(max, Number(resetAt) || 0), 0)
            // 只数**尚未到期**的限额（已过期的交给 sweepExpiredRateLimits 清理）。
            const limitedModels = limits.filter(([, resetAt]) => Number(resetAt) > now).length
            const available = account.enabled && limitedUntil <= now ? 1 : 0
            // ⚠️ `CreditPackage` 的必填字段对 opencode 大多**无意义**
            // （remaining/used/cycle* 都是「资源包计费周期」的概念，
            // 而我们表达的是「通道是否可用」）。按类型要求填中性值，
            // 徽标 UI 实际只读 `unit` / `total` / `active`（见 badge-model.js
            // 的 creditGroupsOf），故这些字段不会出现在展示里。
            const balance: CreditBalance = {
              total: available,
              packages: [{
                name: limitedModels > 0 ? `${limitedModels} 个模型限额中` : '可用通道',
                unit: '通道',
                remaining: available,
                total: available,
                used: 0,
                active: true,
                cycleStartTime: '',
                cycleEndTime: '',
                expiredTime: '',
              }],
              expiredTotal: account.enabled && limitedUntil > now ? 1 : 0,
            }
            return {
              accountId: account.id,
              nickname: account.nickname,
              balance,
              ...(!account.enabled
                ? { error: '已停用' }
                : limitedUntil > now
                  ? { error: `限额中，${new Date(limitedUntil).toLocaleString('zh-CN')} 恢复` }
                  : {}),
            }
          })
          return { ok: true, value: { accounts: values } satisfies RpcCreditsBalancesResponse }
        }
        if (isQoderFamily(req.provider)) {
          const { product } = requireQoderFamily(req.provider)
          // 余额来自 `GET {product.openApiBase}/sash/api/v2/me/usage`（实测只需
          // Bearer + Cosy-ClientType，**不需要**模型列表那样的 WASM 签名）。
          // `fetchQoderCreditBalance` 只吃 QoderCredential，故这里不用
          // collectCreditBalances 的泛型（它会把产品配置转发给 fetchBalance）。
          const values: RpcCreditsBalancesResponse['accounts'] = []
          /**
           * ⚠️⚠️ **必须并发**（2026-10-21 改，真实报障「一直读取中」）。
           *
           * 原实现是 `for (const account of accounts) { await ... }` —— **串行**。
           * 单账号在墙外时实测 10.7s 才失败（undici 自己的 connect timeout
           * 先于 `AbortSignal.timeout(15s)` 触发），两个账号就是 **22s**；
           * 前端 `callManagementRpc` **不设超时** ⇒ 整段时间面板只显示
           * 「读取中…」，用户以为卡死。
           *
           * ⚠️ 并发不改变**输出顺序**：`Promise.all` 保序，每个槽位自己算，
           *    不是按完成顺序 push。
           * ⚠️ 也不改变**失败隔离**：每格自己返回 `{ balance: null, error }`，
           *    一个账号炸不影响别人（`fetchQoderBalanceDetailed` 本身不抛）。
           */
          values.push(...await Promise.all(accounts.map(async (account) => {
            /**
             * ★★★ **磁盘缓存：重启后第一眼不等网络**（2026-11-21，真实漏洞修复）。
             *
             * ## 为什么必须加在这里（用户实测发现）
             *
             * `qoder` / `qodercn` 是**特例分支**，先于查表短路 —— 它们
             * **不经过** `collectCreditBalances`，因此也**不经过**
             * `readCachedBalance` ⇒ 我先前在 `balance-cache.ts` 里做的磁盘缓存
             * **对这两家完全无效**。
             *
             * 实测证据：探针只看到 `primeFromDisk` 被调用，而
             * `readStale` / `noteDiskReading` / `flushDisk` **一次都没触发**；
             * 而用户的 14 个账号（qoder 7 + qodercn 7）恰好全在这条分支里
             * ⇒ 「积分完全没有缓存」的表象。
             *
             * ## ⚠️ `force` 时不读盘
             *
             * 面板「刷新积分」按钮要真实值（与正常路径同一条纪律）。
             *
             * ## ⚠️ 返回时必须标 `stale` 语义
             *
             * 这里返回的是**旧读数**：带 `error` 说明「显示的是缓存」，
             * 与正常路径的兼顶读数同款文案（用户据此知道不是最新的）。
             */
            const qoderForce = payload !== null && typeof payload === 'object'
              && (payload as { force?: unknown }).force === true
            /**
             * ## ⚠️⚠️ **qoder 特例分支只有「磁盘」与「远端」两层，刻意没有内存层**
             *
             * 2026-11-21 审计时发现并**明确决定保持现状**（用户选「方案 B」）：
             *
             * | 层 | 普通 provider | **qoder 特例** |
             * |---|---|---|
             * | 内存（TTL 120s）| `balance-cache.ts` 的 `TtlCache` | ❌ **无** |
             * | 磁盘（跨进程）| `balance-disk-cache.ts` | ✅ `readDiskReading` |
             * | 远端 | `fetchBalanceReading` | ✅ `fetchQoderBalanceDetailed` |
             *
             * ## 为什么不做
             *
             * 本家的取数形态与通用原语**不匹配**：`fetchQoderBalanceDetailed` 只吃
             * `QoderCredential`（不吃通用 `credential` 形状）、且**必须按账号取出口代理**
             * （国际版 `openapi.qoder.sh` 在部分网络下被 SNI 阻断，中国版直连 160ms）。
             * 把它塞进 `fetchBalanceReading` 会破坏「面板与折算共用同一取数实现」
             * 这条既有约束（见 `src/index.ts` 的 `fetchBalanceReading` 头注释）。
             *
             * ## ⚠️ 代价（已确认接受）
             *
             * 打开积分面板**反复刷新**会反复打上游（每个 qoder 账号一次）。
             * 磁盘层只挡住「重启后的第一次」，挡不住「同一会话内反复刷新」。
             *
             * ⚠️ **不要把它当成漏接**：`catalog-disk-wiring.spec.ts` 那类普查
             * 针对的是**模型目录**的落盘，与余额无关；余额这层的「内存缺失」
             * 是**有意**的取舍，不是遗漏。
             *
             * ⚠️ 若将来要补：在端点闭包外维护一个 `TtlCache<...>`（与
             * `balance-cache.ts` 同款 120 秒），**不要**改成走 `readStale`
             *（那会让两条路径的取数实现分叉）。
             */
            if (!qoderForce) {
              const cachedQoder = readDiskReading(req.provider, account.id)
              if (cachedQoder !== undefined) {
                const cached = cachedQoder as { at?: number; value?: unknown }
                const cachedBalance = cached.value as RpcCreditsBalancesResponse['accounts'][number]['balance']
                if (cachedBalance !== null && cachedBalance !== undefined) {
                  /**
                   * ★★★ **命中磁盘后必须触发后台刷新**（2026-11-21 真实缺陷修复）。
                   *
                   * ## 缺陷
                   *
                   * 上一版在这里**直接 return** ⇒ 后面的 `noteDiskReading` 走不到
                   * ⇒ 磁盘上的 qoder 余额**永远不会被新值替换**，用户看到的数字
                   * 越来越旧（虽然文案标了「缓存读数」，但它永远不会变新）。
                   *
                   * ⚠️ 与 `balance-cache.ts` 两条路径是**同一个缺陷的第三处**
                   *（本仓库反复出现的「同义路径漏一条」形态）。
                   *
                   * ## 修法：fire-and-forget 重取一次
                   *
                   * ⚠️ **不 await**：本分支的全部价值就是「首屏不等网络」。
                   * ⚠️ **必须 catch**：后台异常不得变成 unhandledRejection。
                   * ⚠️ 复用同一套取数（凭据解析 + `fetchQoderBalanceDetailed`
                   *   + 按账号取代理），保证「后台刷出来的值」与「正常路径」同源。
                   */
                  void (async () => {
                    try {
                      const r = await ctx.credentials.resolve(credentialRef(account.credentialRef))
                      if (!r) return
                      const cred = JSON.parse(r.value) as QoderCredential
                      const fresh = await fetchQoderBalanceDetailed(cred, product, {
                        fetcher: qoderFetchForAccount(account.id),
                      })
                      if (fresh.balance === null) return
                      noteDiskReading(req.provider, account.id, {
                        at: Date.now(),
                        value: fresh.balance,
                      })
                    } catch {
                      // 后台刷新失败静默：用户此刻看到的是磁盘缓存，功能正常。
                    }
                  })()
                  return {
                    accountId: account.id,
                    nickname: account.nickname,
                    balance: cachedBalance,
                    /**
                     * ⚠️⚠️ **绝不设 `error`**（2026-11-21 真实回归修复）。
                     *
                     * 我上一版写的是：
                     *
                     * ```ts
                     * error: `显示的是 ${...} 的缓存读数`,
                     * ```
                     *
                     * 那是**错的** —— 客户端 `CreditBalanceRow` 的渲染逻辑是：
                     *
                     * ```js
                     * if (error || !balance) {
                     *   return <dd data-tone="warn" title={error}>{error}</dd>   // ← 只显示 error
                     * }
                     * // 有 balance 才往下渲染积分
                     * ```
                     *
                     * ⇒ 只要带 `error`，**积分数字根本不渲染**，用户看到的是
                     * 「显示的是 2026/11/21 20:16:10 的缓存读数」那一整行
                     *（截图实测：7 个 qodercn 账号全部如此）。
                     *
                     * 用户明确要求：「**我要求的是显示积分，而不是积分的来源**」。
                     *
                     * ⇒ 缓存命中时**只返回 balance**，不附加任何说明。
                     * 代价是用户看不出这是缓存值 —— 那是用户接受的取舍
                     *（他原话：「期间都是后台静默完成，前端也不必要显示任何信息」）。
                     */
                  }
                }
              }
            }
            const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
            if (!resolved) {
              return {
                accountId: account.id, nickname: account.nickname,
                balance: null, error: '凭据未配置',
              }
            }
            let credential: QoderCredential
            try {
              credential = JSON.parse(resolved.value) as QoderCredential
            } catch {
              return {
                accountId: account.id, nickname: account.nickname,
                balance: null, error: '凭据解析失败',
              }
            }
            // ⚠️ 用**带原因**的变体 `fetchQoderBalanceDetailed`，不用
            // `fetchQoderCreditBalance`：后者只回 `null`，四种完全不同的处境
            // （网络不通 / 401 / 响应变形 / 企业版无数字）被压成同一句
            // 「积分查询失败（凭据失效或响应异常）」，用户无从下手。
            // 实测本机 Qoder 国际版：`openapi.qoder.sh` 的 TCP 443 通（93ms）
            // 但 TLS ClientHello 被丢（12s 无响应）⇒ fetch 必在 10.7s 后报
            // `UND_ERR_CONNECT_TIMEOUT`。这是**环境问题**，必须点名主机与出路，
            // 否则用户只会以为「凭据坏了」，反复重新登录。
            // ⚠️ **必须按账号取出口代理**（真实报障 2026-10-21）：国际版
            // `openapi.qoder.sh` 被 SNI 阻断，直连恒 10.7s 超时。而**中国版**
            // 直连只要 160ms ⇒ 只能按账号配，不能用全局环境变量（那会让
            // 中国版也一起去挤代理）。配了代理却没接这一格的症状是
            // 「面板里 10.8 秒才报错、报的还是没有代理的超时」——割裂且极难对应。
            const qoderFetcher = product.id === QODER.id ? qoderFetchForAccount(account.id) : undefined
            const detailed = await fetchQoderBalanceDetailed(credential, product, qoderFetcher === undefined ? {} : { fetcher: qoderFetcher })
            // 资源包逐笔到期：先网页会话明细，再本地领取记录（见 `qoder-web-usage.ts`）。
            const webStore = await loadQoderWebStore(ctx.credentials, account.credentialRef)
            let addOnDetail: QoderAddOnDetail | undefined
            if (detailed.balance !== null && webStore.cookie !== undefined) {
              const web = await fetchQoderWebPackages(webStore.cookie, product, qoderFetcher)
              // `nowMs` 显式传：`splitAddOnQuota` 要用它滤掉「状态 ACTIVE 但已过期」的行。
              if (web.ok) addOnDetail = { kind: 'web', packages: web.packages, nowMs: Date.now() }
              else ctx.logger.warn(`[jet-hub] ${product.id} 账号 ${account.id} ${web.reason}`)
            }
            if (addOnDetail === undefined && (webStore.grants ?? []).length > 0) {
              addOnDetail = { kind: 'ledger', grants: webStore.grants!, nowMs: Date.now() }
            }
            /**
             * ★ **成功读数记进磁盘镜像**（2026-11-21）。
             *
             * ⚠️ 只记非 `null` 的余额：把「查询失败」落盘会让下次启动显示失败，
             * 而那时网络可能完全正常（与正常路径「只记成功」同一条纪律）。
             *
             * ⚠️ 只置脏标记，不写盘（首次成功由 `noteDiskReading` 内部立即落盘一次）。
             */
            if (detailed.balance !== null) {
              noteDiskReading(req.provider, account.id, {
                at: Date.now(),
                value: withQoderAddOnDetail(detailed.balance, addOnDetail),
              })
            } else {
              /**
               * ★ **失败必须留一条日志**（2026-11-21）。
               *
               * ## 为什么（用户实测：qoder 国际版 7 个账号的缓存一条都没有）
               *
               * 排查时发现：`qoder` 与 `qodercn` **走完全相同的代码路径**
               * （同一个 `isQoderFamily` 分支、同一个 `fetchQoderBalanceDetailed`），
               * 而 `qodercn` 有缓存、`qoder` 一条都没有 ⇒ **国际版查询全部失败**。
               *
               * 但失败分支此前**完全静默**：只把 `error` 塞进响应，
               * 服务端日志里一个字都没有 ⇒ 无法从日志判断「是网络 / 凭据 /
               * 上游报文变形 / 企业版无数字」中的哪一种。
               *
               * ⚠️ 实测排除的两条：网络正常（TLS 184ms、HTTP 401 是缺凭据的正常响应）、
               * 凭据未过期（`expiresAt` 还有 577 小时）⇒ 真因只能靠这条日志定位。
               *
               * ⚠️ 只记 `warn` 不记 `error`：单账号失败是**常态**（余额查询本来就可能
               * 因上游抖动失败），不该把日志级别抬高。
               */
              ctx.logger?.warn?.(
                `[jet-hub] ${product.id} 账号 ${account.id} 余额查询失败：${detailed.error ?? '原因未知'}`,
              )
            }
            return {
              accountId: account.id,
              nickname: account.nickname,
              balance: withQoderAddOnDetail(detailed.balance, addOnDetail),
              // 查不到时带上原因，卡片显示原因而非 0（与其它 provider 同约定）。
              ...detailed.balance === null
                ? { error: detailed.error ?? '积分查询失败（原因未知）' }
                : {},
            }
          })))
          /**
           * ⚠️⚠️ **必须回传 `windowDays`**（2026-10-20 补，真实缺口）。
           *
           * 客户端 `plugin-src/client/credit-expiry.js` 的 `normalizeWindowDays`：
           * ```
           * if (windowDays === undefined || windowDays === null || windowDays === '') return null
           * ```
           * ⇒ 缺该字段会让**整个三档分桶行静默不渲染**（胶囊只有合计、
           * 没有「永久 / 长期 / 临期」三行）—— 即 registry 的
           * `usesExpiryWindow: true` 只是闸门的**一半**，本字段是另一半。
           *
           * ⚠️ 本分支是**特例短路**（不走下面的查表分派），故不能靠通用逻辑
           *    补上，必须像 officeace 分支那样显式回传。同文件 `:5929-5933`
           *    的注释已点名过这个坑（实测症状：`officeace 必须回传 windowDays`）。
           * ⚠️ 两站共用本分支（`isQoderFamily`），故一处修复两站同时受益。
           */
          return {
            ok: true,
            value: {
              accounts: values,
              // ★ per-provider 窗口（2026-11-19）：与选号路径同源（resolveCreditWindow）。
              ...(() => {
                const w = resolveCreditWindow(req.provider, safeCreditWindowReader(pool))
                /**
               * ★★★ **两个积分阈值必须一起回传**（2026-11-27 上游审计 D2/D5）。
               *
               * ⚠️ 不回传的后果：客户端拿不到 ⇒ 回落 0 ⇒ **所有客户端档位判据
               *   都退化成「阈值关闭」** ⇒ 面板显示与实际选号分叉。
               * ⚠️ 与上面两个天数**必须成对**（同一条理由：只给一半会让
               *   前端一半按旧口径、一半按新口径）。
               */
              return {
                windowDays: w.windowDays,
                imminentDays: w.imminentDays,
                imminentFloor: w.imminentFloor,
                expiringFloor: w.expiringFloor,
              }
              })(),
            } satisfies RpcCreditsBalancesResponse,
          }
        }

        // ── OfficeAce（华为 ModelArts MaaS）──
        //
        // ⚠️ **不套查表分派**：它的余额不是「拿凭据调上游」的形状，而是
        //    **云侧 V11 签名直读**（`GET /v1/subscription`）——凭据是 STS 三元组
        //    且签名逻辑在 `officeace-auth.ts` 内部，没有 `fetchBalance(credential)`
        //    这个可注入点。与 opencode / qoder 同属「形态与骨架不匹配」的特例。
        //
        // 返回的 `creditGroups` 含套餐桶（`skus[].quotas`）与活动桶
        //（`bonus_skus[]`），逐桶带 `expiresAt` —— 归一化到 `deductionEndTime`
        // 后由通用判据分成「永久 / 长期 / 临期」三档（`PERMANENT_LOCK_PROVIDERS` 同款）。
        //
        // ⚠️ **必须回传 `windowDays`**：客户端 `splitCreditsByExpiry` 的
        // `normalizeWindowDays` 对 `undefined` 返回 `null` ⇒ 整个分桶行静默不渲染
        //（真实症状：胶囊只有合计、没有「永久绿 / 长期黄 / 临期红」三行）。
        if (req.provider === OFFICEACE.id) {
          // ⚠️ 用可选链取 auth：本端点的多条单测用**空桩 auths**（`{}`）遍历
          //    registry，缺 `officeace` 键时直接取属性会抛 TypeError ⇒ 整个 case
          //    冒泡成 `ok:false`（真实症状：`officeace 应被接受` 变红）。
          //    取不到就如实回「查询失败」，与网络失败同一条降级路径。
          const fetchSummary = auths.officeace?.fetchSubscriptionSummary
          // ⚠️ **逐账号查询，不共享一份结果**（2026-10-13）：
          //    原实现只查一次就拿去填所有卡片 ⇒ N 个账号显示同一个余额，
          //    面板合计被放大 N 倍（实测两个账号显示 13000 = 6500×2）。
          //    每个账号按自己的 `credentialRef` 查自己那份订阅。
          const values: RpcCreditsBalancesResponse['accounts'] = []
          for (const account of accounts) {
            const subscription = fetchSummary === undefined
              ? undefined
              : await fetchSummary.call(
                auths.officeace,
                48,
                account.credentialRef,
                undefined,
                ctx.credentials as never,
              ).catch(() => undefined)
            if (subscription === undefined) {
              values.push({
                accountId: account.id,
                nickname: account.nickname,
                balance: null,
                error: '积分查询失败（华为云订阅接口不可达或凭据已失效）',
              })
              continue
            }
            values.push({
              accountId: account.id,
              nickname: account.nickname,
              balance: {
                total: subscription.totalCredits,
                packages: subscription.creditGroups.map((group) => ({
                  name: group.name,
                  unit: OFFICEACE.quotaUnit,
                  remaining: group.remaining,
                  total: group.total,
                  used: group.used ?? 0,
                  active: !group.expired,
                  cycleStartTime: '',
                  cycleEndTime: '',
                  expiredTime: group.expiresAt ?? '',
                  // 分桶判据字段：订阅套餐包无固定到期（永久桶），活动/签到包有明确到期。
                  ...(group.expiresAt !== undefined && group.expiresAt !== null
                    ? { deductionEndTime: new Date(group.expiresAt).getTime() }
                    : {}),
                })),
                expiredTotal: subscription.creditGroups.filter((g) => g.expired).length,
              },
              /**
               * ⚠️⚠️ **陈旧读数必须标注**（2026-10-17 独立审计的 P2，两层口径不一致）。
               *
               * 同一 PR 在 `src/aggregate-expiry.ts` 新增了
               * `if (summary.stale === true) return UNUSABLE`（理由：陈旧快照不得当
               * 实时读数参与排序）；**而面板这条出口**原先把一个**两天前的快照**
               * 当实时余额显示、且**不标注** ⇒ 同一份数据两层结论相反。
               *
               * 范式取自 buddy 系（`jet-hub-rpc.ts` 上方同款）：**`stale` 照样回传**
               *（用户宁可看到「昨天 12:00 的 6493」也不要空白），但**必须带 `error`
               * 说明这是历史数据** —— `officeace-auth.ts` 里那条注释的正当性前提
               * （「这是『数据截至 hh:mm』的正当用法」）正是**展示层会标注**。
               */
              ...(subscription.stale === true
                ? { error: '本次查询失败，显示的是上一次成功读到的数据（可能已过期）' }
                : {}),
            })
          }
          return {
            ok: true,
            value: {
              accounts: values,
              // ⚠️ **成功/失败都要回传 `windowDays`**：该字段表达的是「本渠道
              //    按到期时间分桶」（registry 的 `usesExpiryWindow`），与本次
              //    读数成功与否**无关**。只在成功路径带它会让「空账号池 / 查询
              //    失败」时形状不一致 —— 守卫用例遍历 registry 时正会红
              //（实测症状：`officeace 必须回传 windowDays`）。
              // ★ per-provider 窗口（2026-11-19）：与选号路径同源。
              ...(() => {
                const w = resolveCreditWindow(req.provider, safeCreditWindowReader(pool))
                /**
               * ★★★ **两个积分阈值必须一起回传**（2026-11-27 上游审计 D2/D5）。
               *
               * ⚠️ 不回传的后果：客户端拿不到 ⇒ 回落 0 ⇒ **所有客户端档位判据
               *   都退化成「阈值关闭」** ⇒ 面板显示与实际选号分叉。
               * ⚠️ 与上面两个天数**必须成对**（同一条理由：只给一半会让
               *   前端一半按旧口径、一半按新口径）。
               */
              return {
                windowDays: w.windowDays,
                imminentDays: w.imminentDays,
                imminentFloor: w.imminentFloor,
                expiringFloor: w.expiringFloor,
              }
              })(),
            } satisfies RpcCreditsBalancesResponse,
          }
        }

        // ⚠️ 2026-11-26 更正：豆包走**额度面板同款接口**，`quota/summary` 那条只是误判。
        //
        // 历史两层错误，都已作废：
        //   1. 2026-11-13 认定「豆包没有余额概念」⇒ 错，面板上有额度；
        //   2. 2026-11-22 认定 `quota/summary` 能读余额（实测 200，但登录态下 `data` 全空）
        //      ⇒ 也错，那个端点拿不到读数。
        //
        // 真相（抓面板原生请求核对）：余额在
        //   `POST /alice/commerce/sale/subscription/overview/`（body `{"product_line":"membership"}`）
        // 的 `data.quota_balance_overview` 里。故 `src/doubao-credits.ts` 的
        // `fetchDoubaoBalanceDetailed` 改打这条，下面的查表分派直接把真数字带回面板。
        // 注册表里仍保留 `credits.balance: true`（签到 claimAll 依赖它，两条硬不变式）。


        // ── 查表分派 ──
        // ⚠️ 表由 `registerJetHubEndpoints` 从 `auths` 现造（**不是**形参，
        //    见 `registerJetHubRpc` 的注释：第 5 个位置形参已在 2026-10-08
        //    设计复审 C1 中删除）。`src/index.ts` 另有一份**同源同构**的表挂在
        //    `ProviderRuntime.credits` 上，供 Task 5/8 的跨模块消费点读 ——
        //    两条接线的消费方不同，但用的是同一个工厂、同一批 auth 实例。
        const impl = creditsOf(credits, req.provider)
        if (impl === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${req.provider}` } }
        }
        // 写操作后的强刷不能复用领取前已在飞的旧查询；等待时保留缓存与成功值兜底。
        // 只等待本次余额目标，停用账号仍按原列表参与；普通读取不经过此屏障。
        if (req.force === true && req.afterMutation === true) {
          await balanceCacheOf()?.waitForPending(req.provider, accounts.map((account) => account.id))
        }
        // ⚠️ 包一层适配：runtime 的签名是 `(credential, call)`，
        //    `collectCreditBalances` 的入参签名是 `(credential, product)`。
        // ⚠️ `accountId` 经**逐账号**包装传入（Gitee issue IKLTZ2）：Gemini 要按
        //    账号取出口代理，故 `callContext` 必须是**每账号一份**而不是端点级
        //    单例 —— 共享单例会让所有账号都查到「最后一个」账号的代理。
        const values = await collectCreditBalances(accounts, undefined, {
          resolve: (ref) => ctx.credentials.resolve(ref),
          ...impl.fetchBalanceDetailed === undefined
            ? {}
            : {
                fetchBalanceDetailed: (credential, _product, accountId) =>
                  impl.fetchBalanceDetailed!(
                    credential,
                    accountId === undefined ? callContext : { ...callContext, accountId },
                  ),
              },
          ...impl.fetchBalance === undefined
            ? {}
            : {
                fetchBalance: (credential, _product, accountId) =>
                  impl.fetchBalance!(
                    credential,
                    accountId === undefined ? callContext : { ...callContext, accountId },
                  ),
              },
          // ⚠️ 回写共享读数（规格 §5.7）：`provider` 由本端点提供 —— 
          //    `collectCreditBalances` 自己不知道 provider（它的入参是账号数组）。
          ...balanceCacheOf() === undefined
            ? {}
            : {
                writeBalance: (accountId, balance, extra) =>
                  balanceCacheOf()!.write(req.provider, accountId, {
                    at: Date.now(),
                    value: balance,
                    ...extra === undefined ? {} : { extra },
                  }),
                /**
                 * ★ 载荷的 `force`（面板「刷新积分」按钮，2026-10-16 审计 P1-1）。
                 *
                 * ⚠️ 类型已补进 `RpcCreditsBalancesRequest`（`src/types.ts`），
                 *   故这里**按类型读**而不是 `(payload as {force?: unknown})` 强转 ——
                 *   强转会让「客户端根本没传」这件事在编译期完全看不出来。
                 */
                force: req.force === true,
                /**
                 * ★ **先吃共享读数**（2026-10-16，issue IKMCOO 缺陷 1 + 用户
                 * 「打开面板要很久，加载拿不到新数据应该读旧数据」）。
                 *
                 * ⚠️ `readStale` 内部会**真的取数**（命中则零网络），故此处是
                 *    「读一次共享读数（含兼顶）」，不是「只 peek」。
                 * ⚠️ **`force` 必须透传**：面板「刷新」按钮要绕过缓存（含兼顶）
                 *    强制回源 —— 漏传会让「刷新」退化成「读旧值」，用户点了没反应。
                 *    ⚠️ 该载荷此前**没有** `force` 字段（只有 `accountIds`），
                 *    这里按既有可选字段的同款读法解析，不改响应形状。
                 */
                readCachedBalance: async (accountId, readOptions) => {
                  // ⚠️ 判据**只用** `readOptions.force`（2026-10-16 审计 P1-1）：
                  //   原先这里 `|| payload.force === true` 兜底，看起来两条腿都通，
                  //   但上一行 `collectCreditBalances` 传的是**硬编码 `{}`**
                  //   ⇒ `readOptions.force` 恒 undefined ⇒ 那一腿恒假。
                  //   现在 `collectCreditBalances` 会透传 `deps.force`（见其定义），
                  //   而 `deps.force` 由下方 `force:` 注入 ⇒ 只有**一条**来源，
                  //   避免「两处判 force」再次漂移。
                  const forced = readOptions.force === true
                  const reading = await balanceCacheOf()!.readStale(
                    req.provider,
                    accountId,
                    // ⚠️ 槽里必须带凭据：`fetchBalanceReading` 靠它发请求
                    //    （`entry.credential === undefined` ⇒ 直接抛「凭据未提供」）。
                    { credential: await resolveCredentialForCache(accountId) },
                    { force: forced },
                  )
                  const mapped = cachedBalanceOf(reading, forced)
                  if (mapped === undefined) return undefined
                  /**
                   * ★★★ **记录「本次是否有账号来自磁盘缓存」**
                   *（2026-11-21，用于客户端决定要不要补读一次）。
                   *
                   * ## 为什么需要
                   *
                   * 磁盘缓存让重启后首屏从 1~2 秒降到毫秒级，代价是**首帧显示上次会话的旧值**。
                   * 服务端会 fire-and-forget 刷新，新值 1~2 秒后就绪 ——
                   * **但客户端不会自动重绘**（面板只在挂载/切 provider/手动刷新时读，
                   * 60 秒轮询此前只对 `modelscope` 生效）。
                   *
                   * ⇒ 用户实测：「重启后过 3 秒首次打开，显示的还是很旧的旧值」。
                   *
                   * ## 判据
                   *
                   * `reading.stale === true` **且** `reading.error === undefined`
                   * ⇒ 这是「磁盘缓存命中」（不是「上游失败兼顶」）。
                   *
                   * ⚠️ 后者（带 error 的 stale）不该触发补读 —— 上游已挂，
                   *   补读只会再失败一次、白打一轮请求。
                   */
                  if (reading.stale === true && reading.error === undefined) {
                    sawDiskCacheHit = true
                  }
                  return mapped
                },
              },
          warn: (msg) => ctx.logger?.warn?.(msg),
        })
        // ⚠️ 只有**按到期时间分桶**的渠道才回传窗口天数（判据是 registry 的
        //    `usesExpiryWindow`，不是「是不是 buddy」）—— 前端文案若写死 15
        //    会与真实判据不一致（用户看到「只烧 15 天内的」而实际按 31 天筛号）。
        //    ⚠️ 改成字段驱动后**行为不变**：登记的正是原先那四段硬编码的
        //    buddy 系 + TRAE + LobsterAI（loomy 刻意不在内 —— 它由服务端直接
        //    给两个命名池，没有窗口概念）。
        const usesWindow = descriptorOf(req.provider)?.usesExpiryWindow === true
        /**
         * ⚠️ 两个窗口**成对回传**（与上面 `credits.permanentLock` 同款）：
         * `imminentDays` 缺席会让前端把「临期窗口」退化成「总窗口」
         * ⇒ 面板的临期段恒 0。这是刻意的向后兼容，但同一份响应里不能只给一半。
         */
        const value: RpcCreditsBalancesResponse = usesWindow
          ? {
            accounts: values,
            /**
             * ★ **本次是否有账号来自磁盘缓存**（2026-11-21）。
             *
             * 客户端据此在 2~3 秒后**静默补读一次**（不上屏，用户明确要求
             * 「前端不显示任何信息」）。
             *
             * ⚠️ 为什么必须有它：磁盘缓存让首屏从 1~2 秒降到毫秒级，
             * 代价是首帧显示上次会话的旧值；服务端会 fire-and-forget 刷新，
             * 新值 1~2 秒就绪 —— **但客户端不会自动重绘**
             *（60 秒轮询此前只对 `modelscope` 生效）。
             *
             * ⇒ 用户实测：「重启后过 3 秒首次打开，显示的还是旧值」。
             */
            ...sawDiskCacheHit ? { fromCache: true } : {},
            // ★ per-provider 窗口（2026-11-19）：与选号路径同源。
            ...(() => {
              const w = resolveCreditWindow(req.provider, safeCreditWindowReader(pool))
              /**
               * ★★★ **两个积分阈值必须一起回传**（2026-11-27 上游审计 D2/D5）。
               *
               * ⚠️ 不回传的后果：客户端拿不到 ⇒ 回落 0 ⇒ **所有客户端档位判据
               *   都退化成「阈值关闭」** ⇒ 面板显示与实际选号分叉。
               * ⚠️ 与上面两个天数**必须成对**（同一条理由：只给一半会让
               *   前端一半按旧口径、一半按新口径）。
               */
              return {
                windowDays: w.windowDays,
                imminentDays: w.imminentDays,
                imminentFloor: w.imminentFloor,
                expiringFloor: w.expiringFloor,
              }
            })(),
          }
          : {
            accounts: values,
            ...sawDiskCacheHit ? { fromCache: true } : {},
          }
        return { ok: true, value }
      }

      // ── Cline「订阅额度」：官方额度窗口 + 请求记录 ──
      //
      // 参考实现：`github.com/codeOct/dsh-cline-pass` 的额度管理与请求记录部分。
      // 两者都用 Cline 网关自己的端点（不是本地记账），故与「余额」是三份
      // 互不相同的读数：余额答「还剩多少」，额度答「各时间窗用掉百分之几」，
      // 请求记录答「每一笔花了多少」。
      //
      // ⚠️ **两个端点都只认 Cline**（额度端点路径里的 `users/me` 与请求记录的
      // `usages` 都是 Cline 网关的形状）。别的 provider 一律 `bad-request` ——
      // 这正是「不要在 UI 上吞掉错误，而是不发起这个请求」那条既有约定的
      // 服务端一半（客户端另由 `supportsSubscriptionQuota` 门控）。
      case 'cline.quota': {
        const req = payload as RpcClineQuotaRequest
        if (typeof req.provider !== 'string' || req.provider !== CLINE.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${String(req.provider)}` } }
        }
        const accounts = await pool.listAccounts(req.provider)
        const values: RpcClineQuotaResponse['accounts'] = []
        for (const account of accounts) {
          const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
          if (!resolved) {
            values.push({
              accountId: account.id, nickname: account.nickname,
              ok: false, windows: [], error: '凭据未配置',
            })
            continue
          }
          let credential: ClineCredential
          try {
            credential = JSON.parse(resolved.value) as ClineCredential
          } catch {
            values.push({
              accountId: account.id, nickname: account.nickname,
              ok: false, windows: [], error: '凭据解析失败',
            })
            continue
          }
          const result = await fetchClineUsageLimits(credential, CLINE)
          values.push({
            accountId: account.id,
            nickname: account.nickname,
            ok: result.ok,
            windows: result.windows,
            // ⚠️ 失败时带上**具体原因**（含 HTTP 状态与网关文案），
            // 而不是笼统一句「查询失败」—— 面板要显示原因而非 0%。
            ...result.error === undefined ? {} : { error: result.error },
          })
        }
        return { ok: true, value: { accounts: values } satisfies RpcClineQuotaResponse }
      }

      case 'cline.requestLog': {
        const req = payload as RpcClineRequestLogRequest
        if (typeof req.provider !== 'string' || req.provider !== CLINE.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${String(req.provider)}` } }
        }
        if (typeof req.accountId !== 'string' || req.accountId.trim().length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'accountId 不能为空' } }
        }
        // 记录是**本插件自己发出的请求流水**(进程内存,重启即丢,见
        // src/cline-request-log.ts),不是网关的 /usages —— 后者记的是该账号
        // 在官方所有渠道的消费:没有延迟/首块时间,表格字段也对不齐参考实现。
        //
        // ⚠️ `accountId` 必传(按账号过滤)——「订阅额度」面板用**同一个**
        // 翻页索引同时切额度窗口与请求记录,两个区域必须看同一个账号。
        // ⚠️ 记录可能是**失败**行(error 有值):失败的请求是排查
        // 「为什么没回复」的第一线索,与成功行同表展示、错误消息随行给出。
        return {
          ok: true,
          value: {
            rows: readClineRequestHistory({ accountId: req.accountId, limit: req.limit }).map((row) => ({
              ts: row.ts,
              model: row.model,
              // ⚠️ **优先用网关报的真实上游渠道**（`alibaba` 等，见
              // `src/cline-routing.ts`）；它没报时才回落到模型命名空间
              // （`cline-pass` / `cline-free`）—— 后者是**订阅通道**
              // （甚至可能是厂商名），不是 serving channel，用户报障点正在于此。
              upstream: row.upstream.length > 0 ? row.upstream : clineUpstreamOf(row.model),
              // ⚠️ 必须透传「是否收到 usage」：表格据此把未知显示成 `—`,
              // 而不是 0（0 会被读成「瞬间完成、没花 token」）。
              usageReported: row.usageReported,
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
              ...row.cacheReadTokens !== undefined ? { cacheReadTokens: row.cacheReadTokens } : {},
              ...row.reasoningTokens !== undefined ? { reasoningTokens: row.reasoningTokens } : {},
              // 推理强度：空串也照传（展示层据「空串 ⇒ 不渲染那一行」判断，
              // 若在这里省略字段，前端就得同时处理 undefined 与 '' 两种缺省）。
              effort: row.effort,
              ttftMs: row.ttftMs,
              // ⚠️ 首个**正文**块耗时必须透传：展示层的「输出速率」拿它当分母
              // 起点（分子是正文 token 数）。缺了它速率会虚高到物理不可能的值
              // —— 用户报障的 `11814.8 t/s` 就是分子分母跨阶段的产物。
              ttfcMs: row.ttfcMs,
              totalMs: row.totalMs,
              ...row.error !== undefined ? { error: row.error } : {},
            })),
          } satisfies RpcClineRequestLogResponse,
        }
      }

      // ── CodeBuddy 限时补偿积分（2026-10-16 新增）──
      //
      // ⚠️ **不是签到**：这是一次性的限时活动（`end_time` 到期即作废）。
      //    本仓库对「一次性 / 有代价动作」的既有铁律是**默认不自动执行**
      //    （见 `buddy-growth.ts` 的 `runExotic`）。故这里只开两条**用户显式
      //    触发**的 RPC：
      //      ① `buddy.compensationStatus` —— 只读，面板挂载/刷新时调用；
      //      ② `buddy.claimCompensation` —— 写操作，**只由面板按钮触发**。
      //    **刻意不接进 `credits.claimAll` / auto-checkin**：那会把一次性动作
      //    变成每日自动执行，违反上面的约定（且收益只有一次）。
      //
      // ⚠️ 端点走 `webBase`（buddy = `www.workbuddy.cn`），不是推理站
      //    `copilot.tencent.com`（= `endpoint`）。三个 host 实测**均可达**，
      //    故这是**取舍**不是「只有一个能通」。见 `src/buddy-compensation.ts` 模块头。
      case 'buddy.compensationStatus': {
        const req = payload as RpcBuddyCompensationStatusRequest
        if (req.provider !== CODEBUDDY.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${String(req.provider)}` } }
        }
        if (typeof req.accountId !== 'string' || req.accountId.trim().length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'accountId 不能为空' } }
        }
        const accounts = await pool.listAccounts(CODEBUDDY.id)
        const account = accounts.find((entry) => entry.id === req.accountId)
        if (account === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `账号不存在：${req.accountId}` } }
        }
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (resolved === undefined) {
          return { ok: false, error: { code: 'bad-request', message: '凭据不可用，请先重新登录该账号' } }
        }
        let credential: BuddyCredential
        try {
          credential = JSON.parse(resolved.value) as BuddyCredential
        } catch {
          return { ok: false, error: { code: 'bad-request', message: '凭据解析失败' } }
        }
        const result = await fetchCompensationStatus(credential, CODEBUDDY)
        if (!result.ok) {
          // ⚠️ 失败**不包成 ok:true**（Issue IKJOZA 的铁律），且原文随行给出。
          return { ok: false, error: { code: 'bad-request', message: describeCompensationFailure(result.failure) } }
        }
        return {
          ok: true,
          value: {
            claimed: result.status.claimed,
            active: result.status.active,
            creditNum: result.status.creditNum,
            ...result.status.validityPeriod === undefined ? {} : { validityPeriod: result.status.validityPeriod },
            ...result.status.endTime === undefined ? {} : { endTime: result.status.endTime },
          } satisfies RpcBuddyCompensationStatusResponse,
        }
      }
      case 'buddy.claimCompensation': {
        const req = payload as RpcBuddyClaimCompensationRequest
        if (req.provider !== CODEBUDDY.id) {
          return { ok: false, error: { code: 'bad-request', message: `unsupported provider: ${String(req.provider)}` } }
        }
        if (typeof req.accountId !== 'string' || req.accountId.trim().length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'accountId 不能为空' } }
        }
        const accounts = await pool.listAccounts(CODEBUDDY.id)
        const account = accounts.find((entry) => entry.id === req.accountId)
        if (account === undefined) {
          return { ok: false, error: { code: 'bad-request', message: `账号不存在：${req.accountId}` } }
        }
        const resolved = await ctx.credentials.resolve(credentialRef(account.credentialRef))
        if (resolved === undefined) {
          return { ok: false, error: { code: 'bad-request', message: '凭据不可用，请先重新登录该账号' } }
        }
        let claimCredential: BuddyCredential
        try {
          claimCredential = JSON.parse(resolved.value) as BuddyCredential
        } catch {
          return { ok: false, error: { code: 'bad-request', message: '凭据解析失败' } }
        }
        const claimResult = await claimCompensation(claimCredential, CODEBUDDY)
        if (!claimResult.ok) {
          return { ok: false, error: { code: 'bad-request', message: describeCompensationFailure(claimResult.failure) } }
        }
        // ⚠️⚠️ **领取成功后必须让折算缓存失效**（2026-10-16 审计 P2-3）。
        //
        // 补偿领取改变的是**账号积分余额**，而聚合折算与 buddy 系共用
        // `src/aggregate-expiry.ts` 的折算缓存（TTL 60 秒、`UNUSABLE` 会被
        // 缓存更久）。不清的话用户点完「立即领取」会看到「领了但积分没涨」。
        //
        // ⚠️ 与 `credits.claimAll` 之后那次 `clearExpiryCache()`（见本函数的
        //    `fetch` 处理器，`jet-hub-rpc.ts:2634`）是**同一条铁律的两个入口**：
        //    任何让积分增加的写操作都必须让下游折算失效。
        //
        // ⚠️ **刻意不复用 `balanceCache.clear()`**：那是**整渠道**清空，会连带
        //    作废该渠道其它账号正在被徽标/面板用的读数（`balance-cache.ts:274`
        //    明确警告「别当成按渠道刷新的顺手动作」）。折算缓存才是这里真正
        //    会骗人的那一层，按既有入口清它足够。
        modelAdapters?.['aggregate']?.clearExpiryCache?.()
        return { ok: true, value: {} satisfies RpcBuddyClaimCompensationResponse }
      }

      // ── 模型列表可见性（黑名单开关）──
      //
      // 列表来自 `ctx.llm.listModels()`——**适配器播报的权威目录**，正是
      // 对话框模型选择器读的同一份数据（会话控制器的 buildModelCatalog）。
      // 这样设置页展示的模型集合与实际可选集合永远一致，不会出现
      // 「设置在某个模型上，选择器里却找不到它」。
      case 'model.list': {
        const req = payload as RpcModelListRequest
        const llm = llmServiceOf(ctx)
        if (llm === undefined) {
          return { ok: false, error: { code: 'bad-request', message: 'llm 服务不可用' } }
        }
        const catalogSource = modelAdapters !== undefined && Object.hasOwn(modelAdapters, req.provider)
          ? modelAdapters[req.provider]
          : undefined
        let models: Array<{ id: string; name: string; description?: string }>
        let refreshMode: RpcModelListResponse['refreshMode']
        try {
          if (req.force === true && catalogSource) {
            const refreshed = await refreshModels(req.provider, catalogSource, llm)
            models = refreshed.models
            refreshMode = refreshed.mode
          } else {
            models = await llm.listModels(req.provider)
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          return { ok: false, error: { code: 'bad-request', message: `读取模型列表失败：${reason}` } }
        }
        // 黑名单直接读账号池的进程内副本：开关写入后无需重建适配器，
        // 下一次 listModels 就会应用新的过滤结果。
        const disabledMap = pool.listDisabledModels(req.provider)
        // ⚠️⚠️ 「该供应商是否被整体关闭」（Gitee issue IKP8OF）：意图为真时
        // **每一条**模型都要显示成「已关闭」—— 与 `provider.status` 的 `closed`
        // 同一判据，否则两处自相矛盾（分组说关了、逐条开关都说开着）。
        // 纯内存同步读，零 IO（本端点已有同样的性能约束）。
        const providerClosed = pool.providerClosedFor(req.provider)
        // ⚠️ `llm.listModels()` 返回的目录**已被适配器过滤掉黑名单**：所有适配器
        // 的 listModels 内部都会实时 `filter(m => !disabledModelsFor(provider).has(m.id))`。
        // 若直接对这个结果回填 disabled，就形成闭环矛盾——`disabledMap` 里的键恰好是
        // `models` 中已被移除的那些元素，`.map()` 永远匹配不到它们，被关闭的
        // 模型连同它的开关一起从设置页消失，用户**再也无法重新打开**（只能手工
        // 编辑 settings.yaml）。这正是「关掉后彻底找不到该模型」的根因。
        //
        // 因此设置页的目录必须以**未过滤**的全量为准：
        // - 优先用适配器提供的 `listAllModels()`（不套黑名单，且带**最终展示名**，
        //   含倍率与同名消歧）；
        // - 它不存在时（外部/旧适配器）退化为「listModels 结果 + 黑名单补回裸 id」，
        //   此时关闭项只能显示 id（历史行为）。
        //
        // ⚠️ 展示名必须来自**不套黑名单**的全量目录而非裸 id：用户报障
        // 「关闭的就没有显示倍率，关闭的应该也显示倍率」—— 根因正是补回时只有
        // id 可用。适配器实例由 `registerJetHubRpc` 的 `modelAdapters` 传入
        // （DSH 的 `ctx.llm` 只保证 `listModels`，不透传自定义方法）。
        // 对话框模型选择器读的仍是过滤后的 `listModels`，可见性行为完全不变。
        /**
         * ⚠️ **不能裸取键**：`modelAdapters?.['__proto__']` 返回的是
         * `Object.prototype`（不是 `undefined`）⇒ `.listAllModels` 不是函数 ⇒ 抛错 ⇒
         * 被 RPC 层包成 `handler-failed`（用户看不懂）。
         * 也**不能**用 `try/catch` 兜底代替：那会把「provider 不存在」混成
         * 「读取模型列表失败」（错误归因）。
         */
        const all = catalogSource?.listAllModels()
        /**
         * ⚠️⚠️ **黑名单补回必须以上游目录为界**（真实缺陷，2026-10-27）。
         *
         * ## 缺陷形态
         *
         * 旧实现无条件把 `disabledMap` 里所有 `true` 的 id 补进设置页目录。
         * 于是**上游已下架**、但用户曾经关掉过的模型会**永久留在设置页**：
         * 灰显、能点「打开」，点开却必然 404（实测 `GLM-5` / `glm-5.3-flash`
         * 回 `InferHub.002002009.404 The model is not registered`）。
         *
         * 用户视角：这模型明明还在列表里、开关也能动，为什么一发就失败？
         * 而它既不是 `dead`（没有阳性请求失败记录）、也不在远端目录里 ——
         * 两条现有的「可解释」路径都覆盖不到它。
         *
         * ## ⚠️⚠️ 判据必须用 `listAllModels()`，**不能用 `models`**
         *
         * 这是本修法最容易搞反的一处：`llm.listModels()` 的结果**已被适配器按
         * 黑名单过滤**（见上方长注释）。若拿它当「在售集合」，那么**每一个被
         * 用户关掉的在售模型都不在其中** ⇒ 它们会被判成「已下架」⇒ 全部不再
         * 补回 ⇒ 用户关掉的模型从设置页集体消失、无法重新打开 ——
         * 那正是本端点**当初要修的那个缺陷**，等于把坑重新挖一遍。
         *
         * ⇒ 权威在售集合只能取 **`listAllModels()`**（不套黑名单的全量目录）。
         * 拿不到它（外部/旧适配器没有该方法）时，**放弃该判据**（照旧补回），
         * 宁可留着幽灵条目，也不让用户在售模型凭空消失。
         *
         * ## ⚠️⚠️ 但「拿得到 `listAllModels()`」**仍然不等于**「拿到了全量目录」
         * （2026-10-28 修，PR159 首版的缺口）
         *
         * 它在**冷缓存 / 远端降级**下返回的是各家**编译期兜底表**，而那是远端
         * 目录的**子集**（`model-catalog.ts` 的 `cached ?? config.syncCatalog()`；
         * Issue IKJW33 实测：`cline` 冷缓存只有 **3** 条、远端有 **460** 条）。
         *
         * 后果与本修复要治的病**同形但方向相反**：用户关掉的**在售**模型若恰好
         * 不在兜底表里（例如 codearts 近期新增、只存在于远端的 `glm-5.3` /
         * `kimi-k3`），会被判成「已下架」⇒ **从设置页彻底消失、再也打不开**。
         * 命中窗口很实在：远端拉取失败、离线启动、或刚重启还没拉到目录时。
         *
         * ⇒ 判据的前置条件必须是**适配器自报「这份目录确认来自远端完整读取」**
         * （{@link ModelCatalogSource.catalogConfirmedRemote}）。证明不了就放弃判据。
         * 这条正是本文件注释里那句原则的落地：「判据只能建立在**确认拿到全量目录**
         * 之上」—— 而「拿得到一份数组」不是「确认拿到全量」。
         *
         * | 形态 | 处置 |
         * |---|---|
         * | 自报确认远端 + `listAllModels()` 非空 | 补回时只补**仍在其中**的（本次要修的） |
         * | 自报**未**确认远端（false / 未实现） | **放弃判据**，照旧补回（保守；其余 14 家的默认行为） |
         * | `listAllModels()` 不可用（`undefined`） | 同样放弃判据 |
         * | 它返回空数组 | 同样放弃判据（空目录 = 无账号门控，不是「全部下架」） |
         *
         * ⚠️ 判据只能建立在「确认拿到全量目录」之上。拿「读不到」反推「已下架」
         * 正是本仓库 `dead-model-store.ts` 头注释明令禁止的「从残缺目录反推」。
         *
         * ⚠️ **不删用户数据**：这里只是**不显示**已下架条目，`disabledMap` 里的
         * 记录原样保留 —— 万一上游把模型重新上架，开关状态还在（用户不必重设）。
         */
        // ⚠️ 探测本身抛错一律按「未确认」处理（保守方向：宁可多留一个幽灵条目）。
        let confirmedRemote: boolean | undefined
        try {
          confirmedRemote = catalogSource?.catalogConfirmedRemote?.()
        } catch {
          confirmedRemote = undefined
        }
        const onSale = confirmedRemote === true && all !== undefined && all.length > 0
          // ⚠️ 取**两个来源的并集**（与 `fullCatalogIds` 同口径）：`listModels` 是
          //    被黑名单过滤过的远端目录，`listAllModels` 是不套黑名单的那份 ——
          //    任一来源里有它，就不能说它已下架。
          ? new Set([...models.map((model) => model.id), ...all.map((model) => model.id)])
          : undefined
        const stillOnSale = (id: string): boolean => onSale === undefined || onSale.has(id)
        let catalog: Array<ReturnType<ModelCatalogSource['listAllModels']>[number]>
        if (all !== undefined) {
          catalog = [...all]
          // ⚠️⚠️ **介绍必须在这里按 id 从 `listModels()` 补回来**（2026-11-18 双审计 + 真机复核，GitHub PR #115）。
          //
          // 症状：codearts 适配器**实现了** `listAllModels()` ⇒ 本分支恒被选中
          // （`catalog = [...all]` 是**整体替换**）⇒ 模型介绍在设置页里**永远看不到**，
          // 而宿主模型选择器（走 `listModels()`）那边是好的 —— 与 PR 声称的落点正好相反。
          //
          // 为什么不能改骨架的 `listAllModels()`：它的产出被
          // `tests/unit/model-catalog-parity.spec.ts` **逐字**锁着
          // 「只吐 id / name / isFree 三键（不透出 description）」——
          // 那是跨 provider 的目录契约（各家兜底表都走同一条路），
          // 为一家加字段会悄悄改掉所有家的产出形状；而且那条用例的 fixture
          // 恰好都不带 description ⇒ 改完**也不红**，比红更糟。
          //
          // ⇒ 修法落在**这一层**：两边都已在手（`all` = 契约三键、`models` = 带介绍），
          //   按 id 对上即可。**只补缺、不覆盖**：`listAllModels()` 将来若真的开始
          //   带介绍（或适配器自己给了更权威的值），一律以它为准。
          if (models.length > 0) {
            const described = new Map<string, string>()
            for (const model of models) {
              if (model.description !== undefined) described.set(model.id, model.description)
            }
            if (described.size > 0) {
              for (const entry of catalog) {
                const description = described.get(entry.id)
                if (description !== undefined && entry.description === undefined) {
                  entry.description = description
                }
              }
            }
          }
          // 全量目录里若仍有黑名单命中却缺失者，一并补上（保底，正常不会发生）。
          const known = new Set(catalog.map((model) => model.id))
          for (const id of Object.keys(disabledMap)) {
            if (disabledMap[id] === true && !known.has(id) && stillOnSale(id)) {
              catalog.push({ id, name: id })
            }
          }
        } else {
          const listedIds = new Set(models.map((model) => model.id))
          const filteredOut = Object.keys(disabledMap)
            .filter((id) => disabledMap[id] === true && !listedIds.has(id))
          catalog = [
            ...models.map((model) => ({
              id: model.id,
              name: model.name,
              // ⚠️ 介绍原样透传（缺失不落键）—— 本分支拿不到 `listAllModels()`，
              //    只能靠 `listModels()` 的条目，而它同样带 `description`
              //    （见 `model-catalog.ts` 的 `toModelInfo`）。
              ...model.description === undefined ? {} : { description: model.description },
            })),
            // 这些模型已被适配器过滤掉，拿不到原始 name，回退为 id。
            ...filteredOut.map((id) => ({ id, name: id })),
          ]
        }
        // ⚠️⚠️ 「已失效模型」必须**显式列出且可恢复**（2026-10-06 复审 !66 实测）。
        //
        // 背景：`withDeadModelPruning` 会把已失效模型从 `listModels` / `listAllModels`
        // 两侧剔除，于是它既不在 `all` 里、也不在 `disabledMap` 里 —— 上面的两条
        // 补回路径都救不回它。结果是**模型从设置页彻底消失，连开关都摸不着**，
        // 用户永远无法自行恢复（这正是上文 `withDeadModelPruning` 处列为必须避免的根因：
        // 「用户再也无法重新打开」）。
        //
        // ⇒ 这里把 dead 表里的 id 补回目录，并带上 `dead: true` 让客户端灰显 +
        // 提供「重新显示」入口（`model.clearDead`）。**方向必须与黑名单相反**：
        // 失效模型**永远**列出（哪怕被用户关着），否则用户没有恢复路径。
        const dead = deadModelIdsFor(req.provider)
        if (dead.size > 0) {
          const known = new Set(catalog.map((model) => model.id))
          for (const id of dead) {
            if (!known.has(id)) catalog.push({ id, name: id })
          }
        }
        /**
         * 「该模型只由 benefit（免费额度）通道提供」的**展示用**标记（IKJOF7）。
         *
         * ## 为什么要有它
         *
         * `glm-5.3-flash` 这类模型只按 benefit 通道注册（`src/models.ts` 的
         * `isCodeArtsBenefitModelKnown` 头注释记着实测：不带 `maas_type: benefit`
         * 回 `002002009.404 The model is not registered`）。纯积分制账号没有福利包
         * ⇒ 请求先带头上游回 `InferHub.4004.200`、插件自动降级去头重试、再回 404
         * ⇒ 用户看到的最终错误是「模型未注册」，与「模型名写错了」**同形**，
         * 完全看不出真正原因是「这个模型要走福利通道」（Gitee issue IKJOF7）。
         *
         * 设置页标一句「需福利包」就能把这条因果讲清楚，代价是一个字段。
         *
         * ## ⚠️ 判据必须用三态（`codeArtsBenefitModelIds`），不是二分
         *
         * 冷缓存 / 远端降级下集合是 `undefined`（**未确认**）—— 此时**必须什么
         * 都不标**。若用 `isCodeArtsBenefitModelKnown`（对「未确认」也返回 false）
         * 反着写、或把「不在集合里」当「不是 benefit 模型」显示成某种标记，
         * 都会在冷启动那一帧给**每一条**模型挂上错的判断。本端点在没有确认信息时
         * 的唯一正确输出是「不标记」。
         *
         * ## ⚠️ 只对 codearts 生效
         *
         * benefit 是 codearts 独占的概念（`opengw gateway/config` 的 `result.models`）。
         * 其余 14 家的 `provider` 走到这里一律不带该字段 —— 不写 `false`、不写
         * `undefined` 以外的任何值，让「不适用」与「确认不需要福利包」在字段层面
         * 也保持可区分（与 `isFree` 的「未知不编造」同一约定）。
         */
        const benefitOnlyIds = req.provider === 'codearts' ? codeArtsBenefitModelIds() : undefined
        const value: RpcModelListResponse = {
          ...(refreshMode ? { refreshMode } : {}),
          models: catalog.map((model) => ({
            id: model.id,
            name: model.name,
            ...model.accountRestrictions?.length ? { accountRestrictions: model.accountRestrictions } : {},
            // ⚠️ 模型介绍**照实透传**（2026-11-17）：只有适配器真读到才写，
            //    缺失时不落键 ⇒ 客户端保持旧布局（不画空的第二行）。
            //    ⚠️ 文案不改写，也不据它推断活动（见 `types.ts` 的字段注释）。
            ...model.description === undefined ? {} : { description: model.description },
            // ⚠️⚠️ **「供应商整体关闭」意图为真 ⇒ 每条都显示为已关闭**（IKP8OF）。
            // 否则设置页与 `provider.status` 自相矛盾：分组说「已关闭」，
            // 而这里每条开关都显示「已打开」（意图关闭的模型**不在**黑名单里，
            // 那正是本 issue 的成因）。用户据此会以为开关坏了。
            // ⚠️ 打开任意一条即清除意图（见 `AccountPool` 的三个打开入口），
            //    故这里的「全关」显示是**可操作**的，不是死状态。
            disabled: providerClosed || disabledMap[model.id] === true,
            // ⚠️ **照实透传**：缺失即 false，**不推导**（黑名单命中也算用户主动关的，
            // 不是失效）。客户端据它灰显并显示「重新显示」按钮。
            dead: dead.has(model.id),
            // ⚠️ 免费标记**照原样透传，缺失就不写**（不编造 `false`）：Jet Hub 的
            // 模型列表按「计费/来源」分组，把「适配器没报」当成「按量计费」是
            // 保守归组，但字段本身仍保持「未知」语义（与全仓约定一致）。
            ...model.isFree === undefined ? {} : { isFree: model.isFree },
            // ⚠️ 同上：只有**确认**它在该集合里才写 `true`；未确认 / 确认不在 /
            //    非 codearts ⇒ 字段彻底缺席（不写 `false`）。
            ...benefitOnlyIds !== undefined && benefitOnlyIds.includes(model.id)
              ? { benefitOnly: true }
              : {},
          })),
        }
        return { ok: true, value }
      }

      // ★ 全部渠道的**未决**活动候选（方案 A：模型选择器那行悬停的数据来源）。
      //
      // ## 为什么必须有这条路由
      //
      // 宿主徽标契约只有 `{ text, tone }`（实测 dsh-llm 0.2.2-rc.3：badge 白名单只
      // 写出这两格，`hover` / `tooltip` / `title` 在该文件里各 0 次命中），而上游那句
      // 活动说明 + 有效期 + 每日时段是**另外的字段**。`conversation.input.model.label`
      // 是 `single` 槽，占位者要替**所有** provider 画行 ⇒ 它必须一次拿到全部候选。
      //
      // ## 三条判据
      //
      // 1. **一次调用返回全部渠道**，不带 provider 参数：选择器一次渲染要覆盖
      //    20+ 个分组，逐家发请求会打爆 RPC 通道。
      // 2. **未实现该方法的适配器直接跳过**（不报错、不占键）：其余 12 家没有活动
      //    数组，客户端因此对它们回落到宿主自己的徽标数据面 —— 与加这条路由之前
      //    逐字节一致。
      // 3. **单个适配器抛错不许带走整批**：本调用跑在渲染路径上，一家坏 = 全部
      //    悬停消失是不可接受的；该家记一次 warn 后跳过（与 `credits.balances`
      //    那处「任一账号异常会冒泡到外层 catch」的取向**刻意相反**，那里是批量
      //    写操作必须整体失败，这里是只读展示）。
      //
      // ⚠️ 交出去的是**未决候选**（`ModelPromotion` 原样，字段全是 JSON 原生类型）,
      //    不是挑好的徽标：把徽标在装配时刻定死并缓存正是 issue #101 要修的形态。
      //    渲染侧每次读自己的时钟 ⇒ 跨过窗口边界那一分钟，行上的徽标自己会变。
      case 'promotion.candidates': {
        const providers: Record<string, PromotionCandidateRow[]> = {}
        for (const [provider, adapter] of Object.entries(modelAdapters ?? {})) {
          if (!Object.hasOwn(modelAdapters!, provider)) continue
          const read = adapter.promotionCandidates
          if (typeof read !== 'function') continue
          try {
            const rows = read.call(adapter)
            if (rows.length > 0) providers[provider] = [...rows]
          } catch (error: unknown) {
            ctx.logger?.warn?.(`[jet-hub] ${provider} 的活动候选读取失败，该渠道本次无悬停: ${String(error)}`)
          }
        }
        return { ok: true, value: { providers } }
      }

      // 打开/关闭某个模型。写入后**不重建适配器**：适配器的 listModels 每次
      // 都直接读账号池的黑名单，因此下一次调用即返回新目录。
      //
      // ⚠️ 但「适配器立刻返回新目录」**不等于**「界面立刻更新」—— 客户端把
      // `modelCatalog` 的响应缓存在带 `status === 'ready'` 短路的 store 里，
      // 只在转发事件上失效（详见下方 emit 的注释）。不广播就等于开关只写进了
      // 磁盘、界面一直显示旧目录。
      case 'model.setDisabled': {
        const req = payload as RpcModelSetDisabledRequest
        if (typeof req.provider !== 'string' || typeof req.modelId !== 'string' || req.modelId.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 与 modelId 必填' } }
        }
        // ⚠️ 目录必须在写入**之前**读：关闭一个目录内的模型后，它会被
        // `listModels()` 过滤掉，写完再读就把它误判成「不在目录」。
        // ⚠️ 黑名单**不在这里取** —— `readableCatalogIds` 会在 `await` 之后
        //    自己读（理由见其注释：提前取会与写入时刻错开、导致误报「没有变更」）。
        const { known } = await readableCatalogIds(ctx, pool, modelAdapters, req.provider)
        await pool.setModelDisabled(req.provider, req.modelId, req.disabled === true)
        ctx.logger.info(
          `[jet-hub] ${req.disabled === true ? '关闭' : '打开'}模型 ${req.provider}/${req.modelId}`,
        )
        // 必须广播：否则开关只写进磁盘、界面一直显示旧目录（成因见该函数注释）。
        broadcastCatalogChanged(ctx)
        // ⚠️⚠️ 用户主动改目录相关的设置 ⇒ 该 provider 的目录读数**立即**失效，
        // 否则要等满 20 分钟才看到效果（规格 §6 的正确性要求，不是优化）。
        // ⚠️ 必须排在**写入之后**：失败路径（参数校验 `return`、或上面写入抛错）
        // 一个字都没改，此时失效只会白打一次上游。
        // ⚠️ `model.setDisabledMany`（按分组批量开关）**也已接线** —— 它是同一类
        // 写入端点（同一张黑名单），不接线的症状与单条开关逐字相同。
        invalidateCatalogCache(req.provider)
        const disabledModels = pool.listDisabledModels(req.provider)
        // ⚠️⚠️ **静默空操作必须留痕**（Issue IKJW33）：对已从上游目录消失的 id
        // 开关时，旧实现返回「成功」却什么都没发生、且零警告。写入语义不变，
        // 只在响应里补 warnings 说明真相（判据与取舍见 `catalogWarnings`）。
        const warnings = catalogWarnings(
          known, req.provider, [req.modelId], req.disabled === true,
        )
        if (warnings.length > 0) ctx.logger.warn(`[jet-hub] ${warnings.join(' ')}`)
        const value: RpcModelSetDisabledResponse = {
          provider: req.provider,
          disabledModels,
          ...warnings.length > 0 ? { warnings } : {},
        }
        return { ok: true, value }
      }

      /**
       * 把模型从「已失效」表里移除，让它重新出现在目录中。
       *
       * ## 为什么必须有这个端点（2026-10-06 复审 !66 确认）
       *
       * 失效记录的唯一自愈路径是 TTL 过期（默认 30 天）—— 因为模型被剔除后用户
       * **选不到**，不可能靠「再成功一次」触发清除。所以**误判一次 = 该模型被
       * 藏 30 天且用户毫无办法**，这与 Jet Hub 已有的模型开关完全不对等
       * （用户能一键关，却不能一键复活）。
       *
       * ⚠️ **不动黑名单**：`disabledModels` 是用户主动选择，失效表是系统推断，
       * 两者必须分开清除 —— 否则「重新显示」会顺带打开用户特意关着的模型。
       *
       * ⚠️ `modelId` **没有默认值**：传 `""`/非字符串一律拒绝（避免字段名写错
       * 导致「静默清空全表」）。省略该字段才是「清空该 provider 全部」。
       */
      case 'model.clearDead': {
        const req = payload as RpcModelClearDeadRequest
        if (typeof req.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        if (req.modelId !== undefined && (typeof req.modelId !== 'string' || req.modelId.length === 0)) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'modelId 必须是非空字符串，或省略以恢复全部' },
          }
        }
        const removed = clearDeadModels(req.provider, req.modelId)
        // 必须广播：与三个开关端点同约定，否则客户端目录（`llm/adapters-updated`
        // 三个触发源之一）不复位，用户点了「重新显示」界面却不动。
        broadcastCatalogChanged(ctx)
        // ⚠️ 用户主动改了目录相关的设置 ⇒ 该 provider 的目录读数**立即**失效
        //（规格 §6 的正确性要求，见 `invalidateCatalogCache`）。排在写入之后。
        invalidateCatalogCache(req.provider)
        ctx.logger.info(
          `[jet-hub] 恢复 ${removed} 个失效模型：${req.provider}`
          + `${req.modelId === undefined ? '' : `/${req.modelId}`}`,
        )
        const value: RpcModelClearDeadResponse = {
          provider: req.provider,
          deadModels: [...deadModelIdsFor(req.provider)],
        }
        return { ok: true, value }
      }

      /**
       * 批量打开/关闭**指定的一批**模型（Jet Hub 模型列表里「按分组」的
       * 本组全开 / 本组全关）。
       *
       * ⚠️ **不能复用 `model.setAllDisabled`**：那个的范围是「该 provider 的
       * 全部模型」，且打开方向会清空整张黑名单（含用户特意关着的其它组）。
       * 分组开关只动本组的 id，故服务端需要一个「按子集清除」的路径
       * （`AccountPool.clearModelsDisabled`）。
       *
       * 与另外两个开关端点同约定：`disabled` 不做默认值猜测、只落盘一次、
       * 只广播一次（逐条调用会写 N 次文档、广播 N 次）。
       */
      case 'model.setDisabledMany': {
        const req = payload as RpcModelSetDisabledManyRequest
        if (
          typeof req.provider !== 'string' || req.provider.length === 0
          || !Array.isArray(req.modelIds)
          || typeof req.disabled !== 'boolean'
        ) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'provider、modelIds（数组）与 disabled（布尔）必填' },
          }
        }
        // 去重 + 剔除非字符串/空串：前端按组传 id，重复项或脏值只会白写一次文档。
        const ids = [...new Set(req.modelIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        if (ids.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'modelIds 不能为空' } }
        }
        // 同单条端点：目录必须在写入**之前**读（关闭方向会让 `listModels()`
        // 过滤掉这些 id）；黑名单由 `readableCatalogIds` 在 `await` 之后自取。
        const { known, catalog } = await readableCatalogIds(ctx, pool, modelAdapters, req.provider)
        if (req.disabled) {
          /**
           * ⚠️⚠️ **关闭方向必须补设「供应商关闭」意图**（本仓补丁，2026-11-05）。
           *
           * ## 缺陷形态（与 `model.setAllDisabled` 的 IKP8OF 同一个症状的**第三个入口**）
           *
           * 宿主的「供应商开关」与 `provider.status` 是**两套持久语义**：
           *
           * - 开关写的是「黑名单 + 关闭意图」两份状态；
           * - `provider.status` 的 `closed` 判据是 `total > 0 && disabled === total`
           *   （`total` 取自 `listAllModels()`，**含被过滤掉的 id**）。
           *
           * 本端点原实现只写黑名单、**从不落意图**。于是：
           *
           * 1. 模型列表弹窗把该家**全部**模型按「未勾选」全传进来 ⇒ 黑名单写满全量；
           * 2. 此刻 `provider.status` 报 `closed: true`（`disabled === total`），
           *    但 `providerClosed[provider]` 仍是 `false`；
           * 3. 用户看到「全部已关闭」，点「打开供应商」—— 走
           *    `clearModelsWithProviderClosed`，它按**意图**决定清哪家 ⇒ 清不到；
           * 4. 弹窗重新打开，34 个模型仍全显示「已在 Jet Hub 关闭」、勾选数 0；
           * 5. 再点保存 ⇒ 又全传一次。**死循环，用户没有任何出口。**
           *
           * 实测（2026-11-05，本机）：黑名单 29 家 / 1005 条全 `true`，而
           * `providerClosed` 只有 2 家（那两家恰好是账号全停用、走
           * `provider.setEnabled(false)` 关闭的）。历史备份从 830 → 920 → 1005
           * 一路上涨，说明每保存一次就把当时目录里的全部模型加进黑名单。
           *
           * ## 判据：黑名单**覆盖该家全量目录** ⇒ 语义上等价于「关闭供应商」
           *
           * ⚠️ **必须用 `catalog.ids`（`fullCatalogIds` 的纯净并集）**，
           *    不能用 `known` —— 后者已经把黑名单里的 id 并回去了（为了清理历史
           *    死键），拿它判「全量覆盖」**恒真**，等于「关一个模型就关掉整个
           *    供应商」。两者不可混用，见 `readableCatalogIds` 的 `@returns`。
           *
           * ⚠️ **目录不完整（`complete === false`）时不猜** —— 宁可少设一次
           *    意图，也不能拿残缺目录把供应商误关掉（与 `setAllDisabled` 的同名
           *    守卫同源）。`catalog.ids.length > 0` 同理防「空目录 ⇒ every 恒真」。
           *
           * ⚠️ **未覆盖全量时走原路径，一个字节都不变** —— 用户只是关掉了某几个
           *    分组，那与「关闭供应商」是两件事（`setAllDisabled` 的
           *    `closeProvider` 注释也这么写：模型级批量关闭不得顺带关供应商）。
           *
           * ⚠️ **黑名单与意图必须同一次落盘** —— `writeModelsWithProviderClosed`
           *    内部合并好两份状态后只 `queueStoreSave()` 一次；分两次写会留下
           *    「黑名单满了、意图没写」的半套状态，重启后静默复发。
           */
          const disabledBefore = pool.listDisabledModels(req.provider)
          const after: Record<string, boolean> = { ...disabledBefore }
          for (const id of ids) after[id] = true
          const coversAll = catalog.complete
            && catalog.ids.length > 0
            && catalog.ids.every((id) => after[id] === true)
          if (coversAll) {
            await pool.writeModelsWithProviderClosed(req.provider, ids, true)
            ctx.logger.info(
              `[jet-hub] ${req.provider} 的黑名单已覆盖全量目录（${catalog.ids.length} 个），`
              + '同时落「供应商关闭」意图',
            )
          } else {
            await pool.setModelsDisabled(req.provider, ids)
          }
        } else {
          await pool.clearModelsDisabled(req.provider, ids)
        }
        ctx.logger.info(
          `[jet-hub] ${req.disabled ? '关闭' : '打开'} ${req.provider} 的 ${ids.length} 个模型（按分组）`,
        )
        // 与其它开关端点一致：必须广播，否则界面一直显示旧目录。
        broadcastCatalogChanged(ctx)
        // ⚠️ **本处是 brief 那 6 处之外的同一类写入端点**（第 7 处）：
        //    它写的是同一张黑名单（只是按分组批量），用户点「本组全关」之后
        //    同样会撞上「最坏等满 20 分钟」—— 不接线的症状与单条开关**逐字相同**。
        //    刻意补上（brief 的 6 处是“已核实到行”的清单，不是“只许这 6 处”）。
        invalidateCatalogCache(req.provider)
        const disabledModels = pool.listDisabledModels(req.provider)
        // 与单条端点同约定：目录外的 id 必须留痕（Issue IKJW33）。
        const warnings = catalogWarnings(known, req.provider, ids, req.disabled)
        if (warnings.length > 0) ctx.logger.warn(`[jet-hub] ${warnings.join(' ')}`)
        const value: RpcModelSetDisabledManyResponse = {
          provider: req.provider,
          disabledModels,
          ...warnings.length > 0 ? { warnings } : {},
        }
        return { ok: true, value }
      }

      /**
       * 批量打开/关闭某 provider 的全部模型（Jet Hub 模型列表的
       * 「打开全部 / 关闭全部」）。
       *
       * 两个方向的语义**刻意不对称**（需求明确规定）：
       *
       * - `disabled: true`（关闭全部）：按**当前目录**逐项加入黑名单，故需要读
       *   模型目录。目录优先取适配器的 `listAllModels()`（不套黑名单的全量目录，
       *   与 `model.list` 同源），缺失时退化为 `llm.listModels()`。
       * - `disabled: false`（打开全部）：直接清空该 provider 的黑名单条目，
       *   **不读目录** —— 这样「曾被关闭、后来从服务端目录里下线」的历史遗留键
       *   才能被清掉（按目录删的话它们永远留在配置里）。
       *
       * 为什么不做成前端循环调用 `model.setDisabled`：那会发 N 次请求、写 N 次
       * 完整文档、广播 N 次 `llm/adapters-updated`，且中途失败会留下「关了一半」
       * 的黑名单。批量端点只落盘一次、只广播一次。
       */
      case 'model.setAllDisabled': {
        const req = payload as RpcModelSetAllDisabledRequest
        // ⚠️ `disabled` **不做默认值猜测**：缺失或非布尔一律拒绝。默认成 true 会
        // 让一次字段名写错的前端改动静默关闭用户全部模型；默认成 false 则反向
        // 静默打开 —— 两个方向都是灾难性且难察觉的。
        if (typeof req.provider !== 'string' || typeof req.disabled !== 'boolean') {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'provider 与 disabled（布尔）必填' },
          }
        }
        /**
         * 全量目录（关闭方向用它写黑名单；两个方向都用它算 `warnings`）。
         *
         * ⚠️ 打开方向**不读目录**（见该分支的注释：目录故障时用户仍应能全打开）⇒
         * `catalog` 在打开方向可能是 `undefined`，`warnings` 随之为空 —— 这是
         * **正确**的（打开方向的 warnings 只在「这个 id 已从上游消失」时才有意义，
         * 而那恰恰需要目录才能判定）。
         */
        const catalog = req.disabled
          ? await fullCatalogIds(ctx, modelAdapters, req.provider)
          : undefined
        if (req.disabled && catalog !== undefined) {
          // 关闭全部：先取全量目录，再一次性写入黑名单。
          // ⚠️⚠️ **判据顺序是语义的一部分**，五条分支按「能否在目录不完整时
          // 安全作答」从强到弱排列（下面逐条给理由，别重排）：
          //
          // 1. **远端读失败**（超时/抛错/无 llm 服务）⇒ 拒绝且不落盘。
          //    瞬态故障下拿兜底子集写黑名单正是 IKJW33 修的「显示已关闭而几百个
          //    模型仍可选」—— 这个守卫**原样保留**。
          if (catalog.remoteError !== undefined) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `没有可关闭的模型：${catalog.remoteError}`,
              },
            }
          }
          // 2. **并集为空** ⇒ 适配器目录里都没有该 provider 的模型，真没东西可关。
          //    文案与 `provider.setEnabled` 的同名分支**逐字同构**。
          if (catalog.ids.length === 0) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: '该供应商没有可关闭的模型，未做任何变更',
              },
            }
          }
          const disabledBefore = pool.listDisabledModels(req.provider)
          const pending = catalog.ids.filter((id) => disabledBefore[id] !== true)
          // 3. ⚠️⚠️ **幂等短路：并集里的 id 已全部在黑名单里 ⇒ 无事可做，直接成功**
          //    —— 此时**不需要**完整目录也能安全作答（什么都不写，就不存在
          //    「写出不完整黑名单」的风险）。
          //
          //    为什么必须有这条（真实缺陷，2026-08）：`complete` 的定义是「远端读到
          //    且**非空**」，而「**全部模型都已关闭**」时 `listModels()` 会被黑名单
          //    过滤成 `[]`（`createModelCatalog.listModels` 的
          //    `listed = all.filter(entry => !disabled.has(entry.id))`）⇒
          //    `complete === false`。于是用户在**已经全关**的状态下再点一次
          //    「关闭全部」（或在模型列表里确认一下），会得到
          //    「该供应商没有可关闭的模型」——而它明明有 N 个、只是都已关。
          //    ⚠️ 该形态与「无账号门控」在 `fullCatalogIds` 里**完全同形**
          //    （都是 `remoteIds === []` 且无 `remoteError`），**无法**靠目录侧区分，
          //    故判据只能建在「黑名单已覆盖并集」这个**结果**上。
          //    ⚠️ 前端联动路径会命中它：停用最后一个账号时问「是否同时关闭它的
          //    全部模型」，若模型此前已全关，用户会看到误导告警
          //    「账号已停用，但关闭模型失败：该供应商没有可关闭的模型」。
          if (pending.length === 0) {
            ctx.logger.info(
              `[jet-hub] ${req.provider} 的全部 ${catalog.ids.length} 个模型本就已关闭，无变更`,
            )
          } else if (!catalog.complete && req.closeProvider === false
            && catalog.notReady === undefined) {
            /**
             * ⚠️⚠️ **模型列表屏的「全关」在「供应商没有账号」时不能拒绝**（2026-11-04 真机报障）。
             *
             * 症状（用户原话「部分供应商全关按钮异常」）：模型列表屏上 Codeoly (Unity)
             * 明明显示「5 个 · 已关闭 0」、五个开关全蓝，点「全关」却报
             * 「该供应商没有可关闭的模型，未做任何变更」——**界面与报错自相矛盾**。
             *
             * 成因：该供应商**没有登录账号** ⇒ `llm.listModels()` 被目录门控成 `[]`
             * ⇒ `complete = remoteIds.length > 0 = false` ⇒ 落到「目录不完整 ⇒ 拒绝」。
             * 而界面上那 5 个模型来自适配器**兜底表**（`adapterIds`），`catalog.ids`
             * 本来就是这 5 个 —— 用户要关的正是它们。
             *
             * 为什么这一格**可以**放行（与 IKJW33 不矛盾）：
             * - IKJW33 的缺陷形态是「写完整黑名单 + 落**关闭意图**」⇒ `provider.status`
             *   此后报「已关闭」，而上游其实还有几百个模型可选。本分支落的是
             *   `closeProvider === false`（模型列表屏**从不**写意图，见下面 else 分支
             *   的注释）⇒ `provider.status` 仍按同一份兜底表算「5 个 · 已关闭 5」，
             *   **状态与事实一致**。
             * - 用户看不到的模型不会被误报成已关闭；将来登录后新增的模型仍是打开的，
             *   用户可以再点一次「全关」。
             *
             * ⚠️ **`notReady` 一格必须排除**：那是「远端读到了、但目录还没推导完」
             * （聚合冷启动），此时「可见项」本身是残的，写黑名单会把状态搞错。
             * ⚠️ `remoteError`（分支 1 已拦）不放行：那是真的读失败，重试可能就好，
             * 不该写下一份可能残缺的黑名单。
             */
            // ⚠️ 第三参是 `'keep'` **不是** `false`（2026-11-04 修）：
            //    `false` 的语义是「删掉该供应商已有的关闭意图」，而本屏从不设置
            //    意图 ⇒ 传 `false` 会**删除用户在别处设好的关闭状态**
            //    （用户报障「关闭供应商后随更新变回启用」就是这个）。
            await pool.writeModelsWithProviderClosed(req.provider, pending, 'keep')
            ctx.logger.info(
              `[jet-hub] 关闭 ${req.provider} 的 ${pending.length} 个模型`
              + '（目录不完整：该供应商未登录或远端无可读目录，只关当前可见项、不动供应商关闭意图）',
            )
          } else if (!catalog.complete) {
            // 4. **有新增项但目录不完整** ⇒ 拒绝且不落盘。
            //    ⚠️ 必须排在幂等短路**之后**：先判它会让第 3 条那个正常形态
            //    被误拒（即上面记的那个真实缺陷）。而判据仍用 `complete`
            //    （不是 `ids` 是否为空）—— 冷缓存下兜底表会让并集看起来非空，
            //    而它只是**子集**，据此写黑名单正是本 issue 的原始缺陷。
            //    ⚠️ 文案与 `provider.setEnabled` **逐字同构**：`remoteError` 有值
            //    = 「**读不到**」（已在第 1 条拦下）；无值 = 「**没账号**」（去登录）。
            // ⚠️⚠️ **冷帧必须与「无账号」分开说**（二审 P2-1，行为级探针 S4b 实测）：
            //    `notReady` 有值 = 聚合目录**还在后台推导**，用户动作是「等一下再点」；
            //    而「没账号」的动作是「去登录」。两者动作不同 ⇒ 文案不能合并，
            //    否则冷帧下界面明明列着 5 个模型、报错却说「没有可关闭的模型」。
            //    `provider.setEnabled` 早就分开说了（见它自己的 `notReady` 分支），
            //    本端点此前漏了 —— 同一份数据、两个端点、两套文案。
            if (catalog.notReady !== undefined) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: `聚合目录尚未读取完成（${catalog.notReady}），`
                    + '为避免只关闭一部分模型，本次未做任何变更。请稍后重试。',
                },
              }
            }
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: '该供应商没有可关闭的模型，未做任何变更',
              },
            }
          } else {
            // ⚠️⚠️ **「关闭全部模型」也必须落「关闭意图」**（Gitee issue IKP8OF，
            // 对抗审计打穿：这是同一症状的**第二个入口**）。
            //
            // 判据是**语义同构**：作者已把「逐条关光 ⇒ 算已关闭」列为必须保留的
            // 既有语义（`provider.status` 的派生腿 + 反向用例）。那么
            // 「一次性关光全部」是同一语义的**批量形态**，它同样必须抗目录增长 ——
            // 否则用户点「关闭全部模型」后，目录一变长就翻回「已打开」且新模型可选，
            // 而点「关闭供应商」不会。**两个按钮给出不同的持久语义**，且无任何提示。
            //
            // ⚠️ 与关闭方向同理，**黑名单与意图必须同一次落盘**
            //   （见 `writeModelsWithProviderClosed` 的注释：分两次会留下半套状态）。
            //
            // ⚠️⚠️ **但「是否落意图」由 `closeProvider` 决定**（2026-10-21 合并审计
            //   发现，阻断级）：默认 `true` 保持既有语义（「关闭全部模型」≡
            //   「关闭该供应商」），而**模型级**的批量关闭（PR !120 的「模型列表」
            //   统一管理屏）传 `false` ⇒ 只改黑名单、不落意图。
            //
            //   ⇒ 否则用户在模型列表屏点一次「全关」（只想关这家模型）会把**整个
            //   供应商**也关掉（`provider.status` 报 closed、选择器里一个模型都没有）
            //   ；再打开**任意一个**模型，供应商又被顺带打开（`setModelDisabled` 的
            //   打开方向会清意图）⇒ 两头都与用户意图相反，且**零提示**。
            // ⚠️⚠️ 第三参 **`'keep'` 而不是 `false`**（2026-11-04 真机报障修复）。
            //
            // 上一行的注释说的是「**不落**意图」，而 `false` 的实现是
            // **`delete providerClosed[provider]`** —— 两回事：
            // - 「不落」= 不设置；
            // - `false` = **主动删除**用户已经设好的意图。
            //
            // 用户报障的完整链条（实测现场：`providerClosed` 只剩 `{accio:true}`）：
            // ```
            // ① 点「关闭供应商」 ⇒ providerClosed={X:true} + 全量黑名单  ← 本来稳定
            // ② 之后在模型列表屏对 X 点一次「全关」 ⇒ 本行传 false ⇒ 意图被删
            // ③ 插件更新 / 目录变长 ⇒ 派生判据 disabled!==total ⇒ 翻回「启用」
            // ```
            // ⇒ 用户看到「关闭过的供应商自己变回启用」，且无任何提示。
            await pool.writeModelsWithProviderClosed(
              req.provider,
              pending,
              req.closeProvider !== false ? true : 'keep',
            )
            ctx.logger.info(
              `[jet-hub] 关闭 ${req.provider} 的 ${pending.length} 个模型`
              + (req.closeProvider !== false ? '' : '（不动供应商关闭意图）'),
            )
          }
        } else {
          // 打开全部：纯本地操作，不读目录 —— 目录故障时用户仍应能把开关全打开。
          // ⚠️ `clearDisabledModels` 内部会清「关闭意图」（见 `AccountPool` 的三个
          // 打开入口收口），故这里不需要额外调用。
          await pool.clearDisabledModels(req.provider)
          ctx.logger.info(`[jet-hub] 打开 ${req.provider} 的全部模型`)
        }
        // 只广播一次：批量不等于逐条广播。
        broadcastCatalogChanged(ctx)
        // ⚠️ 用户主动改了目录相关的设置 ⇒ 该 provider 的目录读数**立即**失效
        //（规格 §6 的正确性要求，见 `invalidateCatalogCache`）。
        // ⚠️ 排在**所有失败 `return` 之后**：上面四条拒绝分支一个字都没写，
        // 那时失效只会白打一次上游。
        // ⚠️ 命中「本就已全部关闭」的幂等短路时也照样失效一次 —— 那是用户点了一个
        // 开关、期望看到最新的代价（一次上游目录读取），比「界面纹丝不动」划算。
        invalidateCatalogCache(req.provider)
        /**
         * ⚠️⚠️ **本端点的 `warnings` 恒为空，这是正确的**（2026-10-21 合并审计定论）。
         *
         * ⚠️ 合并审计最初建议「批量路径也调 `catalogWarnings`」—— **实测证明那是死代码**：
         * `catalogWarnings` 的判据是「`ids` 里不在 `known` 的」，而本端点传的 `ids`
         * 本就是 `catalog.ids`，而 `readableCatalogIds` 的 `known` 是
         * `new Set(catalog.ids)` **并回黑名单** ⇒ `known ⊇ catalog.ids` **恒成立**
         * ⇒ `missing` 恒为空 ⇒ warnings 恒 `[]`。
         *
         * ⇒ 而这正是**语义正确**的：批量关闭的对象是「目录里的全部模型」——它们
         * **本来就在目录里**，不存在「关了但没有效果」的那个 id（那是**逐条开关**
         * 的语义）。所以批量路径**无事可警告**。
         *
         * ⚠️ 不能把它拿来给「已下架的模型」报警：失效模型被 `withDeadModelPruning`
         * 剔除、但 `model.list` 又把它们补回目录（带 `dead:true`）⇒ 它们**不在**
         * `catalog.ids` 里 ⇒ **不会**被这个批量关闭涉及。
         *
         * ⚠️ 故客户端读 `result?.warnings` 在这条路径上恒空是**正确的**（无事可警）。
         */
        const value: RpcModelSetAllDisabledResponse = {
          provider: req.provider,
          disabledModels: pool.listDisabledModels(req.provider),
        }
        return { ok: true, value }
      }

      /**
       * 读取多个供应商的汇总状态（Jet Hub 左侧导航分组 + 一键开关据此渲染）。
       *
       * 为什么一次取全部：8 个供应商若逐个查，就是 16 次往返，且每次都要走
       * 异步凭据解析。这里**默认全程只用同步的内存副本**，不产生网络请求：
       * - 模型目录用 `modelAdapters[provider].listAllModels()`（同步；它内部
       *   在冷缓存时会**后台**补拉，但不阻塞本次返回）；
       * - 账号用 `pool.listAccountsByProvider()`（同步读内存）。
       *
       * ⚠️ **不得**改用 `pool.listAccounts()` —— 那个方法会对每个账号调
       * `credentials.describe()`（异步 IO），8 个供应商逐个解析凭据会明显
       * 拖慢设置页首屏，而我们**只需要计数**，不需要凭据状态。
       *
       * 适配器缺失（外部/旧适配器）时 `total = 0`、`closed = false`：
       * 保守判为「未关闭」，让用户可以尝试操作，而不是误报成已关闭。
       *
       * ⚠️ **唯一的例外是「关闭意图」**（Gitee issue IKP8OF）：用户**确实点过**
       * 「关闭供应商」时，意图为真 ⇒ `closed: true`，即使适配器已缺失、`total = 0`。
       * 这不是误报 —— 用户明确关过它，报「已关闭」才是如实。而且这种形态
       * **可以自救**：前端 `providerSwitchState` 对 `closed === true` 一律允许点击
       * （见该函数里「已关闭优先于没有模型可关」那条注释），点一下就清意图。
       * ⇒ 不要按「适配器缺失 ⇒ 恒 false」写用例：那条不变式**已经不再成立**。
       *
       * ## ⚠️⚠️ `closed` 必须只走「安全方向」，故它在必要时**会去核实一次**
       *
       * `listAllModels()` 在**冷缓存**下返回各家**编译期兜底表**（子集），
       * 而 `closed = total > 0 && disabled === total` 是**基于那个子集**算的
       * ⇒ 子集可能**误报已关闭**（真实缺陷，独立审计实测）：
       *
       * ```
       * 兜底表 [hy3]（冷缓存） + 黑名单 { hy3: true }（旧版本「关闭全部」写下的）
       * ⇒ total=1, disabled=1 ⇒ closed:true
       * 而远端还有 glm-5.2 / deepseek-v4-flash 可选 ⇒ 界面显示「已关闭」却仍能选
       * ```
       *
       * ⚠️ 危险方向**只有 `closed: true` 这一个**：报 false 是安全的（用户可点开关，
       * 点了会得到明确错误）。故这里**只在子集判据说「已关闭」时才去核实**
       *（用 `fullCatalogIds` 取并集）：
       *
       * - 核实成功 ⇒ 用并集重算 `total` / `disabled` / `closed`；
       * - 核实不了（远端读失败 / 为空）⇒ **保守报未关闭**（安全方向），
       *   与「适配器缺失」同一取舍。
       *
       * ⚠️ 这样**常见路径零网络**：绝大多数供应商是「未关闭」，子集判据
       * 直接给 false、不触发核实（冷缓存下也不触发）。只有**真的可能已关闭**
       * 的供应商才付一次目录读取；缓存已热时那次读是纯内存的。
       * ⚠️ 代价：**只有真的可能已关闭**的供应商才付一次目录读取；缓存已热时
       * 那次读是纯内存的。并发后总时长与家数**无关**（见阶段 2 的注释）。
       */
      case 'provider.status': {
        const req = payload as RpcProviderStatusRequest
        if (!Array.isArray(req.providers) || req.providers.some((id) => typeof id !== 'string')) {
          return { ok: false, error: { code: 'bad-request', message: 'providers 必须是字符串数组' } }
        }
        /**
         * ⚠️⚠️ **必须无原型**（`Object.create(null)`，不能是 `{}`）。
         *
         * 本循环用 `statuses[provider] = {…}` 逐家写入，而 `provider` 是**调用方传入的任意字符串**。
         * 若 `statuses` 是普通对象，`provider === '__proto__'` 时赋值会走
         * `Object.prototype.__proto__` 的 **setter 改原型**，而不是加自有键：
         * - 返回体里查不到该 provider（静默消失）；
         * - 更糟的是 `Object.prototype` 被换成一个镜像对象（进程内全局污染）。
         *
         * 与 `provider.setEnabled` 的白名单标准**不同**：那边返回 `bad-request`（因为会写盘），
         * 这边是**只读**探测端点，任意 id 回一条 `{total:0,disabled:0,closed:false}` 是既有契约
         * （`tests/unit/jet-hub-rpc.spec.ts` 的「28 家并发」用例用的就是不在注册表里的
         * `p0`…`p27`）⇒ **不能加白名单**，只能换成无原型对象。
         *
         * Issue #84 P2-1（对抗审计实测：`statusesProtoIsObjectProto=false`、
         * `statusesKeys=[]`、原型上多出 `["models","accounts","closed"]`）。
         */
        const statuses = Object.create(null) as Record<string, ProviderStatus>
        // ⚠️⚠️ **三阶段：先同步算出「谁需要核实」，再并发核实，最后生成状态**
        //（2026-11-05 三审端到端 P1-1）。原先是一个 `for` 里逐家
        // `await fullCatalogIds(...)`，而该调用最长 2000ms
        //（`CATALOG_READ_TIMEOUT_MS`）⇒ 28 家全关时**串行 56194ms**（实测）。
        // 症状：插件更新/重启后首次打开设置页，供应商开关整片灰显
        //（`reason: '状态尚未读取'`）最长 50 秒，期间分组不生效、之后突然重排，
        // **全程零提示**。
        //
        // ⚠️ `fullCatalogIds` 是**幂等**的读（只读目录与黑名单，不写本仓库的
        //    状态、不广播），故并发安全。⚠️ 它**不是**「纯读」——冷缓存下会写
        //    models.dev 的**磁盘缓存**（`src/models-dev-cache.ts` 的
        //    `writeFile` + `rename`）并发网络请求；那份缓存的并发由模块级在途槽
        //    + `RemoteCatalogGate` 去重保证（2026-11-05 四审并发 P1-2 更正：
        //    原注释自称「纯读」，与实现不符）。
        //    每家的 2s 预算不变，总时长从 `N × 2s` 降到 `≤ 2s`。
        // ⚠️ 判据只写一份（`computePlan`）：循环与预取共用它，避免两处漂移
        //    （本仓库「一文件两套同义判据」是红线）。
        const computePlan = (provider: string) => {
          /**
           * ⚠⚠ **必须用 `Object.hasOwn` 取遭（Issue #84 的 P1-3）。**
           *
           * `modelAdapters?.['__proto__']` 返回的是 **`Object.prototype`**（不是
           * `undefined`）⇒ 取 `.listAllModels` 得 `undefined` ⇒ 调用抛
           * `TypeError: modelAdapters?.[provider]?.listAllModels is not a function`，
           * 而 `provider.status` 把它**原样直出给用户**（应该是 `bad-request`）。
           *
           * 与 `src/jet-hub-rpc.ts` 里其它处「`Object.hasOwn` 先问、再取值」同口径。
           */
          const adapter = modelAdapters !== undefined && Object.hasOwn(modelAdapters, provider)
            ? modelAdapters[provider]
            : undefined
          const catalog = adapter?.listAllModels()
          let total = catalog?.length ?? 0
          // ⚠️ `listAllModels()` **不带 disabled 字段**，故必须另取黑名单再按 id 计数。
          const disabledMap = pool.listDisabledModels(provider)
          let disabled = 0
          if (catalog !== undefined) {
            for (const model of catalog) {
              // 与 `disabledModelsFor` 的判定对齐：只有显式 true 才算已关闭。
              if (disabledMap[model.id] === true) disabled++
            }
          }
          let closed = total > 0 && disabled === total
          // ⚠️⚠️ **双腿取或**（Gitee issue IKP8OF）：上面那条是**派生**判据
          //（目录里的每一条都在黑名单里），它有一个致命弱点 —— 目录**变长**时
          // 新 id 不在黑名单里 ⇒ `closed` 翻回 `false` ⇒ 供应商静默回到「已打开」，
          // 而新模型**仍可选**。
          //
          // 实测（真实 `ClineAdapter` + 真实 `AccountPool` 走完整 RPC 链路；
          // 关闭那一刻 models.dev 未就绪 ⇒ 目录 3 条，恢复后补齐到 7 条）：
          // ```
          // 关闭后   {total:3,disabled:3,closed:true}
          // 补齐后   {total:7,disabled:3,closed:false}   ← 缺陷：开关翻回「已打开」
          // 而选择器里多出 4 条可选                        ← 真正的危害
          // ```
          //
          // 「关闭**意图**」（`providerClosedFor`）与目录快照无关，故它管住
          // 「目录增长」这一半；派生判据管住「用户逐条关光也算关闭」这一半
          //（既有语义，有既有用例锁定，**不能**丢）。
          //
          // ⚠️ **不能只用意图**：用户在模型列表里逐条打开该供应商的模型后，
          //    意图若仍为 `true` ⇒ 界面显示「已关闭」而模型**全部可选**
          //    —— 正是 IKJW33 修过的矛盾态。故打开方向必须清除意图
          //（见 `AccountPool` 的三个打开入口，它们在类内收口）。
          const closedByIntent = pool.providerClosedFor(provider)
          /**
           * ⚠️ **旧注释声称「意图为真 ⇒ 计数也按全部已关闭报」已被 Issue #84 推翻**：
           * 那个做法会让「目录变长后新出现的模型」被算进「已关闭」，而它实际仍可选。
           * 下面这段保留为历史记录，结论以 `closedByIntent` 那段为准。
           */
          //
          // 否则设置页会出现自相矛盾的一屏：分组说「已关闭」，而模型列表里
          // 每一条的开关都显示「已打开」（`disabled` 计数只数了黑名单，
          // 而意图关闭的模型**不在**黑名单里 —— 那正是本 issue 的成因）。
          // 用户据此会以为「开关坏了」。
          //
          // ⚠️ 但 `total` **不变**：它是目录条数（契约：不套黑名单的全量），
          //    前端 `providerSwitchState` 的「`total === 0` ⇒ 禁用」判据依赖它。
          /**
           * ⚠⚠ **意图为真 ⇒ `closed = true`，但 `disabled` 必须保持**真实黑名单计数**
           * （Issue #84 的 P0，2026-11-15）。
           *
           * 旧实现在这里另外写了一句 `disabled = total`，理由是「否则分组说「已关闭」
           * 而模型列表里每条开关都是「已打开」」。动机合理，**但数值是假的**：
           *
           * ```
           * 关闭时         目录 [m1,m2] ⇒ {total:2, disabled:2, closed:true}   ← 诚实
           * 目录变长出现 m3 ⇒ {total:3, disabled:3, closed:true}   ← 谎报
           * 真实黑名单 = {"m1":true,"m2":true}，m3 仍可选
           * ```
           *
           * 且 `disabled === total` 被覆盖后**永远不再报「部分关闭」**，而 `provider.status`
           * 是只读端点 ⇒ 无自愈路径。
           *
           * ⚠️ **刚复核了消费面**：截至 2026-11-15，`provider.status` 的 `models.disabled`
           * 在客户端**零消费者**（`grep -rn "providerStatuses\[" plugin-src/client/*.js` 零命中；
           * 界面上的「已关闭 N 个模型」文案走的是 `provider.setEnabled` 的返回值，
           * 逐条模型开关走的是 `listModels` 的 `model.disabled`）。
           * 所以这条**今天在 UI 上不可见** —— 但 API 契约上它是谎言，且任何将来的
           * 消费者都会被它骗，所以仍需修。前端要知道「意图已关」用现有的
           * `closedByIntent` 独立字段（本函数已经在返回）。
           *
           * ⚠️ **不要**为了「一屏自洽」再把 `disabled` 报成 `total` ——
           * 那正是本 issue 的成因。
           */
          if (closedByIntent) closed = true
          return { total, disabled, closed, closedByIntent }
        }

        // 阶段 2：**并发**核实（只对「派生判据为已关闭且无意图」的家发请求）。
        // ⚠️ 「空 id 不进结果」：它不可能对应任何 provider，留着只会让前端多一个
        //    无意义的键（前端按 PROVIDERS 取，多出来的键会被忽略，但脏数据不该产生）。
        const planMap = new Map<string, ReturnType<typeof computePlan>>()
        for (const provider of req.providers) {
          if (provider.length === 0) continue
          planMap.set(provider, computePlan(provider))
        }
        const verifyMap = new Map<string, Awaited<ReturnType<typeof fullCatalogIds>>>()
        await Promise.all(
          [...planMap]
            .filter(([, plan]) => plan.closed && !plan.closedByIntent)
            .map(async ([provider]) => {
              // ⚠️ 走 single-flight：同一 provider 的在飞核实只发一次请求
              //（2026-11-05 四审端到端 P2-1，见 `verifyCatalogOnce`）。
              verifyMap.set(provider, await verifyCatalogOnce(provider))
            }),
        )

        // 阶段 3：应用核实结果并生成状态。
        for (const provider of req.providers) {
          const plan = planMap.get(provider)
          if (plan === undefined) continue
          let { total, disabled, closed } = plan
          /** 核实腿没能证明「已关闭」时的原因（见 `ProviderStatus.verifyFailed`）。 */
          let verifyFailed: string | undefined
          // ⚠️⚠️ 只有「即将报已关闭」才核实（危险方向，见方法头）。
          // ⚠️ 意图为真时**跳过核实**：核实是为了「证明目录里每一条都关着」，
          //    而意图已经把整家关掉了 ⇒ 核实既无必要，还会因一次远端抖动
          //    把 `closed` 翻回 false（正是本 issue 的形态）。
          if (closed && !plan.closedByIntent) {
            // ⚠️ 阶段 2 已按同一判据预取，但**判据写了两份**（那边的 `filter`
            //    与这里的 `if`）⇒ 将来任何人在阶段 1 加一个 `continue` 就会
            //    「该核实却没预取」⇒ 这里必须显式处理 `undefined`
            //（2026-11-05 四审并发 P2-3；改用 `!` 会在下面 `full.notReady`
            //  处抛 `TypeError`，把一次读状态变成 500）。
            const full = verifyMap.get(provider)
            if (full === undefined) continue
            // ⚠️⚠️ **判据是「远端读成功」，不是 `complete`**：`complete` 额外要求
            // 远端**非空**，而这里恰好有一个**正常**的空形态 ——
            // 「全部模型都已关闭」时 `listModels()` 被黑名单过滤成 `[]`
            //（实测：这正是本端点要正确回答的那个状态！）。
            // 若这里用 `complete`，一关全就永远核实不了、`closed` 恒为 false
            // ⇒ 「关闭供应商」后界面永远显示未关闭（本修复第一版踩过，
            // 两条既有用例当场变红）。
            // ⚠️ 而「无账号门控」（真的看不到）时远端也是 `[]`，两者**同形**；
            // 此时并集只剩适配器兜底表，`disabled` 会按它算 —— 因为
            // `closed` 的判据是「子集里全部命中」，若兜底表全命中就仍报已关闭。
            // 这是可接受的：兜底表全关 + 远端看不到 ⇒ 用户确实没有可选模型。
            if (full.notReady !== undefined) {
              // ⚠️⚠️ **适配器自报「目录还没读全」⇒ 报安全方向**（Critical）。
              //
              // 与 `provider.setEnabled` 同一个根因（`fullCatalogIds` 的第 3 种形态），
              // 但**用户后果不同**：那边是「只关掉一部分却报成功」，这边是
              // 「只关掉 `auto`，整个『聚合』在设置页被标成**已关闭**」。
              // 控制方实测（Task 7 之后）：
              // ```
              // provider.status = {"total":1,"disabled":1,"closed":true,"verified":"ok（远端 0 条）"}
              // 改前形态        = {"total":1,"disabled":1,"closed":false,"verified":"remoteError：超时"}
              // ```
              // 改后核实「成功」但只见到 `auto` ⇒ `closed=true`（**危险方向**），
              // 而另外两个虚拟模型仍可选 —— 界面与事实相反。
              //
              // ⚠️⚠️ 这一格与下面的 `remoteError` **必须分开**（2026-11-05 四审
              // 端到端 P1-1 与三审 P1-2 的裁决）：
              // - `notReady` 是**适配器确定性地**说「我这份目录不全」⇒ 此时
              //   「派生判据说全关」**不构成证据**（它只见到一个子集）⇒ 必须报
              //   `closed:false`。这个判断**不随上游抖动翻转**（它是适配器自己
              //   的就绪状态），故没有「28 家一起翻」的问题。
              // - `remoteError` 是**瞬态网络故障**（429 / 502 / 超时）⇒ 本地
              //   证据（目录快照 + 黑名单）**一个字都没变**，变的只是「远端
              //   读不到」⇒ 保留派生判据（见下面 else 分支的长注释）。
              verifyFailed = full.notReady
              closed = false
            } else if (full.remoteError === undefined) {
              total = full.ids.length
              // ⚠️⚠️ 黑名单必须在**这一刻**重读（2026-11-05 四审并发 P1-1）。
              //
              // 原实现用阶段 1 的快照（`plan.disabledMap`），理由是「黑名单与
              // 目录必须来自同一时刻」。方向对，但**取错了那一时刻**：
              // 阶段 1 在**所有**核实之前跑完，而 `total` 来自**全部**核实
              // 之后 ⇒ 窗口从「该家一次读取（≤2s）」**放大**成「阶段 1 剩余
              // + 全部核实」。可复现（两供应商，p1 核实期间把 m3 移出黑名单）：
              // ```
              // 改前 p2 = {"total":3,"disabled":2,"closed":false}  ✅ 安全
              // 改后 p2 = {"total":3,"disabled":3,"closed":true}   ❌ 报已关闭而
              //                                                      m3 已可选
              // ```
              // 现在两者紧挨着取 ⇒ 窗口 = 两次同步调用之间的**零 await**。
              const disabledMap = pool.listDisabledModels(provider)
              disabled = full.ids.filter((id) => disabledMap[id] === true).length
              closed = total > 0 && disabled === total
            } else {
              // ⚠️⚠️⚠️ **瞬态远端故障时绝不改写 `closed`**（2026-11-05 四审端到端 P1-1）。
              //
              // 三审（`9b2f93a`）这里原本是 `closed = false`，理由是「保守报
              // 未关闭是安全方向」。**该结论已被真实链路实测推翻**：
              //
              // 真实 UI 载荷是 `model.setAllDisabled({closeProvider:false})`
              //（`plugin-src/client/jet-hub.js:7757-7761`）⇒ **永不写关闭意图**
              // ⇒ 每次读状态都走核实腿。于是**任何一次上游瞬态故障**
              //（429 / 502 / 超时 > 2s）都会把「派生判据说已关闭」的**全部**
              // 供应商一起翻成 `closed:false`。实测 28 家同时关闭：
              // ```
              // 健康目录：        closed===true  = 28/28
              // 目录 429（2ms）： closed===false = 28/28   ← 界面「全部开启」
              // 502 / 超时 2100ms：同上
              // ```
              // 而 `groupProviders`（`plugin-src/client/provider-toggle.js:42-55`）
              // 只读 `closed === true` ⇒ 28 家整片从「已关闭」组跳到「已打开」组
              // = 用户报障的「有时候全部开启 / 全部关闭」。
              //
              // ⇒ 正确语义：**「核实不了」只意味着「我无法证明它已关闭」，
              //    不意味着「它没关闭」**。此时保留派生判据的结论（`closed` 与
              //    `disabled`/`total` 都来自**同一个**本地快照，三者自洽），
              //    只用 `verifyFailed` 附注「本次未能核实」。
              //
              // ⚠️ 保留 `closed:true` 会不会「危险」（界面说已关闭而模型可选）？
              //    本格的触发条件是**远端读失败**，而目录快照与黑名单一个字都没变
              //    ⇒ 若目录真的变长了，那一次**成功**的核实会给出 `closed:false`
              //（见上面 `total = full.ids.length` 那一支）。即：只有「读到了
              //    新目录」才允许改判 —— 与 `notReady` 那一格刻意不同。
              //
              // ⚠️⚠️ **前端在这一格**拿不到**原因**（2026-11-05 对抗审计 P2-3）：
              //    `providerSwitchState` 的第一条 `if (status.closed === true)`
              //    **先短路** ⇒ 本格 `closed:true` + `verifyFailed` ⇒ 前端渲染成
              //    「已关闭、可点开」，**`reason` 为 null** ⇒ 悬停看不到「本次没核实成」。
              //    （`notReady` 那一格不同：它报 `closed:false` ⇒ 走下面那条
              //    「核实失败 ⇒ 禁用 + 原因」分支 ⇒ 原因可见。）
              //    ⇒ 这里**刻意**保留 `closed:true`（界面与分组自洽，见上方注释），
              //      `verifyFailed` 只作**排障线索**（服务端日志 / 客户端 console），
              //      **不得**在注释里承诺「前端会渲染成禁用 + 原因」——
              //      那会是一个不存在的渲染。
              verifyFailed = full.remoteError
            }
          }
          const entries = pool.listAccountsByProvider(provider)
          // ⚠️ 目录健康快照是**可选诊断**（issue IKKZUG 第 5 点）：
          // 只有目录来自多个外部来源的适配器实现它（目前只有 cline）。
          // 三条纪律：① 钩子不存在 ⇒ 字段**缺席**（不是空对象，前端按
          // 「无信息」渲染，不得当成「一切正常」）；② 钩子抛错 ⇒ 吞掉并
          // 缺席（诊断不得反噬主流程）；③ **不发起任何 IO**（本端点全程只用
          // 同步内存副本，见本方法的注释）。
          let catalogHealth: CatalogHealth | undefined
          try {
            catalogHealth = modelAdapters?.[provider]?.describeCatalogHealth?.()
          } catch {
            catalogHealth = undefined
          }
          statuses[provider] = {
            models: { total, disabled },
            accounts: {
              total: entries.length,
              // 与适配器一致的判据：`enabled !== false` 视为启用
              //（老文档可能缺该字段，缺省语义等同启用）。
              enabled: entries.filter((entry) => entry.enabled !== false).length,
            },
            closed,
            ...catalogHealth === undefined ? {} : { catalog: catalogHealth },
            // ⚠️ 字段**缺席**表示「核实成功或未需要核实」；只有「派生判据说已关闭、
            //    但核实腿没能证明」时才出现（见 `ProviderStatus.verifyFailed`）。
            ...verifyFailed === undefined ? {} : { verifyFailed },
          }
        }
        const value: RpcProviderStatusResponse = { statuses }
        return { ok: true, value }
      }

      /**
       * 供应商级一键开关（Jet Hub 左侧每个供应商行尾的开关）。
       *
       * ## 语义（用户已确认）
       *
       * - `enabled: false`（关闭）= **关闭它的全部模型** + **停用它的全部账号**；
       * - `enabled: true`（打开）= 清空它的模型黑名单 + 启用它的全部账号。
       *
       * ## ⚠️ 关闭方向的顺序不可颠倒：先关模型，再停账号
       *
       * 「是否已关闭」的判据是**模型是否全关**（见 `provider.status` 的 `closed`）。
       * 先关模型可保证：即使随后停账号失败，状态判定依然自洽（该供应商确实已关闭），
       * 用户重试一次即可补齐账号。反过来先停账号、再关模型，中途失败会留下
       * 「账号全停用但模型仍可见」的中间态 —— 用户在对话框里还能选到它的模型，
       * 却没有任何可用账号，这正是本次要消除的落差。
       *
       * ## ⚠️ 「不关闭模型就不关闭供应商」
       *
       * 关闭方向必须拿到模型目录：**远端读失败**（`remoteError` 有值）时整个
       * 操作失败，既不落盘也不广播。绝不能「关不掉模型就只停账号」—— 那会让供应商
       * 显示成已关闭而模型其实还在，用户按关闭的预期却仍能选到它。
       * 「远端读到但为空」（无账号门控，`remoteError === undefined`）**不算
       * 读失败**：此时用并集目录照常关闭（见关闭分支内的注释 —— 否则无账号
       * 供应商永远关不掉，且与 `provider.status` 的核实判据不一致）。
       *
       * ## 打开方向不读目录
       *
       * 与 `model.setAllDisabled` 的「打开全部」同理：直接清空黑名单，这样
       * 「曾被关闭、后来从服务端目录下线」的历史遗留键才能被清掉；且目录故障时
       * 用户仍应能把开关全打开。
       */
      /**
       * 「这些供应商是不是被用户关闭了」—— **徽标专用**的极轻只读端点。
       *
       * ## 为什么需要它（Gitee issue IKWS0A，2026-11-21 用户报障）
       *
       * 用户报障：`workbuddy` 供应商**关闭后**，会话输入区右侧的积分徽标
       * **仍显示该渠道、并持续查询额度**，且当同一 id 被另一个插件也占用时
       *（`dsh-connect-workbuddy` 的国内版 vs 本仓库的国际版，**字面同名、上游不同**），
       * 徽标显示的名称与实际消耗额度的渠道**不一致**。
       *
       * 根因：徽标渲染路径（`usage-badge.js`）从不读关闭状态 ——
       * `resolveBadgeProvider` 只做 aggregate 重定向，只要「当前会话模型的
       * provider id 与某渠道字面相等」就按该渠道渲染，与该渠道是否被关闭无关。
       *
       * ## 为什么不能复用 `provider.status`
       *
       * 那个端点要为每一家算 `total` / `disabled`，而算法里有
       * `fullCatalogIds(provider)`（该函数自述**最长 2000ms**）。徽标是每 60 秒
       * 轮询一次的热路径 ⇒ 用它等于给会话输入区挂一个 2 秒的抖动源。
       *
       * 本端点只调 `pool.providerClosedFor` —— **纯内存同步读、零 IO、零上游**
       *（见 `account-pool.ts` 该方法的注释），且与 `provider.status` 里 `closed`
       * 的权威判据**是同一份**（`closedByIntent`；`disabled === total` 那半已被
       * Issue #84 明确废弃为「谎报」，故这里不重复计算，也不得另造第二套）。
       *
       * ⚠️ 判据方向：**只有 `true` 才代表「用户关了它」**。未知 id / 未关闭
       * 一律 `false` —— 与 `provider.status`「任意 id 回一条宽松结果」的既有契约
       * 一致，**不加白名单**（这是只读端点，加白名单会让徽标对未知 id 报错）。
       */
      case 'provider.closed': {
        const req = payload as { providers?: unknown }
        if (!Array.isArray(req.providers) || req.providers.some((id) => typeof id !== 'string')) {
          return { ok: false, error: { code: 'bad-request', message: 'providers 必须是字符串数组' } }
        }
        /**
         * ⚠️ **必须无原型**（`Object.create(null)`，与 `provider.status` 同因、
         * 同一条 Issue #84 P2-1）：`provider` 是**调用方传入的任意字符串**，
         * 普通对象上 `closed['__proto__'] = …` 会走 `Object.prototype.__proto__`
         * 的 setter 改原型，而不是加自有键。
         */
        const closed = Object.create(null) as Record<string, boolean>
        for (const provider of req.providers as string[]) {
          closed[provider] = pool.providerClosedFor(provider)
        }
        return { ok: true, value: { closed } }
      }

      case 'provider.setEnabled': {
        const req = payload as RpcProviderSetEnabledRequest
        // ⚠️ `enabled` 不做默认值猜测：缺失或非布尔一律拒绝。默认成 true 会静默
        // 打开用户特意关闭的供应商；默认成 false 则反向静默关闭 —— 两个方向都是
        // 灾难性且难察觉的（与 model.setAllDisabled 同约定）。
        if (typeof req.provider !== 'string' || req.provider.length === 0 || typeof req.enabled !== 'boolean') {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'provider 与非空布尔 enabled 必填' },
          }
        }
        /**
         * ⚠⚠ **provider 必须在注册表里（Issue #84 的 P1-1 / P1-2，2026-11-15）。**
         *
         * 旧实现只校验「非空字符串」⇒ 任意键都能落盘，实测三种形态：
         * - `__proto__` ⇒ `{ok:true, models:2}` 但 `stored={}`（**假成功**）——
         *   原型上的赋值被静默丢弃，用户以为关了；
         * - `constructor` / `toString` ⇒ `state.json` 的 `disabledModels` **真被写入**
         *   任意顶层键（`{"constructor":{"m1":true,"m2":true}}`）⇒ 脏数据落盘、且找不到下一个能删它的入口；
         * - `DOUBAO` / `doubao\n` / `   ` ⇒ 走到远端核实才报
         *   `no adapter registered`，**文案误导**（正确结论是「没这个供应商」）。
         *
         * 判据用 `descriptorOf`（与下方 `noModelLeg` 同源）：它就是
         * `PROVIDER_REGISTRY` 的查表。⚠️ **不能**用 `modelAdapters[provider]` 代替 ——
         * 它只覆盖「有模型目录」的家，纯签到渠道（如 `doubao`）不在里面。
         */
        if (descriptorOf(req.provider) === undefined) {
          return {
            ok: false,
            error: { code: 'bad-request', message: `未知供应商：${req.provider}` },
          }
        }
        let modelCount = 0
        /**
         * ⚠️⚠️ **非模型渠道不读模型目录**（2026-11-15 真机第二轮报障）。
         *
         * 用户点「关闭豆包」后弹的是：
         * `没有可关闭的模型：读取模型列表失败：no adapter registered for provider "doubao"`
         * —— 即命中了下面关闭分支里的 **`remoteError` 拒绝**（不是 `ids.length === 0`）。
         *
         * 原因：`fullCatalogIds` 会走 `ctx.llm.listModels('doubao')`，而豆包是**纯签到渠道**
         *（`provider-registry` 的 `channel: false`，`modelAdapters` 里也没有它）⇒
         * dsh 的 llm 根本没有它的 adapter，读一次抛一次。**这不是「读失败」，
         *  是「没有可读的东西」** —— 模型这条腿对这类渠道根本不存在。
         *
         * ⚠️ 判据必须**两个条件同时成立**，缺一不可：
         *   ① `descriptorOf(provider).channel === false`（自报不是模型渠道）；
         *   ② `modelAdapters[provider] === undefined`（本仓库没有它的目录来源）。
         * 单独用 ① 不安全：`codely` **曾**是 `channel: false`（2026-10-22 已翻成 `true`），
         * 而当时它有 `codely-adapter.ts` 目录来源 —— 其它「自报不是模型渠道、但有目录来源」
         * 的形态（外部适配器 / 旧版装机 / 将来新增）同样存在 ⇒ 跳过模型腿会让
         * 「关闭 provider 后模型仍可选」的旧缺陷（IKJW33）复活。
         * 单独用 ② 也不安全：外部适配器缺失（旧版装机）时 channel 仍为 true，
         * 那种形态要继续走远端核实（`remoteError` / `notReady` 两条拒绝原样保留）。
         */
        const noModelLeg = !req.enabled
          && descriptorOf(req.provider)?.channel === false
          && modelAdapters?.[req.provider] === undefined
        if (noModelLeg) {
          // 模型腿是空操作：黑名单不动、**只落关闭意图**（与黑名单同一次落盘）。
          await pool.writeModelsWithProviderClosed(req.provider, [], true)
          modelCount = 0
        } else if (req.enabled) {
          // 打开：清空黑名单（返回被清掉的条目数，供提示）。null 表示本就无关闭项。
          const cleared = pool.listDisabledModels(req.provider)
          // ⚠️⚠️ **清黑名单 + 清「关闭意图」必须同一次落盘**（Gitee issue IKP8OF，
          // 对抗审计打穿的真实窗口）。原先走两步（`clearDisabledModels` → save #1，
          // `setProviderClosed(false)` → save #2），两次之间磁盘上是
          // 「黑名单空 + 意图真」；若第二次失败/进程被杀 ⇒ **重启后该供应商的
          // 模型选择器恒空**（意图真 + 黑名单空），而设置页一条关闭项都没有
          // ⇒ 用户无从归因。实测 `saves=2`。
          //
          // ⚠️ 而这条**危险路径恰好最常见**：只有「黑名单本来就空」时
          // `clearDisabledModels` 才一次写完；黑名单非空（用户真关过东西、现在要
          // 打开）时必然两次 —— 正是用户点「打开供应商」的典型情形。
          await pool.clearModelsWithProviderClosed(req.provider)
          modelCount = Object.keys(cleared).length
        } else {
          const catalog = await fullCatalogIds(ctx, modelAdapters, req.provider)
          // ⚠️⚠️ 判据是「远端读失败」（`remoteError`），**不是** `complete`。
          //
          // `complete === false` 覆盖两种形态，只有一种该拒绝：
          // 1. **远端读失败**（超时/抛错/无 llm 服务，`remoteError` 有值）⇒ 拒绝且
          //    不落盘。瞬态故障下拿兜底子集写黑名单，正是 IKJW33 修的
          //    「显示已关闭而几百个模型仍可选」缺陷 —— 这个守卫**原样保留**。
          // 2. **远端读到但为空**（`remoteError === undefined`；`createModelCatalog`
          //    对「无已登录账号」的 provider 门控返回 `[]`）⇒ 用并集照常落盘。
          //    这与 `provider.status` 核实路径的判据一致（它判的也是
          //    `full.remoteError === undefined` 即「读成功」；其注释已明确：
          //    「无账号门控」时远端同形为 `[]`，兜底表全关 + 远端看不到
          //    ⇒ 用户确实没有可选模型，可接受）。
          //    若这里仍按 `complete` 拒绝，无账号供应商将**永远无法关闭**
          //    （远端目录按已登录账号门控，不登录永远读到 `[]`），且与
          //    `provider.status` 在同一文件里形成两套同义判据 —— 本仓库的
          //    既有处置就是收敛成一套。
          if (catalog.remoteError !== undefined) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `没有可关闭的模型：${catalog.remoteError}`,
              },
            }
          }
          // ⚠️⚠️ **第 3 种形态：适配器自报「目录还没读全」⇒ 必须拒绝**（Critical）。
          //
          // 判据是 `notReady`（**不是** `complete`、**不是** `remoteError`），理由与
          // 三段判据的对应关系见 `FullCatalogResult.notReady` 的长注释。
          //
          // 这里修的缺陷（Task 7 重新打开，控制方实测）：
          // ```
          // setEnabled(false) 结果 = {"written":["auto"],"changedCount":1}   ← 只关了 auto！
          // 稳态对照       = {"written":["auto","deepseek-v4-1-flash","glm-5-3"],"changedCount":3}
          // ```
          // 用户点「关闭聚合供应商」后界面提示「已关闭 1 个模型」并返回 `ok:true`，
          // 而另外两个虚拟模型**仍可选** —— 该文件 `:6298` 的注释明文禁止这一形态。
          //
          // ⚠️ 与「无账号门控照常关闭」**不冲突**：那条针对的是**目录已读全、只是
          // 里面没有模型**（`remoteIds` 为空但推导跑过了）；这里是「推导压根还没跑
          // 完」⇒ 拒绝是唯一不撒谎的选择。用户等目录落地后再点一次即可，
          // 文案如实说明这一点。
          if (catalog.notReady !== undefined) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `聚合目录尚未读取完成（${catalog.notReady}），`
                  + '为避免只关闭一部分模型，本次未做任何变更。请稍后重试。',
              },
            }
          }
          // ⚠️⚠️ **并集为空 ⇒ 这里不再拒绝**（2026-11-15 用户报障「豆包无法关闭」）。
          //
          // 空目录是**真实且正常**的形态，不是故障：`doubao` 是「纯签到渠道」
          //（`src/provider-registry.ts` 里 `channel: false`，没有模型目录 / 适配器 /
          //  auth 服务），因此 `provider.status` 对它**恒报** `models.total === 0`。
          //
          // 旧实现回 `bad-request: 该供应商没有可关闭的模型，未做任何变更`，而客户端
          // `providerSwitchState()` 又按 `models.total === 0` 把开关**置灰**（`reason`
          // 就是这句话）⇒ 用户既点不动、点了也不会成功 —— 「关闭供应商」在这个渠道上
          // **永远不可能完成**：账号停不掉，分组永远留在「已打开」。
          //
          // 「关闭供应商」的语义是三件事：停用账号 + 关掉目录里的全部模型 + 落
          // **关闭意图**。目录为空时中间那条腿是**空操作**（0 个 id 要写），账号与意图
          // 两件照样成立 —— 与打开方向对称（`provider.setEnabled(true)` 根本不读目录，
          // 纯本地清黑名单 + 清意图）。
          //
          // ⇒ 继续走下面那条 `writeModelsWithProviderClosed(provider, ids, true)`：
          //   `modelIds` 为空时不深拷贝 `modelCache`、**只落意图**，仍与黑名单同一次落盘
          //   （IKP8OF 的原子性约定不破）。
          //
          // ⚠️ 上面 `remoteError` / `notReady` 两条拒绝**必须原样留着**：那两种是
          //   「目录还没读准」，此时落意图会重新打开「关闭后仍可选」的窗口。
          // ⚠️⚠️ 计数必须报「**本次真正改变的**条数」，不是「本次写入的条数」
          //（真实缺陷，2026-08 审计实测）：
          // `setModelsDisabled` 是**合并**语义（`perProvider[id] = true`），传入的
          // 并集里可能有相当一部分**早就关着**了（历史遗留的完整黑名单、
          // 或用户此前逐条关过）。此时「写入条数」会**少报**用户看到的实际结果 ——
          // 实测：远端 4 条 / 适配器兜底表 2 条 / 黑名单已有另 2 条 ⇒ 并集 4 条、
          // 其中 2 条已是 `true`，写完后 4 条全关，而返回 `models: 2`，
          // 前端 `summarizeProviderToggle` 便播报「已关闭 2 个模型」。
          // 与 `accounts` 的口径（只算实际变更数，见 `setAccountsEnabled` 的返回）
          // 对齐后，提示才与用户观察到的结果一致。
          const disabledBefore = pool.listDisabledModels(req.provider)
          const pending = catalog.ids.filter((id) => disabledBefore[id] !== true)
          // ⚠️⚠️ **黑名单与「关闭意图」必须同一次落盘**（Gitee issue IKP8OF）。
          //
          // 分两次写（先 `setModelsDisabled`、再 `setProviderClosed`）时，第二次失败
          // 会留下「磁盘上黑名单已写、意图未写」的半套状态，而内存里意图已是 true
          // ⇒ 本次会话看起来正常、**重启后静默复发**（目录一变长就翻回「已打开」）。
          // 实测（把第二次 `replace` 改成抛 `disk full`）：
          // ```
          // setEnabled => {ok:false, error:{message:'disk full'}}   ← 用户看到了失败
          // 磁盘: disabledModels={a:true,b:true} / providerClosed={} ← 半套
          // ```
          // ⇒ 用合并写入：要么都落盘、要么都不落盘（与 `queueStoreSave` 的
          // 「同一份快照」约定同源）。
          await pool.writeModelsWithProviderClosed(req.provider, catalog.ids, true)
          modelCount = pending.length
          // ⚠️⚠️ **落「关闭意图」**（Gitee issue IKP8OF）：黑名单只是**当时的目录
          // 快照**，而目录会继续变长（cline 三源异步 + models.dev 可恢复、其余家
          // 后台刷新器补进上游新模型）⇒ 新 id 不在黑名单里 ⇒ 它们**仍可选**、
          // 且 `provider.status` 的派生判据翻回「已打开」。
          //
          // 本意图与目录快照无关，故它是唯一能覆盖「关闭之后才出现的模型」的判据：
          // - 选择器：各适配器的 `listModels` 见它即返回 `[]`；
          // - `provider.status`：见它即报 `closed: true`。
          //
        }
        // 账号状态**在模型之后**处理（顺序理由见上）。返回实际变更数，
        // 已是目标状态的账号不计入，避免提示夸大成「已停用 N 个」。
        const accountCount = await pool.setAccountsEnabled(req.provider, req.enabled)
        // ⚠️⚠️ **第 8 处**（2026-10-19 复审补齐）：本端点写的是**同一张模型黑名单**
        //   （关闭方向 `setModelsDisabled`、打开方向 `clearDisabledModels`），
        //   症状与单条 `model.setDisabled` 逐字相同 —— 而它此前**漏接线**。
        //   它是 Jet Hub 最显眼的供应商级开关，漏它的代价最大。
        // ⚠️ **必须排在真正写盘成功之后**：上面关闭方向的四条拒绝分支
        //   （`remoteError` / `notReady` / `ids.length === 0` / 参数校验）都**一个
        //   字都没改**，此时失效只会白打一次上游；而那段 `fullCatalogIds` 远端核实
        //   （Task 7 为「只关 auto 却返回成功」的 IKJW33 形态加的守卫）也**不**因
        //   本行而改变行为 —— 失效只发生在成功路径、且只置陈旧不删内容。
        // ⚠️ 放在 `setAccountsEnabled` 之后 ⇒ 连账号侧也一并生效。
        invalidateCatalogCache(req.provider)
        // 两个方向都改变 listModels 的结果（关/开黑名单），**必须广播**，
        // 否则对话框的模型选择器要重启才更新（成因见 broadcastCatalogChanged）。
        broadcastCatalogChanged(ctx)
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}供应商 ${req.provider}：`
          + `${req.enabled ? '清空' : '变更'} ${modelCount} 个模型、`
          + `${req.enabled ? '启用' : '停用'} ${accountCount} 个账号`,
        )
        const value: RpcProviderSetEnabledResponse = {
          provider: req.provider,
          enabled: req.enabled,
          models: modelCount,
          accounts: accountCount,
        }
        return { ok: true, value }
      }

      // ── 供应商自定义显示顺序（「供应商开关」弹窗的拖拽排序）──
      case 'provider.getOrder': {
        // 与 provider.status 同级的轻量读取：池内进程内存副本，无任何 IO。
        const value: RpcGetProviderOrderResponse = {
          order: pool.providerOrder(),
          // 与顺序一起回传（兼容字段）：旧客户端一次往返即可决定 rail 已关闭组怎么排。
          // ⚠️ 自 2026-12-28（Gitee #IL6FBH）起**侧栏也消费 `order`**（`buildRailSections`），
          //    本字段只对旧客户端有意义。
          closedFollowsOrder: pool.closedProviderFollowsOrder(),
        }
        return { ok: true, value }
      }
      case 'provider.setOrder': {
        const req = payload as RpcSetProviderOrderRequest
        if (!Array.isArray(req?.order) || req.order.some(id => typeof id !== 'string')) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'order 必须是字符串数组' },
          }
        }
        // ⚠️ 与 account.reorder 不同：这里**不校验**「必须恰好等于当前供应商
        // 清单」——展示侧（provider-toggle.js 的 sortOpenProvidersByOrder）对
        // 数组中不认识 / 缺失的 id 都有稳定兜底，并发下列表过期也不需要让用户
        // 重试，接受最后一次拖拽的结果即可。
        await pool.setProviderOrder(req.order)
        ctx.logger.info(`[jet-hub] 已更新供应商自定义显示顺序（${req.order.length} 项）`)
        return { ok: true, value: undefined }
      }
      case 'provider.setClosedFollowsOrder': {
        const req = payload as RpcSetClosedProviderFollowsOrderRequest
        if (typeof req?.enabled !== 'boolean') {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'enabled 必须是布尔值' },
          }
        }
        // 兼容旧客户端：只改旧版 rail 已关闭组的展示顺序；当前侧栏不消费本偏好
        // （PR #276 起按显示名排序）。分组判据、开关状态与持久化的 providerOrder
        // 本身都不受影响。
        await pool.setClosedProviderFollowsOrder(req.enabled)
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}「已关闭供应商跟随手动排序」`,
        )
        const value: RpcSetClosedProviderFollowsOrderResponse = {
          enabled: pool.closedProviderFollowsOrder(),
        }
        return { ok: true, value }
      }

      // ── 聚合 provider 的设置面板（`src/aggregate-adapter.ts`）──
      //
      // ⚠️ 接线复用 `modelAdapters` 形参，**不新增形参**：`registerJetHubRpc` 是
      //    位置传参，其形参列表有成文警告「历史上已因少传/插队错位复发 6 次」，
      //    而 `aggregate` **没有 auth 服务**（无账号/无凭据/无续期）⇒ 它不该占一个
      //    `XxxAuth` 形参位（那会逼 15 个调用点补 `undefined` 占位）。
      //    聚合适配器实例本来就在 `modelAdapters[AGGREGATE_PROVIDER]` 里。
      case 'aggregate.catalog': {
        const source = modelAdapters?.['aggregate']
        if (source?.describeCatalog === undefined) {
          return {
            ok: false,
            error: { code: 'unavailable', message: '聚合 provider 未注册或未提供目录' },
          }
        }
        // ⚠️ 只读 + 零余额查询（规格 §8.3）：describeCatalog 内部不碰 expiryProbe。
        // ⚠️ `force`（可选，默认 false）：面板的「刷新」按钮传 true 以**绕过目录 TTL
        //    缓存**（真实缺陷，对抗审计实测证伪：不传 force 时「刷新」实际是「读 60 秒
        //    缓存」，用户在渠道侧改了模型后点刷新看不到变化）。
        //    只有显式刷新才绕缓存；其余调用方（含 `listModels`）继续走缓存。
        const force = (payload as { force?: unknown } | undefined)?.force === true
        const catalog = await source.describeCatalog(force, _signal)
        // ⚠️ `orderMode` 与每个模型的 `order` **由 `describeCatalog` 从池里读**（不是这里读）：
        //    两处都读会让「面板显示的排序方式」与「实际用的」在某个时刻分叉。
        //    客户端**不得**重算这两项（红线：同一语义两套判据）。
        const value: RpcAggregateCatalogResponse = catalog
        return { ok: true, value }
      }

      case 'aggregate.createGroup':
      case 'aggregate.renameGroup':
      case 'aggregate.deleteGroup':
      case 'aggregate.mergeGroup':
      case 'aggregate.moveCandidates':
      case 'aggregate.clearName':
      case 'aggregate.setAlias': {
        const source = modelAdapters?.['aggregate']
        const action = method.slice('aggregate.'.length) as import('./aggregate-aliases.js').GroupAction | 'setAlias'
        if (!(action === 'setAlias' ? source?.setAlias : source?.editAliases)) {
          return { ok: false, error: { code: 'unavailable', message: '聚合映射不可用' } }
        }
        try {
          if (action === 'setAlias') await source!.setAlias!(payload)
          else await source!.editAliases!(action, payload)
          invalidateCatalogCache(AGGREGATE_PROVIDER)
          return { ok: true, value: {} }
        } catch (error) {
          const message = error instanceof Error && !('code' in error) ? error.message : '保存映射失败，请检查配置目录权限'
          return { ok: false, error: { code: 'bad-request', message } }
        }
      }

      case 'aggregate.setRejected': {
        const req = payload as RpcAggregateSetRejectedRequest
        if (typeof req?.canonicalId !== 'string' || req.canonicalId.length === 0
          || typeof req.provider !== 'string' || req.provider.length === 0
          || typeof req.realId !== 'string' || req.realId.length === 0) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'canonicalId / provider / realId 必填' },
          }
        }
        const gateKey = modelAdapters?.['aggregate']?.gateKey?.(req.canonicalId, req.provider, req.realId) ?? req.canonicalId
        await pool.setAggregateRejected(gateKey, req.provider, req.realId, req.rejected === true)
        ctx.logger.info(
          `[jet-hub] 聚合：${req.rejected === true ? '拒绝' : '恢复'} `
          + `${req.canonicalId} 的候选 ${req.provider}/${req.realId}`,
        )
        // ⚠️ 清选型缓存：让改动**立刻**生效（虽然缓存键含拒绝表指纹、正确性不依赖
        //    它，但清掉可立即释放内存，并让语义更直白）。
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ **额外失效 `aggregate` 自己的目录缓存**（`catalogAt`）——
        //
        // ⚠️⚠️⚠️ **准确的因果（2026-10-19 复审订正 —— 原文那段是错的）**：
        // 复审核实 `refreshCatalog` 的推导链是
        //   `catalogs[provider] = await ctx.llm.listModels(provider)` ⇒
        //   `buildVirtualModels(catalogs)`，
        // 而 `buildVirtualModels`（`aggregate-catalog.ts`）**只读各渠道目录的
        // `id` / `name` 与归一映射** ⇒ **完全不读拒绝表、白名单、顺序表、排序模式**。
        //
        // ⇒ 所以**这一处失效并不是为了让聚合目录重算**（改这三张表，当前实现下
        //   推导结果逐字节相同）。它是为了**语义对齐 / 兜底**：保持
        //   「凡是写入目录或门控相关表的端点都失效」这条规则不破例，万一将来
        //   `buildVirtualModels` 真的开始依赖它们，这里**已经**是对的。
        //
        // ⇒ 那三张表**真实**影响的是：`gateOf` / `rejectedFor`（每次现算、无缓存）、
        //   `pickerNameOf` / `isAllDefaultsUnopened`（每次 `listModels` 现算、无缓存），
        //   以及 `routingFingerprint()` 的键。
        // ⚠️ **而「改这三张表 ⇒ 候选序缓存失效」的**真实**机制是上一行那句
        //   `clearChoiceCache()`**（候选序缓存 = `choiceCache`，60 秒 TTL）——
        //   正确性其实由 `routingFingerprint()` 兜底（缓存键含这三张表的指纹），
        //   `clearChoiceCache` 只是立即释放内存 + 语义更直白。
        //
        // ⚠️ **只失效 `aggregate` 一个**：失效全部渠道会让「改一个开关」连带作废
        // 其余 11 家的目录缓存 ⇒ 用户改一个开关却付出十几个上游请求。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateRejectionsResponse = {
          aggregateRejections: pool.listAggregateRejections(),
          // ⚠️ 必须同时回白名单：面板的逐条开关要按三态显示，只回拒绝表会让白名单条目
          //    在下一次点击前一直是陈旧值（与 `rejectionsFromCatalog()` 的回填机制同款）。
          aggregateAllowed: pool.listAggregateAllowed(),
        }
        return { ok: true, value }
      }

      // ⚠️ **本端点当前没有客户端调用者**（对抗审计指出）—— 但**不要删**：
      //    规格 §8.4 明确要求它（「清空（支持按模型或按渠道清）」），是**先定的契约**。
      //    面板目前只提供「逐条开关」（`aggregate.setRejected`），批量清空留作后续
      //    UI（如「全部恢复」按钮）与排障用途。判据：**规格要求 ≠ 死代码**
      //   （与 `vendorOf` 那类零调用者的自造辅助函数不同）。
      case 'aggregate.clearRejected': {
        const req = payload as RpcAggregateClearRejectedRequest
        // ⚠️ 省略字段才是「清空该维度」；传了非字符串一律拒绝（避免字段名写错导致
        //    「静默清空全表」—— 与 `model.clearDead` 的 modelId 判据同款）。
        if ((req?.canonicalId !== undefined && typeof req.canonicalId !== 'string')
          || (req?.provider !== undefined && typeof req.provider !== 'string')) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'canonicalId / provider 必须是字符串或省略' },
          }
        }
        await pool.clearAggregateRejected(req?.canonicalId, req?.provider)
        ctx.logger.info('[jet-hub] 聚合：已清空拒绝表（按传入的维度）')
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ **第 9 处**（2026-10-19 复审补齐）：兄弟端点 `aggregate.setRejected`
        //   **已**接线，本端点写的是**同一张拒绝表**（只是按维度批量清空）⇒ 按接线
        //   规则属必接线。上一行那句「漏掉任一处的 `clearChoiceCache`」说的正是它。
        // ⚠️ 只失效 `aggregate` 自己（理由见 `setRejected` 那边）。
        // ⚠️ 排在写入之后：上面的 `return` 是 bad-request，一个字都没改。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateRejectionsResponse = {
          aggregateRejections: pool.listAggregateRejections(),
          aggregateAllowed: pool.listAggregateAllowed(),
        }
        return { ok: true, value }
      }

      /**
       * 手工「打开 / 关闭」某条候选是否参与轮换（用户 2026-10-15）。
       *
       * ⚠️ 与 `aggregate.setRejected` 是**同一枚开关的两个方向**，但落在**两张不同的表**上
       *（未接入临期折算的候选归白名单、已接入的归拒绝表 —— 见 `AggregateAllowedMap` 的说明）：
       * 故两个 case 的体例、日志、`clearChoiceCache` 必须**逐条对齐** ——
       * 漏掉任一处的 `clearChoiceCache`/指纹会让改动最多 60 秒后才生效（静默）。
       *
       * ⚠️ **本端点不做两表归一**（用户 2026-10-15 的修正）：写白名单**不得**顺手清拒绝表。
       */
      case 'aggregate.setAllowed': {
        const req = payload as RpcAggregateSetAllowedRequest
        if (typeof req?.canonicalId !== 'string' || req.canonicalId.length === 0
          || typeof req.provider !== 'string' || req.provider.length === 0
          || typeof req.realId !== 'string' || req.realId.length === 0) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'canonicalId / provider / realId 必填' },
          }
        }
        const gateKey = modelAdapters?.['aggregate']?.gateKey?.(req.canonicalId, req.provider, req.realId) ?? req.canonicalId
        await pool.setAggregateAllowed(gateKey, req.provider, req.realId, req.allowed === true)
        ctx.logger.info(
          `[jet-hub] 聚合：${req.allowed === true ? '手工打开' : '取消手工打开'} `
          + `${req.canonicalId} 的候选 ${req.provider}/${req.realId}`,
        )
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ 与 `aggregate.setRejected` **逐条对齐**（漏一处两个方向就会不同步）：
        //    额外失效 `aggregate` 自己的目录缓存，且**只**失效它一个（理由见那边）。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateRejectionsResponse = {
          aggregateRejections: pool.listAggregateRejections(),
          aggregateAllowed: pool.listAggregateAllowed(),
        }
        return { ok: true, value }
      }

      /**
       * 写入某虚拟模型的**手工排序**（面板拖动结束时调用，整体提交）。
       *
       * ⚠️ `order` 必须是**字符串数组**：传字符串会被逐字符处理（`String(undefined)` 的同类形态，
       *    本仓库有专门判据）。**不得**接受畸形后静默清空顺序 —— 那等于用户拖完一次顺序就没了
       *   （比报错更糟）。
       * ⚠️ 返回的是**服务端过滤去重后**的权威数组（不是入参回声）⇒ 客户端据此校正本地状态。
       */
      case 'aggregate.setOrder': {
        const req = payload as RpcAggregateSetOrderRequest
        if (typeof req?.canonicalId !== 'string' || req.canonicalId.length === 0
          || !Array.isArray(req.order)
          || req.order.some((entry) => typeof entry !== 'string')) {
          return {
            ok: false,
            error: { code: 'bad-request', message: 'canonicalId 必填且 order 必须是字符串数组' },
          }
        }
        const order = await pool.setAggregateOrder(req.canonicalId, req.order)
        ctx.logger.info(`[jet-hub] 聚合：写入 ${req.canonicalId} 的手工顺序（${order.length} 条）`)
        // ⚠️ 顺序**参与**候选排序 ⇒ 顺序变了缓存里的候选序就失效了（指纹也含它，双保险）。
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ 同上：额外失效 `aggregate` 自己的目录缓存，且**只**失效它一个。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateSetOrderResponse = { canonicalId: req.canonicalId, order }
        return { ok: true, value }
      }

      /**
       * 切换排序模式（顶部 toggle：按临期 / 按手工）。
       *
       * ⚠️ 只接受两个字面量：畸形值若被静默接受，面板会显示「按手工」而宿主按临期路由
       *（显示与行为分叉）。
       */
      case 'aggregate.setOrderMode': {
        const req = payload as RpcAggregateSetOrderModeRequest
        if (req?.mode !== 'expiry' && req?.mode !== 'manual') {
          return {
            ok: false,
            error: { code: 'bad-request', message: "mode 必须是 'expiry' 或 'manual'" },
          }
        }
        await pool.setAggregateOrderMode(req.mode)
        ctx.logger.info(`[jet-hub] 聚合：排序模式切换为「${req.mode === 'manual' ? '按手工' : '按临期'}」`)
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ **第 10 处**（2026-10-19 复审补齐）：`orderMode` 是
        //   `routingFingerprint()` 的**四项输入之一**（`aggregate-adapter.ts`），
        //   即「改这三张表 ⇒ 候选序缓存失效」的真实机制的一环 ⇒ 按接线规则属必接线。
        // ⚠️ 只失效 `aggregate` 自己（理由见 `setRejected` 那边）。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateSetOrderModeResponse = { orderMode: pool.listAggregateOrderMode() }
        return { ok: true, value }
      }

      /**
       * 一键「拒绝非临期」：把所有**未接入临期折算**渠道上的候选恢复成
       * 「默认不参与轮换」的初始态（用户后续仍可逐条手工打开）。
       *
       * ⚠️⚠️ `keepProviders` 必须从 `WIRED_EXPIRY_PROVIDERS` **取引用**，不得在这里写死一份副本：
       *    写死会随「新接入一个渠道」静默漂移 —— 那一键按钮会开始清掉**已接入**渠道的白名单，
       *    而它们的白名单是**有意义**的（用户可能手工打开了某条已接入候选）。
       *
       * ⚠️ 账号池**不该知道**「接入折算」是什么语义：它只收到「保留哪些 provider」的清单
       *   ⇒ 依赖方向仍是「上层知道下层」。这样「谁是未接入渠道」的权威只有那一个常量。
       *
       * ⚠️ `cleared === 0` 也回 `ok: true`：幂等点击**不是错误**（面板据计数决定文案）。
       */
      case 'aggregate.rejectNonExpiring': {
        const { cleared, aggregateAllowed } = await pool.clearAggregateAllowedExcept(WIRED_EXPIRY_PROVIDERS)
        ctx.logger.info(`[jet-hub] 聚合：一键拒绝非临期，恢复 ${cleared} 条候选为默认不参与`)
        modelAdapters?.['aggregate']?.clearChoiceCache?.()
        // ⚠️ **第 11 处**（2026-10-19 复审补齐）：本端点写的是**聚合白名单**
        //   （`clearAggregateAllowedExcept`）⇒ 与 `setAllowed` 同一张表，按接线
        //   规则属必接线（`cleared === 0` 也算一次写入：幂等点击同样是「用户刚
        //   要求过那个状态」，目录该重读一次）。
        // ⚠️ 只失效 `aggregate` 自己（理由见 `setRejected` 那边）。
        invalidateCatalogCache(AGGREGATE_PROVIDER)
        const value: RpcAggregateRejectNonExpiringResponse = { cleared, aggregateAllowed }
        return { ok: true, value }
      }

      /**
       * 聚合 provider **上次实际转发成功的渠道**（P3，供用量徽标）。
       *
       * ⚠️⚠️ **必须是纯内存读、零网络零余额查询**（规格 §6.3 的 P2）：
       * 徽标在**门控阶段**就要拿到它 —— 重定向必须发生在
       * `supportsCreditBalance` 门控**之前**（那行是既有断言逐字钉住的，不得修改），
       * 而门控阶段是**同步渲染路径**，查网络会让外层渲染抖动（渠道变一次、
       * 徽标闪一次）。
       *
       * ⚠️ 语义是**真实历史**（已发生的转发），**不是预测** —— 不用
       * `pickCurrentAutoProvider`（预测语义 + 有网络成本）。
       *
       * ⚠️ 无历史 ⇒ `{ provider: null }` ⇒ 客户端**不渲染**徽标（规格 §6.3 的 P4）。
       */
      case 'aggregate.activeProvider': {
        const source = modelAdapters?.['aggregate']
        // ⚠️ 未注册时回 `{ provider: null }` 而**不是**报错：徽标是**可选装饰**，
        //    为它报错会让会话输入区出现无意义的错误（本仓库对「非关键路径失败」
        //    的既有取向是安静降级，见 `usage-badge.js` 的目录解析注释）。
        const canonicalId = (payload as { canonicalId?: unknown } | undefined)?.canonicalId
        const sessionId = (payload as { sessionId?: unknown } | undefined)?.sessionId
        const provider = typeof canonicalId === 'string' && canonicalId.length > 0
          ? (source?.activeProvider?.(
            canonicalId,
            typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined,
          ) ?? null)
          : (source?.activeProvider?.() ?? null)
        const value: RpcAggregateActiveProviderResponse = { provider }
        return { ok: true, value }
      }

      /**
       * 「按临期排序」用的候选到期时刻（面板的可选按钮，用户 2026-10-07 选定）。
       *
       * ⚠️⚠️ **这是唯一会做余额探测的面板端点** —— `describeCatalog` 的契约是
       * **零余额查询**（规格 §8.3，有专门用例断言），而「按临期排序」必须探测
       * 才知道顺序。⇒ 分开：面板默认零探测，用户点按钮才走这里。
       *
       * ⚠️ 未注册时回**空表**而不是报错：面板据此保持字母序并提示，
       * 不影响其余功能（与 `aggregate.activeProvider` 的安静降级同取向）。
       *
       * ⚠️ `force`（可选，默认 false，2026-10-15 加）：`true` 时绕过**探针自己的**
       * 折算缓存（{@link EXPIRY_CACHE_TTL_MS} 60 秒）。面板的按临期模式每 5 分钟
       * 自动重探一次、用户手动点也算重探 ⇒ 那两种情形都该拿**新鲜**值，
       * 否则「每 5 分钟刷新」实际是「每 5 分钟读一次 60 秒缓存」（近似无差别，
       * 但用户点「刷新」时期待的是真重查）。
       * 只有显式重探才传 `true`；进入模式时那次传 `false`（省钱）。
       */
      case 'aggregate.expiryOrder': {
        const source = modelAdapters?.['aggregate']
        const force = (payload as { force?: unknown } | undefined)?.force === true
        const order = source?.describeExpiryOrder === undefined
          ? {}
          : await source.describeExpiryOrder(_signal, force)
        const value: RpcAggregateExpiryOrderResponse = { order }
        return { ok: true, value }
      }

      // ── 本机 OpenAI 网关（`src/openai-gateway/`）──
      case 'gateway.getEnabled': {
        // ⚠️ **每个字段独立降级**：这里是设置页唯一的网关状态来源，任何一个附属
        // 字段采集失败都不该让**整个面板变空白**（开关、地址、密钥全看不到），
        // 更不该把用户挡在「关掉网关」这条自救路径之外。
        // 失败一律降级为 null / []，并在 logger 里带上是哪一步失败的。
        const degrade = async <T,>(step: string, run: () => T | Promise<T>, fallback: T): Promise<T> => {
          try {
            return await run()
          } catch (error) {
            ctx.logger.warn(
              `[jet-hub] gateway.getEnabled 的「${step}」读取失败，该字段降级为默认值：${String(error)}`,
            )
            return fallback
          }
        }
        const blockedByEnv = await degrade('env 开关', () => !isGatewayEnabled(process.env), true)
        const apiKey = await degrade('API Key', () => gatewayApiKey(), null)
        const address = await degrade('监听地址', () => (blockedByEnv ? null : gatewayAddress() ?? null), null)
        const llm = llmServiceOf(ctx)
        const listed = llm?.listProviders !== undefined
          ? (() => {
            try {
              const value = llm.listProviders!()
              return Array.isArray(value) && value.length > 0 ? value : undefined
            } catch { return undefined }
          })()
          : undefined
        const adapters = Object.keys(modelAdapters ?? {}).map((id) => ({ id }))
        const providers = listed ?? (adapters.length > 0 ? adapters : undefined)
        // 目录来源要让**空状态能自解释**：用户看到空清单时必须能分辨「我没登录」
        // 与「宿主没给出任何可枚举的 provider」。
        const modelsSource: RpcGatewayStatusResponse['modelsSource'] =
          listed !== undefined ? 'catalog' : (adapters.length > 0 ? 'adapters' : 'none')
        const value: RpcGatewayStatusResponse = {
          enabled: await degrade('开关状态', () => pool.gatewayEnabled(), true),
          running: await degrade('运行态', () => isGatewayRunning(), false),
          blockedByEnv,
          // 局域网开关与其是否被 env host 覆盖（UI 据此禁用开关并说明原因）。
          allowLan: await degrade('局域网开关', () => pool.gatewayAllowLan(), false),
          hostFromEnv: await degrade('env host', () => isGatewayHostFromEnv(process.env), false),
          // 被 env 停用时即使 `enabled` 为真也不会监听，此时**不**回显地址，
          // 否则设置页会显示一个根本连不上的 URL。
          address,
          // 「期望运行但没监听」的结构化原因（Issue #11 建议 ②）：
          // `running: false` 本身分不清「用户关的」与「起不来的」。
          lastError: await degrade('失败原因', () => gatewayLastError(), null),
          publicUrl: gatewayPublicUrlOrNull(ctx.logger, 'gateway.getEnabled'),
          // ⚠️ 明文凭据：只用于设置页展示与复制，**不进日志**。
          apiKey: apiKey === null
            ? null
            : { value: apiKey.value, fromEnv: apiKey.fromEnv, path: apiKey.path },
          // 有些 agent（如 ZCode）不会主动扫目录，要靠用户手工填 ID，
          // 故这里把目录一并回传，让设置页内嵌展示。
          models: await degrade('模型目录', async () => {
            if (providers === undefined) {
              // ⚠️ 不能静默返回空：那会让用户以为是自己没登录，而真实原因是
              // 宿主根本没给出任何可枚举的 provider。modelsSource 会把这件事
              // 如实带到 UI 上。
              ctx.logger.warn('[jet-hub] gateway.getEnabled：既取不到 llm.listProviders，也没有任何已注册适配器可作兜底，模型清单为空')
              return [] as RpcGatewayModel[]
            }
            return collectGatewayCatalog(llm, providers, (provider, error) => {
              ctx.logger.warn(`[jet-hub] ${provider} 模型目录读取失败，已从网关列表跳过：${String(error)}`)
            })
          }, [] as RpcGatewayModel[]),
          modelsSource,
        }
        return { ok: true, value }
      }

      case 'gateway.setEnabled': {
        const req = payload as RpcGatewaySetEnabledRequest
        // ⚠️ 不做默认值猜测，与 `provider.setEnabled` 同约定：
        // 默认成 true 会静默打开用户特意关闭的网关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        // 先落盘再启停：启停失败（端口冲突）不该让已写入的开关回滚成
        // 「看起来没生效」——状态与运行态分开，由 status 的 running 字段区分。
        await pool.setGatewayEnabled(req.enabled)
        setGatewayDesiredEnabled(req.enabled)
        await applyGatewayDesiredState()
        const blockedByEnv = !isGatewayEnabled(process.env)
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}本机 OpenAI 网关`
          + `${blockedByEnv ? '（已被 DSH_OPENAI_GATEWAY_ENABLED 阻止）' : isGatewayRunning() ? '' : '（未在监听）'}`,
        )
        // 开关切换会创建/销毁实例，密钥随之可能从「尚无」变成「已生成」。
        const key = gatewayApiKey()
        const llm = llmServiceOf(ctx)
        // 刚打开网关 ⇒ 目录可能刚从空变成有值，必须重新采集。
        // ⚠️ 同样不让目录采集拖垮整个响应：它只是回传的附加值。
        const providers = req.enabled ? providerIdsOf(llm, modelAdapters) : undefined
        const modelsSource: RpcGatewayStatusResponse['modelsSource'] = !req.enabled
          ? 'none'
          : (llm?.listProviders !== undefined ? 'catalog' : (Object.keys(modelAdapters ?? {}).length > 0 ? 'adapters' : 'none'))
        const models = providers === undefined
          ? []
          : await collectGatewayCatalog(llm, providers, (provider, error) => {
            ctx.logger.warn(`[jet-hub] ${provider} 模型目录读取失败，已从网关列表跳过：${String(error)}`)
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] gateway.setEnabled 的模型目录刷新失败：${String(error)}`)
            return [] as RpcGatewayModel[]
          })
        const value: RpcGatewayStatusResponse = {
          enabled: req.enabled,
          running: isGatewayRunning(),
          blockedByEnv,
          allowLan: pool.gatewayAllowLan(),
          hostFromEnv: isGatewayHostFromEnv(process.env),
          address: blockedByEnv ? null : gatewayAddress() ?? null,
          // ⚠️ 三个网关 RPC 都必须回传（见 `gatewayPublicUrlOrNull` 的注释）。
          publicUrl: gatewayPublicUrlOrNull(ctx.logger, 'gateway.setEnabled'),
          // 「期望运行但没监听」的结构化原因（Issue #11 建议 ②）。
          lastError: gatewayLastError(),
          apiKey: key === null ? null : { value: key.value, fromEnv: key.fromEnv, path: key.path },
          models,
          modelsSource,
        }
        return { ok: true, value }
      }

      /**
       * ── 「允许局域网访问」开关（2026-10-20）──
       *
       * 语义：**开** = 网关绑 `0.0.0.0`（全部网卡，局域网可达）；**关** = 只绑
       * 回环/env 配置的本机地址。⚠️ env 显式给了 `DSH_OPENAI_GATEWAY_HOST` 时
       * 本开关**不生效**（env 是运维口径，优先级更高）——此时仍照常落盘用户的
       * 选择，但日志与 status 的 `hostFromEnv` 会把这件事带回 UI。
       */
      case 'gateway.setAllowLan': {
        const req = payload as RpcGatewaySetAllowLanRequest
        // ⚠️ 与 `gateway.setEnabled` 同约定：不做默认值猜测 —— 默认成 true 会
        // 静默把网关暴露给整个网络。
        if (typeof req.allowLan !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 allowLan 必填' } }
        }
        // 先落盘再换绑（与 `gateway.setEnabled` 同序）：换绑失败（端口被旧连接
        // 占用等）不该让已写入的选择回滚成「看起来没生效」。
        await pool.setGatewayAllowLan(req.allowLan)
        setGatewayDesiredAllowLan(req.allowLan)
        await applyGatewayDesiredState()
        const blockedByEnv = !isGatewayEnabled(process.env)
        const hostFromEnv = isGatewayHostFromEnv(process.env)
        ctx.logger.info(
          `[jet-hub] ${req.allowLan ? '打开' : '关闭'}网关「允许局域网访问」`
            + `${hostFromEnv ? '（已被 DSH_OPENAI_GATEWAY_HOST 覆盖，本开关不生效）' : ''}`
            + `${blockedByEnv ? '（网关整体已被 DSH_OPENAI_GATEWAY_ENABLED 停用）' : isGatewayRunning() ? '' : '（网关未在监听）'}`,
        )
        const key = gatewayApiKey()
        const llm = llmServiceOf(ctx)
        // 网关在跑 ⇒ 实例可能刚被重建，目录照 setEnabled 的口径重新采集；
        // 网关没跑（被关/env 停用）时开关只落盘，不采目录。
        const gatewayOn = !blockedByEnv && pool.gatewayEnabled()
        const providers = gatewayOn ? providerIdsOf(llm, modelAdapters) : undefined
        const modelsSource: RpcGatewayStatusResponse['modelsSource'] = !gatewayOn
          ? 'none'
          : (llm?.listProviders !== undefined ? 'catalog' : (Object.keys(modelAdapters ?? {}).length > 0 ? 'adapters' : 'none'))
        const models = providers === undefined
          ? []
          : await collectGatewayCatalog(llm, providers, (provider, error) => {
            ctx.logger.warn(`[jet-hub] ${provider} 模型目录读取失败，已从网关列表跳过：${String(error)}`)
          }).catch((error: unknown) => {
            ctx.logger.warn(`[jet-hub] gateway.setAllowLan 的模型目录刷新失败：${String(error)}`)
            return [] as RpcGatewayModel[]
          })
        const value: RpcGatewayStatusResponse = {
          enabled: pool.gatewayEnabled(),
          running: isGatewayRunning(),
          blockedByEnv,
          allowLan: pool.gatewayAllowLan(),
          hostFromEnv,
          address: blockedByEnv ? null : gatewayAddress() ?? null,
          // ⚠️ 三个网关 RPC 都必须回传（见 `gatewayPublicUrlOrNull` 的注释）。
          publicUrl: gatewayPublicUrlOrNull(ctx.logger, 'gateway.setAllowLan'),
          // 「期望运行但没监听」的结构化原因（Issue #11 建议 ②）。
          lastError: gatewayLastError(),
          apiKey: key === null ? null : { value: key.value, fromEnv: key.fromEnv, path: key.path },
          models,
          modelsSource,
        }
        return { ok: true, value }
      }

      // ── 「默认取最强思考档」总开关（2026-11-11 用户功能）──
      //
      // 语义：**开**（默认）= 选完模型后思考强度自动取该模型声明的最高档；
      // **关** = 逐字节回到改动前（各家适配器自己的 `defaultEffort`）。
      // 消费方是 `src/reasoning-default.ts` 的 `withStrongestDefaultEffort` 与
      // `session-title.ts` 的降档腿 —— 两者**同开同关**（见 `reasoning-default.ts`
      // 里 `titleEffortWhenStrongest` 的注释）。
      //
      // ⚠️ 读的是偏好文档（每次现读），不是进程内缓存的值：写盘后下一轮请求
      // 立即生效，不需要重启，也没有需要失效的派生状态。
      case 'reasoningDefault.getEnabled': {
        const value: RpcReasoningDefaultGetEnabledResponse = { enabled: reasoningPreferences.load() }
        return { ok: true, value }
      }

      case 'reasoningDefault.setEnabled': {
        const req = payload as RpcReasoningDefaultSetEnabledRequest
        // ⚠️ 与 `gateway.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        await reasoningPreferences.save(req.enabled)
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}「默认取最强思考档」`
          + `${req.enabled ? '（选完模型后一律用最高档）' : '（回到各家自己的默认档）'}`,
        )
        // 回读落盘值（而不是回传入参）：见 `RpcReasoningDefaultSetEnabledResponse` 的注释。
        const value: RpcReasoningDefaultSetEnabledResponse = { enabled: reasoningPreferences.load() }
        return { ok: true, value }
      }

      // ── 「新建账号时自动打开浏览器授权页」总开关（2026-11-23）──
      //
      // 语义：**开**（默认）= 点「+ 新建账号」后宿主 / 客户端自动打开授权页；
      // **关** = 不自动开窗，授权链接复制到剪贴板并显示在账号面板里。
      // 消费方有两处：① 宿主闸门（`src/login.ts` 的 `openBrowser` /
      // `openIncognitoWindow`、raccoon 授权页）；② 客户端 `createAccount` 的
      // 手动模式分流（`plugin-src/client/jet-hub.js`）。
      //
      // ⚠️ 读的是偏好文档（每次现读），写盘后宿主闸门下一轮立即生效；
      // 客户端那份由设置页写入后同步更新（同一次 RPC 的回包）。
      case 'loginPreferences.getEnabled': {
        const value: RpcLoginPreferencesGetEnabledResponse = { enabled: loginPreferences.load() }
        return { ok: true, value }
      }

      case 'loginPreferences.setEnabled': {
        const req = payload as RpcLoginPreferencesSetEnabledRequest
        // ⚠️ 与 `gateway.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        await loginPreferences.save(req.enabled)
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}「新建账号时自动打开浏览器授权页」`
          + `${req.enabled ? '（恢复自动开窗）' : '（改为复制授权链接）'}`,
        )
        // 回读落盘值（而不是回传入参）：见 `RpcLoginPreferencesSetEnabledResponse` 的注释。
        const value: RpcLoginPreferencesSetEnabledResponse = { enabled: loginPreferences.load() }
        return { ok: true, value }
      }

      // ── 渠道原生搜索总开关（Jet Hub 页头的开关）──
      //
      // 语义：**开** = 支持原生搜索的渠道（CodeBuddy / WorkBuddy）走自己后端的
      // 搜索接口；**关** = 所有渠道一律回官方 DeepSeek 搜索。
      // 消费方是 `src/web-native.ts` 的 `tools/execute` 监听器（经 `index.ts`
      // 传入 `() => pool.nativeWebSearchEnabled()`）。
      case 'nativeSearch.getEnabled': {
        const value: RpcNativeSearchGetEnabledResponse = { enabled: pool.nativeWebSearchEnabled() }
        return { ok: true, value }
      }

      case 'nativeSearch.setEnabled': {
        const req = payload as RpcNativeSearchSetEnabledRequest
        // ⚠️ 与 `gateway.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        await pool.setNativeWebSearchEnabled(req.enabled)
        // 不刷新任何缓存：监听器是**每次现读** `pool.nativeWebSearchEnabled()`，
        // 写完即生效（没有需要失效的派生状态）。
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}渠道原生搜索`
          + `${req.enabled ? '' : '（所有渠道改用 DeepSeek 官方搜索）'}`,
        )
        const value: RpcNativeSearchSetEnabledResponse = { enabled: pool.nativeWebSearchEnabled() }
        return { ok: true, value }
      }

      // ── 「analyzeImage 识图工具」总开关（Jet Hub 设置页的开关）──
      //
      // 语义：**开**（默认）= `analyzeImage` 按既有行为注册并注入 codearts 文本
      // 模型的路由；**关** = 工具全局不启用 —— 逐请求从**所有**渠道的工具表里
      // 摘掉（`codearts-vision.ts` 的 `withRoutedProvider` 全局关分支），工具自身
      // `execute` 兜底拒绝。两侧都每次现读 ⇒ 热切换立即生效，无需重启。
      case 'analyzeImage.getEnabled': {
        const value: RpcAnalyzeImageGetEnabledResponse = { enabled: pool.analyzeImageEnabled() }
        return { ok: true, value }
      }

      case 'analyzeImage.setEnabled': {
        const req = payload as RpcAnalyzeImageSetEnabledRequest
        // ⚠️ 与 `gateway.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        /**
         * ⚠️⚠️ **通知注册层必须放在 `finally`**（正向审计 2026-12-26）：
         * `AccountPool.setAnalyzeImageEnabled` 是「**先翻内存缓存、再 await 落盘**」，
         * 落盘失败时缓存已经翻面。若通知只写在 await 之后，失败那次就成了
         * 「缓存=关、注册表=仍注册」的半个状态 —— 正是本 PR 要消灭的形态。
         * 放 finally 后，注册表永远跟着**缓存**（而非落盘结果）走。
         */
        let saveError: unknown
        try {
          await pool.setAnalyzeImageEnabled(req.enabled)
        } catch (error) {
          saveError = error
        } finally {
          // ⚠️⚠️ **必须显式通知注册层**（2026-12-26 真实缺陷的修法）：
          // 摘除包装与 execute 兜底虽然每次现读，但**注入上下文的工具声明**来自
          // 注册表（`systemPrompt.assemble` 的 `assembly.tools`，PTC 模式下还有
          // `tools:sdk` 提示段）—— 只改开关不注销，模型仍会被告知「有这个工具」。
          // 故这里必须让 `installAnalyzeImage` 的订阅者真正注册/注销一次。
          notifyAnalyzeImageEnabledChanged()
        }
        if (saveError !== undefined) {
          return {
            ok: false,
            error: {
              code: 'server-error',
              message: `开关已在本进程生效，但落盘失败（重启后会回到旧值）：${
                saveError instanceof Error ? saveError.message : String(saveError)
              }`,
            },
          }
        }
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}analyzeImage 识图工具`
          + `${req.enabled ? '' : '（该工具全局不启用：所有渠道的工具表不再注入，直调兜底拒绝）'}`,
        )
        const value: RpcAnalyzeImageSetEnabledResponse = { enabled: pool.analyzeImageEnabled() }
        return { ok: true, value }
      }

      // ── 「会话负载均衡」总开关（Jet Hub 面板页头的开关）──
      //
      // 语义：**开** = 多账号按 DSH sessionId 做会话亲和（同一会话**优先**
      // 落同一账号；账号今日负载达阈值后会被沉底、正在跑的会话会迁移一次），
      // 没有 sessionId 的请求随机分摊；**关** = 回到「手动顺序首个可用账号」的
      // 既有语义。
      //
      // ⚠️ 这一个布尔是**全渠道共用的总闸**，但读它的目前只有两家：
      // `zcode`（经 `credential-resolver.ts` / `zcode-adapter.ts` 的选号路径）
      // 与 `marvis`（经 `src/index.ts` 的 `slots()` 排序，槽制路径）。其余
      // provider 不读 ⇒ 面板也不给它们渲染这个开关（见
      // `plugin-src/client/jet-hub.js` 的 `supportsSessionBalance`）。
      case 'sessionBalance.getEnabled': {
        const value: RpcSessionBalanceGetEnabledResponse = { enabled: pool.sessionBalanceEnabled() }
        return { ok: true, value }
      }

      case 'sessionBalance.setEnabled': {
        const req = payload as RpcSessionBalanceSetEnabledRequest
        // ⚠️ 与 `nativeSearch.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        await pool.setSessionBalanceEnabled(req.enabled)
        // 不刷新任何缓存：选号路径**每次现读** `pool.sessionBalanceEnabled()`，
        // 写完即生效（没有需要失效的派生状态）。
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'}会话负载均衡（ZCode / Marvis）`
          + `${req.enabled ? '' : '（两家都回到手动顺序优先选号）'}`,
        )
        const value: RpcSessionBalanceSetEnabledResponse = { enabled: pool.sessionBalanceEnabled() }
        return { ok: true, value }
      }

      case 'qoderTrafficGuard.getEnabled':
      case 'qoderTrafficGuard.setEnabled': {
        const req = payload as { provider?: unknown; enabled?: unknown } | undefined
        const provider = req?.provider
        if (provider !== 'qoder' && provider !== 'qodercn') {
          return { ok: false, error: { code: 'bad-request', message: '请选择 Qoder 或 Qoder CN' } }
        }
        if (method === 'qoderTrafficGuard.setEnabled') {
          if (typeof req?.enabled !== 'boolean') {
            return { ok: false, error: { code: 'bad-request', message: 'enabled 必须是布尔值' } }
          }
          await pool.setQoderTrafficGuardEnabled(provider, req.enabled)
        }
        return { ok: true, value: { enabled: pool.qoderTrafficGuardEnabled(provider) } }
      }

      // ── 「请求间隔」：渠道级 / 模型级主动限速（GitHub issue #230）──
      //
      // 语义：**发出请求的最小间隔**（不是并发上限）。默认**全部关闭**，
      // 本功能**不预置任何渠道的默认值**。
      //
      // ⚠️ 只保存**用户配置**（毫秒数）；运行时的 lastSentAt 在
      // `src/rate-limit.ts` 的进程内存里，**不落 state.json**。
      // ⚠️ 主动限速与 `modelRateLimits` 冷却**互不改写**：前者预防、后者兜底。
      case 'requestInterval.get':
      case 'requestInterval.set': {
        const req = payload as (RpcRequestIntervalGetRequest & RpcRequestIntervalSetRequest) | undefined
        if (typeof req?.provider !== 'string' || req.provider.trim().length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        const provider = req.provider.trim()
        const descriptor = descriptorOf(provider)
        if (descriptor === undefined || descriptor.channel !== true) {
          return { ok: false, error: { code: 'bad-request', message: `未知渠道：${provider}` } }
        }
        if (method === 'requestInterval.set') {
          const rawChannel = req.channelMs
          if (rawChannel !== undefined) {
            if (typeof rawChannel !== 'number' || !Number.isFinite(rawChannel)
              || rawChannel < 0 || rawChannel > MAX_REQUEST_INTERVAL_MS) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: `channelMs 必须是 0..${MAX_REQUEST_INTERVAL_MS} 的有限数字`,
                },
              }
            }
          }
          const rawModels = req.models
          if (rawModels !== undefined && (rawModels === null || typeof rawModels !== 'object' || Array.isArray(rawModels))) {
            return { ok: false, error: { code: 'bad-request', message: 'models 必须是对象' } }
          }
          const models: Record<string, number> = {}
          for (const [key, value] of Object.entries(rawModels ?? {})) {
            const model = key.trim()
            if (model.length === 0 || model === '__proto__' || model === 'constructor' || model === 'prototype') {
              return { ok: false, error: { code: 'bad-request', message: `非法模型 id：${key}` } }
            }
            if (typeof value !== 'number' || !Number.isFinite(value)
              || value < 0 || value > MAX_REQUEST_INTERVAL_MS) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: `${model} 的间隔必须是 0..${MAX_REQUEST_INTERVAL_MS} 的有限数字`,
                },
              }
            }
            // 0 = 关闭该模型的额外间隔；不落噪音键。
            if (value > 0) models[model] = Math.round(value)
          }
          await pool.setRequestInterval(provider, {
            ...(rawChannel === undefined ? {} : { channelMs: Math.round(rawChannel) }),
            ...(Object.keys(models).length === 0 ? {} : { models }),
          })
        }
        const current = pool.requestInterval(provider)
        const channelMs = current?.channelMs ?? 0
        const models = current?.models ?? {}
        const maxMs = Math.max(channelMs, ...Object.values(models))
        const value: RpcRequestIntervalResponse = { channelMs, models, maxMs }
        return { ok: true, value }
      }

      // ── buddy 账号守护（仅国内版 buddy；面板「账号保护」区）──
      //
      // 状态全部持久化在 state.json 的 buddyGuard 键。所有写操作都返回**落盘后重读的完整视图**，
      // 客户端不做乐观更新。
      case 'buddyGuard.get': {
        const value: RpcBuddyGuardResponse = { guard: resolveBuddyGuard().view() }
        return { ok: true, value }
      }

      case 'buddyGuard.setMode': {
        const req = payload as RpcBuddyGuardSetModeRequest
        if (!BUDDY_GUARD_MODES.includes(req?.mode)) {
          return { ok: false, error: { code: 'bad-request', message: 'mode 必须是 off / conservative / passion' } }
        }
        await resolveBuddyGuard().setMode(req.mode)
        const value: RpcBuddyGuardResponse = { guard: resolveBuddyGuard().view() }
        return { ok: true, value }
      }

      case 'buddyGuard.setGapMs': {
        const req = payload as RpcBuddyGuardSetGapRequest
        const invalid = validateBuddyGuardGapMs(req?.gapMs)
        if (invalid !== undefined) return { ok: false, error: { code: 'bad-request', message: invalid } }
        await resolveBuddyGuard().setGapMs(req.gapMs)
        const value: RpcBuddyGuardResponse = { guard: resolveBuddyGuard().view() }
        return { ok: true, value }
      }

      case 'buddyGuard.setRotatable': {
        const req = payload as RpcBuddyGuardSetRotatableRequest
        if (typeof req?.accountId !== 'string' || req.accountId.length === 0 || typeof req.rotatable !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: 'accountId 与非空布尔 rotatable 必填' } }
        }
        await resolveBuddyGuard().setRotatable(req.accountId, req.rotatable)
        const value: RpcBuddyGuardResponse = { guard: resolveBuddyGuard().view(), accountId: req.accountId, rotatable: req.rotatable }
        return { ok: true, value }
      }

      case 'buddyGuard.unlockRisk': {
        await resolveBuddyGuard().unlockRisk()
        const value: RpcBuddyGuardResponse = { guard: resolveBuddyGuard().view() }
        return { ok: true, value }
      }

      // ── 「严格手动顺序」（账号面板上每张渠道卡片一个开关）──
      //
      // 语义：**开** = 拖拽顺序是**唯一**的选号优先级（余额档位退化为「可用 /
      // 不可用」判据，「锁定永久积分」照旧生效）；**关**（缺键默认）= 升级前行为
      // （余额分档优先、档内才看手动顺序）。
      //
      // 消费方是 `credential-resolver.ts` 的分档编排（每次现读
      // `pool.strictManualOrder(providerId)`）。没有它时面板文案
      //「拖动卡片调整排序，按顺序选号」对**走余额分档的渠道**是一句假话 ——
      // 那正是「拖拽时灵时不灵」这条报障的根。
      case 'strictManualOrder.getEnabled': {
        const req = payload as RpcStrictManualOrderGetRequest
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        const value: RpcStrictManualOrderGetResponse = {
          enabled: pool.strictManualOrder(req.provider),
        }
        return { ok: true, value }
      }

      case 'strictManualOrder.setEnabled': {
        const req = payload as RpcStrictManualOrderSetRequest
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        // ⚠️ 与 `sessionBalance.setEnabled` 同约定：**不做默认值猜测** ——
        // 默认成 true 会静默打开用户特意关闭的开关（而本开关会改变选号策略，
        // 静默打开等于用户不知情地开始按拖拽序发请求）。
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        await pool.setStrictManualOrder(req.provider, req.enabled)
        // 不刷新任何缓存：选号路径**每次现读** `pool.strictManualOrder(provider)`。
        ctx.logger.info(
          `[jet-hub] ${req.enabled ? '打开' : '关闭'} ${req.provider} 的严格手动顺序`
          + `${req.enabled ? '（选号完全按拖拽序，余额档位只判可用性）' : '（回到余额分档优先）'}`,
        )
        const value: RpcStrictManualOrderSetResponse = { enabled: pool.strictManualOrder(req.provider) }
        return { ok: true, value }
      }

      // ── per-provider 积分分档窗口（面板「分档窗口」弹窗）──
      //
      // 语义：覆盖该渠道的「短期窗口」（≥ 此值算永久）与「临期窗口」（< 此值算临期）。
      // 优先级 = 本渠道设置 > 环境变量 > 内置默认，**只对当前 provider 生效**。
      //
      // ⚠️⚠️ **保存后立刻生效，不需要重启 / 重选模型 / 切会话**：
      // 两条消费链路（选号 `buddy-balance-selector` 与展示 `credits.*`）
      // 都通过 `resolveCreditWindow` **每次现读** `pool.creditWindow`，
      // 没有任何缓存 —— 这是本功能的硬承诺，改动消费者时不能破坏它
      //（`tests/unit/credit-window.spec.ts` 有守卫）。
      /**
       * ★ RPC: 档次窗口「固定帐号」下拉用的**启用账号位次表**（2026-11-23）。
       *
       * ## 为什么不复用 `account.getRotation`
       *
       * 那个端点的 `sessionId` 是**必填**的（它回答「本会话的起点是哪位」）。
       * 而档次窗口的「固定帐号」是**跨会话的 provider 级配置** ——
       * 它只需要「有哪些号、各自位次是多少」，与当前会话无关。
       *
       * ⚠️ 传一个假 sessionId 去骗过必填校验是**错的**：那会让
       * `preferredRotationFor` 返回一个与该会话无关的值，语义混乱。
       *
       * ## 位次口径
       *
       * **只数启用账号**（`enabled !== false`），按池序 1-based ——
       * 与 `account.getRotation` 的 `mine` **逐字同口径**，
       * 否则用户在两处看到的「位次 3」会指向不同的号。
       */
      case 'credits.window.accounts': {
        const req = payload as { provider?: unknown }
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        const all = await pool.listAllAccounts()
        const mine = all.filter((a) => a.provider === req.provider && a.enabled !== false)
        const value = {
          accounts: mine.map((a, index) => ({
            position: index + 1,
            id: a.id,
            nickname: a.nickname ?? '',
          })),
        }
        return { ok: true, value }
      }

      /**
       * ★ RPC: 档次窗口用的「已启用模型 + 思考强度」清单（2026-11-23）。
       *
       * ## 作用
       *
       * 给「子代理模型」下拉供数：
       *
       * | 需求 | 来源 |
       * |---|---|
       * | 只列**已启用**的模型 | `pool.listDisabledModels()` 过滤（与设置页同一个真源）|
       * | 每个模型的思考档位 | `ctx.llm.listModels()` 的 `reasoning.efforts` |
       * | 默认档位 | 渠道偏好 `preferHighestEffort` ⇒ 取最强档 |
       *
       * ⚠️ **不折叠 `efforts` 为空**的模型：它照样可选（只是不显示强度下拉）。
       *
       * ⚠️ 没有任何模型 ⇒ 返回空数组而不是报错（UI 显示「本渠道暂无已启用模型」）。
       */
      case 'credits.window.models': {
        const req = payload as RpcCreditWindowModelsRequest
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        if (ctx.llm === undefined) {
          return { ok: false, error: { code: 'bad-request', message: 'llm 服务不可用' } }
        }
        let list: ReadonlyArray<{ id: string; name: string }>
        try {
          list = await ctx.llm.listModels(req.provider)
        } catch (error) {
          return {
            ok: false,
            error: { code: 'bad-request', message: `读取模型列表失败：${error instanceof Error ? error.message : String(error)}` },
          }
        }
        /**
         * ⚠️ **只保留已启用的**（用户 2026-11-23 要求：「就是设置里面启用的模型才行」）。
         *
         * 判据复用 `pool.listDisabledModels()` —— 与设置页的开关**同一真源**，
         * 不另写一套（本仓红线：同一语义不得两套判据）。
         */
        const disabled = pool.listDisabledModels(req.provider)
        const models: RpcCreditWindowModelEntry[] = []
        for (const m of list) {
          if (disabled[m.id] === true) continue
          /**
           * ⚠️⚠️ **思考档位必须走 `resolveModel()`，不能用 `listModels()`**
           *（2026-11-24 用户报障：「deepseek 就是有思考强度的呀」）。
           *
           * ## 缺陷
           *
           * 上一版从 `listModels()` 的返回值取 `m.reasoning?.efforts` ——
           * 但**骨架的 `toModelInfo()` 根本不输出 `reasoning` 字段**
           *（它只写 `provider` / `id` / `name` / `inputModalities` /
           * `description` / `contextWindow` / `badge`）。
           *
           * ⇒ 我这边拿到的 `efforts` **恒为空** ⇒ UI 永远显示「该模型无思考档位」。
           * ⇒ 而**主对话窗口**能正常选 `Extra High`，因为宿主用的是
           *    `resolveModel()`（它才读 `CatalogEntry.reasoning`）。
           *
           * ## 修法
           *
           * 对每个已启用的模型调 `resolveModel()` 取 `reasoning`。
           *
           * ⚠️ 逐模型查是 N 次调用，但 `resolveModel` 走的是**内存目录**
           *（`CatalogEntry` 已在适配器里备好），没有网络往返 —— 实测几十个
           *模型也在毫秒级。
           *
           * ⚠️ 单个模型 `resolveModel` 失败**不能拖垮整批**：吞掉并给空 `efforts`
           *（最坏结果是「该模型没有强度下拉」，而不是整个端点 500）。
           */
          let reasoning: { efforts?: ReadonlyArray<{ id: string; name: string }>; defaultEffort?: string } = {}
          try {
            const resolved = await ctx.llm.resolveModelInfo(req.provider, m.id)
            reasoning = (resolved?.reasoning ?? {}) as typeof reasoning
          } catch { /* 单个失败 ⇒ 当作「无思考档位」 */ }
          const efforts = (reasoning.efforts ?? []).map((e) => ({ id: e.id, name: e.name }))
          models.push({
            id: m.id,
            name: m.name,
            efforts,
            ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
          })
        }
        /**
         * ⚠️ **不引入 `preferHighestEffort` 这个新设置**（2026-11-23 简化）。
         *
         * 用户要求「默认选择设置里面的默认最高档选择（如果开启）」——
         * 现成的判据就是模型自己的 `efforts` 数组**最后一项**（强度序，弱→强）。
         *
         * 为一个「取数组末项」的动作新增一张持久化设置表，是过度设计
         * ⇒ 交给 UI 算（见 `credit-window-ui.js` 的 `defaultEffortOf`）。
         */
        const value: RpcCreditWindowModelsResponse = { models }
        return { ok: true, value }
      }

      case 'credits.window.get': {
        const req = payload as RpcCreditWindowGetRequest
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        const resolved = resolveCreditWindow(req.provider, safeCreditWindowReader(pool))
        const value: RpcCreditWindowResponse = {
          windowDays: resolved.windowDays,
          imminentDays: resolved.imminentDays,
          source: resolved.source,
          clamped: resolved.clamped,
          /**
           * ★★★ **两个积分阈值必须回传**（2026-11-27 上游审计 D2）。
           *
           * 不回传的后果（审计实测）：面板回填**恒空** ⇒ 用户看不到自己设过的值；
           * 更糟的是「清除」判据依赖它 ⇒ **已存的阈值清不掉**
           *（清空/填 0 都不发 payload ⇒ 后端保持原值 ⇒ 面板空着但仍降级）。
           */
          imminentFloor: resolved.imminentFloor,
          expiringFloor: resolved.expiringFloor,
          // ★ 子代理设置（没配则省略，保持响应形状与改动前一致）
          ...(() => {
            const sub = pool.subagentRotationFor(req.provider)
            return sub === undefined ? {} : { subagent: sub as unknown as RpcSubagentRotationSetting }
          })(),
        }
        return { ok: true, value }
      }

      case 'credits.window.set': {
        const req = payload as RpcCreditWindowSetRequest
        if (typeof req?.provider !== 'string' || req.provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 必填' } }
        }
        /**
         * ⚠️ **不做默认值猜测**（与 `strictManualOrder.setEnabled` 同约定）：
         * 字段若不是有限非负数一律拒绝，而不是「当成 0」或「当成未设置」。
         * 猜默认值的后果分别是「静默关掉某档」与「静默不动」——两种都不是用户意图。
         */

        const windowRaw = req.windowDays
        const imminentRaw = req.imminentDays
        /**
         * ★★★ **积分阈值**（2026-11-27 用户需求）。
         *
         * ⚠️ 与窗口天数**共用同一个校验器**（都是「非负有限数字」）——
         * 两条独立的校验必然漂移，且这里没有「阈值有别的合法域」可言。
         */
        const imminentFloorRaw = req.imminentFloor
        const expiringFloorRaw = req.expiringFloor
        const bad = (name: string, raw: unknown): string | null =>
          (raw === undefined || raw === null)
            ? null
            : (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0
              ? `${name} 必须是非负有限数字（收到 ${JSON.stringify(raw)}）`
              : null)
        const badWindow = bad('windowDays', windowRaw)
        const badImminent = bad('imminentDays', imminentRaw)
        const badImminentFloor = bad('imminentFloor', imminentFloorRaw)
        const badExpiringFloor = bad('expiringFloor', expiringFloorRaw)
        const badField = badWindow ?? badImminent ?? badImminentFloor ?? badExpiringFloor
        if (badField !== null) {
          return { ok: false, error: { code: 'bad-request', message: badField } }
        }
        const windowDays = windowRaw === undefined || windowRaw === null ? undefined : (windowRaw as number)
        const imminentDays = imminentRaw === undefined || imminentRaw === null ? undefined : (imminentRaw as number)
        /**
         * ⚠️ **阈值 `0` 与「不传」在语义上不同**：
         *
         * | 传入 | 含义 |
         * |---|---|
         * | `undefined` / `null` | **不动**（合并语义，与 windowDays 一致）|
         * | **`0`** | **关掉阈值**（用户主动清除）|
         * | `> 0` | 设该下限 |
         *
         * ⇒ `0` 必须能真正写进去，**不能**被归一成 `undefined`（那会让用户
         *   **永远关不掉已设的阈值** —— 面板空着、实际还在降级）。
         */
        const imminentFloor = imminentFloorRaw === undefined || imminentFloorRaw === null
          ? undefined
          : (imminentFloorRaw as number)
        const expiringFloor = expiringFloorRaw === undefined || expiringFloorRaw === null
          ? undefined
          : (expiringFloorRaw as number)
        /**
         * 合并语义：只传一个字段时另一个**保持原值**（不是清空）。
         * 两个都不传 ⇒ 整条删键（恢复默认）。
         */
        /**
         * ⚠️ 这里读的是「当前值」用于**合并**（只传一个字段时另一个保留原值）。
         *
         * ## 为什么**必须**先断言 pool 支持读当前值（2026-11-21 对抗审计 P2-3）
         *
         * 本段原有一个 `const canReadCurrent = typeof pool.creditWindow === 'function'`
         * —— **定义了却零使用点**（死变量），而它上方的注释逐字写着「写路径若拿到
         * 不完整的 pool 应当**明确报错**而不是静默当作『未设置』」。承诺没兑现：
         * 真出现不完整 pool 时，`current` 恒 `undefined` ⇒ 只传一个字段的「部分更新」
         * 会退化成「整体覆盖」⇒ **另一个字段被悄悄清空**，正是注释要防的症状。
         *
         * ⇒ 把死变量变成真闸门：宁可让这个端点显式失败（用户看到可读错误、
         *    设置不会被无声改写），也不允许静默丢字段。
         *
         * ⚠️ 真实宿主一定实现了该方法（`AccountPool.creditWindow`），
         *    这条只会挡「单测替身漏实现」与「版本错配」两种情形。
         */
        if (typeof (pool as { creditWindow?: unknown }).creditWindow !== 'function') {
          return { ok: false, error: { code: 'internal', message: '账号池不支持按渠道读取分档窗口，无法安全执行「只改一个字段」的部分更新（另一个字段会被覆盖）。请升级宿主后重试。' } }
        }
        const current = safeCreditWindowReader(pool)(req.provider)
        /**
         * ★★★ **两个阈值也参与「是否有窗口改动」的判据**（2026-11-27）。
         *
         * ⚠️ 若不参与：「只改阈值」的请求会被判成 `next === undefined`
         *   ⇒ 与「恢复默认」同形 ⇒ **阈值被静默丢弃**（而且窗口天数被删键）。
         *   这正是 2026-11-24 那个「只改子代理设置，窗口天数回归默认」缺陷的
         *   同一形态 —— 新增字段时必须回头看这条判据。
         */
        const hasAnyWindowField = windowDays !== undefined || imminentDays !== undefined
          || imminentFloor !== undefined || expiringFloor !== undefined
        const next = hasAnyWindowField
          ? {
            ...(windowDays === undefined ? current?.windowDays === undefined ? {} : { windowDays: current.windowDays } : { windowDays }),
            ...(imminentDays === undefined ? current?.imminentDays === undefined ? {} : { imminentDays: current.imminentDays } : { imminentDays }),
            /**
             * ⚠️ 阈值的合并语义与天数**逐字同构**：不传 ⇒ 保持原值。
             * ⚠️ 但**没有 `=== 0 就省略`** 那层：`0` 是合法的「关掉」，必须写进去。
             */
            ...(imminentFloor === undefined ? current?.imminentFloor === undefined ? {} : { imminentFloor: current.imminentFloor } : { imminentFloor }),
            ...(expiringFloor === undefined ? current?.expiringFloor === undefined ? {} : { expiringFloor: current.expiringFloor } : { expiringFloor }),
          }
          : undefined
        /**
         * ⚠️⚠️ **两个天数都没传时的两种语义必须分开**（2026-11-24 真缺陷）。
         *
         * ## 症状（用户原话）
         *
         * > 「只要在模型下拉框重新选择模型了，点击保存后，
         * >   档次窗口中的短期和临期天数就会自动回归默认」
         *
         * ## 根因
         *
         * 既有契约是「两个天数都不传 ⇒ **恢复默认**（删键）」，
         * 而「只改子代理设置」的请求**恰好也是**两个天数都不传
         * ⇒ 被误当成「恢复默认」⇒ 窗口天数被抹掉。
         *
         * ⇒ 两种意图必须区分：
         *
         * | 请求形状 | 意图 | 动作 |
         * |---|---|---|
         * | 只有 `provider` | 恢复默认 | **删键**（走 `setCreditWindow(undefined)`）|
         * | `provider` + `subagent` | 只改子代理 | **完全不碰窗口天数** |
         *
         * ⚠️ 判据是「本次请求**是否带了 `subagent` 键**」，不是「`subagent` 是否为
         *    `null`」—— 传 `null` 是「清除子代理设置」，那同样是「只改子代理」，
         *    不该顺带重置窗口天数。
         *
         * ⚠️ 不能用「池里当前是否有 subagent」当判据：那是**服务端状态**，
         *    与用户这次的意图无关（老数据没 subagent 时反而会被误判成恢复默认）。
         */
        const hasSubagentKey = req.subagent !== undefined
        /**
         * `next !== undefined` ⇒ 本次带了天数 ⇒ 正常合并写入。
         * `next === undefined` 且没带 subagent ⇒ 真的「恢复默认」⇒ 删键。
         * `next === undefined` 但带了 subagent ⇒ **只改子代理** ⇒ 跳过。
         */
        if (next !== undefined || !hasSubagentKey) {
          await pool.setCreditWindow(req.provider, next)
        }
        /**
         * ★★★ **子代理设置**（2026-11-23）。
         *
         * ## 语义
         *
         * | 传入 | 行为 |
         * |---|---|
         * | `undefined`（不传该键）| **不动**（合并语义，与 windowDays 一致）|
         * | `null` | **清除** |
         * | 对象 | **严格校验**后写入 |
         *
         * ## ⚠️ 非法值一律 `bad-request`，**不静默丢弃**
         *
         * 静默丢弃会让用户以为「新设置已生效」（他确实点了保存），
         * 实际跑的还是旧配置 —— 症状是「我设了顺序分布，怎么还是同一个号」，
         * 且零报错、无从排查。
         * ⇒ 宁可拒绝这次写入，让用户看到明确错误（与 `account.setRotation`
         *   的 `tierAtSelection` 校验同款纪律）。
         */
        const rawSub = req.subagent
        if (rawSub !== undefined) {
          if (rawSub === null) {
            await pool.setSubagentRotation(req.provider, undefined)
          } else {
            /** ① `startMode` 必须是合法枚举。 */
            if (!isSubagentStartMode(rawSub.startMode)) {
              return {
                ok: false,
                error: {
                  code: 'bad-request',
                  message: `subagent.startMode 必须是 ${SUBAGENT_START_MODES.join(' / ')} 之一`
                    + `（收到 ${JSON.stringify(rawSub.startMode)}）`,
                },
              }
            }
            /**
             * ② `fixed` 模式**必须有合法位次**，且必须在范围内。
             *
             * ⚠️ 范围校验用**启用账号数**（与 `account.setRotation` 同口径）：
             * 否则用户会得到一个「选了永远不生效」的设置。
             */
            if (rawSub.startMode === 'fixed') {
              const pos = rawSub.fixedPosition
              if (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 1) {
                return {
                  ok: false,
                  error: {
                    code: 'bad-request',
                    message: `subagent.fixedPosition 必须是正整数（收到 ${JSON.stringify(pos)}）`,
                  },
                }
              }
              const enabledCount = (await pool.listAllAccounts())
                .filter((a) => a.provider === req.provider && a.enabled !== false).length
              if (pos > enabledCount) {
                return {
                  ok: false,
                  error: {
                    code: 'bad-request',
                    message: `subagent.fixedPosition ${pos} 超出范围（共 ${enabledCount} 个启用账号）`,
                  },
                }
              }
            }
            /**
             * ③ 模型 / 思考强度：**必须真实存在**（2026-11-24 第二轮审计 P1-5）。
             *
             * ## 原缺陷（上游原话）
             *
             * > 「**模型 id 零校验**即落盘并 `select()`。」
             *
             * 上一版只判「非空字符串」—— 用户（或老版本客户端）传一个
             * **不存在的模型 id** 时：
             * 1. 设置照常落盘；
             * 2. `subagent/start` 时 `agent.model.select({ model: '不存在的' })` 被拒；
             * 3. 而那个 `catch` 把它吞成静默 ⇒ **子代理一直用主代理模型**，
             *    用户以为「我设了」。
             *
             * ⇒ **零报错 + 界面显示已生效**，与「设了不生效」那类缺陷同形
             *（本 PR 已修过三次同一形态）。
             *
             * ## 校验口径必须与 `credits.window.models` **逐字同源**
             *
             * | 判据 | 来源 |
             * |---|---|
             * | 模型存在 | `ctx.llm.listModels(provider)` |
             * | 模型**已启用** | `pool.listDisabledModels(provider)[id] !== true` |
             * | 思考档位存在 | `ctx.llm.resolveModelInfo(provider, id).reasoning.efforts` |
             *
             * ⚠️ 前两条与 `credits.window.models` **同一个取数路径**（那是下拉框的真源）
             *    —— 否则「下拉框里能选、保存后被拒」或反之。
             */
            for (const [key, value] of [
              ['subagent.model', rawSub.model],
              ['subagent.reasoningEffort', rawSub.reasoningEffort],
            ] as const) {
              if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
                return {
                  ok: false,
                  error: { code: 'bad-request', message: `${key} 必须是非空字符串（收到 ${JSON.stringify(value)}）` },
                }
              }
            }
            /**
             * ⚠️ **模型存在性 + 已启用 + 档位合法性**
             *
             * ⚠️⚠️ **必须走导出的纯函数 `validateSubagentModelChoice()`**
             *（2026-11-24 上游批评：「`subagent-model-validation` 的用例是
             * **纯源码文本**，`if (false)` 注入仍 6/6 绿」）。
             *
             * ⇒ 判据抽成可 import 的纯函数后，用例才能**行为级**断言，
             *    而不是在源码里找字符串。
             */
            if (rawSub.model !== undefined && ctx.llm !== undefined) {
              const verdict = await validateSubagentModelChoice({
                model: rawSub.model,
                reasoningEffort: rawSub.reasoningEffort,
                listEnabledModelIds: async () => {
                  try {
                    const all = await ctx.llm!.listModels(req.provider)
                    const disabledForProvider = pool.listDisabledModels(req.provider)
                    return all
                      .filter((m) => disabledForProvider[m.id] !== true)
                      .map((m) => m.id)
                  } catch {
                    /** ⚠️ 目录读不到（离线 / 适配器未就绪）⇒ `undefined` = 跳过存在性校验。 */
                    return undefined
                  }
                },
                listEffortsOf: async (modelId: string) => {
                  try {
                    const resolved = await ctx.llm!.resolveModelInfo(req.provider, modelId)
                    return (resolved?.reasoning?.efforts ?? []).map((e) => String(e.id))
                  } catch {
                    /** ⚠️ 单个模型解析失败 ⇒ `undefined` = 跳过档位校验（不拦保存）。 */
                    return undefined
                  }
                },
              })
              if (verdict !== undefined) {
                return { ok: false, error: { code: 'bad-request', message: verdict } }
              }
            }
            await pool.setSubagentRotation(req.provider, {
              startMode: rawSub.startMode,
              ...(rawSub.fixedPosition === undefined ? {} : { fixedPosition: rawSub.fixedPosition }),
              ...(rawSub.model === undefined ? {} : { model: rawSub.model }),
              ...(rawSub.reasoningEffort === undefined ? {} : { reasoningEffort: rawSub.reasoningEffort }),
            })
          }
        }
        // ⚠️ 与 `credits.permanentLock` 同款：本次写入会改变**选号结果**
        //    （积分落到哪个档位），故广播一次让界面重读状态。
        broadcastCatalogChanged(ctx)
        const resolved = resolveCreditWindow(req.provider, safeCreditWindowReader(pool))
        ctx.logger.info(
          `[jet-hub] ${req.provider} 分档窗口 → 短期 ${resolved.windowDays} 天 / 临期 ${resolved.imminentDays} 天`
          + `（来源 ${resolved.source}${resolved.clamped ? '，临期已钳制' : ''}）`,
        )
        const value: RpcCreditWindowResponse = {
          windowDays: resolved.windowDays,
          imminentDays: resolved.imminentDays,
          source: resolved.source,
          clamped: resolved.clamped,
          /** ★ 阈值回传（与 `credits.window.get` 同源，见那里的注释）。 */
          imminentFloor: resolved.imminentFloor,
          expiringFloor: resolved.expiringFloor,
          ...(() => {
            const sub = pool.subagentRotationFor(req.provider)
            return sub === undefined ? {} : { subagent: sub as unknown as RpcSubagentRotationSetting }
          })(),
        }
        return { ok: true, value }
      }

      // ── 「面板入口」（插件详情页设置卡片里的下拉）──
      //
      // 语义：Jet Hub 的**唯一**入口位置，两个取值严格互斥 ——
      // `'sidebar'` = 主导航（`sidebar.panellist`）里显示「Jet Hub」一行，点它把
      // 页面渲染进中央主面板（`main` 槽的 `jet-hub` key），同时 `settings.section`
      // 那一节注销；`'settings'` = 该行注销，进入路径只剩「设置 → 插件 → Jet Hub」。
      //
      // 消费方是客户端：`plugin-src/client/panel-entry.js` 在 `apply` 里先读一次
      // 本端点，再决定注不注入那两处入口；卡片写回后由同一份进程内副本通知两处
      // 注册逻辑重新求值。
      /**
       * ── 限流中断后「解禁再继续」（`rate-limit-resume.ts`）──
       *
       * 五条端点，全部由那个模块的**模块级单例**回答：它与宿主侧的
       * `session/event` / `agent/*` 监听器共用同一个引擎。
       *
       * ⚠️ 功能没装上（例如本插件版本旧、或引擎构造失败）时如实回
       * `available: false`，**不要**抛错 —— 客户端据此把按钮与开关都收掉：
       * 界面不该显示一个永远不生效的功能。
       *
       * ⚠️ **不给 `registerJetHubRpc` 加位置形参**：那边的派生式不变量明令
       * 禁止（可选的**位置**形参会静默把表落进错位置，本仓库复发 6 次）。
       */
      case 'resume.getState': {
        const req = (payload ?? {}) as { sessionId?: unknown }
        // 带了 `sessionId` 就只回那一个会话的钩子：报错行按钮问的正是「这一行
        // 还能不能切」，把别的会话 id 一起送下去没有意义。
        const sessionId = typeof req.sessionId === 'string' ? req.sessionId : undefined
        return { ok: true, value: readRateLimitResumeState(sessionId) }
      }

      case 'resume.setArmed': {
        const req = (payload ?? {}) as { sessionId?: unknown; armed?: unknown }
        if (typeof req.sessionId !== 'string' || req.sessionId === '') {
          return { ok: false, error: { code: 'bad-request', message: 'sessionId 必填' } }
        }
        // 与 `gateway.setEnabled` / `nativeSearch.setEnabled` 同约定：**不做
        // 默认值猜测** —— 默认成 true 会静默打开用户特意关掉的开关。
        if (typeof req.armed !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 armed 必填' } }
        }
        const hook = setRateLimitResumeArmed(req.sessionId, req.armed)
        // `hook: null` = 这个会话已经没有待续跑记录（例如用户已在别处重发了
        // 消息，或解禁后已经投递成功）。客户端把它当成「把按钮收掉」的信号，
        // 比回一个错误更有用：那本来就不是用户做错了什么。
        return { ok: true, value: { hook: hook ?? null } }
      }

      case 'resume.setEnabled': {
        const req = (payload ?? {}) as { enabled?: unknown }
        if (typeof req.enabled !== 'boolean') {
          return { ok: false, error: { code: 'bad-request', message: '非空布尔 enabled 必填' } }
        }
        const enabled = setRateLimitResumeEnabled(req.enabled)
        if (enabled === undefined) return { ok: true, value: { enabled: true, available: false } }
        ctx.logger.info(`[jet-hub] ${enabled ? '打开' : '关闭'}「解禁后自动继续」默认值`)
        return { ok: true, value: { enabled, available: true } }
      }

      case 'resume.fireNow': {
        const req = (payload ?? {}) as { sessionId?: unknown }
        if (typeof req.sessionId !== 'string' || req.sessionId === '') {
          return { ok: false, error: { code: 'bad-request', message: 'sessionId 必填' } }
        }
        const result = fireRateLimitResumeNow(req.sessionId)
        // ⚠️ 失败**不**包成 `ok: true`（issue IKJOZA）：这里用户主动点了一次，
        // 他必须看到「为什么没继续」（多半是解禁时刻还没到 / 会话不在内存）。
        return result.ok
          ? { ok: true, value: { fired: true } }
          : { ok: true, value: { fired: false, reason: result.reason } }
      }

      case 'resume.forget': {
        const req = (payload ?? {}) as { sessionId?: unknown }
        if (typeof req.sessionId !== 'string' || req.sessionId === '') {
          return { ok: false, error: { code: 'bad-request', message: 'sessionId 必填' } }
        }
        forgetRateLimitResume(req.sessionId)
        return { ok: true, value: { forgotten: true } }
      }

      case 'panelEntry.get': {
        const value: RpcPanelEntryGetResponse = { entry: pool.panelEntry() }
        return { ok: true, value }
      }

      case 'panelEntry.set': {
        const req = payload as RpcPanelEntrySetRequest
        // ⚠️ 与 `nativeSearch.setEnabled` 同约定：**不做默认值猜测** ——
        // 把非法值当成某个合法值会静默改掉用户的入口。校验表用
        // `PANEL_ENTRY_VALUES`（与 store 的 sanitize 同一份真源），不在这里
        // 另写一套字面量比较。
        if (!PANEL_ENTRY_VALUES.includes(req.entry)) {
          return { ok: false, error: { code: 'bad-request', message: 'entry 必须是 sidebar 或 settings' } }
        }
        await pool.setPanelEntry(req.entry)
        // 不刷新任何缓存：客户端的注册逻辑读的是**同一个**进程内副本，
        // 写完由客户端自己按返回值（落盘后重读）同步两处 UI。
        ctx.logger.info(
          req.entry === 'sidebar'
            ? '[jet-hub] 面板入口：仅侧栏（主导航一行；设置页那一节已注销）'
            : '[jet-hub] 面板入口：仅设置页（主导航那一行已注销）',
        )
        const value: RpcPanelEntrySetResponse = { entry: pool.panelEntry() }
        return { ok: true, value }
      }

      // ── 内部 captcha 载体（二期）──
      //
      // 这两条是**客户端驱动**的通道：DSH 的 `connection.fetch` 只有
      // `client-request` / `server-response` 两种消息（server 无法反向要求 GUI 干活），
      // 所以「server 要 param」只能被表达成一个**需求位**，由 GUI 轮询着读，
      // 产出来再 POST 回这条 contribute。语义与取舍见 `src/captcha-supply.ts` 文件头。
      //
      // ⚠ web 版：GUI 里没有 `dshDesktop.browser` ⇒ 没人读需求位、也没人贡献
      //   ⇒ 槽长期为空 ⇒ 载体链直接退回既有 chromium 路径，行为不变。

      /** client 心跳问「现在要不要产 param」——不需要时 client 一次都不产（零配额消耗）。 */
      case 'captcha.demand': {
        const value: RpcCaptchaDemandResponse = { active: captchaDemand() }
        return { ok: true, value }
      }

      /**
       * ★ 评审 C1/C2：client 每轮问一次「载体页在哪个地址」。
       *
       * ## 为什么是 RPC 而不是 client 里的一个常量
       * 载体页**不能**挂在插件自己的 `/api/…` 上：桌面版主进程的
       * `allowedNavigation()` / `onBeforeRequest` 都会以 `isApplicationHost(url)`
       * 拒掉「**端口相同** 且 主机相同/回环」的地址（asar `lib/main.js`），
       * 而那个端口就是 Host 自己的端口 ⇒ guest 连文档都建不起来。
       * 换端口才绕得开 ⇒ 端口是 server 运行时挑的，client 只能**问**（见
       * `src/captcha-carrier-server.ts` 文件头的完整取证）。
       *
       * ## 返回 `null` 的含义
       * 服务没起（`DSH_ZCODE_INTERNAL_CARRIER=0` / 候选端口全被占）。client 拿到
       * `null` 就记一条 `no-carrier-url` 并**安静返回**：不建 guest、不导航。
       * ⚠ 这是 web 版之外的另一条「安静退出」路径，别把它当错误报。
       */
      case 'captcha.carrierUrl': {
        // ⚠ 判一下方法存不存在：这条 RPC 允许「没有内部载体能力」的宿主形态（老插件
        //   骨架 / 替身）回答，**回 null 即可**，不该把整次分派变成错误。
        const url = typeof zcode.carrierPageUrl === 'function'
          ? await zcode.carrierPageUrl()
          : null
        const value: RpcCaptchaCarrierUrlResponse = { url: url ?? null }
        return { ok: true, value }
      }

      /** client 把内部载体产的 param 放进供给槽（一次性，取走即清）。 */
      case 'captcha.contribute': {
        const req = payload as RpcCaptchaContributeRequest
        /**
         * param 的「产出时刻」= **server 到达时刻 − client 报告的相对耗时**。
         *
         * ⚠ 不用 client 的绝对时间戳：那会把跨端时钟漂移引进时效闸（快了永不判过期、
         *   慢了一投放就过期 ⇒ 内部载体静默永不可用，日志还看着像「client 没产」）。
         * ⚠ 也不用纯到达时刻：那会把年龄**低估**一个 client→server 的跳数。
         *   相对耗时是同机单向差值，比绝对时钟可靠 ⇒ 两者结合既无漂移也不低估。
         * elapsedMs 缺失/非法时退回到达时刻（保守地偏小年龄，由 PARAM_MAX_AGE_MS 兜住）。
         */
        const elapsed = typeof req.elapsedMs === 'number' && Number.isSafeInteger(req.elapsedMs)
          && req.elapsedMs >= 0 && req.elapsedMs < 5 * 60_000 ? req.elapsedMs : 0
        const interactive = req.interactive === true
        const accepted = putSuppliedParam(
          typeof req.param === 'string' ? req.param : '',
          Date.now() - elapsed,
          { interactive },
        )
        ctx.logger.info(
          `[jet-hub] zcode 内部载体贡献 param: accepted=${String(accepted)} elapsedMs=${String(elapsed)}`
          + `${interactive ? ' interactive=true' : ''}`,
        )
        /**
         * ⚠ 交互式必须**显式告警**（评审 I2）：那是 SDK 被降级成滑块/拼图的唯一信号，
         *   也是这台机器**设备信誉下降**的唯一预警 —— chromium 那条腿早就有同样的
         *   `warn`（见 `ZcodeAuth.captchaPoolInstance()`），内部载体这段此前只打进
         *   client 控制台，host 侧一个字都看不到（等于没有预警）。
         * ⚠ 只在被**收下**时告警：被拒的那条（垃圾 param）报「交互式」是噪声。
         */
        if (accepted && interactive) {
          ctx.logger?.warn?.(
            '[jet-hub] zcode 内部载体的 captcha 被降级为**交互式验证**（滑块/拼图）—— '
            + '设备信誉可能已下降；内部载体的价值是「去掉对 chromium 的依赖」，'
            + '不是绕过风控，请降低调用频率或稍后再试。',
          )
        }
        const value: RpcCaptchaContributeResponse = { accepted }
        return { ok: true, value }
      }

      // ── 账号备份（导出 / 导入）──
      //
      // 目的：更换 DSH 版本时迁移账号凭据，以及**单独**把某个账号搬到另一台
      // 机器。备份文件是**自包含**的 JSON（账号索引 + 凭据原文 + 模型黑名单，
      // 见 src/backup.ts），与 DSH 版本无关 —— 导入时按**当前版本**的存储契约
      // 重建，天然跨版本。
      //
      // 安全约定：加密在浏览器侧完成（PBKDF2 + AES-GCM），RPC 只接收/返回
      // 明文载荷；明文 JSON 不经过本层持久化与日志。
      case 'backup.export': {
        const req = (payload ?? {}) as RpcBackupExportRequest
        // accountIds 只作用于 accounts / credentials 两个字段；黑名单与锁定表
        // 仍是全量，故产物始终是一份可整体还原的自包含快照。
        const accountIds = Array.isArray(req.accountIds)
          ? req.accountIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : undefined
        const result = await exportBackup(pool, ctx.credentials, { accountIds })
        const value: RpcBackupExportResponse = {
          payload: result.payload,
          warnings: result.warnings,
        }
        return { ok: true, value }
      }

      // 导入有两种模式：
      // - `replace`（缺省）= 整体替换（还原快照，不是合并）；
      // - `merge` = 只追加，按 id 跳过已存在的账号，不碰黑名单与锁定表。
      // 写入顺序刻意「先凭据、后账号池」：账号池写入成功后，门控
      // （hasLoggedInAccount）与黑名单立即反映新状态；若凭据写入中途失败
      // （非法 ref 等），只跳过该条、不中断整体。
      //
      // ⚠️ 模式必须显式取白名单，不能把请求里的任意字符串透传下去：未知值
      // 会被 importBackup 的 `?? 'replace'` 静默当成整体替换 —— 那时用户以为
      // 只是「加一个账号」，实际账号池被清空，属于不可逆的数据损失。
      case 'backup.import': {
        const req = payload as RpcBackupImportRequest
        const mode: BackupImportMode = req?.mode === 'merge' ? 'merge' : 'replace'
        const result = await importBackup(ctx.credentials, pool, req.payload, { mode })
        // 导入会改变账号集合（门控依赖 hasLoggedInAccount）与模型黑名单，
        // 必须广播目录变更，否则界面仍显示旧目录。
        broadcastCatalogChanged(ctx)
        if (mode === 'merge') {
          ctx.logger.info(`[jet-hub] 合并导入：新增 ${result.accountsImported} 个账号，跳过 ${result.accountsSkipped.length} 个已存在`)
        }
        const value: RpcBackupImportResponse = {
          credentialsImported: result.credentialsImported,
          accountsImported: result.accountsImported,
          accountsSkipped: result.accountsSkipped,
          skipped: result.skipped,
          expiredAccounts: result.expiredAccounts,
          missingCredentials: result.missingCredentials,
        }
        return { ok: true, value }
      }

      // 账号池统计（导入前的覆盖提示用，也供导出弹窗勾选账号）：缺 expiresAt
      // 的条目疑似 DSH 版本切换后自动恢复的产物（反推不读凭据值，故无有效期）。
      // 前端据此在确认导入前提示用户「有 N 个自动恢复的账号将被整体覆盖」，
      // 并在导出时列出可勾选的账号。
      case 'backup.status': {
        const state = pool.getStateSnapshot()
        const value: RpcBackupStatusResponse = {
          accounts: state.accounts.length,
          withoutExpiry: state.accounts.filter((entry) => entry.expiresAt === undefined).length,
          // 只给展示字段：凭据内容绝不进这条响应。
          accountList: state.accounts.map((entry) => ({
            id: entry.id,
            provider: entry.provider,
            nickname: entry.nickname,
            enabled: entry.enabled,
          })),
        }
        return { ok: true, value }
      }

      /**
       * 用量徽标读数（会话输入区、模型选择器旁那枚）。
       *
       * ## 与 `credits.balances` 的关系
       *
       * 读数是**同一份**（本分支内部直接复用 `credits.balances` 的实现，见
       * `usageBadge` 的装配注释），差别只有三处：
       * 1. 只返回**启用**账号，并给出 `disabledCount`（停用账号不进合计）；
       * 2. 多带一份订阅读数（窗口 / 套餐），判定表在 `src/badge-subscription.ts`；
       * 3. 带**宿主侧 TTL 缓存**（`cached` 标出来）—— 徽标按分钟轮询，而余额是
       *    逐账号顺序打上游的（`collectCreditBalances` 的「顺序查询，避免并发
       *    触发风控」），不缓存会让上游请求数随轮询线性放大。
       *
       * ⚠️ 未知 provider 的 `bad-request` 由内层 `credits.balances` 给出（那里
       * 已有查表分派与 `unsupported provider` 的统一文案），本分支**原样透传**，
       * 不另立一份 provider 名单 —— 两份名单必然漂移。
       *
       * ⚠️ `force: true` = 绕过缓存（手动刷新、签到之后）。
       */
      case 'usage.badge': {
        const req = payload as RpcUsageBadgeRequest
        const provider = typeof req.provider === 'string' ? req.provider.trim() : ''
        if (provider.length === 0) {
          return { ok: false, error: { code: 'bad-request', message: 'provider 不能为空' } }
        }
        // auto 的「余额」= **临期胜者**的余额（真实缺陷，用户报障 2026-10-06）：
        // auto 自己没有账号也没有余额，徽标若按字面查会显示「用量不可用」。
        // ⇒ 把请求改写给「auto 现在真正会用的那个 provider」。
        //
        // ⚠️ 判定逻辑在 `src/auto-badge.ts` 的 `resolveAutoBadgeRewrite`（**纯函数**）——
        //    本文件 4500+ 行且大量 import，单测无法 import 它的内部逻辑，只能做
        //    源码字符串断言，而**字符串断言是恒真的假用例**（把实现改成
        //    `if (false && …)` 后正则照样命中、用例依然全绿 —— 我实测撞过）。
        //    ⇒ 搬出去后测试可以行为断言（喂不同的 autoState，断言改写结果）。
        const rewrite = await resolveAutoBadgeRewrite(
          provider,
          AUTO_PROVIDER_ID,
          modelAdapters?.[AUTO_PROVIDER_ID]?.autoState?.(),
        )
        if (rewrite.kind === 'error') {
          return { ok: false, error: { code: 'bad-request', message: rewrite.message } }
        }
        const effectiveProvider = rewrite.kind === 'rewrite' ? rewrite.effectiveProvider : provider
        const value = await usageBadge.read(effectiveProvider, req.force === true ? { force: true } : {})
        // ⚠️ 响应里的 `provider` 必须**改回请求的 provider**（即 auto）：客户端
        // 用它做「这份读数属不属于我」的对号（usage-badge.js 的
        // `value.provider !== provider` 守卫）。原样透传被改写后的 provider 会被
        // 客户端当成「别的渠道的读数」丢弃 —— 表现就是徽标一直停在初始态。
        if (value?.ok === true && value.value !== undefined && rewrite.kind === 'rewrite') {
          return {
            ...value,
            value: {
              ...value.value,
              provider,
              ...(rewrite.autoActual === undefined ? {} : { autoActual: rewrite.autoActual }),
              ...(rewrite.autoExpiryAt === undefined ? {} : { autoExpiryAt: rewrite.autoExpiryAt }),
              ...(rewrite.autoPrice === undefined ? {} : { autoPrice: rewrite.autoPrice }),
            },
          }
        }
        return value
      }

      /**
       * **Token 账本**快照（「Token 用量」面板）。
       *
       * 纯内存读（`readTokenLedger`），不打上游、不做任何 I/O —— 面板可以
       * 随意刷新。数据在重启后为空是**既定行为**（第 1 期不持久化），UI 负责
       * 把「进程内存账本」这一事实讲清楚。
       *
       * ⚠️ **汇总无上限、明细 500 条**（2026-11-20 用户要求）：
       * `snapshot.totals` / `channels[]` 覆盖**进程启动至今全部请求**，
       * `snapshot.entries[]` 只给最近 500 条。两者范围不同，不要互相反推。
       *
       * ⚠️ 这里**不**做渠道/provider 过滤：聚合树本身就是全量的（且条数
       * 已无上限，下发整棵树仍是常数级开销 —— 树的大小取决于「有多少个
       * provider/账号/模型」，与请求次数无关）。过滤维度（渠道、provider、
       * 模型）都由 UI 在聚合树上展开，避免为每个维度各造一个 RPC 端点。
       */
      case 'usage.tokenLedger': {
        const req = payload as RpcUsageTokenLedgerRequest
        const snapshot = readTokenLedger(
          typeof req?.limit === 'number' && Number.isFinite(req.limit) && req.limit > 0
            ? { limit: Math.trunc(req.limit) }
            : {},
        )
        const value: RpcUsageTokenLedgerResponse = { snapshot }
        return { ok: true, value }
      }

      /**
       * **历史日聚合**（第 4 期 · 「Token 用量」弹窗的历史视图）。
       *
       * 数据源是落盘的日聚合表（`token-ledger.json`，重启保留）—— 纯内存
       * 计算（Map 树 → 数组），不打上游、不做额外 I/O。
       *
       * `sinceDays` 钳制在 `[1, TOKEN_LEDGER_HISTORY_MAX_DAYS]`；也支持 fromDay / toDay
       * 按 UTC+8 日键做闭区间查询。落盘本身只保留 90 天。
       */
      case 'usage.tokenLedgerHistory': {
        const req = payload as RpcUsageTokenLedgerHistoryRequest
        const raw = req?.sinceDays
        const sinceDays = typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(Math.max(Math.trunc(raw), 1), TOKEN_LEDGER_HISTORY_MAX_DAYS)
          : undefined
        const fromDay = isValidTokenLedgerDayKey(req?.fromDay) ? req.fromDay : undefined
        const toDay = isValidTokenLedgerDayKey(req?.toDay) ? req.toDay : undefined
        const result = readTokenLedgerHistory(readTokenLedgerDayMap(), { sinceDays, fromDay, toDay })
        const value: RpcUsageTokenLedgerHistoryResponse = { history: result.days, totals: result.totals }
        return { ok: true, value }
      }

      /** 只删除一个 UTC+8 日期的持久化历史累计，不触碰实时明细与其他设置。 */
      case 'usage.tokenLedgerDeleteDay': {
        const req = payload as Partial<RpcUsageTokenLedgerDeleteDayRequest>
        if (!isValidTokenLedgerDayKey(req?.day)) {
          return { ok: false, error: { code: 'bad-request', message: 'day 必须是有效的 YYYY-MM-DD 日期' } }
        }
        if (!deleteTokenLedgerDay(req.day)) {
          return { ok: false, error: { code: 'not-found', message: `没有可删除的 ${req.day} 历史用量` } }
        }
        const value: RpcUsageTokenLedgerDeleteDayResponse = { day: req.day, deleted: true }
        return { ok: true, value }
      }

      /**
       * 用量徽标的显示偏好（读 / 写，**全局一个**，不分渠道）。
       *
       * ⚠️ `preference` 省略时**只读**（徽标首次渲染与设置面板初始化都用它）；
       * 给出时必须是 `auto` / `subscription` / `credits` 之一。
       *
       * ⚠️ 非法值**拒绝**而不是静默回落：回落会让「设置没生效」看起来像
       * 「保存成功」（用户改完刷新，界面仍按旧口径显示，且没有任何提示）。
       * 磁盘脏数据的容错在 `sanitizeBadgePreference`（那条路径面对的不是用户输入）。
       */
      case 'usage.badgePreference': {
        const req = payload as RpcUsageBadgePreferenceRequest
        if (req.preference === undefined) {
          const value: RpcUsageBadgePreferenceResponse = { preference: badgePreferences.load() }
          return { ok: true, value }
        }
        if (!(BADGE_PREFERENCES as readonly unknown[]).includes(req.preference)) {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: `preference 必须是 ${BADGE_PREFERENCES.join(' / ')} 之一（收到：${JSON.stringify(req.preference)}）`,
            },
          }
        }
        await badgePreferences.save(req.preference)
        const value: RpcUsageBadgePreferenceResponse = { preference: badgePreferences.load() }
        return { ok: true, value }
      }

      case 'modelscope.autoCheckin': {
        const enabled = (payload as { enabled?: unknown } | undefined)?.enabled
        if (enabled !== undefined) {
          if (typeof enabled !== 'boolean') {
            return { ok: false, error: { code: 'bad-request', message: '魔搭自动签到开关必须为布尔值' } }
          }
          await autoCheckin.setModelscopeEnabled(enabled)
        }
        return { ok: true, value: { enabled: autoCheckin.modelscopeEnabled() } }
      }

      /**
       * zcode 参加自动签到的 **opt-in** 开关（读 / 写，**默认关闭**）。
       *
       * ⚠️ 默认值与 `modelscope.autoCheckin` **相反**，不是笔误：zcode 的签到会
       * 拉起 headful Chromium 产阿里云 captcha，且配额按**设备**限流，故
       * `PROVIDER_REGISTRY` 把它登记进排除表。本 RPC 是唯一的放行入口 ——
       * 打开之后 zcode 才会随全局时段（`usage.autoCheckin` 的 `times`）自动领取。
       *
       * ⚠️ `enabled` 省略时**只读**；给出时必须是布尔值。非法值**拒绝**而不是
       * 静默回落 —— 与 `modelscope.autoCheckin` 同口径（回落会让「设置没生效」
       * 看起来像「保存成功」，而这一格点错的代价是一棵浏览器进程树）。
       */
      case 'zcode.autoCheckin': {
        const enabled = (payload as { enabled?: unknown } | undefined)?.enabled
        if (enabled !== undefined) {
          if (typeof enabled !== 'boolean') {
            return { ok: false, error: { code: 'bad-request', message: 'ZCode 自动签到开关必须为布尔值' } }
          }
          await autoCheckin.setZcodeEnabled(enabled)
        }
        return { ok: true, value: { enabled: autoCheckin.zcodeEnabled() } }
      }

      /**
       * 豆包的「自动签到」开关（读 / 写，2026-11-22 用户需求：面板里加个开关）。
       *
       * ⚠️ `enabled` 省略时**只读**；给出时必须是布尔值。非法值**拒绝**而不是
       * 静默回落 —— 与 `zcode.autoCheckin` / `modelscope.autoCheckin` 同口径
       * （回落会让「设置没生效」看起来像「保存成功」）。
       * ⚠️ 写入**不**立刻跑一轮：改的是「下一轮参不参加」，不是「现在就跑」
       * （与 `zcode.autoCheckin` 同口径；想立刻领请点面板的「一键领取积分」）。
       */
      case 'doubao.autoCheckin': {
        const enabled = (payload as { enabled?: unknown } | undefined)?.enabled
        if (enabled !== undefined) {
          if (typeof enabled !== 'boolean') {
            return { ok: false, error: { code: 'bad-request', message: '豆包自动签到开关必须为布尔值' } }
          }
          await autoCheckin.setDoubaoEnabled(enabled)
        }
        return { ok: true, value: { enabled: autoCheckin.doubaoEnabled() } }
      }

      /**
       * 「每日首次启动自动签到」开关（读 / 写，**全局一个**，不分渠道）。
       *
       * ⚠️ `enabled` 省略时**只读**；给出时必须是布尔值。非法值拒绝而不是静默
       * 回落 —— 理由与 `usage.badgePreference` 完全一致（回落会让「设置没生效」
       * 看起来像「保存成功」）。
       *
       * ⚠️ 写入 `true` 时宿主会**立刻尝试跑一轮**（今天已跑过则由执行体内部拦住）：
       * 否则用户今天打开开关要等到明天才有动作，看起来像没生效。返回值里的
       * `running` 会立刻为 `true`，界面据此显示「进行中」。
       */
      case 'usage.autoCheckin': {
        const req = payload as RpcUsageAutoCheckinRequest
        /**
         * 关闭那行**常驻**的自动签到状态文字。
         *
         * ⚠️ 与 `enabled` 分开判而不是「先 dismiss 再 enabled」：两者语义独立，
         * 一次请求只该做一件事 —— 否则 `{ dismiss: true, enabled: true }` 会
         * 既关文字又改开关，客户端将来误传就难查。
         */
        if (req.dismiss !== undefined) {
          if (typeof req.dismiss !== 'boolean') {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: `dismiss 必须是布尔值（收到：${JSON.stringify(req.dismiss)}）`,
              },
            }
          }
          if (req.dismiss) {
            const value: RpcUsageAutoCheckinResponse = { autoCheckin: await autoCheckin.dismiss() }
            return { ok: true, value }
          }
        }
        if (req.onlyOpenProviders !== undefined) {
          if (typeof req.onlyOpenProviders !== 'boolean') {
            return {
              ok: false,
              error: { code: 'bad-request', message: 'onlyOpenProviders 必须是布尔值' },
            }
          }
          if (req.enabled !== undefined || req.dismiss !== undefined || req.times !== undefined || req.jitterMinutes !== undefined) {
            return {
              ok: false,
              error: { code: 'bad-request', message: '一次请求只能改一件事：onlyOpenProviders 不能与其它字段同时下发' },
            }
          }
          await autoCheckin.setOnlyOpenProviders(req.onlyOpenProviders)
          const value: RpcUsageAutoCheckinResponse = { autoCheckin: autoCheckin.state() }
          return { ok: true, value }
        }
        /**
         * 写两个执行时刻（`HH:MM`，UTC+8）。
         *
         * ⚠️ 与 `enabled` / `dismiss` 一样**一次请求只做一件事**：三类字段同时给出
         * 时无法分辨「用户到底改了什么」，故**直接拒绝**（`bad-request`）而不是
         * 静默丢弃后面的字段 —— 静默丢弃会让客户端以为两项都保存成功
         * （2026-11-01 审计 P3：旧实现只处理 `times` 就 return，`enabled` 与
         * `dismiss` 被无声吞掉，调用方无从发现）。
         */
        if (req.times !== undefined || req.jitterMinutes !== undefined) {
          if (req.enabled !== undefined || req.dismiss !== undefined) {
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: '一次请求只能改一件事：times / jitterMinutes 不能与 enabled / dismiss 同时下发',
              },
            }
          }
          try {
            // `times` 与 `jitterMinutes` 是同一次「保存设置」的两个字段：
            // 客户端关闭面板时一次把它们写全。`times` 省略 = 保留现有时刻。
            const value: RpcUsageAutoCheckinResponse = {
              autoCheckin: await autoCheckin.setTimes(
                req.times !== undefined ? req.times : autoCheckin.state().times,
                req.jitterMinutes,
              ),
            }
            return { ok: true, value }
          } catch (error) {
            // 校验失败（数量不对 / 格式非法 / 重复）按 bad-request 回给客户端，
            // **不静默回落** —— 回落会让用户以为保存成功却永远等不到那轮签到。
            return {
              ok: false,
              error: {
                code: 'bad-request',
                message: error instanceof Error ? error.message : String(error),
              },
            }
          }
        }
        if (req.enabled === undefined) {
          const value: RpcUsageAutoCheckinResponse = { autoCheckin: autoCheckin.state() }
          return { ok: true, value }
        }
        if (typeof req.enabled !== 'boolean') {
          return {
            ok: false,
            error: {
              code: 'bad-request',
              message: `enabled 必须是布尔值（收到：${JSON.stringify(req.enabled)}）`,
            },
          }
        }
        const value: RpcUsageAutoCheckinResponse = { autoCheckin: await autoCheckin.setEnabled(req.enabled) }
        return { ok: true, value }
      }

      case 'officeace.status': {
        /**
         * OfficeAce（华为 MaaS）凭据状态：**只读探测**，不抛错。
         *
         * ⚠️ STS 临期先**静默刷新**（refresh_token 30 天，一次性）—— 刷新失败
         * 不阻塞状态展示，仍按旧凭据回 `ready: true`（推理可能仍可用：MaaS 的
         * Basic 凭据与 STS 生命周期不同步），真正失效由 `stream` 的 401 兜底。
         */
        let credential = await auths.officeace.readOfficeAceCredential().catch(() => undefined)
        if (credential !== undefined && auths.officeace.isExpiring(credential)) {
          credential = (await auths.officeace.refreshStoredCredential().catch(() => undefined)) ?? credential
        }
        const base = { quotaUnit: OFFICEACE.quotaUnit }
        if (credential === undefined) {
          return {
            ok: true,
            value: { ...base, ready: false, user: undefined, models: [], expiresAt: undefined },
          }
        }
        return {
          ok: true,
          value: {
            ...base,
            ready: true,
            user: credential.displayName ?? (credential.accountId !== undefined && credential.accountId.length > 0
              ? `华为云 ${credential.accountId.slice(0, 8)}`
              : '华为云账号'),
            models: OFFICEACE_MODELS.map((m) => ({ id: m.id, name: m.name })),
            expiresAt: credential.expiresAt,
          },
        }
      }

      default:
        return { ok: false, error: { code: 'bad-request', message: `unknown method: ${method}` } }
    }
  }
}

/**
 * 构造带 rpcId 的响应 JSON。
 *
 * ⚠️ 失败结果的 `error` 有**两种**形状：`{ code, message }`（正常）与裸字符串
 * （早期几个分支的写法）。后者若直接透传，客户端会看到
 * `{"0":"没","1":"有",…}` ⇒ 拿不到 `code`/`message` ⇒ 抛
 * `connection: invalid server-response failure`（2026-11-09 marvis 真机报障）。
 * ⇒ 这里**统一兜底**成对象：字符串包成 `bad-request`，缺 `details` 的补空对象。
 * 各分支自己的形状保持不变（只是不再能漏到 wire 上）。
 */
function reply(rpcId: string, result: unknown): Response {
  let value = result
  if (typeof result === 'object' && result !== null && (result as Record<string, unknown>).ok === false) {
    const record = result as Record<string, unknown>
    const error = record.error
    value = {
      ...record,
      error: typeof error === 'string'
        ? { code: 'bad-request', message: error, details: {} }
        : { ...(error as Record<string, unknown>), details: {} },
    }
  }
  return Response.json({ type: 'server-response', rpcId, result: value })
}
