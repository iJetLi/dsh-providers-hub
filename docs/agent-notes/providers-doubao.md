# 豆包（Doubao）provider 实测笔记

> 2026-11-03 接入。签到/登录全部真机实测；本文件记录**与直觉相反**的坑，
> 与设计文档冲突时**以本文件为准**。

## 1. 协议事实（全部真机实测）

| 项 | 值 |
|---|---|
| 签到领取 | `POST https://www.doubao.com/alice/ug/campaign/landing/checkin`，body `{"scene":"pc_incentive_task_mvp_v3"}`，公共 query 见 `src/doubao.ts` 的 `doubaoCheckinQuery` |
| 成功响应 | `{data:{checked_in:true,checkin_date,continuous_days,idempotent:true,reward_amount:200,reward_status:3},code:0}` |
| 签到状态 | `POST /alice/ug/campaign/landing/get`（同 scene；`code:0` 但 `main_page_info.buttons:[]` = 该账号**不在投放范围**） |
| 鉴权 | **纯 cookie**（`sessionid`/`sid_tt`/`ttwid` 等），无 Authorization |
| 签名 | query 的 **`a_bogus`**（不是 header `X-Bogus`！），由页面上下文 `window.bdms.frontierSign({'X-MS-STUB':''})['X-Bogus']` 生成 |
| 请求头 | `Agw-Js-Conv: str`、UA 带 `SamanthaDoubao/x.x` |

## 2. ⚠️⚠️ 关键坑

### 2.1 `a_bogus` 只能在豆包页面上下文产出

字节反爬签名，闭源含环境指纹。**纯 Node fetch 裸调恒 `710010702 系统错误`**
（哪怕 cookie/公共 query 全对）。实测可行路径：起 Chromium（任意 Chrome 即可，
**不需要豆包内核**）加载 `www.doubao.com/chat/`，页面里 `bdms` 就绪后签名。

### 2.2 ⚠️⚠️ 账号隔离的第一版是**假隔离**（真实缺陷，已修）

初版挂豆包客户端 `User Data` + 页面脚本 `credentials:'include'`：
- `credential.cookie` **根本没用上**（浏览器自动带 profile 的 cookie）；
- 所有账号的签到都打在「客户端当前登录的那个号」上。

**修法（支点验证过）**：独立临时 profile（`mkdtemp`）+ `Network.setCookie`
逐条注入**该账号**的 cookie + query 用**该账号**的 deviceId/webId。
多账号实测：A/B 两号的 deviceId 实测不同（`verify_mw0tswwg_…` vs
`verify_mw0u7kbq_…`），A 号签到返回 A 的连续天数，B 号按 B 身份被服务端
评估（不在投放范围）——身份归属正确。

### 2.3 ⚠️⚠️ `710010702` 的真实语义（三轮对照实验定案）

**不是「系统错误」**。2026-11-03 多轮对照实验的证据链：

| 实验 | 环境 | 设备号 | checkin 结果 |
|---|---|---|---|
| 几小时前 | A 客户端 User Data（活 cookie） | 真实注册号 | **成功 +200** |
| 当晚 | 同一环境、同一账号、活 cookie | 真实注册号 | 710010702 |
| 当晚 | 同一环境、同一账号 | **页面正在用的**注册号 | 710010702 |
| 当晚 | 同一环境 | 派生新号 | 710010702 |
| 当晚 | B 账号（全新） | 任何号 | 710010702 |

且 `landing/get` 对所有组合都回 `code:0` 但活动内容**全空**（`chosen_type:0`、`buttons:[]`）；
本地缓存的活动快照 `phase:"settled"`。

**结论**：710010702 = **当前没有可领的签到活动**（当日名额发完 / 活动收摊 /
未对该账号投放——三者对用户动作相同）。与账号、cookie、签名、设备号**都无关**
（活 cookie + 页面正在用的真实设备号也报）。已分类为 `inactive`，
不按网络故障排查。

### 2.4 ⚠️⚠️ 设备身份必须「确定性派生 + 每账号一套」（TRAE/Qoder 同款纪律）

**为什么不能拿登录会话的 `s_v_web_id` / `ttwid` 当设备号**：
- `s_v_web_id` 是 `verify_…` 前缀的**预验证 id**，服务端没注册过；
- `ttwid` 是 URL 编码串，不是数字设备号；
- 官方 query 用的是 **19 位数字**的 `device_id` / `web_id` / `tea_uuid`。

**落地**（`src/doubao.ts`）：
- `doubaoDerivedDeviceIdentity(accountKey)`：SHA-256 seededStream 派生
  19 位数字（算法与 `src/trae.ts` 的 `deriveDeviceId15` 同源），
  `accountKey` = `sessionid`（账号稳定标识）⇒ 每账号一套、跨日稳定；
- `isRegisteredDeviceShape`：凭据里存的显式设备号**只有 15–21 位纯数字才算数**
  （verify 前缀 / 含 `%`/`|` 一律判无效回落派生）；
- 登录落库只存 `accountKey`，不再存 verify 形态 id。

**为什么仍然做**（即使 2.3 证明设备不是 710010702 的直接原因）：
TRAE（同天两账号共用 device_id 被「该设备已签到」拦截，`src/trae.ts` 实测）
与 Qoder（缺 machine 头族 ⇒ 服务端不下发活动，`src/qoder-machine.ts` 消融表）
都记录了**真实的设备维度限制**。豆包的活动系统是同一族（字节 UG campaign），
设备维度迟早会被启用；每账号独立设备号是结构性防御，无副作用。

### 2.5 两步签到：landing/get **不能**用来短路

实测**已签账号**的 `landing/get` 也回空活动（签完当天就没有可领对象）。
若「无活动就不发 checkin」，会把「今天已签」误报成「没有活动」。
⇒ `landing/get` 只查状态（丰富文案/诊断），**checkin 始终发**（幂等：
已签回 `checked_in:true, idempotent:true`）。

### 2.6 登录：扫码会话落池（不走登录 API）

豆包登录页 = 打开 `www.doubao.com/chat/` → 点「登录」→ **页面内弹二维码模态框**
（不是独立登录页）→ 手机豆包 App 扫 → `.doubao.com` 种 `sessionid`。

实现（`src/doubao-login.ts`）：可见 Chromium + **一次性 profile**（每账号
天然独立设备身份）→ 自动点「登录」弹码 → 浏览器级 `Storage.getCookies`
（不需要 sessionId，可读 HttpOnly —— kukuai 笔记 §5.4.5 同款结论）轮询
`sessionid` 出现即成功 → 全量 cookie + deviceId（`s_v_web_id`）+ webId
（`ttwid`）落池。

### 2.7 cookie 解密链（一次性取证用）

豆包客户端 `User Data` 是 Chromium 147 标准 v10 加密：
`Local State` 的 `os_crypt.encrypted_key` → DPAPI 解出 32 字节主密钥 →
cookie `v10|nonce(12)|cipher|tag(16)` AES-256-GCM，**明文前有 32 字节
SHA256(host) 前缀要剥掉**（Chrome 130+）。客户端运行时 Cookies 文件被
独占锁（连共享读都不给），要复制需先关客户端。

## 3. 接线清单（缺一处即静默失效）

- `src/doubao.ts`（凭据模型 + 端点常量 + query 构造）
- `src/doubao-credits.ts`（余额如实 `null` + 签到薄壳）
- `src/doubao-signin.ts`（CDP 会话：独立 profile + 注入账号 cookie + bdms 签名）
- `src/doubao-login.ts`（扫码登录会话落池）
- `src/provider-registry.ts`（`doubao`：`channel:false`、`autoCheckinExcluded:true`、
  `rateLimit:false`、`credits:{balance:true,dailyCheckin:true}`）
- `src/provider-credits.ts`（credits 表 `doubao` 项）
- `src/jet-hub-rpc.ts`（`account.create` browser 分支 + `login.poll` 分派 +
  sessionid 指纹判重 + `doubaoLoginInFlight` 表）
- `plugin-src/client/jet-hub.js`（doubao 新建账号分支：直接 `mode:'browser'` + `startLoginPoll`）
- `plugin-src/client/provider-icons.js` + `jet-hub-styles.js`（图标）
- 守卫 spec 计数：registry 26 条 / autoCheckinExcluded `['zcode','doubao']` /
  rateLimit:false 名单 +doubao / credits 表集合 20

## 4. 端到端验证记录（2026-11-03）

1. 账号 A（客户端登录态解密）：独立 profile + 注入 32 条 cookie →
   **签到成功 +200（连续 2 天）**，重复调用幂等。
2. 账号 A（扫码登录产出凭据）：同链路 → **签到成功 +200（连续 2 天）**。
3. 账号 B（扫码登录）：deviceId/webId 与 A 完全不同 → 服务端按 B 身份评估，
   `inactive`（不在投放范围）——隔离正确。
4. 守卫：10 spec 472 全绿；`tsc --noEmit` 0 错误。

## 5. ⚠️⚠️ 浏览器探测：候选链必须跨平台（Gitee issue IKV5HC，2026-11-13 修）

### 5.1 症状与根因

macOS 14 用户点「+ 新建账号」/「重新读取」只看到

```
登录失败：豆包登录需要本机有 Chromium 内核浏览器（Chrome / 豆包客户端），未找到可执行文件。
```

而他的 Mac 上 **Chrome 装得好好的**。根因：`doubaoLoginBrowserExecutable()` 与
`doubaoSigninBrowserExecutable()` 的候选链**逐条都是 Windows 路径** ——

```ts
process.env.DSH_DOUBAO_BROWSER_PATH,
'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
join(process.env['ProgramFiles'] ?? 'C:\\Program Files', ...),
join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData','Local'), ...),
'D:\\Program File\\Doubao\\app\\Doubao.exe',
```

—— 在 macOS / Linux 上 `existsSync` 一条都不命中 ⇒ `return undefined` ⇒
`DoubaoLoginSession.open()` 抛「未找到可执行文件」。

### 5.2 为什么必须「兜到 `findBrowserExecutable()`」而不是自己加几条 mac 路径

本仓其余四家浏览器登录**全都是**这个形状：

| 文件 | 行 | 形状 |
|---|---|---|
| `src/baizhi-browser-login.ts` | 246 | `deps.executablePath ?? (deps.resolveBrowser ?? findBrowserExecutable)()` |
| `src/magicrew-browser-login.ts` | 879 | 同上 |
| `src/marvis-browser-login.ts` | 299 | 同上 |
| `src/monkeycode-browser-login.ts` | 294 | 同上（52 是 `import` 行，别抄错） |

⇒ 豆包是**唯一漏掉**的那个。自己再抄一份 macOS 路径 = 造第二份口径
（`docs/agent-notes/misc.md` 的「一文件两套同义判据」），而 `chromium-session.ts`
的 `browserCandidates()` 已经覆盖 macOS 的 `.app` 包（Chrome / Chromium / Edge /
Brave，且**必须**用 `posix.join` —— 用 `join` 会在 Windows 上拼出
`/Applications\Google Chrome.app\…`，Issue IKJKNT 的成因之一）、Linux 的
`/usr/bin` 与 `/opt` 下的固定路径 + snap / flatpak 的 `exports/bin/`、Windows 的
scoop / Edge / Chromium。

⚠️ **Linux 侧刻意不列 AppStream 元数据目录**（`…/flatpak/appstream/…`）：
判据只有 `existsSync`、不做「能不能执行」，列了会「探测成功 → spawn 时 EACCES」，
**比不列更糟**（`src/chromium-session.ts:726-732`，反例锁在
`tests/unit/zcode-browser-linux.spec.ts`）。我第一版抄了句「Linux 的 AppStream 元数据」，
是**错的**，已删。

### 5.3 修法的两个要点

1. **顺序**：本项目自己的候选链**在前**（`DSH_DOUBAO_BROWSER_PATH` 仍最优先、
   豆包客户端内核仍排在通用 Chrome 之前），跨平台探测只在「前五条一条都不存在」
   时才走到 ⇒ **原本就能解析成功的 Windows 用户，解析结果逐字节不变**。
   ⚠️ 反过来说：**原本五条都不存在的那批用户（正是修复目标）结果会变** ——
   从「`undefined` ⇒ 报错」变成「命中跨平台探测」。「不变」只能限定在前一种人群。
2. **两个函数一起改**：`doubaoLoginBrowserExecutable` 与
   `doubaoSigninBrowserExecutable` 是**两份**候选链（历史原因），只修登录会变成
   「扫码能进、签到照样报错」，症状与「豆包今天没活动」同形。

### 5.4 可测性：`findBrowserExecutable` 必须能注入

开发机与 CI 都是 Windows ⇒ `platform === 'darwin'` 那条分支**结构上不可测**
（会静默烂掉，这是 IKJKNT 的老账）。故给两处都加了可选入参
`BrowserLookup { platform?, env?, home?, exists? }`（`findBrowserExecutable`
本就有同名字段透传给 `browserCandidates`，本次只是把它**提到签名上**并抽成
具名类型 `BrowserLookup`）：

```ts
findBrowserExecutable({ platform: 'darwin', env: {}, home: '/Users/jet',
                        exists: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
```

⚠️ 反向教训：**不注入 `exists` 时本机（装了 Chrome）恒能命中** ⇒「什么都没找到
⇒ `undefined`」那一格在本机**恒为假**，想测只能注入。变异实测：把
`findBrowserExecutable(lookup)` 改回无参调用，三条用例同时红（本机 scoop
chromium 被当成「找到了」）。

### 5.5 顺手修的第三条：自动点击「登录」只发 `click`

`clickLoginButton()` 原本是 `if (loginEl) loginEl.click()`。豆包登录按钮的
处理器挂在 `pointerdown` / `mousedown` 上（报障人实测），而
`HTMLElement.click()` **只派发 `click`**（`pointerdown` / `mousedown` /
`pointerup` / `mouseup` 一个都不发）⇒ 处理器不触发、二维码不弹，用户只能手点。

修法两级（判据抽到导出的 `clickDoubaoLoginButton`，返回**三态**
`'trusted' | 'synthetic' | 'not-found'` 以便单测区分）：

1. **受信任鼠标事件（首选）**：先 `Runtime.evaluate` 取按钮**中心点**，再
   `Input.dispatchMouseEvent` 发 `mousePressed` + `mouseReleased` ——
   浏览器进程派发的 `isTrusted === true` 事件，Chromium 会按标准顺序自行派生
   `pointerdown` / `mousedown` / `pointerup` / `mouseup` / `click`；
2. **合成事件（兜底）**：按钮存在但**拿不到盒子**（`0×0` / 被浮层裁掉）时，
   用 JS 按同一顺序 `dispatchEvent` 一整套。这些 `isTrusted === false`，但对
   「只监听事件、不校验 `isTrusted`」的页面足够。

⚠️ 返回三态而不是 `void` 是**故意的**：只断言「没抛错」的话，把整段换回
`loginEl.click()` 也照样绿（本仓「假绿」常客）⇒ 必须数
`Input.dispatchMouseEvent` 的调用次数与参数。

### 5.6 ⚠️⚠️ Windows 专属候选必须**按平台门控**（返工时踩出来的）

第一版只把跨平台兜底加在链尾、自有候选**原样保留**：解析正确了，但**提示文案在
macOS 上仍然出现 `chrome.exe`** —— 因为 `path.win32.isAbsolute('C:\\Program Files\\…')`
在任何平台都返回 `true`，过掉了 `browserNotFoundMessage` 里那条 `isAbsolute` 过滤。
结果正是 IKJKNT 的形态：Mac 用户照着「换/装 chrome.exe」的提示做，越做越懵。

修法：候选链拆成 `doubaoLoginCandidates(lookup)` / `doubaoSigninCandidates(lookup)`，
Windows 那四条包在 `platform === 'win32' ? [...] : []` 里；`DSH_DOUBAO_BROWSER_PATH`
**不门控**（任何平台都尊重用户覆盖）。解析结果**逐字不变**（非 Windows 上那几条
本来就命中不了），但语义自证、提示干净。

⚠️ 判据要**两侧都测**：`darwin` 提示含 `/Applications` 且 **不含** `chrome.exe`；
`win32` 提示含 `chrome.exe` 且不含 `/Applications`。只测一侧的话，「门控写成恒真」
和「门控整段删掉」都能蒙过 —— 变异 M9 就是这么被抓出来的。

### 5.7 ⚠️⚠️ 提示文案的守卫必须打在**消费者**上，不是纯函数的返回值上

`doubaoLoginBrowserHint()` 的返回值很容易测，但用户看到的是**抛出来的那条错误**：

```ts
if (exe === undefined)
  throw new Error('豆包登录需要本机有 Chromium 内核浏览器，未找到可执行文件。' + doubaoLoginBrowserHint())
```

把这行改回硬编码文案（或删掉 `+ doubaoLoginBrowserHint()`），纯函数用例**依然全绿**
而用户又回到旧提示 —— 这是本仓「守卫抓返回值、不抓消费者」的经典假绿形态
（同 `client-ui` 笔记里「循环指认」那条）。

所以另建 `tests/unit/doubao-browser-missing-hint.spec.ts`，手法：
1. `vi.mock('./chromium-session.js')` 把 `findBrowserExecutable` 换成恒 `undefined`
   （其余导出用 `importOriginal` 保真）；
2. 把 `process.platform` 临时 `defineProperty` 成 `darwin` —— 于是 Windows 专属候选被
   平台门控挡掉，`existsSync` **再也不可能**在本机（Windows 开发机）命中；
3. 断言**用户可见的文本**：`DoubaoLoginSession.open()` 的 reject 消息、
   `claimDoubaoDailyViaPage()` 返回的 `{ kind:'failed', message }`。

⚠️ 不 mock 就永远走不到「找不到」分支 —— 本机真装着 Chrome，这是这类「失败路径」
用例最常被写假的地方（`baizhi` 笔记里「`fetchImpl` 的 404 桩把所有请求拦掉」同型）。

### 5.8 守卫与变异

`tests/unit/doubao-browser-discovery.spec.ts`（**28 条**，分 5 个 describe）：

| describe | 条数 | 覆盖 |
|---|---|---|
| 跨平台发现 | 10 | 两个函数 × 6 格（macOS / Linux / Windows 存量不变 / 环境变量优先 / 都没有 ⇒ `undefined` / 真实 macOS 候选链首项）+ 2 条反向对照 + **Windows 内核 vs 通用兜底优先级** + **环境变量优先于兜底** |
| 提示文案 | 4 | darwin 含 `/Applications` 且**不含** `chrome.exe`；win32 反之；回显变量值与「（未设置）」；签到同款 |
| 相对路径 | 3 | `DSH_DOUBAO_BROWSER_PATH=xxx.exe` 不许被相对 CWD 命中（两个函数各 1）+ **两侧带空格 ⇒ 先 `trim()`** |
| 点击三态 | 8 | trusted（含 **sessionId 透传**）/ **NaN · Infinity 不许当坐标** / no-box ⇒ synthetic（**顺序靠把脚本真跑一遍**）/ **covered ⇒ synthetic** / **派发时按钮消失 ⇒ `not-found`** / not-found |
| 生产接线 | 1 | `clickLoginButton` 必须委托 `clickDoubaoLoginButton`，且代码里不许再出现 `loginEl.click()` |
`tests/unit/doubao-browser-missing-hint.spec.ts`（**2 条**）：两个消费者的错误文本。

**变异 13/13 有牙**（脚本 `D:/tmp/ikv5hc_mut3.py` + `ikv5hc_mut4.py`，每格
`[ANCHOR] count=1` + `[SELF] self=True` + `[RESTORE] restore=True` + 收尾 sha256 对账）：

| 编号 | 变异 | 失败原文（摘） |
|---|---|---|
| M1/M2 | 登录 / 签到的兜底改 `return undefined` | `expected undefined to be '/Applications/Google Chrome.app/Conte…'` |
| M3 | 兜底改 `findBrowserExecutable()`（丢 lookup） | `expected 'C:\Users\Jet\scoop\apps\chromium\curr…' to be '/Applications…'` |
| M4 | 删 `env[DOUBAO_BROWSER_ENV]` | `expected 'C:\Program Files\…' to be 'D:\tools\chrome.exe'` |
| M5 | 只发 `mousePressed` | `expected [ { …(2) } ] to have a length of 2 but got 1` |
| M6 | `buttons` 恒 0 | `expected { type: 'mousePressed', x: 100, …(4) } to match object { … }` |
| M7 | 删 `pointerdown` | `合成序列里缺少第 1 个事件: expected -1 to be greater than -1` |
| M8 | `not-found` 早退 `if (false && …)` | `expected 'synthetic' to be 'not-found'` |
| M9 | 平台门控失效（`=== 'win32'` → `true`） | `not to contain 'chrome.exe'` |
| M10/M13 | 两个**消费者**回退成旧硬编码文案 | `expected [Function] to throw error matching /DSH_DOUBAO_BROWSER_PATH/ but got '登录失败：…'` / `expected '未找到可用的浏览器 —— …' to contain 'DSH_DOUBAO_BROWSER_PATH'` |
| M11/M12 | 两条错误里不再追加 `*BrowserHint()` | 同上（`to contain 'DSH_DOUBAO_BROWSER_PATH'`） |

第二轮（审计驱动，脚本 `D:/tmp/ikv5hc_mut5.py`，**8/8 有牙**，判据含
`Test Files … failed` 与 `Tests … failed` **双读**，语法错会显示成 `no tests` 被单独识别）：

| 编号 | 变异 | 失败原文（摘） |
|---|---|---|
| M14 | 五个 `dispatchEvent` 各包 `if (false)`（文本还在、一发不发） | `五个事件必须按 … 实际派发: expected [] to deeply equal [ … ]` |
| M15 | `pointerup` 与 `mouseup` 换位（执行顺序错） | 同上（数组第 3、4 项互换） |
| M16 | 删 `Number.isFinite` | `NaN 不是可点的坐标: expected 'trusted' to be 'synthetic'` |
| M17 | 不看第二次求值返回值 | `expected 'synthetic' to be 'not-found'` |
| M18 | 环境变量不 `trim()` | `expected undefined to be '/opt/my-chrome'` |
| M19 | 项目候选链不判 `isAbsolute` | `expected 'audit-rel-chrome.exe' …`（相对 CWD 命中） |
| M20 | 鼠标事件不带 `sessionId` | `鼠标事件必须带页面 sessionId` |
| M21 | 跨平台兜底抢到项目候选链**之前** | 环境变量优先级那条红（scoop chromium 抢走覆盖值） |

### 5.9 一条**数据损失**教训（写在这里因为就发生在本轮的变异脚本里）

变异脚本收尾写了「把文件读回来再写回去」的兜底：

```python
for p in (LOGIN, SIGNIN):
    io.open(p, 'w', encoding='utf-8', newline='').write(io.open(p, 'w').read())
```

`open(..., 'w')` **先截断**，读回来是空串 ⇒ **两个源文件被清成 0 字节**，工作区里
未提交的那部分改动（`*BrowserHint` 与平台门控）全丢，只能从 `git checkout --` 回到
上一个提交再重新落地。教训：**任何「还原」都只能从内存变量回写**，绝不能在同一
表达式里既读又写同一个路径；并且每格结束就该 `[RESTORE] identical=True` 对账，
而不是只在收尾赌一把。

### 5.10 第二轮返工：**合成事件顺序必须「把脚本真跑一遍」**（对抗审计 P1-①）

第一版的顺序判据是纯文本：

```ts
const order = ['pointerdown', 'mousedown', …].map((name) => expression.indexOf(name))
expect([...order].sort((a, b) => a - b)).toEqual(order)   // ⚠️ 全 -1 时恒真
```

对抗审计实测**四个 bypass 全绿**：① 五个 `dispatchEvent` 各包 `if (false)`；
② 事件名只写在注释里；③ 源码顺序对、执行用 `[4,3,2,1,0]` 反索引；
④ 五个字面量塞进一个没人用的对象。而「把序列搬进 helper」这种**合法重构**却会
**假红**。而且当 `order` 全是 `-1` 时 `[...order].sort()` 与 `order` 相等 ⇒
`toEqual` **恒真**（这行判据自己就是假绿源）。

修法：**执行原文**。合成事件是「一整段交给 `Runtime.evaluate` 的字符串」，
所以用例把它放进最小沙箱跑一次，记录 `dispatchEvent` 的**实参顺序**：

```ts
function runSyntheticScript(expression: string): string[] {
  const seen: string[] = []
  const loginEl = {
    textContent: '登录',
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }),
    dispatchEvent: (event: { kind: string }) => { seen.push(event.kind); return true },
  }
  const document = { querySelectorAll: () => [loginEl] }
  class FakePointerEvent { constructor(type: string) { this.kind = `pointer:${type}` } }
  class FakeMouseEvent { constructor(type: string) { this.kind = type } }
  const run = new Function('document', 'PointerEvent', 'MouseEvent', `return ${expression}`)
  run(document, FakePointerEvent, FakeMouseEvent)
  return seen
}
```

断言 `toEqual(['pointer:pointerdown', 'mousedown', 'pointer:pointerup', 'mouseup', 'click'])`
⇒ 上面四个 bypass 全红、合法重构保持绿。**「能跑的就别只比文本」**。
（同源教训见 `docs/agent-notes/client-ui.md` 的 `if (false)` 短路与 PR #69 的
`useMemo` deps 未声明 —— 文本断言永远挡不住「留着但失效」。）

同时按审计补掉的三处**客户端行为**坑：

1. **遮挡**：受信任点击打在**坐标**上，被浮层盖住时事件落到浮层、按钮零事件，
   旧代码照样报 `'trusted'` ⇒ 求值时加 `document.elementFromPoint(cx, cy)`
   判「命中的是不是按钮自己」，不是就返回 `'covered'` 退回合成事件序列
   （合成事件 `dispatchEvent` 到元素本身，能绕过遮挡）。
2. **`NaN` / `Infinity`**：`typeof NaN === 'number'` 照样过 ⇒ 必须 `Number.isFinite`。
3. **派发时按钮已消失**（二维码自动刷新会换掉按钮）：不看第二次求值的返回值就会
   log「已用合成事件序列点击」而**实际零派发** ⇒ 必须 `!== true` 就返回 `'not-found'`。

以及一处方法论：**「套件级失败」不是「断言有牙」**。审计把 `try {` 留着只删
`catch` ⇒ 语法错 ⇒ 整个文件 `no tests`，而只读 `assertionResults` 的抽取器会把它
记成 GREEN。变异脚本必须**同读** `Tests … failed` 与 `Test Files … failed`
（本次脚本用 `Test Files (\d+) failed` + `Tests (\d+) failed` 双判据，
并对 `no tests` 单独判 `INVALID-SYNTAX`）。

## 3. 供应商开关：豆包**曾经关不掉**（2026-11-15 修复）

### 3.1 症状

设置页标题行最右的「供应商开关」（`role="switch"`）对豆包**点不动**：
灰显、hover 提示「该供应商没有可关闭的模型」。用户报障原文：「豆包无法关闭」。

### 3.2 因果链（两侧判据同时错）

| 层 | 判据 | 对豆包的结果 |
|---|---|---|
| 宿主 `provider.status` | `closed = total > 0 && disabled === total`（派生腿）＋ `closedByIntent`（意图腿） | 豆包 `channel: false`、**没有 `modelAdapters` 条目** ⇒ `total === 0` ⇒ 派生腿恒 `false`；意图腿还没写过 ⇒ `closed: false` |
| 客户端 `providerSwitchState()` | `models.total === 0` ⇒ `{checked:true, disabled:true, reason:'该供应商没有可关闭的模型'}` | 开关置灰，`onClick` 里 `aria-disabled` 早退 ⇒ **点不动** |
| 宿主 `provider.setEnabled(false)` | `catalog.ids.length === 0` ⇒ `bad-request: 该供应商没有可关闭的模型，未做任何变更` | 即使强行调用，**一个字节都不落**（账号不停、意图不写） |

⇒ 三处叠加成「**永远关不掉**」：分组永远留在「已打开」、豆包账号永远 `enabled: true`
（签到链路照常跑），而 UI 给的理由指向一个**根本不存在**的模型列表。

### 3.3 修法（两侧必须一起翻，缺一侧仍是死锁）

- **宿主** `src/jet-hub-rpc.ts` 的 `provider.setEnabled` 关闭分支：`ids.length === 0`
  **不再拒绝**，继续走 `pool.writeModelsWithProviderClosed(provider, [], true)` ——
  空数组分支不深拷贝 `modelCache`，**只落关闭意图**，仍与黑名单同一次落盘
  （IKP8OF 的原子性约定不破）。`remoteError` / `notReady` 两条拒绝**保持原样**
  （那两种是「目录还没读准」，落意图会打开「关闭后仍可选」的窗口）。
- **客户端** `plugin-src/client/provider-toggle.js` 的 `providerSwitchState()`：
  删掉 `total <= 0 ⇒ disabled` 那条分支（`total` 局部变量随之删除）。
  判据顺序不变：`closed === true` 仍在最前（IKP8OF：已关闭必须永远可点开）。

关闭的语义始终是三件事：**停用账号 + 关掉目录里的全部模型 + 落关闭意图**。
目录为空时中间那条腿是**空操作**（0 个 id 要写），账号与意图两件照样成立 ——
与打开方向对称（`provider.setEnabled(true)` 根本不读目录，纯本地清黑名单 + 清意图）。

### 3.4 回归锚点

- `tests/unit/provider-toggle.spec.ts`：「没有任何模型 ⇒ 仍可点关闭」+
  `providerSwitchRows` 的空目录行不再禁用。
- `tests/unit/jet-hub-rpc.spec.ts`：「远端为空且适配器缺失 ⇒ 仍可关闭」，
  同一用例里再查 `provider.status` 必须靠**意图腿**报 `closed: true`
  （否则开关会弹回「已打开」，又是「关不掉」）。

## 4. ⚠️⚠️ 真机第二轮：`no adapter registered for provider "doubao"`（2026-11-15）

第一轮修完（§3）真机点「关闭豆包」，开关**可点**了，但弹的是：

```
豆包 (字节) 操作失败：没有可关闭的模型：读取模型列表失败：
  no adapter registered for provider "doubao"
```

即命中关闭分支的**第一条拒绝**（`remoteError`），不是 §3 修掉的 `ids.length === 0`。

**因果**：`fullCatalogIds(id)` 会 `ctx.llm.listModels(id)`；豆包是纯签到渠道
（`channel: false`、`modelAdapters` 里没有它）⇒ dsh 的 llm 没有它的 adapter，
**读一次抛一次**。这不是「读失败」，是「**没有可读的东西**」：模型腿不存在。

**修法**（`src/jet-hub-rpc.ts` 的 `provider.setEnabled`）：在 `req.enabled` 分支**之前**
先算 `noModelLeg`，成立就直接落意图（`writeModelsWithProviderClosed(id, [], true)`）+ 停账号，
**完全不读目录**。

```ts
const noModelLeg = !req.enabled
  && descriptorOf(req.provider)?.channel === false
  && modelAdapters?.[req.provider] === undefined
if (noModelLeg) { …只落意图… } else if (req.enabled) { …打开… } else { …原有远端核实… }
```

⚠️ 判据必须**两条同时成立**：单看 `channel: false` 会误伤 `codely`（同为 false
但有 `codely-adapter.ts` 目录来源，跳过模型腿 ⇒「关闭后模型仍可选」复活）；
单看「无适配器」会误伤外部旧适配器的装机形态（channel 仍 true，必须继续远端核实）。

**回归锚点**：`tests/unit/jet-hub-rpc.spec.ts` 的
「⚠️ doubao（channel:false 且无适配器）→ 不读目录，关闭成功」——
把 llm 设成「一读就抛」，锁死「压根没调用 `listModels`」。

## 5. 工具调用：提示词模拟（2026-12-17 定案，A 方案）

### 5.1 用户报障

截图报错：

> 豆包：本渠道只支持纯文本对话，不支持工具调用（本次请求携带了 34 个工具定义）。
> 请换用支持工具调用的渠道；若只是想让豆包回答问题，请在无工具的场景下使用。

用户怀疑「请求被发给了豆包聊天，而不是豆包工作」。**只对了一部分**：

1. 这句话**不是豆包返回的**，是 `src/doubao-adapter.ts` 自己在 2026-11-29（IKYQ5C）
   加的 fail-fast —— `options.tools` 非空就直接抛 `INVALID_REQUEST`，**根本没有发出请求**。
2. 它背后的判断「豆包不支持工具」只对**普通聊天**成立：
   豆包 `/chat/completion` 没有 OpenAI `tools` 通道（传了上游静默忽略），
   但「工作任务」（`mode_id=3` / `agent_mode=1`）有 `tool_local` 协议，服务端下发的
   本地文件操作可由客户端执行；此外任何模型都能用**提示词围栏模拟**工具调用。
3. 旧适配器对 `modeId=3` 的模型虽然发了 `mode_id=3` / `agent_mode=1` / `conversation_mode=2`，
   但**没带 `general_task_param`**（对象 + `ext` 字符串双份），也没实现 `tool_local` 应答器。
   所以就算不 fail-fast，旧请求也不是真正的「工作任务」回合。

### 5.2 定案：豆包仅作大模型 API，DSH 做 agent 循环与工具执行

用户明确的需求定位：**执行者是 DSH（本机、DSH 工具、DSH 权限），豆包只提供模型推理**。
在此定位下，唯一不引入豆包托管运行时的工具调用方式就是**提示词模拟**——所有模型
（`modeId=1` 纯聊天与 `modeId=3` 工作任务目录项）带工具时统一走这一条路：

- `src/doubao-tools.ts` 的 `buildDoubaoToolContract` 把工具清单写进提示词，
  `parseDoubaoToolReply` 把模型的 `doubao-tool` 围栏解析成标准 DSH `tool-call` 块；
- **不携带 `general_task_param`、不轮询 `tool_local`**（曾经的「工作任务运行时」腿
  已于同日移除，其协议发现存档在 §5.4 供未来参考）。

豆包官方 CLI（`@bytedance/doubao-cli`，§5.4.4）证实了 CodeBuddy 式的
「纯推理 API + 客户端注入 tools」在豆包**不存在**：网页 / 桌面 / CLI 三个客户端的
 agent 循环都在服务端（Agent-GeneralTask）。因此围栏模拟不是妥协，而是该定位下的唯一正解。

**提示词模拟**：工具清单（name / description / 参数 JSON schema）+ `doubao-tool` 围栏格式写进
提示词；模型最终文本里的围栏被解析成标准 DSH `tool-call` 块，可见正文里剔除围栏。
只接受**本次请求声明过**的工具名；未声明/格式错误的围栏不执行，正文补「工具调用未执行」
提示。`assistant` 的 `tool-call` 块与 `tool-result` 块也会被展平为
`[tool call] name args` / `[tool result] name: …` 写回提示词（旧 `contentToText` 只认
`type:'text'`，工具结果整段被丢）。

### 5.2.1 工具契约只在首轮 / 工具清单变化时发送（2026-12-17 优化）

用户担心「每次对话把整段 system prompt + 工具链贴进豆包页面」会拖累工作效果。确实：
工具清单（34 个工具的完整 JSON Schema）数万字符，**每轮重发**会白占上下文并稀释指令。
现在：

- `DoubaoConversationEntry` 增加 `toolContractSignature`（`src/doubao-conversation.ts`），
  值 = `buildDoubaoToolContract(tools)` 文本的 sha256（`doubaoContractSignature` /
  `doubaoDeclaredToolsSignature`，`src/doubao-tools.ts`）。
- `buildDoubaoChatBody` 只在 `!hit || session.toolContractSignature !== 当前签名` 时把
  契约放进 prompt；同一会话工具清单没变时，后续只发增量消息（system prompt 本来就只在
  `!hit` 首轮发）。工具顺序 / 描述 / 参数 schema 任一变化都会让签名变化 ⇒ 立即补发新契约。
- 会话缓存写入（`SSE_ACK` 时）同步记下**这一轮实际生效的**签名；旧缓存条目没有该字段
  ⇒ `undefined !== hash` ⇒ 保守补发一次。会话失效/进程重启/新建会话同样自然回到「带契约」路径。
- 依赖的前提：豆包服务端会话确实记得上一轮的契约（会话复用语义，见 §2 / issue #194）。
  契约省略后若真机发现续轮工具调用变差，应优先复核该前提，而不是继续每轮重发。

### 5.3 测试与边界

- `tests/unit/doubao-tools.spec.ts`：提示词围栏 → tool-call（含 modeId=3 模型同路径）、
  未声明/格式错误围栏提示未执行、工具调用/结果回写提示词、**任何模型都不发
  `general_task_param`、不轮询 `tool_local`**；以及**契约省略**：同会话同工具只发首轮、
  工具变化立即补发、稳定后再次省略、旧缓存无签名保守补发、签名对增删/描述/schema 敏感；
  **替换掉旧的 `doubao-tools-fail-fast.spec.ts`**（旧断言已反转为「不再抛错」）。
- `tests/unit/doubao-task-local.spec.ts` 已随运行时腿一并删除。
- 2026-12-17：`pnpm exec vitest run doubao` **133 passed**（10 个文件，含图片通路）。

**真机回归（2026-12-17，桌面客户端退出状态）**：独立探针直接驱动 `DoubaoAdapter`，
模型 `9`（豆包 2.1 Auto，modeId=3）+ `write`/`pwsh` 两个声明工具，请求「在工作区创建
`doubao-probe-hello.txt`」：5.4 秒完成，模型输出标准围栏并解析成 `write` tool-call
（相对路径、内容正确），`finish: tool-calls`，零 `tool_local` 请求，不挂起。

**已知边界**：围栏可靠性依赖模型指令遵循，
契约限制了「一次一个调用」（串行化，轮次偏多），增强空间：契约调优、并行调用、
`rejectedCalls` 提醒重试。

**图片更新**：本节原先「图片只能展平成 `[image omitted]`」的边界已于同日解除，
真实上传与逐模型识图见 §6。

### 5.4 存档：工作任务运行时的真机协议发现（2026-12-17 四轮实验 + CLI 探索）

> 本节是**历史资料**，记录被移除的「工作任务运行时」腿的真机验证结论。若未来要重启
> 「豆包规划、DSH 执行」的 B 方案，这些是唯一的一手协议事实。

**四轮实验**（探针直接驱动适配器，账号 = 池内真实 cookie 凭据）：

| # | 形态 | 桌面客户端 | 结果 |
|---|---|---|---|
| 1 | `general_task_param`（runtime_type=2）+ 派生 device_id + 提示词契约 | 在线 | `tool_local/msg/ack` 单条查询也回 **710010702**——**派生设备号拿不到队列**；围栏模拟照常工作 |
| 2 | 同上但 device_id 换**本机客户端 Local State 的真实值** | 在线 | 队列打通：ack → upload_command_result → msg/complete 全被接受；服务端只下发 `.sessions/` 记账命令后 `agent_finished`——**提示词契约把模型导向围栏，服务端 Agent 未进入本地执行** |
| 3 | runtime_type=2 + 真实 device_id + **无契约** | **退出** | chat 请求**挂起 180 秒超时**——「本地电脑」运行时依赖客户端在线 |
| 4 | **runtime_type=1（云端沙箱）** + 真实 device_id + 无契约 | 退出 | 9 秒完成；文件写在云端 `/home/user/Doubao/chats/<conv>/…`，模型称「交付卡片提供下载」 |

另有一次 runtime_type=2 + 真实 device_id + 无契约 + 客户端在线的对照：**完整闭环**——
服务端 Agent 下发 `Write` → 桌面客户端在插件声明的 workspace 里真实写盘 → 再下发 `Read`
回读核对 → 模型总结「文件已创建并核对无误」。文件实为桌面客户端执行（同一 device_id
队列两个消费者），证实客户端尊重 `general_task_param.client_option.workspace`。

**协议事实**：

- `tool_local` 消息 id = `${unique_key}:${device_id}:${aid}:message:${seq}`（裸 UUID 作
  unique_key，aid=582478）；`msg/ack` 必须**单条** `msg_ids` 查询（多 seq 整批 710010702）。
- 下发消息有三类：`body.cmd_call`（command 6003，`local.workspace.apply` 记账：
  `init_agent_workspace` / `append_workspace_trajectory_memory` / `write_workspace_board` /
  `write_workspace_assignment_main`，路径全在 `.sessions/` 下）、**`body.tool_call`（真正的
  工具调用：Anthropic 风格 `name: "Write"/"Read"/"Bash"`，`input` 为 JSON 字符串，
  `execution_mode` 1/2，附 `lark_cli_token` 与 `DOUBAO_OFFICE_CLI_*` 环境变量）**、
  `body.agent_finished`（command 6004）。参考实现 dsh-connect-doubao-plus 与本仓初版都只认
  `cmd_call`，会**静默跳过 `tool_call`**。
- 工具结果回传：`/alice/office/tool_local/upload_tool_call_result`（CLI bundle 里还有
  `_v2`）；记账结果走 `upload_command_result` + `msg/complete`（code 0 即接受）。
- 真实 device_id 从本机客户端 `Local State` 的 `"device_id":"…"`（15~19 位数字）提取；
  参考实现用 `~/.dsh/doubao-browser-fingerprint.json` 提供整套指纹，其 `CLIENT_PARAMS`
  冻结值同形。

**CLI 探索**（`@bytedance/doubao-cli@2.39.2`，npm 全局，官方）：

- 命令形态 = Claude Code 同构：`-p` 单次任务、`--output-format stream-json` 输出
  Anthropic 形状事件（`tool_use` / `tool_result`，`Bash`/`Write`）、`--permission-mode`、
  `-C` 工作区、`acp serve`（**DSH 原生支持的 Agent Client Protocol**，可作委托式集成备选）。
- 网络协议与桌面端**同族**：`resources/js_app/entry-*/main.js`（可读 webpack bundle）里
  上行 `POST /chat/completion`（无 tools 字段）+ `general_task_param`（runtime_type=2），
  下行 `tool_local` 队列 ⇒ **CLI 的 agent 循环同样在豆包服务端**，没有独立的纯推理 API。
- 本地执行器：`cli_bash_service.cc` / `cli_fs_service.cc` 等 C++ local tools + MCP
  （`neotix::mcp`、`doubao_mcp_helper.exe`）；就绪流程事件 `cli_device_ready`，设备注册
  `api-normal.doubao.com/service/2/desktop/device_register/`——若重启 B 方案（DSH 冒充
  本地运行时），这些是逆向参照。

## 6. 图片输入：ImageX 纯 HTTP 上传 + `10052` 附件块（PR #277 起）

> **现状（2026-12-21，PR #277 起）**：图片上传已从「官方页面 + Chromium」换成
> **纯 Node HTTP 四步协议**。下面 6.1 / 6.2 / 6.3 中关于 ChromiumSession / CDP /
> 官方页面拖放 / 一次性 profile 的记述是 **旧 Chromium 路径的历史真机记录**，
> 保留作协议取证，**不再对应当前实现**。

### 6.0 现行实现：纯 Node HTTP 四步（PR #277）

`uploadDoubaoImages(credential, images, { signal?, timeoutMs?, fetchImpl?, now? })`，
默认 `fetch`，零新增依赖（只 `node:crypto`）：

1. `POST https://www.doubao.com/alice/resource/prepare_upload`（`doubaoHeaders`：Cookie 只在这里）
   → `data.service_id` + `data.upload_auth_token.{access_key,secret_key,session_token,current_time}`。
   整批只调一次；`current_time` 与本地偏差 **严格 `> 60_000ms`** 才校正（双向：可拨快也可拨慢；
   正好 60_000 按现语义**不校正**）。`current_time` 可为 ISO 串、数字秒或数字毫秒。
2. `GET https://www.doubao.com/top/v1?Action=ApplyImageUpload&Version=2018-08-01&ServiceId=…&FileSize=…&FileExtension=…`，
   `AWS4-HMAC-SHA256`（scope `…/cn-north-1/imagex/aws4_request`），签名头
   `x-amz-date;x-amz-security-token`；带 Cookie / Referer / UA。响应给出
   `UploadAddress.{SessionKey,UploadHosts[0],StoreInfos[0].{StoreUri,Auth}}`。
3. `POST https://<UploadHost>/upload/v1/<StoreUri>`：`Authorization: <StoreInfo.Auth>`、
   `Content-CRC32`、`Content-Type: application/octet-stream`、body 为源图原始字节；
   **不带 Cookie、不带任何 `x-amz-*` 头**；`redirect: 'error'`。HTTP 200 且 JSON 对象
   `code` 为数字（或纯数字字符串）`2000` / `0` 才算成功；字符串 `"4001"`、非 JSON、
   空 body、其他 code 一律抛错且不 Commit。
4. `POST https://www.doubao.com/top/v1?Action=CommitImageUpload&Version=2018-08-01&ServiceId=…`，
   body `{"SessionKey":"…"}`（每张图各自的 SessionKey），签名头含
   `x-amz-content-sha256`（= sha256(body)），带 Cookie / Referer / UA；返回
   `Result.PluginResult[0].{ImageUri,ImageWidth,ImageHeight,ImageFormat}`，缺 ImageUri
   回退 StoreUri。

安全 / 健壮性约束（PR #277 补齐）：

- 默认超时 `DOUBAO_IMAGE_UPLOAD_TIMEOUT_MS = 120_000`（恢复 PR 之前的旧值，PR 初版误降到
  60_000 已回退），**整批共享一个** `AbortSignal.timeout`；外部 `options.signal` 经
  `AbortSignal.any` 合并。内部超时包装为带阶段名（准备凭据 / 申请第 N 张 / 上传第 N 张 /
  提交第 N 张）的 `TimeoutError`；外部取消原样抛出。e2e 探针不再默认覆盖 `timeoutMs`。
- Apply 响应的 `UploadHosts[0]` 是不可信输入：只接受 https、无 userinfo、根路径、
  无 query/hash、端口空或 443、非 IP 字面量、非 localhost，且后缀属于
  `DOUBAO_IMAGE_UPLOAD_HOST_SUFFIXES`（`.snssdk.com` 等字节/火山同族域，真机抓包值为
  `tos-lf-x.snssdk.com`）；未知域（如 `evil.example`）拒绝且不发 TOS 请求。
  `StoreUri` 按 `/` 分段 `encodeURIComponent`，拒绝 `..` / `.` / 空段 / 控制字符 / `?` / `#` / `\`。
  TOS fetch `redirect: 'error'`。
- 错误文案只取 `msg` / `message` / ImageX `Message` 字段并截断 200，不拼响应原文、不带 Cookie。
- 未改项（后续真机确认）：AWS4 签名口径保持原样（`host` / `content-type` 未签，作者真机 200
  已接受）；`DOUBAO_CHROMIUM_VERSION` 保留 —— 只作 UA 指纹与 query 的
  `chromium_version`，与启动浏览器无关；`tsconfig.tests.json` 白名单不含 doubao spec 属既有约定。
- 守卫：`tests/unit/doubao-image.spec.ts` 固定签名向量（Apply GET / Commit POST）、TOS 安全属性、
  多图隔离、时钟边界、超时阶段、SSRF 拒绝用例；14 个变异已逐一确认会变红。旧 Chromium 用例已
  随实现删除，不再存在假 CDP 回归。

### 6.1 协议与实现（旧 Chromium 路径 · 历史记录，2026-12-17）

- 协议参照 [dsh-connect-doubao-plus](https://github.com/Chsw-CC/dsh-connect-doubao-plus)
  的 2026-12-06 抓包与 [dsh-doubao-client](https://github.com/sanmumu-325/dsh-doubao-client)
  的逐模型实测。豆包聊天没有 base64 图片字段：必须先经官方页面上传器取得对象存储
  URI，再把 `type:1` 图片附件放进与文本并列的 `block_type:10052`。
- `src/doubao-image.ts` 组合现有 `ChromiumSession`：先注入**当前 slot** 的 Cookie，
  再创建官方聊天页；所有页面 CDP 命令都带 attach 后的 `sessionId`。上传结束立即
  杀进程树并清理临时图片，不启动常驻 relay。
- **任务栏闪现（2026-12-17 用户报障，已修）**：`windowsHide` 只让 Chrome 初始窗口
  保持隐藏；`Target.createTarget` 会让 Chrome 把窗口显示出来（移在屏幕外）。旧版
  `hideWindowFromTaskbar` 是 fire-and-forget —— 实测发 createTarget 后 +143ms 窗口
  可见、此时 exStyle 还是 `0x200100`（任务栏有 Chrome 图标），+406ms PowerShell
  才写入 `TOOLWINDOW` ⇒ 图标只闪约 260ms。现在 `hideWindowFromTaskbar` 在 Windows
  返回 Promise（脚本 exit/error 都 resolve，5s 超时杀脚本后放行），`ChromiumSession.start()`
  **await 它之后才返回**，调用方的 `Target.createTarget` 永远排在样式写入之后。
  修复后实测：`start()` 晚约 440ms 返回；createTarget 后窗口可见时 exStyle 已是
  `0x8200180`，`taskbarish=True` 事件 0 次。该竞态同样影响 zcode captcha 的
  `Target.createTarget`，故修在共享会话层而不是豆包单点。
- 完成判据不是参考实现的 `requestWillBeSent`：本仓额外等同一条请求的 2xx
  `responseReceived` 与 `loadingFinished`，避免上传刚发就销毁浏览器把对象存储请求取消。
- 新页面可能「输入框已渲染、上传处理器尚未就绪」。初版模型 0/3 均上传超时；
  对模型 0 的阶段诊断进一步确认卡在**拖放后零上传请求**。加入最多三次、只在尚未捕获请求时执行的拖放重试后，
  0/3/9 全部通过。看到请求后绝不重复拖放，避免重复附件。
- Cookie 映射沿用本仓旧签到页面腿：`msToken → .bytedance.com`，其余 `.doubao.com`；
  `secure` 只给 `_ss` / `ttwid` / `sid_ucp_v1` / `ssid_ucp_v1`，不能一律写 true。

### 6.2 turn 与账号语义

> 说明：本节多为现行 turn / 账号语义；其中「启动浏览器」等字句属于**旧 Chromium 路径**的历史描述。

- prompt 和图片收集共用 `doubaoTurnPlan`：会话命中只收 delta 的活图；缓存失效 /
  条数不一致导致全量重放时，历史活图也重传。`collectImages` 递归工具结果并跳过
  `offloaded:true`，后者只留共享占位，不读已清理字节。
- 已上传图片的 attachmentId 传给 `doubaoFlattenContent`，避免真图旁边再写
  `[image omitted]`；纯图片消息不伪造空文本块。单图 10 MiB、单轮 6 张，超限显式报错，
  不静默 `slice`。
- URI 按账号绑定：每个 slot 都用自己的 Cookie 上传；chat 失败换号后会重新上传，
  不复用上一账号 URI。上传本身失败不逐账号启动 N 个浏览器。
- 同一 DSH session 的「读缓存 → 上传 → chat → ACK 写缓存」串行化，防止并发请求拿
  同一 `sentMessageCount` 重发全量。图片后的纯文本续聊仍复用原 conversation。

### 6.3 真机记录与全量开放决定

> 说明：下表是 **旧 Chromium 路径（2026-12-17）** 的真机识图记录（模型路由 / 四色判据仍有参考价值）；
> 上传实现已被 PR #277 的纯 Node HTTP 路径取代。

探针：`tests/e2e/doubao-image-probe.e2e.spec.ts`，256×256 四象限图
（左上红 / 右上绿 / 左下蓝 / 右下白），直接驱动生产 `DoubaoAdapter`。
早期 16×16 版本在 Lite / Auto 上都出现过颜色误读，故不再用极小图判断能力有无。

| 模型 key | 本仓路由 | 结果 |
|---|---|---|
| `0`（豆包快速） | `mode_id=1` / `agent_mode=2` | 四色全对；随后无图追问「左上角」答红色，上传批次数仍为 1 |
| `3`（豆包专家） | `mode_id=1` / `agent_mode=2` | 四色全对 |
| `9`（豆包 2.1 Auto） | `mode_id=3` / `agent_mode=1` | 四色全对；证明当前工作任务路由与提前释放上传浏览器都可行 |
| `seed-lite-7b`（豆包 2.1 Lite） | `mode_id=3` / `agent_mode=1` | 256×256 四色全对；16×16 会误读颜色，故验收图不能一律取极小尺寸 |
| `person-minimax-m4`（MiniMax M4） | `mode_id=3` / `agent_mode=1` | 256×256 四色全对；来自用户截图所述客户端准入问题，单独实测后开放 |

上表只是**已经跑过的真机记录**，不再是准入白名单。用户随后明确要求「所有豆包模型
都开放为支持图片」，故已删除 `DOUBAO_VISION_MODEL_IDS`：`doubaoInputModalities`
对所有目录项与手填 id 统一返回 `['text','image']`，`unknownModelInputModalities`
也同步开放。此决定**只作用于 doubao**，其它 provider 的模态判据一律不动。
读取 / 上传失败仍显式报错；上游某模型是否真认图、识图质量如何，不再由本地白名单预判。

离线回归：`tests/unit/doubao-image.spec.ts` 覆盖附件全字段、纯图片、多图 id、
增量 / 全量回退、两种工具结果形状、offloaded、超限、上传失败不 chat、A→B 换号重传、
同 session 并发；**现行上传器**的签名字面向量 / TOS 安全属性 / 多图隔离 / 时钟边界 /
超时阶段 / SSRF 拒绝用例见 §6.0。旧 Chromium 路径的假 CDP 的 Cookie 顺序 / sessionId /
拖放 / 完成事件 / 清理用例已随实现删除（历史记录，仅存于本节上文）。

### 6.4 「客户端选任何豆包模型都不支持图片」的运行时取证

用户连续截图（2.1 Lite、MiniMax M4）都显示「当前模型不支持图片」。直接驱动新源码
`listModels()` 已能对已开放条目返回 `['text','image']`，说明不是客户端另有一套豆包
特判。共同根因是当前 Desktop 宿主进程 `CreationDate=2026-12-17 14:35:35`，而新
`lib/index.js` / `lib/doubao-adapter.js` 构建于 `16:28:47`：**宿主仍加载旧的纯文本实现**。
页面刷新不会重载宿主模块，必须完整退出并重启 DSH，再重新选择模型（必要时新建会话）。
截图中的 MiniMax M4 当时尚未开放；真实目录确认 key=`person-minimax-m4`，
按本仓当前路由四色实测通过。最终已按用户要求取消整个豆包白名单。

## 7. `item_id` 路由与模型选择（PR #279）

### 7.1 目录字段与两个路由字段

`brief_list` 的模型目录行可能带 `item_id`。`doubaoRemoteModels` 只统计**最终选中模式**
（`modeId`：`1` = 对话、`3` = 工作任务）下的出现行：

- `item_id` 接受 **number 或纯数字字符串**，统一转为 number；`0` 是合法编号，必须用
  `??` 保留（改成 `||` 会错误回落到兜底编号）。
- 只接受 `/^\d+$/` 且 `Number.isSafeInteger` 的值；小数、负数、非数字字符串、超出安全整数
  范围的值一律视为无效。
- 同一所选模式下，有效且去重后**恰好一个**值才采用；没有任何有效值（缺失 / 全部无效）或
  出现多个不同有效值（冲突）时，`itemId` 为 `undefined`。

请求体有两个路由字段，**同值**但类型不同：

- `option.need_deep_think`：number；
- `ext.use_deep_think`：该数字的 String 形式。

取值：`remote.itemId ?? fallbackItemId`。兜底编号（`buildDoubaoChatBody`）：

| 模式 | 条件 | 兜底值 |
|---|---|---|
| 工作任务（`modeId='3'`） | key `'5'` / `'9'` | `5` / `9` |
| 工作任务（`modeId='3'`） | 其余 key | `10001`（旧的任务模式常量） |
| 对话（`modeId='1'`） | key `'3'` 或显式 `reasoningEffort` | `3` |
| 对话（`modeId='1'`） | 其余情况 | `0` |

> ⚠️ **上表两行「对话模式」已失效**（2026-12-27，GitHub #331）：路由统一为工作模式后
> 不再有 `modeId='1'` 的请求，兜底值按 **7.3** 的新表。

### 7.3 ⚠️⚠️ 路由统一为工作模式（GitHub #331，2026-12-27）

**改动**：所有豆包请求的四个路由字段统一为工作模式 ——
`mode_id='3'` / `agent_mode=1` / `conversation_mode=2` / `ext.agent_mode='1'`。
四处**必须同源**（目录、兜底表、目录外合成条目、请求体），否则面板显示的模式与实际请求不符：

| 位置 | 变化 |
|---|---|
| `src/doubao-upstream.ts` `doubaoRemoteModels()` | 输出 `modeId` **恒为 `'3'`**；旧的「有唯一 `default_mode` 就用它，否则 chat 优先」推导**已删除** |
| 同上 · 菜单识别 | 新增 `doubaoMenuModeOf()`：除 `mode_id` 外，还认 **`agent_mode === 1`** 与 **`default_conversation_mode === 'office'`** 两种工作菜单写法 |
| 同上 · 选行 | 档位与 `item_id` **优先取工作模式行**；整条 key 无工作行时才回落到对话行（`'0'` / `'3'` 这类只存在于对话菜单的模型） |
| `src/doubao-adapter.ts` `DOUBAO_FALLBACK_MODELS` | `'0'` / `'3'` 的 `modeId` 由 `'1'` 改为 `'3'`，并显式给 `itemId: 0` / `itemId: 3` |
| 同上 `resolveRemoteModel()` | 目录外合成条目同样 `modeId: '3'`（仍保留 `synthesized: true`、不编造 `contextWindow`） |
| 同上 `buildDoubaoChatBody()` | 路由四件套改成常量；`isTask` 分支删除 |

**`need_deep_think` / `use_deep_think` 的兜底规则逐字保留**（这是另一套语义，别顺手改）：

| 条件 | 兜底值 |
|---|---|
| key `0` / `3` / `5` / `9` | 自身 |
| 其余 key（含目录外合成） | `10001` |

⚠️ 对话模式那条「显式 `reasoningEffort` ⇒ `itemId=3`」的**特例已随模式统一消失** ——
它本来就是给 `agent_mode=2` 的对话路由用的。

**为什么必须加形状守卫**：模型行本身也可能带 `agent_mode`。`doubaoMenuModeOf()` 只在
`model_item_key` 与 `item_list` **都不存在**时才把 `agent_mode===1` 当菜单信号，
否则模型行会被误标成菜单节点，连带影响「引用项」判定与档位一致性比较。

**变异验证**（三条各自独立变红，别当同义反复删掉）：

| 变异 | 结果 |
|---|---|
| `modeId` 退回「唯一 default_mode / chat 优先」推导 | **7 failed** |
| 删掉 `agent_mode` 菜单推断 | **1 failed**（判据是 `itemId` 取自哪个菜单 —— 只断言 `modeId` 会**恒真**） |
| 请求体退回按 `remote.modeId` 二分 | **1 failed** |

> ⚠️ 这些数字来自**作者真机抓包（Qwen 4 Max 文本 / 图片）**，仓内**没有**对应 fixture。
> 单测里的目录、SSE 帧与图片 URI 全是**合成数据**，只能锁住代码语义，不是抓包证据。

同一模式下，`default_model` 和 `support_models[]` 可能只引用模型键及菜单编号。
仅含 `model_item_key` 和可选 `item_id` 的引用仍参与选路，但不参与思考档位的一致性比较。
档位只取自所选模式的完整声明。没有完整声明、完整项缺少档位、显式关闭或声明冲突时，
仍不公开档位。目录结构与实测对照见 [#279 的记录](https://github.com/iJetLi/dsh-providers-hub/pull/279#issuecomment-7926129861)。

豆包声明的 `3 / 4 / 5 / 6 / 7` 分别对应 `low / medium / high / xhigh / max`
（`6 → xhigh` 而不是 `extra_high` 是刻意取舍，已由文档与测试锁定）。
网关直连（`/v1/chat/completions`、`/v1/responses`、`/v1/models`、`/v1/reasoning-efforts`）
与聚合路由已按目标模型实际声明的档位翻译，原生数字字符串仍可直接指定。
例如仅有 `3 / 5 / 6` 时，`medium` 同距取高落到 `5`，`max` 落到 `6`。
其他渠道的数字 id 保持原义。

**auto 自动路由当前不含 doubao**：`AUTO_PROVIDERS` = `codearts / loomy / zcode / buddy /
workbuddy / marvis`，所以 `auto-adapter.ts` 里把 `target.provider` 传给
`translateReasoningEffort` 的那处透传是**前瞻**，对所有现有 auto 目标行为等价（保留它：
通用正确、将来接 doubao 时就位）。将来把 doubao 加入 `AUTO_PROVIDERS` 时还要处理
gateway → `jet-hub-auto` 一层看到的 provider 是 `jet-hub-auto`（不是 `doubao`）的问题
⇒ 需另想办法，不能只靠这处透传。

**已知边界 / follow-up**（本次不改行为）：

- `doubaoRemoteModels` 的 `referenceOnly` 是白名单启发式：own keys 只认
  `model_item_key` / `item_id`。上游给引用项加任何新字段（`name` / `sort` / `tag_list`…）
  它就不再算引用 ⇒ 被当作完整声明、因无档位把整组档位抑制（fail-closed，方向安全但旧病复发）。
- `sameEfforts` 用 `JSON.stringify` 比较各完整声明的档位，对 key 顺序敏感：
  内容相同但 key 顺序不同会判冲突并隐藏档位（保守，刻意不改比较实现）。
- `reasoning-default.ts` 的 `strongestDeclaredEffort` / `weakestThinkingEffort` 与
  `session-title.ts` 仍不认豆包数字 id（`reasoningRankOf('3')` 为 `undefined`）⇒
  恢复档位后「默认最强档」与标题降档对 doubao 还不生效，属 follow-up。

### 7.2 切换模型重建会话、`model_choice` 拦截与清缓存

- 会话缓存条目新增 `modelKey`（写入时为 `remote.key`）。读缓存时
  `cachedConversation?.modelKey !== remote.key` 即视为未命中：请求带
  `conversation_id: ''`、`need_create_conversation: true`，并全量重发 system、全部历史、
  工具契约与历史活图（旧图重新上传）。同 key 命中则只发增量，不重发 system / 旧消息
  （工具契约签名不变时也不重发）/ 旧图。
- `model_choice` 只从 `STREAM_CHUNK` 的 `patch_op[].patch_value.ext.model_choice` 读取
  非空字符串；后值覆盖前值，大小写敏感。
- 仅当所选模型 key 以 `person-` 开头、且本轮最终 `model_choice === 'default'` 时：
  在交付任何 chunk 前删除该会话缓存并抛 `INVALID_RESPONSE`（零 chunk 交付）。内置模型
  （如 `9`）不拦截，有测试。
- 该 throw 位于 `for (const slot of slots)` 循环内且未被捕获，因此**不换号**。抛错时上游
  已收下本轮 user 消息（ACK 一到就写过缓存），本地只清缓存；下一轮以空会话重建 —— 与
  既有 `718013001` 的处置同型。

### 7.3 待作者真机确认 / 后续（本轮未改行为）

- **`model_choice` 只有一条读取路径**：`STREAM_CHUNK → patch_op[] → patch_value.ext.model_choice`。
  若上游在 notify / ack / 其它层级下发，会被漏掉；当前末值覆盖、大小写敏感。缺真实帧证据，
  不盲扩。
- **`itemId` + 显式 `reasoningEffort` 组合**：合成探针（modeId `3` + itemId `10002` +
  efforts 含 `7` + 显式 effort `'7'`）结果是 `need_deep_think=10002`、
  `use_deep_think='10002'`，且 `conversation_init_ext` / `model_config` /
  `aggregate_params` 三处 `reasoning_effort='7'`。当前锁定语义为「`itemId` 驱动路由、
  档位独立校验」；若作者真机显示带档位时 `itemId` 会破坏档位，再另行修改。
- 作者环境报告的 2 条 `rail-pinned-aggregate` 失败（`Intl.Collator collation=default`）
  是其 Node 缺 full-icu 的环境项；本机 39 passed，**不为它 skip 测试**。
