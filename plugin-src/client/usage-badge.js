/**
 * 用量徽标 —— 会话输入区（模型选择器旁）那枚读数。
 *
 * ## 形态
 *
 * 挂在 `conversation.input.right` 插槽：折叠态是一枚胶囊（`Cline · 5 小时 6% ·
 * 本周 2%`），点击展开完整浮层。三条基本做法：**只在选中本插件渠道时渲染**、
 * **60 秒轮询且隐藏页跳过**、**读取失败保留上一次成功读数**；在此之上按 jet-hub
 * 的多渠道与「签到领积分」定位扩展成：订阅优先 / 积分兜底 + 逐账号明细 + 一键签到。
 *
 * ## 渲染门控（三道，全部在**发请求之前**）
 *
 * 1. 目录快照里必须有当前模型（`current.provider`）；没有就整体不渲染；
 * 2. 该 provider 必须在**能力表**里具备余额能力（`supportsCreditBalance`，
 *    **由 `PROVIDER_REGISTRY` 派生的家数**，本注释不再写死数字 —— 2026-11-01
 *    二审实测该处原写「12 个」而实际已是 24 个，硬编码的家数必然腐坏）——
 *    判定来自能力表而不是 `PROVIDERS.includes()`，与设置页同一真相源；
 * 3. 其余（有没有账号、账号是否启用）由宿主返回后决定显示成「未配置启用账号」，
 *    此时宿主**不会**产生任何上游请求（账号列表为空 ⇒ 余额分支空转）。
 *
 * 非本插件的模型（如 DeepSeek 官方）在第 2 道就被挡掉：**不渲染、不发请求**。
 *
 * ## 与设置页的分工
 *
 * 徽标只回答「现在还剩多少、要不要现在用」；账号增删改、模型开关、备份等仍在
 * Jet Hub 设置页。弹窗因此刻意做得很薄：读 + 刷新 + 签到 + 切换显示偏好。
 */

import * as React from 'react';
import { createPortal } from 'react-dom';

import { supportsCreditBalance, supportsDailyCheckin, checkinProviders } from './credits-capabilities.js';
import { AGGREGATE_PROVIDER_ID, AUTO_PROVIDER_ID, resolveBadgeProvider } from './badge-model.js';
/**
 * ★ 2026-11-27：徽标 / 下拉框的两处档位计算搬到独立纯函数模块。
 *
 * ⚠️ 动机**只有一个**：本文件 `import * as React` ⇒ 单测 import 不进来
 *（react 是 esbuild external，本仓 `node_modules` 没有）
 * ⇒ 那两处此前只能做**源码正则守卫**（挡不住 `if (false)`）。
 * 抽成纯函数后能写真值断言。**不改变任何运行时语义。**
 */
import { expiringUsableOf, startTierOf } from './credit-floor-pure.js';
import {
  badgeView,
  creditSectionLabel,
  describeBadgeError,
  formatUpdatedAt,
  orderCreditRows,
  creditOrderLabel,
  isEarliestPartial,
  describeCreditOrder,
  rotationStartHint,
  rotationTierShiftHint,
  creditOrderOptionsOf,
  sumAvailableCredits,
  /** ⚠️ 仍需它：`tierAtSelectionOf` 把数值档位映射成 `'imminent' | 'expiring' | …`。 */
  CREDIT_ORDER_TIER,
  autoBadgeName,
  BADGE_PREFERENCES,
  BADGE_PREFERENCE_LABELS,
} from './badge-model.js';
import {
  quotaWindowsOf,
  quotaResetsIn,
  quotaTone,
  quotaPercentValue,
  formatQuotaPercent,
} from './quota-format.js';
import { formatUnits, formatQuotaLine, formatClaimGains, unitLabel, QUOTA_UNIT } from './credits-format.js';
import {
  expiryDateHints,
  expirySplitParts,
  formatAmountShort,
  formatCompactLeft,
  formatLeftCn,
  formatMonthDay,
  formatExpirySplitLine,
  formatPoolSplitLine,
  /**
   * ⚠️ **仍需它**：`expirySplitParts`（金额展示）要按到期时间分段。
   *
   * ⚠️⚠️ 那里**刻意不用阈值过滤** —— 用户第 6 条定案：「降级只改排队顺序，
   * 不改烧包顺序」⇒ 剩余积分照样要显示出来。
   */
  splitCreditsByExpiry,
  exclusivePoolRemainingOf,
  isExclusivePool,
} from './credit-expiry.js';
import { ensureJetHubStyles } from './jet-hub-styles.js';

/**
 * 浮层的**定位声明走内联样式**，不依赖注入的样式表。
 *
 * ⚠️⚠️ 为什么必须内联：注入的 `<style>` 一旦缺失，组件仍在渲染 ——
 * 此时若 `position: absolute` 只写在样式表里，浮层就退化成**输入框底栏里的
 * 普通块**，把宿主的输入卡片撑高（实测本机 114px → 576px，issue IKKGYN）。
 *
 * 内联样式随 DOM 走、不会被卸载，所以「不生效就会撑坏宿主布局」的这几条必须内联；
 * 颜色 / 圆角 / 字号 / 阴影等**纯外观**仍留在样式表里。
 *
 * ⚠️⚠️ **`width` / `max-width` 故意不内联**（本机 CDP 实测的反向发现）：
 * 内联样式优先级高于任何非 `!important` 规则，会把窄屏
 * `@media (max-width: 720px)` 的 220px **压成 275px**。宽窄属纯外观且有媒体查询，
 * 必须留在样式表里；这里的判据是「不生效会不会破坏宿主布局」。
 */
const POPOVER_ANCHOR_STYLE = Object.freeze({
  position: 'absolute',
  /**
   * ★★ **弹窗以胶囊为中心居中**（用户 2026-11-18 要求：
   *    「弹窗居中于胶囊……我不是要求弹窗跟胶囊一样大，只是显示位置而已」）。
   *
   * ## 沿革
   *
   * | 时间 | 对齐 | 问题 |
   * |---|---|---|
   * | 原状 | `right: 0`（右边缘对齐胶囊右边缘）| 弹窗偏左，压住左侧模型选择器 |
   * | 中途尝试 | `left: 0`（左边缘对齐胶囊左边缘）| ⚠️ 胶囊在输入区最右，530px 必溢出窗口 |
   * | **现在** | **居中** | 两侧各溢出一半，视觉最平衡 |
   *
   * ## 实现
   *
   * `left: 50%` + `translateX(-50%)` —— 相对**定位父元素**（`.dim-jh-badge`，
   * 它正好包住胶囊）居中。这样弹窗中心 = 胶囊中心。
   *
   * ⚠️ 为什么用 `left: 50%` 而不是 `left: 0; margin-left: -265px`：
   *    弹窗宽度是 `min(530px, 92vw)` **会变**（窄窗口），写死半宽会错位。
   *    `translateX(-50%)` 按**自身实际宽度**算，永远精确居中。
   * ⚠️ 居中后必然两侧溢出（胶囊贴右边缘 + 弹窗 530px）⇒
   *    由 `useLayoutEffect` 做**视口收敛**（见该 effect 的注释）。
   */
  left: '50%',
  right: 'auto',
  transform: 'translateX(-50%)',
  bottom: 'calc(100% + 8px)',
  maxHeight: '58vh',
  overflowY: 'auto',
  zIndex: 40,
});

/**
 * 窄屏断点：**必须与样式表里的 `@media (max-width: 720px)` 逐字一致**。
 *
 * ⚠️⚠️ 这是**两处同义判据**（JS 常量 + CSS media），本仓库对这类重复有明令：
 * 要么合并、要么写一条对拍用例锁住。这里**不能合并** —— CSS 的 media 查询
 * 与 JS 的 `matchMedia` 是两个运行时的两个机制，无法共用一个字面量。
 * ⇒ 由 `usage-badge-client.spec.ts` 的「窄屏断点两处一致」用例对拍锁死
 * （从 `jet-hub-styles.js` 正则取出 720px，与本常量比对）。
 *
 * ⚠️ **为什么窄屏要走 portal**（Issue IKP38Q 审计，2026-10-20）：
 * 宿主 composer 的工具行 `.uV2eYG_row` 带 `container-type: inline-size`
 * （见 `dsh-client-ui-conversation` 的 `InputBar.module.css`），而徽标挂在
 * `conversation.input.right` 槽位、正是它的后代。
 *
 * - **Chromium 154**：`inline-size` containment 只含 inline 轴，**不**创建
 *   fixed 的 containing block ⇒ `position: fixed` 仍按视口锚定。
 * - **Edge 122（以及同代国产内核 / 旧 Android WebView）**：实测把
 *   `container-type: inline-size` 当成 layout containment ⇒ `position: fixed`
 *   改为**相对该祖先**定位 ⇒ 窄屏那套 `left/right: 8px` + `bottom: …`
 *   全部变成「相对 composer 行」的坐标，浮层跟着 composer 跑、宽度被压缩。
 *   实测读数：`popLeft` 24→124、`width` 476→344（祖先平移 100px 时），
 *   而 Chromium 154 上位移恒为 0。
 *
 * ⇒ **只靠 CSS 无法在旧内核上做视口锚定**，故窄屏改为 portal 到
 * `document.body`：body 之上没有任何带 containment/transform 的祖先，
 * 两种引擎下 `fixed` 都按视口锚定。
 *
 * ⚠️ **宽屏刻意不 portal**：宽屏浮层靠内联的 `right: 0` 锚在徽标上
 * （`POPOVER_ANCHOR_STYLE`），一旦挂到 body，这个锚定就失效、必须改成
 * JS 计算坐标 —— 那是把一个「已知工作正常」的路径换成需要持续跟随滚动/
 * resize 的实现，风险大于收益。宽屏的祖先链上没有 fixed 依赖，保持原样。
 */
export const NARROW_BREAKPOINT_PX = 720;

/** `@media (max-width: 720px)` 的 JS 镜像判据（供 portal 决策用）。 */
function isNarrowViewport() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(`(max-width: ${NARROW_BREAKPOINT_PX}px)`).matches;
}

/**
 * 窄屏浮层的**视口锚定内联样式**（portal 到 body 后使用）。
 *
 * ⚠️ 这里**不用 `!important`**：一旦 portal 到 body，浮层就不再是
 * `.dim-jh-badgePop` 在徽标子树里的那个实例，而是 body 的直接子节点 ——
 * 样式表里那些「窄屏覆盖」规则（`.dim-jh-badgePop { … !important }`）
 * **照样命中**（类名没变、选择器是全局的），但内联样式优先级更高，
 * 故此处必须把窄屏需要的每一条都内联齐全，不能依赖样式表。
 *
 * 与样式表窄屏块的**分工**（刻意重复一部分，理由如下）：
 * - 定位与尺寸的**承重条**（position/left/right/top/bottom/width/maxWidth/
 *   maxHeight/zIndex）**两处都写** —— 内联保证「样式表缺失时也不撑坏宿主」
 *   （IKKGYN 老事故），样式表保证「内联被改坏时仍有兜底」。
 * - 纯外观（圆角/背景/阴影/padding）仍只在样式表里。
 *
 * ⚠️ `bottom` 必须用宿主的 `--dsh-composer-height`（fallback 152px）：
 * 宿主用 ResizeObserver 把 `seat.offsetHeight` 实时写进该变量
 * （`dsh-client-ui-conversation` 的 `ConversationContent`）。硬编码任何数字
 * 都会与真实 composer 高度脱节 —— 实测 composer=152px 时写死 88px 会让
 * 浮层压住输入区 64px，并**盖住「用量」徽标按钮**（命中测试点到的不是按钮）。
 *
 * ⚠️⚠️ **portal 会让这个变量读不到**（实测，必须靠 {@link readComposerHeightPx} 补救）：
 * 宿主把变量写在 `seat.parentElement` 的**内联 style** 上（见宿主的
 * `seatResizeRef`），而 CSS 变量只沿 **DOM 祖先链**继承。浮层 portal 到
 * `document.body` 后，那个 scroller 是它的**兄弟**而非祖先 ⇒ `var()`
 * 取不到值、只能落 fallback 152px（实测：portal 后 computed 变量为空）。
 * 故 portal 时把实测值写成浮层自己的内联 `--dsh-composer-height`。
 */
const NARROW_POPOVER_STYLE = Object.freeze({
  position: 'fixed',
  left: 8,
  right: 8,
  top: 'auto',
  bottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--dsh-composer-height, 152px))',
  width: 'auto',
  maxWidth: 'none',
  maxHeight: 'max(120px, calc(100dvh - 160px))',
  overflowY: 'auto',
  zIndex: 1200,
});

/** 宿主变量缺失时的兜底高度（与宿主 CSS 的 fallback 逐字一致）。 */
const COMPOSER_HEIGHT_FALLBACK_PX = 152;

/**
 * 从**祖先链**上读宿主的 composer 高度（px）。
 *
 * ⚠️ 为什么不能只靠 CSS `var()`：见 {@link NARROW_POPOVER_STYLE} 的注释 ——
 * portal 到 body 后浮层不在宿主 scroller 的子树里，变量继承断链。
 *
 * ⚠️ 为什么从 `anchor` 往上找而不是读 `document.body`：宿主把变量写在
 * `seat.parentElement`（一个普通 div）的**内联 style** 上，不是 `:root`。
 * 故必须沿祖先链逐级 `getComputedStyle` 找第一个有值的元素。
 *
 * ⚠️ **必须用 `getComputedStyle` 而不是 `element.style.getPropertyValue`**：
 * 宿主写的是内联 style，理论上两者都读得到；但上游（或别的插件）也可能
 * 通过样式表设置它，`getComputedStyle` 是唯一能同时覆盖两种来源的读法。
 *
 * @param anchor 徽标根节点（宿主 scroller 在它的祖先链上）。
 * @returns 高度（px）；读不到时返回 {@link COMPOSER_HEIGHT_FALLBACK_PX}。
 */
function readComposerHeightPx(anchor) {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return COMPOSER_HEIGHT_FALLBACK_PX;
  }
  let node = anchor;
  while (node !== null && node !== undefined) {
    const raw = window.getComputedStyle(node).getPropertyValue('--dsh-composer-height').trim();
    if (raw !== '') {
      const parsed = Number.parseFloat(raw);
      // ⚠️ 只接受有限正数：宿主在首帧可能写入 '0px' 或空串，那会让浮层贴底
      // （盖住输入框），比 fallback 更糟。
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    node = node.parentElement;
  }
  return COMPOSER_HEIGHT_FALLBACK_PX;
}

/**
 * 轮询间隔：60 秒。宿主侧还有 TTL 缓存（成功 120s / 全部失败 15s），故真实的
 * 上游余额请求最多每两分钟一轮，60 秒足以让读数不长期停在过期值上。
 *
 * ⚠️ 它与宿主侧 TTL 是**两层**：这里决定「多久问一次宿主」，宿主那边决定
 * 「多久问一次上游」。宿主默认 120s，故真实的账号余额请求最多每两分钟一轮。
 * 隐藏的标签页会被跳过（见下面的 `visibilityState` 判定）。
 */
export const BADGE_POLL_MS = 60_000;

/**
 * 「聚合上次选中的渠道」的查询节奏（**独立于** {@link BADGE_POLL_MS}）。
 *
 * ## ⚠️ 为什么必须比 60 秒快得多
 *
 * 那个查询是**纯内存读**（宿主 `aggregate.activeProvider` 不碰网络、不查余额），
 * 成本可忽略；而它决定的是「徽标显不显示、显示哪个渠道」——
 *
 * - **首次**：聚合下第一次转发成功之前没有历史 ⇒ 徽标不渲染。若沿用 60 秒，
 *   用户发完消息后**最多要等 60 秒**才看到徽标出现，观感就是「徽标坏了」。
 * - **切换**：聚合层换了候选之后，渠道要跟着变。规格 §6.4 正是**因为
 *   「最长 60 秒才更新，观感是『徽标不跟着变』」而否决了「只靠轮询」那个方案**
 *   —— 所以这里不能沿用 60 秒。
 *
 * ⚠️ **不要**把这个值合并进 `BADGE_POLL_MS`：那个常量管的是**余额读数**
 * （要经宿主打上游，宿主 TTL 120s），缩短它会让上游请求变密；
 * 本常量管的只是**一次内存读**。两者成本差几个数量级，节奏理应不同。
 */
export const ACTIVE_PROVIDER_POLL_MS = 5_000;

/**
 * 签到结果摘要的**自动消失**时长。
 *
 * 用户报障（2026-10-02）：「签到后下方显示的文字久久都不消失」—— 摘要原先会一直
 * 留在弹窗里，直到下一次签到或切换渠道才被替换，等于常驻噪音。
 *
 * 两档而不是一档：成功摘要一眼扫完即可；**警告与「需要你操作」的提示**（凭证失效、
 * 「请先用官方客户端登录一次」之类）要留出阅读与照做的时间，故给 20 秒。
 */
export const CLAIM_NOTICE_MS = 8_000;
export const CLAIM_NOTICE_WARN_MS = 20_000;

/**
 * 弹窗里积分列表**折叠前**显示的账号数。
 *
 * ## 为什么从 5 改成 15（用户 2026-11-18）
 *
 * 账号行从**两行压成一行**（14px/号，原 29px/号），工具行也从两行并成一行
 * （省 34px）⇒ 同样的 58vh 高度预算里能放的号**翻了一倍多**。
 * 用户要求「先写 15，之后按效果再调」，故按 15 落地。
 *
 * 高度核算（实测）：固定开销 201px + 15 × 14px = **411px**。
 *
 * | 窗口高度 | 58vh | 结果 |
 * |---|---|---|
 * | 700px  | 406px | 差 5px ⇒ **出现滚动条**（内容不丢，可滚） |
 * | 800px  | 464px | 不滚 |
 * | 900px  | 522px | 不滚 |
 * | 1080px | 626px | 不滚 |
 *
 * ⚠️ 700px 小窗口差 5px 是**已知且已接受**的取舍（用户明确「先写 15」）。
 *    若将来要小窗口也不滚，把它改成 14（397px）即可 —— 只改这一个常量。
 *
 * ⚠️ 折叠**不隐藏任何结论**：合计在节标题、读取失败数在脚注，两者都在折叠之外。
 * 收起来的只是逐账号明细 —— 那份明细本来就是「要核对时才看」的东西。
 */
export const CREDITS_COLLAPSED_LIMIT = 15;

/**
 * 「轮换起点」下拉框的**支持范围**（用户 2026-11-10 需求）。
 *
 * ⚠️ **这是显式排除表，不是「全部渠道」** —— 每条都有实现依据：
 *
 * | 渠道 | 为什么不支持 |
 * |---|---|
 * | `zcode` | 选号走 rendezvous **会话亲和**，优先级由哈希决定；插一个起点会与哈希互相干扰 |
 * | `loomy` | 分档语义是 `dailyBalance`（今日赠送额度），与 buddy 系的 `expiring/permanent` 不同；本轮未接入 |
 * | `aggregate` | 虚拟 provider，本身不选号（按上游渠道轮换） |
 *
 * ⚠️ 新增渠道时必须确认选号层**真的接了这一项** —— 只放行不接线，
 * 用户「选了没反应」，比不渲染更糟。
 */
const ROTATION_EXCLUDED = Object.freeze(['zcode', 'loomy', 'aggregate']);

/** 该渠道是否支持「轮换起点」下拉框。 */
export function supportsRotation(provider) {
  return typeof provider === 'string'
    && provider.length > 0
    && !ROTATION_EXCLUDED.includes(provider);
}

/** 不可用原因 → 悬浮说明（下拉框选项的 `title`）。 */
const ROTATION_REASON_TEXT = Object.freeze({
  'policy-blocked': '该账号被上游限制（异常行为）—— 需在面板「重置」后才能恢复',
  'rate-limited': '该账号在当前模型下被限流 —— 等解禁或换账号',
  'no-expiring': '该账号没有「临期窗口内」到期的积分，而「锁定永久积分」已开启 —— 只会消耗永久积分，故跳过',
});

/**
 * 「轮换起点」的说明文案（用户 2026-11-11 要求加 tooltip）。
 *
 * ## 为什么必须写清这五件事（每条都来自真实误解）
 *
 * | 要点 | 不写会怎样 |
 * |---|---|
 * | **只改起点、不改策略** | 以为它改变了优先级顺序（v1 废弃命名「优先账号」就是这个坑） |
 * | **环形轮换的例子** | 以为「选 4」=「只用 4」，不知道后面还会走到 5、6、1… |
 * | **起点优先于档位** | 以为它遵守「临期优先」，实际会先烧永久积分（方案 A 的取舍） |
 * | **「默认」≠ 手动第一个** | 余额分档渠道下，默认是「临期积分最多的号」 |
 * | **只对当前会话生效** | 换会话发现设置「没了」 |
 *
 * ⚠️ 文案里**不出现**「优先账号」—— 那是 v1 的废弃命名。
 */
/**
 * 轮换起点的完整说明（挂在标签与 ⓘ 的 `title` 上）。
 *
 * ## ★ S6 修订（2026-11-20）
 *
 * 起点行为现在是**两段式**的，旧文案「起点优先于积分档位」只描述了前半段，
 * 会让用户误以为「起点永远第一」—— 那正是本次修的 bug 的旧行为。
 */
const ROTATION_TIP_LABEL = '只改「从哪个账号开始轮换」，不改任何选号策略。\n\n'
  + '【起点这一档还没用完时】先烧它的 —— 例：选「位次 4」，'
  + '若它有临期积分，就从 4 开始，按档位顺序 4 → 5 → 6 → 7 → 1 → 2 → 3 轮换。\n\n'
  + '【起点这一档用完之后】自动交回轮换队列，不再是第一位：'
  + '改为按档位优先（临期 → 短期 → 永久）从起点往后轮流消耗**其他**账号，'
  + '绕一圈后才再轮到它的低档积分。\n\n'
  + '也就是说：指定一个「只有永久积分」的账号当起点，会**先消耗永久积分**；'
  + '永久用完后才轮到别人。\n\n'
  + '「默认」= 按渠道原有策略决定起点：余额分档的渠道会优先用在临期积分更多的账号。\n\n'
  + '本设置只对当前会话生效，换会话回到「默认」。';

/** `<select>` 上的一句话版（下拉展开时浏览器不显示 `title`，故长文案挂在标签与 ⓘ 上）。 */
const ROTATION_TIP_SELECT = '选择从哪个账号开始轮换（仅当前会话生效）';

/**
 * 目录解析失败后的重试退避（毫秒）。
 *
 * ⚠️ 覆盖「宿主在该槽位注入期还没接上 `remote.session`」这一实际情形
 * （桌面版）：挂载时抛错，几秒后可能就绪。共 5 次、总计约 4.6 秒，
 * 之后安静放弃 —— 再长就变成用户可感知的「徽标迟迟不出来」。
 */
const RESOLVE_RETRY_DELAYS = [300, 700, 1500, 2000];

/**
 * 徽标本体：只做门控，真正的工作在 {@link UsageBadgeActive}。
 *
 * ## ⚠️⚠️ 目录必须**惰性解析且容错**（真机事故 2026-10-02）
 *
 * 宿主侧的槽位 inject 传下来的是 `resolveDirectory()`（**函数**）而非
 * `directory`（对象）—— 因为 `ctx.modelDirectories.directoryFor(sessionId)`
 * 是**惰性 getter**，在 inject 期求值时，桌面版会抛
 * `cannot get property "remote.session" without inject`。
 * 那个异常发生在**会话输入区的同步渲染路径**上，会让模型选择器整个点不动
 * （用户报障），比「徽标不显示」严重得多。
 *
 * ⇒ 这里在 effect 里解析目录，任何失败都只让**徽标**不渲染：
 * `useSyncExternalStore` 的三个回调因此不会把异常抛回宿主渲染树。
 */
export function UsageBadge(props) {
  const resolveDirectory = props.resolveDirectory;
  // 已解析的目录对象；null = 还没解析出来（首帧必然如此）。
  const [directory, setDirectory] = React.useState(null);
  // ⚠️ 已解析出目录就不再重跑：若宿主每次渲染都重建 inject 的返回对象，
  // `resolveDirectory` 的函数身份就会变 → effect 反复重启 →
  // 重试计时器被无限清除、永远解析不出来（比不重试还糟）。
  // 「非 null 就跳过」既省了重复解析，也天然挡住了这个循环。
  const resolvedRef = React.useRef(false);
  /**
   * 「当前渠道是否被用户关闭」（Gitee issue IKWS0A，2026-11-21 用户报障）。
   *
   * 报障原文：`workbuddy` 供应商关闭后，会话输入区右侧的徽标**仍显示该渠道
   * 并持续查询额度**；且当同一 id 被另一个插件也占用（`dsh-connect-workbuddy`
   * 的国内版 vs 本仓库的国际版，**字面同名、上游不同**）时，徽标显示的名称
   * 与实际消耗额度的渠道**不一致**。
   *
   * 根因：徽标这条路径从不读关闭状态（`providerClosed` 在客户端只被模型中心
   * 面板的分组标题用过）。`resolveBadgeProvider` 只做 aggregate 重定向 ——
   * 「只要 id 字面相等就按该渠道渲染」。本仓库把「唯一真相源」当红线，
   * 所以这里**不自己判断**，而是问宿主（`pool.providerClosedFor`，纯内存零 IO）。
   */
  const [closed, setClosed] = React.useState(false);
  /** 快照读取异常只记一次（见 safe() 处说明）。 */
  const snapshotErrorRef = React.useRef(false);

  // 惰性解析 + **有限重试**。
  //
  // ## 为什么必须重试（真机事故 2026-10-02 的第二次）
  //
  // 桌面版上 `ctx.modelDirectories.directoryFor(sessionId)` 会抛
  // `cannot get property "remote.session" without inject`（宿主在该槽位
  // 注入期还没把 `remote.session` 接上）。我第一版修法是「try/catch 吞掉」，
  // 结果**异常没了、徽章也永远不显示** —— 把崩溃换成了静默失败，
  // 比原问题更难发现（用户报障：d8405aa 之前徽标是好的，之后就没了）。
  //
  // ⇒ 解析失败**不等于永远不可用**：宿主可能在挂载之后才补齐注入。
  // 故按退避序列重试若干次，每次成功即停止；全失败才安静放弃
  // （此时徽标不显示，但**不影响**会话输入区与模型选择器）。
  //
  // ⚠️ **只保留失败路径的 console.warn，不再有定位用的 console.info**
  // （2026-10-02 清理）。那批 info 是为追 desktop 徽标问题临时加的，
  // 问题已修好，留着只会污染用户控制台。它们唯一留下的价值已经写进本注释
  // 与回归断言 —— 教训（别静默吞异常）不该靠刷屏来保存。
  React.useEffect(() => {
    if (typeof resolveDirectory !== 'function') return undefined;
    if (resolvedRef.current) return undefined;
    let alive = true;
    const timers = [];
    let attempt = 0;
    const tryResolve = () => {
      if (!alive || resolvedRef.current) return;
      let resolved = null;
      try {
        resolved = resolveDirectory();
      } catch {
        // 失败不在此处上报 —— 重试全用尽时统一 warn 一次（避免刷屏）。
        resolved = null;
      }
      if (!alive) return;
      if (resolved !== null && resolved !== undefined && resolved.store !== undefined) {
        resolvedRef.current = true;
        const store = resolved.store;
        setDirectory(store);
        // ⚠️⚠️ **必须自己调 `load()`**（真机事故 2026-10-02 的真正根因）：
        // `ModelDirectory` 的 store 初值是 `{ current: null, status: 'idle' }`，
        // 只有 `await load()` 之后 `syncInputs()` 才把真实 `current` 填进去。
        // 徽标自己不发模型目录请求（`usage.badge` 是按 provider 查的），
        // 所以若不调 load()，`current` 永远是 null ⇒ provider 空 ⇒ 徽标不显示。
        if (typeof resolved.load === 'function') {
          Promise.resolve(resolved.load()).catch((error) => {
            // eslint-disable-next-line no-console
            console.warn('[jet-hub usage] 目录 load() 失败，徽标将不显示：', error);
          });
        }
        return;
      }
      attempt += 1;
      if (attempt >= RESOLVE_RETRY_DELAYS.length) {
        // eslint-disable-next-line no-console
        console.warn('[jet-hub usage] 目录解析最终失败，徽标不显示');
        return;
      }
      timers.push(setTimeout(tryResolve, RESOLVE_RETRY_DELAYS[attempt - 1]));
    };
    tryResolve();
    return () => {
      alive = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [resolveDirectory]);

  // ⚠️ 没有目录就到此为止：`useSyncExternalStore` 的回调必须始终是函数，
  // 直接在 directory 为 null 时调用会抛 TypeError 并把异常带回宿主渲染树。
  // ⚠️ 三个回调都再包一层 try/catch：`directoryFor` 求值成功**不等于**
  // `subscribe` / `getSnapshot` 不抛 —— 惰性 getter 的真正求值可能推迟到
  // 订阅时（那正是桌面版的实际行为）。这里必须假设它们**会**抛，
  // 否则同一个故障换个时机复发，又是一次「模型选择器点不动」。
  // ⚠️ 静默吞异常是本次排查最大的阻碍（`directory.getSnapshot is not a
  // function` 被这里吞掉，表现为「徽标不显示且毫无线索」）。故失败**只记一次**
  // 关键信息，仍不抛出 —— 抛出仍会打崩宿主渲染树。
  const safe = (fn) => () => {
    try {
      return directory ? fn(directory) : undefined;
    } catch (error) {
      if (!snapshotErrorRef.current) {
        snapshotErrorRef.current = true;
        // eslint-disable-next-line no-console
        console.warn('[jet-hub usage] 读目录快照失败（store 上应有 getSnapshot）:', error);
      }
      return undefined;
    }
  };
  const state = React.useSyncExternalStore(
    // ⚠️ 订阅要**真的转发 onChange**（用户切模型时徽标跟着更新）；
    // try/catch 只为把「订阅时才发现抛错」这一类也收进徽标内部。
    (onChange) => {
      if (!directory) return () => {};
      try {
        return directory.subscribe(onChange);
      } catch {
        return () => {};
      }
    },
    safe((d) => d.getSnapshot()),
    safe((d) => d.getSnapshot()),
  );
  // ⚠️ `let` 而非 `const`：聚合重定向会把 `aggregate` **就地替换**成真实渠道
  //    （见下），而下面那两行门控是**既有断言逐字钉住的**，必须继续用 `provider`
  //    这个名字 —— 换名（如 `resolved`）会让 `usage-badge-client.spec.ts` 的正则
  //    `typeof provider !== 'string' || provider.length === 0` 失配而变红（实测撞过）。
  /**
   * 宿主要求渲染的**原始** provider id（重定向**之前**的值）。
   *
   * ⚠️ 单独留一份的原因：下面 641 行会把 `aggregate` **就地替换**成真实渠道，
   *    而「这个供应商是否被用户关闭」必须打在**会话实际选中的那个 id**上。
   *    本 issue 的场景（Gitee IKWS0A）就是 `workbuddy` —— 非聚合时两者相同；
   *    聚合时前者是 `aggregate`（永不关闭）⇒ 该判据天然不生效，正是我们要的
   *    （聚合的真实渠道由宿主路由保证，关掉的渠道不会被选中）。
   */
  const rawProvider = state?.current?.provider;
  let provider = rawProvider;
  /**
   * 当前选中的**模型 id**（聚合时 = 虚拟模型键，如 `glm-5-3`）。
   *
   * ⚠️ 用途**只有一个**：查 `aggregate.activeProvider` 时告诉宿主「问的是哪个模型」
   *（不传就退回「任意模型的最近一次」⇒ 徽标显示别的模型走过的渠道，见下面的报障）。
   * ⚠️ 其余 15 家的徽标不用它（它们只有一份余额，与模型无关）。
   */
  const modelId = state?.current?.model;
  /** 当前**会话** id（查「这个会话」上次实际用的渠道；缺省退回按模型键的旧语义）。 */
  const sessionId = props.sessionId;
  /**
   * 聚合 provider 的**重定向**（P3）：把 `aggregate` 解析成它上次**实际**转发成功的渠道。
   *
   * ## ⚠️⚠️ 为什么必须在门控**之前**
   *
   * 下面那行 `if (!supportsCreditBalance(provider)) return null;` 是**既有断言逐字
   * 钉住的**（`tests/unit/usage-badge-client.spec.ts`），不得修改。而 `aggregate`
   * 在能力表里**如实**登记为 `balance:false`（它确实没有自己的账号与余额）⇒
   * 若直接把它交给门控，徽标**永不渲染**。
   * ⇒ 正确做法是**先**把 `aggregate` 解析成真实渠道，门控看到的就是真实渠道，
   *   那行一个字都不用动（规格 §6.3 的 P2）。
   *
   * ## ⚠️ 异步取数 vs 同步渲染
   *
   * 宿主端点 `aggregate.activeProvider` 是**纯内存读**（零网络零余额查询），
   * 但它仍是 async（走 RPC 通道）。而渲染是同步的 ⇒ 首帧拿不到值。
   * 处理方式与既有的「目录惰性解析」**同一模式**：首帧按「无历史」处理
   * （`active` 为 null ⇒ 重定向得 null ⇒ 走下面既有的空 provider 门控 ⇒ 不渲染），
   * effect 取到后再 setState 触发重渲染。
   * ⚠️ **不阻塞渲染**：RPC 失败也只是不渲染徽标（徽标是可选装饰），
   * 与既有目录解析失败的取向一致。
   *
   * ## ⚠️ 语义是**真实历史**，不是预测
   *
   * 用宿主记录的「上次实际转发成功的渠道」；无历史 ⇒ 不渲染（规格 §6.3 的 P4）。
   * **不做预测**，也不用 `pickCurrentAutoProvider`（预测语义 + 有网络成本）。
   */
  const readActiveProvider = props.readActiveProvider;
  const [activeProvider, setActiveProvider] = React.useState(null);
  const isAggregate = provider === AGGREGATE_PROVIDER_ID;
  /**
   * 取「上次实际选中的渠道」，并**周期性重试**。
   *
   * ## ⚠️⚠️ 为什么必须重试（真实缺陷，用户报障 2026-10-07）
   *
   * 用户：「用聚合模型发送信息前后都没有流量徽标显示」。
   *
   * 我第一版的依赖数组是 `[isAggregate, readActiveProvider]` —— 这两个值在
   * 「**无历史**」时都**稳定不变**（`isAggregate` 由 `provider === 'aggregate'`
   * 决定，而 `provider` 正是**等着这次取数才能变**的那一个）⇒ effect **只跑一次**，
   * 取到 `null` 之后**永不重取** ⇒ 即使随后转发成功、宿主已记录渠道，
   * 徽标也永远不显示。
   *
   * ⚠️ 这是一个**循环依赖**：规格 §6.4 的 X1 说「渠道变化 ⇒ `provider` 变 ⇒
   * `UsageBadgeActive` 的 `useEffect([provider])` 重挂载」。但 X1 只在
   * **已经有过历史之后**成立；**首次**拿到渠道之前，`provider` 恒为 `aggregate`、
   * 永远不会变。我照抄 X1 而没有验证它在这个环节成立。
   *
   * ⇒ 修法：取数**周期性重试**，节奏用 {@link ACTIVE_PROVIDER_POLL_MS}
   *（**不是** `BADGE_POLL_MS` —— 那个是余额轮询、要打网络；本查询是纯内存读，
   * 必须快得多，否则用户发完消息要等一分钟才看到徽标出现）。
   *
   * ## ⚠️ 必须**一直**轮询，不能「取到值就停」
   *
   * 我一度想在取到渠道后 `clearInterval`（想省一个空转的定时器）—— **那是错的**：
   * 「随切换更新」这条需求正需要它。聚合层换了候选之后，宿主记录变了，
   * 而**外层只有重新取数才会拿到新的 `provider`**；停了定时器，
   * 渠道就永远停在第一次那个值上（用户看到的会是「徽标不跟着变」）。
   * ⇒ 定时器**常驻**（与 `UsageBadgeActive` 自己的 60 秒轮询同节奏、同生命周期）。
   *
   * ## ⚠️⚠️ 2026-10-16：必须把**当前模型 id** 传给端点（真实缺陷，用户报障）
   *
   * 用户报障原话：「我们用 glm5.3 后徽标显示的 provider 是腾讯 codebuddy（图1）
   * 不是排序的第一个（图2）OfficeAce」。
   *
   * 根因：本处原先调 `readActiveProvider()` **不传参数**，而宿主
   * `aggregate.activeProvider` 在**无参**时回的是 `lastActiveProvider` ——
   * 「**任意虚拟模型**最近一次成功」的渠道，**不是你当前选中的那个模型**。
   * ⇒ 你用 GLM-5.3（手工序第一位 officeace）时，徽标显示的是**别的模型**
   *（如 DeepSeek V4.1 Flash）上次走成功的 buddy（腾讯）。
   *
   * ⚠️ 宿主**本来就**按模型分开记录（`activeProviderByModel`，且
   *  `activeProvider(canonicalId)` 一直支持这个用法、端点的 `canonicalId`
   *  参数也一直存在）—— 只是客户端从来没传。
   * ⚠️ `current.model` 对聚合来说就是**虚拟模型键**（`glm-5-3`），
   *  与 `activeProviderByModel` 的键**同源**（都来自 `resolveModel` 的入参）。
   */
  React.useEffect(() => {
    if (!isAggregate || typeof readActiveProvider !== 'function') return undefined;
    let alive = true;
    let timer = null;
    const refresh = () => {
      Promise.resolve()
        // ⚠️ 传当前模型的 id 与会话 id：不传模型 id 就拿不到「这个模型」的渠道
        //   （2026-10-16 报障）；不传会话 id 就会显示**别的会话**最后走成功的渠道
        //   （2026-12-18 报障：胶囊显示 Loomy，而当前会话实际用的是别家）。
        //    ⚠️ `model` 缺失时传 `undefined` ⇒ 端点回 `{}` ⇒ 退回旧的全局语义
        //   （客户端降级，不是崩溃）。
        .then(() => readActiveProvider(modelId, sessionId))
        .then((value) => {
          if (!alive) return;
          setActiveProvider(value?.provider ?? null);
        })
        .catch(() => {
          // ⚠️ 安静降级：读不到「上次渠道」只是不渲染徽标，不影响会话输入区。
          //    保留重试（可能只是宿主那一次读失败）。
          if (alive) setActiveProvider(null);
        });
    };
    refresh();
    timer = setInterval(refresh, ACTIVE_PROVIDER_POLL_MS);
    return () => {
      alive = false;
      if (timer !== null) clearInterval(timer);
    };
    // ⚠️ 依赖 `isAggregate`：非聚合时不该发这个请求（其余 15 家的行为逐字不变）。
    // ⚠️ **依赖必须含 `modelId`**：用户切换模型时徽标要立刻按**新模型**重查，
    //    否则它会一直显示旧模型的渠道（与「定时器常驻」那条需求同因）。
    // ⚠️ **依赖必须含 `sessionId`**（2026-12-18 复审）：切会话而模型不变时 effect
    //    不重跑 ⇒ 60s 轮询沿用旧 sessionId ⇒ 仍显示**别的会话**的渠道
    //   （与 2026-10-16 加 modelId 的成因同类）。
  }, [isAggregate, readActiveProvider, modelId, sessionId]);

  /**
   * 轮询「这个渠道被关掉了吗」。
   *
   * ## 为什么必须轮询而不是只读一次
   *
   * 报障者的场景是「**重新打开会话**」，那种情况读一次就够；但用户也可能
   * 在会话开着时去设置页关掉供应商 —— 只读一次的话徽标会**一直挂着**，
   * 直到下次挂载。节奏复用 {@link ACTIVE_PROVIDER_POLL_MS}（与「上次渠道」
   * 同款：宿主端该端点是**纯内存同步读**，零网络零余额查询）。
   *
   * ⚠️ 失败一律当作「未关闭」：这是**止损**用的判据，读不到时宁可多显示一个
   *    徽标（用户还能看到读数），也不要因为一次 IPC 抖动把徽标整条藏掉
   *   （那会让用户分不清「关了」与「徽标坏了」—— 2026-10-08 报障的教训）。
   */
  React.useEffect(() => {
    const readProviderClosed = props.readProviderClosed;
    if (typeof readProviderClosed !== 'function') {
      setClosed(false);
      return undefined;
    }
    if (typeof rawProvider !== 'string' || rawProvider.length === 0) {
      setClosed(false);
      return undefined;
    }
    let alive = true;
    const refresh = () => {
      Promise.resolve()
        .then(() => readProviderClosed(rawProvider))
        .then((value) => { if (alive) setClosed(value === true); })
        .catch(() => { if (alive) setClosed(false); });
    };
    refresh();
    const timer = setInterval(refresh, ACTIVE_PROVIDER_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [props.readProviderClosed, rawProvider]);

  // ⚠️ 重定向结果可能是 `null`（聚合且无历史）⇒ 下面**既有的**空 provider 门控
  //    天然拦掉它 —— 复用同一形态，不另造判据（规格 §6.6）。
  // ⚠️ 就地赋回 `provider`（不新造变量名）：那两行门控必须逐字不变，见上方 `let` 的注释。
  if (isAggregate) {
    provider = resolveBadgeProvider(provider, activeProvider === null ? null : { provider: activeProvider });
  }
  /**
   * 聚合 provider **尚无转发历史** ⇒ 显示「待首次请求」占位胶囊，而不是整个消失。
   *
   * ## 为什么必须有个占位（用户报障 2026-10-08）
   *
   * 用户原话：「也没胶囊了？」—— 切到聚合后徽标**整个不见了**，而同屏的普通渠道
   * 有徽标。上游原设计（规格 §6.3 的 P4）是「无历史 ⇒ 不渲染」，理由是
   * 「显示一个错的渠道比不显示更误导」。那个理由对**渠道**成立，但对
   * 「**有没有徽标**」不成立：徽标在本插件里的定位是**止损工具** ——
   * 用户原话「必须要徽标，不然会导致不知道当前在用什么模型，就会出现之前
   * 一小会儿花我大量积分，显示的话还来得及暂停」。整个消失恰好破坏了这一点：
   * 用户分不清「聚合没在用」与「徽标坏了」。
   *
   * ⚠️ 所以这里**不预测渠道**（P4 的核心约束仍然遵守）：文案只说「待首次请求」，
   * 不编造任何渠道名。预测仍被禁止（`pickCurrentAutoProvider` 不得出现在本文件，
   * 有用例钉住）。
   *
   * ## 位置：必须在重定向**之后**、空 provider 门控**之前**
   *
   * 重定向之后才能区分「无历史」（`provider === null` 且是聚合）与
   * 「非聚合的正常空值」（新会话尚未选模型）。后者**必须继续不渲染** ——
   * 那是既有的正确行为，与聚合无关。
   *
   * ⚠️ 下面那两行门控**逐字未动**（`aggregate-badge.spec.ts` 与
   * `usage-badge-client.spec.ts` 双重钉住）：本分支在它们之前就 return，
   * 故那两行的语义对**非聚合**路径完全不变。
   */
  if (isAggregate && provider === null) {
    return React.createElement('span', {
      className: 'dim-jh-badgePending',
      role: 'status',
      title: '聚合（跨渠道）：尚未发出过请求，还不知道会走哪个渠道。发送一条消息后这里会显示实际使用的渠道与积分。',
    }, [
      React.createElement('span', { key: 'dot', className: 'dim-jh-badgeDot', 'data-tone': 'muted' }),
      React.createElement('span', { key: 'text' }, '聚合 · 待首次请求'),
    ]);
  }
  // 没有选中模型（新会话尚未选择 / 已寻址的 subagent 会话）→ 不渲染。
  if (typeof provider !== 'string' || provider.length === 0) return null;
  /**
   * `jet-hub-auto` 走**专用分支**：它自己没有账号也没有余额，宿主端会把徽标请求
   * 改写成「临期胜者」的余额再去查（见 `jet-hub-rpc.ts` 的 `usage.badge`），
   * 所以这里放行并原样传递。
   *
   * ## ⚠️ 为什么不能靠能力表放行
   *
   * `supportsCreditBalance` 是「这个渠道**自己有没有**余额可查」的判据，而 auto
   * **如实**属于「没有」⇒ 交给下面那道门控会 `return null`，徽标永不渲染。
   * 这与 `aggregate` 的处境同型，但解法不同：聚合是**重定向**到真实渠道
   *（`resolveBadgeProvider`），auto 是**宿主端改写**（客户端拿不到「临期胜者」，
   * 那要打全池余额接口）。
   *
   * ⚠️ 上游 `ba10f4f` 重写 aggregate 时把本分支删掉了 ⇒ 旧 auto 的徽标彻底消失
   *（用户报障 2026-10-08：「也没胶囊了？」）。这里补回来。
   *
   * ⚠️ 常量用 `AUTO_PROVIDER_ID` 而不是裸字面量：宿主 `auto-adapter.ts` 的
   * `AUTO_PROVIDER` 是唯一权威，两处写死必然漂移（改一处忘另一处 ⇒ 徽标静默消失）。
   */
  if (provider === AUTO_PROVIDER_ID) {
    return React.createElement(UsageBadgeActive, { ...props, provider });
  }
  // 不是本插件的渠道 → 不渲染，且**不会**发任何请求。
  if (!supportsCreditBalance(provider)) return null;
  /**
   * ★ **供应商已被用户关闭 ⇒ 不渲染徽标，也不再查询额度**（Gitee issue IKWS0A）。
   *
   * 放在 `supportsCreditBalance` 门控**之后**是刻意的：那道门控是既有断言钉住的
   * 形态（`if (!supportsCreditBalance(provider)) return null;` 必须逐字不变），
   * 而本判据是**新加的一条**，两者不该合并。
   *
   * ⚠️ 返回 `null` 不只是隐藏：`UsageBadgeActive` 因此**不挂载**
   * ⇒ 它内部的 60 秒余额轮询根本不会启动 ⇒ 报障者说的「持续查询额度」一并解决。
   * 这也符合本插件的定位（徽标是止损工具，关掉的渠道没有额度可止损）。
   */
  if (closed) return null;
  return React.createElement(UsageBadgeActive, { ...props, provider });
}

/**
 * 展开态的完整实现（数据、轮询、弹窗）。
 *
 * ⚠️ 折叠胶囊名的拼装（auto 三要素）已抽到 `badge-model.js` 的 `autoBadgeName`
 *    —— 那是**纯函数**，可被单测直接 import 并做**行为断言**。本文件 import 了
 *    `react`，单测环境无法 import 它，故原先内联在这里的逻辑只能用字符串断言，
 *    而字符串断言对「短路禁用」（`if (false && …)` / `undefined && …`）天然免疫
 *    —— 实测那是一条**恒真的假用例**（把功能改成永不执行，用例照样全绿）。
 */
function UsageBadgeActive(props) {
  const { provider, providerLabel, readBadge, writePreference, setAutoCheckin, dismissAutoCheckin, claimCredits, readCheckinTargets } = props;
  const { sessionId, readRotation, writeRotation } = props;
  /** ★ 读「严格手动顺序」开关（2026-11-18，供弹窗按后端选号机制排序）。未注入时视为关闭。 */
  const readStrictManualOrder = props.readStrictManualOrder;
  const label = providerLabel(provider);

  /** `{ value, at }`：宿主返回的读数 + **到达**本地的时刻（兜底显示用）。 */
  const [snapshot, setSnapshot] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  /**
   * 最近一次读数失败的原因（已翻译成可行动文案）。
   *
   * ⚠️ 为什么要单独存而不是只置 `failed`：真实故障（2026-10-02 用户报障）里，
   * 宿主进程跑的是旧代码、页面却拿到了新 bundle，于是弹窗里赫然写着裸的
   * `unknown method: usage.badgePreference` —— 用户完全不知道该做什么。
   * 存下来后由 `describeBadgeError` 统一翻译（判据与文案见 `badge-model.js`）。
   */
  const [readError, setReadError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  /** 本地偏好镜像：写入后立刻生效，不等待下一轮轮询（否则像「点了没反应」）。 */
  const [preference, setPreference] = React.useState(null);
  const [prefError, setPrefError] = React.useState('');
  /**
   * 「轮换起点」：本会话指定的起始账号（用户 2026-11-10 需求）。
   *
   * ⚠️ 与上面的 `preference` **完全不同**：那个改「显示什么数字」，这个改
   *「从哪个号开始轮换」。两者共用 state 会让语义彻底混淆。
   *
   * `rotationState = { selected, stale, accounts }`；`null` = 还没读到。
   */
  const [rotationState, setRotationState] = React.useState(null);
  /**
   * ★★★ **当前会话实际在用的模型 + 思考强度**（2026-11-24 用户需求）。
   *
   * ## 为什么由本插件补
   *
   * 宿主**只在主对话页**渲染模型选择器（`conversation.input.model.label`）；
   * 子代理对话页**宿主不渲染** ⇒ 用户看不出子代理在用哪个模型/哪档强度。
   * 而该页的胶囊正是**本插件**占的槽位 ⇒ 由本插件补上。
   *
   * ## 数据来源（无需新 RPC）
   *
   * `resolveDirectory().store.getSnapshot().current` 就是
   * `ModelSelection { provider, model, reasoningEffort? }` ——
   * 胶囊里**早就**在读它（原先只用来当限流判据的 `currentModel`）。
   *
   * ⚠️ 显示的是**实际在用**的值（不是配置里的）⇒ 「跟随主代理」时也说得对。
   *
   * `null` = 还没读到（快照未就绪）⇒ **整块不渲染**（不留空尾巴）。
   */
  const [modelInfo, setModelInfo] = React.useState(null);

  /**
   * ★ **「严格手动顺序」是否开启**（2026-11-18 加）。
   *
   * 影响弹窗列表排序口径：
   * - `false`（默认）⇒ 档位序：临期 → 短期 → 永久 → 不可用
   * - `true`         ⇒ 只按位次（拖拽序），档位仅判可用性
   *
   * ⚠️ 初值 false 且读失败不改 ⇒ 读不到时走默认档位序（不报错、不阻渲染）。
   */
  const [strictManualOrder, setStrictManualOrder] = React.useState(false);
  const [rotationError, setRotationError] = React.useState('');
  const [rotationBusy, setRotationBusy] = React.useState(false);
  /** 自动签到开关的写入错误（与偏好分开：两者是不同的设置项，别互相顶掉）。 */
  const [autoError, setAutoError] = React.useState('');
  /**
   * 领取状态。`claiming` 用**字符串**而不是布尔：
   * `'current'` = 只签当前渠道（单次请求）；`'all'` = 遍历全部支持签到的渠道
   * （串行多次请求，要显示 `done/total` 进度，否则用户以为卡住了）。
   */
  const [claiming, setClaiming] = React.useState(null);
  const [claimProgress, setClaimProgress] = React.useState(null);
  /** 领取结果：`{ tone, text, notes }`；`notes` 是**需要用户操作**的提示（后端显式字段）。 */
  const [claimNotice, setClaimNotice] = React.useState(null);
  /**
   * 弹窗里积分列表是否已展开（超过 {@link CREDITS_COLLAPSED_LIMIT} 个账号时才有意义）。
   *
   * ⚠️ 会随渠道切换重置（见下面那个 `[provider]` 副作用）：不重置的话，在 A 渠道
   * 点过「展开」，切到 B 渠道时会直接看到全量列表 —— 用户会以为折叠功能时灵时不灵。
   */
  const [creditsExpanded, setCreditsExpanded] = React.useState(false);
  /**
   * ★★ **弹窗当前页签**（用户 2026-11-18 要求把弹窗拆成「积分 / 签到」两页）。
   *
   * | 值 | 页面 |
   * |---|---|
   * | `credits`（默认）| 订阅 + 积分明细 —— 用户打开弹窗的主要目的是看余额 |
   * | `claim` | 签到按钮 + 汇总 + 逐渠道结果 |
   *
   * ⚠️ **刻意不持久化**（不用 localStorage / 服务端）：每次打开弹窗都回到「积分」。
   *    若记住上次的「签到」，用户下次想看余额时会以为「余额没了」——
   *    这类「记住偏好反而制造困惑」的开关，本仓一贯不持久化。
   * ⚠️ 组件卸载（关掉弹窗）时这个 state 随之销毁 ⇒ 天然满足「每次打开都回到积分」。
   */
  const [activeTab, setActiveTab] = React.useState('credits');
  const root = React.useRef(null);
  /** 浮层根节点：只用于「样式表缺失时仍处于绝对定位」这道自检（见下面的 effect）。 */
  const popRef = React.useRef(null);
  /**
   * ★★ **积分页的内容高度**（用户 2026-11-18：「切换页签时弹窗高度不要变低，
   * 让签到日志框自动变高就行」）。
   *
   * ## 为什么需要它
   *
   * 实测：积分页高 **259px**、签到页只有 **212px** ⇒ 切到签到页时弹窗**矮了 47px**，
   * 视觉上像「换个页签窗口缩了一下」，很跳。
   *
   * ## 做法
   *
   * 1. 每次渲染 credits 页时把内容区实测高度存进本 ref（`useLayoutEffect`，
   *    在浏览器绘制前写，避免闪烁）；
   * 2. `claim` 页把该值作为**最小高度** ⇒ 高度不足时签到日志框自动撑开
   *    （签到页的 `.dim-jh-badgeNote` 已放开换行，撑高是自然的）。
   *
   * ⚠️ 只记**积分页**的高度：签到页可能因为日志很长而更高，那种情况下
   *    也不该反过来压缩积分页（用户只说「不要变低」）。
   * ⚠️ 用 ref 而不是 state：改它不该触发额外渲染（高度是渲染的**结果**，
   *    写 state 会造成「渲染 → 改 state → 再渲染」的多余循环）。
   */
  const creditsPaneHeightRef = React.useRef(0);
  /** 积分页内容面板的 DOM 引用（测量高度用，见上面的 `creditsPaneHeightRef`）。 */
  const creditsPanelRef = React.useRef(null);
  /**
   * 测量积分页高度（仅当当前在 credits 页签、且弹窗打开时）。
   *
   * ⚠️ 用 `useLayoutEffect` 而不是 `useEffect`：前者在浏览器**绘制前**执行，
   *    这样切到签到页时拿到的是**上一次渲染的真实高度**，不会出现
   *    「先短暂变矮、下一帧才撑回去」的闪烁。
   * ⚠️ 依赖里带 `activeTab`：从签到页切回积分页、内容又变了（如展开更多账号）时
   *    要重新测量，否则 minHeight 会一直是旧值。
   */
  React.useLayoutEffect(() => {
    if (activeTab !== 'credits') return;
    const node = creditsPanelRef.current;
    if (node === null) return;
    // `getBoundingClientRect` 含 padding/border（与弹窗的盒模型一致）
    const height = Math.round(node.getBoundingClientRect().height);
    if (height > 0) creditsPaneHeightRef.current = height;
  });
  /** 供定时器与按钮调用的「读一次」入口（每次渲染替换，避免闭包过期）。 */
  const read = React.useRef(() => {});
  /**
   * **签到重入闸门**（同步，不经 React 调度）。
   *
   * ⚠️⚠️ 存在的理由（2026-10-27 审计，与 `jet-hub.js` 的 `claimInFlightRef` 同款）：
   * 本组件此前只用 `claiming` 这个**异步 state** 禁用按钮，而 state 更新要等下一帧
   * ⇒ **同一 tick 内连点两次会穿透**，起两轮 `credits.claimAll`。
   *
   * 为什么这在 AutoClaw 上后果重：该渠道的签到腿会**先刷新 token 制造一次「登录
   * 事件」**（活动奖励依赖它）。两轮并发 ⇒ 两次刷新；而刷新会**轮换
   * `refresh_token`**，两次写回的先后由网络抖动决定 ⇒ 晚到的旧值会把已作废的
   * token 覆盖回盘上 ⇒ 账号续期能力失效（详见 `src/autoclaw-credits.ts` 的
   * `inflightRefreshes`）。服务端那条腿已加单飞，客户端这层闸门是**第二道**：
   * 它挡的是「白打两轮上游请求」，顺带把并发面收窄。
   *
   * ⚠️ 必须是 `useRef` 而不是 state：ref 的写入**同步生效**，同一 tick 内的第二次
   * 点击才能被拦住（state 的 `disabled` 只挡下一帧之后的点击）。
   */
  const claimInFlightRef = React.useRef(false);

  /**
   * 样式表自愈 + 定位自检（issue IKKGYN 的最后一道保险）。
   *
   * ⚠️ 为什么必须挂在**渲染路径**上：`installJetHubStyles` 只在 apply 阶段
   * （`ctx.effect`）跑一次，宿主回收标签 / 热更新摘除之后**没有任何东西会补注** ——
   * 症状是「Jet Hub 面板掉样式，且 F5 刷新前不会恢复」。
   * 本机 CDP 实测：删掉签名样式表后，关掉再打开浮层、切 provider 重挂载，
   * 样式表都是 0 份，只有整页重载才恢复。
   *
   * ⚠️ 定位自检**独立于样式表**：定位已内联（宽屏 {@link POPOVER_ANCHOR_STYLE}、
   * 窄屏 {@link NARROW_POPOVER_STYLE}），这里断言的是「内联那几条确实生效」——
   * 不成立就说明有人改坏了它们，早报一条 warn 比等用户截图便宜得多。
   *
   * ⚠️⚠️ **两种定位都是合法的**（Issue IKP38Q 审计修复）：窄屏浮层 portal 到
   * `document.body` 并用 `position: fixed` 做视口锚定 ⇒ 旧判据
   * （只认 `absolute`）会在**每一次**打开浮层时打一条「检查
   * POPOVER_ANCHOR_STYLE 是否被改坏」的假 warn，把真正的改坏淹没掉。
   * 判据改为「`absolute` 或 `fixed` 均可」—— 两者都脱离了普通文档流，
   * 都不会撑高宿主输入区（IKKGYN 要防的正是「退化成普通块」）。
   * 真正的危险形态是 `static` / `relative` / 空值，那些仍然会报。
   */
  React.useEffect(() => {
    ensureJetHubStyles();
    if (!open) return;
    const element = popRef.current;
    if (element === null) return;
    const position = window.getComputedStyle(element).position;
    if (position !== 'absolute' && position !== 'fixed') {
      console.warn(`[jet-hub] 浮层定位异常（position=${position}）：会撑高输入区（检查 POPOVER_ANCHOR_STYLE / NARROW_POPOVER_STYLE 是否被改坏）`);
    }
  }, [open]);

  /**
   * ★★ **居中弹窗的视口收敛**（用户 2026-11-18：弹窗居中于胶囊）。
   *
   * ## 要解决的问题
   *
   * `POPOVER_ANCHOR_STYLE` 用 `left: 50% + translateX(-50%)` 把弹窗**中心**对齐
   * 胶囊中心。但胶囊挂在输入区**最右侧**，弹窗宽 530px ⇒ 居中后**右侧必然溢出**
   * 窗口（实测：距右 60px 时溢出 379px）。
   *
   * ## 做法（两步收敛）
   *
   * 1. 先按居中算，测右边缘溢出量 → 整体左移；
   * 2. 左移后若撞到视口左边缘 → 反向夹住（保持完整可见）。
   *
   * 收敛后弹窗**贴住视口边缘**，但仍比纯 `right: 0` 更居中：
   * 「右对齐」在有空间时会用满右侧空间，而居中+收敛只在必要时贴边。
   *
   * ⚠️ 为什么用 `useLayoutEffect`：它在浏览器**绘制前**执行 ⇒ 用户看不到
   *    「先溢出、再被推回来」的闪烁。
   * ⚠️ 只在宽屏（非 portal）分支生效：窄屏走 `position: fixed; left/right: 8px`
   *    已经天然贴住视口，不需要也不能再叠加 transform。
   * ⚠️ 测量前必须**清掉上一次的 transform**：`getBoundingClientRect` 含
   *    transform，不清会把已修正的位置当基线 ⇒ 多次打开后位移**累积**，
   *    弹窗越移越偏。
   * ⚠️ transform 用 `translateX(calc(-50% + Npx))` 形式：因为基础值已经是
   *    `translateX(-50%)`，追加位移必须**保留那个 -50%**，否则居中被抹掉。
   */
  React.useLayoutEffect(() => {
    if (!open) return;
    if (isNarrowViewport()) return; // 窄屏走 portal + fixed，已贴视口
    const element = popRef.current;
    if (element === null || typeof window === 'undefined') return;
    // 先恢复基础居中位移再测（否则位移累积，见上面 ⚠️）
    element.style.transform = 'translateX(-50%)';
    const rect = element.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const overflowRight = Math.max(0, Math.round(rect.right - viewportWidth));
    let shift = 0;
    if (overflowRight > 0) {
      // 向左推回；但不能把左边缘推出视口左侧
      shift = Math.min(overflowRight, Math.max(0, Math.round(rect.left)));
    }
    element.style.transform = shift > 0
      ? `translateX(calc(-50% - ${shift}px))`
      : 'translateX(-50%)';
  });

  // 换渠道时先清空旧读数：否则会短暂把上一个渠道的余额画到新渠道的名字下。
  React.useEffect(() => {
    setSnapshot(null);
    setFailed(false);
    setClaimNotice(null);
    setPrefError('');
    setAutoError('');
    // 「展开其余 N 个」是**本渠道**的一次操作，换渠道即失效（理由见它的声明处）。
    setCreditsExpanded(false);
    setRotationState(null);
    setRotationError('');
    /**
     * 「轮换起点」的加载**挂在这里**（用户 2026-11-11 报障后改）。
     *
     * ## ⚠️⚠️ 为什么可以直接写 `loadRotation()`（不需要 ref / useCallback）
     *
     * `loadRotation` 是 **`function` 声明** ⇒ 函数作用域内**提升**，
     * 无论它在源码里写得多么靠后（它在 L~1400，而本 effect 在 L~770）
     * 都能在这里直接调用。
     *
     * 这正是上游 `renderPopover` / `wrapPopover` 的写法 —— 它们也定义在
     * 组件级 `return` **之后**，靠提升才能被 `return` 里的 JSX 引用。
     *
     * ⚠️ 依赖数组保持 `[provider]`：这是既有 effect，改成别的会让
     * 余额读数跟着重跑（副作用：多打一轮上游请求）。
     */
    void loadRotation();
  }, [provider]);

  React.useEffect(() => {
    let alive = true;
    let inFlight = false;
    /**
     * 读一次。三种调用形态（**语义不同，不要合并**）：
     *
     * | 形态 | force | 隐藏页 | 用途 |
     * |---|---|---|---|
     * | `load()` | ✗ | **不跳过** | 挂载（含切渠道后）：走宿主缓存，**有缓存就立刻出数** |
     * | `load({ poll: true })` | ✗ | 跳过 | 60s 轮询与「切回前台」 |
     * | `load({ force: true })` | ✓ | 不跳过 | 用户点「刷新」/ 签到之后：必须拿最新 |
     *
     * ⚠️ 挂载时**不 force** 是用户报障的修复（2026-10-02「反应有点慢」）：
     * force 会绕过宿主 120s 缓存，于是每次挂载都要重新逐账号打上游（顺序
     * HTTP，几个账号就是几秒），首屏只能一直空着。走缓存后，同一渠道 120s 内
     * 的第二次挂载（切回来、新开会话）**立刻**出数。
     *
     * ⚠️ 挂载也不做「隐藏页跳过」：那是为**轮询**设计的节流，若挂载也跳过，
     * 后台标签页里新建的会话会一直停在「读取中…」。
     */
    const load = async (options = {}) => {
      if (inFlight) return;
      const force = options.force === true;
      // 隐藏的标签页跳过**轮询**（值不值得为一个没人看的数字保持请求）。
      if (options.poll === true && typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      inFlight = true;
      if (force) setBusy(true);
      try {
        const value = await readBadge(provider, force ? { force: true } : {});
        if (!alive) return;
        // 响应里带回了 provider：并发/切渠道时只认领属于自己的那一份读数。
        if (value?.provider !== undefined && value.provider !== provider) return;
        setSnapshot({ value, at: Date.now() });
        setFailed(false);
        setReadError('');
      } catch (error) {
        // ⚠️ 保留上一次成功读数：一分钟前为真的数字，比一片空白有用得多。
        if (alive) {
          setFailed(true);
          setReadError(describeBadgeError(error));
        }
      } finally {
        inFlight = false;
        if (alive && force) setBusy(false);
      }
    };
    read.current = () => { void load({ force: true }); };
    void load();
    const timer = setInterval(() => { void load({ poll: true }); }, BADGE_POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void load({ poll: true }); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      read.current = () => {};
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [provider, readBadge]);

  // 点弹窗外面 / 按 Esc 关闭（仅在展开时挂监听）。
  React.useEffect(() => {
    if (!open) return undefined;
    /**
     * ⚠️⚠️ 「点里面」的判据**必须同时看浮层自己**（Issue IKP38Q 审计修复）。
     *
     * 窄屏浮层已 portal 到 `document.body`，它**不再是 `root`（`.dim-jh-badge`）
     * 的 DOM 后代** ⇒ 只看 `root.current.contains(event.target)` 会把
     * 「点浮层内部」误判成「点外面」⇒ 浮层里**任何一次点击都立刻关闭它**，
     * 签到按钮 / 刷新按钮 / 偏好切换**全部点不动**。
     *
     * 故判据改为「既不在 root 内、也不在浮层内」才算点外面。
     * 宽屏浮层仍在 root 子树内，`root.contains` 一条就够 —— 但两条并集对
     * 两种形态都正确，故不按视口分叉（少一个同义判据）。
     */
    const onDown = (event) => {
      if (!(event.target instanceof Node)) return;
      const insideRoot = root.current !== null && root.current.contains(event.target);
      const insidePop = popRef.current !== null && popRef.current.contains(event.target);
      if (!insideRoot && !insidePop) setOpen(false);
    };
    const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  /**
   * 签到摘要**自动消失**（用户报障 2026-10-02：「签到后下方显示的文字久久都不消失」）。
   *
   * ⚠️ 计时器必须随 `claimNotice` 的每次变化重建并 `clearTimeout`：否则「连续两次
   * 签到」时，第一次那支计时器会把第二次的摘要提前清掉（表现为「刚签完就消失」）。
   * ⚠️ 依赖里不能放 `open`：关掉弹窗后摘要仍应按时消失，而不是等下次打开时还在。
   */
  React.useEffect(() => {
    if (claimNotice === null) return undefined;
    const ms = claimNotice.tone === 'warn' ? CLAIM_NOTICE_WARN_MS : CLAIM_NOTICE_MS;
    const timer = setTimeout(() => setClaimNotice(null), ms);
    return () => clearTimeout(timer);
  }, [claimNotice]);

  const value = snapshot?.value;
  const effectivePreference = preference ?? value?.preference ?? 'auto';
  /**
   * 「首次读数还没到」与「首次读数就失败」都要**显式**告诉展示层。
   *
   * ⚠️ 不能靠「账号列表为空」推断：那会把「还没读到」显示成「未配置启用账号」
   *（用户报障，2026-10-02）。`snapshot === null` 才代表没有任何数据，
   * 有数据时刷新失败要保留旧数字（不降级成空态）。
   */
  /**
   * 折叠文案三要素（用户 2026-10-06 定）：**在用谁（provider + 模型）**、
   * **倍率**、**临期倒计时**、积分（reading 由 `badgeView` 拼装）。
   *
   * ⚠️ 判定逻辑在 `badge-model.js` 的 `autoBadgeName`（**纯函数**）—— 本文件
   *    import 了 `react`，单测环境无法 import，故这里只做取数。
   *    上游 `ba10f4f` 把这段整块删掉了（`autoActual` / `autoExpiryAt` 在宿主端
   *    也一并消失）⇒ 旧 auto 的胶囊既没有渠道也没有倒计时（用户报障 2026-10-08
   *    「也没胶囊了？」）。这里按原实现补回来。
   *
   * auto 元数据缺席时（读数未到、或非 auto 渠道）退回普通渠道名 —— 那是
   * 其余 15 家的既有行为，逐字不变。
   */
  const badgeName = autoBadgeName({
    fallback: label,
    autoActual: value?.autoActual,
    price: value?.autoPrice,
    expiryAt: value?.autoExpiryAt,
    providerLabel,
  });
  const view = badgeView({
    providerLabel: badgeName,
    preference: effectivePreference,
    subscription: value?.subscription,
    accounts: value?.accounts ?? [],
    loading: snapshot === null && !failed,
    failed: failed && snapshot === null,
  });

  /**
   * ★★ **胶囊上的「可用积分」**（用户 2026-11-18 要求）。
   *
   * ## 口径：可用 = 短期 + 临期
   *
   * ⚠️⚠️ **不是「总 − 永久」** —— 那两个式子**不等价**，实测：
   *
   * | 场景 | 总 | 短+临 | 总−永久 |
   * |---|---|---|---|
   * | 永久+长期+短期+临期 | 8500 | **1900** | 3500（差 1600 = 长期）|
   * | 只有长期 | 1600 | **0** | 1600 |
   *
   * ⇒ 「总 − 永久」会把**长期**算进可用，而锁定模式下长期同样不被消费。
   *
   * ## 为什么必须与 reasonOf 同口径
   *
   * 选号层的不可用判据是 `imminent + shortTerm === 0`（见 reasonOf / expiringOf）。
   * 若这里用「总−永久」，会出现「胶囊显示可用 3500，但该账号被标灰不可用」的
   * 自相矛盾 —— 同一份数据两个说法。用户已确认按 A（短+临）实施。
   *
   * ## 只在锁定永久积分时显示
   *
   * 未锁定时可用 == 总，显示两组数字是噪音 ⇒ 返回 null，胶囊保持原样。
   *
   * ## 单位口径
   *
   * ⚠️ 必须与 `view.reading` 同源（同一个 `formatUnits` + 同单位），
   *    否则混合单位渠道（积分 + token）会出现「可用 1900 / 总 94.54MToken」
   *    这种无法比较的两个数放在一起。
   *    ⇒ 只对**与总计同单位**的积分求可用；配额单位直接不适用。
   */
  /**
   * ★★ **胶囊上的「可用积分」**（用户 2026-11-18 要求）。
   *
   * ⚠️⚠️ 计算只此一处（模块级 `sumAvailableCredits`）—— 胶囊与弹窗右上角共用，
   *    避免两处口径漂移（曾各写一份，弹窗那份的配额判断还与这里不同）。
   *
   * 口径：可用 = 短期 + 临期（不含长期/永久/已过期），详见该函数注释。
   * 未锁定永久积分时返回 null ⇒ 胶囊保持原样（只显示 view.reading）。
   *
   * 单位：与 view.reading 同源（取第一个非配额组的单位）。
   */
  const availableReadingText = (() => {
    const creditGroup = view.groups.find((group) => group.unit !== QUOTA_UNIT);
    if (creditGroup === undefined) return null;
    const total = sumAvailableCredits(value?.accounts, {
      locked: value?.locked,
      windowDays: value?.windowDays,
      imminentDays: value?.imminentDays,
      /**
       * ★ **阈值也要传**（2026-11-27 上游审计 D5）。
       * 不传 ⇒ 「可用积分」把已降档的部分也算进去 ⇒ 徽标数字骗人。
       */
      imminentFloor: value?.imminentFloor,
      expiringFloor: value?.expiringFloor,
    });
    return total === null ? null : formatUnits(total, creditGroup.unit);
  })();

  /**
   * 自动签到状态灯 —— 数据来自读数响应里的 `autoCheckin`（**不进宿主缓存**的
   * 实时字段，所以每轮读都能拿到最新的 `running` / `ranToday`）。
   */
  const auto = value?.autoCheckin;

  /**
   * 切换自动签到开关。
   *
   * ⚠️ 宿主在「打开」时会**立刻跑一轮**（今天已跑过则由它内部拦住），所以这里：
   * 1. 写完立刻 `read.current()` —— 拿回实时状态（`running` 会立刻是 true）；
   * 2. 若这一轮正在跑，**12 秒后再读一次** —— 一轮是串行打十几个上游，通常十几秒
   *    内结束；不补这一次，状态灯要等满 60 秒轮询才从「进行中」变成「今天已完成」，
   *    用户会以为卡住了。只补一次，不做轮询循环（组件卸载后 `read.current` 已被置空）。
   */
  const onToggleAutoCheckin = async () => {
    if (auto === undefined) return;
    const next = auto.enabled !== true;
    setAutoError('');
    try {
      await setAutoCheckin(next);
      read.current();
      if (next) setTimeout(() => read.current(), 12_000);
    } catch (error) {
      setAutoError(describeBadgeError(error, '自动签到开关保存失败'));
    }
  };

  /** 关闭那行常驻的自动签到状态文字（只关当前这一轮；下一轮结果会重新出现）。 */
  const onDismissAuto = async () => {
    setAutoError('');
    try {
      await dismissAutoCheckin();
      read.current();
    } catch (error) {
      setAutoError(describeBadgeError(error, '关闭自动签到状态失败'));
    }
  };

  /**
   * 状态灯的**悬停提示**（用户 2026-10-02：「鼠标放上去增加文字提示，这个按钮是
   * 干什么的」）。故第一句就说清「这是个开关」，再给当前状态与点击后果。
   *
   * 四态：关闭（空心灰环）/ 已开·今天未跑（实心绿点）/ 已开·今天已跑（绿点带外环）/
   * 进行中（省略号）。文字里必须说清**作用范围（全部渠道）与日界**，否则用户
   * 无法判断「为什么今天没动静」。
   */
  const autoTitle = (() => {
    const what = '自动签到开关';
    // ★ 2026-11-01：语义已从「每天首次启动跑一次」改成「每天两个固定时刻」
    //   （默认 10:05 / 21:00，用户可改）。文案必须跟着改 —— 旧文案会让人以为
    //   「今天启动过一次就够了」，而实际上 21:00 那轮还没跑。
    const slots = Array.isArray(auto?.times) && auto.times.length === 2
      ? auto.times.join(' / ')
      : '设定时刻';
    if (auto === undefined) return `${what}：状态读取中…`;
    if (auto.enabled !== true) {
      const scope = auto?.onlyOpenProviders === true ? '已开启且有启用账号的渠道' : '全部渠道';
      return `${what}（当前：关闭）—— 点击开启后，每天 ${slots} 会自动为${scope}签到`;
    }
    if (auto.running === true) return `${what}（当前：开启，正在执行）—— 串行遍历有账号的渠道，请稍候`;
    const last = auto.lastResult === '' ? '' : `；上次：${auto.lastResult}`;
    if (auto.ranToday === true) return `${what}（当前：开启，今天已跑过；每天 ${slots}）${last} —— 点击关闭`;
    return `${what}（当前：开启，今天尚未执行）—— 每天 ${slots} 自动签到${last}；点击关闭`;
  })();
  const autoState = auto === undefined || auto.enabled !== true
    ? 'off'
    : (auto.ranToday === true ? 'done' : 'on');

  /**
   * 签到按钮上的「（自动）」后缀。
   *
   * 用户 2026-10-02 的两次要求：
   * ① 「在全部签到按钮右上方标是否有自动的小标识」→ 先做成了按钮上方的小胶囊；
   * ② 随后改成：「直接在原有的全渠道签到后面加一个括号，添加自动二字。如果没有，
   *    只有单渠道，也在后方加一个自动二字。如果自动签到关闭，则不显示这个自动二字。」
   *    ⇒ **去掉那枚小胶囊**（用户觉得不够好看），改成按钮文案后缀；**只在开关打开时**
   *    才加，关闭时按钮保持原样。
   *
   * ⚠️ 只加在**实际会渲染的那个**按钮上，不是两个都加：弹窗里 `全部渠道签到`
   * 是**无条件**渲染的（它不依赖本渠道能力），故后缀恒落在它身上；`签到（本渠道）`
   * 只在能力表允许时出现，此时它与「全部渠道」并存 —— 按用户的口径
   *（「直接在原有的全渠道签到后面加…如果没有，只有单渠道，也在后方加」）**不再重复标**。
   * 若将来出现「只有单渠道按钮」的形态，把 `withAutoSuffix` 用在那一个上即可。
   */
  const withAutoSuffix = (label) => (auto?.enabled === true ? `${label}（自动）` : label);

  /** 切换显示偏好：本地先生效，宿主写入失败时提示并回滚下一次渲染。 */
  const onPickPreference = async (next) => {
    setPreference(next);
    setPrefError('');
    try {
      await writePreference(next);
    } catch (error) {
      setPreference(null);
      setPrefError(describeBadgeError(error, '偏好保存失败'));
    }
  };

  /**
   * 一键签到 —— **只签当前渠道**（单次 `credits.claimAll({ provider })`）。
   *
   * 按钮只在能力表允许的渠道渲染（`supportsDailyCheckin`）。
   */
  const onClaim = async () => {
    /**
     * ⚠️ **同步闸门必须在第一个 `await` 之前**（见 `claimInFlightRef` 的说明）。
     * ⚠️ 拦住后**不能静默 return**（本仓库记过「点了没反应」这条教训，IKJLK3 B）：
     *    用户分不清「没反应」与「正在跑」，而签到所有渠道可能几十秒。
     */
    if (claimInFlightRef.current) {
      setClaimNotice({
        tone: 'warn',
        text: '上一次签到仍在进行中，请等它结束。',
        notes: [],
      });
      return;
    }
    claimInFlightRef.current = true;
    setClaiming('current');
    setClaimNotice(null);
    try {
      const result = await claimCredits(provider);
      setClaimNotice(summarizeClaim(result));
      // 签到会改变余额 → 立刻强制重读（否则要等下一轮轮询才看到新数字）。
      read.current();
    } catch (error) {
      setClaimNotice({ tone: 'warn', text: error?.message || '签到失败', notes: [] });
    } finally {
      // ⚠️ 闸门与 UI state **必须一起释放**：只清 state 会让后续点击被永久挡住。
      claimInFlightRef.current = false;
      setClaiming(null);
    }
  };

  /**
   * 签到**所有支持签到的渠道**（用户 2026-10-02 要求放进弹窗）。
   *
   * 与 Jet Hub 设置页页头那个「一键签到」**同一套语义**（见 `jet-hub.js` 的
   * `checkinAll`），差别只是结果渲染成弹窗里的紧凑版：
   *
   * - **必须串行** `await`，不能 `Promise.all`：这是**真实领积分**的写操作，
   *   跨渠道并发会同时发出多路领取请求，触发风控的代价是用户当天领不到
   *  （单渠道内部本就是「逐账号顺序执行」，见 `src/jet-hub-rpc.ts`）。
   * - 渠道集合由能力表推导（`checkinProviders()`）：当前只有 **Cline** 后端
   *   没有签到接口，**绝不能**出现在请求列表里。
   *   ⚠️ 2026-11-15 两家先后移出：WorkBuddy 国际版（签到端点与国内版逐字同形，
   *   PR #87）与 Raccoon（办公端 `setting_info` 结算，PR #88）。名单会随实测
   *   变化，别把历史结论当成契约。
   * - 单渠道失败只计入失败数，**不中断后续渠道**。
   * - 每个**非零**计数都要出现在结果里（否则「暂无活动」的渠道会整条消失，
   *   用户以为它没执行）；一个渠道可能同时有成功与失败，不用 else-if 短路。
   * - `actionRequired` 的提示单独列出（后端显式字段，不靠文案匹配）。
   */
  const onClaimAll = async () => {
    /**
     * ⚠️ 与 {@link onClaim} **共用同一个闸门**：两个入口都是「真领积分」的写操作，
     * 若各用一个 ref，用户在两个按钮间交替点击仍能穿透。
     */
    if (claimInFlightRef.current) {
      setClaimNotice({
        tone: 'warn',
        text: '上一次签到仍在进行中，请等它结束。',
        notes: [],
      });
      return;
    }
    claimInFlightRef.current = true;
    /**
     * ⚠️⚠️ **整段必须包在 try/finally 里**：闸门是同步 ref，任何一个未捕获的
     * 异常都会让它**永久占住** —— 此后用户点「签到」只会看到「上一次仍在进行中」，
     * 直到重载插件。而 `checkinProviders()` 就在 try 之前（它读能力表，理论上
     * 不该抛，但本仓库的红线是「不该抛」不等于「不会抛」）。
     */
    try {
      let providers;
      try {
        const target = await readCheckinTargets();
        providers = Array.isArray(target?.providers) ? target.providers : [];
      } catch (error) {
        setClaimNotice({ tone: 'warn', text: error?.message || '读取可签到渠道失败', notes: [] });
        return;
      }
      if (providers.length === 0) {
        setClaimNotice({ tone: 'ok', text: '全部渠道：没有已开启且存在启用账号的可签到渠道', notes: [] });
        return;
      }
      setClaiming('all');
      setClaimNotice(null);
      setClaimProgress({ done: 0, total: providers.length });
      const parts = [];
      const notes = [];
      // ★ 按单位分组的合计（2026-10-04，真实缺陷）：见下方累加处的说明。
      // ⚠️ 刻意不设 `totalCredit` 标量（跨单位求和的数，展示路径不得使用）；
      //   旧宿主兜底发生在逐渠道的 `summary.totalByUnit || {...}` 那一跳。详见
      //   `jet-hub.js` 同处的说明（本 PR 首版那个三元分支永远走不到）。
      const totalByUnit = { token: 0, credit: 0 };
      let failed = 0;
      for (let index = 0; index < providers.length; index += 1) {
        const id = providers[index];
        try {
          const result = await claimCredits(id);
          const summary = result?.summary || {};
          const bits = [];
          const pNote = id === 'qwenwork'
            ? qwenworkProgressNote(result?.results)
            : '';
          if (summary.claimed > 0) {
            // ★ 按单位分别累加（2026-10-04，真实缺陷）：`summary.totalCredit` 是
            //   **跨单位求和**，会把 ZCode 的 1 亿 token 与积分加成一个数并标成
            //   「积分」（用户报障原文：`（共 +100000100）`）。单位必须一路带着走。
            const byUnit = summary.totalByUnit || { credit: summary.totalCredit, token: 0 };
            totalByUnit.credit += Number(byUnit.credit) || 0;
            totalByUnit.token += Number(byUnit.token) || 0;
            // ⚠️ **不要在这里再拼 `+`**：`formatClaimGains` 的返回值**自带**每个单位
            //   的 `+`（`+100.00MToken, +100积分`），再拼一次会渲染成 `++100.00MToken`。
            //   与 `jet-hub.js` 同因（2026-10-05 复审实测），详见该处注释。
            const amount = formatClaimGains(byUnit);
            if (amount !== null) bits.push(amount);
            else {
              // ⚠️ 与 `jet-hub.js` 同因（2026-11-03 合并审计 P1）：全零时
              //    `formatClaimGains` 返回 `null`，跳过会让本渠道 `bits` 为空 ⇒
              //    拼出「无账号」，而用户刚签到成功（MonkeyCode 不回奖励金额）。
              bits.push(`${summary.claimed} 个签到成功`);
            }
          }
          if (summary.alreadyClaimed > 0) bits.push(`${summary.alreadyClaimed} 个今日已领`);
          if (summary.inactive > 0) {
            const inactiveCount = nonProgressInactiveCount(result?.results, summary.inactive);
            if (inactiveCount > 0) bits.push(`${inactiveCount} 个暂无活动`);
          }
          if (summary.failed > 0) {
            failed += summary.failed;
            const reason = (result?.results || [])
              .map((item) => item?.outcome?.message)
              .find((message) => typeof message === 'string' && message.length > 0);
            bits.push(`${summary.failed} 个失败${reason ? `（${reason}）` : ''}`);
          }
          if (pNote) bits.push(pNote);
          parts.push(`${providerLabel(id)} ${bits.length > 0 ? bits.join('，') : '无账号'}`);
          for (const item of result?.results || []) {
            const outcome = item?.outcome || {};
            if (outcome.actionRequired !== true) continue;
            const message = outcome.message;
            if (typeof message !== 'string' || message.length === 0) continue;
            if (!notes.includes(message)) notes.push(message);
          }
        } catch (error) {
          failed += 1;
          parts.push(`${providerLabel(id)} 失败（${error?.message || '未知原因'}）`);
        }
        setClaimProgress({ done: index + 1, total: providers.length });
      }
      // ★ 汇总行按单位分别报（2026-10-04，真实缺陷）：原先写 `（共 +${totalCredit} 积分）`，
      //   而 `totalCredit` 是跨单位求和 —— 用户报障的 `（共 +100000100）` 就是它。
      //
      // ⚠️ **不能再拼 `+`**：`formatClaimGains` 已自带每个单位的 `+`，本行原写作
      //   `（共 +${totalAmount}）` ⇒ 渲染出 `（共 ++100.00MToken, +100积分）`
      //   （2026-10-05 复审实测，与 `jet-hub.js` 同因）。
      // ⚠️ 兜底只在逐渠道累加处做一次，这里直接用 `totalByUnit`（见该处注释）。
      const totalAmount = formatClaimGains(totalByUnit);
      setClaimNotice({
        tone: failed > 0 || notes.length > 0 ? 'warn' : 'ok',
        text: parts.length > 0
          ? `全部渠道：${parts.join('；')}${totalAmount === null ? '' : `（共 ${totalAmount}）`}`
          : '全部渠道：没有可领取的渠道',
        notes,
      });
    } finally {
      // ⚠️ 闸门与 UI state **必须一起释放**（见 `claimInFlightRef` 的说明）。
      claimInFlightRef.current = false;
      setClaimProgress(null);
      setClaiming(null);
    }
    read.current();
  };

  const tone = failed && snapshot === null ? 'error' : view.tone;
  // 悬浮提示按「读数 → 不完整说明 → 失败原因」三段拼，空串全部跳过（不留空行）。
  // ⚠️ 不完整说明（`incompleteNote`）与失败原因（`failureReason`）**都要留**：
  // 前者说「这个数不完整」，后者说「为什么」—— 只说前者用户不知道该去修什么。
  const title = [view.text, view.incompleteNote, view.failureReason]
    .filter((part) => part !== '')
    .join('\n');
  // 读屏用户看不到那个警示标记，故把同一句话并进 aria-label。
  const ariaLabel = `${label} 用量：${view.text}${view.incompleteNote === '' ? '' : `（${view.incompleteNote}）`}`;

  /**
   * 折叠态那一行：**按三段渲染，而不是一个字符串**（真实报障，2026-10-03）。
   *
   * ## 报障与根因
   *
   * 用户看到 `LobsterAI (有道) · 合计 …` —— 数字被截掉了。根因不是宽度不够，
   * 而是原先**整句**塞进一个 `overflow: hidden` 的 span：省略号从右往左吃，
   * 被吃掉的恰好是用户唯一想看的那个数（还剩多少），渠道名反而完整。
   *
   * ## 三段的让位顺序
   *
   * ```
   * [渠道名（先让位）] • [包名（更先让位）] [读数（最后才动）]
   * ```
   *
   * 由 CSS 的 flex 权重决定（见 jet-hub-styles.js 的 .dim-jh-badgeName /
   * .dim-jh-badgeDetail 的 flex-shrink 注释）：空间不足时**先**截渠道名，
   * 再次截包名，**数字最后**才出省略号。
   *
   * ⚠️ 分隔符单独成 span 且用 CSS margin 给间距，**不要**把间距写成
   * `' • '` 里的空格：flex 容器会丢弃 span 之间只含空白的文本节点，空格会消失
   * （实测：三段的 DOM textContent 拼出来是 `名字•读数`，没有空格）。
   * 带空格的那份整句仍由 `view.text` 提供给 title / aria-label。
   *
   * ⚠️ `key` 必须稳定：这里用固定的字符串键（同一组 span 每轮只换文本），
   * 否则每次读数到达都会重建 DOM 节点，胶囊会出现一次性闪烁。
   */
  const collapsed = React.createElement('span', { key: 'text', className: 'dim-jh-badgeText' }, [
    React.createElement('span', { key: 'name', className: 'dim-jh-badgeName' }, view.name),
    React.createElement('span', { key: 'sep', className: 'dim-jh-badgeSep' }, '•'),
    // 空串时**不渲染**该节点：留一个空 span 会白吃一个 5px 的 gap
    //（.dim-jh-badgeText 用的是 .dim-jh-badgeBtn 的 gap）。只有套餐模式有中段。
    view.detail === ''
      ? null
      : React.createElement('span', { key: 'detail', className: 'dim-jh-badgeDetail' }, view.detail),
    // ⚠️ 类名是 Reading 而**不是** Value：.dim-jh-badgeValue 已被弹窗里的读数占用
    //（那条规则带 font-weight:600，且排在样式表更后面 —— 同名会让胶囊里的数字
    // 被静默加粗、并拿到 flex:none 而无法收缩）。
    /**
     * ★★ **胶囊读数：可用 / 总**（用户 2026-11-18 要求）。
     *
     * 形态：`可用 1900积分/总 8500积分`
     *
     * ## 只在「锁定永久积分」时显示可用
     *
     * 未锁定时可用 == 总，显示「可用 8500/总 8500」纯属噪音
     * ⇒ 保持原样（只显示 `view.reading`）。
     *
     * ## ⚠️ 可用 = 短期 + 临期
     *
     * 不是「总 − 永久」（那会把长期也算进去）。详见 availableCreditsTotal 的注释。
     *
     * ## tooltip
     *
     * 用户要求两处都加说明 ⇒ 悬停给出公式与口径。
     * ⚠️ 胶囊的 `title` 已经用于「三段拼接」（读数→不完整说明→失败原因），
     *    故这里**不能覆盖**它 —— 而是把可用说明**插到最前面**再拼原有的。
     */
    availableReadingText === null
      ? React.createElement('span', { key: 'value', className: 'dim-jh-badgeReading' }, view.reading)
      : React.createElement('span', {
        key: 'value',
        className: 'dim-jh-badgeReading',
        title: [
          `可用 ${availableReadingText}积分 / 总 ${view.reading}`,
          '可用 = 短期 + 临期（锁定永久积分模式下只会消耗这两档）',
          '不含：永久、长期、已过期',
          '未锁定时可用即等于总计，故不单独显示',
        ].join('\n'),
      }, [
        React.createElement('span', { key: 'av', className: 'dim-jh-badgeAvail' },
          `可用 ${availableReadingText}积分`),
        React.createElement('span', { key: 'sl', className: 'dim-jh-badgeReadingSlash' }, '/'),
        React.createElement('span', { key: 'tot' }, view.reading),
      ]),
    /**
     * 「这个数字不完整」的标记（用户 2026-10-03 要求）。
     *
     * 合计少算了几个账号时，数字本身**看不出任何异常**，故必须有个可见标记 ——
     * 但它是**补语而不是读数**，故：
     * - 单独成 span，`flex: none`（与读数同级）：被省略号吃掉就等于没标；
     * - 排在读数**之后**：不干扰「先看数字」的阅读顺序；
     * - 不参与 `view.text`：那句话是 `title` / `aria-label` 用的纯读数。
     *
     * ⚠️ `aria-hidden` 是**故意**的：同一句话已经并进按钮的 `aria-label`，
     * 不隐藏会被读屏念两遍。鼠标用户的解释走 `title`。
     */
    view.incompleteNote === ''
      ? null
      : React.createElement('span', {
        key: 'incomplete',
        className: 'dim-jh-badgeWarn',
        title: view.incompleteNote,
        'aria-hidden': 'true',
      }, '⚠'),
    /**
     * ★ **位次**与**账号数**（2026-11-18 用户要求）。
     *
     * 形态：`TRAE (字节) • 39575.71积分 默认 · 共 7 帐号`
     *
     * - **位次段**：`rotationState.selectedPosition` 为 `null` ⇒ 显示「默认」；
     *   是数字 ⇒ 显示「位次 N」。
     * - **账号数段**：`view.accountCount`（= okCount + failedCount）
     *   ⇒ **读取失败不会让这个数变小**（否则用户会以为账号被删了）。
     *
     * ⚠️ 两段都 `flex: none` + 小一号字 + 降透明：它们是**补语**，
     *    空间不足时**先**牺牲中间的渠道名/读数（既有 flex 权重已经那样设计），
     *    不能让补语把读数挤掉。
     * ⚠️ 账号数为 0 时不渲染（「共 0 帐号」是噪音，弹窗里已有更明确的空态文案）。
     * ⚠️ `aria-hidden`：同样的信息已在 `title` 里，读屏念两遍是噪音。
     */
    rotationState === null || rotationState.selectedPosition === null
      ? React.createElement('span', {
        key: 'pos',
        className: 'dim-jh-badgeCount',
        title: '当前轮换起点：默认（不指定）',
        'aria-hidden': 'true',
      }, '默认')
      : React.createElement('span', {
        key: 'pos',
        className: 'dim-jh-badgeCount',
        /**
         * ★ **带账号名**（2026-11-24 用户选的「方案 B」）。
         *
         * 用户原话：「我想要子代理对话页面，达到跟主代理对话页面一样的效果，
         * 从页面就能看出这个对话是跟哪个帐号在进行的」
         *
         * ⇒ `位次 3 · 陈水广`（有名字时）／`位次 3`（取不到名字时）。
         *
         * ⚠️ 名字来自服务端 `selectedAccountName`（那里才跑
         * `enrichAccountIdentity()` 补全链路），客户端**不自己 find**
         * —— 本仓红线：同一语义两处实现必然漂移。
         *
         * ⚠️ 取不到名字时**只显示位次**（与改动前逐字相同），不显示
         * 「位次 3 · 未知」之类的噪音。
         */
        title: rotationState.selectedAccountName === null || rotationState.selectedAccountName === undefined
          ? `当前轮换起点：位次 ${rotationState.selectedPosition}`
          : `当前轮换起点：位次 ${rotationState.selectedPosition} · ${rotationState.selectedAccountName}`,
        'aria-hidden': 'true',
      }, rotationState.selectedAccountName === null || rotationState.selectedAccountName === undefined
        ? `位次 ${rotationState.selectedPosition}`
        : `位次 ${rotationState.selectedPosition} · ${rotationState.selectedAccountName}`),
    view.accountCount > 0
      ? React.createElement('span', {
        key: 'cnt',
        className: 'dim-jh-badgeCount',
        title: `该渠道账号池共 ${view.accountCount} 个账号`,
        'aria-hidden': 'true',
      }, `· 共 ${view.accountCount} 帐号`)
      : null,
  ]);

  /**
   * ★★★ **模型 + 思考强度 pill**（2026-11-24 用户需求，方案 2）。
   *
   * ## 为什么放在胶囊**外侧右边**而不是胶囊内
   *
   * 用户 2026-11-24 明确否掉了「塞进胶囊」的四个方案：
   *
   * > 「你的方案里面都太乱了，能不能依照主代理页面一样，这样做一个？」
   *
   * 主代理页面的布局是：**胶囊在左、模型在右**（宿主自己渲染）。
   * ⇒ 子代理页面照抄这个相对位置，视觉一致、且胶囊本体**一个字符都不改**。
   *
   * ## ⚠️ 视觉必须模仿宿主（用户逐字要求）
   *
   * > 「要注意到思考强度字体是比模型名要暗一点的，要模仿到位，然后是没有下拉的」
   *
   * | 元素 | 颜色 | 依据 |
   * |---|---|---|
   * | 模型名 | `label-primary`（亮）| 宿主主色 |
   * | 思考强度 | `label-tertiary`（**更暗**）| 用户明确要求 |
   * | 下拉箭头 | **不画** | 用户明确要求「没有下拉」——它不是可点的 |
   *
   * ## ⚠️ 只在**子代理**页面渲染
   *
   * 主代理页由宿主渲染模型选择器，本插件再画一个会**重复两个**。
   * 判据用 `rotationState.selectedAccountName !== null` —— 那个字段
   * **只在子代理会话下发**（见 `account.getRotation` 的 `isSubagentSessionForBadge`），
   * 不另写一套判据（本仓红线：同一语义不得两套）。
   *
   * ⚠️ `modelInfo === null`（快照未就绪）⇒ 整块不渲染。
   */
  const isSubagentBadge = rotationState !== null && rotationState.selectedAccountName !== null
  const modelPill = isSubagentBadge && modelInfo !== null
    ? React.createElement('span', {
      key: 'model',
      className: 'dim-jh-badgeModelPill',
      title: modelInfo.effort === null
        ? `子代理当前模型：${modelInfo.model}`
        : `子代理当前模型：${modelInfo.model}（思考强度 ${modelInfo.effort}）`,
      'aria-hidden': 'true',
    }, [
      React.createElement(
        'span',
        { key: 'm', className: 'dim-jh-badgeModelName' },
        /**
         * ⚠️ **优先用服务端下发的 `modelName`**（与档次窗口下拉框同源）；
         * 取不到才回落 id —— 至少有信息，不空白。
         */
        rotationState?.modelName ?? modelInfo.model,
      ),
      modelInfo.effort === null
        ? null
        : React.createElement('span', { key: 'e', className: 'dim-jh-badgeModelEffort' }, modelInfo.effort),
    ])
    : null

  return React.createElement('div', { className: 'dim-jh-badge', ref: root }, [
    React.createElement('button', {
      key: 'btn',
      type: 'button',
      className: 'dim-jh-badgeBtn',
      'aria-expanded': open,
      'aria-label': ariaLabel,
      title,
      onClick: () => setOpen((was) => !was),
    }, [
      React.createElement('span', { key: 'dot', className: 'dim-jh-badgeDot', 'data-tone': tone }),
      collapsed,
    ]),
    open ? renderPopover() : null,
    modelPill,
  ]);

  /**
   * 弹窗内容。
   *
   * ## 布局取舍（用户 2026-10-02：「小巧、美观，但信息不能缺失」）
   *
   * 全部信息都在，但把**行数**压到最少：
   * - 头部一行：色调圆点 + 渠道名 + 更新时间（含「缓存」标记）+ 图标刷新按钮；
   * - 偏好做成分段控件（三个标签自带含义，故不再单占一行写「显示偏好」）；
   * - 节标题右侧直接带合计（省掉「合计…」那一行）；
   * - 每个账号一行：名字左、数值右，分桶/资源包说明作为**灰色小字**跟在后面
   *   （存在时才换到第二行，不存在就是单行）；
   * - 窗口两行：`名称 … 重置倒计时` / `进度条 + 百分比`；
   * - 两个签到按钮并排一行，结果摘要与「需要你操作」的提示在下方。
   */
  function renderPopover() {
    // `formatUpdatedAt` 对缺失时刻返回空串（不显示 1970），故这里也要处理空值。
    const stamp = snapshot === null ? '' : formatUpdatedAt(value?.generatedAt ?? snapshot.at);
    const children = [
      React.createElement('div', { key: 'head', className: 'dim-jh-badgeHead' }, [
        React.createElement('span', { key: 'dot', className: 'dim-jh-badgeDot', 'data-tone': tone }),
        React.createElement('span', { key: 'title', className: 'dim-jh-badgeTitle' }, label),
        /**
         * ★ **页签切换器**（用户 2026-11-18 指定的位置：标题右侧、自动按钮左侧）。
         *
         * ⚠️ 位置在「标题」与「时间戳」之间：时间戳是**右对齐推送**的（`margin-left: auto`
         * 由 CSS 的 `.dim-jh-badgeAt` 承担），故页签紧跟标题即可，无需额外定位。
         */
        renderTabs(),
        React.createElement('span', { key: 'at', className: 'dim-jh-badgeAt' },
          snapshot === null
            ? '读取中…'
            : `${stamp === '' ? '已读取' : stamp}${value?.cached === true ? ' · 缓存' : ''}`),
        React.createElement('button', {
          key: 'auto',
          type: 'button',
          className: 'dim-jh-badgeAuto',
          'data-state': autoState,
          'data-running': auto?.running === true,
          'aria-pressed': auto?.enabled === true,
          title: autoTitle,
          'aria-label': autoTitle,
          onClick: () => { void onToggleAutoCheckin(); },
        }, auto?.running === true
          ? '…'
          : React.createElement('span', { className: 'dim-jh-badgeAutoDot' })),
        React.createElement('button', {
          key: 'refresh',
          type: 'button',
          className: 'dim-jh-badgeRefresh',
          disabled: busy,
          title: '刷新（绕过宿主缓存）',
          'aria-label': '刷新用量',
          onClick: () => read.current(),
        }, busy ? '…' : '↻'),
      ]),
      // 开关写入失败时单独一行说明：它属于设置写入，混进偏好那行会让人以为
      // 是「显示偏好」没保存。
      autoError === ''
        ? null
        : React.createElement('div', { key: 'autoErr', className: 'dim-jh-badgeFail', role: 'alert' }, autoError),
      /**
       * ★ **工具行：轮换起点 + 三个显示偏好页签，同一行**（2026-11-18 用户要求）。
       *
       * 原形态是两行：页签一行（27px）+ 轮换一行（38px + 7px 边距）= **72px**。
       * 合并后 **33px**，省 39px —— 这是「默认显示 15 个账号」能落地的另一半前提。
       *
       * ⚠️⚠️ **2026-11-18 起本行属于「积分」页，不再是弹窗公共区**（用户明确：
       *     「这个归于积分页，不是共同页」）。
       *     「轮换起点」与「显示偏好」都只影响**积分怎么显示/从哪个号开始烧**，
       *     与签到毫无关系 ⇒ 放在签到页是噪音。
       *     ⇒ 已移入 {@link renderTabContent} 的 credits 分支。
       *
       * ## 布局（原公共区形态，现仅在积分页生效）
       *
       * - 轮换的黄框 `flex: 1 1 auto` ⇒ 吃掉中间所有空间，**下拉框跟着变宽**
       *   （实测约 165px，原 ~88px ⇒ 「位次 23」不再被截断）
       * - 三个页签 `flex: 0 0 auto` ⇒ **贴最右**
       * - ⚠️ **样式仍然完全分开**：黄框只包轮换起点，页签是独立的灰框分段控件
       *   （用户原话：「不要被包进去轮换起点的样式里面，分开」）
       *
       * ⚠️ 为什么轮换在左、页签在右：轮换起点是**每次会话都可能改**的选项，
       *    且带黄色警示条；页签是一次性偏好。更常动的放左侧符合扫视习惯。
       *
       * ⚠️ 窄屏（< 720px）由 CSS 的 `flex-wrap: wrap` 回退两行 —— 不隐藏任何功能。
       */
    ];

    // 首屏：读数未到 / 首次就失败 —— 说明白，但**不**渲染会说出
    // 「该渠道还没有账号」的明细区（用户报障：那是把「还没读到」说成「没有账号」）。
    if (snapshot === null) {
      // ⚠️ 失败时把**原因**摆出来：最常见的一种（宿主未重启）有确定解法，
      // 只说「可点 ↻ 重试」会让用户反复点一个不可能成功的按钮。
      children.push(React.createElement('div', {
        key: 'placeholder',
        className: failed ? 'dim-jh-badgeFail' : 'dim-jh-badgeNote',
        role: failed ? 'alert' : undefined,
      }, failed
        ? (readError === ''
          ? '用量不可用，可点右上角 ↻ 重试'
          : `${readError}（可点右上角 ↻ 重试）`)
        : '正在读取用量…（首次要逐账号查询，可能要几秒）'));
      // 签到不依赖本渠道的读数，故首屏也放出来（用户可能就是想先签到）。
      children.push(renderTabContent());
      return wrapPopover(children);
    }

    /**
     * ⚠️⚠️ **不要再在这里 push `renderSubscription()`**（真实缺陷，2026-11-18 截图报障）。
     *
     * 拆分页签时我在公共区留了一次、又在 `renderTabContent` 的 credits 分支里
     * 留了一次 ⇒ 订阅区**渲染两遍**（用户截图：红框里一次、下面又一次）。
     *
     * 订阅数据与「积分」页是同一份东西（都是本渠道的余额口径），
     * 故它只应在 credits 分支里渲染一次 —— 见 `renderTabContent`。
     */
    children.push(renderTabContent());
    return wrapPopover(children);
  }

  /**
   * ★★ **按当前页签渲染内容**（用户 2026-11-18 要求把弹窗拆成两个标签页）。
   *
   * | 页签 | 内容 | 说明 |
   * |---|---|---|
   * | `credits`（默认）| 订阅 + 积分明细 | 用户打开弹窗的主要目的是看余额 |
   * | `claim` | 签到按钮 + 汇总 + 逐渠道结果 | 原先堆在积分页底部，读不全 |
   *
   * ## ⚠️ 切页签**不得重置**其它状态
   *
   * `creditsExpanded`（展开其余 N 个）、`rotationState`、签到进度等都是
   * 组件级别的 state，切换页签只是换渲染分支 ⇒ 它们自然保留。
   * 唯一被重置的是「页签本身」，这是刻意的（见 `useState('credits')` 注释）。
   *
   * ## ⚠️ 页面为空时的兜底
   *
   * 首屏（`snapshot === null`）也走这里：此时积分区只有「正在读取…」占位，
   * 而签到不依赖读数 ⇒ 上一版刻意在首屏也渲染签到。现在拆了页签，
   * 首屏若停在「签到」页也必须能签到 ⇒ 两个分支都保留各自内容。
   */
  function renderTabContent() {
    if (activeTab === 'claim') {
      /**
       * ⚠️ 签到页：把**积分页实测高度**作为最小高度 ⇒ 切页签时弹窗不变矮。
       *
       * `minHeight` 用内联样式而不是样式表：它是**运行期测量值**
       * （依赖账号数量、展开状态、字体渲染），没法写成静态 CSS。
       */
      const minH = creditsPaneHeightRef.current;
      return React.createElement('div', {
        key: 'tabClaim',
        className: 'dim-jh-badgeTabPanel',
        role: 'tabpanel',
        ...(minH > 0 ? { style: { minHeight: `${minH}px` } } : {}),
      }, [renderClaim()]);
    }
    return React.createElement('div', {
      key: 'tabCredits',
      className: 'dim-jh-badgeTabPanel',
      role: 'tabpanel',
      /**
       * 这个 ref 供 {@link creditsPaneHeightRef} 的测量 effect 读取
       * （见该 ref 的注释：记录积分页高度，供签到页撑高用）。
       */
      ref: creditsPanelRef,
    }, [
      /**
       * ★ **工具行属于「积分」页**（用户 2026-11-18 明确：「这个归于积分页，不是共同页」）。
       *
       * 轮换起点 + 显示偏好只影响**积分怎么显示 / 从哪个号开始烧**，与签到无关，
       * 放在签到页是噪音 ⇒ 仅在 credits 分支渲染。
       */
      renderToolbar(),
      snapshot === null ? null : renderSubscription(),
      snapshot === null ? null : renderCredits(),
      renderCreditsFoot(),
    ].filter(Boolean));
  }

  /**
   * ★★ **页签切换器**（用户 2026-11-18：拆成「积分 / 签到」两页）。
   *
   * ## 视觉：以「分段式」为主 + 「下划线」标选中
   *
   * 用户明确要求「C 为主，加上 B 的下划线」：
   * - **C 的部分**：外层一个圆角边框包住两个页签，中间一道细分隔线
   * - **B 的部分**：选中项底部加一条品牌色下划线
   *
   * ```
   * ┌────────┬────────┐
   * │  积分  │  签到  │
   * │ ────── │        │   ← 选中项的下划线
   * └────────┴────────┘
   * ```
   *
   * ## 为什么放头部（红框位置）
   *
   * 用户指定的位置：标题右侧、「自动签到」按钮左侧。实测那里有 411px 可用，
   * 页签只需约 95px ⇒ 不需要挤压任何现有元素。
   *
   * ## 可访问性
   *
   * `role="tablist"` + 每个按钮 `role="tab"` + `aria-selected`；
   * 键盘 `←`/`→` 切换（符合 WAI-ARIA Tabs 模式）。
   * ⚠️ 面板的 `role="tabpanel"` 在 {@link renderTabContent} 里加。
   */
  function renderTabs() {
    const TABS = [
      ['credits', '积分'],
      ['claim', '签到'],
    ];
    const move = (delta) => {
      const idx = TABS.findIndex(([key]) => key === activeTab);
      const next = TABS[(idx + delta + TABS.length) % TABS.length][0];
      setActiveTab(next);
    };
    return React.createElement('div', {
      key: 'tabs',
      className: 'dim-jh-badgeTabs',
      role: 'tablist',
      'aria-label': '用量弹窗页面',
      onKeyDown: (event) => {
        // ⚠️ 只在页签容器内响应左右键，不影响页面其它键盘行为
        if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1); }
        if (event.key === 'ArrowRight') { event.preventDefault(); move(1); }
      },
    }, TABS.map(([key, label]) => React.createElement('button', {
      key,
      type: 'button',
      className: 'dim-jh-badgeTab',
      role: 'tab',
      'aria-selected': activeTab === key,
      // ⚠️ 不用 tabIndex=-1 的漫游焦点：本控件只有两项，
      //    保持都可 Tab 到更符合直觉（WAI-ARIA 允许两种实现）。
      onClick: () => setActiveTab(key),
    }, label)));
  }

  /**
   * 把浮层内容包成 DOM，并按视口宽窄决定**挂在哪棵树上**。
   *
   * | 视口 | 锚定方式 | 挂载点 | 理由 |
   * |---|---|---|---|
   * | 宽屏 | 内联 `absolute; right:0`，锚在徽标上 | 徽标子树内（原样） | 已知工作正常，不引入坐标计算 |
   * | 窄屏 | 内联 `fixed` + 视口四边 | **portal 到 `document.body`** | 见 {@link NARROW_BREAKPOINT_PX} 的长注释：旧内核会把祖先的 `container-type` 当 layout containment ⇒ 子树内的 `fixed` 会相对 composer 定位 |
   *
   * ⚠️ **portal 必须带 `key`**：React 的 portal 是一个合法的 child，但在
   * 数组里与普通元素混排时要能稳定 reconcile，否则开关浮层会重建 DOM 树。
   *
   * ⚠️ **`document.body` 不存在时回退子树内渲染**：客户端模块在 SSR /
   * 预渲染阶段可能拿到 `undefined`，直接 `createPortal(node, undefined)` 会抛。
   * 回退是安全的 —— 那种环境没有真实布局，视口锚定无从谈起。
   *
   * ⚠️⚠️ **portal 后必须把 composer 高度显式补到浮层自己身上**
   * （见 {@link readComposerHeightPx}）：宿主的 `--dsh-composer-height` 写在
   * `seat.parentElement` 的内联 style 上，而浮层挂到 body 后**不再继承**它
   * ⇒ `var()` 只能落 fallback 152px，真实 composer 更高时浮层会压住输入区。
   * 故这里把实测值写成浮层的内联自定义属性（内联变量优先于继承值，
   * 两种渲染路径都正确）。
   */
  function wrapPopover(children) {
    const narrow = isNarrowViewport();
    if (!narrow) {
      return React.createElement('div', {
        className: 'dim-jh-badgePop',
        style: POPOVER_ANCHOR_STYLE,
        ref: popRef,
      }, children);
    }
    // 窄屏：先把宿主 composer 高度读到浮层自己身上，再 portal。
    const composerHeight = readComposerHeightPx(root.current);
    const style = {
      ...NARROW_POPOVER_STYLE,
      // ⚠️ React 的内联样式对自定义属性（`--x`）是原样下发的，故这里可以
      // 直接用 CSS 变量名作 key。
      '--dsh-composer-height': `${composerHeight}px`,
    };
    const node = React.createElement('div', {
      className: 'dim-jh-badgePop',
      style,
      ref: popRef,
    }, children);
    if (typeof document === 'undefined' || document.body === null || document.body === undefined) return node;
    return createPortal(node, document.body, 'jet-hub-badge-pop');
  }

  /**
   * 「轮换起点」的读取（打开面板 / 换渠道 / 换会话时各一次）。
   *
   * ## ⚠️⚠️ 为什么是 `function` 声明而不是 `const` + `useCallback`
   *
   * **真实缺陷（2026-11-11 真机，排查四轮才定位）**：本组件在 **L1240** 就有
   * 组件级 `return`（折叠态直接返回胶囊），而本函数的位置在 **L1398** ——
   * 即 `return` **之后**。
   *
   * - `function` 声明会**提升**，放在 `return` 之后仍可被调用
   *   （上游的 `renderPopover` / `wrapPopover` 正是这么写的）；
   * - `const` **不提升**，那一行**永远不会执行**。
   *
   * 症状极具误导性：界面一直停在「读取中」，**console 一条日志都没有**，
   * 而所有静态检查（RPC 位置 / props 注入 / 依赖数组）全部正常。
   *
   * ⇒ 改用 `function` 声明。它也不再需要 `useCallback`（本来只是为了稳定身份，
   *   而 effect 现在直接调用 `loadRotation()`，不经过 ref）。
   *
   * ⚠️ 三条不请求的情形（无一可省）：
   * 1. **`sessionId` 为空** —— 宿主没给会话 id 时本功能不可能生效（选号层按它查），
   *    渲染一个「选了没用」的下拉框比不渲染更糟；
   * 2. **不支持该渠道** —— `supportsRotation` 白名单之外（loomy / zcode / aggregate）；
   * 3. **`readRotation` 未注入** —— 宿主跑的是旧代码（客户端新、宿主旧）。
   */
  async function loadRotation() {
    /**
     * ★ **先读「严格手动顺序」**（2026-11-18）。
     *
     * ⚠️ 必须放在 `supportsRotation` 早退**之前**：该开关只影响**列表排序**，
     *    而 loomy / zcode / aggregate 这些「无轮换起点概念」的渠道同样要排序
     *    ⇒ 放在早退之后就会漏掉它们。
     * ⚠️ 任何异常都吞掉并按 false 处理 —— 次要状态不该阻断弹窗。
     */
    if (typeof readStrictManualOrder === 'function') {
      try {
        setStrictManualOrder((await readStrictManualOrder(provider)) === true);
      } catch {
        setStrictManualOrder(false);
      }
    }
    if (!supportsRotation(provider)) return;
    // ⚠️ 三条早退都必须**留下可见原因**（否则用户与我都在猜，见 renderRotation 的注释）。
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      setRotationState(null);
      setRotationError('本会话未拿到会话标识');
      return;
    }
    if (typeof readRotation !== 'function') {
      setRotationState(null);
      setRotationError('宿主未提供该接口（插件版本不匹配）');
      return;
    }
    try {
      // ⚠️ 传 `modelId`：服务端用它判「逐模型限流」（与 `candidateAccounts` 同判据）。
      //    面板打开时可能还没选模型 ⇒ 传 `undefined`，此时该判据不生效（不倒向不可用）。
      //
      // ⚠️⚠️ `props.resolveDirectory` 是**惰性取值函数**（见它在上层组件的长注释：
      //     真机事故 2026-10-02，在槽位 inject 期直接求值会让整个输入区渲染中断）。
      //     这里在 **effect 内**调用它，失败被本函数自己的 try/catch 兜住，
      //     影响面收敛到「拿不到 modelId」⇒ 只是限流判据不生效。
      let currentModel;
      /** ★ 同时捕获模型与强度（供胶囊右侧的模型 pill 用）。 */
      let capturedModelInfo = null;
      try {
        const directory = typeof props.resolveDirectory === 'function' ? props.resolveDirectory() : undefined;
        const current = directory?.store?.getSnapshot?.()?.current;
        currentModel = typeof current?.model === 'string' ? current.model : undefined;
        /**
         * ⚠️ `reasoningEffort` **可选**（模型不支持思考时宿主不声明）
         * ⇒ 用 `null` 表示「没有强度」，渲染时据此隐藏那一段。
         */
        if (typeof current?.model === 'string' && current.model.length > 0) {
          capturedModelInfo = {
            model: current.model,
            effort: typeof current?.reasoningEffort === 'string' && current.reasoningEffort.length > 0
              ? current.reasoningEffort
              : null,
          };
        }
      } catch {
        currentModel = undefined;
      }
      setModelInfo(capturedModelInfo);
      /**
       * ⚠️ **超时兜底（诊断用，且应长期保留）**：
       *
       * 用户 2026-11-11 二次报障「一直停在读取中」⇒ RPC 的 Promise **从未 settle**。
       * 没有超时的话，界面会永远卡住且**零信息**（`await` 挂着不抛也不返回）。
       * ⇒ 8 秒未返回就当成失败，把「超时」显示出来。
       *
       * ⚠️ 这里的 `Promise.race` 不会取消底层请求（没有 AbortSignal 通路），
       * 只是为了**不让 UI 无限等待**；迟到的结果被丢弃（`loadRotation` 下次会重取）。
       */
      const res = await Promise.race([
        readRotation(provider, sessionId, currentModel),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('RPC 超时（8s 未返回）')), 8000);
        }),
      ]);
      const value = res?.value ?? res;
      setRotationState({
        selected: typeof value?.selected === 'string' ? value.selected : null,
        // ⚠️ 位次才是下拉框的 value（用户 2026-11-10 要求「跟随位次」）
        selectedPosition: typeof value?.selectedPosition === 'number' ? value.selectedPosition : null,
        /**
         * ★ **选中账号的显示名**（2026-11-24 方案 B）。
         *
         * 服务端只在「取得到名字」时下发；`null` = 取不到 ⇒ 胶囊只显示位次。
         * ⚠️ 用 `null` 而不是 `undefined` 作内部表示：`undefined` 会与
         * 「本次 RPC 还没返回」混淆，而胶囊的渲染判据需要区分这两者
         *（虽然当前两者渲染相同，但将来加 loading 态时不能混）。
         */
        selectedAccountName: typeof value?.selectedAccountName === 'string' && value.selectedAccountName.length > 0
          ? value.selectedAccountName
          : null,
        /**
         * ★★★ **当前模型的显示名**（2026-11-24 用户要求）。
         *
         * ## 用户原话
         *
         * > 「模型名字要跟主代理的模型列表一模一样，
         * >   也就是跟档次窗口模型下拉框的一模一样呀」
         *
         * 服务端 `account.getRotation` 用**同一个取数路径**（`ctx.llm.listModels`）
         * 取到 `m.name`，与档次窗口下拉框**逐字同源**。
         *
         * ⚠️ `null` = 服务端没给（目录里没这个模型 / 目录未就绪）
         *   ⇒ 胶囊**回落显示 id**（至少有信息，不空白）。
         */
        modelName: typeof value?.modelName === 'string' && value.modelName.length > 0
          ? value.modelName
          : null,
        stale: value?.stale === true,
        locked: value?.locked === true,
        /**
         * ★ **起点选定时的档位快照**（S6，2026-11-20）。
         *
         * `null` = 没有快照（老数据 / 未设置）⇒ 轮换仍走 S5（起点绝对第一）。
         * 客户端用它做两件事：
         * 1. 传给 `badgeView` 的 `tierAtSelection`，让**弹窗顺序**与真实选号同构；
         * 2. 判断是否要提示「重选一次起点以启用新规则」。
         */
        tierAtSelection: typeof value?.tierAtSelection === 'string' ? value.tierAtSelection : null,
        accounts: Array.isArray(value?.accounts) ? value.accounts : [],
      });
      setRotationError('');
    } catch (error) {
      setRotationState(null);
      setRotationError(describeBadgeError(error, '轮换起点读取失败'));
    }
  }

  /**
   * 「轮换起点」的写入；`accountId === ''` = 恢复默认。
   *
   * ⚠️ 不做乐观更新：失败要把界面**退回去**，否则用户以为选好了、实际没生效
   * （本仓反复出现的「显示与行为分叉」缺陷形态）。
   */
  /**
   * 写入「轮换起点」。
   *
   * ⚠️ 参数是**位次**（字符串，来自 `<select>` 的 value），不是 accountId ——
   *    用户 2026-11-10 要求「跟随位次」（选「位次 1」后拖拽，回来仍是位次 1）。
   * ⚠️ `''` = 恢复默认 ⇒ 传 `null`。
   */
  /**
   * ★ **算出某个账号此刻的积分档位**（S6，2026-11-20）。
   *
   * 用户选起点时，把这个快照一起写进去 —— 之后服务端靠它判断
   * 「起点那一档是否已烧完」。
   *
   * ## ⚠️ 为什么在客户端算
   *
   * 服务端 `AccountPool` **没有余额读数**（余额是每笔请求现查的、60s 缓存），
   * 而面板此刻手上正好有 `credits`（`credits.balances` 的结果）。
   * 让服务端为了一个下拉框选择去打一轮上游不划算（同 `account.getRotation`
   * 「序号只是展示、不为它触网」的既有取向）。
   *
   * ⚠️ 判据必须与后端 `buddyBalanceTier` **同源**：
   * 用 `splitCreditsByExpiry` + `backendOrderTier(split, true)`（恒解锁口径），
   * 与 `tierOfGroup` 完全同一条链路 —— 不要自己写「临期>0 就临期」的简化判据
   *（那会漏掉「expiring 母量」的语义，正是本次 bug 的根源）。
   *
   * @returns `'imminent' | 'expiring' | 'permanent' | undefined`
   *   `undefined` = 读不到余额 ⇒ 不传档位（服务端回落 S5，保守）。
   */
  function tierAtSelectionOf(accountId) {
    /**
     * ⚠️ **数据源必须是 `value`（`snapshot?.value`），不是 `creditRows`** ——
     * 后者是 `renderCredits` 的局部变量，本函数（`onPickRotation` 那条腿）
     * 取不到，写了就是 TS2304 + 运行时 ReferenceError（真实踩过：
     * `credits-capabilities.spec.ts` 的「未声明变量」静态检查当场红）。
     *
     * `value.accounts` 每条是 `{ accountId, balance, ... }`，形状与
     * `creditRows` 同源（都来自 `usage.badge`），故判据可以完全复用。
     */
    const row = (Array.isArray(value?.accounts) ? value.accounts : [])
      .find((r) => r?.accountId === accountId || r?.id === accountId);
    const packages = row?.balance?.packages;
    /**
     * ★ 2026-11-27：档位计算改走 `credit-floor-pure.js` 的 `startTierOf`。
     *
     * ⚠️⚠️ **这里曾是一个真实崩溃点**（我搬走 `backendOrderTier` /
     * `splitCreditsByExpiry` / `CREDIT_ORDER_TIER` 的 import 时漏改了本函数）：
     *
     * `credits-capabilities.spec.ts` 的静态检查当场抓到
     * `TS2304: Cannot find name 'splitCreditsByExpiry'` ×5 ——
     * 那些会在**桌面版运行时抛 `ReferenceError` 并崩掉整个设置页**。
     *
     * ⇒ 凡「搬走一个 import」都必须全仓搜该符号的**所有**使用点。
     */
    const tier = startTierOf(packages, value ?? {}, true, Date.now());
    if (tier === null) return undefined;
    if (tier === CREDIT_ORDER_TIER.imminent) return 'imminent';
    if (tier === CREDIT_ORDER_TIER.expiring) return 'expiring';
    if (tier === CREDIT_ORDER_TIER.permanent) return 'permanent';
    return undefined;
  }

  async function onPickRotation(positionText) {
    if (typeof writeRotation !== 'function') return;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    setRotationBusy(true);
    setRotationError('');
    try {
      const position = positionText === '' ? null : Number(positionText);
      /**
       * ★ **带上"选定那一刻的档位"**（S6）。
       *
       * ⚠️ 用**位次**从下拉框的账号列表里查出 accountId，再查余额档位 ——
       *    不能用 `creditRows` 的下标（那是策略序，与下拉框的池序不同）。
       * ⚠️ 恢复默认（`position === null`）时不传档位（服务端会删键）。
       */
      const pickedAccount = position === null
        ? undefined
        : (rotationState?.accounts ?? []).find((a) => a?.position === position);
      const tierAtSelection = pickedAccount === undefined
        ? undefined
        : tierAtSelectionOf(pickedAccount.id);
      await writeRotation(provider, sessionId, position, tierAtSelection);
      await loadRotation();
    } catch (error) {
      setRotationError(describeBadgeError(error, '轮换起点保存失败'));
      await loadRotation();
    } finally {
      setRotationBusy(false);
    }
  }
  /**
   * 给一个账号判「能否作为轮换起点」与原因。
   *
   * ## ⚠️ 判据的来源划分（必须清楚，否则会与选号层漂移）
   *
   * | 判据 | 谁判 | 为什么 |
   * |---|---|---|
   * | `enabled` / 封禁 / 逐模型限流 | **服务端**（`account.getRotation` 回 `enabled` / `policyBlocked` / `rateLimited`） | 它手上有 `modelId` 与池，判据与 `AccountPool.candidateAccounts` **同一份** |
   * | 锁定永久 + 无临时积分 | **客户端** | 需要余额读数；服务端不查（否则每次开面板都打一轮上游） |
   *
   * ⚠️ 第 2 条只在**有余额读数**时判：无余额概念的渠道（codearts / cline …）
   * 恒为可用。缺读数时**不倒向不可用**（宁可让用户选，也不误禁）。
   */
  function reasonOf(account) {
    // ⚠️ 这里**不再判 enabled === false**：ccount.getRotation 已只返回启用账号
    //    ⇒ 停用账号在 UI 上根本不出现，disabled 这个 reason 已成死代码（用户 2026-11-10 要求）。
    if (account.policyBlocked === true) return 'policy-blocked';
    if (account.rateLimited === true) return 'rate-limited';
    // 锁定永久积分 且 该号无临时积分 ⇒ 与 `buddyBalanceTier(..., {allowPermanent:false})`
    // 返回 `none` 等价（选号层会跳过它，故起点也必须跳过）。
    if (rotationState?.locked === true) {
      const expiring = expiringOf(account.id);
      /**
       * ⚠️ 只有**明确读到** `expiring === 0` 才判 —— 读不到（`undefined`）不倒向不可用。
       *
       * 而 `expiring` 是 `imminent + shortTerm` 的**派生和**（credit-expiry.js 里
       * 两个分支同加同减，守恒式锁死）⇒ 本判据的真实语义是「短临都没有」：
       *
       * | 短期 | 临期 | expiring | 判定 |
       * |---|---|---|---|
       * | 0 | 0 | 0 | **不可用**（锁定永久积分模式下没得用）|
       * | >0 | 0 | >0 | 可用 |
       * | 0 | >0 | >0 | 可用 |
       * | >0 | >0 | >0 | 可用 |
       *
       * ⚠️ 「只有长期」「只有永久」也落第一行 ⇒ 不可用。这是**设计意图**：
       *    「锁定永久积分」模式下长期/永久积分本来就不参与消费。
       */
      if (expiring === 0) return 'no-expiring';
    }
    return null;
  }

  /**
   * 从徽标读数里算某账号的「临期」余额（`undefined` = 读不到 / 无该概念）。
   *
   * ⚠️ **复用弹窗已经在渲染的同一份读数**（`value.accounts[].balance.packages`），
   * **不新增请求**。分桶用既有的 `splitCreditsByExpiry`（与弹窗那几行
   *「长期 / 临期」**同一份实现**）—— 自己再写一遍必然与选号层漂移。
   *
   * ⚠️ 读不到时返回 `undefined`，**不倒向「不可用」**：
   * 无余额概念的渠道（codearts / cline / token 计费）本来就恒可用。
   */
  function expiringOf(accountId) {
    const rows = value?.accounts;
    if (!Array.isArray(rows)) return undefined;
    const row = rows.find((r) => r?.accountId === accountId || r?.id === accountId);
    if (row === undefined) return undefined;
    const packages = row?.balance?.packages;
    if (!Array.isArray(packages)) return undefined;
    /**
     * ⚠️⚠️ **这里曾有三处错误，合起来必然抛 `TypeError`**（真实缺陷，2026-11-11 真机）：
     *
     * 用户开启「锁定永久积分」后打开弹窗，整枚徽标被错误边界接住：
     * `Cannot read properties of null (reading 'expiring')`。
     *
     * 1. **参数传错**：签名是 `splitCreditsByExpiry(packages, windowDays, now)`
     *    （第一参就是**包数组**），我却传了 `{ packages }` ⇒ 不是数组 ⇒ 返回 `null`；
     * 2. **漏传 `windowDays`**：`normalizeWindowDays(undefined)` 返回 `null`
     *    ⇒ **即使参数形态对了，仍然返回 `null`**（这条最隐蔽 —— 修了第 1 条
     *    还是会崩）。窗口天数必须用宿主导出的 `value.windowDays`，
     *    与 `renderCredits` 里那个 `windowDays` **同源**，不得自己写死 15；
     * 3. **判据漏判 `null`**：我写的是 `=== undefined`，挡不住 `null`
     *    ⇒ 下一行 `split.expiring` 抛。
     *
     * ## 为什么只在「锁定永久积分」时崩
     *
     * 本函数只在 `rotationState.locked === true` 时被调用（`reasonOf` 的
     * `no-expiring` 判据）⇒ 未锁定时这条路径**根本不执行**，所以前几轮测试没碰到。
     *
     * ⇒ 现在：传对参数 + 带上 `windowDays` + 用 `== null` 兜底。
     *
     * ## ★ 2026-11-27：计算搬到 `credit-floor-pure.js`
     *
     * 那个文件里的 `expiringUsableOf` 是**纯函数**（可被 vitest 直接测），
     * 而本文件 `import * as React` ⇒ 之前只能做源码正则守卫
     *（挡不住 `if (false)`）。**搬运不改变任何语义**，本处只保留「找 row」那一步。
     */
    return expiringUsableOf(packages, value ?? {}, undefined);
  }

  /** 不可用原因 → 选项后缀。⚠️ 必须短（下拉框宽度有限）。 */
  function reasonSuffix(reason) {
    switch (reason) {
      case 'policy-blocked': return '（账号受限）';
      case 'rate-limited': return '（本模型限流）';
      /**
       * ⚠️ 2026-11-18 语义澄清：「无临时积分」→ **「无短临积分」**。
       *
       * 判据是 `expiring === 0`，而 `expiring` 是 **`imminent + shortTerm` 的派生和**
       * （已逐场景验证：有短无临 ⇒ expiring>0；有临无短 ⇒ expiring>0）。
       * ⇒ 该码真正表达的是「**短期和临期都没有**」，旧文案「无临时积分」会让用户
       *    误以为「只要没有临期就算不可用」—— 而实际上「无短期」或「无临期」
       *    单独出现时账号完全可用（用户 2026-11-18 亲自指出这一点）。
       *
       * ⚠️ 因此**不需要**再拆出「无短期积分」「无临期积分」两个码：
       *    那两种情况下账号是可用的，不该标灰。
       */
      case 'no-expiring': return '（无短临积分）';
      default: return '';
    }
  }

  /**
   * 账号的显示文案（**下拉框选项与积分列表共用同一份**）。
   *
   * 格式：`位次 N · 昵称（后缀）`
   *
   * ## ⚠️ 「位次 N」不是「账号 N」
   *
   * 它表示「在**默认顺序**里的第 N 位」，**不是账号标识**：
   * 改轮换起点只影响**显示顺序**，位次永远按默认顺序算、不变。
   * （用户 2026-11-10 明确要求用「位次」，避免「编号指向哪个账号」的误解。）
   *
   * ## ⚠️ 两处必须用同一个函数
   *
   * 否则格式会漂移 —— 本仓反复记录过「同一语义两处实现」的缺陷。
   * 积分列表在 `renderCredits()` 里调它，下拉框在 `renderRotation()` 里调它。
   *
   * @param account - `rotationState.accounts` 的元素（含 `position` / `nickname`）
   * @param reason - 不可用原因码；`null` = 可用
   */
  function accountOptionLabel(account, reason) {
    return `位次 ${account.position} · ${account.nickname}${reason === null ? '' : reasonSuffix(reason)}`;
  }

  /**
   * ★ 账号行的**显示名分解**（位次 + 名字，供列表与下拉框共用同一套取值）。
   *
   * ⚠️ 2026-11-18 改：位次与账号名**不再各成定宽列**（用户：「按照轮换起点
   *    下拉框的风格来吧……位次数字直接在位次后面，不需要右对齐，与帐号名之间有
   *    点号分隔，有空格，不那么紧凑」）。
   * ⇒ 两者拼成一段连续文本 `位次 N · 名字`，与下拉框逐字一致。
   *
   * ⚠️ 但它仍返回**结构化**的 position/name 而不是直接拼好的字符串：
   *    列表要用 position 做 tooltip、判断是否为空；下拉框用 accountOptionLabel。
   *    两处都从本函数取值 ⇒ 不会漂移。
   *
   * | 段 | 内容 | 列宽 |
   * |---|---|---|
   * | 位次 | **纯数字**（如 7 / 19） | 固定 22px，**右对齐** |
   * | 账号名 | nickname + 可选后缀 | 固定 100px，左对齐 + 超长省略 |
   *
   * ## ⚠️ 为什么位次是纯数字、不再带「位次」二字
   *
   * 「位次 10」实测 34.7px，而纯数字 10 只要 11.7px —— 省 23px。
   * 480px 弹窗里这 23px 直接决定分档段会不会被截断。
   * 「位次」的语义不丢：该列的 title 写明「默认顺序里的第 N 位」。
   *
   * ## ⚠️ 为什么账号名里**不含**位次
   *
   * 两列要各自左对齐 ⇒ 必须是两个独立的盒（inline-block + 固定宽）。
   * 拼成一个字符串就没法只给其中一段定宽。
   *
   * ⚠️ 与 accountOptionLabel 必须**同源**（同一个 nickname / 后缀口径）：
   *    下拉框仍用那个函数（它是单行文本，不需要分列）。
   */
  function accountRowParts(account, reason) {
    return {
      position: String(account.position),
      name: `${account.nickname}${reason === null ? '' : reasonSuffix(reason)}`,
    };
  }

  /**
   * 「轮换起点」下拉框（用户 2026-11-10 需求）。
   *
   * ## 语义
   *
   * **只改轮换起点，不改任何选号策略**：档位判据、可用性过滤、失败换号全部照旧。
   *
   * ```
   * 策略顺序：A → B → C → D →（回到 A）
   * 选 C 后： C → D → A → B →（回到 C）
   * ```
   *
   * ## ⚠️ 为什么用 `disabled` 而不是「可选但弹 toast」
   *
   * 原生 `<select>` 的 `disabled` 项**点不动、不触发 `change`** ⇒ 拿不到「用户点了它」
   * 这个动作 ⇒ **技术上无法弹 toast**。故按用户决定：**禁用 + 后缀文字**说明原因。
   *
   * ## ⚠️ 编号必须**连续**（含不可用项）
   *
   * 跳号会让用户以为「账号 3 不存在」。且旋转起点是按**全部账号的策略位次**算的，
   * 与显示必须一致。
   */
  function renderRotation() {
    if (!supportsRotation(provider)) return null;
    /**
     * ⚠️⚠️ **本函数绝不能静默 return null**（真实缺陷，2026-11-10 用户报障
     * 「重启后没看到下拉框」）：
     *
     * 原来的实现有四条 `return null` 早退，其中三条会**什么都不显示** ⇒
     * 用户无法区分「功能不存在」「RPC 失败」「没有账号」这三种完全不同的原因，
     * 我也只能靠猜。本仓的既有纪律是「失败要说清原因」
     * （见 `readError` / `describeBadgeError` 那一套），这里必须同样处理。
     *
     * ⇒ 现在：**只有「该渠道确实不支持」才静默**；其余情形一律渲染一行，
     *    把「读到什么 / 缺什么」明说出来。
     */
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return React.createElement('div', { key: 'rotation', className: 'dim-jh-badgeRotation' }, [
        React.createElement('span', { key: 'l', className: 'dim-jh-badgeRotationLabel' }, '轮换起点'),
        React.createElement('span', { key: 'e', className: 'dim-jh-badgeNote' }, '本会话未拿到会话标识，暂不可用'),
      ]);
    }
    if (rotationError !== '') {
      return React.createElement('div', { key: 'rotation', className: 'dim-jh-badgeRotation' }, [
        React.createElement('span', { key: 'l', className: 'dim-jh-badgeRotationLabel' }, '轮换起点'),
        React.createElement('span', { key: 'e', className: 'dim-jh-badgeFail' }, rotationError),
      ]);
    }
    if (rotationState === null) {
      /**
       * 首帧 / 还没读到 —— 只写「读取中…」，**不带诊断信息**。
       *
       * ⚠️ 排查期这里曾显示过 `sid … / rr … / err …` 的诊断串，**已移除**：
       * 提 PR 前必须清掉，理由有两条：
       * 1. `sid` 会暴露**会话 id 的末 8 位**给任何看到弹窗的人（截图外泄风险）；
       * 2. 诊断串是给开发者看的，用户读不懂，且它的存在本身会让界面显得不专业。
       *
       * 失败原因由上面两个分支负责（`rotationError !== ''` 时会显示真实错误），
       * 故这里不需要再重复。
       */
      return React.createElement('div', { key: 'rotation', className: 'dim-jh-badgeRotation' }, [
        React.createElement('span', { key: 'l', className: 'dim-jh-badgeRotationLabel' }, '轮换起点'),
        React.createElement('span', { key: 'e', className: 'dim-jh-badgeRotationHint' }, '读取中…'),
      ]);
    }
    const accounts = rotationState.accounts;
    if (accounts.length === 0) {
      return React.createElement('div', { key: 'rotation', className: 'dim-jh-badgeRotation' }, [
        React.createElement('span', { key: 'l', className: 'dim-jh-badgeRotationLabel' }, '轮换起点'),
        React.createElement('span', { key: 'e', className: 'dim-jh-badgeNote' }, '该渠道还没有账号'),
      ]);
    }

    /**
     * ⚠️ **下拉框的 value 是「位次」**（用户 2026-11-10 要求「跟随位次」）。
     *
     * 语义：选「位次 1」后去管理界面拖拽，回来仍是「位次 1」= 新的第 1 个号。
     * 若用 accountId 则会跟着原号走（不是用户要的）。
     */
    const selected = rotationState.selectedPosition === null || rotationState.selectedPosition === undefined
      ? ''
      : String(rotationState.selectedPosition);
    const options = [
      React.createElement('option', { key: '__default__', value: '' }, '默认. 不指定，保持默认'),
      ...accounts.map((account) => {
        const reason = reasonOf(account);
        /**
         * ⚠️ **`value` 是位次（字符串化），不是 accountId**（用户 2026-11-10 要求）。
         *
         * 「跟随位次」的语义：用户选「位次 1」后去管理界面拖拽，回来仍是
         * 「位次 1」= 新的第 1 个号；若存 accountId 则会跟着原号走（不是用户要的）。
         *
         * ⚠️ `<select>` 的 value 只能是字符串 ⇒ 用 `String(position)`，
         *    读回时 `Number(...)` 还原（见 `onPickRotation`）。
         */
        const positionValue = String(account.position);
        return React.createElement('option', {
          key: account.id,
          value: positionValue,
          // ⚠️ 禁用项仍要能被 `select` 显示为当前值（若用户之前选过、而它现在不可用）
          //    ⇒ 只有「当前未选中它」时才禁用，否则选中值会显示成空白。
          disabled: reason !== null && positionValue !== selected,
          // ⚠️ 可用时挂 accountId（用户要求 id 只在 tooltip 里），
          //    不可用时挂原因（那个信息更有用）。
          title: reason === null ? account.id : ROTATION_REASON_TEXT[reason],
        }, accountOptionLabel(account, reason));
      }),
    ];
    // 选中的号当前不可用 ⇒ 起点会自动循环到下一个，必须告诉用户（否则他以为没生效）。
    //
    // ⚠️⚠️ 2026-11-13（PR #59 对抗审计 P2）：这里原先写
    //   `accounts.filter((a) => a.id === selected)`，而 `selected` 是**位次字符串**
    //   （`String(selectedPosition)`，如 "1"/"2"），`a.id` 是 accountId ⇒ **永不相等**
    //   ⇒ `currentReason` 恒 `null` ⇒ 下面那句「已自动从下一个开始」**永不渲染**
    //   （死代码；审计实测「把这段换成恒 null」与现状逐字节等价）。
    //   修法：按位次取数组里那一项（与 `account.getRotation` 的 `position = i + 1` 同口径）。
    const currentPosition = Number(selected);
    const currentAccount = Number.isInteger(currentPosition) && currentPosition >= 1
      ? accounts[currentPosition - 1]
      : undefined;
    const currentReason = currentAccount === undefined ? null : reasonOf(currentAccount);
    /**
     * 算某账号的**档位**（与弹窗列表排序、后端选号**同一套口径**）。
     *
     * ⚠️ 必须复用 `splitCreditsByExpiry` + `backendOrderTier`，不能自己写一套：
     *    「起点提示说的档位」与「列表排序用的档位」若分叉，用户会看到
     *    「提示说是短期，但列表把它排在永久里」这种无法解释的矛盾。
     * ⚠️ `windowDays`/`imminentDays` 在**本函数作用域**内不存在（它们在
     *    `renderCredits` 里）⇒ 这里从 `value` 现取，与那边同源。
     */
    const creditRowTierOf = (accountId) => {
      const row = (Array.isArray(value?.accounts) ? value.accounts : [])
        .find((r) => r?.accountId === accountId || r?.id === accountId);
      const packages = row?.balance?.packages;
      /**
       * ★ 2026-11-27：档位计算搬到 `credit-floor-pure.js` 的 `startTierOf`（**纯函数**）。
       *
       * 那里能写行为级用例；本文件 `import * as React` ⇒ 之前只能做源码正则守卫。
       * **搬运不改变任何语义**：`splitCreditsByExpiry` + `backendOrderTier` 逐字不变，
       * 只是入参从闭包捕获的 `value` 改成显式传入。
       */
      return startTierOf(packages, value ?? {}, value?.locked !== true, Date.now());
    };
    /**
     * ★★ **起点档位提示**（用户 2026-11-18 要求：「这种选择跟默认的不在同一个
     * 档次的下拉框时，需要有提示」）。
     *
     * S2 语义下起点会被**提升到最前**、先烧它自己那一档。若它不是临期档，
     * 「临期积分要排在它后面」这个后果必须让用户看见。
     *
     * ⚠️ 只在该账号**可用**时算档位：不可用账号已在下拉框禁用，
     *    此时渲染「起点是永久档」会与「该号不可用」自相矛盾。
     * ⚠️ 用**当前选中的位次**对应的账号（`currentAccount`），不是下拉框的
     *    第一个选项 —— 两者在「选了 N 但该号被封禁」时不同。
     */
    const startTier = currentAccount === undefined || currentReason !== null
      ? null
      : creditRowTierOf(currentAccount.id);
    const startHint = rotationStartHint(startTier);
    /**
     * ★★★ **S6 降档提示**（2026-11-20）。
     *
     * 为什么必须有：S6 之后起点是「两段式」的 —— 还持有那一档时排第一，
     * 那一档烧完就交回队列。用户看到的现象是「我的起点突然不排第一了」，
     * 若不解释会被当成 bug（本仓有用户把正确行为当缺陷报障的先例）。
     *
     * ⚠️ 2026-11-20 起**不再有「老数据」这一支**：用户要求「最彻底」——
     *    `sanitizePreferredRotation` 会丢弃一切没有档位快照的条目 ⇒
     *    缓存里只要有起点就必然有档位。故这里只需处理「降档 / 升档」两种。
     */
    const tierShiftHint = rotationTierShiftHint(rotationState.tierAtSelection, startTier);

    return React.createElement('div', { key: 'rotation', className: 'dim-jh-badgeRotation' }, [
      React.createElement('span', {
        key: 'l',
        className: 'dim-jh-badgeRotationLabel',
        // 完整说明挂在**标签**上：`<select>` 的 `title` 在下拉展开时浏览器不显示，
        // 而标签不参与下拉 ⇒ 随时可悬停。
        title: ROTATION_TIP_LABEL,
      }, '轮换起点'),
      /**
       * `ⓘ` 图标 —— 用户 2026-11-11 要求「加 tooltip 说明作用」。
       *
       * ⚠️ 为什么除了标签还要它：标签文字很短，鼠标要精准停在四个字上才出提示；
       * 图标是**独立可悬停目标**，且不参与 `<select>` 的下拉展开。
       * ⚠️ 刻意**不加 `onClick`** —— 点了没反应比没有图标更困惑（本仓记过这条）。
       * `role="img"` + `aria-label` 让读屏也能拿到说明。
       */
      React.createElement('span', {
        key: 'info',
        className: 'dim-jh-badgeRotationInfo',
        role: 'img',
        'aria-label': ROTATION_TIP_LABEL,
        title: ROTATION_TIP_LABEL,
      }, 'ⓘ'),
      React.createElement('select', {
        key: 'sel',
        className: 'dim-jh-badgeSelect',
        value: selected,
        disabled: rotationBusy === true,
        'aria-label': '轮换起点',
        title: ROTATION_TIP_SELECT,
        onChange: (event) => { void onPickRotation(event.target.value); },
      }, options),
      rotationState.stale
        ? React.createElement('span', { key: 'stale', className: 'dim-jh-badgeFail' }, '已失效，请重选')
        : null,
      currentReason === null || rotationState.stale
        ? null
        : React.createElement('div', { key: 'hint', className: 'dim-jh-badgeNote' },
          `账号当前不可用${reasonSuffix(currentReason)}，已自动从下一个开始`),
      /**
       * ★★ **起点档位提示**（S2 语义的配套说明）。
       *
       * 只在起点是**非临期档**且该号可用时渲染 —— 临期档不改变任何策略，无需提示。
       *
       * ⚠️⚠️ **有 `tierShiftHint` 时必须压制它**（2026-11-21 真实缺陷修复）。
       *
       * ## 缺陷（用户截图实测）
       *
       * 用户报障：「怎么有两行提示呢？」
       *
       * 两条提示**同时渲染**，而且**互相矛盾**：
       *
       * | 行 | 文案 | 含义 |
       * |---|---|---|
       * | 1 | 「起点是「短期」档：**先烧它的**短期积分」 | 先烧起点自己的 |
       * | 2 | 「已交回轮换队列：**先按档位轮流消耗其他账号**」 | 先烧别人的 |
       *
       * ⇒ 一句让先烧它、另一句让先烧别人，**直接冲突**。
       *
       * ## 根因
       *
       * 本段注释早就写着「与下面的降档提示**互斥渲染**（同时出现会自相矛盾）」
       * —— **注释写对了，代码没实现**：两处是**独立的 `=== null` 判断**，
       * 没有任何交叉条件。
       *
       * 触发条件（用户截图）：起点选定时的档位是「临期」，
       * 现在只剩「短期」⇒ 两个函数都返回非 null。
       *
       * ## 修法
       *
       * `tierShiftHint !== null` 时**不渲染** `startHint`。
       * 语义上这也是对的：降档后「起点是什么档」已无意义 ——
       * 起点已经**不再优先**了，此时唯一该说的是「它为什么不再优先」。
       *
       * ⚠️ 依赖 `tierShiftHint` 的声明顺序（它在下方 `=== null` 之前已求值）——
       *    两者都是**同步纯函数**，顺序无副作用。
       */
      startHint === null || tierShiftHint !== null
        ? null
        : React.createElement('div', {
          key: 'tierHint',
          className: 'dim-jh-badgeRotationTierHint',
        }, startHint),
      /**
       * ★ **S6 降档提示**：起点那一档烧完了 ⇒ 已交回队列。
       *
       * ⚠️ 与上面的「起点是 X 档」提示**互斥**（上面的条件已压制它）——
       * 后者讲选定时的影响，前者讲降档后的事实，同时出现会自相矛盾。
       *
       * ⚠️ **只显示一行**（2026-11-21 用户要求「不要两行，太占用空间」）：
       * 行内只保留三个关键事实（哪档用完 / 现剩哪档 / 已交回队列），
       * 完整规则移进 `title`（悬停可见）。
       */
      tierShiftHint === null
        ? null
        : React.createElement('div', {
          key: 'tierShiftHint',
          className: 'dim-jh-badgeRotationTierHint',
          // tooltip 补充完整规则（用户要求「有必要的地方加 tooltip」）
          title: '轮换起点规则：起点还持有选定那一档积分时，先烧它的；'
            + '那一档用完后自动交回轮换队列 —— 按档位优先（临期→短期→永久）'
            + '从起点往后轮流消耗其他账号，绕一圈后才再轮到它。',
        }, tierShiftHint),
      rotationError === ''
        ? null
        : React.createElement('span', { key: 'err', className: 'dim-jh-badgeFail' }, rotationError),
    ]);
  }

  /**
   * 显示偏好：分段控件（本仓库无 `<select>` 先例，故用按钮组 + `aria-pressed`）。
   *
   * 不再单占一行写「显示偏好」：三个标签（自动 / 优先订阅 / 只看积分）自带含义，
   * 容器的 title 里给出完整解释 —— 省一行而信息不丢。
   *
   * ⚠️ 三档不是「同一个轴的强弱」，而是**两条不同的轴**（2026-10-03 语义反转后）：
   * `auto` 与 `credits` 都显示余额，但**只有 auto 会在没有余额读数时回落**到
   * 窗口/套餐；`subscription` 干脆不看余额。标签名因此必须让用户看出
   * 「只看积分」比「自动」更**强制**（旧名「优先积分」读起来像 auto 的同义词）。
   */
  function renderPreference() {
    return React.createElement('div', {
      key: 'pref',
      className: 'dim-jh-badgePref',
      // ⚠️ 三档的差别必须写清：auto 与 credits 在**有订阅时**表现不同
      //（auto 会回落，credits 不回落到订阅）—— 只说「优先显示哪个」会让人以为两档一样。
      title: '显示偏好：「自动」= 优先显示一共能用的余额（没有余额读数才显示订阅窗口/套餐）；「优先订阅」= 只看窗口与套餐；「只看积分」= 强制只显示余额，也是套餐判定不准时的兜底',
    }, [
      ...BADGE_PREFERENCES.map((item) => React.createElement('button', {
        key: item,
        type: 'button',
        className: 'dim-jh-badgePrefBtn',
        'aria-pressed': effectivePreference === item,
        onClick: () => { void onPickPreference(item); },
      }, BADGE_PREFERENCE_LABELS[item])),
      prefError === '' ? null : React.createElement('span', { key: 'err', className: 'dim-jh-badgeFail' }, prefError),
    ]);
  }

  /**
   * ★ **合并后的工具行**（2026-11-18 用户要求）：轮换起点 + 三个显示偏好页签，同一行。
   *
   * 这不改写两个既有渲染函数的行为 —— 只给它们各包一层 `flex` 盒子，
   * 让 CSS 决定左右分配（轮换 `flex:1 1 auto` 吃满中间、页签 `flex:0 0 auto` 贴右）。
   *
   * ⚠️ **为什么用一个新函数而不是把两个旧函数改掉**：
   * 两者各有 4~5 条早退分支（`return null` / 错误态 / 不支持态），
   * 逐条改成 inline 形态要动很多处，且每一处都能漏。包一层是最小改动面。
   *
   * ⚠️ **样式必须分开**（用户原话「不要被包进去轮换起点的样式里面，分开」）：
   * 黄框 `.dim-jh-badgeRotation` 只包轮换那一段；页签 `.dim-jh-badgePref`
   * 是独立的灰框。合并只发生在**布局层**（同一 flex 行），不共享边框/底色。
   *
   * ⚠️ 返回的可能是 `null`（渠道不支持轮换且页签也出错时）—— 调用方用
   * `filter(Boolean)` 兜住，不能假定非空。
   */
  function renderToolbar() {
    const rotation = renderRotation();
    const pref = renderPreference();
    // 两者都缺席 ⇒ 整行不渲染（不留空白）。
    if (rotation === null && pref === null) return null;
    return React.createElement('div', { key: 'toolbar', className: 'dim-jh-badgeToolbar' }, [
      // 轮换：外层这层 span 负责「吃掉中间空间」，内层仍是原来的黄框
      React.createElement('span', { key: 'rot', className: 'dim-jh-badgeToolbarRot' }, rotation),
      // 页签：贴最右，不参与 flex 增长
      React.createElement('span', { key: 'pref', className: 'dim-jh-badgeToolbarPref' }, pref),
    ]);
  }

  /** 订阅区：窗口（Cline）或套餐包（Qoder / ZCode / 两个 buddy）。 */
  function renderSubscription() {
    const subscription = value?.subscription;
    if (subscription === undefined) return null;
    if (subscription.kind === 'windows') {
      const rows = Array.isArray(subscription.accounts) ? subscription.accounts : [];
      const account = rows.find((row) => row?.ok === true) ?? rows[0];
      const windows = account === undefined ? [] : quotaWindowsOf(account.windows ?? []);
      return React.createElement('div', { key: 'sub', className: 'dim-jh-badgeSection' }, [
        React.createElement('div', { key: 'title', className: 'dim-jh-badgeSectionTitle' }, '订阅额度'),
        ...(windows.length === 0
          ? [React.createElement('div', { key: 'empty', className: 'dim-jh-badgeNote' },
            account?.ok === true ? '该账号没有额度窗口' : (account?.error || '订阅额度不可用'))]
          /**
           * ⚠️ 窗口行外包一层 `.dim-jh-badgeWins`：它才是 **grid 容器**，四条列宽由
           * CSS 定义（标签 max-content / 进度条 minmax(60px,1fr) / 百分比 max-content /
           * 倒计时固定 100px 右对齐）。每行用 `display: contents` 把四个单元格交给
           * 这个 grid，于是**三行共享同一套列**——这是用户 2026-10-02 明确的口径：
           * 「像两边对齐，但进度条要一样长，文字部分左右分别对齐」。
           * （先前试过「整块居中 + 固定 64px 条」，被否掉：那样两侧不对齐。）
           */
          : [React.createElement('div', { key: 'wins', className: 'dim-jh-badgeWins' },
            windows.map(([type, windowLabel, win]) => {
              const percent = quotaPercentValue(win?.percentUsed);
              const left = quotaResetsIn(win?.resetsAt);
              // **一行**放下四样：名称 / 进度条 / 百分比 / 重置倒计时（用户要求更小巧）。
              // ⚠️ 倒计时允许被省略号截断（窄窗时最后一点空间给它），完整文本在 title 里
              // —— 这是唯一「可能看不见」的信息，故必须留 title 兜底。
              return React.createElement('div', { key: type, className: 'dim-jh-badgeWin' }, [
                React.createElement('span', { key: 'l', className: 'dim-jh-badgeWinLabel' }, windowLabel),
                React.createElement('div', { key: 'bar', className: 'dim-jh-quotaBar' },
                  React.createElement('div', {
                    key: 'fill',
                    className: 'dim-jh-quotaBarFill',
                    'data-tone': quotaTone(percent),
                    style: { width: `${percent}%` },
                  })),
                React.createElement('span', { key: 'v', className: 'dim-jh-badgeValue' }, formatQuotaPercent(percent)),
                left === ''
                  ? null
                  : React.createElement('span', { key: 'r', className: 'dim-jh-badgeWinReset', title: left }, left),
              ]);
            }))]),
      ]);
    }

    const groups = view.planGroups;
    return React.createElement('div', { key: 'sub', className: 'dim-jh-badgeSection' }, [
      React.createElement('div', { key: 'title', className: 'dim-jh-badgeSectionTitle' }, '订阅套餐'),
      ...(groups.length === 0
        ? [React.createElement('div', { key: 'empty', className: 'dim-jh-badgeNote' }, '没有可用的套餐包')]
        : groups.map((group) => React.createElement('div', {
          key: `${group.name}\u0000${group.unit}`,
          className: 'dim-jh-badgeRow',
        }, [
          React.createElement('div', { key: 'head', className: 'dim-jh-badgeRowHead' }, [
            React.createElement('span', { key: 'l', className: 'dim-jh-badgeRowName', title: group.name }, group.name),
            React.createElement('span', { key: 'v', className: 'dim-jh-badgeValue' },
              // ⚠️ 数值与单位之间**不留空格**（`100.00M / 200.00MToken`）：
              //   与本弹窗积分区（`usage-badge.js:894` / `badge-model.js:474`）、
              //   设置页账号卡片是同一口径。本行原为 `... ?? '?'} ${group.label}`
              //   （**带空格**）—— 它渲染的正是 `94.54M Token` 形态，与积分区的
              //   `94.54MToken` 在同一弹窗里并列，像两种单位
              //   （2026-10-05 复审补修；这是该批次最后一处空格漏网，见
              //    `tests/unit/claim-unit-callsites.spec.ts` 的穷举断言）。
              `${formatUnits(group.remaining, group.unit) ?? '?'}${group.totalKnown === false ? '' : ` / ${formatUnits(group.total, group.unit) ?? '?'}`}${group.label}`),
          ]),
          React.createElement('div', { key: 'note', className: 'dim-jh-badgeRowNote' },
            [
              group.accountCount > 1 ? `${group.accountCount} 个账号合计` : null,
              group.deductionEndTime === undefined ? null : `扣费截止 ${formatUpdatedAt(group.deductionEndTime)}`,
            ].filter(Boolean).join(' · ')),
        ]))),
    ]);
  }

  /**
   * 积分区：逐账号余额（含失败原因与分桶文案）。
   *
   * ## 账号多了以后的两条整理（用户 2026-10-03 要求）
   *
   * 1. **按余额降序**：账号是「用完一个换下一个」的资源，用户要先看到的正是
   *    「还有哪个号能用」。原来的顺序是池的插入顺序，与余额无关。
   *    ⚠️ 读取失败的账号**排在最后**（`balance === null`）—— 它们没有数字可比，
   *    混在中间只会把有用的行往下挤；且失败行的数值位写的是错误原因，插在
   *    数字序列里会让人误读成「这个号余额很小」。
   * 2. **超过 {@link CREDITS_COLLAPSED_LIMIT} 个就折叠**：六个号原本是十二行
   *    （每号两行），弹窗被撑得比窗口还高。折叠后固定 5 行 + 一行「展开其余 N 个」。
   *    ⚠️ 合计与失败账号数**不受折叠影响**（合计在节标题、失败数在脚注），
   *    折叠只是把明细收起来，不隐藏结论。
   *    ⚠️ 因为失败行排在最后，**被收起的通常正是读不到数的那些**（6 个号里有 1 个
   *    失败 ⇒ 恰好收它一个）。这是有意的：明细区优先给「能用的号」，而失败这件事
   *    已经由脚注与胶囊上的警示角标说了；要排查时点一下展开即可。
   */
  function renderCredits() {
    const accounts = value?.accounts ?? [];
    const windowDays = value?.windowDays;
      /** 「临期」子窗口天数 —— 与 `windowDays` 成对（缺席 ⇒ 退化成三段）。 */
      const imminentDays = value?.imminentDays;
    /**
     * ⚠️ 配额单位（Gemini）**不求和、也不算均值**：窗口是并行的百分比，
     * 累加没有语义（两个账号各 50% 加起来是 100%？），而宿主侧的 `total`
     * 本身已经是两个窗口剩余比例的平均值 —— 上游根本没有那个数。
     * 这类单位改为逐账号列出窗口行（见 {@link balanceLine}）。
     */
    /**
     * ★★ **可用积分合计**（用户 2026-11-18 要求）= 短期 + 临期。
     *
     * ⚠️⚠️ 实现**只此一处**（模块级 `sumAvailableCredits`）。
     *    弹窗这里曾复制过一份（配额判断还写成 `return null` 的整条早退，
     *    与胶囊那份行为不同）⇒ 两处口径必然漂移，已合并。
     */
    /**
     * ★★★ **必须带两个积分阈值**（2026-11-27 对抗审计挖出的真缺陷）。
     *
     * ## 症状：弹窗数字骗人
     *
     * 这里以前只传 `locked` / `windowDays` / `imminentDays`，**漏了 `imminentFloor` /
     * `expiringFloor`** ⇒ 阈值对「可用积分合计」**不生效**。
     *
     * 审计实测（临期 5 / 永久 800 / 阈值 20）：
     * - 胶囊（`:1265` 那处，**带了**阈值）⇒ **0**
     * - 弹窗（本处，**漏了**）⇒ **5** ⇒ 渲染「可用 5 积分」
     *
     * ⇒ **同一个账号在两个位置显示不同数字**，而弹窗那个是**骗人**的
     *   （那 5 点按用户配置的阈值**不该算可用**）。
     *
     * ⚠️ 这是「**同一语义两处实现必然漂移**」的又一次现形 —— D5 修好了胶囊、漏了弹窗。
     */
    const availableCreditsTotal = sumAvailableCredits(accounts, {
      locked: value?.locked,
      windowDays: value?.windowDays,
      imminentDays: value?.imminentDays,
      imminentFloor: value?.imminentFloor,
      expiringFloor: value?.expiringFloor,
    });
    /**
     * ⚠️⚠️ **本声明必须在 `availableText` 之前**（2026-11-18 真机报障）。
     *
     * 我曾把 `availableText`（引用了 `quotaGroup`）插在本行**之上**，
     * 于是 `const` 的 TDZ 生效 ⇒ 一点开弹窗就抛
     * `Cannot access 'quotaGroup' before initialization`，整个徽标被错误边界拦住
     * （用户截图里的红框报错）。
     *
     * ⇒ 教训：往已有函数体中间插代码时，**必须确认插入点之前没有对后续
     *    `const`/`let` 的引用**。`const` 不像 `var` 那样被提升到 undefined。
     */
    const quotaGroup = view.groups.find((group) => group.unit === QUOTA_UNIT);
    /**
     * 可用积分的**展示文本**（与总额同单位口径）。
     *
     * ⚠️ 必须与 `sum` 用同一个 `formatUnits` 单位，否则混合单位渠道
     *    （积分 + token）会出现「可用 1900 / 总 94.54MToken」这种无法比较的并列。
     *
     * ⚠️⚠️ **单位永远取「非配额组」的单位，不能写成 `quotaGroup === undefined ? A : QUOTA_UNIT`**
     *    （2026-11-18 修正我自己的错）：那个三元在 `quotaGroup` **存在**时返回
     *    `QUOTA_UNIT`，而 `availableCreditsTotal` 已经由 `sumAvailableCredits`
     *    保证**不是配额渠道**（配额时它返回 null）⇒ 该分支恒不成立，
     *    真正的可用单位应当来自积分组本身。
     *    正确写法：直接从「第一个非配额组」取单位（与胶囊侧同源）。
     */
    const availableGroup = view.groups.find((group) => group.unit !== QUOTA_UNIT);
    const availableText = availableCreditsTotal === null || availableGroup === undefined
      ? null
      : formatUnits(availableCreditsTotal, availableGroup.unit);

    const sum = quotaGroup !== undefined
      ? (quotaGroup.quotaLines ?? []).join(' · ')
      : view.groups.map((group) => `${formatUnits(group.total, group.unit) ?? '?'}${group.label}`).join(' · ');
    // 排序与折叠是**纯逻辑**（含「读不到数的排最后」「稳定排序」两条不变量），
    // 放在 badge-model.js 里由单测锁死 —— 组件里看不见 react 的测试跑不起来。
    /**
     * ⚠️ **排序双模式**（用户 2026-11-10 要求）：
     *
     * | 模式 | 顺序 |
     * |---|---|
     * | 未设起点（默认） | **积分降序**（既有行为，不变） |
     * | 设了起点 | **起点 → 其余按账号池顺序**（体现轮换循环） |
     *
     * `rotationStartId` 从 `rotationState.selected` 取（服务端已把位次翻成 accountId）。
     */
    /**
     * 积分行的**账号元数据**（位次要按它查，显示名也从它取）。
     *
     * ⚠️ `position` 从 `rotationState` 查（**默认顺序**的位次），
     *    不能用 `shown.map((row, i) => i + 1)` —— 那样会随起点漂移。
     * ⚠️ 查不到（账号刚被删）⇒ 返回 null，调用方回落 `nickname || accountId`、
     *    位次显示「—」。
     */
    const rowMetaOf = (row) => rotationState?.accounts?.find((a) => a.id === row.accountId) ?? null
    /**
     * ★★ **弹窗顺序 = 后端真实选号顺序**（用户 2026-11-18 要求）。
     *
     * ⚠️⚠️ 选项构造整体在 `creditOrderOptionsOf()` 里（`badge-model.js`）：
     * 本文件依赖宿主注入的 `react`、**无法被单测 import** ⇒ 留在这里的六个
     * 输入（`strictManualOrder` / `locked` / `windowDays` / `imminentDays` /
     * `now` / 轮换两项）只能靠源码文本断言看守，而正向审计 2026-11-18 实测：
     * 逐个删掉/写死它们**六个变异全部全绿**（症状分别是「临期档退化」
     * 「锁定永久在弹窗失效」「轮换起点消失」「短期/长期边界错位」
     * 「严格手动顺序失效」——用户全都可见，CI 全看不见）。
     * ⇒ 抽成纯函数后在行为级钉死（见 `rotation-parity.spec.ts`）。
     *
     * ⚠️ `now: Date.now()` 必须**现取**：分档是时间的函数，缓存会让越线的包仍算旧档。
     */
    const { shown, hidden } = orderCreditRows(accounts, creditOrderOptionsOf({
      limit: CREDITS_COLLAPSED_LIMIT,
      expanded: creditsExpanded,
      strictManualOrder,
      locked: value?.locked === true,
      windowDays,
      imminentDays,
      /**
       * ★★★ **两个积分阈值必须传**（2026-11-27 上游审计 D5）。
       *
       * 不传 ⇒ `orderCreditRows` 的排序 / 分组按 `> 0` 判档 ⇒
       * 弹窗列表顺序与后端真实选号**分叉**（用户看到第 1 个、请求发给第 3 个）。
       *
       * ⚠️ 服务端已在 4 处 usage 载荷回传这两个字段（见 `jet-hub-rpc.ts`），
       *   故这里 `value?.imminentFloor` 是真的有值 —— 不是死代码。
       */
      imminentFloor: value?.imminentFloor,
      expiringFloor: value?.expiringFloor,
      now: Date.now(),
      rotationState,
    }));
    return React.createElement('div', { key: 'credits', className: 'dim-jh-badgeSection' }, [
      // 合计放进节标题右侧，省掉一整行
      React.createElement('div', { key: 'title', className: 'dim-jh-badgeSectionTitle' }, [
        /**
         * ★ 左侧改为**账号总数**（用户 2026-11-18 要求）：
         *   「左侧为：帐号总数：7个，右侧为合计xx积分」
         *
         * 原左侧是单位标签（「积分」/「Token」）。现在：
         * - **有账号** ⇒ 左「帐号总数：7 个」，右「合计 39575.71 积分」
         * - **无账号** ⇒ 退回单位标签（此时「帐号总数：0 个」是噪音，
         *   空态文案已经在下一行说清了）
         *
         * ⚠️ 计数用 `view.accountCount`（= 读到的 + 读取失败的）：
         *    某次读取失败**不该**让「帐号总数」变小 —— 否则用户会以为账号被删了。
         *    失败数由图例/脚注单独说明，两者不混。
         * ⚠️ 合计仍用 `creditSectionLabel` 判单位（ZCode 是 token，不能冒充积分）：
         *    原写法 `quotaGroup === undefined ? '积分' : ...` 曾把 token 渲染成
         *    「积分 … 94.54MToken」自相矛盾的一屏（2026-10-05 真实缺陷）。
         */
        accounts.length === 0
          ? React.createElement('span', { key: 'l' }, creditSectionLabel(view.groups))
          : React.createElement('span', { key: 'l', className: 'dim-jh-badgeCountLine' }, [
            React.createElement('span', { key: 'cnt' }, `帐号总数：${view.accountCount} 个`),
            /**
             * ★★ **当前排序说明**（用户 2026-11-18 要求：
             * 「在弹窗中的帐号总数：7个后面加一个当前排序的说明，
             *  同时使用tooltip展示更加详细的解释」）。
             *
             * 三种状态与后端选号机制一一对应：
             * | 条件 | 标签 | 色调 |
             * |---|---|---|
             * | 严格手动顺序 | 手动顺序 | 警示黄（临期优先失效）|
             * | 设了轮换起点 | 起点优先 | 品牌蓝 |
             * | 默认 | 临期优先 | 中性灰 |
             *
             * ⚠️ 标签必须**如实反映当前口径**：列表顺序现在 = 真实选号顺序，
             *    用户据此判断「下一发用谁」；标签说谎会让该判断失真。
             */
            React.createElement('span', {
              key: 'order',
              className: 'dim-jh-badgeSortHint',
              'data-order': strictManualOrder
                ? 'manual'
                : (rotationState?.selected == null ? 'tier' : 'start'),
              title: describeCreditOrder({
                strictManualOrder,
                hasRotationStart: rotationState?.selected != null,
                locked: value?.locked === true,
                windowDays,
                imminentDays,
                // ⚠️ 配额类渠道（`quotaGroup` 非空）没有积分到期分档 ⇒ 标签与
                //    tooltip 都不能讲三档（否则是假话，审计 P2-2）。
                hasTiered: quotaGroup === undefined,
              }),
            }, creditOrderLabel({
              strictManualOrder,
              hasRotationStart: rotationState?.selected != null,
              hasTiered: quotaGroup === undefined,
            })),
          ]),
        accounts.length === 0 || sum === ''
          ? null
          /**
           * ★★ **右上角：可用 / 总**（用户 2026-11-18 要求）。
           *
           * 形态：`可用 1900积分 / 总 8500积分`
           *
           * ## 只在「锁定永久积分」时显示可用
           *
           * 未锁定时可用 == 总，显示两组数字是噪音 ⇒ 保持原样（只显示合计）。
           *
           * ## ⚠️ 可用 = 短期 + 临期（见 availableCreditsTotal 注释）
           *
           * **不是**「总 − 永久」—— 那会把长期也算进去，与选号层的
           * 不可用判据（`imminent + shortTerm === 0`）自相矛盾。
           *
           * ## tooltip
           *
           * 用户要求「两个修改的地方都加上对应的 tooltip 说明解释」
           * ⇒ 悬停给出公式与口径，让用户能自己核对这两个数字。
           */
          : React.createElement('span', {
            key: 'sum',
            className: 'dim-jh-badgeSectionSum',
            title: availableText === null
              ? (quotaGroup === undefined ? '本渠道所有账号的可累加余额合计' : sum)
              : [
                `可用 ${availableText}积分 / 总 ${sum}`,
                '可用 = 短期 + 临期（锁定永久积分模式下只会消耗这两档）',
                '不含：永久、长期、已过期',
                '未锁定时可用即等于总计，故不单独显示',
              ].join('\n'),
          },
          availableText === null
            // ⚠️ 「合计」二字只对**可累加的余额**成立。配额窗口是并行百分比，
            //   没有「一共」的语义（上游也没给过那个数），故配额下只给逐窗口读数。
            //   token / 积分都是余额口径，加「合计」无误。
            ? (quotaGroup === undefined ? `合计 ${sum}` : sum)
            : [
              React.createElement('span', { key: 'av', className: 'dim-jh-badgeSumAvail' },
                `可用 ${availableText}积分`),
              React.createElement('span', { key: 'sl', className: 'dim-jh-badgeSumSlash' }, ' / '),
              React.createElement('span', { key: 'tot' }, `总 ${sum}`),
            ]),
      ]),
      ...(accounts.length === 0
        ? [React.createElement('div', { key: 'empty', className: 'dim-jh-badgeNote' },
          value?.disabledCount > 0 ? '该渠道的账号全部已停用' : '该渠道还没有账号（可在 Jet Hub 设置页添加）')]
        : shown.map((row) => {
          /**
           * ★ **每个账号只占一行**（2026-11-18 用户要求「两行合并成一行」）。
           *
           * 原形态：`RowHead`（名字 + 读数）独占一行 + 分档说明一行 = **29px/号**。
           * 现在：`RowInline` 一行内 flex 排列 `名字 读数 · 长… · 短… · 临…（…）`
           * = **14px/号**。30 个号才 420px，是「默认显示 15 个」能落地的前提。
           *
           * ⚠️ **顺序不能反**：名字必须在前（用户按名字找号），读数紧随
           * （一眼看余额），三档说明在后（细节）。窄屏截断时**先牺牲末尾的档位文字**
           * —— 故档位段都带 `flex: none` + 整行 `nowrap`，由省略号收尾，
           * 悬停看全文（整行有兜底 title，各档另有自己的）。
           */
          const splitNote = row.balance === null
            ? null
            : renderSplitNote(splitParts(row.balance, windowDays, provider, imminentDays));
          /**
           * ★★ **合并成一列**（用户 2026-11-18：「位次列不需要跟帐号列分成两列，
           * 做成一列就行」）：
           *
           *   位次[ 1]·某某 某（无短临积分）     ← 「位次」+ 定宽数字块 + ·账号名
           *   位次[10]·账号 C                  ← 数字块右对齐 ⇒ 与上面的 1 同位置
           *
           * ## 为什么合并
           *
           * 分成两个定宽盒时，盒与盒之间必然有一道空隙（inline-block 无法消除），
           * 视觉上「位次」与「账号名」像两块不相干的东西。合并成一段连续文本后
           * 读起来是「第 N 位的某个账号」。
           *
           * ## 位次数字为什么要单独包一个定宽块
           *
           * 用户要求「位次小于 10 时……看起来几乎对齐就行」。塞空格在比例字体下
           * **对不齐**（空格宽度随字体变），而定宽块 + text-align:right 由浏览器
           * 保证 ⇒ 是真对齐（超预期满足）。
           *
           * ## ⚠️ 置灰只作用于本列
           *
           * 用户 2026-11-18 明确：「不可用帐号只有位次列（含帐号名）置灰，其他不置灰」
           * ⇒ data-disabled 挂在**本列**上，总积分与分档段保持原色。
           */
          const meta = rowMetaOf(row);
          const reason = meta === null ? null : reasonOf(meta);
          const rowParts = meta === null ? null : accountRowParts(meta, reason);
          const disabled = reason !== null;
          return React.createElement('div', {
            key: row.accountId,
            className: 'dim-jh-badgeRow dim-jh-badgeRowInline',
          }, [
            // ① 合并列：位次 + 账号名 + 原因后缀（**与下拉框同款格式**）
            React.createElement('span', {
              key: 'id',
              className: 'dim-jh-badgeColId',
              'data-disabled': disabled ? 'true' : 'false',
              // 完整信息进 tooltip（名字超长被截断时靠它读全文）
              title: rowParts === null
                ? '该账号已不在账号池中'
                : `位次 ${rowParts.position}：默认顺序里的第 ${rowParts.position} 位 · ${rowParts.name}`,
            }, rowParts === null
              ? (row.nickname || row.accountId)
              // ⚠️ **与下拉框完全同款**（用户 2026-11-18：「按照轮换起点下拉框的风格来」）
              //    ⇒ 直接复用 accountOptionLabel 的拼法，不再手工拼三段。
              //    这样两处格式永远一致（本仓反复记录过「同一语义两处实现」的漂移）。
              : `位次 ${rowParts.position} · ${rowParts.name}`),
            /**
             * ⚠️ 名字与读数之间**必须有一个分隔符**（2026-11-18 真机报障）：
             * 两者都是 `display: inline`，仅靠 CSS 的 `margin-left: 8px` 在
             * 中文字体下仍会读成「134****59 7464.50」黏成一串。
             * ⇒ 补一个中点，与三档之间的分隔符同款（视觉一致）。
             */
            React.createElement('span', {
              key: 'l-sep',
              className: 'dim-jh-badgeNoteSep',
            }, '·'),
            React.createElement('span', {
              key: 'v',
              className: 'dim-jh-badgeValue',
              'data-tone': row.balance === null ? (row.extra?.zcodeQuotaNote && !row.error ? 'muted' : 'warn') : 'ok',
              /**
               * ★ 总积分的 tooltip（用户 2026-11-18：「总也要加上 tooltip 提示」）。
               *
               * 内容与其它段同款（一句话 + 细节），说明「这是该账号的总额」：
               * - 正常：`总积分 7564.5（含长期/短期/临期，不含已过期）`
               * - 查询失败：原样给错误原因（不给「总积分」前缀，因为读不到）
               *
               * ⚠️ 金额用**同一份 textContent**（totalCreditsText），不要另起一份口径 ——
               *    两处各算一次必然漂移（本仓反复记录过的缺陷形态）。
               */
              title: row.balance === null
                ? (row.error || row.extra?.zcodeQuotaNote || '查询失败')
                : (() => {
                  const total = totalCreditsText(row.balance);
                  return total === null
                    ? balanceLine(row.balance)
                    : `总积分 ${total}（含长期/短期/临期，不含已过期）`;
                })(),
              /**
               * ⚠️ 余额加「总」前缀（用户 2026-11-18）：「把总积分写成总xx，类似长和短的
               *    表达，统一一点」。⇒ 与后面「长1600 · 短1400 · 临4464.5」同一套表达。
               * ⚠️ 查询失败时**不加前缀**（`总查询失败` 说不通），原样显示原因。
               */
            }, row.balance === null
              ? (row.error || row.extra?.zcodeQuotaNote || '查询失败')
              // ⚠️ totalCreditsText 返回 null = 该单位没有「总额」语义（配额窗口）
              //    ⇒ 退化成 balanceLine（不带「总」前缀，否则读成「总5小时 6%」）
              : (() => {
                const total = totalCreditsText(row.balance);
                return total === null ? balanceLine(row.balance) : `总${total}`;
              })()),
            /**
             * ★ **总与长之间必须有点号**（用户 2026-11-18：「总跟长之间也要加点号分隔」）。
             *
             * ⚠️ 这个点号是**条件渲染**的：查不到余额时 splitNote 为 null，
             *    此时不能留一个孤零零的点和后面空无一物 ⇒ 一起不渲染。
             */
            splitNote === null
              ? null
              : React.createElement('span', { key: 'v-sep', className: 'dim-jh-badgeNoteSep' }, '·'),
            splitNote === null
              ? null
              : React.createElement('span', { key: 'note-inline', className: 'dim-jh-badgeNoteInlineWrap' }, splitNote),
          ]);
        })),
      hidden === 0
        ? null
        : React.createElement('button', {
          key: 'more',
          type: 'button',
          className: 'dim-jh-badgeMore',
          'aria-expanded': creditsExpanded,
          onClick: () => setCreditsExpanded((was) => !was),
        }, creditsExpanded ? '收起' : `展开其余 ${hidden} 个账号`),
    ]);
  }

  /** 一行灰色小字；空串返回 `null`（不占位）。 */
  function renderNote(text) {
    if (typeof text !== 'string' || text.length === 0) return null;
    return React.createElement('div', { key: 'note', className: 'dim-jh-badgeRowNote' }, text);
  }

  /**
   * **单行**、逐段带色的分档说明；无内容返回 `null`（不占位）。
   *
   * ## 2026-11-18 改：两行压成一行（用户明确「不能再让高度增加」）
   *
   * 原形态是「名字+读数」一行 + 本函数一行 = **29px/号**；现在整行 14px。
   * 代价是窄屏会截断 ⇒ 靠 `title` 兜底（本函数返回的整行有全文 tooltip，
   * 且各段另有自己的 tooltip）。
   *
   * ## 颜色语义（用户 2026-10-12 定，2026-11-17 加短期）
   *
   * - `permanent`（服务端没给到期时间，真·永久）→ `ok` 深绿
   * - `longTerm`（≥15 天，还早）→ `okSoft` 浅绿
   * - `shortTerm`（5~15 天）→ `warn` 黄
   * - `expiring`（<5 天，再不用就作废）→ `error` 红 + **括号时间**
   *
   * ## ⚠️ 临期段与括号是**同一个 tooltip 区域**（用户 2026-11-18 要求）
   *
   * 形态：`临4392.73（399 2h16m）`
   *
   * - 括号里前面是**最早那批的金额**（399），后面是紧凑时长（2h16m）
   * - 「临4392.73」与「（399 2h16m）」**共用同一个 title 字符串**
   *   ⇒ 悬停任一处都得到同一份说明，不会出现「两个说法」
   *
   * ⚠️ 共用的是**同一个变量**（`imminentTip`），不是各写一份字面量 ——
   *    否则以后改文案必然漏一处（本仓头号缺陷形态）。
   *
   * ⚠️ 括号只在 `earliestAmount` / `earliestIn` **都有**时渲染：
   *    「无日期」的批次（CodeArts 赠送包）不产这两个键 ⇒ 不编造时间。
   */
  /**
   * **单行**、逐段带色的分档说明；无内容返回 `null`（不占位）。
   *
   * ## 2026-11-18 改：两行压成一行 + 段文字缩写
   *
   * 用户要求「积分文字缩短，争取一行显示完」，并给了明确形态：
   *
   * ```
   * 位次 1 · 134****59  7492.73 · 长1600 · 短1500 · 临4392.73（399 2h16m）
   * ```
   *
   * ⇒ 与卡片/其它地方（那里有空间）**刻意分叉**：
   * | 位置 | 形态 |
   * |---|---|
   * | 本弹窗（窄，要单行） | `长1600` / `短1500` / `临4392.73（399 2h16m）` |
   * | 设置页卡片（宽） | `长期 1600` / `短期 1500` / `临期 4392.73（其中 399 …）` |
   *
   * ⚠️ **只有临期段带括号**（用户原话「临500 (时间)，加上个括号」）：
   *    长期/短期不显示小时级时间 —— 它们的精确日期在各自的 tooltip 里。
   *    ⚠️ 旧的「长期 1600（最早 12月3日到期）」形态在窄弹窗里**太占宽度**，
   *    实测一条就吃掉半行，导致后面几段全被省略号截掉（用户报障的截图形态）。
   *
   * ## 各段 tooltip（用户 2026-11-18：「对应的积分有不同的 tooltip」）
   *
   * | 悬停 | 内容 |
   * |---|---|
   * | `长1600` | 长期 1600 积分 / 最早 12月3日 到期（还有 15 天）/ 不着急，最后才用 |
   * | `短1500` | 短期 1500 积分 / 最早 11月28日 到期（还有 10 天）/ 临期用完后优先消耗 |
   * | `临4392.73` 与 `（399 2h16m）` | **同一份**（包在同一个 span 里） |
   */
  function renderSplitNote(parts) {
    if (!Array.isArray(parts) || parts.length === 0) return null;
    const children = [];
    /**
     * 段前缀缩写表（**只此一处**）。
     * ⚠️ permanent / expired / unknownExpiry 不在表里：它们本来就短
     *    （「永久 100」「已过期 7」），缩写反而难懂。
     */
    const SHORT_PREFIX = { longTerm: '长', shortTerm: '短', expiring: '临' };

    parts.forEach((part, index) => {
      if (index > 0) {
        children.push(React.createElement('span', {
          key: `sep-${part.key}`,
          className: 'dim-jh-badgeNoteSep',
        }, '·'));
      }

      const isImminent = part.key === 'expiring';
      const prefix = SHORT_PREFIX[part.key];
      /**
       * ⚠️ 金额格式（用户 2026-11-18 定：**方案 B**）：
       *    - 整数 **不补** `.00`（1600 就是 1600）
       *    - 一位小数 **不补** 尾 0（7464.5 就是 7464.5）
       *    - 最多两位（三位以上截断）
       *    - 非数字 ⇒ 空串（调用方据此不渲染该段金额）
       *
       * ⚠️ 不能用 `part.text`（它已带「长期 1600」的原始金额串，可能是
       *    7464.4999999 这种浮点尾数）⇒ 一律从**数值**重新格式化。
       */
      const amountText = formatAmountShort(part.amount);
      const text = prefix === undefined || amountText === ''
        ? part.text
        : `${prefix}${amountText}`;

      /**
       * ★★ 三行 tooltip（用户 2026-11-18 明确方案）。
       *
       * | 段 | tooltip |
       * |---|---|
       * | 长期 | `长期 1600 积分` / `最早 12月3日 到期（还有 15 天）` / `不着急，最后才用` |
       * | 短期 | `短期 1400 积分` / `最早 11月28日 到期（还有 10 天）` / `临期用完后优先消耗` |
       * | 临期 | `临期 4464.5 积分` / `其中 3864.5 积分最早 8 小时 10 分钟 后到期` / `最优先消耗，再不用就作废` |
       *
       * ⚠️⚠️ 临期第一行必须是**临期总额**（part.amount），不是最早批次；
       *    第二行才是「其中 <最早批次>」。旧实现第一行误用了最早批次
       *    （用户报障「tooltip 没按我定的方案」的原因之一）。
       * ⚠️ 时间在 tooltip 里用**完整中文**（formatLeftCn），正文括号才用紧凑
       *    写法（formatCompactLeft）—— 用户明确「tooltip 用 8 小时 10 分钟」。
       */
      let tip;
      if (isImminent) {
        const total = formatAmountShort(part.amount);
        const earliest = formatAmountShort(part.earliestAmount);
        const leftCn = formatLeftCn(part.earliestIn);
        const lines = [`临期 ${total} 积分`];
        if (earliest !== '' && leftCn !== '') {
          lines.push(`其中 ${earliest} 积分最早 ${leftCn}后到期`);
        }
        lines.push('最优先消耗，再不用就作废');
        tip = lines.join('\n');
      } else if (prefix !== undefined) {
        // 长期 / 短期：三行（含「还有 N 天」与用途说明）
        const total = formatAmountShort(part.amount);
        const fullName = part.key === 'longTerm' ? '长期' : '短期';
        const lines = [`${fullName} ${total} 积分`];
        // ⚠️ 必须用 formatMonthDay（它自带「日」）—— 手拼 getMonth/getDate 会漏成「12月3」
        const dateText = part.earliestAt !== undefined ? formatMonthDay(part.earliestAt, Date.now()) : null;
        const daysLeft = Number.isFinite(part.earliestIn)
          ? Math.max(1, Math.ceil(part.earliestIn / 86400000))
          : null;
        if (dateText !== null && daysLeft !== null) {
          lines.push(`最早 ${dateText} 到期（还有 ${daysLeft} 天）`);
        } else if (part.countdown !== undefined) {
          lines.push(part.countdown);
        }
        lines.push(part.key === 'longTerm' ? '不着急，最后才用' : '临期用完后优先消耗');
        tip = lines.join('\n');
      }

      /**
       * 临期段带括号（用户 2026-11-18 明确「不要去掉括号，要保留」）:
       *   正文形态 `临4464.5（3864.5 8h10m）`
       *   ⚠️ 括号内金额同样走 formatAmountShort（方案 B），
       *      时间走 formatCompactLeft（正文用紧凑写法）。
       *   ⚠️ 临期段与括号**包在同一个 span**：title 天然是一个区域，
       *      悬停任一处都是同一份提示（用户要求「跟临期一起是一个 tooltip」）。
       *
       * ## ★ 2026-11-20 改：只有一笔临期时，括号里**只显示时间**
       *
       * 用户要求：「如果临期积分只有一笔，则括号里面只显示时间即可」。
       *
       * 原因：只有一笔时 `earliestAmount === amount`，括号里再写金额就是
       * **把同一个数字印两遍** —— 视觉噪音，且看起来像 bug：
       *
       * ```
       * 只有一笔 ⇒ 临471.27（471.27 52分钟）   ← 旧形态，金额重复
       * 只有一笔 ⇒ 临471.27（52分钟）          ← 新形态
       * 有多笔   ⇒ 临471.27（300 52分钟）      ← 保持不变（300 说明「先到期的是这些」）
       * ```
       *
       * ⚠️ 「是否只有一笔」的判据是 `earliestAmount < amount`（差值 > 0.005），
       *    **不是**用 `===`：
       *    ① `earliestAmount` 是浮点累加值（多个同刻到期包相加），`===` 会因
       *       浮点误差误判成「有多笔」；
       *    ② 显示层都格式到 2 位小数，肉眼相同就该视为相同。
       * ⚠️ tooltip **不受影响**：它的第一行是总额、第二行才是「其中 X」，
       *    两层信息本就不重复（`earliestAmount === amount` 时第二行等价于
       *    「全部最早到期」，读起来仍通顺，故不改）。
       */
      const compactLeft = isImminent ? formatCompactLeft(part.earliestIn) : '';
      const earliestText = isImminent ? formatAmountShort(part.earliestAmount) : '';
      /**
       * 最早那批是否**只是临期总额的一部分**（否则括号里的金额是重复信息）。
       *
       * ⚠️ 判据抽在 `badge-model.js` 的 `isEarliestPartial`（纯函数）：
       *    那里的注释解释了为什么用「差值 > 0.005」而不是 `===`。
       *    **不要在这里内联一份** —— 两处同义判据必然漂移。
       */
      const earliestIsPartial = isImminent && isEarliestPartial(part.amount, part.earliestAmount);
      const hasBracket = isImminent && compactLeft !== ''
        // 有多笔 ⇒ 金额 + 时间；只有一笔 ⇒ 仅时间（金额已在正文里）
        && (earliestIsPartial ? earliestText !== '' : true);
      /** 括号内的文本：部分到期带金额，全部到期只留时间。 */
      const bracketText = earliestIsPartial ? `${earliestText} ${compactLeft}` : compactLeft;

      children.push(React.createElement('span', {
        key: part.key,
        className: 'dim-jh-badgeNotePart',
        'data-tone': part.tone,
        ...(tip === undefined ? {} : { title: tip }),
      }, hasBracket ? `${text}（${bracketText}）` : text));
    });

    return React.createElement('div', {
      key: 'note',
      className: 'dim-jh-badgeRowNote dim-jh-badgeRowNoteInline',
      // 整行兜底：窄屏截断后仍能悬停读到全文（各段自己的 tooltip 优先）。
      title: parts.map((p2) => p2.text).join(' · '),
    }, children);
  }

  /**
   * 签到：两个按钮并排（**都放在弹窗里**，用户 2026-10-02 选 B）。
   *
   * - `签到（仅 <渠道>）`：只在能力表允许的渠道渲染（`supportsDailyCheckin`）；
   * - `全部渠道签到`：与设置页页头同款语义，串行遍历 `checkinProviders()`
   *   （Cline 没有签到接口，不在列表里）。
   *   它**不依赖本渠道的读数**，故首屏/失败态也渲染。
   */
  function renderClaim() {
    const canClaimCurrent = supportsDailyCheckin(provider);
    const allBusy = claiming === 'all';
    return React.createElement('div', { key: 'claim', className: 'dim-jh-badgeSection dim-jh-badgeClaim' }, [
      React.createElement('div', { key: 'row', className: 'dim-jh-badgeClaimRow' }, [
        canClaimCurrent
          ? React.createElement('button', {
            key: 'cur',
            type: 'button',
            className: 'dim-jh-badgeAction',
            disabled: claiming !== null,
            // ⚠️ 按钮文案**不写渠道名**：`签到（仅 CodeBuddy (腾讯)）` 在 300px 弹窗里
            // 会被 text-overflow 截成 `签到（仅 CodeBuddy (…`（截图核验发现）。渠道名
            // 已经在弹窗头部与 title 里，按钮只要说清「范围＝本渠道」即可。
            // ⚠️ 自动签到开着时加「（自动）」后缀 —— 只在**只有这一个按钮**的形态下
            // 才轮到它承载该标识（见 `withAutoSuffix` 的注释）。
            title: `只签到当前渠道（${label}）的全部账号`,
            onClick: () => { void onClaim(); },
          }, claiming === 'current' ? '领取中…' : '签到（本渠道）')
          : null,
        React.createElement('button', {
          key: 'all',
          type: 'button',
          className: 'dim-jh-badgeAction',
          disabled: claiming !== null,
          // ⚠️ 渠道数**必须从能力表派生**（`registry.credits.dailyCheckin === true` 的家数）。
          // 2026-10-16 合并审计发现「加 `minimaxintl` 后能力表已 9 → 10，此处仍写 9」
          // 且**零守卫**（全仓没有断言这个数字的用例）。
          // 2026-11-01 二审：该数字**又漂了 6 家**（实测已是 16 家，这里仍写 10）
          // —— 硬编码必然腐坏，改成 `checkinProviders().length` 现算（该函数本文件已 import）。
          // 2026-11-01 三审（本分支）：自动签到的语义已从「每天首次启动」改成「每天两个时段」，
          // 文案必须跟着改，否则与面板「下次执行：21:00」自相矛盾。
          title: `${auto?.onlyOpenProviders === true
            ? '串行签到设置中已开启且存在启用账号的渠道'
            : `串行签到全部支持签到的渠道（${checkinProviders().length} 个；Cline 后端没有签到接口）`}${auto?.enabled === true ? '；自动签到已开启，每天按设定时刻自动执行' : ''}`,
          onClick: () => { void onClaimAll(); },
        }, allBusy
          ? (claimProgress === null ? '签到中…' : `签到中 ${claimProgress.done}/${claimProgress.total}…`)
          : withAutoSuffix('全部渠道签到')),
      ]),
      /**
       * 本渠道没有签到接口时**明说原因**。
       *
       * ⚠️ 用户 2026-10-02 报障：「单渠道签到哪里去了」—— 他在 Cline 上打开弹窗只看到
       * 「全部渠道签到」，以为按钮丢了。真相是能力表里 `dailyCheckin: false`
       * （Cline 后端没有签到接口）。少了这一句，用户只能靠猜。
       * ⚠️ WorkBuddy 国际版（PR #87，签到端点与国内版逐字同形）与 Raccoon
       * （PR #88，办公端 `setting_info` 结算）均已加入可签到名单 —— 别按旧注释去猜。
       */
      canClaimCurrent
        ? null
        : React.createElement('div', { key: 'nocount', className: 'dim-jh-badgeNote' },
          '该渠道没有签到接口，签到请用「全部渠道签到」'),
      claimNotice === null
        ? null
        : React.createElement('div', {
          key: 'notice',
          className: 'dim-jh-badgeNotice',
          'data-tone': claimNotice.tone,
        }, claimNotice.text),
      // 「需要用户操作」的提示单独列出（后端显式字段 actionRequired），
      // 混进计数行会被读漏，而它的价值就在于被看到。
      ...(claimNotice?.notes || []).map((message, index) => React.createElement('div', {
        key: `note-${index}`,
        className: 'dim-jh-badgeNotice',
        'data-tone': 'warn',
      }, message)),
      renderAutoStatus(),
    ]);
  }

  /**
   * **常驻**的自动签到状态文字（用户 2026-10-02 的第三轮要求）。
   *
   * 与上面那条手动签到结果的区别（**两者语义不同，别合并**）：
   * - 手动签到结果：按时**自动消失**（成功 8s / 警告 20s），因为它是「刚做完这件事」的回执；
   * - 自动签到状态：**不自动消失**，由用户点上方那个小按钮手动关闭 —— 用户要能随时
   *   「知道各个渠道的签到状态」，自动消失会让它永远看不到。
   *
   * 显示条件：开关打开、用户没关掉**这一轮**、且有内容可显示（跑过一轮，或正在跑）。
   * 逐渠道明细由宿主记录（`state.channels`），这里只做展示与渠道名映射。
   */
  function renderAutoStatus() {
    if (auto?.enabled !== true || auto.dismissed === true) return null;
    const channels = Array.isArray(auto.channels) ? auto.channels : [];
    const running = auto.running === true;
    if (!running && channels.length === 0) return null;
    const stamp = running ? '' : formatUpdatedAt(auto.lastAt);
    return React.createElement('div', { key: 'autostatus', className: 'dim-jh-badgeAutoStatus' }, [
      // 小关闭按钮在**文字上方**（用户：「在文字上方放个小按钮，点击直接关闭」）。
      React.createElement('div', { key: 'closerow', className: 'dim-jh-badgeAutoCloseRow' },
        React.createElement('button', {
          key: 'close',
          type: 'button',
          className: 'dim-jh-badgeAutoClose',
          title: '关闭这行自动签到状态（下一轮自动签到后会重新出现）',
          'aria-label': '关闭自动签到状态文字',
          onClick: () => { void onDismissAuto(); },
        }, '×')),
      React.createElement('div', { key: 'head', className: 'dim-jh-badgeAutoStatusHead' },
        running
          ? '自动签到 · 进行中…'
          : `自动签到${stamp === '' ? '' : ` · ${stamp}`}：${auto.lastResult}`),
      channels.length === 0
        ? null
        : React.createElement('div', { key: 'channels', className: 'dim-jh-badgeAutoChannels' },
          channels.map((entry, index) => React.createElement('span', {
            key: `${entry.provider}-${index}`,
            className: 'dim-jh-badgeAutoChannel',
          }, `${providerLabel(entry.provider)} ${entry.text}`))),
    ]);
  }

  /** 脚注：停用账号数、失败账号数与「显示的是旧读数」提示。 */
  /**
   * 积分页的**脚注**（停用账号数 / 读取失败数 / 刷新失败提示）。
   *
   * ⚠️ 2026-11-18 从 `renderFoot` 改名：拆分页签后它只属于「积分」页
   *    （这三件事都是关于**余额读数**的，与签到无关）。
   *    名字带 `Credits` 是为了让「它该出现在哪个页签」在调用点一眼可见。
   */
  function renderCreditsFoot() {
    const parts = [];
    if (value?.disabledCount > 0) parts.push(`另有 ${value.disabledCount} 个账号已停用，未计入`);
    // ⚠️ 优先复用 `incompleteNote` 那句话：同一个事实（有几个账号没读到）在两个
    // 界面各写一份措辞，改一处就会出现「胶囊说A、弹窗说B」的偏差。
    // 只有积分模式才有那句话（窗口/套餐不是合计），故其余模式保留简写。
    if (view.failedCount > 0) parts.push(view.incompleteNote === '' ? `${view.failedCount} 个账号读取失败` : view.incompleteNote);
    if (failed && snapshot !== null) parts.push('本次刷新失败，显示的是上一次读数');
    if (parts.length === 0) return null;
    return React.createElement('div', { key: 'foot', className: 'dim-jh-badgeFoot' }, parts.join(' · '));
  }
}

/** 一个账号的余额行（数值 + 单位）。 */
/**
 * 账号行**总额**的文本（用户 2026-11-18：「把总积分写成总xx……积分只表达到小数点两位」）。
 *
 * ## 与 balanceLine 的分工
 *
 * | 函数 | 形态 | 用在哪 |
 * |---|---|---|
 * | balanceLine | `39829.81积分`（带单位） | 折叠态胶囊 / 其它出口 |
 * | totalCreditsText（本函数） | `39829.81`（**不带单位**，调用方加「总」前缀） | 弹窗账号行 |
 *
 * ⚠️ 用户明确「不需要带积分单位」⇒ 本函数**只回数字**。
 *
 * ## 三档特殊情形
 *
 * 1. **配额窗口（Gemini）**：没有「总额」这个概念（是并行百分比）⇒ 原样返回
 *    formatQuotaLine 的结果，**不加「总」**（调用方用 `总` 前缀会读成
 *    「总5小时 6%」——那是错的）。故这里返回带标记的对象形态不可行，
 *    改为**返回 null**，调用方据此不加前缀、直接显示 balanceLine。
 * 2. **token 单位**：走 formatTokens（94.54M），本身已是短形态 ⇒ 原样用。
 * 3. **其它（积分）**：走 formatAmountShort（方案 B：不补尾 0）⇒ 正是用户要的。
 */
function totalCreditsText(balance) {
  const packages = balance.packages || [];
  const unit = packages.find((pkg) => pkg && pkg.unit)?.unit;
  // 配额窗口：没有「总额」语义 ⇒ 返回 null 让调用方退化成 balanceLine
  if (unit === QUOTA_UNIT) return null;
  // token 走既有的紧凑格式（94.54M），积分走方案 B
  if (unit === 'token') return formatUnits(balance.total, unit) ?? '0';
  return formatAmountShort(balance.total) === '' ? '0' : formatAmountShort(balance.total);
}

/**
 * ⚠️ `sumAvailableCredits` 已搬到 `./badge-model.js`（2026-11-18）。
 *
 * 搬走的理由只有一个：**这个文件 import 不了进 vitest** —— 首行的
 * `import * as React from 'react'` 指向 esbuild external，本仓 `node_modules` 没有
 * react ⇒ 任何 import 本文件的测试都跑不起来 ⇒ 这里每个纯计算都是「改坏了全绿」。
 * 对抗审计实测：把 `return seen ? total : null` 改成 `return null`（「可用积分」
 * 永远不显示）**三个 spec 全绿**。搬过去后可写行为级用例（见
 * `tests/unit/badge-model.spec.ts` 的 `sumAvailableCredits` 段）。
 */

function balanceLine(balance) {
  const packages = balance.packages || [];
  const unit = packages.find((pkg) => pkg && pkg.unit)?.unit;
  /**
   * ⚠️ 配额窗口（Gemini）**不显示均值 + 「额度」**，而是逐窗口百分比。
   *
   * 「94.50 额度」这个形状是错的：94.50 是两个窗口剩余比例的均值，
   * 上游根本没有这个数，而「额度」这个标签下它会被读成 94.5 个额度。
   * 逐窗口列出来才是这份读数本来的形状（与设置页账号卡片同一函数）。
   */
  const quota = formatQuotaLine(packages, unit);
  if (quota !== null) return quota;
  const text = formatUnits(balance.total, unit) ?? '0';
  // ⚠️ 数值与单位之间**不留空格**（`94.54MToken` / `441.78积分`）：与
  //   `badge-model.js` 的折叠态读数、`formatClaimGains` 的领取文案统一
  //   （2026-10-05 复审：本行原为 `${text} ${unitLabel(unit)}`，带空格）。
  return `${text}${unitLabel(unit)}`;
}

/**
 * 分桶**分段**（当日池优先，其次按到期分三档带色）。
 *
 * ⚠️ 与设置页账号卡片**同一套口径、同一批函数**（`credit-expiry.js`）：
 * 两处若各算各的，用户会看到「卡片说临期 55、徽标说长期 55」这种无法解释的偏差。
 * `now` 在渲染这一刻现取 —— 分桶是时间的函数，缓存它会让越线的包继续算长期。
 *
 * @returns `[{ key, text, tone, countdown? }]`。当日池（loomy / raccoon）走
 *   `formatPoolSplitLine` 的单串口径（那两家的池没有到期维度），统一包成
 *   **无色的 `muted` 段**；到期分桶走 `expirySplitParts` 的**三档带色**分段。
 */
function splitParts(balance, windowDays, provider, imminentDays) {
  const packages = balance.packages || [];
  const unit = packages.find((pkg) => pkg && pkg.unit)?.unit;
  /**
   * 配额窗口（Gemini）：灰色小字显示**各窗口的重置倒计时**。
   *
   * 它替代了本行的原职责（「长期 / 临时」分桶）：配额包没有 `deductionEndTime`，
   * 也不是「每日池」，两条分桶路径都不命中 ⇒ 原先这一行恒为空。
   * 而对配额读数来说，用户唯一需要补的信息正是「这个窗口什么时候回来」——
   * 剩下的百分比本身已经在主行里逐窗口列出来了。
   */
  if (unit === QUOTA_UNIT) {
    const parts = [];
    for (const pkg of packages) {
      if (!pkg) continue;
      const left = quotaResetsIn(pkg.cycleEndTime);
      if (left.length > 0) parts.push({ key: pkg.name || 'unnamed', text: `${pkg.name || '未命名'} ${left}`, tone: 'muted' });
    }
    return parts;
  }
  const format = (value) => formatUnits(value, unit);
  const poolText = formatPoolSplitLine(packages, format, provider === 'loomy' ? '永久' : '长期');
  // 当日池（loomy / raccoon）：池按名字分，没有到期维度 ⇒ 单段无色。
  if (poolText !== null) return [{ key: 'pool', text: poolText, tone: 'muted' }];
  // 其余渠道：按到期时间分**三档**，逐段带色（永久绿 / 长期黄 / 临期红 + 倒计时）。
  const now = Date.now();
  /**
   * ⚠️⚠️ **两个消费者必须同时改**（2026-11-14 正向审计 P3-⑤）：设置页账号卡片
   * （`jet-hub.js` 的 `CreditBalanceRow`）与**本弹窗**是两套独立渲染代码。
   * 只给卡片传 `expiryDateHints` 会让两处对同一份数据说不同的话（卡片有
   * 「最早 X月X日到期」、弹窗没有），而两处都是用户能同时看到的。
   */
  const parts = expirySplitParts(
    splitCreditsByExpiry(packages, windowDays, now, imminentDays),
    format,
    now,
    expiryDateHints(packages, windowDays, now, imminentDays),
  );
  /**
   * **独立池**（AStudio 星火积分等）追加一段无色说明。
   *
   * ⚠️ 为什么这里也要加（2026-10-21 真实缺陷）：设置页的账号卡片（`jet-hub.js`
   *    的 `CreditBalanceRow`）与**本弹窗**是**两套独立渲染代码** —— 前者改了
   *    后者没改，用户看到「设置页有、徽标弹窗没有」。本仓反复记录过这种
   *    「同一语义两处渲染」的漂移，故两处必须同时改。
   *
   * ⚠️ `splitCreditsByExpiry` 已把独立池**摘出**三档（不进 `permanent`），
   *    故这里从 `packages` 现算，不能从 `split` 里取。
   */
  const exclusive = exclusivePoolRemainingOf(packages);
  if (exclusive > 0) {
    parts.push({ key: 'exclusive', text: `另有 ${format(exclusive)} 专属（不计入）`, tone: 'muted' });
  }
  return parts;
}

/**
 * 分桶文案（纯字符串，供不支持分段的调用方/测试复用）。
 *
 * ⚠️ 与 `splitParts` **同源**：把分段重新拼成一行，避免两处各写一套判据。
 */
function splitLine(balance, windowDays, provider, imminentDays) {
  return splitParts(balance, windowDays, provider, imminentDays)
    .map((part) => (part.countdown === undefined ? part.text : `${part.text}（${part.countdown}）`))
    .join(' · ');
}

/**
 * 千问今日任务进度摘要：只读后端显式字段 taskProgress / actionRequired。
 * 入参为 RpcCreditsClaimAccountResult[]；旧宿主或非千问结果无有效字段时返回 ''。
 * 纯函数（不引用外部变量），导出供单测直接抽取验证。
 * 只读 taskProgress.doneToday、taskProgress.serverQuotaFull 与 actionRequired，不用 quotaFull 驱动文案后缀：
 * - 有效条目为 taskProgress.doneToday 为有限 number 的条目；无有效条目返回 ''。
 * - maxDone 取所有有效条目 Math.max(0, Math.trunc(doneToday)) 的最大值（下限夹到 0）。
 * - anyServerFull 为任一有效条目 serverQuotaFull === true；anyAction 为任一条目 actionRequired === true。
 * - anyServerFull 且 maxDone >= 1 → 「千问今日任务 X/3」；anyServerFull 且 maxDone === 0 → 「千问今日任务已满额（服务端确认）」。
 * - 非 anyServerFull → 恒为「千问今日任务 X/3」（哪怕 X >= 3 也不加本地已达上限后缀）。
 * - anyAction 为 true 时统一追加「（还有任务需在官方客户端完成）」，否则无后缀。
 */
export function qwenworkProgressNote(results) {
  if (!Array.isArray(results)) return '';
  let maxDone = 0;
  let hasEntry = false;
  let anyServerFull = false;
  let anyAction = false;
  let dailyQuota = 3;
  let hasDailyQuota = false;
  for (const item of results) {
    const outcome = item?.outcome ?? item;
    const progress = outcome?.taskProgress ?? item?.taskProgress;
    if (!progress || typeof progress.doneToday !== 'number' || !Number.isFinite(progress.doneToday)) continue;
    hasEntry = true;
    if (!hasDailyQuota && typeof progress.dailyQuota === 'number' && Number.isInteger(progress.dailyQuota) && progress.dailyQuota > 0) {
      dailyQuota = progress.dailyQuota;
      hasDailyQuota = true;
    }
    const entryDone = Math.max(0, Math.trunc(progress.doneToday));
    if (entryDone > maxDone) maxDone = entryDone;
    if (progress.serverQuotaFull === true) anyServerFull = true;
    if (outcome?.actionRequired === true || item?.actionRequired === true || progress.actionRequired === true) anyAction = true;
  }
  if (!hasEntry) return '';
  /**
   * ⚠️⚠️ **`serverQuotaFull` 必须压过 `doneToday`**（双审 P2，2026-12-28）：
   * 原写法只在 `maxDone === 0` 时才说「已满额（服务端确认）」，于是
   * 「服务端确认满额 + doneToday=1/2」时摘要显示 `1/3`、`2/3` —— 用户的真实状态
   * （已满额）被一个**可能陈旧的本地计数**盖掉；而 `jet-hub` 明细又只读 doneToday，
   * 两块面板于是自相矛盾（摘要说满额、详情说 0/3）。
   * 现在：只要任一账号确认满额 ⇒ 先给「服务端确认满额」，有精确数就跟在后面。
   */
  const text = anyServerFull
    ? (maxDone > 0
        ? '千问今日任务 ' + maxDone + '/' + dailyQuota + '（服务端确认满额）'
        : '千问今日任务已满额（服务端确认）')
    : '千问今日任务 ' + maxDone + '/' + dailyQuota;
  return anyAction ? text + '（还有任务需在官方客户端完成）' : text;
}

/**
 * 从 inactive 总数中只扣除带有效 taskProgress（doneToday 为有限数值）的条数。
 * 纯函数（不引用外部变量），供 summarizeClaim 与 onClaimAll 共用。
 */
export function nonProgressInactiveCount(results, inactiveTotal) {
  const list = Array.isArray(results) ? results : [];
  let k = 0;
  for (const row of list) {
    if (row?.outcome?.kind !== 'inactive') continue;
    const done = row?.outcome?.taskProgress?.doneToday;
    if (typeof done === 'number' && Number.isFinite(done)) k += 1;
  }
  return Math.max(0, Math.trunc(inactiveTotal || 0) - k);
}

/**
 * 单渠道签到结果 → `{ tone, text, notes }`。
 *
 * 宿主返回的是 `{ results, summary }`（逐账号四态 `ClaimOutcome` + 汇总），
 * 这里按用户最关心的顺序给一句话：本次领到多少 → 已领过几个 → 活动未开启 → 几个失败。
 *
 * ⚠️ **每个非零计数都要出现**：早期只判 claimed / alreadyClaimed / failed，
 * 于是「活动未开启」（`inactive > 0`）整条消失，用户以为那个渠道没执行。
 * ⚠️ 幂等判据在各渠道的响应体里（不是 HTTP 状态码），故「已领过」是**成功**语义，
 * 不能与失败混为一谈。
 */
function summarizeClaim(result) {
  const summary = result?.summary;
  if (summary === undefined) return { tone: 'ok', text: '签到完成', notes: [] };
  const parts = [];
  if (summary.claimed > 0) {
    // ★ 单位感知（2026-10-04，真实缺陷）：原先写 `共 +${summary.totalCredit} 积分`，
    //   把 ZCode 的 token 标成了积分。`totalByUnit` 缺省时回落到「按积分」，
    //   以兼容旧宿主响应（与 `coversToday` 的兜底同思路）。
    const amount = formatClaimGains(
      summary.totalByUnit || { credit: Number(summary.totalCredit) || 0, token: 0 },
    );
    parts.push(amount === null
      ? `${summary.claimed} 个账号领取成功`
      : `${summary.claimed} 个账号领取成功，共 ${amount}`);
  }
  /**
   * ⚠️ 按 **provider 门控**（双审 P4）：`summarizeClaim(result)` 不知道来源渠道，
   * 而 `qwenworkProgressNote` 的文案写死了「千问」。虽然目前只有千问产出 `taskProgress`，
   * 但一旦别的渠道复用该字段，摘要就会给他们也贴上「千问今日任务」。
   * ⇒ 只在结果里确实出现千问账号时才算这条 note。
   */
  const note = (result?.results || []).some((row) => {
    const provider = row?.provider ?? row?.outcome?.provider;
    // provider 未知（老宿主/纯函数调用）时**不排除** —— 只有明确是「别的渠道」才跳过，
    // 否则老宿主会突然看不到千问进度（那是行为回退，不是加固）。
    return provider === undefined || provider === 'qwenwork' || provider === 'qwenworkintl';
  })
    ? qwenworkProgressNote(result?.results)
    : '';
  if (summary.alreadyClaimed > 0) parts.push(`${summary.alreadyClaimed} 个今天已领`);
  // 只扣除带有效 taskProgress 的 inactive，普通 inactive 计数不能被整段抹掉。
  const inactiveCount = nonProgressInactiveCount(result?.results, summary.inactive);
  if (summary.inactive > 0 && inactiveCount > 0) parts.push(`${inactiveCount} 个活动未开启`);
  if (summary.failed > 0) {
    const reason = (result.results || []).find((row) => row?.outcome?.kind === 'failed')?.outcome?.message;
    parts.push(`${summary.failed} 个失败${reason ? `：${reason}` : ''}`);
  }
  const notes = (result?.results || [])
    .map((row) => row?.outcome)
    .filter((outcome) => outcome?.actionRequired === true && typeof outcome.message === 'string' && outcome.message.length > 0)
    .map((outcome) => outcome.message)
    .filter((message, index, all) => all.indexOf(message) === index);
  if (note) parts.push(note);
  return {
    tone: summary.failed > 0 || notes.length > 0 ? 'warn' : 'ok',
    text: parts.length === 0 ? '签到完成（无可领取的账号）' : parts.join('；'),
    notes,
  };
}

/**
 * 展开态的完整徽标组件，仅供行为级单测真正渲染（PR #286 双审 F5 / M20·M21）。
 *
 * ⚠️ 不是公共 API：客户端 bundle 内部使用，外部不要依赖。导出它是因为
 * 「`row.balance === null` 时 muted/warn 的 `data-tone` 与文案」只能在真实
 * 渲染的完整组件里验证 —— 源码文本断言挡不住 `!row.error` 之类的条件被删。
 */
export const __usageBadgeActiveForTest = UsageBadgeActive;
