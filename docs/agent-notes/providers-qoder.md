<!-- 搬自 AGENTS.md（2026-10-06 拆分：注入预算 65,536 B，超出部分每轮被截断永不可见）。
     内容逐字节原样保留；本文件按需阅读，不进每轮注入。 -->

## ⚠️ 安装（git 插件）的 allowBuilds 键在 pnpm 10 / 11 语义**互不兼容**（Issue IKJCOC）

**用户报障**（2026-09-30，Gitee issue IKJCOC）：「DSH Desktop 内置 pnpm 下
`dsh plugin add` 安装失败：allowBuilds 的 git URL 键触发
`ERR_PNPM_INVALID_VERSION_UNION`」。报错里 `Found:` 的那个键，正是当时 README
「方式一」与本仓库 `pnpm-workspace.yaml` 里那行
`dsh-codearts-auth@git+https://gitee.com/iJetLi/deepseek-harness-codearts.git`。

**实测结论：这不是"换个键写法"就能了事，而是两代 pnpm 的键语义互不兼容** ——
同一个键在一代上"非法"、在另一代上"合法但永不匹配"。本机实测（Windows 11，
2026-09-30；依赖侧统一用**本地 git 仓库**里的同名包，带 `prepare` 脚本，
⚠️ **每个变体都换一个新 commit**，因为 pnpm 的 side-effect cache 命中时会跳过
allowBuilds 判定，不换 commit 会得到假的"成功"）：

| `allowBuilds` 键 | pnpm 10.28.0 | pnpm 11.7.0 |
|---|---|---|
| `dsh-codearts-auth@git+<url>`（旧 README / 旧仓库写法） | ❌ `ERR_PNPM_INVALID_VERSION_UNION` | ❌ `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`（缺 `#commit`，永不匹配） |
| `dsh-codearts-auth@git+<url>#<当前commit>`（**pnpm 自己打印的键**） | ❌ `ERR_PNPM_INVALID_VERSION_UNION` | ✅ 放行成功 |
| `dsh-codearts-auth@git+<url>#<旧commit>` | — | ❌ `NOT_ALLOWED`（换 commit 即失效） |
| `dsh-codearts-auth`（纯包名；**issue 建议的"已验证修复"**） | ✅ 放行成功 | ❌ `NOT_ALLOWED` |
| `dsh-codearts-auth@0.1.0`（精确版本） | — | ❌ `NOT_ALLOWED` |
| `dangerouslyAllowAllBuilds: true`（顶层） | ✅ | ✅ |
| `add --allow-build=dsh-codearts-auth`（CLI） | — | ❌（它只写入纯包名键，本次仍不放行） |

- pnpm 11.7.0 取自本机安装的 DSH Desktop：
  `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\pnpm`
  （`DeepSeek Harness.exe` 的 FileVersion `0.2.0-rc.2`）；pnpm 10.28.0 用
  `npx pnpm@10.28.0`（issue 报告的内置版本是「10.28.0 定制构建」，与本机这版**不同**，
  故两代都必须覆盖）。
- ⚠️ **issue 建议的纯包名键不能直接采纳**：它只在 pnpm 10 上有效。pnpm 11 的
  `createAllowBuildFunction` 里
  `trustPackageIdentity = name && version && !nonSemverVersion` —— git 包的
  `nonSemverVersion` 非空 ⇒ 直接 `return undefined`，**纯包名/精确版本键一律不参与匹配**，
  只有 `allowedDepPathBuilds` 里的 `name@git+...#sha` 能命中。
- ⚠️ **pnpm 10 的坑更深：它连自己打印的键都拒绝**。11.7.0 有 `isDepPathAllowBuildKey()`
  把含 `:` / `/` / `#` 的键当 depPath 键，从而**绕开**版本并集解析；10.28.0 没有这层保护，
  所有键都走 `parseVersionPolicyRule()` → `semver.valid('git+https://…')` 为 `null` →
  抛 `INVALID_VERSION_UNION`。⇒ pnpm 10 上「复制 pnpm 打印的键」这条官方提示**走不通**，
  只能写纯包名键或 `dangerouslyAllowAllBuilds: true`。
- ⚠️ **失败表现的版本差异**（排查时先看这个）：本机 desktop（11.7.0）**不复现**
  `ERR_PNPM_INVALID_VERSION_UNION`，而是报 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`；
  两者根因同为"那个键不可用"。**不要**因为报错文案与 issue 不一致就判定"desktop 下没问题"。
- ⚠️ **pnpm 只对 git 托管包打印提示、不写占位符**（实测 `pnpm-workspace.yaml` 未被改动），
  所以 DSH 的「允许这些脚本并重试」按钮覆盖不到 git 插件安装 ——
  `readPendingBuilds`（`packages/boot/plugin-manager/src/build-approval.ts`）只认值为
  `set this to true or false` 的条目。用户只能手写键。这属 DSH 侧可改进项，不在本仓库范围。

**端到端复现与修复验证**（本机、离线、不动工作区；`git clone` 到临时目录后按场景改写
并 **commit** —— ⚠️ pnpm 取的是**提交内容**，只在工作区覆盖文件是无效的，第一次就这么白跑了一遍）：

| 场景 | 结果 |
|---|---|
| 修复前（仓库保留那行 git 键）+ pnpm 10.28.0，profile 已按 issue 写纯包名键 | ❌ 插件自己的 `pnpm install` 阶段：`ERR_PNPM_INVALID_VERSION_UNION … Found: "dsh-codearts-auth@git+https://…"` → `ERR_PNPM_PREPARE_PACKAGE … Exit status 1`（issue 描述的第二个失败点，原样复现） |
| 修复后（删掉那行键）+ pnpm 10.28.0 + profile 纯包名键 | ✅ install + `prepare`（tsc / copy-assets / client 打包）跑通，`lib/index.js` 产出 |
| 修复后 + DSH Desktop 内置 pnpm 11.7.0 + profile 精确键（`…#<commit>`） | ✅ 85 个依赖装好、`esbuild` postinstall 执行、`prepare` 全跑通（`lib/qoder-auth-wasm.wasm`、`lib/client/jet-hub.js` 均产出） |

⇒ **两条不要改回去的红线**：

1. **本仓库 `pnpm-workspace.yaml` 里不得出现 `包名@git+URL` 键**。本包不依赖
   `dsh-codearts-auth`，该键永远匹配不上；而在 pnpm 10.x 下它会**毒化整个 clone**：
   从 git 安装时 pnpm 要在 clone 里跑 `pnpm install`，读到这行即抛
   `ERR_PNPM_INVALID_VERSION_UNION`，`prepare`（`pnpm build:all`）根本起不来。
   （`esbuild: true` 必须保留 —— registry 包的版本是 semver，纯名键在两代都生效。）
2. **README「方式一」的放行键必须按 pnpm 大版本分别给出**，不能把某一代的写法写成通用解。
   唯一跨版本可用的是 `dangerouslyAllowAllBuilds: true`（代价：放行该 profile 里所有依赖的
   构建脚本）。改完请照上表重跑一遍验证 —— 尤其**要换新 commit**，否则缓存会骗你。

## ⚠️ 额度类业务码**不是一个值，是一条链** —— 只认 `110` 会让换号静默失效（Issue IKKJFH）

**用户报障**（2026-10-10，Gitee issue IKKJFH，provider `qoder` 国内版）：

```
本轮运行失败  qoder: {"pricingUrl":"https://qoder.com.cn/pricing?client=qoder"} (112/model_error)
模型请求重试已取消 (2/5)
```

观感是**「轮换没生效」**：白退避、重试计数走到 2/5，期间**既没换号也没换 provider**。

**根因**：`src/model-queue.ts` 的额度判据原先**只认单码值 `110`**，
`isBillingBusinessCode('112')` 为 false，文案兜底 `looksLikeBillingError` 也不含
`pricingUrl` ⇒ 三个判据全 false ⇒ 落 `SERVER` ⇒

1. `SERVER` **在** harness 的 `DEFAULT_RETRYABLE_CODES` 里 ⇒ **白退避 5 次**；
2. `qoder-adapter.isQuotaExceededError(SERVER) = false` ⇒ `switchAccountOnQuota`
   **永不被调用** ⇒ **既不换号、也不换 provider**。

⚠️ 这与 2026-09-27 那次 `110` 缺陷**完全同型，只是换了码值**。

### 两条判据腿**必须同时在**，缺一条下次换码值就复发

- **码值腿**：`BILLING_BUSINESS_CODES = ['110', '112']`
  （`BILLING_BUSINESS_CODE` 保留为单值再导出，仅为对外 API 兼容，**判据别用它**）；
- **文案腿**：`looksLikeBillingError` 增认结构字段 `"pricingUrl"\s*:`。

⚠️ **`pricingUrl` 是窄词**：它是该错误报文的**结构字段名**，不是自然语言。
判据是**认结构字段，不认主题词** —— 实测 `balance` / `quota` / 正常讨论 pricing 的正文
都不含这个键名，故不会误伤（单测有反向断言锁住）。

### ⚠️ 证据强度（如实标注，别当成客户端产物实证）

`110` 当年的取证是**读客户端 obf 产物原文**（`billing_error → permission`）。
`112` **没有**那份证据：本机未装 Qoder 客户端 ⇒ 无产物可读；上游全历史搜
`pricingUrl` **零命中**。现有依据是**报文语义**（定价页链接 = 付费才能用）＋
**兄弟码同类**。若哪天能拿到客户端产物，欢迎修正 `112` 的语义。

### 反向验证（四条各自独立，别当同义反复删掉）

| 变异 | 变红用例 |
|---|---|
| 集合改回 `['110']` | 纯函数「110 与 112 都算额度」 |
| 正则撤掉 `"pricingUrl"` | 「pricingUrl 报文算额度」＋「无业务码只有 pricingUrl 文案」 |
| **源码整体回退到修复前** | **6 条**（含行为用例「112 同样触发换号」） |

⚠️ 「归 `QUOTA_EXCEEDED`」与「真的切了号」是**两件事** ——
`switchAccountOnQuota` 在无池/无候选时会返回 `undefined` 而码仍然正确。
故 `112` 必须有一条**走完整行为链**的用例（标记 → 取号传 tried → 换号重发 → 拿到内容），
只断言错误码会漏掉 issue 现象的另一半。

### 顺带记录：`qoder-adapter.ts` 的 `isBillingBusinessCode(response.status)` **恒 false**

HTTP 分支那条判据（`src/qoder-adapter.ts:809` 附近）把 **HTTP 状态码**传给了判**业务码**的
函数 —— 两者是不同命名空间（业务码是 `110`/`112`，状态码是 `2xx/4xx/5xx`），
实测 `200/400/401/403/429/500/502` 逐个喂进去**全部 false**（`110`→true）。
该分支实际只靠右边的 `looksLikeBillingError(errorText)` 兜住。
**本次未改**（不在 IKKJFH 范围内）：注释里写明是「为服务端将来改用 HTTP 状态码下发而预留」，
是否要补「从 body 里解析业务码」那条腿属独立决策，交维护者判断。

## ⚠️ 渠道原生搜索（2026-10-14 接入）

Qoder 客户端**自带** WebSearch 能力，与聊天同源同账号。本插件把它接到官方
`web_search` 工具上（`QoderAdapter.searchOnce`，见
`src/native-search-contract.ts` 的契约说明）。

### 端点与请求形状（全部来自官方客户端源码 + 真机实测）

| 项 | 值 |
|---|---|
| host | 本产品的 `encryptedInferBase`（CN = `gateway.qoder.com.cn`；国际实测 `center.qoder.sh` / `api2.qoder.sh` / `gateway.qoder.com.cn` **都能通**） |
| path | `/api/v1/webSearch/oneSearch` |
| method | `POST` |
| 鉴权 | **WASM 签名**（`prepareRequest(host, path, 'POST', 'auth', body)`，本插件已实现于 `src/qoder-wasm.ts`） |
| 请求头 | `Authorization: Bearer COSY.<载荷>.<签名>` + 18 个 `Cosy-*` 头（全由 WASM 生成）+ `X-Session-ID` |

**明文 payload**（信封内层）：
```json
{ "query": "…", "timeRange": "NoLimit",
  "contents": { "mainText": false, "markdownText": false, "summary": false } }
```

**明文 body**（信封外层）：
```json
{ "payload": "<上面那个 JSON 的字符串>", "encodeVersion": "1" }
```

**响应**：`{ requestId, pageItems: [{title, link, snippet, publishedTime, hostname, hostLogo}], searchInformation: {searchTime} }`

### 源码依据（`qoder-worker-runtime.obf.mjs`，asar.unpacked 里）

```js
p0d = "/algo/api/v1/webSearch/oneSearch"
$bt = class { async search(A) {
  let e = { query: A.query, …, timeRange: "NoLimit",
            contents: { mainText: false, markdownText: false, summary: false } }
  return (await this.sender.send(mi.builder().operation("webSearch.search")
    .endpoint("webSearch").post(p0d).withSignature("auth")
    .json({ payload: JSON.stringify(e), encodeVersion: "1" }).build())).json(m0d)
}}
// path 另有 `/api/v1/webSearch/unifiedSearch`（通义灵码环境走它）
function APl() { return ePl() ? "/api/v1/webSearch/unifiedSearch" : "/api/v1/webSearch/oneSearch" }
// endpoint host：webSearch 与 center **同一个 host**
poe = { prod: { center: `https://${Mme}`, webSearch: `https://${Mme}`, … } }
```

### ⚠️ 四个不能改错的点

1. **`hostname` / `hostLogo` 必须丢弃**：官方 output schema 是
   `additionalProperties: false`，多传字段会让 `createSuccessResult` 抛
   `ToolOutputError`，**整条调用失败**（不是少一条结果）。
   ⚠️⚠️ **但 `publishedTime` 属于另一格**（2026-10-14 PR95 审计修正）：官方
   `dsh-tool-web` 的 output schema 与 seam 的 `WebSearchSource` **都**声明了
   可选的 `publishedAt?: string`（「provider 给的发布时间戳」）—— 原注释把三个
   字段一锅端说成「schema 不允许」，对 `publishedTime` **不成立**。
   **当前刻意仍丢弃**：接它要先真机确认 Qoder 下发的是 ISO-8601 字符串，
   接错的代价是整条调用失败，收益（多一列时间）不抵风险。**待办**。
2. **url 字段叫 `link`**（腾讯叫 `url`）—— 投影时必须改名。
3. **WASM 实例必须 `dispose`**：`QoderContext` 是 wasm 堆上的 Rust 对象，
   `gluePromise` 是进程级单例，不释放会让堆只增不减 → 长上下文会话最终以裸
   `RuntimeError: unreachable` 暴毙（真实事故史见 `qoder-wasm.ts` 文件头）。
4. **两处 path 别混**：`oneSearch` 是默认；`unifiedSearch` 只在通义灵码环境下用。

### 与腾讯（buddy 系）的差异对照

| | 腾讯 | Qoder |
|---|---|---|
| 端点 | `/agenttool/v1/search` | `/api/v1/webSearch/oneSearch` |
| 参数 | `{query, type:'text2text', max_results}` | `{query, timeRange, contents}` |
| 鉴权 | `Bearer <access_token>` | **COSY 签名（WASM）** |
| 信封 | 明文 JSON | `{payload, encodeVersion}` + 加密 body |
| 结果字段 | `results[].{title,url,snippet}` | `pageItems[].{title,link,snippet,…}` |
| 上限 | 8（上游实测封顶） | 实测返回 10 条（本插件仍按官方 `MAX_RESULTS=8` 截断） |

### 实测记录（2026-10-14）

- CN 免费账号（`qfmodel` 所在的号）：`POST https://gateway.qoder.com.cn/algo/api/v1/webSearch/oneSearch?Encode=1` → **HTTP 200**，
  返回 10 条 `pageItems`。
- **与客户端真实调用逐条对比**（客户端侧证据取自本机
  `~/.qoder-cn/projects/…/d6bb315c-….jsonl` 的真实会话记录）：
  **URL 10/10 一致、标题 10/10 一致、顺序完全一致**。
- `searchInformation: { searchTime: 371 }` 是搜索耗时，客户端**未使用**该字段。

### ⚠️ 未验证

- 官方还有第二个后端：`tools.webSearch.provider = bailian`（阿里百炼 MCP，
  `https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp`，需 Bailian API Key）。
  本插件**未接入**它 —— 默认走 `qoder` 后端（用户机器上也是默认）。
- 国际版（`qoder` 非 CN）的搜索 host 官方源码写的是 `center.qoder.sh`，
  实测三个 host 都能通；本插件用 `product.encryptedInferBase`（`api2.qoder.sh`）。

## ⚠️⚠️ 远端模型目录：静态兜底表**必然腐坏**，已改走 `/api/v2/model/list?Encode=1`（2026-10-20）

### 用户报障与根因

「Qoder（含中国版）里 DeepSeek-Flash 上游已经 **0×（免费）** 了，插件列表还显示 **0.1**」。

根因是**结构性的**：本家此前**恒用编译期兜底表**（`QoderProduct.fallbackModels`，
国际版快照 2026-09-21 / 中国版 2026-09-27），一次远端请求都不发
（`catalogEntries()` 直接 `product.fallbackModels.map(...)`，`loadCatalog` 与
`syncCatalog` 是同一份）。上游改价/改免费额度/上下架模型都不会通知任何人。

**真机对账（2026-10-20，两站各自最新的 `catalog-v6`）**：

| 现象 | 兜底表 | 上游实际 |
|---|---|---|
| `dfmodel`（DeepSeek-Flash） | `price_factor = 0.1` | **`0` + `is_free` + 原价 0.1**（IDE 显示 `0.1×`划掉`0×`） |
| `mmodel` | 国际 `MiniMax-M3`/0.2、CN `MiniMax-M2.7`/0.2 | **`MiniMax-M3.1-Flash` / 0.1**（CN 的 `is_vl` 还是 false→true） |
| `fast` | 无此条 | 有（`price_factor 0.8`，见下面的版本闸门） |
| `qmodel_38max` / `qmodel_latest` / `qmodel` | 存的是**采集时刻的折后价** | 现在下发**窗口外原价**，且 `qmodel_latest` 的 `promotion` **整块被删**（我们会显示一个不存在的折扣） |
| 国际 `ultimate` / `efficient` | 无 promotion / 窗口 1M | 新增 promotion(0.2/2) / 最大档 **200K** |

### 协议（取自 IDE 产物 + 真机实测）

客户端 `qoder-worker-runtime` 的 `listModelsFromRemote`：

```js
let s = "/api/v2/model/list?Encode=1"           // 可再拼 &outerProviders=…
let A = JqA(g, s, this.authManager)             // ← WASM 签名（prepareRequest）
await this.fetchWithTrace({ operation:"listModels", endpointType:"infer",
  method:"GET", path:s, url:A.url, init:{ method:"GET", headers:A.headers } })
let E = rb(await B.text())                      // ← rb = decrypt_server_response（失败即明文）
let u = JSON.parse(E)                           // { 场景: [模型…] }
```

四条**实测边界**（`src/qoder-catalog.ts` 的模块头有完整版）：

1. **host = `encryptedInferBase`**，WASM 自己补 `/algo` 前缀
   ⇒ 实发 `…/algo/api/v2/model/list?Encode=1`（手写 `/algo` 会 404）。
2. **只发 GET、无 body**，鉴权是 WASM 生成的 `Bearer COSY.<载荷>.<签名>`（18 个头）。
3. **`Encode=1` 不保证响应加密** —— 两站实测都回**明文 JSON**
   （`decrypt_server_response` 失败即明文，与官方 `rb()` 逐字同形）。
4. **响应是 `{场景: [模型]}`**：`chat / developer / assistant / inline / quest /
   qwork / experts / qwake / app / byok_teams / byok_enterprise`；本插件取
   **`chat` ∪ `app`**（`QODER_CATALOG_SCENES`，见下节「QoDuck」）。

### ⚠️⚠️ `QoDuck`（`lmodel`）只发布在 `app` 场景 —— 只读 `chat` 会**结构性**漏掉它

2026-11-07 用户报障「qoder 国际版有个模型 QoDuck，我们的列表里没加载出来」。
实测（真实凭据，声明版本 `1.1.49` / `1.1.69` / `1.1.70` 三档各拉一遍；
`scripts/probe-qoder-duck.mts`）：

| 声明版本 | `chat` | `app` | `app` 相对 `chat` 多出 |
|---|---|---|---|
| 1.1.49 | 14 | 15 | **`lmodel`（QoDuck）** |
| 1.1.69 | 14 | 15 | **`lmodel`** |
| 1.1.70 | 15（+`fast`） | 16（+`fast`） | **`lmodel`** |

两条**决定性**判据：

- **`app` ≡ `chat` + `lmodel`，逐版本成立**；反向差集（`chat` 有而 `app` 没有的）
  **一条都没有** ⇒ 并场景**只多这一个模型**，不会带进别的东西。
- **`QoDuck` 条目里根本没有 `minimal_version` 字段** ⇒ 它**不受版本闸门管辖**，
  抬版本一分都拿不到它（抬到 1.1.70 多出的是 `fast`）。故「我们声明的版本太低
  所以服务端不发」这个假设**已被证伪** —— 真因是**读错了场景**。

条目原文（`app` 场景，`key` 即模型 id）：`{"key":"lmodel","display_name":"QoDuck",
"is_vl":true,"is_reasoning":true,"price_factor":0,"original_price_factor":0.5,
"max_input_tokens":180000,"tags":["free"],"is_free":true,"is_lite_plan":true,
"is_sensitive":true,"context_config":{"1M":{…},"200K":{…,"is_default":true},"400K":{…}},
"thinking_config":{"disabled":{},"enabled":{"efforts":{"xhigh":{},"high":{"is_default":true},
"low":{}},"is_default":true}}}`。

**可用性已实测**（不是「进了列表但调不动」）：`QoderAdapter.stream({ model:'lmodel' })`
在 **1.1.79** 身份下回 HTTP 200 + 正文 `"OK"`（`scripts/probe-qoder-duck-call.mts`）。
⚠️ 首包 **91.4 s**，而 `dfmodel` 只要 **3.7 s** —— 上游模型特性，接进列表后
表现为「这个模型很慢」，不是插件重试/超时问题。

并场景后自动走同一条展示/能力链路（`scripts/probe-qoder-duck-meta.mts` 实解）：
`name: "QoDuck · 免费"`、`contextWindow: 1000000`（`parseContextWindow` 取
`context_config` 最大档，**刻意不认** `max_input_tokens: 180000`）、
`inputModalities: ["text","image"]`、`efforts: xhigh/high/low + none`（默认 `high`）。

### ⚠️⚠️ 版本闸门：`minimal_version` 与 `COSY_VERSION = 1.1.79`

条目可带 `minimal_version: {app, cli, qoder_wake, vsc}`，服务端按**请求方自称的
客户端类型**选命名空间比较。同一账号、只改身份与版本的实测：

| 身份 + 声明版本 | `chat` 条数 | `fast` |
|---|---|---|
| `client_type=5`（cli）+ `1.1.49`（2026-10 的旧值） | 14 | ✗ |
| `client_type=5` + `1.1.69` | 14 | ✗ |
| `client_type=5` + `1.1.70` | 15 | ✓ |
| `client_type=5` + `1.1.79` / `1.1.80` / `1.2.0` / `9.9.9` | 15 | ✓ |
| `client_type=10`（app，IDE 用它）+ `0.4.8` | 14 | ✗ |
| `client_type=10` + `1.1.66` | 15 | ✓ |
| `client_type=10` + `1.1.69`（= IDE 的 SDK 版本常量 `NH`） | 15 | ✓ |

⇒ 闸门是 `{app: 1.1.66, cli: 1.1.70}`，**且目录在 1.1.70 处封顶**
（1.1.79 / 1.1.80 / 1.2.0 / 9.9.9 与 1.1.70 逐条相同）。

⚠️ **2026-11-07 起 `COSY_VERSION` 由 `1.1.49` 抬到 `1.1.79`**（用户要求）。
依据是**本机官方自称版本**，不是猜：两个产品都装到 IDE **0.5.6**
（`%LOCALAPPDATA%\Programs\Qoder` 与 `Programs\Qoder CN` 的 `.qoder-versions\0.5.6`），
其 `~/.qoder/logs/runs/<run>/manifest.json` 与 `~/.qoder-cn/logs/runs/<run>/manifest.json`
的 `cli_version` 恒为 **`1.1.79-hotfix.18`**（各取最新一条 run，逐字一致）。
取 `1.1.79` 而**不带** `-hotfix.18`：预发布版本按 semver **低于**同位正式版，
若上游把闸门抬到 `1.1.79` 本身，带后缀会静默判不过。

⚠️ `COSY_VERSION` 同时进**推理签名**（`QoderContext` 的 `Cosy-Version` 与签名载荷）
⇒ 抬版本必须实测推理仍 200：`scripts/probe-qoder-duck-verify.mts` 在 1.1.79 下
对 `lmodel` / `dfmodel` 各发一次，均 200 + 正文正常（2026-11-07）。
**其余 14 个模型不受影响**（`dfmodel` 的 `price_factor/is_free/original_price_factor`
与 `mmodel` 的改名都已是最新值）。

### HungerG app-only 路由（2026-11-25 实测）

- 同一批本机已登录账号的真实目录对照：`client_type=5/cli/agent/assistant` 两站都不返回
  `hmodel`；`10/app/app/app` 在 Qoder Global 与 CN 的 `app` 场景都返回真实 `hmodel` / HungerG，
  `is_free=true`、`price_factor=0`，且 `minimal_version.cli=9999.9999.9999`。
- `QoderProduct.clientMetadata` 继续保持 CLI 默认，常规模型与联网搜索不改身份；新增
  `appClientMetadata` 仅供二次目录探测，且只有 CLI 目录缺失、app 目录实际返回的 HungerG
  才带 `requiresAppIdentity`；该模型推理用 `session_type=app`。app 查询失败/无资格时只保留 CLI
  目录或静态兜底，不会使整个 Qoder provider 下线。成功日志记录两条目录的 count 与 ID 集。
- 真实目录 fixture 只保留模型字段，已移除账号/凭据数据；没有永久静态 free fallback。
  活动免费资格以远端 `is_free` 为准；官方限时活动至 2026-11-30，Teams/Enterprise 不适用。
- `/sash` 仍通过 `sashClientType='10'` 独立处理，不能与 `/algo` CLI/app metadata 合并。

官方规则：[Qoder](https://docs.qoder.com/zh/events/hungerg-free) / [Qoder CN](https://docs.qoder.cn/events/hungerg-free)。

### ⚠️⚠️ `is_reasoning=false` 不是「不支持思考」—— 两条信号相互独立（2026-10-20 用户追问）

用户追问：「实测 CN 的 DeepSeek-Flash 支持思考、也有档位，为什么列表里
`is_reasoning=false`？」

**因为上游这两个信号本来就分开，且可以反向**：

| 信号 | 来源 | 决定什么 |
|---|---|---|
| 思考档位清单 | 目录 `thinking_config.enabled.efforts` 的键 + `disabled` 分支 | **UI 的档位下拉**（`qoderEffortsFor`；CN `dfmodel` = 高/最大/低 + 关闭思考） |
| 是否真的思考 | 请求体 `parameters.reasoning_effort` + `enable_thinking` | 服务端行为 |
| `is_reasoning` | 目录字段 | **只是**写进 `model_config.is_reasoning` / `chat_context.extra.modelConfig.is_reasoning` |

**真机实测**（本插件自己的链路，CN `dfmodel`，其 `is_reasoning` = false，
免费模型零成本）：`reasoning_effort=max` → **238 字符**思考、`low` → **199**、
`none` → **0**（关得掉）⇒ 支持思考、档位真实生效、`false` 完全不影响。

**客户端源码同款**（`qoder-worker-runtime` 的 `fal()`）：

```js
s = r?.is_reasoning ?? false            // 目录值原样取
u = { key, …, is_reasoning: s, … }      // → modelConfig.is_reasoning
…
(0 === o?.thinkingBudget || 'none' === h.reasoning_effort || false === h.enable_thinking)
  && (l.is_reasoning = false)           // ⚠️ 只会强制成 false，**从不置 true**
```

⇒ IDE 对同一模型发出去的**也是 `false`**，我们与它逐字一致（`supportsThinking`
在适配器里**只有一处**用途：`isReasoning: fallback?.supportsThinking ?? false`）。
⇒ **不要**据此把 `efforts` 丢掉，也**不要**为了「看起来对」把它改成 true
（那会与 IDE 的请求体分叉，且 `is_reasoning` 的服务端语义**未验证**）。

⚠️ 关联记录：`performance` / `qmodel_latest` / `qmodel` / `kimi` 系等条目
同样是 `is_reasoning=false` 却有档位（INTL 的 `performance` 早在静态表年代
就登记过这一格）。

### ⚠️ 目录是**按账号**下发的，且 upsert 语义是「整体替换」

- 实测同一 provider 下不同账号拿到的条数**不同**：国际版 9 个凭据里有一个
  免费额度号，上游只给它 **2 条**（`qfmodel` + `dfmodel`），其余 17 条。
- 适配器缓存是「**上一次成功那一个账号的目录**」（20 分钟 TTL）。
  ⚠️ 导入的后果已如实登记：多账号池下，谁被选中决定菜单宽窄；
  **不要**把多个账号的目录并集起来（那会宣告当前账号用不了的模型，
  报错面比菜单短更难排查）。

### 接线三点（缺一即静默失效，与其余 12 家同形）

1. **取数在 auth 服务**：`QoderAuth.fetchModels(pool)` 只做池的**只读**读取
   （`getAvailableAccount`，不写任何账），池空时回退默认 ref。
   ⚠️ **不得**改成适配器里的 `resolveCredential` —— 它选中账号时会
   `reportAccount`（写「本次实际使用的账号」），而目录请求是周期性的
   （20 分钟刷新器），会把额度标记**改写到目录用的账号**上
   （`index.ts` 的 `activeQoderAccountId` 注释逐字警告过这个后果）。
   守卫：`qoder-auth.spec.ts` 的「池必须只读」（`updateAccount` 不得被调用）
   + `qoder-adapter.spec.ts` 的「目录取数不得走 `resolveCredential`」。
2. **`refresh()` 必须转发** `catalog.refresh`（否则后台刷新器对本家空转且零日志，
   `be42b25` 的形态）；已被 `model-catalog-parity.spec.ts` 的逐家点名表覆盖
   （12 → **14** 家）。
3. **`onCatalogLoaded` 必须接广播**（`registerQoderLlm` 已注入
   `broadcastCatalogChanged(ctx)`）：DSH 客户端把目录缓存在 `ready` 即短路的
   store 里，远端目录异步落地后不广播 ⇒ 选择器**永久**停在冷启动那份兜底表。

### 单测/探针的两个实测教训

- ⚠️⚠️ **该端点对「伪造凭据」也回 200**（返回**真实目录**）。中途一版实现把
  取数放在适配器内 + 走全局 `fetch` ⇒ **每个单测都真发 HTTPS 并拿到上游真表**，
  「自定义 product + 单条兜底表」的 4 条用例以 `Auto · x0.5`（而非 `Unknown`）
  失败。⇒ 适配器**不再自己发请求**（注入式），单测默认不接线即恒走兜底表。
- ⚠️ 既有的 `qodercn-probe.e2e.spec.ts` **「续期」用例是写操作**
  （`/device_token/refresh` 会轮换 `refresh_token` 且探针**不落盘**）——
  文件头原写「全部只读」。已加二次确认闸门
  （`DSH_QODERCN_E2E_REFRESH_CONFIRM=yes`）。⚠️ 本轮跑过一次，已把轮换后的
  凭据手工回写该 CN 账号（并同步池的 `expiresAt`），
  `userinfo` 复验 200。

### ⚠️ 不在这条链路上的东西

- **「1017」这类版本串不在模型列表里**：它是 IDE 的**遥控文案**
  （`GET {base}/ide-text/latest?namespace=…` → OSS，缓存名 `dynamic-texts.json`，
  键 `modelSelector.item.dfmodel.markdownDescription`）。模型列表只给
  `display_name = "DeepSeek-Flash"` ⇒ 我们的列表能反映「已免费」，
  但**显示不出 `-1017` 这个版本后缀**（不接 `ide-text` 就没有）。
- 本机 `~/.qoder{,-cn}/.models/{uid}/catalog-v6` 能离线解出同一份数据
  （只需 uid，`model_cache_decrypt`），但**只对该账号在本机 IDE 打开过时存在**
  ⇒ 纯插件用户恒为空；线上路径不用它，只用于排查对账。

## ⚠️⚠️ 审计补记：一轮 subagent 审计 + 对抗审计（2026-10-20，接入远端目录之后）

用户要求「对这个提交的修改用 subagent 驱动的方式启动一轮审计和对抗性审计」。
派了**两个独立沙箱**（`git worktree add --detach … 8b41403`，`node_modules` 用目录联接，
`pnpm build` 在 worktree 里会因联接失败 ⇒ 改用 `npx tsc -p tsconfig.json` +
`copy-assets` + 客户端 `build.mjs` 补 `lib/`）。主工作区**三次指纹比对零改动**。

### 真缺陷 1 ★★：能力/元数据判据的**取值域**从「编译期超集」变成「按账号变化的子集」

`inputModalitiesFor()` 与 `stream()` 的模型元数据改查「当前目录」后，而 Qoder 的目录是
**按账号**下发的（实测：一个免费额度号上游只给 2 条）⇒ 目录里没有的模型被当成「未知」：

| 场景 | 只查远端（缺陷态） | 取并集（现行） |
|---|---|---|
| `dmodel` + 远端大目录 | ✅ | ✅ 远端优先 |
| `dmodel` + 远端只剩 2 条 | ❌ **硬拒图片** `UNSUPPORTED_CONTENT`；`name` 退化成裸 id、`context`/`reasoning` 消失、请求体 `display_name`/`max_input_tokens`/`is_reasoning` 一并退化 | ✅ 回退静态表 |
| `fast`（只在远端有） | ✅ | ✅ 远端命中 |

**修法**：`catalogModel()` = 远端 ∪ 静态表（**能力/元数据**判据取并集）；
**菜单（`listModels`）仍远端独占**（不能把账号用不了的模型摆出来）。
`resolveModel` 与 `listModels` 共用 `loadCatalog()`，故用「静态表专用的第二个
`ModelCatalog` 实例」做回退，复用骨架自己的装配逻辑（原来想在适配器里重写，
那会是同一语义的第二套判据）。

⚠️ 我复现时的读数（`resolveModel('dmodel')`）：无远端 → `name="DeepSeek-V4-Pro"
modalities=["text","image"] context={"contextWindow":1000000}`；远端只有 `fast` →
`name="dmodel" modalities=["text"] context=null reasoning=null` + `stream()` 硬拒。

### 真缺陷 2：`isFree` 端到端未通（Jet Hub「免费额度」分组拿不到）

`plugin-src/client/model-groups.js` 的免费桶**只认** `model.isFree === true`，
`src/cline-adapter.ts` 的成文约定也是「`isFree` 必须透出」；解析层已产出它，
但 `toCatalogEntry()` **从不写**这个键（改造前也如此 ⇒ 不是本提交引入的回归，
但提交信息「免费标记跟随上游」说过了头）。已补一行透出 + 用例。

### 对抗审计：六条**假绿**（我逐条独立复现）

| 变异 | 变异后读数 | 缺口 |
|---|---|---|
| `refresh()` 空转（成员在、什么都不做） | `model-catalog-parity` **49 passed** | 该守则只判 `typeof === 'function'` ⇒ 抓不到「转发但空转」，而它引用的 `be42b25` 缺陷恰是空转。**已如实收窄其声明范围**（行为面由各家自己的 refresh 用例承担；该文件多数 CASE 不注入 `fetchRemoteModels`，通用化会真发网络） |
| `supportsDisable = true` 恒真 | 4 spec **175 passed** | 无用例喂「无 `disabled`」的远端条目 ⇒ 已补（会给所有模型臆造「关闭思考」档位） |
| `parseEfforts` 末尾 `sort()` | **175 passed** | 「不要排序」铁律无守卫；唯一可观察序的期望值恰是字典序 ⇒ 已补非字典序输入 |
| `readString` 去掉非空 | **175 passed** | 空串 `key`/`display_name` 零覆盖（放过 ⇒ DSH `INVALID_CATALOG` ⇒ provider 整个消失）⇒ 已补 |
| 删池读 `.catch(() => null)` | auth+adapter **111 passed** | 「池读 reject 不炸」零守卫；且 `await` 原在 `try` **之外**，reject 会抛穿 ⇒ 已把整段收进 `try` + 补用例 |
| `fallbackModels` 置空 | 9 条 describe **9 passed** | 断言写成 `toBe(QODER.fallbackModels.length)` 是**同义反复**（`0 === 0`）⇒ 已改成 `>0` + **内容锚定**（`dmodel` 必须存在）。⚠️ 真正抓住「菜单变空」的是 parity 的 (j)（实测 `1 failed`），但那 3 条自己不承重 |

### 解析口径对齐官方客户端（审计发现 + 我的独立发现）

| 项 | 官方（本机产物取证） | 我们（修前 → 修后） |
|---|---|---|
| 档位白名单 | `k3 = ["none","low","medium","high","xhigh","max"]`（**6 个，无 `minimal`**） | 7 个（多 `minimal`）→ 对齐 6 个；中文名表保留 `minimal` 但注明「不在线上白名单」 |
| `efforts` 形态 | `sgi()`：**数组 / 逗号或空格字符串 / 对象** 都认（并去重、过白名单） | 只认对象 → 三形态都认 |
| `available_reasoning_effort` | `R3({thinking_config: 该字段})` ⇒ 它是**一个 thinking_config 对象** | 直接当档位表解析（恒空）→ 包一层；并按官方短路语义，**只在条目自身既无档位也无 `disabled` 时**才读它 |
| 顶层 `default_effort` | `c = ci(e.default_effort ?? e.defaultEffort)`，作默认档兜底 | 未读 → 已读 |
| `is_default` | `vhc()`：**蛇形与驼峰都认** | 只认蛇形 → 都认 |
| `supports_disabled` | `l = a?.supportsDisabled \|\| e.supports_disabled \|\| e.supportsDisabled` | 只看 `thinking_config.disabled` → 补顶层两条腿 |

### 本轮**未修**（已登记，等真机/用户决策）

- **R4 折扣展示口径**：官方 `yo0()` 是「当前价恒取 `price_factor`；划线原价 =
  `promotion.active ? beforePromotionPriceFactor ?? originalPriceFactor : originalPriceFactor`」，
  **从不做 `before×discount` 乘法**。我们的 `qoderDisplayName()` 用**本地时钟推窗口 + 乘法**
  （既有代码，非本提交引入）。改动会改用户可见文案 ⇒ 待拍板。
- **R5**：`refresh()` 先清 `catalogAt=0` 再拉，失败后停在 0 ⇒ 冷却（30 s）一过就重打上游
  （同形态 accio/trae 也有）。
- **R6**：`decrypt_server_response` 的**真加密**分支零覆盖（两站实测都回明文）；
  上游真加密时会 `JSON.parse(密文)` 抛错 ⇒ 静默回退兜底表（只留一条 warn）。
- **R7**：黑名单按 id 写、不随目录收缩而收缩 ⇒ 大目录下点过「关闭全部」后切到
  2 条目录的免费号，`listModels` = 2 − 黑名单 = `[]` ⇒ **DSH 隐藏整个 provider**
  （设置页走 `listAllModels()` 仍可逐条恢复）。端到端复现需真实多账号池，**未实测**。

### 三条过程教训（比结论更值钱）

1. **「守卫有牙」与「取值域正确」是两件事**：提交前我做过 4 处变异验证（都变红），
   但**没有一处**问「我把谁的取值域换掉了」⇒ 缺陷 1 就是从这个缝里漏出去的。
2. **新写的守卫自己可能是假绿**：我给缺陷 1 写的图片回归用例**直接 `stream()`**，
   没有先把远端目录读进缓存 ⇒ `catalogSource()` 还是静态表 ⇒ 变异打不中它
   （变异验证实测：`92 passed`）。**先加载再断言**才是真判据。
3. **变异脚本的锚点必须先自证**：CRLF 上 `replace` 会静默不生效；本轮另有两条锚点
   因「把 `await` 移进 `try` 后缩进变了」而失配 ⇒ 必须报 `PATCH-NOT-APPLIED`
   而不是当成「无牙」。

---

## ⚠️⚠️ 审计补记（2026-10-21，!136 / !137 合并后 5 路 subagent 审计）

完整报告：`docs/audit/pr135-138-merge-audit.md`。这里只留与本家直接相关的。

### ① 真缺陷（**已修**）：`isFreeModel` 只查远端 ⇒ 免费模型被判收费

`QoderAdapter.isFreeModel` 原写成 `this.catalogSource().find(...)`，
而 `catalogSource()` = `remoteModels ?? fallbackModels` —— **远端一落地就把静态表顶掉**。
本家目录是**按账号**下发的（免费额度号只给 `qfmodel` + `dfmodel`，见本文件上一节）
⇒ 静态表里标了 `isFree: true` 的模型被判「未知 ⇒ 非免费」
⇒ 跳过「免费模型不受锁定约束」的短路 ⇒ 锁定永久积分时被 `allowPermanent=false`
拦下、报出「额度都属于永久」这类**与事实相反**的错误 ⇒ **本家 2026-10-21 报障原地复发**。

实测（`lib/` 重建后真跑）：

```
①远端收缩目录（无免费） isFreeModel(qmodel_38max) = false   ★ 应为 true
②远端只含 qmodel_38max isFreeModel(qfmodel)       = false   ★ 应为 true
③未接线远端            isFreeModel(qmodel_38max) = true    ✓
```

⚠️⚠️ **同一文件的 `catalogModel()` 注释逐字记过这个反模式**
（「第一版把它写成 `catalogSource().find(...)`，被独立审计打穿」）——
能力判据当时改对了，**免费判据又写回了它**。⇒ 改任何「按 id 查目录」的判据前，
**先看 `catalogModel()` 的注释**，用它、别用 `catalogSource()`。

⚠️ **判据方向不对称**（为什么必须保守）：判**收费**只是用不上（可恢复）；
判**免费**会绕过锁定**真烧永久积分**（不可逆）。

### ② 真缺陷（**已修**）：`fetchQoderBalanceDetailed` 会抛 ⇒ 并发批量隔离失效

`creditsHeaders` 原本在 try **之外**（!136 把串行 `for` 改成 `Promise.all` 时漏了它）
⇒ 凭据形状异常（如解码出 `null`）时它抛 ⇒ `Promise.all` reject
⇒ **整批** `credits.balances` 变 `ok:false` ⇒ 客户端把同一句 message 盖到
**每一个**账号卡片上。⇒ 已包进 try，返回 `{balance:null, error:'…（凭据不可用）'}`。

### ③ 文案（**已修**）：`remedy` 不得写死站点、不得断言机制

原写死「Qoder **国际版**端点在本机被阻断（TCP 能连通、TLS 握手被丢）」，
而该分支被 `isQoderFamily` **两站共用** ⇒ 中国版用户读到与同一句里主机名
自相矛盾的结论；且对 `ENOTFOUND`（DNS）说「TCP 能连通」是事实性错误。
⇒ 只留出路（站点由 `subject` 主机名点名）。

### ④ **未修**（已登记，**需真机才能定稿**）：兜底表 `dfmodel` 无 `isFree`

两站 `dfmodel` 都没有 `isFree`（`priceFactor: 0.1`），而本文件记着上游它是
`price_factor = 0` + `is_free`（0.1 是被划掉的原价）
⇒ 远端不可用时（兜底路径）`isFreeModel('dfmodel') = false`，而 !137 的 spec
头注释把 `DeepSeek-Flash` 当免费模型之一。

⚠️ **为什么不直接补 `isFree: true`**：若上游的 `is_free` 是**按账号**下发的，
把它写进**静态**兜底表会让**付费账号**被判免费 ⇒ **绕过锁定烧永久积分**（不可逆）。
⇒ 需先真机确认「付费账号下 `dfmodel` 是否仍 `is_free`」。

### ⑤ 前端还差一格收窄（**未修**，前向防御）

后端 `splitBuddyCreditsByExpiry` 已把 `deductionEndTime` 的判据**收窄**为
「只接受 `number` 或数字字符串」（挡住了 `true → 1` 与 `[ms] → 单元素数组`
这两格），而**前端 `packageExpiryMs` 仍是裸 `Number()`** ⇒ 同样两格两站分叉。
可达性低（写入方都同时给 `deductionEndTime`）⇒ 登记为前向防御缺口。

## ⑦ 出口代理与失败分类（2026-10-25 审计：3 域合规 + 2 域对抗，67 次变异）

本节登记 `618a090`（per-账号出口代理）/ `d55a41e`（端口探活分道）/ `551a44b`
（失败分类拆两张表）/ `c5dbf3f`（锁定报错说清原因）这一批的**审计结论与后续修正**。

### 语义表：类别 → 动作（必须逐格同构于同族）

| 类别 | 判据 | 换号 | 写冷却 |
|---|---|---|---|
| `quota` | `QUOTA_EXCEEDED` / `110` / `112` / `pricingUrl` / 余额文案 | ✅ | ✅ 至 UTC+8 当日 24:00 |
| `rate` | `RATE_LIMIT` / 429 | ✅ | ✅ 1h |
| `auth` | `AUTH` / 401 / 403 | ✅ | ❌ **绝不** |
| `upstream` | `SERVER` **且** 上游/网关故障文案 | ✅ | ❌ **绝不** |
| `other` | 其余（400 参数错、风控页、空响应…） | ❌ | ❌ |

⚠️ `auth` / `upstream` 只换号不写冷却，是 **2026-10-06「一个请求封死整池」事故**
换来的不变式（同 loomy / raccoon / minimax / accio）。

### ⚠️⚠️ 本轮修正的三条（都是「本 PR 的目标没覆盖到真实主导形态」）

**① 网关 5xx 原先**不换号**，而它才是实测主导形态**（审计 B1-1）

对抗审计扫了本机**全部 1374 个会话 / 163 条真实 qoder 失败**，按形态计数：

| 真实形态 | 次数 | 旧判据归类 |
|---|---|---|
| `qoder: <html>…504 Gateway Time-out…</html>` | **74** | `other` ⇒ **不换号** |
| `First Token Timeout or Upstream Timeout (504/model_error)` | **6** | `other` ⇒ **不换号** |
| `Error in upstream response (provider_error/model_error)` | 16 | `upstream` ✅ |

⇒ 本 PR 原以为的核心目标（`provider_error`，16 次）**不是主导形态**；而前两种
（共 80 次）既不换号、终态又是 `SERVER`（在宿主 `DEFAULT_RETRYABLE_CODES` 里）
⇒ 还要**白重试 5 次**。修法：`looksLikeUpstreamProviderError` 增补
`gateway time-?out` / `bad gateway` / `service unavailable` /
`(first token|upstream) timeout`，并加**双向**用例（504 必须换号；
`504 + billing 文案` 仍必须归 `quota`；`internal server error` / `request timeout`
仍必须归 `other` —— 判据不得放宽成「5xx 全体」）。

**② 折算路径没接 per-账号代理 ⇒ 墙外环境下该渠道从聚合轮换里静默消失**（审计 A2-17 / B2）

本 PR 把代理接进了**四条腿**（推理 / 原生搜索 / 余额选号 / 登录续期目录），
**折算这条漏了**：`qoderExpiry(credential, product, cached?)` 无 fetcher 形参、
内部 `fetchQoderCreditBalance(credential, product)` 走**全局 fetch** ⇒
墙外折算恒失败 ⇒ `UNUSABLE` ⇒ 被 `rankCandidates` 剔除 ⇒
**用户在聚合轮换列表里永远看不到 qoder / qodercn**，零报错、零日志，
而面板（走选号器那条腿）看起来完全正常。

⚠️ 这**不是**「与本 PR 无关的既有缺口」：`src/index.ts` 明写
「`credits` 与 `expiry` 是两个独立消费域……**两条腿缺一不可**，这正是本仓库
记过 6 次的那类静默陷阱」，而本 PR 恰好只接了 credits 一侧；
`provider-expiry.ts` 的 `minimaxIntlFetchFor` 注释更**逐字**点了同一个症状
（「只把 fetcher 接进了选号器与适配器 —— 折算路径一行没改」）。
修法：`ProviderExpiryDeps` 加 `qoderFetchFor`（**与 minimax 分两个键** ——
两家的解析器是不同实例，合成一个会让「只接了一家」静默通过），
`qoderExpiry` 加第 4 形参，`createProviderExpiry` 的 `qoderFamilyExpiry(QODER, deps)`
透传；守卫是**行为级**（真跑 `createProviderExpiry`，断言注入的解析器**按该
accountId** 被调用、且它返回的 fetch **真的被用去发请求**）——
⚠️ 同族先例 `minimax-proxy.spec.ts` 用的是源码文本断言，本仓库已多次实测
其对「字面量留在死分支里」无感。

**③ 非法代理字符串会让账号**永久不可用**，且入口 **UI 可达**（审计 B2-1）

`sanitizeAccounts` 用 `{ ...candidate }` **原样透传**代理字段，只限「是不是字符串」、
不限「是不是合法代理」。实测：

```
backup.import（载荷 qoderProxy = "ftp://host:21"）→ ok:true、账号落池
  → 此后该账号每次取 fetcher 都抛「代理地址无效 — 不支持的协议 ftp」
  → 该账号【永久不可用】
```

⚠️ 客户端**有**导入按钮 ⇒ 这条路径 UI 可达（审计先只找到 `account.create` 那条
「零客户端写入点」的腿，对抗轮才找到真正可达的入口）。
修法：`sanitizeAccounts` 的四个代理字段统一过 scheme 闸
（`http` / `https` / `socks5`），**非法就清掉该字段**（降级直连）而**不是**丢弃整条
账号 —— 删一个字段比删一条账号可逆得多，且面板上「当前：直连」一眼可见、可重填。
⚠️ 修在这一处（而不是四个 provider 各自的读取侧）的理由：`sanitizeAccounts` 是
「外部数据 → 池」的**唯一闸门**（`state.json` 读取与 `backup.import` 都过它），
四个读取侧（`opencode.ts` / `gemini-proxy.ts` / `minimax-proxy.ts` / `qoder-proxy.ts`）
**同形**地 `throw`，四处同改极易只改一家而分叉。

### ⚠️ 代理口令的泄漏面：**去向决定定级**（对抗审计 B2 的翻案）

审计先报了 2 个 P0，对抗轮**逐条实测去向链**后**降为 P2**：

| 潜在去向 | 实测结果 |
|---|---|
| 宿主 `ctx.logger` | ❌ `testProxy` 期间 logger 调用 **0 次**（handler 返回信封不抛，注册处 `catch` 不触发） |
| 客户端 `console.*` | ❌ 该文件全文零命中；`error` 只进 `React.createElement('p', …)` |
| 落盘 / 会话历史 / 模型上下文 | ❌ 都不 |
| 用户自己的弹窗 | ✅ **唯一落点** |

⇒ **没有一条后果链能到达「用户以外的人」** ⇒ 不够 P0。
但**仍修了两处**（都便宜且方向明确）：

1. `qoder.testProxy` 的失败文案曾写
   `` `代理 ${label}（${url}）没有在监听` `` —— `label` 已脱敏成
   `http://user:***@host:port`，紧接着又把带**明文口令**的 `url` 贴回来，
   **同一句里自己拆自己的台**（且错误行是用户最容易整段复制/截图的东西）。
   ⇒ 删掉 `（${url}）`，只回显 `label`。
2. 四家 `set*Proxy` 的**日志**都直接拼原始 `proxy` ⇒ 口令明文进日志。
   ⇒ 统一走中立模块 `src/proxy-mask.ts` 的 `maskProxyPassword`。
   ⚠️ 池**不能** import `opencode.ts`（provider 实现在依赖图上层，会成环），
   而复制一份正则进池里正是本仓库「**同一语义两套判据**」的红线 ⇒
   脱敏实现住在**双方都能依赖**的中立文件里。

⚠️ **定级判据可推广**：说「泄漏」必须能说出「**谁**在什么条件下拿到它」。
「用户自己看自己刚敲的口令」不是 P0；而「口令进日志文件、被随手贴进 issue」
是**用户发起**的次级风险（条件性、人为中介）。

### ⚠️⚠️ 两处仍**未修**（已登记，附理由）

**① 401/403 分支把「额度文案」判在「认证续期」之前**（审计 A1-F-02，对抗轮判 OVERSTATED）

`:1733` 的 `isBillingBusinessCode(status) || looksLikeBillingError(errorText)`
排在续期分支之前 ⇒ `401 + "Billing daily count exceeded"` 会让**全池每个账号各写
一个近乎一天的冷却**（`recordsQoderRateLimit('quota') = true`、
冷却 = `nextUtc8DayStartMs()`）—— 正是「一个请求封死整池」的形态。
且该顺序与本文件**自己的注释**矛盾（`:1725-1728` 说「401/403 的第一处置是续期」）。

⚠️ **为什么不修**：对抗轮扫了**全部 1374 会话 / 163 条真实 qoder 失败**，
`401/403 + 余额文案` **零命中**（`401 = 0`；`403 = 54 且全是 10605 排队帧`；
billing 文案**恒走 `(110/model_error)` 即 HTTP 200 + SSE 通道**；
`402 = 0`）⇒ 属「**结构可达、零实测**」，按本仓库成文判据（同类前提在 codearts 上
141 会话零命中即撤回）应降级。
⚠️ 且 A1 给的修法有**副作用**（B1-3）：在「续期失败」子分支会把上游原文替换成
`credential expired and refresh failed` —— 与「**文案本身就是出路**」红线同型
（用户会去重新登录，而真因是额度/网关）。⇒ 要修必须同时保留原始 `errorText`
（拼进 AUTH 消息或作为 detail），并补「原文仍在 message 里」的用例。
**留给能真机复现该共现的人做。**

**② `auth` 行的「换号」语义也未实现**（审计 B1-4，A1 漏了这半边）

语义表承诺 `auth ⇒ 换号 ✅`，但 `:1712-1756` 分支内**没有任何**
`switchAccountOnQuota` 调用（只有额度那处硬编码）⇒ 401/403 续期失败与第二发 401
**都直接抛**，池里第二个账号**永不被尝试**（实测 `picks=[]`：**根本没去取号**）。
若某账号 `refresh_token` 失效，整条请求失败而池里可能仍有可用账号 ——
与 accio「登录 N 个账号 ≠ N 倍可用性」同型。

⚠️ 另：对抗轮实测 `'AUTH'` **永不入参** `classifyQoderFailure`
（`:1774` 的 `httpErrorCode` 只在非 401/403 分支被调；`:1840` 的 SSE 生成器只抛
`EMPTY_RESPONSE` / `TRANSPORT` / `SERVER` / `QUOTA_EXCEEDED` / `QUEUE`），
6 种 SSE 认证形态实测**全部 → SERVER → other** ⇒ `auth` 那格当前是**死代码**
（不是纵深防御），M8（auth 也写冷却）只红一条纯函数用例、**零行为守卫**。
**留给按 F-01 修法一并实现的人**（AUTH 走类别表 ⇒ 换号 + 不冷却，并加
「第二发 `body.token`」的行为用例）。

## ⚠️⚠️ 传输级失败必须换号（issue IKR5ZD，2026-10-31 修复）

用户报障（2026-10-28）：「`qoder: transport error: fetch failed`；到 `api2.qoder.sh`
的 TCP 连接 10s 超时，**重试不换 IP**，错误丢失 cause」。本地逐条取证：

| 指控 | 结论 |
|---|---|
| 10s 连接超时 | **不是插件设的** —— undici 默认 `connectTimeout`。用保证不可达的 `192.0.2.1` 实测 `10,713ms`，错误形态 `TypeError: fetch failed` → `cause.code=UND_ERR_CONNECT_TIMEOUT`、`cause.message` 含 `attempted address: …:443, timeout: 10000ms` |
| 重试不换 IP | **成立且更硬**：该域名有 **2 个 A 记录**（`47.57.188.188` / `8.223.13.163`），但 `dns.lookup` 默认**只回第一个**，连打 **8 次建连全部落在 `47.57.188.188`**；而适配器对 transport 错误**零换号**（`fetch` 只 1 发、池 `getAvailableAccount` 0 次），宿主又把 `TRANSPORT` 当可重试码（`DEFAULT_RETRYABLE_CODES`，`maxRetries=5`、退避 500ms→10s）⇒ **6 发全打同一条出口**，对「路由被阻断」等于零重试 |
| 错误丢失 cause | 对象层面**不成立**（`{ cause }` 从首版就有，issue 那个版本 `e8d14c6:src/qoder-adapter.ts:1703-1704` 也带着）；但 **message 只有 `fetch failed`**，可操作信息在两级 `cause` 之下 ⇒ 用户视角成立 |

### 修法（三条，`src/qoder-adapter.ts`）

1. **transport 错误换号**：`sendEncrypted` 外包一层 `try/catch`，命中 `code==='TRANSPORT'`
   就调 `switchAccountOnQuota(..., 'transport')` —— **换号 = 换出口**（每账号可配独立
   代理，见 `618a090`「国际版 SNI 阻断下唯一出路」）。修前这条调用**一次都执行不到**。
2. **预算 2 次**（`QODER_TRANSPORT_MAX_RETRIES`）：**只换号、不同号空转** —— 同号重连对
   阻断路由无效，而「瞬时抖动」宿主已经用退避重试 5 次兜了；再叠一层只会把「完全离线」
   从 10s 放大到 30s/轮。换不到号就**立即抛**。
3. **message 带 cause 链**（`transportErrorDetail`）：沿 `cause` 取最多 4 层、去重、
   自引用不发散，输出形如
   `qoder: transport error: fetch failed ← UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: 1.2.3.4:443, timeout: 10000ms)`。
   ⚠️ 结果过 `maskProxyPassword` 脱敏 —— 顺手把该函数从**锚定 `^`** 改成全局非锚定
   （原来对「地址夹在句子中间」静默漏脱敏，而那正是错误文案最常见的形态）。

### 三条边界（与 `minimaxFetchWithRetry` 同款）

只处理传输错误（4xx/5xx 是服务端明确答复，重试只会掩盖真因）／**abort 绝不重试**／
耗尽后抛**原错误**并保住 `cause`。

⚠️ abort 的判据**只留一处**（`sendEncrypted` 的早退）：在重试循环里再判一遍是
**不可观测的等价变异**（实测删掉它全绿 —— 因为 abort 时 `sendEncrypted` 抛的是原始
错误、非 `TRANSPORT`，循环里上一行的码判据先 rethrow 了）。行为由「abort ⇒ 只发一发」
的服务级用例守住。

### 仍未修（如实登记）

`dns.lookup` 的**单地址**行为没动：真要「换 IP」得对 `api2.qoder.sh` 取 `all:true`
再逐地址尝试，那属于出口层改造，风险比换号大，单独一轮再定。
`fetchFor` 的代理侧同理 —— 该域名若在某条链路上被 SNI 阻断，**给账号配代理**仍是当前
唯一出路。

### 复审修正（同日：一名审计 + 一名红队跑本分支，抓出的东西）

- **P1 安全回退已修**：给 `maskProxyPassword` 去掉锚定时，第一版顺手把字符类收窄成
  `[^:@/\s]` / `[^@/\s]`，于是 `http://a b:s3cr3t@h:1` 这种**带空白的脏值**从
  「已脱敏」退回「明文输出」。`account-pool.ts` 的 `proxyLogText` 明写它接收
  「备份文件原样透传的脏值」⇒ 这条影响面是真实日志。**字符类必须保持宽口径**
  （`[^:@/]` / `[^@/]`）：**宁可多遮，不可漏遮**。
- **P1 假绿已删**：原「换号重发」用例拿「两发 `Authorization` 不同」当判据 ——
  COSY 载荷每次带新 `requestId`，**同一账号连发两次也必然不同** ⇒ 断言恒真，
  连「换回同一个号」的变异都能过。改为「池返回**缺 uid** 的凭据 ⇒ 必然抛
  `MISSING_CREDENTIAL`」——这条能真正证明用的是**池返回的那份凭据**。
- **P2 无牙用例已换**：原「HTTP 500 不被传输级重试吞掉」没有判别力（500 被归
  `other`，且它的 `LlmError` 在新 `try` **之外**抛，新 catch 根本看不到）。
  改成「`fetch` 抛**非传输**错误时不得被包装成 TRANSPORT、一发即止」。
- **P2 强化**：`transportErrorDetail` 补 `String(code)` 兜底（`code` 是 Symbol 时
  原来会**自己抛错顶替原始错误**）与 **512 字符截断**（实测 10 万字符 cause 会原样
  进日志/UI）；用例补上 cause 为字符串/普通对象/深链/相邻重复/2 跳自引用/超长。
- **P2 注释说反已改**：正文里「换不到号才同号退避重试」与实际（**立即抛**）不一致。
- **已登记的边界**：① 只覆盖**建连腿**，SSE 中途的 `sse transport error` 被
  `classifyQoderFailure` 归 `other` ⇒ **不换号**（正文可能已吐一半，换号会重复内容，
  刻意如此）；② transport 换号会把上一个号塞进本次请求的 `tried`，后续额度换号
  少一个候选（非永久损失，transport 不写冷却）；③ `classifyQoderFailure` **永不**
  返回 `'transport'`，该成员只作内部入参；④ `transportErrorDetail` 是仓内**第 7 份**
  「沿 cause 链取信息」的实现（另有 `opencode-rpc.ts` 的 `describeFetchError`、
  `minimax.ts`、`network-hint.ts`、`refresh*.ts`），口径重叠、有漂移风险，暂不合并。

### 第二轮（红队）补记：无牙与不可观测，逐条登记

| 腿 | 变异 | 现在 | 处置 |
|---|---|---|---|
| 限深 4 层 / 相邻去重 | 4→1 / 去掉去重 | **有牙**（已补深链、重复、2 跳自引用、Symbol code、10 万字符截断用例） | 已补 |
| 换号后 `ensureUid` | 删掉 | **有牙**（缺 uid ⇒ `MISSING_CREDENTIAL` 用例） | 已补 |
| 换号 = 换出口 | 把 `fetcherForCurrentAccount()` 提到循环外 | **有牙**（新增 `fetchFor` 观测用例：出口序列必须是 `['acct-A','acct-B']`） | 已补 |
| 换后不采纳新凭据（`credential = switched.credential`） | 删该行 | **无牙、且无法观测** | **如实登记**：两份凭据的差异只在 WASM 的 `COSY` 签名内部；`machine_id: ''` 与「缺 uid」两条替代判据实测都不可区分（后者抛点在 `ensureUid`、在 switch 内部）。保留该行 + 代码评审，**不编恒真用例** |
| `authRefreshed = false` | 删掉 | **无牙** | 只有「401→transport→401」的顺序能观测；该场景代价 > 收益，**登记**为未覆盖 |
| `shouldRotateQoderAccount('transport')` | 改 false | **无牙（死代码）** | `classifyQoderFailure` 永不返回 `'transport'`，transport 换号是**直接调**；已把注释改成「别当承重件」 |
| 删 `transportRetries += 1` | — | **挂死**（不是变红） | 循环全是已 resolve 的微任务 ⇒ 事件循环闹钟饿死、vitest 的 `testTimeout` **不触发**，只能靠 CI job 超时。**登记**：这行若被误删，CI 表现为「挂到超时」 |

另外两条**行为**结论（都已改掉）：
- `activeAccountId` 为 `''`/`undefined` 时（探测适配器 `currentAccountId: () => entry?.id ?? ''`），
  换号拿不到排除通道、池可能把同一个号还回来 ⇒ 白等一个 10s。现在**直接抛**。
- 换号期间池自己抛错（如 `pool read failed`）会顶掉原始 `TRANSPORT`、`cause` 也没了 ——
  与「保住 cause」主旨相反。现在**只吞非 `LlmError`**（`LlmError` 是刻意的判断，如
  `MISSING_CREDENTIAL`，必须如实报出）。

## ⚠️ 多账号同机的「物理设备锁」（issue #17，2026-11-03 核对）

Qoder 服务端按**设备指纹**（`Cosy-MachineToken` + `Cosy-MachineType`）限制每日领取：
同一台机器上第一个账号领完后，其余账号的 claim 会回

```json
{ "status": "BLOCKED", "failureCode": "SAME_PERSON_ALREADY_CLAIMED" }
```

**这不是登录失效，也不是本插件的缺陷**：设备身份由 Qoder 桌面端的 UMID 生成，
同一台机器天然只有一套；重新登录、删卡重加、换账号都**无法绕过**（服务端就是
按设备计数）。⚠️ 仓库的 `QODER_MACHINE_TOKEN_PATH` 可以把身份指向另一份 token 文件，
但它只用于**单测隔离/排查**（生产不会自动切换设备身份），不要用它来规避设备锁。插件现在把该 failureCode 翻成「同一设备今日已由其它 Qoder 账号领取
（上游设备锁），换设备或明日再试」，避免用户误以为是登录坏了。

⚠️ **不要**为了「让多账号都能领」而给每个账号伪造不同的 `Cosy-MachineToken` ——
那是规避上游反滥用设备锁，既不稳定也可能违反服务条款；多账号需求应分设备。

### 与 issue 里另外两条的关系（均已核对）

- **`/claim` 请求体**：本仓 `claimQoderCampaign` 一直是 `body: ''`（`content-length: 0`），
  issue 说的「必须发空串」**已经是现状**，无需改。
- **Linux 路径**：`findRuntimeInfoExecutable` 走 `<home>/.qoder{,-cn}/.bin/umid-*/runtime-info`
  （非 Windows 用无 `.exe` 的名字），磁盘退路是
  `~/.config/Qoder{," CN"}/SharedClientCache/cache/machine_token.json`。issue 提到的
  `~/.local/opt/qoder` / `~/.config/com.qoder.app.stable` 不在现有候选里；但它们是否是
  Linux 上 UMID 的真实数据目录**尚未在 Linux 实测**，不能断言「不需要追加」——
  若 Linux 用户拿不到身份，应先用 `QODER_RUNTIME_INFO` 指向真实可执行文件验证。若 Linux 用户仍拿不到身份，
  应先用 `QODER_RUNTIME_INFO` 指向真实的 `runtime-info` 验证，再谈路径扩展。

## ⚠️⚠️ 「积分显示永久，但实际有到期时间」（issue IKTLMX，2026-11-08）

### 报障

账号卡片写「积分 **3000 永久 3000**」，而 Qoder 官方「用量明细」页把同一批 3,000 拆成
**30 个资源包 × 100 credits**，逐条带有效期 `2026-11-07` … `2026-12-07`（每天一条、
等距推进，末尾 6 条标橙色「即将到期」）⇒ 每笔 **30 天后作废**。

→ 显示「永久」不只是文案不准，而是**废掉了「临期」桶的唯一功能**：那 3,000 最迟
30 天内归零，用户看见绿字「永久」就不会去抢救。

### 真机取证（8 个账号，只读 GET；结论：**上游确实不给日期**）

- `/sash/api/v2/me/usage` 的 `addOnQuota` 形状恒为
  `{total, used, remaining, percentage, unit:'credits', detailUrl}` —— **无任何日期字段**
  （实测 1200 / 1500 / 2700×3）。
- 8 个真实账号（`qoder` 5 + `qodercn` 3）**全 HTTP 200**；`expiresAt` 恒
  `253402214400000`（`9999-12-31` 永久哨兵）—— 那是 `userQuota`（套餐额度）的
  语义，**`addOnQuota` 不该继承它**。
- `dedicatedResourcePackages` 在 8 个账号上一律 `undefined`（该支路是**企业**「专用
  资源包」概念，对个人账号是死代码）。
- 24 条候选逐包端点（`resource-packages` / `usage/packages` / `billing/usage` …）
  全回 `{"errorCode":"NotFound"}`；13 个 `Cosy-ClientType` 取值（`1`…`11` / `app` /
  `ide` / `cli`）**响应逐字节相同** ⇒ 不是客户端类型门控。
- 真数据源在**官方网页**：`https://g.alicdn.com/qbase/qoder/0.0.750/index.js` 里的
  `g(t)` 把 `details[].expiresAt` 归一成 `quota_detail`，端点
  `/api/v2/me/usages/big_model_credits` —— 但它要 **Web 会话 Cookie**，不认 OAuth
  `access_token`（9 个 Cookie 名 + `Bearer` 全试 ⇒ 401；挂 openapi 网关 ⇒ 404）。
  本机也无 Qoder IDE 可逆向（`D:\Qoder\resources\app.asar` 不存在）。

### 根因：不是解析 bug，是「**到期未知**」被渲染成「**永久**」

`src/qoder-credits.ts` 的 `parseQoderUsage` 对 `addOnQuota` **刻意不传**
`expiresAtMs`（传了就是把套餐的 9999 哨兵按到资源包头上，那个决定是对的）⇒
`toPackage` 不写 `deductionEndTime` ⇒ 客户端 `splitCreditsByExpiry` 走
`!known` 分支 ⇒ 进 `permanent` 桶 ⇒ 卡片打印「永久 3000」。

### 修法：`expiryUnknown` **子量**（只动展示，不动分桶）

- `CreditPackage.expiryUnknown?: boolean`（`src/credits.ts`）标记「**会过期、但拿不到
  逐笔到期**」；`toPackage` 只在显式传 `true` 时写该键（`addOnQuota` 那一路）。
- `splitCreditsByExpiry` 新增 `unknownExpiry` 累加器，**是 `permanent` 的子量、
  不是并列的第 5 个桶**（守恒式仍是四段 `permanent + longTerm + expiring +
  expired === total`）。
- 展示层（`formatExpirySplitLine` / `expirySplitParts`）把
  `permanent` 减掉 `unknownExpiry` 后才是「永久」，并新增一段
  **「到期未知」**（tone = `warn`）。

⚠️⚠️ **为什么不能改成第 5 个桶**：`permanent` 同时承重三件事 ——
① 永久锁（`src/credential-resolver.ts` 的 `allowPermanent`）② 聚合轮换候选排序
③ 与后端 `splitBuddyCreditsByExpiry` 的逐格同判（`packageExpiryMs` 判据红线）。
`src/provider-registry.ts:306` 明写「`permanentLock` 锁的正是「未知到期」那一桶」——
拆桶会让「锁定永久积分」对 Qoder **直接失效**。

⚠️ **不能反推日期**：`remaining / 100 = N` 只在「每天都领」时给出最早到期
≈ `now + (30 - N)` 天（N=30 ⇒ 今天到期，与截图吻合）。但**漏领会更早** ⇒
推导是**乐观上界**，比「永久」更危险。本仓红线是**绝不编造日期**。

⚠️ **也不能反过来一律标「未知」**：Loomy 那种平台**明确**说永久的池子必须还是
「永久」，否则同样是假话。判据是包上的标记，逐渠道判断。

### 守卫变异（7 条，全 RED）

`expiryUnknown === true` 改 `false`（分桶层）／`unknownExpiry += toPermanent` 改
`+= 0`（金额）／`knownPermanent` 不减子量（展示层重复计数）／删「到期未知」分段／
tone 改 `ok`／`toPackage(...{expiryUnknown: true})` 去掉选项（上游解析层）／
`toPackage` 返回体去掉透传。全部实测变红；反向对照（不带标记 ⇒ 键**不出现**、
仍显示「永久」）也在用例里。

### 已登记债务（未修，如实标注）

- **`dedicatedResourcePackages` 对个人账号恒 `undefined`** ⇒ 该支路的逐包到期
  解析（`expiredTime`）在个人账号上**不可达**。企业/团队账号未取证。
- 报障者账号（`qoder-98bbe7b1`）不在本机，无法用他自己的号复跑。

### 后续：逐笔到期的两个来源（2026-11-14，`src/qoder-web-usage.ts`）

「到期未知」之后补上了能拿到的真日期，两者都没有时行为不变：

1. **网页会话明细**（准确）：`GET {官网}/api/v2/me/usages/big_model_credits` + 用户粘贴的
   Cookie。只取 `resource_package_quota.quota_detail`（与 `addOnQuota` 同源）——
   ⚠️ 不取 `total_quota`：真机样本里它可能只列 PLAN 一条。⚠️ `expires_at` 同一响应里
   毫秒与秒混用 ⇒ `< 1e12` 按秒。⚠️ 中国版两个域名在用（`qoder.com.cn` / `qoder.cn`），
   Cookie 按域隔离 ⇒ 依次试。
2. **领取记录**（推算）：每日领取响应顶层 `expiresAt` 在领取成功时落盘；剩余额度按
   「先到期先扣」分到最晚到期的几笔上 —— 扣费顺序是**假设**，包名必须注明「按领取记录推算」。

- 存储：独立凭据条目 `<credentialRef>_web`（⚠️ ref 名只许 `[A-Za-z0-9_]`，`-web` 会抛）；
  账号列表只下发布尔 `qoderWebSession`；`removeAccount` 一并清理。
- ⚠️ 拆分在查完余额**之后**做（`withQoderAddOnDetail`），不进 `fetchQoderBalanceDetailed`：
  该调用的形状被 `qoder-proxy.spec.ts` 守着（漏传账号出口的回归），且选号 / 永久锁 /
  聚合轮换走的余额路径本就不该依赖用户是否粘过 Cookie。
- 守恒：拆出各包之和恒等于 sash 的 `addOnQuota.remaining`；带日期部分多了按先到期先削，
  少了差额另列「到期未知」。


## ⚠️⚠️ 企业账号的额度在 `orgResourcePackage`（PR #182，2026-11-09）

### 报障与形态

Qoder 中国版**企业账号**（`qoderUsage.userType === 'enterprise'`）积分区显示
「积分查询失败（响应未包含任何额度包）」。根因：该形态 `userQuota` / `addOnQuota`
**都不下发**，额度只在 `orgResourcePackage` 里，而老解析只认前两者 ⇒ 一个包都拿不到。

⚠️ 它与 `displayMode === 'enterprise'`（上游只给网页链接、不给数字的那条早退分支）
**不是同一形态** —— 实测企业账号的 `displayMode` 仍是 `'qoder'`。两条互不重叠，
别再合并。

### 形状（2026-11-09 qodercn 真实凭据，逐字段）

```json
{
  "displayMode": "qoder",
  "qoderUsage": {
    "userType": "enterprise",
    "usageType": "credits",
    "expiresAt": 1796832000000,
    "orgResourcePackage": {
      "used": 0, "remaining": 3000, "percentage": 0,
      "unit": "credits", "cap": 3000, "available": true
    },
    "isPlanQuotaProrated": false
  }
}
```

- **没有 `total`**：`cap` 即总额（映射成 `total` 后复用同一 `toPackage`）。
- **没有任何逐包日期字段**；同一响应的 `expiresAt` 语义归属 `userQuota`（套餐额度），
  不适用于本层。

### 三条边界（2026-11-09 审计返工，全部实测定）

1. **`cap` 不能直接当 `total` 透传**。上游会漏字段、给 `0` 或负值 ⇒ 产出
   「remaining 3000 / total 0」的**假分母**（面板按 `${remaining} / ${total}`
   渲染成「3000 / 0」，与 `src/credits.ts` 的「不得并列显示假分母」冲突）。
   修法：`cap` 非正数时用 `used + remaining` 兜底；**两者都读不到 ⇒ 不产出包**
   （保持 `null` = 查不到，而不是「余额 0」——只有 `used` 的形状就是这一格）。
2. **必须置 `expiryUnknown: true`**（IKTLMX 置位纪律）：本层没有任何逐笔日期
   ⇒ 正是「会过期、但拿不到日期」的形态，不置位卡片会写「**永久**」。
   置位后分桶仍是 `permanent`（永久锁 / 选号 / 聚合轮换零变化），只改文案。
3. **`available === false` ⇒ `active: false`**：该池当前不可用，不得进入聚合轮换
   （`src/aggregate-expiry.ts` 只认 `active === true`）与套餐徽标。`available`
   的确切语义上游没有文档 ⇒ 只对**显式 `false`** 降级，缺失/非布尔值按可用处理。

### 守卫与变异（`tests/unit/qoder-credits.spec.ts`）

fixture 刻意让 `cap 5000 ≠ remaining 3000 ≠ used+remaining 5000`（三个候选值互不
相同），否则「`total: cap` 改成 `total: remaining`」会**全绿**（初版 fixture
`cap === remaining === cap - used`，就是这么漏的）。5 条企业用例：主路径（断言
`total` / `remaining` / `used` / `unit` / `active` / `expiryUnknown`）、`cap` 缺失
兜底、`cap: 0` 兜底、只有 `used` ⇒ `null`、`available: false` ⇒ `active: false`。

### 未解（如实登记）

- `available` 的四种语义（该池不可用 / 该包不可领 / 账号级开关 / 其它）**无样本**，
  只按「显式 `false` 降级」保守处理。
- `expiresAt` 在企业形态的真实语义（订阅刷新日 vs 合同到期）**未定**；本仓刻意
  不挂成 `deductionEndTime`（挂错等于编造日期），只标「到期未知」。
- 企业账号的**套餐徽标仍为空**：`src/badge-subscription.ts` 的 `qoderPlanSelector`
  精确比 `'套餐额度'`，而本层包名是「企业资源包」⇒ 不命中。要不要显示是产品决定，
  本次未动。
- 企业池是否按席位共享、`percentage` 的真实分母 **未验证**（单账号单样本）。

## ⚠️⚠️ 网页会话 Cookie 的泄漏面：出错文案必须脱敏（PR #74 返工，2026-11-14）

「逐笔到期」的网页明细来源要用户**粘贴能登录官网的 Cookie**，`src/qoder-web-usage.ts`
开头的红线是「绝不下发客户端、绝不写日志或错误消息」。这条红线在返工前**被两条真实
链路打穿**，而且两条都**零守卫**：

### 泄漏链（端到端实测）

1. 用户把 Cookie 粘成**两行**（长 Cookie 在开发者工具里会折行，很自然）；
2. 旧的 `cleanCookie` 只 `split(/;\s*/)` ⇒ **换行留在头值里**；
3. `fetch` 收到带 `\n` 的头值 ⇒ 抛
   `Headers.append: "<整个头值>" is an invalid header value.` ——
   **错误消息原样引用了整个 Cookie**；
4. 那条消息被拼进 `reason`，`reason` 有两条去向：
   - `qoder.setWebSession` 的 `fail(web.reason)` ⇒ **用户屏幕上**（弹窗 `error`）；
   - credits 端点 `ctx.logger.warn(...)` ⇒ **落盘日志**。

定级 P1 的理由（对照「代理口令的泄漏面：去向决定定级」那次降 P2 的先例）：
那次 logger 与客户端**都零命中**，这次**两条都命中**，且泄漏物是能登录官网的
**完整会话凭据**。

### 四条修法（缺一不可）

1. **`cleanCookie` 把换行当分隔符**：`.split(/;\s*|[\r\n]+/)`（`\r\n` / `\n` 都算）。
   ⇒ 两行粘贴**变成一个合法 Cookie**，而不是一个必崩的坏头。
2. **控制字符整段丢弃**：`.filter(part => part !== '' && !/[\u0000-\u001f\u007f]/.test(part))`。
   ⚠️ 判据必须是「**整段丢**」，不是「抹掉控制字符」—— `\u0000evil=2` 抹完是
   `evil=2`，那是把用户的坏输入**改写成另一个合法 Cookie**发上去。
3. **出错文案脱敏** `redactQoderCookie(text, cookie)`：整串 + 每个 `;` 分段 + **8 字符
   窗口**兜底（错误消息可能只引用一段，宁可多抹不可漏），再 `.replace(/[\u0000-\u001f\u007f]+/g, ' ')`
   （否则日志被换行截断、第二行看起来像新日志），最后 `.slice(0, 200)`。
   ⚠️ **`qoder-rpc.ts` 那条出口要用「用户原始粘贴内容」再脱一次**：`fetchQoderWebPackages`
   只按**归一化后**的 Cookie 抹，而原始输入里那些被 `cleanCookie` 丢掉的片段不在其中
   （实测漏掉 `X-Evil: 1`）。
4. **读取侧也清洗**：`normalizeStore` 的 cookie 走 `cleanCookie`。只修写入侧的话，
   **已经落盘**的坏值会一直被读出来当请求头用。

### 判据为什么必须打在「消费者」上

`normalizeCookieInput` / `redactQoderCookie` 的**返回值**用例挡不住泄漏 —— 泄漏发生在
`fetchQoderWebPackages` 的 `catch` 与 RPC 的 `fail(...)` 两处。故守卫写在：
`tests/unit/qoder-web-session-guards.spec.ts`（23 条，含「RPC 出口序列化后不含 Cookie」
「401 不落盘」「空串只删 cookie 保留 grants」「`qodercn` 也要能存」）。

### 接线零覆盖（与 P1 同批挖出）

`qoder.setWebSession` RPC / `accounts.status` 的 `qoderWebSession` 布尔 /
`removeAccount` 的 `_web` 清理 / 客户端按钮+弹窗 —— 四处**原本零命中**
（`grep -rn "QoderWebSessionModal\|qoderWebSession\|setWebSession" tests/` 为空）。
把任一整段删掉，PR 自带的 20 条用例仍全绿。

⚠️ 由此还把 `accounts.status` 的「只下发布尔」抽成了 `withQoderWebSessionFlag()`：
就地写的话，把 `{ ...account, qoderWebSession: true }` 改成
`{ ...account, cookie: store.cookie }` **不会有任何用例变红**。

### 变异（10/10 全红）

| # | 变异 | 红因 |
|---|---|---|
| M1 | `cleanCookie` 换行不再是分隔符 | `expected '' to be 'a=SECRET1; c2=SECRET2'` |
| M2 | 不丢弃含控制字符的段 | `expected 'a=1; \u0000evil=2' to be 'a=1'` |
| M3 | `catch` 不脱敏 | `expected '…网络异常：Headers.append…' to contain '***'` |
| M4 | `redactQoderCookie` 恒等 | 同上 |
| M5 | 读取侧只 `trim` | `expected 'a=1\r\nb=2' to be 'a=1; b=2'` |
| M6 | `accounts.status` 下发 Cookie 明文 | 深度不等 |
| M7 | RPC 出口漏原始输入 | `not to contain 'X-Evil'` |
| M8 | 空串不清除 cookie | `expected 'a=1' to be undefined` |
| M9 | 只查 `qoder` 不查 `qodercn` | `expected false to be true` |
| M10 | `removeAccount` 不清理 `_web` | 条目仍在 |

⚠️ **M2 的第一版用例是等价变异**（`'a=1\n\u0000\u0001\nb=2'` 里 `\u0000\u0001` 本来就
过不了 `/^[^=\s;]+=/`）—— 判据没打中就先怀疑判据，别急着写「有牙」。改成
`'a=1\n\u0000evil=2'` 才测得动。

### 另外两条踩坑

- `credentialRef()` 的语法是 **`^[A-Z][A-Z0-9_]*$`**（POSIX 环境变量名）：
  `'ref-1_web'` 会 **throw**。而 `loadQoderWebStore` 把它包在 `try/catch` 里 ⇒
  **静默返回空 store**（假绿），`saveQoderWebStore` 里则直接抛出去。单测的 ref 名
  必须用合法形态（`QODER_ACCOUNT_1`）。
- `QoderWebCredentials.resolve` 的返回是 **`{ value } | null | undefined`**（不是裸串）。
  替身按裸串写 ⇒ `JSON.parse(undefined)` 被同一个 `catch` 吞掉 ⇒ 所有「已存 Cookie」
  的用例**静默变成「没有 Cookie」**。

## ⚠️⚠️ 逐笔到期的四个「看起来对、其实错」的地方（PR #74 双审计返工，2026-11-14）

第一轮把「Cookie 不许外泄」修完之后，正向 + 对抗两轮审计各自又打穿了四处。
每一条的共同点：**代码读起来完全合理，但只有把消费者/真实上游形状摆进来才看得见**。

### 1. 「解析不出 Cookie」≠「用户要清除」

`qoder.setWebSession` 的旧实现把两者合并成同一个 `cookie === ''` 分支：

```ts
const cookie = normalizeCookieInput(rawCookie)
if (cookie === '') { /* 删掉已存会话，返回 { saved: false } 且 ok: true */ }
```

于是用户粘了 `https://qoder.com/account/usage`（或未加引号的
`curl … -H Cookie: …`、或整页 HTML）时：**已存会话被静默删除**、返回 `ok: true`、
客户端无条件 `close(true)` ⇒ 用户以为「换好了」，实际把能用的会话删了。

判据：**只有真的空输入才算清除意图**；非空但解析不出键值对 ⇒ 报错、一个字都不落盘，
且报错要**点名「点『清除会话』」**（否则用户不知道往哪走）。回显只给长度，不给内容。

### 2. 拆分出来的包必须 `totalKnown: false`

`splitAddOnQuota` 只有「剩余多少」，逐笔明细里的 `total` / `used` 在拆分过程中
**没有意义**（一笔 100/100 与一笔 200/300 无法按到期日切开）。默认 `true` 会让
hover 浮层拿各包之和当账号总额 ⇒ 卡片主行写 500、浮层三行 `100 / 100` 加起来 300
= **假分母**（`src/credits.ts` 的 `totalKnown` 机制就是为此存在）。

### 3. `expiryUnknown` 必须先于「无日期」判，否则渲染成「长期」

逐笔拆分的「差额包」带 `expiryUnknown: true`（到期确实未知）。`formatPackageExpiry`
若只判「有没有可解析的到期时间」，`end === null` 就落到兜底 `'长期'` ⇒ 与同卡主行的
「到期未知」自相矛盾，也正面违反 Issue IKTLMX 的红线「未知不许渲染成永久」。

### 4. `new Date(超界)` 会抛 `RangeError`，而它能把整条 RPC 带崩

`utc8Day(9e15)` 与 `new Date(9e15).toISOString()` 都抛
`RangeError: Invalid time value`。上游给垃圾时间戳是**可预期的输入**，不是编程错误 ⇒
两处都要兜底（`utc8Day` 返回空串、`isoOrEmpty` 返回空串），别让展示字段把 RPC 弄崩。

### 另外两条同批修的

- **`status` 大小写不敏感**：写成精确 `'ACTIVE'` 时，上游一个 `active` 会让
  **整份明细静默清空**（症状：「会话存着，资源包仍显示到期未知」，零报错）。
- **200 + HTML 登录页 ⇒「会话失效」**：扫码登录页被回流下来时 `response.json()` 抛错，
  旧实现报「响应不是 JSON」把用户支去查网络；应当按 `content-type` 先判。

### 未修（已登记）

- **不校验 Cookie 归属**：弹窗文案要求「必须是这张卡片对应的账号」，但服务端不校验
  粘贴的 Cookie 属于哪个账号 ⇒ 粘了别人账号的 Cookie 会把明细记到这个账号下。
  后果限于**展示错位**（不会串额度、不会串请求），且要拿到别人的会话凭据才能触发。
- **补齐轮可能仍偏向一家**（`pickDiversified` 的姊妹问题，见 `misc.md`）。

## ⚠️⚠️ 排队等待期间必须让出并发名额（PR #79 审计，2026-11-15）

### 症状

上游把请求放进模型级队列（`10605`）后，同账号的**第二个**请求立刻失败：

```
LlmError: qoder: 本地账号并发已满，请稍后重试   code = QUEUE
```

而第一个请求此时正安稳地等在 `waitForQueueFrames` 里（默认最长 30 分钟）。
用户在最容易碰到「排队」的时刻，反而最容易被拒 —— 且这个拒绝：

- **不在**宿主 `DEFAULT_RETRYABLE_CODES` 里 ⇒ **不重试**；
- 在 `sendEncrypted` **之前**抛出 ⇒ **绕过**换号通路
  （`switchAccountOnQuota` / `triedAccounts` 只在响应处理段可达）⇒ **多账号池也兜不住**。

### 根因

`using slot = await acquireQoderRequest(...)` 与 `waitForQueueFrames`
（最长 `DSH_QODER_QUEUE_TIMEOUT_MS`）在**同一个 `for (;;)` 体内** ⇒ 整个等待期
该账号的 `active` 都是 `true`。`using` 的作用域是「这一轮循环迭代」，而不是
「这一次上游派发」—— 这两个生命周期**刻意不同**才是对的。

### 修法（两处，缺一不可）

在两个「进入 `waitForQueueFrames` 之前」各加一行 `slot?.[Symbol.dispose]()`：

| 入口 | 位置 | 触发形态 |
|---|---|---|
| HTTP 层 | `if (queueInfo !== undefined) {` 之后 | 403/429 响应体带 `10605` |
| SSE 层 | `if (error instanceof ModelQueuedError) {` 之后 | 流内嵌一条 `{code:'10605'}` 帧 |

⚠️ **两个入口是同一条不变式**：只修一处会让另一半静默失效，而无牙的守卫
根本发现不了 —— 变异「只删 SSE 那一行」在 SSE 用例出现前是**全绿**的。

⚠️ **还有第三条腿（PR #80）**：让出之后 `using` 作用域结束会**再** dispose 一次，
而 `release` 原先只做 `account.active = false` —— 在**新持有者已经拿到名额**时，
第二次赋值清掉的是**别人**的占用 ⇒ 第三个请求也被放行（实测三个请求同时持名额）。
所以 `release` 必须**每次获取一份闭包标志**、至多生效一次。三条腿缺一条，限流都会
静默失效。

让出后，`using` 在作用域结束时会再次调用 `dispose`。每次获取名额返回的
`release` 只执行一次，避免旧请求退出时清除同一账号上新请求的占用。

⚠️⚠️ **这里要的是「一次性」（once），不是「幂等」** —— 我第一版把注释写成
「`release` 是幂等的（`active = false` 重复赋值）」，**这个论断本身是错的**：
幂等的前提是「重复调用与调用一次**等价**」，而 `account.active = false` 在
**新持有者出现后**并不等价 —— 第二次赋值会把**新请求**的占用清掉 ⇒ 第三个
请求也能拿到名额 ⇒ 限流静默失效、两个请求同时在跑（PR #80 修的就是这个）。
闭包标志 `released` 把语义改成「每个名额只释放一次」，才是对的。

⚠️ **双重 dispose 是结构性的，不是偶发**：`using slot = …` 写在 `for (;;)`
**循环体内**，而 `continue` / `break`（换号）/ `throw` 都会触发上一轮的
`using` 结束 ⇒ 我们在进入 `waitForQueueFrames` 之前手动让出的那一次，必然
跟着一次自动 dispose。所以「只释放一次」必须由 `release` 自己保证，不能靠
调用方小心。

⚠️ 守卫必须覆盖**三条交错**（`tests/unit/qoder-traffic-guard.spec.ts`）：
①让出 → 新持有 → 旧请求再 dispose ②让出**三次** → 新持有 → 旧请求再 dispose
（重复 dispose 不能把「释放」攒成可用的额度）③两个不同 uid 交错（旧请求的
迟到 dispose 不得跨账号）。只测「让出一次」会漏掉 ② 的累计形态。

### 守卫

`tests/unit/qoder-adapter.spec.ts` 的 `describe('Qoder 单账号并发限制')` 里 4 条
（`it.each` 两个渠道 × HTTP/SSE 两个入口）。**PR #80** 另在
`tests/unit/qoder-traffic-guard.spec.ts` 补 4 条「重复释放」用例（作者 1 条 +
我 4 条：模块级标志（别的账号被永久占住）/ 让出三次的累计形态 / 迟到 dispose
的时序 / 跨账号隔离）。⚠️ **adapter 那 6 条对「重复释放」这个缺陷零牙** ——
触发它需要**第三条**请求，而 6 条里最多只到第二条（实测变异态 6/6 全绿）；
唯一有效的守卫是 traffic-guard spec 里的重复释放用例。判据的关键是把 `sleep` 换成
**可控挂起**：第一条走完「回 10605 → 进 sleep」停在那里，此时再发第二条 ——
修复前后唯一的行为差异就在这一格。

⚠️ **不要**用假等待（`sleep: async () => {}`）：那样第一条会立刻进入下一轮重试，
名额一早就释放了，**测不到**「等待期占用」这个窗口（我第一版就这么写，用例绿得
毫无意义）。

### 未修（已登记）

- **名额没有 TTL / 看护**：消费者丢弃迭代器且**不调** `return()` 时，该账号会
  **永久**处于 `active`（无日志、无自愈）。宿主的 `adapterStream` 与聚合的
  `for await` 都会正常调 `return()`，所以正常路径不会踩到；但外部消费者直接
  拿 `[Symbol.asyncIterator]()` 又不 `return` 就会。同仓 `officeace-inflight-guard`
  有 TTL，这里**刻意不加** —— 推理流可能持续 20 分钟以上，TTL 一短就会「误抢」
  正在进行的请求，反而破坏并发保护。要加就必须先定「最长合理单请求时长」，
  那是个产品决策，不是补丁。
- **`credential.uid!` 非空断言**：uid 缺失时 key 退化成 `qoder:undefined` ⇒
  所有无 uid 账号**共用**一个名额。
- **探测与推理抢同一名额**：`createProbeAdapter` 也接了限流 ⇒ 探测期间
  该账号的推理请求会被拒（语义上探测也是请求，暂不改）。

## ⚠️ 形态头：WASM 头表缺 `Cosy-MachineOS` / `Cosy-MachineHostname`（2026-11-16）

### 头表清单（⚠️ **近似**，不是逐字 dump —— 2026-11-16 复核更正）

签名 WASM 生成的两套头表（`prepareInfer` 与 `prepareRequest`）**两条通道完全一致**，
共约 20 项：

```
Accept / Accept-Encoding / Authorization / Content-Type / Cache-Control / Connection
Cosy-Business-Product / Cosy-Business-Type / Cosy-ClientIp / Cosy-ClientType
Cosy-Data-Policy / Cosy-Date / Cosy-MachineId / Cosy-MachineToken / Cosy-MachineType
Cosy-Organization-Id / Cosy-Organization-Tags / Cosy-Scene / Cosy-User / Cosy-Version
Login-Version / X-Model-Key / X-Model-Source
```

⚠️⚠️ **这份清单首版声称「直接 dump」，复核后不成立**（正向审计 PR #91 P2-1）：
二进制里 **`Cosy-Key` 任何编码都不存在**（首版多列了一项），而
**`Cosy-Organization-Id` / `Cosy-Organization-Tags` 存在却没列**（首版漏了两项）
⇒ 清单是**近似**，所以 `Cosy-MachineOS` / `Cosy-MachineHostname` 那一格的证据强度
只能标「中」，不能标「高（直接 dump）」。

✅ **但结论本身不受影响**：这两个头名在**任何编码 / 任何大小写**下都 **ABSENT**，
这一点已独立确认 ⇒ 「只缺这两个」成立。

这一格很重要：`Login-Version`（`v2`）与 `Cosy-ClientIp` 都是 **WASM 自带**，不要再
「补」一遍 —— 那行代码永远命中不了「缺失」分支，是死代码（同一形态的教训见
`misc.md` 的「恒真断言」）。

### 为什么要补（先说清楚：**功能上不必需**）

`qoder-machine.ts` 的消融表已证明：`/sash/api/v1/me/campaigns` 拿「可领取」活动
**只需要** `Cosy-MachineToken` + `Cosy-MachineType`（成对），`MachineOS` /
`MachineHostname` / `MachineId` / `MachineCode` 去掉后**仍然能拿到**。

所以补的**不是功能项**，而是**形态一致性**：官方请求层（不是签名 WASM）会给所有请求
注入 `cosy-machineos`，infer-sse 还带 `cosy-machinehostname`。我们不带，就等于在请求
集合里留了一条稳定可聚类的特征。补上不加分、不补不减分 ⇒ 默认开 + 一键关。

### 证据强度（别当成客户端产物实证）

| 结论 | 强度 |
|---|---|
| 头表**缺**这两个头 | **高**：本仓库 WASM 实测 dump |
| 官方请求层会带 | **中**：抓包头表 + 同类实现逆向（`qoder2api-hub` issue #64） |
| 不影响签到活动下发 | **高**：本仓库消融表 |
| 追加**不会**破坏 COSY 签名 | **中高**：签名覆盖 `payload + key + date + body + path`，不含头表；且 WASM 自己在签名后还会追加 `Login-Version` / `Accept` / `Cache-Control` ⇒ 头表不在签名内。**未做真机复测** |

### 实现口径（`src/qoder-align.ts`）

- **只补缺失**：`Headers.has` / 对象键大小写不敏感比较（WASM 头表的键名形态由 Rust 侧
  决定，`cosy-machineos` 与 `Cosy-MachineOS` 都可能；敏感比较会重复补一个头，
  而 `Headers` 会把两份合并成逗号串）。
- **`Cosy-MachineOS` 跟随当前系统**（`{arch}_{platform}`，6 种组合之一）。同类实现把
  非 Windows 一律写 `x86_64_linux` 是为了保护**已经发过该头**的存量号池；本仓库此前
  从不发 ⇒ 没有历史值要保，如实反映运行环境才对。`DSH_QODER_MACHINE_OS` 可覆盖。
- **`Cosy-MachineHostname` 默认不发**：官方发的是运行客户端那台机器的主机名；网关在
  容器里发出去的是宿主机名 / 容器 id ⇒ 那是把本机标识透给上游的信息披露面
  （与「代理口令的泄漏面：去向决定定级」同一取舍）。`DSH_QODER_ALIGN_HOSTNAME=1` 才发。
- **只用于 COSY 签名请求**（推理 + 原生搜索）：`/sash/` 是桌面 app 身份
  （`Cosy-ClientType: 10`），头表另有消融结论，不掺和。

### 未做（已登记）

- **真机复测**：本仓库无可用账号，追加头对服务端行为的影响只到「签名不受影响」这一层。
  若线上出现异常，先 `DSH_QODER_ALIGN_HEADERS=0` 关掉再排查。
- **`/sash/` 腿的 `Cosy-MachineOS`**：同为官方行为，但那条腿的判据是「有没有可领活动」，
  加头的收益/风险都没测，故不动。

## ⚠️⚠️ `hasInjectedFetchImpl` 拿**调用点**的全局 `fetch` 当基准 ⇒ 宿主事后包装 fetch 会静默跳过出口代理（2026-11-16）

`hasInjectedFetchImpl` 原先是 `this.fetchImpl !== fetch`：左边是**构造期**捕获的引用，
右边是**调用点**的全局 `fetch`。于是：

| 场景 | 旧判据 | 结果 |
|---|---|---|
| 构造期注入替身 | 判为已注入 | ✅ 正确 |
| 构造后 `adapter.fetchImpl = 替身` | 判为已注入 | ✅ 正确 |
| **构造后全局 `fetch` 被包装**（宿主对齐层 / OTel 埋点 / mock server / 代理库） | **判为已注入** | ❌ **静默跳过 `fetchFor`（per-账号出口代理）**，并回落到构造期捕获的原始全局 `fetch` |

最后一行是真实失效形态：**换号只换了凭据、出口没换**。症状与 `2026-10-21` 那次报障
同族（墙外环境恒 connect 超时、无任何报错、该渠道从聚合轮换里静默消失）。

修法：构造期存一份 `baselineFetch = fetch`，判据改成 `this.fetchImpl !== this.baselineFetch`。
三行表里的前两格语义不变，第三格由「误判」变「正确」。

⚠️ **不能**改成「构造期记一个 `options.fetchImpl !== undefined` 布尔」—— 那样
`ratelimit-misreport-behavior.spec.ts` 这类**构造后赋值**的用例会恒为 false（见
`qoder-adapter.ts` 里那段注释的实测记录）。

守卫用例：`tests/unit/qoder-adapter.spec.ts` 的「全局 fetch 在**构造之后**被包装 ⇒
仍走 fetchFor」。⚠️ 断言必须用**有界等待 + 带解释的失败**：缺陷态的表现是「落回原始
全局 fetch ⇒ 真发 HTTPS ⇒ 卡到超时」，直接 `await` 只会得到一句 `Test timed out in
5000ms`，看不出真因（我第一版就是这么写的，红得毫无信息量）。

---

## ⚠️⚠️ 活动文案的双语键：官方是**四键**，我们原先只认 `zh`/`en`（2026-11-18）

**症状**：上游一旦把 `promotion.badge` / `promotion.description` 改发区域变体
（`cn_zh` / `en_us`），行上的徽标与悬停会**整条静默消失** ——
`qoderPromotionCandidate` 在没有 label 时返回 `undefined`，且**不打任何日志**
（解析层全绿、界面零徽标，与「上游没发活动」逐字同形）。

### 一手证据（Qoder CN 0.5.11，`AppData\Local\Programs\Qoder CN\.qoder-versions\0.5.11`）

**两处证据的版本不同，可复核性也不同（2026-11-18 审计 P3 后补的对照表）**：

| 论断 | 本机（Jet，只有 **0.5.6**）能否复核 | 依据 |
|---|---|---|
| 双语键是**四键**、且「首选键 → 区域变体 → 四键兜底」 | ✅ **可复核**，而且与 0.5.11 **逐字同构** | 0.5.6 `app.asar` 里 `function ou1(e,t){return e?(b7(t)==="zh"?e.zh??e.cn_zh:e.en??e.en_us)??e.zh??e.cn_zh??e.en??e.en_us:void 0}`（函数名不同，表达式相同）；`cn_zh`/`en_us` 各**只出现 2 次且就在这一行** |
| `promotion.description` 是**给人看的那句** | ✅ 可复核，但**它不是悬停** | 0.5.6 renderer 渲染成 `<div className="text-xs leading-5 text-text-secondary">` 的**行内次要文本**，外层还接了 `onOpenLink`（即它能点击跳链）。文案塞在 `detail.promotionDescription`（`detail` 由 `modelDescription` / `promotionDescription` / `restrictionDescription` 三者拼成） |
| 主进程 `XS0` 是四键枚举 | ❌ **不可复核** | 本机 0.5.6 的 `XS0` 是另外两个函数（`function XS0(a){if(!a)throw …;return a}` 与一个 react hook），与语言键无关 |
| 官方 `Zq()` 是 `trim` | ❌ **不可复核** | 本机 0.5.6 的 `Zq(a,x,e,f,n)` 是另一个功能，与 trim 无关 |

⇒ 下表里凡标注「0.5.11」的行，都是**作者侧证据**，本机无法独立复验；而**四键这条主张本身
在 0.5.6 上就能复核**，所以「我们原先只认 `zh`/`en`」是实打实的口径缺口，不是推测。

`out/main/electronMain.js` 两个函数（混淆，需解字符串表）：

```js
function XS0(a){ … Object.keys(["en","zh",e(15862,-8743),e(16952,18998)] …) }   // 四键枚举
function UO0(a){ const x=a.en??a[e(16324,5430)], t=a.zh??a[e(17414,-7444)]; … } // en→? zh→?
```

`out/renderer/assets/CAGvh22m.js` 的取词函数（**这才是渲染真相**）：

```js
function Yg1(e,t){ return e ? (B5(t)==="zh" ? e.zh??e.cn_zh : e.en??e.en_us)
                             ?? e.zh??e.cn_zh??e.en??e.en_us : void 0 }
```

- 解混淆方法：`R(a,e)` 是解码器（`a-=161` 后取 `lW()` 字符串表，再做自定义 base64 →
  `decodeURIComponent`）；表有**旋转偏移 216**。以 `en_us`/`cn_zh` 两个反查索引各自的
  偏移**同为 216** ⇒ 自洽。两个混淆参数解出正是 `en_us` / `cn_zh`。
- 取值还要 `trim`（官方 `Zq()`：`typeof v === 'string' ? v.trim() : ''`）——
  **不 trim 的后果是画出一个空胶囊**，不是「没画」。
- `XS0` 同时用于 `badge` 与 `description` ⇒ 两者**必须共用同一个读取函数**
  （各写一份就是同一 schema 的两套判据）。

### 实测事实（2026-11-18 两站零额度目录 GET）

| 站点 | 模型数 | 带 `promotion` | `badge` 键 | `description` 键 |
|---|---|---|---|---|
| CN | 14 | 2（`qmodel_38max`、`qfmodel`） | `{en,zh}` | `{en,zh}` |
| 国际版 | 17 | 3（`ultimate` + 同两条） | `{en,zh}` | `{en,zh}` |

⇒ 四键是「**结构上可达、当前零实测**」，不是正在发生的故障。如实标注，不夸大。

### 我们原先**整条丢掉**的活字段：`promotion.description`

官方把它当 `promotionDescription` 塞进条目 `detail`（**0.5.6 实测是卡片里那行次要文本，不是悬停**；
「悬停」是 0.5.11 侧的说法，本机不可复验），`badge` 只是行上
短标签。实测原文（CN）：`错峰时段4折优惠（10 PM-8 AM UTC+8）`。本仓解析层原先只读
`badge`，而 PR #110 已经把悬停出口（`src/promotion-tooltip.ts` 的 `promotionTooltip`，
读 `ModelPromotion.hover`）建好 —— 故本次把 `description` 读进来，
经 `qoderPromotionCandidate` 放进 `hover`（缺了就不带，**不编文案**）。

### 关键取舍：跨语言兜底**只在层内做一次**

- `readLocalizedPair` 每格只认自己的两个键（中文格 `zh → cn_zh`，英文格 `en → en_us`）；
- 官方尾部那条「首选键都没有就用任意一个」由**下游**实现（`promotionBadgeLabel` 英文读者
  无 `labelEn` 退回 `label`；`promotionTooltip` 的 `pickCopy` 同理）。
- 若在解析层也填一遍 ⇒ 同一件事两套兜底，迟早漂移（本仓反复踩的形态）。

### 守卫与变异

- 单测：`tests/unit/qoder-catalog.spec.ts` 的「promotion 的双语文本按官方四键口径读」
  6 条（cn_zh / en_us / 双键优先级 / description 独立 / trim 与纯空白 / 非对象）。
- 单测：`tests/unit/model-promotions.spec.ts` 的「上游给了 description ⇒ 进 hover」
  （含 zh-only 时英文读者退回中文、缺 description 时 `hover` 缺席且不出现 `undefined`）。
- e2e：`tests/e2e/qodercn-probe.e2e.spec.ts` 新增「徽标与悬停说明读得出来」——
  判据是**原始报文与解析结果逐条对齐**（上游有文案 ⇒ 我们不得解析成空）
  + **键集合白名单** `{en,zh,en_us,cn_zh}`（出现第五个键时有人要来看）。
  ⚠️ 刻意**不写**「今天必须只发 zh/en」：那是现状，不是契约（写法见分类表）。
- 变异（4 条，全有牙）：
  - M1 删 `cn_zh` 回落 ⇒ 单测 1 红（点名「只发 cn_zh」那条）；
  - M2 去掉 `trim` ⇒ 单测 1 红（点名「空胶囊」那条）；
  - M3 不读 `description` ⇒ 单测 1 红 **+ e2e 红**，报文
    `qmodel_38max 的上游 promotion.description 有文案（键 en,zh）但我们解析出来是空的`；
  - M4（定向）删 `...hover` ⇒ 单测 1 红。⚠️ **第一次做错**：`.Replace()` 全局替换把
    **腾讯那条同义行**一起删了（2 红），说明这两处是同一行字面量 —— 变异必须带上下文定位，
    否则「红因」不是被测那条腿（与 CRLF/PATCH-NOT-APPLIED 同类教训）。

### 未采纳 / 仍缺

- `link_url`（`{zh: https://docs.qoder.cn/...}`）我们仍**不读**：官方 `oTe`/`Xs` 解析出的
  promotion 对象里也没有它 ⇒ 它不是徽标/悬停的输入，读了只能进日志，暂不接。
- `promotion` 的 `description`-only 形态（只有文案、没有价格/窗口）在 `parsePromotion`
  入口就被丢（该函数要求至少一个价格/窗口字段）—— 无实测样本，未改。

### 自审补记（2026-11-18 晚，同一 PR 的第二轮）：一条真盲区 + 三处「看着像缺陷、其实是取舍」

**① 真盲区（已修）：e2e 只扫 `chat` 场景，而解析吃 `chat ∪ app`。**
`qodercn-probe` 那条新用例原先只读 `parsed[QODER_CATALOG_SCENE]`（`= 'chat'`），
但 `fetchQoderRemoteModels` 走 `parseQoderRemoteModelsForScenes(body, QODER_CATALOG_SCENES)`
（`['chat','app']` 并集）—— 而 `lmodel` 这类模型**只发布在 `app`**（见上文 §「只发布在 app
场景」）。后果：只出现在 `app` 的活动**整条不被核对**，上游哪天改发区域变体，这条守卫
**静默通过**（假绿）。修法：遍历 `QODER_CATALOG_SCENES`。

2026-11-18 复跑实测（CN，只读）：`场景 chat：14 条，带活动 2 条`、`场景 app：14 条，带活动
2 条`，且**逐 id 重复**（2 条同 id 被去重）⇒ 今天两场景内容相同，但「只看 chat」这层
盲区是结构性的（`app` 是唯一可能带活动却没人核对的场景）。

两条判据的覆盖面**刻意不同**（这是本轮的关键，别统一）：
- **键白名单**对**所有场景的所有条目**生效 —— 它只读原始报文，与「谁是赢家」无关。
  若也限定在赢家，这条腿在 `app` 上会**恒空跑**（今天 app 的 4 次键检查正是它没空跑的
  证据，日志里逐场景打印 `键检查 N 次`）。
- **「上游有文案 ⇒ 我们不得读空」** 只对**赢家场景**生效：解析层按 scenes 顺序去重
  （`chat` 优先），非赢家那条根本没被解析 ⇒ 对它断言会红在**错误的地方**（红因不是被测腿）。

**② 悬停里时段出现两遍 —— 不是本次新增的缺陷，刻意保留。**
Qoder 的 `description` 自带窗口（`10 PM-8 AM UTC+8`），`promotionTooltip` 又追加派生的
`22:00–08:00 (Asia/Shanghai)`。**腾讯本来就是同一个形态**：其 `hover` 原文
`Nov 16 – Dec 1: free daily usage.` 与派生的 `活动至 12月1日` 说的是同一件事
（`tests/unit/model-promotions.spec.ts:74` 的真实上游形状）。`promotionTooltip` 的三段语义
是「原话 · 期限 · 时段」，**不互相消重**，因为：
- 「散文是否已经提了窗口」没有可判据的答案，任何消重都是替上游猜；
- 反过来按「有 hover 就不拼时段」去重，会**抹掉腾讯的时段**（它的原话不写时段）；
- 两者不一致时，并排显示才看得见上游自相矛盾（隐藏比并排更糟）。
⇒ 单测 `model-promotions.spec.ts` 里那两行**同时**断言两种写法，是**刻意的期望**，
已加注释说明；别当成漏消重来「修」。

**③ 同文件两个读取器并存（`readString` 不 trim / `readTrimmed` trim）—— 判据不同，不许合并。**
分界是「这块文本要不要给人看」：非本地化字段（`window_*` / `timezone` / `rule_id` /
`key` / `display_name`）照官方 `oTe` 原样取值（不 trim），好处是 `dailyUnusable` 的日志里
能看到**上游原文**；本地化文本（`badge` / `description`）必须 trim（官方 `Zq()`），
否则 `"   "` 会被当成有文案 ⇒ **空胶囊**。合并成任一方都会静默改掉另一格语义。
（形态上接近「一文件两套同义判据」这个复发缺陷，故在源码里写明了分界与后果。）

**④ 已逐格复核「新字段不会在半路被丢掉」（buddy 那次 `promos` 白名单事故的同形检查）。**
- `qoder-adapter.ts` 的 `promotionCandidates()`(:1421) / `toCatalogEntry()`(:1472) /
  `nextPromotionEdgeAt()`(:1651) 三处都是**整对象透传** `model.promotion`；
- `catalogSource()` = `this.remoteModels ?? this.product.fallbackModels`，**不重建对象、
  无字段白名单**；
- `reconcileWithFallback`（白名单式重建）**只有 `buddy-adapter.ts` 一处**，Qoder 不走它
  ⇒ 不存在「重建时把 description 丢掉」的同形缺陷；
- 渲染出口是真的：`plugin-src/client/model-label.js:257` 取 `promotionTooltip(selected, language)`，
  `:264` 写进 `title` ⇒ 悬停**可见**，不是数据孤岛。
- RPC 侧 `jet-hub-rpc.ts:10294-10303` 把 `promotionCandidates()` 的 rows 原样交给客户端
  （按 provider 分格、失败只 warn 不清空）⇒ `hover` 随 JSON 原样过线。

**⑤ 仍未改（承接上文，别当漏项）**：离线兜底表的 promotion **不带 description**
（写死活动文案会腐坏 ⇒ 离线悬停只有派生时段；`promotionCandidates` 的注释里已写明
「与 buddy 刻意不同」）；解析层**不跨场景合并字段**（同 id 只留赢家场景的整条，
故若 chat/app 文案不同，我们只显示 chat 的）。


## ⚠️⚠️ system prompt 里出现**别的 Harness 身份** ⇒ 被判「非官方客户端」丢进无尽等待队列（issue #191，2026-12-01 定性）

**真机结论由报障者给出**（issue #191 作者 `@Endericedragon`，见
[magpie-community/plugins#1220](https://github.com/magpie-community/plugins/issues/1220)）：

> 系统提示词中不能出现非 Qoder 的其他 Harness，否则请求会被路由到一条**无尽的等待队列**。

### 症状（很容易被误判成网络/超时问题）

- HTTP **200** 已返回、请求**已发出**，但**永远收不到第一帧**，界面停在「深度求索中……x分x秒」；
- 同一账号、同一模型，**换个 system prompt**（不出现别的 Harness 身份）就正常；
- 与并发/换号无关；重试无效。

### 判定要点

看到「请求发出去了但没有任何响应、且不是超时错误」时，**先怀疑 system prompt 的身份串**，
而不是先怀疑端点/凭据/TLS。判据：

```
system prompt 里是否出现非 Qoder 的 Harness 名称（本插件/DSH 的标识也算）？
  ├─ 是 → 极可能被路由进等待队列 ⇒ 用下面的 workaround 验证
  └─ 否 → 才继续走传输层排查
```

### workaround（用户侧，`cordis.patch.yml`）

```yaml
- id: system-prompt
  config:
    includeHarnessIdentity: false
```

### 与本仓 `18f254dd` 的关系（别把两者混为一谈）

`18f254dd` 给 `sendEncrypted` 的 **fetch（等响应头）阶段**补了超时，把「无限等待」变成
2 分钟内的明确 `qoder: 等待响应头超时（120s 内未收到任何响应头）[TIMEOUT]`。

⚠️ **那只是把症状变得可见，不是根因修复**：根因在上游的**路由判据**（读 system prompt 里的身份串），
本仓无法改变它。所以：

- 本仓补超时的价值 = **不再无限挂住**，并让用户能看懂"是被丢进队列了"；
- 真正的解 = **别让 system prompt 带上非 Qoder 的 Harness 身份**（用户侧 workaround），
  或将来由宿主/插件提供「按 provider 剥离 harness 身份」的能力。

**不要**把这节的结论当成「qoder 端点不稳定」写进别处 —— 端点一直是好的，被丢队列的是**请求内容**。
