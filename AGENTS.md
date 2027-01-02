# 项目指令：dsh-providers-hub

> 本包原名 `dsh-codearts-auth`（`0.2.0-rc.11` 起改名）。**包名 = 插件身份**：
> `package.json` 的 `name`、`cordis.patch.yml` 加载行 `name:`、`build.mjs` 产物注册 id、
> `jet-hub-styles.js` 的 `PLUGIN_ID` **四处必须逐字相同**，缺一处都是静默失效（Issue IKLUME）。
> 老用户 profile 的迁移见 README「从旧包名 `dsh-codearts-auth` 升级」；
> 文档正文里出现的旧名多半是**历史实测记录**（带日期），不要跟着改。

## 目录

- [1. 语言与沟通约束](#1-语言与沟通约束)
- [2. 技术栈、构建红线与项目结构](#2-技术栈构建红线与项目结构)
- [3. 核心架构：两张注册表与插件契约](#3-核心架构两张注册表与插件契约)
- [4. 账号池与凭据续期铁律](#4-账号池与凭据续期铁律)
- [5. 跨渠道工程红线与核心机制定案](#5-跨渠道工程红线与核心机制定案)
- [6. 开发、调试与 Subagent 审计纪律](#6-开发调试与-subagent-审计纪律)
- [7. 深细节按需索引（docs/agent-notes/ 全 33 份导航）](#7-深细节按需索引docsagent-notes-全-33-份导航)

---

## 1. 语言与沟通约束

- **推理输出**（thinking / reasoning）一律使用中文。
- **正文输出**（正文回复、代码注释说明、总结、文档）一律使用中文。
- 代码标识符、关键字、类型名称、变量名等保持英文不变。

---

## 2. 技术栈、构建红线与项目结构

- **Node.js**：`^22.19.0 || >=24.0.0`
- **构建系统**：宿主侧用 TypeScript `tsc` 编译到 `lib/`；客户端 bundle 用
  `esbuild`（`plugin-src/client/build.mjs`）打包到 `lib/client/jet-hub.js`。
  两者都产出到已 gitignore 的 `lib/`，`prepare` 保证 git 安装时两侧产物齐全。

  - **`prepare` 必须内联真实命令**（`tsc -p tsconfig.json && node
  scripts/copy-assets.mjs && node plugin-src/client/build.mjs`），
  **不得出现 `pnpm` / `npm` / `yarn` 任何一个名字**（2026-10-21 合并审计实测）：
  DSH 只用 pnpm 装插件、pnpm 在 clone 目录里跑 `prepare`，而 **pnpm 10 / 11
  不会把 npm 注入 PATH**（只有 pnpm ≥ 12 才会）⇒ `prepare` 里写 `npm run …`
  在 pnpm 10/11 上**必然安装失败**（实测三档：10.20.0 / 11.0.0 失败、12.8.2 成功）。
  ⇒ 守卫见 `tests/unit/package-install-scripts.spec.ts`。
  **注意**：`pretest` 仍用 `npm run`（纯开发期路径，那时包管理器必然在）—— 刻意不同。

  - **`tsc` 不清理「源文件已删除」的产物**：改名/删文件后 `lib/` 会留着旧的
  `.js` / `.d.ts` / `.map`（2026-10-01 把 `cline-modalities.ts` 换成
  `cline-models-dev.ts` 时实测到，`lib/cline-modalities.*` 四个文件仍在，
  并随文件拷贝式安装一起进了 profile）。**删改源文件后手动清一次 `lib/`**
  （或整目录重建），否则残留模块虽无人 import 却会一直跟着发布。

  - **`lib/` 陈旧会导致「跑通了一个不存在的验证」**（2026-10-21 合并审计实测）：
  用 `node --input-type=module -e "import ... from './lib/xxx.js'"` 做端到端对账时，
  若 `lib/` 是旧产物，**源码里的新判据根本不参与**，你会得到一份看似成功、
  实则验证的是旧代码的结论。实测经过：PR !123 给 `splitBuddyCreditsByExpiry`
  加了 `expiringRemaining` 拆包，而 `lib/buddy-balance-rank.js` 里该符号
  **0 处**（源码 3 处）⇒ 那次「前后端逐分一致」的 5 组对账全跑在旧实现上，
  第一组直接给出 `expiring` 2500 vs 500 的**假不一致**，差点被当成真缺陷。
  ⇒ **凡是用 `lib/` 而不是 `src/` 做的验证，先 `pnpm build`（或 `pnpm build:all`）**；
  更稳的做法是**让 vitest 直接 import `src/`**（单测本来就那样，不含构建产物）。

  - **CSS 注释模板反引号禁忌（`plugin-src/client/jet-hub-styles.js` 的 `STYLES`）**：
    CSS 注释内绝不能出现反引号。用它给属性名加强调（`` `min-width: 0` ``）会
  **提前闭合模板**，esbuild 报 `Expected ";" but found "min"` 并把指针指到注释那一行，
  看起来像 CSS 写错了，实际是 JS 语法问题（2026-10-01 改页头样式时踩过，
  一次引入 6 对）。注释里要强调就直接裸写 `min-width: 0`。
  改完这个文件**必须跑一次 `pnpm build:client`** —— 单测只读源码文本，不会因此失败。
- **测试**：Vitest（单元测试 + E2E 端到端测试）
  - `pnpm test` — 单元测试（快速，无网络，全部 mock）

### 测试临时目录隔离与清理

- 凡在 `os.tmpdir()`（`%TEMP%`）下用 `mkdtempSync`/`mkdtemp` 建目录的测试或 setup 文件，必须把路径收集到本进程/本文件的 `createdTempDirs` 数组，并用 Vitest `afterEach`/`afterAll` 同步 `rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })` 清理，再配 `process.once('exit', ...)` 同步兜底；失败的目录留在数组里下轮重试，绝不用 `splice(0)` 把未删成功的路径丢弃。
- **禁止只写 `process.once('exit')`**：vitest 默认 `worker_threads` 池终止 worker 线程不触发 `exit` 事件，仅靠它每轮测试仍会遗留目录（曾堆积数万条目导致 DSH 宿主 chokidar 遍历卡死）。
- 只删本文件自建的具体路径，严禁扫描 `tmpdir()` 批量删除（会误删并行进程目录）；`afterEach` 清理必须包 try/catch，绝不能让清理失败把已通过的测试判为失败。
- 用 `Date.now()` 做日期窗口裁剪（如保留 90 天）的逻辑，测试夹具必须固定时钟（`Date.now` 或 `vi.useFakeTimers({ toFake: ['Date'] })`），避免跨窗口后硬编码日期被正常淘汰造成基线假红。
  - `pnpm test:e2e:*` — 端到端测试，按 provider 分列（如 `test:e2e:codearts`、`test:e2e:buddy`、`test:e2e:workbuddy-claim`）；**均有闸门，默认全部跳过**，详见 `tests/e2e/README.md`
- **依赖管理**：pnpm workspace（作为 DSH 插件安装）
- **代码风格**：与 `@deepseek-ai/dsh` 主仓库保持一致

### 项目结构

| 路径 | 说明 |
|-------|------|
| `src/` | TypeScript 源码目录（宿主侧） |
| `plugin-src/client/` | Jet Hub 客户端源码（esbuild 打包） |
| `lib/` | 编译产物（已 gitignore；含 `lib/client/jet-hub.js`） |
| `tests/unit/` | 单元测试 |
| `tests/e2e/` | 端到端实测探针（默认全部跳过，见 `tests/e2e/README.md`） |
| `docs/agent-notes/` | 逐 provider 与专题实测笔记（按需阅读，索引见第 7 章） |
| `cordis.patch.yml` | DSH bundle 补丁 |
| `tsconfig.json` | TypeScript 配置 |
| `vitest.config.ts` | Vitest 配置 |

---

## 3. 核心架构：两张注册表与插件契约

### 3.1 DSH 插件契约

- 插件使用 `@deepseek-ai/dsh` 的 `credentials`、`commands`、`llm` 服务注入
- 凭据存储使用 `ctx.credentials` 模块，ref 格式遵循 POSIX 标识符（如 `CODEARTS_ACCESS_TOKEN`）
- LLM provider 通过 `ctx.llm.registerProvider()` 注册
- 命令通过 `ctx.commands.register()` 注册
- 插件配置通过 `ctx.schema` 在 profile layer 栈中声明


### 3.2 两张注册表：`PROVIDER_REGISTRY`（数据）与 `PROVIDER_RUNTIME`（实现）

2026-10-08 的 provider 能力抽象重构引入了**两张职责不同的注册表**。
新增 provider 时**必须知道改哪张、以及为什么**。

#### `src/provider-registry.ts` —— **纯数据**，零 import

各家的**元数据与能力声明**（id / 展示名 / 图标 / `channel` / `credits` /
`permanentLock` / `usesExpiryWindow` / `accountTest` …）。

- **必须零 import**：它同时被 Node 宿主（`tsc`）与浏览器客户端（`esbuild`）使用，
  任何 `node:*` 依赖都会让客户端打包失败。客户端的能力表（
  `plugin-src/client/credits-capabilities.js`）**从它派生**，不再手抄。
- **provider id 一律纯小写字母**（不带连字符）—— 它同时是 cordis 服务名
  （`${product.id}Auth`）、LLM 路由名与客户端 key。`qodercn` 不带连字符正因如此。

#### `src/provider-runtime.ts` —— **实现**，运行时按 id 查表

各家的**能力实现**（`auth` / `credits` / `onboarding` / `expiry` / `probe`），
在 `apply()` 里经 `registerProviderRuntime({ descriptor, auth, … })` 注册。

- **`registerProviderRuntime` 重复注册时保留先注册者、返回 `false`、不抛错**：
  本仓库有**实测的 fiber 重启竞态**（新 fiber 的同步 `apply()` 与旧 fiber 的异步
  `dispose()` 交错），抛错会让整个插件加载失败。
- **读注册表建索引的派生表必须是函数，不能是模块级常量**：
  `wiredRefreshTargets()` / `registeredRuntimeIds()` 读的是注册表，而注册发生在
  `apply()` 里 ⇒ 模块级常量在**模块加载时**求值，会恒为空表。**症状是静默的**
  （所有 provider 都不再自动续期，日志里只有常规输出）。有用例锁住。
  **纯数据清单不受本条约束**：`src/aggregate-expiry.ts` 的
  `WIRED_EXPIRY_PROVIDERS` **刻意保持常量**（它不是从注册表读出来的索引，
  改动会波及 29 处探针 + 86 处适配器构造），它与 runtime 的一致性改由
  `expiry-runtime-parity.spec.ts` 真跑 `apply()` 的用例锁死。
  别照搬本条去改那张表。
- **查表用 `Object.hasOwn` / 导出的 `xxxOf()` 助手，不要用下标**：
  `table[id]` 会命中原型链上的键（如 `constructor`），与 `authOf` 同因。

#### 抽象边界：**编排可抽象，协议不抽象**

设计文档 §3.5 的边界。已抽出的**编排**骨架（`credential-resolver` /
`model-catalog` / `provider-credits` / `provider-onboarding` / `provider-expiry` /
`buddy-balance-selector`）只回答「**选哪个原语、按什么顺序**」；
各家的**协议**实现（签名、端点、载荷转换）留在各自模块内，**不强行统一**。

**形态确实不匹配的家要如实排除，不要为「凑齐 N 家」而丢语义**：
`codearts` 的 `resolveCredential` 无 fallback 且不收 `modelId`（不纳入
`createCredentialResolver`）；`opencode` 的门控/黑名单/模态/context 与
`createModelCatalog` 有 5 处协议级差异（不纳入）；`loomy` 的 reason 类型与
`BuddyBalanceSelector` 结构不兼容（保留自己的分支）。

#### 三类**静默失效**及其防线（重构时逐条核对）

| 失效形态 | 症状 | 防线 |
|---|---|---|
| **漏接一家** | 该家凭据永不自动续期 / 重测标记永远清不掉，**日志零字** | 派生表 + 从 `PROVIDER_REGISTRY` 派生的用例（漏一家**点名**） |
| **位置/键错位** | 中国版账号用国际版凭据续期（历史复发 6 次） | 命名对象形参（`JetHubAuths`，键 = provider id）+ 逐 provider 断言「恰好自己那个实例被调」 |
| **「未知」被写成「否定」** | 图片静默发不出去 / 或发到不支持的服务端 | `inputModalities` 三态（省略 = 未知，`['text']` = 明确不支持）+ 双向用例 |

**注意**：另有两条**注释级**陷阱（本重构各踩过多次）：
- **不要引用行号**（`foo.ts:123`）—— 最大的文件 4000+ 行，每次重构都会失效。
  **按符号名引用**。
- **不要在注释里写出「会被验收 grep 的字符串」**（被删的符号名、`foo(` 形态）——
  会让「该符号应不存在」这类检查失效。


### 3.3 LLM Provider 协议与配置约定

> **现状说明**：当前 `PROVIDER_REGISTRY` 已扩展至 **36 个渠道路由 + 1 个 `aggregate` 聚合路由**，协议覆盖 OpenAI Chat Completions、Responses API、Anthropic Messages、SOLO、网页 Cookie SSE / 私有轮询等多种形态；完整清单以 `src/provider-registry.ts` 为唯一真源。下方 6 家代表案例展示「同源复用 Adapter + Product 驱动」与「异源独立 Adapter 平行配置」两类架构范式。

- provider 名称：`codearts` / `buddy` / `workbuddy` / `lobsterai` / `qoder` / `trae`
- 端点格式为 OpenAI 兼容
- 请求签名/鉴权方式因 provider 而异：
  - `codearts`：华为云 `SDK-HMAC-SHA256` 签名方案
  - `buddy` / `workbuddy`：Bearer access_token + 额外自定义头（`X-Product-Code` 随产品切换）
  - `lobsterai`：Bearer access_token + `X-LobsterAI-Client-*` 头（**无签名**，也**不带**腾讯系归属头）
  - `qoder`：推理请求头**由 WASM 生成**（含签名），**必须原样透传**，不能自行构造；请求体加密。积分余额端点另走纯 `Bearer`。
  - `trae`：`Cloud-IDE-JWT <token>` + `X-Cloudide-Token` / `X-Ide-Token` / `X-Uid` / `X-Machine-Id` / `X-Device-Id` / `X-Ide-Version` 等十余个身份头（**无签名**，**不带** JSON-RPC 包装）
- provider 在 `ctx.llm` 上注册，配置在 profile 中可选
- `buddy` 与 `workbuddy` 共用 `BuddyAdapter`，行为差异全部由 `src/product.ts` 的 `BuddyProduct` 配置驱动；新增同源产品只需加一份配置并注册实例
- `lobsterai` 用独立的 `LobsteraiAdapter`（协议不同源，见项目概述）；它的产品配置是 `src/lobsterai-product.ts` 的 `LobsteraiProduct`，与 `BuddyProduct` **平行而非继承**
- `qoder` 用独立的 `QoderAdapter`（协议不同源，见项目概述）；产品配置是 `src/qoder-product.ts` 的 `QoderProduct`，同样**平行而非继承**。它的 OpenAI 协议层逻辑复用 `src/openai-compat.ts`
- `trae` 用独立的 `TraeAdapter`（协议不同源）；它的产品配置是 `src/trae-product.ts` 的 `TraeProduct`，同样**平行而非继承**。与其它四个 provider 最根本的差异是**载荷与响应都要转换**：请求体经 `transformToSOLOBody` 转成 SOLO 格式，响应经 `parseTraeSSELine` 从 SOLO 自定义 SSE 转成 OpenAI chunk


---

## 4. 账号池与凭据续期铁律

> **现行生效的 5 条核心续期不变量速览**（下文各小节完整保留历史事故取证与修正过程；如前后文出现早期规则被后续修法推翻的情况，以本表为现行定案）：
>
> | # | 现行不变量 | 核心依据与防线 |
> |---|---|---|
> | 1 | **续期绝不看 `enabled`** | 停用仅影响自动选号，仍须保持凭据新鲜与参与签到 |
> | 2 | **`refreshable` 仅是凭据材料镜像** | 绝不能当 `refreshAll` 或调度器武装的门禁；以读凭据材料为准 |
> | 3 | **三件事缺一不可** | 启动即跑首轮 + `shouldRefreshNow` 读凭据自身 `exp` + 回写池内 `expiresAt`（不刷分支也做对账） |
> | 4 | **终态判据必须结构化** | 统一走 `src/refresh-failure.ts`（先排传输 → 再排 `5xx/429/408/401` → 只认 `invalid_grant`），禁 message 正则 |
> | 5 | **并发单飞去重 + 定时器挂 `ctx.effect`** | 同 ref 在飞任务须 `await` 复用结果而非串行重发；自建定时器须提供幂等 `stop()` 并挂卸载回收 |

### 4.1 `ctx.xxxAuth` 服务统一接口

本插件定义的所有 `ctx.xxxAuth` 服务（`codeartsAuth`、`buddyAuth`、`workbuddyAuth`、`lobsteraiAuth`、`qoderAuth`、`qodercnAuth`、`traeAuth`、`clineAuth`）均遵循统一接口：

- `login(options?)` — 执行浏览器登录流程
- `startLogin(options?)` — 两步式登录（先返回 loginUrl，Jet Hub 据此弹窗）
- `refreshAccountCredential(refName, pool?, accountId?)` — 按凭据 ref 续期**指定账号**（账号卡片「刷新」按钮）。注意： 后两个参数**必须传**：只有拿到池与账号 id，续期后的新 `expiresAt` 才能回写账号池（见下）
- `refreshAll(pool)` — 批量续期全部账号（定时调度器）

**不注册任何斜杠命令**：十个 provider 的登录/状态/续期**全部**在 Jet Hub 设置页完成。

**CodeArts 只支持账号池，单凭据模式已移除**（用户要求）：

- 凭据一律存 `CODEARTS_ACCOUNT_XXX`；固定的 `CODEARTS_ACCESS_TOKEN`
  **不再被写入或读取**（常量保留仅为兼容 `login`/`startLogin` 的 `refName` 缺省值）。
- 只服务于单凭据路径的方法**已删除**：`status()` / `refresh()` / `logout()` /
  `scheduleRefresh()` / `scheduleModelRefresh()`（后两者当时就没有调用方）。
  `refreshModels()` **签名改为接收 `pool`** —— 它原先直接读固定 ref，
  移除单凭据后会恒返回空列表。
- `codearts-login` / `codearts-status` / `codearts-refresh` 三个命令**已删除**
  （注意代码里**从来没有** `codearts-logout` 命令，logout 只是服务方法）。
- 十个 provider 的门控判据因此**完全一致**：都只看账号池，
  `providerCatalogVisible` 的 `extraCredentialRefs` 参数已随之删除。
- 老用户影响：若此前只用固定 ref 登录过，模型列表会变空，需在 Jet Hub 重新登录一次
  （用户已确认接受该行为，不做自动迁移）。

### 4.2 续期不得按 `enabled` 过滤

`refreshAll()` 与 `src/index.ts` 的续期调度器**只按 `refreshable` 过滤，不看 `enabled`**。

**「不看 `enabled`」这条仍然有效；「按 `refreshable` 过滤」这条已被推翻**
（2026-10-02，见下文「账号池的 `refreshable` 只是凭据材料的镜像」）：
那个布尔当过滤条件用会把一次瞬时失败固化成单向门，账号从此永不自愈。

停用只应影响「账号池的自动选号」，与「凭据是否需要保持新鲜」无关 ——
停用账号同样会出现在 Jet Hub 里并参与积分领取。

**真实缺陷**（用户报障）：两个**曾停用**的 CodeBuddy 账号显示「凭证过期」，
点「一键领取积分」报 `Unexpected token '<', "<html> <h"... is not valid JSON`。
根因是两处都按 `enabled` 过滤：

- `refreshAll()` 里的 `if (!entry.enabled || !entry.refreshable) continue`
  → 停用期间 refresh_token 一路放到失效；
- `src/index.ts` 的 `accounts.some(a => a.refreshable && a.enabled)`
  → **所有账号都停用时续期定时器根本不启动**。

用户重新启用后拿到的是死凭据，只能重新登录。十个 provider 的
`refreshAll`（`buddy-auth.ts` / `service.ts` / `lobsterai-auth.ts` / `qoder-auth.ts` / `trae-auth.ts`）与调度器
**都必须保持只看 `refreshable`**。

**注意**：Qoder 中国版**复用同一个 `QoderAuth` 类**（`src/qoder-auth.ts`），故它的
`refreshAll` 判据**天然与国际版一致** —— 不存在「CN 那份实现忘了改」的可能，
这正是「差异收敛到产品配置」这个模式的价值。

### 4.3 续期三件事缺一不可：启动先跑一轮、lead-time 判据、回写账号池

**真实缺陷**（Gitee issue !IKIRTT，用户报障）：重启后 cline / codearts / raccoon
的账号卡片**最长 30 分钟**显示红色「有效期：已过期 · 自动续期」，积分行报
`账户信息查询失败：HTTP 401`，而凭据其实是好的（`refresh_token` 到 10 月）。
点「刷新」按钮凭据续成功了、**界面纹丝不动**，点「重测」也不救急
（`src/account-probe.ts` 的 `refresh` 是**刻意**的 no-op，探测不该触发全局续期）。

根因是多账号改造丢了三条语义，三者**必须同时在**（缺任何一条都还会看到症状）：

1. **启动首轮**：`src/index.ts` 的调度器原先只有 `setInterval`，第一次处理要等满
   一个周期。短寿命令牌（cline 1h / codearts 约 2h / raccoon 3h，对照 buddy 系 720h）
   在宿主关闭期间早已到期 → 只有这三个 provider 会暴露出来。
   现在 `pool.listAllAccounts()` 门控通过后**立刻** `void refreshAllCredentials()`。
   **注意**：那条链原本**没有 `.catch()`**：`listAllAccounts()` 一 reject，定时器永不武装
   且日志零字 —— 「30 分钟」会恶化成「永不自愈」。
2. **lead-time 判据**：`shouldRefreshNow()`（`src/expiry-sync.ts`）复用单凭据时代
   `REFRESH_LEAD_MS`（1 小时）—— 距过期不足 1 小时才发续期请求。
   这既让启动首轮只打 0~3 个请求（39 账号的池不会在启动时突发几十个请求），
   也终结了「八个 provider 的 `refreshAll` 没有任何过期判据、每 30 分钟全量轮换」。
   **判据必须用凭据自己的 `exp`，不能用账号池的 `expiresAt`** ——
   池值正是本缺陷里可能陈旧的那份数据，拿它当尺子会漏刷真正快过期的账号
   （读凭据只是本地存储访问，不花网络也不花模型额度）。
   **raccoon 保留更严的「已过期才刷」**（`isRaccoonExpired`，lead=0）：
   它 3 小时寿命 + 30 分钟定时器已足够，提前 1 小时刷只会多打请求 ——
   lead-time 的目的是**减少**请求，不是增加。别「为统一」把它改成 1 小时。
3. **回写账号池**：UI 读的**只**是池里的 `expiresAt`
   （`plugin-src/client/jet-hub.js` 的 `account.expiresAt <= Date.now()`）。
   原先十个 provider 里只有 raccoon 回写，其余八个（含 `createPoolRefresh` ——
   CodeBuddy 系**发消息途中**按需续期的路径，触发频率远高于点按钮）
   只 `credentials.set` → 「数据源分叉」，功能完全正常但界面永远错。
   现统一走 `src/expiry-sync.ts` 的 `syncAccountExpiry` / `refreshAccountWithReconcile`。

**`refreshAll` 里「本轮不刷」的分支绝不能直接 `continue`** —— 必须仍做一次
有效期对账。只修「续期时回写」是不够的：**存量账号**的凭据早已在别处（IDE /
上一轮）续好，判据必然为「不用刷」，池里的旧值就**永远无人更正**。
判据用「与凭据不一致」（不是「池值已过期」），否则漏掉「池值偏小但尚未过期」。
一致时不写盘（账号列表是整体落盘的），容差 1 秒（JWT 的 `exp` 是秒级）。

四个必须记住的实现约束：

- **`isLoomyRefreshable` 恒为 `false`**（Loomy 没有 refresh 端点，是诚实标记）。
  故 `ExpiryAccessors.refreshableOf` 是**可选**的，Loomy 那份不提供 ——
  否则共享实现会把池里的 `refreshable` 写成 false，与该产品的设计自相矛盾。
- **注意**：`findAccountIdByCredential` 的第二参是**凭据内容**不是 ref 名（传 ref 名会
  恒匹配失败且**静默**）；且 codearts 比对的字段是 **`access_key_id`**（它的凭据里
  根本没有 `access_token`）；它还**跳过 `enabled === false`** 的账号。
  ⇒ 调用方已知 `entry.id` 时**必须显式传**，反查只是兜底。
- **注意**：回写失败**只记日志、不上抛**：凭据已经续期成功了，因写索引失败而报错会让
  用户以为续期失败、甚至触发无谓的重新登录。
- **注意**：凭据里读不到过期时间时**不覆盖**池内旧值：`updateAccount` 做的是
  `{ ...entry, ...patch }`，写 `undefined` 落盘会被 `JSON.stringify` 整个丢弃，
  UI 于是从「已过期」变成「未知」—— 保留旧信息更有价值。

### 4.4 续期失败的**终态判据**必须结构化，**不得**用 message 正则（2026-10-27 两轮审计）

本仓库曾有**两份逐字同形**的实现（`autoclaw-auth.ts` 与 `minimax-auth.ts`）：

```ts
// 反例（修前）
if (/invalid_grant|expired|revoked/i.test(message)) throw new TerminalError(...)
// autoclaw 那份更宽：msg.includes('Invalid token') || msg.includes('expired') || msg.includes('401')
```

实测三处**误判**，每一处都把**健康账号**标成「需重登」：

| 上游报文 | 旧判据 | 后果 |
|---|---|---|
| `HTTP 503 {"error":"token expired"}` | 终态 | 网关抖动一次 = 账号需重登 |
| `HTTP 429 {"error":"rate limited, key expired soon"}` | 终态 | 限流一次 = 账号需重登 |
| `fetch failed`（`cause: certificate has expired`） | 终态 | 证书/代理抖动 = 账号需重登 |

**注意**：第三条最隐蔽：本仓库自己记着「环境 HTTPS 检查代理约 50% 概率打断」，而
`certificate has expired` 里恰含 `expired`。注意： `includes('401')` 更是**子串**判据。

**注意**：而 `refreshable:false` 是**单向门**（`refreshAll` 与巡检都会跳过）⇒ 误标一次
**永不自愈** —— 用户看到的就是「要一个个点回来」。

⇒ 现收口在 **`src/refresh-failure.ts`**（全仓唯一实现），三步**顺序不可颠倒**：

1. **先排传输层**（沿 `cause` 链读 `UND_ERR_*` / `CERT_*` / 文案含 `certificate`）⇒ 非终态；
2. **再看状态码**：`5xx` / `429` / `408` / `401` ⇒ 非终态；
3. **最后只认结构化 `invalid_grant`**（RFC 6749 §5.2 唯一标准码）。个别上游用自有
   词汇的（AutoClaw 业务码信封回 `msg:"Invalid token"`）在**调用点显式声明**词表。

**方向性取舍**：漏判 = 每 30 分钟白撞一次；误判 = **账号报废**。两者不对称 ⇒
一律偏向「不标死」。

### 4.5 续期的「单飞」必须是**去重**，不是「串行化」

```ts
// [失败] 等完在飞任务后，照样再发一份 —— 并发 N 条 ⇒ N 份 grant，都用同一把一次性 RT
const existing = this.renewInFlight.get(refName)
if (existing !== undefined) await existing.catch(() => undefined)
const task = (async () => { … grant … })()
```

实测并发 5 次 ⇒ 5 份 grant、峰值 4 在飞 ⇒ 2 份起必然 `invalid_grant`，
输家还会把「别人刚续成功」误读成「RT 已死」⇒ **把好号标死**。

⇒ 正确形态：命中在飞任务就 `await` 并**直接返回它的结果**（`minimax` 与 `autoclaw`
现在逐字同形）。注意： 同时注意**契约兼容**：`JetHubAuthLike.refreshAccountCredential`
返回 `void` —— 需要把新凭据交给调用方时**另开一个方法**（如
`autoclaw-auth` 的 `renewCredentialForRef`），两者共用同一张在飞表，别改签名。

### 4.6 自建定时器**必须**挂 `ctx.effect` 回收（`unref()` 不算回收）

`unref()` 只解决「不阻止进程退出」，**不解决「fiber 卸载后仍在跑」**。
实测 `fiber.dispose()` 后推进 130s ⇒ 定时器 tick 照跑，而旧实例读的是**共享的**
credentials 后端（不是快照）⇒ 它会继续对**新池**发 grant；插件热重载 ⇒
新旧两个实例**并发轮换同一批一次性 RT**。

⇒ 自建定时器的类必须提供幂等的 `stop()`，接线层写
`ctx.effect(() => () => auth.stop())`；且**在飞的那一轮**也要能被叫停
（循环内每个条目之前再查一次停止标志，否则它醒来后会继续把剩余全部做完）。

**注意**：边界（别夸大这类缺陷）：**功能一直是好的** —— 适配器发现凭据过期会按需
`refresh()` 再发请求；定时器跑过一轮后 UI 也会自愈。受影响的是「启动到首轮之间」
的界面与积分行，以及窗口内点「刷新」看不到变化。

可观测性（同一 issue 的第 5.4 条）：`src/index.ts` 原先有**十个**
`catch { /* 静默 */ }`，把 provider 内部告警与异常一起吞掉。现收成
`refreshTargets` 表驱动 + 一处 `ctx.logger.warn`。
**注意**：`src/service.ts`（codearts）此前**整份文件零 logger**，而它的令牌最短命 ——
续期失败将完全无痕，现已补 `refreshAll` 两个分支的日志。

测试：`tests/unit/expiry-sync.spec.ts`（lead 边界含 `<=`、一致不写盘、
1 秒容差、不传 refreshableOf、反查传凭据内容、回写失败不反噬、
「有效期内仍须对账」、续期返回 undefined 时绝不落盘）+
`tests/unit/refresh-bootstrap-wiring.spec.ts`（启动首轮排在定时器前、
**每个 channel provider** 都在表里、九个 auth 的 `refreshAccountCredential`
都带 pool/accountId 且真调共享回写、RPC 与 `createPoolRefresh` 都传 id）。

**这里刻意不写条数**：原文写「（19 条…）」而 2026-10-08 复审实测该文件已 **21** 条
（12 个 `it` + `it.each` 展开）—— 条数是**必然腐坏**的快照，接一个 provider
就会失效，而「数字对不上」会让人怀疑整段约定。**条数以 `pnpm test` 输出为准。**

### 4.7 账号池的 `refreshable` 只是**凭据材料的镜像**，绝不能当续期门禁

**真实缺陷**（用户报障 2026-10-02）：「我们插件的 codearts 账号池出现 2 个 401 未认证，
自动续期没有工作吗？重启也还是 401」。

本机取证（只读 `~/.dsh/jet-hub/state.json` + `~/.dsh/.credentials.yaml`）：

| 事实 | 值 |
|---|---|
| 两个 codearts 账号在池里 | `refreshable: **false**`（9-25 的快照里同两条还是 `true`）|
| 凭据本体 | **完好**：`refresh_token` 还剩 18 天寿命（到 10-18）、`code_verifier` 64 位、`dpop_private_key_jwk` 都在 |
| 凭据的 `expires_at` | 停在 12 小时前那次成功续期上，此后**再没被写过** |
| 整个池 | 36 条里 **33 条** `refreshable:false`（loomy 4 + zcode 2 是诚实的 false）|

⇒ 旧实现 `refreshAll()` 第一行 `if (!entry.refreshable) continue` 把这个布尔变成了
**单向门**：任何一次把它写成 false 的事件之后，该账号**永不进入续期循环** ——
定时那轮跳过它、启动首轮也跳过它，于是「自动续期没工作、重启也没用」，
而凭据明明还能用。**这正是上一节「只按 `refreshable` 过滤」那条约定的代价**，
该约定已被本节修订，见下文。

**三条已落地的规则**（`src/service.ts` 的 `CodeArtsAuth.refreshAll`）：

1. **调度判据读凭据，不读池值**。`isCodeArtsRefreshable(credential)`
   （`refresh_token` + `code_verifier` + `dpop_private_key_jwk` 三样齐全）
   才是「能不能续」的权威；池里的 `refreshable` 是**每轮由凭据对账出来的结果**，
   不是「曾被服务端拒绝过」的案底。误标会在下一轮自动改回 true（自愈）。
   只有**凭据确实缺材料 / ref 下没有凭据**才写 `false`，且写前先比现值
   （`if (entry.refreshable)`）—— 定时器每 30 分钟一轮，别重复整体落盘。
   **注意**：读凭据只是**本地存储访问**，不花网络也不花模型额度 ——
   拿它当门禁来「省请求」是**错省**，省下的是自愈能力。
2. **判终态前先重读凭据**：续期被拒（`invalid_grant`）时，先看磁盘上那份
   `refresh_token` 是否**已经不等于**本次用来续期的那一份。并发下服务端烧掉的是
   **旧的**一份，而磁盘上此刻躺着一份**新的、可用的**凭据 —— 那是「他处已续成功」，
   不是「本账号不可续期」。少了这层判据，一次交错就把好账号永久标死。
   命中时改用**最新凭据**对账（`syncAccountExpiry`），不发终态标记。
3. **`InvalidDPoPHeader` 不算 refresh_token 失效**（`src/oauth.ts` 的 `requestToken`）。
   旧判据把它与 `invalid_grant` 并列为终态，注释写的理由是「避免每 10 分钟无限重试」，
   实际代价是一个**材料完好**的账号被标死、用户只能重新登录。DPoP proof 没过校验
   说的是「**这一次**证明不合格」（时钟偏差让 `iat` 落在窗口外 / proof 被判重放 /
   网关抖动），与「refresh_token 还能不能用」无关；归为可重试的代价只是 10 分钟后再发
   一个 HTTP 请求。终态只留 `invalid_grant` 与 `ExpiredRefreshToken`。

4. **调度器的武装门也不能读 `refreshable`**（`src/index.ts`）：原先是
   `accounts.some(a => a.refreshable)` 才武装定时器 —— 用**可能被误标的字段**
   决定「要不要启动修误标的机制」是循环依赖。本次事故实测 36 条账号只剩
   3 条 `true`（raccoon / minimax / cline 各一），再少三条，
   **codearts 的自愈与启动首轮会一起消失且日志零字**。现改为「池里有账号就武装」；
   各家 `refreshAll` 内部本就按凭据材料 / 是否过期过滤，放宽这里最多多一次本地遍历，
   不会白发请求。注意： 仍然**不看 `enabled`**（上一条铁律未变）。

**为什么会被标死：三条续期入口并发消费同一份 `refresh_token`。**

① `src/index.ts` 每 30 分钟（含启动首轮）的 `refreshAll`；
② 推理路径的按需续期（`llm-adapter.ts` 的「过期预判」与「401 兜底」，
   而 DSH 本身会**并发**发多条请求：主回复 + 标题生成 + 上下文压缩）；
③ Jet Hub 账号卡片的「刷新」按钮（`account.refresh`）。
华为 STS 在签发新凭据时**旧的那一份 refresh_token 即失效**，
并发下必然「1 个成功、其余 `invalid_grant`」，而失败方把它读成「账号不能续期」。

⇒ 已加 **per-`credentialRef` 的 `SerialQueue`**（`CodeArtsAuth.refreshQueues`）：
三条入口在同一进程内必然串行，且**锁内重读**凭据 —— 仍在有效期内就直接对账返回，
不再发第二次请求（少烧一次 token）。
**该锁只在单进程内有效**：同一台机器上 dsh web 与 desktop 两个实例各自持锁，
跨进程互踩只能靠上面第 2 条兜 —— **两处都得有，少一个就会复发**。
（用户环境实测就是 web + desktop 两个 profile 都装了本插件。）

**可观测性**：真终态时日志带上**服务端原文**（`…；服务端原文：CodeArts token request failed: 400 {…}`），
且同一 ref 同一原因**只告警一次**（`terminalWarned`）—— 真失效时用户要做的是重新登录，
每 30 分钟重复同一行只会把有用信息埋掉。

**本条修订「续期不得按 `enabled` 过滤」一节里的说法**：那句
「`refreshAll()` 只按 `refreshable` 过滤」现已不成立 —— `refreshable` **不再是过滤条件**，
而是被对账的字段。「不看 `enabled`」这条**仍然有效**（停用账号照旧要续）。

**其余八个 provider 仍有同一个单向门**（⚠️ **buddy / workbuddy 已于 2026-12-04 修掉**，
见 Gitee IL07B4：判据改为「读凭据材料」+ 池值误标时**自愈回写** `refreshable: true`）：
lobsterai / qoder / qodercn / trae / cline / minimax 的 `refreshAll` 第一行都还是
`if (!entry.refreshable) continue`，而取证时它们的账号**同样**大面积被标 false
（buddy 4/4、lobsterai 4/4、trae 4/4、qoder 5/5、qodercn 3/3、workbuddy 5/5 ——
凭据里 `refresh_token` 全都在）。本次只修了用户报障的 codearts；
推广时**三条规则要一起带**（读凭据对账、判终态前重读、per-ref 串行），
只搬第一条会继续误标。

测试：`tests/unit/service.spec.ts` 的「CodeArtsAuth refreshAll：以凭据为准的自愈」
（7 条：误标后自愈且**只回写一次**、缺材料才标 false、已 false 不重复写盘、
并发重放不误标且用最新凭据对账、真终态照标 false 且不损坏凭据、
单账号失败不中断其余、同一 ref 并发续期只发一次请求）+
`tests/unit/oauth.spec.ts`（`InvalidDPoPHeader` 归可重试、`ExpiredRefreshToken` 仍终态）。
**注意**：已做**反向验证**：加回 `if (!entry.refreshable) continue` → 自愈用例变红；
队列改 `new SerialQueue({ enabled: false })` → 并发串行用例变红（实测 2 次请求）；
去掉「判终态前重读」→ 并发重放用例变红；把 `InvalidDPoPHeader` 加回终态判据 →
oauth 用例变红。四条各自独立锁死，**别把它们当同义反复删掉**。
**注意**：已做**反向验证**：去掉 lead 过滤 + 去掉「一致不写盘」→ 7 条变红；
去掉启动首轮 + 去掉 cline 回写 → 3 条变红（含行为用例「刷新后池内
`expiresAt` 指向未来」，非同义反复）。
**注意**：接线类断言一律用 `(pool|p)` / `[^)]*` 容忍重构与签名扩展 ——
写死整串会让每加一个 provider 或每补一个参数都假失败（该教训已记在
`cline-adapter.spec.ts` 的注释里）。


服务名由产品 id 派生（`${product.id}Auth`）：两个 `BuddyAuth` 实例分别注册为 `buddyAuth` 与 `workbuddyAuth`，`LobsteraiAuth` 注册为 `lobsteraiAuth`，两个 `QoderAuth` 实例（同一类、不同 `product`）分别注册为 `qoderAuth` 与 `qodercnAuth`，`TraeAuth` 注册为 `traeAuth`，`ClineAuth` 注册为 `clineAuth`，互不覆盖。

**注意**：服务名撞车会**在构造时抛** `service "..." has been registered`，故新增同族产品时
**provider id 必须互不相同** —— 这也是 `qodercn` 这个 id 不带连字符的原因
（`qoder-cnAuth` 不符合 camelCase 惯例）。

各 provider 的登录/续期机制不同（详见 README.md），但均通过 `ctx.credentials` 统一管理凭据生命周期。

---

## 5. 跨渠道工程红线与核心机制定案

### 5.1 移植既有实现的轮换/重试语义：先抄「类别→动作」表，不是抄循环骨架

**真实事故**（2026-10-06，PR #64 的 raccoon/loomy 轮换）：照 `buddy-adapter.ts`
的**循环骨架**（tried 集合 + `getAvailableAccount(exclude)` + 换号重发）给两家补了
请求级轮换，但**漏抄了 buddy 的分支语义表** —— buddy 只在**限流类**失败写冷却标记，
认证类（401/403）只 `continue` 换号**不写标记**。初版写成「凡可换号就写冷却，
时长 `status===429 ? 1h : 24h`」⇒ 上游网关对全池回 401（`authorization_verify_error`）时，
**一个请求内 6 个号各被封 24h，整个 provider 死一天**（症状
`no usable credential; log in first`）。

**审查侧规则**（给 code-review 与自审）：看到「对齐/移植/参照既有实现」的 PR，先要
那张**类别→动作**表，再逐格对照源实现 —— 骨架长得像不代表语义抄全了：

| 问 | 为什么 |
|---|---|
| 源实现把失败分几类？判据是什么？ | 分类是语义的载体（quota/rate/auth/other 各自动作不同） |
| 每类**换不换**下一个候选？ | 换号无益的类别（400 参数错）不该换 |
| 每类**写不写**状态标记（冷却/黑名单）？ | 认证类写冷却＝把网关故障放大成全池不可用（本次事故格） |
| 每类**抛什么错误码**？ | 401 报成 `QUOTA_EXCEEDED` 会误导排障与重试策略 |
| 候选耗尽时报什么？带不带最后一次的真实原因？ | 笼统报错丢服务端原文（buddy 上同款教训） |

新实现必须配**逐格回归测试**（每格一条，先红后绿）；漏抄的那格就是将来的事故。

#### 同族判据必须**逐格同构**，改一侧就要改另一侧（2026-10-06 同型复发）

`classifyRaccoonFailure` 与 `classifyLoomyFailure` 是**同一张判据表的两个实现**。
raccoon 在 `7b524ff` 收窄后 loomy **未同步**，于是同一报文在两个 provider 上被判成
**不同类别**，且危险方向恒定朝 loomy（多写冷却）—— 实测四例：

| 报文 | loomy（未同步时） | raccoon（已修） |
|---|---|---|
| `403 + insufficient permissions to access this resource` | `quota` ⇒ **写 24h** | `auth` ⇒ 只换号 |
| `403 + 积分不足` | `quota` ⇒ **写 24h** | `auth` ⇒ 只换号 |
| `401 + 余额不足` | `quota` ⇒ **写 24h** | `auth` ⇒ 只换号 |
| `400 + context window is insufficient for this model` | `quota` ⇒ **写 24h** | `other` ⇒ 不换号 |

前两行与上面的「全池被封」是**同一事故形态**，只换了触发词。两条不变式：

1. **401/403 先判**，恒归认证类 —— 状态码与额度文案并存时（网关侧故障常在报文里
   捎带余额提示）**以状态码为准**；
2. `insufficient` 单独出现**过宽**，必须与邻近的「钱」义词
   （`point` / `credit` / `balance` / `quota` / `token`）**共现**才算额度。
   方向是**宁可漏判不可误伤**：漏判只是不换号，误判会封可用账号 24h。

**两侧各写一份用例挡不住复发**（单方面"改严"时两边各自的用例都能过）。
`tests/unit/loomy-adapter.spec.ts` 的「与 raccoon 对拍」段把**同一批真实报文
喂两个分类器、断言逐条同结论**，分叉即红 —— 这是防复发的真正闸门。

### 5.2 DSH 0.1.7 消息形状双兼容（一等 `role:'tool'` 归一化）

**真实缺陷**（用户报障）：升级到 DSH **0.1.7** 后，带工具调用的会话出现
「**没有工具调用就认为对话结束**而提前停止」或「**模型陷入循环思考**」。

#### 根因：`tool-result` 包裹块被删除，工具调用被整体剔除

0.1.7 重构了消息模型：

| | ≤0.1.6 | 0.1.7 |
|---|---|---|
| 工具结果承载 | `role:'user'` 内嵌 `{type:'tool-result',toolCallId,content,isError}` | **一等 `role:'tool'` 消息**，`toolCallId`/`isError` 在**顶层** |
| `ContentBlockMap` | 含 `'tool-result'` | **删除 `'tool-result'`**，新增 `'tool-addition'`/`'tool-removal'` |
| 角色 | system / user / assistant | 新增 **`tool`**、**`developer`** |
| `StreamChunk`（插件产出） | — | **逐字节未变** |

**`StreamChunk` 没变，所以产出侧（`stream()`）完全不用改** —— 坏的只是
**消费**方向（harness 传给适配器的 `options.messages`）。

各适配器都按 `type === 'tool-result'` 识别工具结果，该判据在 0.1.7 下**恒不命中**：

1. 工具输出被当成普通 user 消息下发，`tool_call_id` 关联丢失；
2. `resolveToolPairing` 的 `allResultIds` 恒为**空集**
   → 逐调用判据（PR #350 起）下没有任何调用能进 `keepCallIds`
   → **assistant 的 `tool_calls` 被整体剔除**。

wire 上于是完全没有工具调用记录，模型看到的是「我说了段话，用户回了段工具输出」。

**实测**（真实 session `session-54cbd95c`，2492 行 v3 日志经 0.1.7 解析器迁移）：
修复前保留 **0** 条工具调用，修复后 **512** 条，与 0.1.5 形状对照完全一致。

**0.1.7 没有任何协议协商机制**：`packages/llm` 里 `LlmAdapter` / `GenerateOptions`
都没有版本协商字段（搜到的 `protocolVersion` 全属 ACP，与 LLM 适配器无关）。
所以**不能靠协商规避**，必须让代码同时认两种形状。

#### 修法：形状归一化层，不改五个序列化实现

新增 **`src/message-shape.ts`**，把 0.1.7 形状**降级**为既有代码已理解的 0.1.5
形状，各入口只插一次调用：

- `normalizeHarnessMessages(messages)` —— 一等 `tool` 消息 → 包回
  `{role:'user', content:[{type:'tool-result',...}]}`；`developer` 消息**丢弃**
  （它只承载工具增删元数据，不是对话内容）；其余原样透传。
- `detectMessageShape(messages)` —— 判据用**形状**而非版本号（沿用
  `settings-compat.ts` 的能力探测先例），且**同时出现两种形态时以 `tool-role` 为准**
  （升级期会话可能混合；判成 legacy 会让新形态结果被漏掉，等于没修）。

**`content` 数组必须整体保留、不压平** —— 既有实现依赖内嵌 `image` 块做图片
提升（工具结果内嵌图片须挂到其后的独立 user 消息），压平会让图片静默丢失。

**`developer` 的剥离与形状探测相互独立**：`detectMessageShape` 只回答「工具
结果长什么样」，而 `developer` 是 0.1.7 专有角色，**无论有没有工具结果都要剥离**。
两者必须分别求值，否则「无工具结果的会话」会把 `developer` 当普通 user 消息下发。

**无需改动时返回原数组引用**（`===`），保证 0.1.5 路径**逐字节**不受影响。

落点（6 处）：`sse.ts` 的 `resolveToolPairing`（共享防线，须自身独立正确）、
`llm-adapter.ts` / `openai-compat.ts` / `buddy-adapter.ts` /
`lobsterai-adapter.ts` / `trae-adapter.ts` 的 `serializeMessages`。
`qoder-adapter.ts` 复用 `openai-compat.serializeMessages`，自动受益。

**`resolveToolPairing` 的 `content` 参数放宽为可选**（归一化层产出的类型允许
缺 content；函数内部本就按「非数组即视为空」处理）。这是**纯放宽**，不改变行为。

#### 回归用例

- `tests/unit/message-shape.spec.ts` —— 探测/归一化/幂等/身份返回/真实字段布局
  （含 `source.callId` 回退：顶层 `toolCallId` 缺失时不能丢 id）。
- `tests/unit/message-shape-adapters.spec.ts` —— **核心不变式**：同一份语义数据按
  两种形状喂入，`serializeMessages` 输出**逐字节等价**。比逐个断言字段更强，
  且对实现方式中立。
- `tests/unit/session-replay.spec.ts` —— **真实会话回放**（离线只读，无网络）。
  自造 fixture 可能在真实数据上失效，故用真实会话锁死。需 `DSH_SESSION_FIXTURE`
  指向导出文件，未设则**干净 skip**（注意： 文件必须**惰性读取** —— `describe.skipIf`
  仍会执行回调体收集用例，顶层 `readFileSync(undefined)` 会让整份套件变成
  Failed Suite 而非 skip）。
- `scripts/export-session-messages.mjs` —— 只读导出真实会话消息。
  **注意**：必须用 `createSessionFormatCatalogWithChildren([])`（**不是**默认 catalog）：
  V3→V4 迁移要求显式提供子会话事实，无子会话时传**空数组**，否则 `createStage`
  抛 `SessionFormatUnsupportedMigrationError`。

**验证「修复有效」必须做反向验证**：临时让 `normalizeHarnessMessages` 恒返回
原数组（= 修复前行为），确认用例**会失败**。否则可能写出一组恒真的同义反复。


### 5.3 自动续跑防重入：不得在 `agent/status` 派发栈内投递（Issue IKLEOW）

**真实报障**（用户 2026-10-13）：思考循环被守卫中止 → 插件自动续跑之后，
**对话的进行中状态丢失** —— Stop 按钮消失、插话（Steer）置灰且被服务端拒绝。

#### 根因：`setPhase` 是**同步派发**，在它的监听器里同步 `followup()` 会重入

`packages/core/agent-loop/src/agent.ts` 的 `setPhase`：

```ts
private setPhase(next: Phase): void {
  const previousStatus = this.status
  this.phase = next
  const status = this.status
  if (status !== previousStatus) this.dispatch.emit('agent/status', { status })
}
```

`kick()` 的 `finally` 里 `setPhase({kind:'idle'})` 派发 `idle`；若监听器**在该
派发栈内**同步 `agent.followup()`，`wakeDriver()`（相位已是 idle）会立刻
`setPhase({kind:'running'})` 并**再次同步派发** `running`。一次 idle 转换因此
产生**两个方向相反的信号**，客户端最终采用哪一个**取决于监听器注册顺序**。

客户端三处门禁**共用同一个 running 位**（`InputBar` 的 Stop、`QueueDock` 的
Steer、`session-controller` 的 `session/steer-unavailable` 准入），故该位一错，
**Stop 与插话同时失效**。

#### 判据：不能用「最终 running 位」，要用**派发嵌套**

**本缺陷的教训（我第一版测试就踩了）**：把「最终 running 位」或
「请求开始时的 running 采样」当判据，**同步与微任务两种实现下取值完全一样**
（实测都是 `TFTF` / 全 `true`）—— 那是一组**恒真的同义反复**。
真正有区分力的判据是「**续跑唤醒的那次 `running` 派发是否嵌套在 `idle` 派发内**」：

| 投递方式 | `agent/status` 观测（`{status, nested}`）|
|---|---|
| 栈内同步（缺陷）| `[running/F, idle/F, running/`**`T`**`, idle/F]` |
| 脱离派发栈（修复）| `[running/F, idle/F, running/F, idle/F]` |

#### 修法（四条，缺一不可）

1. **脱离派发栈**：新增 `LoopResumeScheduler`，生产默认 `queueMicrotask`（不是
   定时器 —— 需求是「刚失败、此刻就续跑」，微任务只需让出同步栈）。**这是本
   函数唯一的投递路径**。
2. **投递前复核**：让出栈之后**重读权威值** `status === 'idle'` 且收件箱为空。
   `observeIdle` 里那次读取只是便宜的前置过滤（窗口内别人可能已把新一轮跑起来）。
3. **停止伪造 `source: { kind: 'user' }`**：按 harness 约定，`kind:'user'` 是
   **宿主对「直接人类输入」的证明**，而 `tool-goal` 的 create / edit / pause /
   resume 都据此授权 ⇒ 伪造会让自动续跑**冒用人类授权**且 UI 误渲染成用户发言。
   改用自有 kind `loop-resume`（注意： 0.2.0 起 source kind 由生产者自声明，
   `MessageSourceMap` 已删除共享的 `plugin` 包装）。
4. **收窄 `observeInput`**：只有**真介入**才清零连续续跑预算。

#### `observeInput` 的收窄：是**健壮性**修正，不是已发生缺陷的修复

**issue 根因 2 的归因已被实测推翻**，别再照抄它。它声称「harness 自身的
`runtime-context` 注入把预算反复清零 ⇒ 续跑**无界**」。三条实测反证：

1. `runtime-context` **根本不走 `agent/inbox/inserted`** —— 它是 `preStep` 里经
   `runtimeContext.project()` 直接拼进本次请求的（`packages/core/agent-loop/src/agent.ts`
   的 `preStep`），**721 个会话零命中**。
2. 回放全部 13 个含循环中止的会话：连续续跑**从未超过 2**（= 默认上限），
   也从未触发上限告警。
3. 把判据由「宽」（除我之外都清零）换成「窄」（只有真介入才清零），
   **13 个会话结果逐个相同**（投出次数与上限告警数完全一致）。

⇒ 收窄防的是「**某个每步注入通知的插件把上限架空**」这一形态。真实词表与频次
（721 个会话扫 `inserted[].source.kind`）：

| kind | 会话数 | 性质 | 清零？ |
|---|---|---|---|
| `user` | 712 | 人类输入（宿主证明）| 是 |
| `agent-message` | 122 | 别的 agent 发来的 | 是 |
| `subagent-settled` | 68 | 子代理收尾 | 是 |
| `goal` | 13 | 目标驱动器排的下一轮 | 是 |
| `user-approval` | 5 | 人工审批结果 | 是 |
| `tool-jobs` | 130 | 后台任务通知（自动）| 否 |
| `agent-instructions` | 97 | 工作区指令刷新（自动）| 否 |
| `repeat-tool-reminder` | 11 | 重复工具提醒（自动）| 否 |
| `tool-goal` | 10 | 目标工具收尾说明（自动）| 否 |

**来源缺失 / 形状未知时不清零**（按自动通知处理）：这是 fail-safe 的一侧 ——
清零会让预算被反复重置、续跑更频繁；不清算则计数继续累积、更快撞上限。

#### `Inbox.hasPending` 不是契约成员

本插件原先读 `agent.inbox.hasPending`。它**从未进 `dsh-agent` 的 `Inbox` 公开
契约**（0.2.0 起类型里已无此项；运行时 `ReactLoopInbox` 仍有该 getter）。
改用契约成员 `nextTurn` / `nextStep` 的长度判断（语义等价：实现就是二者之和 > 0）。

#### 测试

- `tests/unit/loop-recovery.spec.ts` —— 纯逻辑（判据/上限/来源/投递前复核/收窄）。
  **注意**：它注入 `schedule: task => task()`（同步）以便断言，**故它结构上无法发现重入**
  —— 这正是 issue 指出「单测没抓到」的原因。
- `tests/unit/loop-recovery-reentry.spec.ts` —— **真实组合测试**（用真实的
  `@deepseek-ai/dsh-agent-loop` + session/system-prompt/tools/agent）。
  **注意**：宿主包不在 devDependencies（只随 DSH 安装），故按
  `jet-hub-styles-ownership.spec.ts` 的先例**动态定位并惰性 import**，
  找不到时**干净 skip**。
  **注意**：profile 的宿主包在**共享的 `profiles/node_modules`**，不是
  `profiles/<名字>/node_modules`（本机实测；只写后者会永远 skip）。
  **两种监听器顺序各跑一遍** —— 缺陷的表现形式取决于注册顺序，只验一种等于没验。
- **反向验证已做**（四者各自独立变红，别当同义反复删掉）：
  `defaultSchedule` 改回 `task => task()` → 嵌套断言在**两种顺序下**都变红；
  source 改回 `{kind:'user'}` → 3 条变红；删掉投递前的两行复核 → 2 条变红；
  停用 `isInterventionSource` 收窄 → 2 条变红。


### 5.4 渠道原生搜索（`src/web-native.ts` + `src/native-search-contract.ts`）

**支持原生搜索的渠道**的官方 `web_search` 改走**渠道自带后端**，其余渠道一律
`next()` 放行 —— **不路由、不回退**，官方链路逐字节不变。

| 渠道 | 原生后端 | 鉴权 |
|---|---|---|
| `buddy` / `workbuddy` | 腾讯 `POST {endpoint}/agenttool/v1/search` | `Bearer <access_token>` |
| `qoder` / `qodercn` | Qoder `POST {encryptedInferBase}/api/v1/webSearch/oneSearch` | **COSY 签名（WASM）** |

#### 架构：两层 + 一个契约文件（2026-10-14 改造）

| 文件 | 职责 |
|---|---|
| `src/native-search-contract.ts` | **共享契约**：错误类型 / 错误码 / `NativeSource` / `NativeSearchAdapter` 接口 |
| `src/web-native.ts` | **工具层**：拦截 `tools/execute`、官方入参校验、多 query 合并、cap |
| `src/{buddy,qoder}-adapter.ts` | **渠道层**：`searchOnce` 取数 + 字段投影（各渠道形状不同） |

**契约必须单独成文件**：否则渠道层要 `import` 工具层，**依赖方向反了**
（渠道是更底层的实现，不该知道「谁在拦截工具执行」）。改动前先读它的模块头。

**取数不可放在工具层**：腾讯的 `results[].url` 与 Qoder 的 `pageItems[].link`
形状不同，若混在工具层会让「渠道判断」与「字段投影」纠缠（改造前就是这样，
Qoder 根本接不进来）。

#### 只管 `web_search`，**刻意不管** `web_fetch`（2026-10-14 修正）

本模块早期**同时**接管过 `web_fetch`（`/agenttool/v1/webfetch`），那是**净损失**，
现已整体剔除。**不要加回来**。理由三条（均有实测）：

1. **官方 fetch 根本不需要凭据**：宿主 `cordis.yml` 里 `web.fetchProvider: http`
   → `@deepseek-ai/dsh-web-fetch-http`，官方文档原话「**不发送凭据**」，零配置、
   自带 SSRF 防护与明确响应上限（5 MB / 100k 字符）。实测：删掉 `DEEPSEEK_API_KEY`
   后它照样 200。⇒ 接管它**没有换来任何能力**（search 不同 —— 官方**要** key）。
2. **复杂表格塌陷**：同一份 `api-docs.deepseek.com/.../pricing` 页面，官方保留
   `| a | b |` 行列结构；腾讯原生把整表挤成一行 ⇒ 模型读不出「哪个数字对应哪个
   模型」。而查文档/查价格恰是 fetch 最常被用的场景。
3. **依赖账号有效**：账号过期时腾讯 fetch 直接失败；官方永远可用。

（腾讯 fetch 确有独到之处：返回页面 `标题` 与多语言全文。但代价是表格结构丢失，
 用户 2026-10-14 权衡后决定撤回。守卫用例见 `web-native.spec.ts` 的「渠道判断」。）

Jet Hub 页头有总开关（`nativeWebSearchEnabled`，缺键默认启用）：关掉即**所有渠道**
（含 buddy 系）回官方搜索，此时 buddy 渠道报 `DEEPSEEK_API_KEY` 缺失属**预期**。

#### 动它之前必须知道的七条

1. **`tools/execute` 是 cordis waterfall**：不调 `next()` 即短路，返回值**必须**是
   `{ value }` 形状（返回 `undefined` 会让宿主在 `normalizeDispatchResult` 里抛
   `TypeError`）。短路经 `createSuccessResult(exec, 原工具, value)` 用**原工具自己的**
   output 契约渲染。
2. **短路会跳过官方入参校验**：官方 schema 校验在 `defineTool` 包装的 `execute`
   **内部**，短路后根本不执行 ⇒ 参数判据必须在这里自己复刻（见 `readQueries`）。
3. **总开关必须每次现读**：`index.ts` 传的是 `() => pool.nativeWebSearchEnabled()`
   这个**函数**，不是布尔快照。改成快照会让「关→开」热切换失效（必须重启）。
4. **输出投影贴合官方 schema**：`sources[{url,title?,snippet?}]`（`url` 必填、
   `additionalProperties: false`）—— 多传字段会让 `createSuccessResult` 抛
   `ToolOutputError`，整条调用失败（不是少一条结果）。
   各适配器**必须丢掉**自己多余的字段（Qoder 的 `hostname` / `hostLogo` 在此列）。
   **但 `publishedTime` 是例外**（2026-10-14 审计修正）：官方 output schema 与
   seam 的 `WebSearchSource` **都**声明了可选的 `publishedAt?: string`，原注释把三个
   字段一锅端说成「schema 不允许」**对 `publishedTime` 不成立**。当前**刻意仍丢弃**
   —— 接它要先真机确认 Qoder 下发的是 ISO-8601 字符串，接错的代价是整条调用失败。
5. **凭据必须与聊天链路同源**：经 `Xxx.resolveCredentialFor` 复用**同一个**
   `resolveCredential` 实例；另建一份会让「enabled / 模型级限流 / 免费判定 /
   余额分档 / 池兜底 / 账本回报」六步在两条链路上漂移。
6. **Qoder 的 WASM 上下文必须 `dispose`**：`QoderContext` 是 wasm 堆上的 Rust 对象，
   `gluePromise` 是**进程级单例** —— 不释放会让堆只增不减，长上下文会话最终以裸
   `RuntimeError: unreachable` 暴毙（真实事故史见 `qoder-wasm.ts` 文件头）。
   用 `try/finally`（`finally` 里的 `throw` 会**无条件覆盖** `try` 里的原始错误）。
7. **`url` 字段名各家不同**：腾讯叫 `results[].url`、Qoder 叫 `pageItems[].link`。
   投影在**适配器**里做，工具层的合并算法对渠道无感。
8. **取消 / 超时的归因必须读 `signal.reason`，不能只看 `signal.aborted`**
   （2026-10-14 审计新增，**实测六格对照**）。本模块在 cordis waterfall 的**内层**
   （见下方「实测边界」），生产环境拿到的 `exec.signal` 已被外层
   `tool-call-timeout-policy` 换成带 deadline 的信号 ⇒ 外层到期时
   `aborted === true` 但**原因不是取消**：
   | 场景 | `reason.constructor` | `reason.name` |
   |---|---|---|
   | 调用方取消 | `DOMException` | `AbortError` |
   | 本模块自己的 `AbortSignal.timeout` | `DOMException` | `TimeoutError` |
   | **外层 deadline 到期** | **`TimeoutReason`** | **`TimeoutReason`** |
   判据**只留一份实现** `classifyNativeAbort`（`native-search-contract.ts`），
   buddy 与 qoder **都必须走它**；旧写法（先判 `aborted` 就归 aborted）会把超时报成
   「用户取消了搜索」，文案里那串排障指引**全部丢失**。
   **注意**：两个渠道**各自**必须自己 arm 一份 `AbortSignal.any([signal, AbortSignal.timeout(20s)])`
   —— 只透传 `signal` 会让 `timeout` / `aborted` 在该路径永不产生（qoder 曾如此，
   而契约注释却声称「各适配器都有 20s 预算」⇒ **注释与实现不符**）。

#### 实测边界（2026-10-14 真机）

- 两个 host（`copilot.tencent.com` / `www.workbuddy.ai`）行为一致；
  `max_results` 完全生效：**1/3/5/8 原样返回、>8 封顶 8**；
- 已验证：buddy / workbuddy 搜索通、开关热切换无需重启；
- 已验证：**Qoder 原生搜索调通** —— CN 免费账号 `POST gateway.qoder.com.cn/.../oneSearch`
  → HTTP 200 返回 10 条 `pageItems`；**与客户端真实调用逐条对比：URL 10/10、标题 10/10、
  顺序完全一致**（客户端侧证据取自 `~/.qoder-cn/projects/…/d6bb315c-….jsonl`）。
  协议细节见 `docs/agent-notes/providers-qoder.md` 的「渠道原生搜索」一节；
- 已验证：`web_fetch` 在任何渠道都走官方（开关开着时也不出现 `workbuddy fetch` 文案）；
- **已验证**（2026-10-14 PR95 审计补测）：本监听器在 `tools/execute` 链中的
  **位置** = **内层**。依据两条：① `dsh-base/cordis.patch.yml` 里
  `tool-call-timeout-policy`（L401）**先于** `tool-web`（L486）声明，而 cordis 的
  waterfall 是「**先注册者在外层**」（cordis 的 `dispatch` 按注册序 `push`，
  `waterfall` 顺序 `shift`）；② 真 cordis 探针实测链序
  `A-before → B-sees:DEADLINE-FROM-A → INNER-BODY → A-after` —— 后注册者拿到的
  `exec.signal` **已被前注册者替换**。⇒ 外层超时策略**生效**，本模块必须在
  内层处理「外层 deadline 也可能 abort 我的 signal」（见上面第 8 条）。
  **注意**：由此推翻本 PR 原注释「我们的 20s 预算总是先于宿主 30s 触发」：
  `searchTimeoutMs` 是**可配置项**，调小后外层先到期。
- **仍未验证**：宿主升级后 `requestHeader()` 在工具执行时**是否已就绪**。
- **未接入**：Qoder 的 `bailian` 搜索后端（需百炼 API Key，默认不用）。

研究记录见 `docs/workbuddy-native-search-research.md`（含端点探测、请求头最小集、
与 DeepSeek 官方搜索的架构差异）。


---

## 6. 开发、调试与 Subagent 审计纪律

### 6.1 新增功能

1. 确定所属模块（auth 服务 / 命令 / provider）
2. 在 `src/` 对应文件中实现逻辑（客户端 UI 改 `plugin-src/client/`）
3. 添加单元测试覆盖
4. 执行 `pnpm build:all` 编译（host + client 两侧）
5. 执行 `pnpm test` 验证
6. 更新文档

### 6.2 调试与构建重启检查

- 使用 `pnpm typecheck` 快速验证类型
- E2E 测试需要设置环境变量 `DSH_CODEARTS_E2E=1`（测试在打开的浏览器中需要人工点击授权）
- 构建错误检查 `lib/` 目录是否存在以及 `tsconfig.json` 的 include/exclude 配置
- **改完插件必须重建 `lib/` 并重启 DSH 才生效**：宿主侧代码在 DSH 启动时从
  `lib/index.js` 载入，不热重载（只有 `plugin-src/client/` 的客户端 bundle 有 HMR）。
  **排查「改了没效果」时先看这两个时间**：`lib/index.js` 的 mtime 与 DSH 进程的启动时间 ——
  进程早于产物就说明跑的是旧代码。
- **不重启还有第二种后果：新 provider 的账号可能从池里消失**（2026-10-13 观察到的现象）
  - **观测事实**（可复核）：`state.json` 里 accio **2 条 → 0 条**，而
    `.credentials.yaml` 里的 `ACCIO_ACCOUNT_*` **两条凭据完好**（都还剩 ~719 小时）；
    同时 `providerOrder` **不含 accio**；Web 进程启动 `10/12 19:59`，
    含 accio 的 `lib/jet-hub-store.js` 编译于 `10/13 17:38`（**进程比产物早 ~22 小时**）。
  - **机制未确证，别照抄推测**：一度怀疑是「旧进程的陈旧 `cache` 整体回写抹掉它」，
    但**决定性实测证伪了该假设** —— 构造「载入时无 accio → 外部往磁盘加 accio →
    对无关账号做一次写操作」的序列后，**accio 仍存活**。
    ⇒ `AccountPool` 的整体回写**不会**凭旧 cache 删掉它（`sanitizeAccounts` 不按
    provider 过滤）。**真因尚未定位**，候选：DSH settings scope 的 schema 裁剪、
    客户端的 provider 列表驱动写入、或某条按 provider 白名单的写路径。
  - ⇒ **实用结论（仍成立）**：加完新 provider 后**重启 DSH**（web + desktop
    两个 profile），既为让新代码生效，也避免这类「新旧混跑」造成的账号池异常。
  - **凭据与账号池不同命**：账号池条目丢了**只是界面看不见**，
    `.credentials.yaml` 里的凭据仍在 ⇒ 探针/测试**直读凭据即可**，不依赖账号池。

#### 「没有任何报错就中断」怎么查

这类现象**无法靠读代码推断**，必须回到会话记录。DSH 把每次请求的**原始 chunk 流**
也记进了 `assistant/message` 事件（`data.stream`），据此可还原真相：

```bash
node scripts/inspect-session.mjs list zed                      # 找会话（工作区关键字）
node scripts/inspect-session.mjs turns <会话文件>               # 每轮结束原因（先定位可疑轮次）
node scripts/inspect-session.mjs brief <会话文件> assistant/message 700
node scripts/inspect-session.mjs stream <会话文件> <seq>        # 该步的原始 chunk 流（关键证据）
```

会话日志位于 `~/.dsh/sessions/<工作区转义名>/<session-id>/session.v3.jsonl.zstd`
（**zstd 压缩的 JSONL**；工作区名把 `\` `/` `:` 换成 `-`，如
`D:\jet\code\rust\zed` → `--D-jet-code-rust-zed--`）。

判据（真实案例，2026-09-23，`qoder`/`qfmodel`）：同轮相邻两步对照 ——

| 步骤 | chunk 流 | finish |
|---|---|---|
| 正常步 | `block-start(text) → text → block-start(tool-call) → tool-call-chunks → block-end×2` | `tool-calls` |
| 中断步 | `block-start(text) → text →`（**无任何 tool-call**）`→ usage → block-end` | `stop` |

即：模型写完「让我检查 X：」后流就结束了。**`turn/end` 是 `completed`**，
UI 上完全看不到错误。

**注意**：两个可能成因，**不要凭猜认定**：
1. **连接被掐断**（没有 `finish_reason`、也没有 `[DONE]`）→ 已由
   `consumeOpenAiSse` 的 `truncatedStream` 判定改为报 `max-tokens`（可重试）；
2. **模型确实输出了 `finish_reason: stop`** 却没产出工具调用（模型抖动）→
   本层无从强制，但此时**行为可与 (1) 区分**：修复后 (1) 会重试、(2) 仍是 `stop`。
   若重启后再现且仍不重试，说明是 (2)，需换思路（如减少单步工具数量）。

**其它已修的同族缺陷**（都表现为「无报错中断」，改 `openai-compat.ts` 时务必保留）：

- **网关形态错误帧被整帧丢弃**：帧形如
  `{"stackTrace":[...],"message":"...","statusCodeValue":400}` ——
  **既没有 `code` 也没有 `error`、也没有 `choices`**，早期解析器所有条件都不命中。
  现按 `statusCodeValue >= 400` 或带 `stackTrace` 判为错误并抛出。
> 本节其余内容见 `docs/agent-notes/dev-tasks.md`（按需读）。


### 6.3 派 Subagent 做审计的三条实测隔离教训（2026-10-18，IKM3ZV 轮亲历）

#### ① **prompt 里写「禁止改主工作区」拦不住它** —— 必须用机制隔离

第一轮我给常规审计 + 对抗审计各写了一份详尽约束（禁 `git stash`/`checkout`/`restore`、
禁改主工作区、变异只放独立 worktree），**两个 agent 都没遵守**：直接在主工作区注入了
**6 处**变异且未还原（`shouldRotateAccioAccount` → `return true`、`recordsAccioRateLimit`
多 `|| auth`、额度冷却改成 `+86_400_000`、删掉 `rotate()` 前的记账、删掉续期后的
`tried` 更新……），全量测试当场 12~20 条红。

⇒ **光写指令无效，必须让它「够不到」**。可靠做法（第二轮实测有效，主工作区零污染）：

```powershell
$sha = git stash create            # 注意： 生成 dangling commit，但**不动工作区**
                                  #   （实测前后 git diff --stat 完全一致）
foreach ($n in @('a1','a2')) {
  git worktree add --detach "D:\...\wt-$n" $sha
}
# git stash create **不含未跟踪文件** ⇒ 新增的 spec 必须显式字节拷贝进去
Copy-Item tests\unit\xxx.spec.ts "D:\...\wt-a1\tests\unit\"
# worktree 没有 node_modules ⇒ 目录联接（只读依赖）
cmd /c mklink /J "D:\...\wt-a1\node_modules" "D:\...\主工作区\node_modules"
```

**联接是「同一个物理目录」，不是副本** ⇒ **绝不要在 worktree 里跑 `pnpm`（`install` / `build` 都算）**
（2026-10-20 亲历，主仓库依赖被搞坏一次）：pnpm 会把它自己的虚拟store建在
`<worktree>/node_modules/.pnpm` —— 而那**就是**主仓库的 `.pnpm` —— 并把**主仓库**的顶层
链接改写成指向 `<worktree>/...` 的**相对路径**。症状有延迟：worktree 还在时一切正常
（链接能解析过去），**删掉 worktree 后主仓库的 `node_modules` 立刻全是悬空链接**
（`ls -la node_modules` 能看到 7 个条目指向 `dsh-audit-a3/...`，`vitest` 报
`requireStack: []`）。修法：在主仓库跑一次 `pnpm install`（store 有缓存，7.7 s），
并确认 `ls -la node_modules | grep -c <worktree名>` 归零。
⇒ **在 worktree 里只跑 `npx vitest` / `npx tsc`**（它们不改依赖树）；
要构建就用 `npx tsc -p tsconfig.json` + `node scripts/copy-assets.mjs` +
`node plugin-src/client/build.mjs` 这三条**绕开 pnpm**，或给 worktree 自己的**真** node_modules。

**配套的必要性**：即使隔离了，仍要在主工作区留**指纹**（`Get-FileHash`），
审计结束后逐一比对 —— 否则「它到底动没动过主工作区」只能靠猜。

#### ② 「审计无声」必须按**未完成**处理，不能按「通过」处理

第二轮的常规审计 agent 结束时只留下一句
**「让我跑基线测试并搭变异工具」**（= 准备工作的**意图**，不是报告），
两个沙箱里**既无源码改动、也无变异脚本残留** ⇒ 它实际上**没产出任何结论**。

**注意**：agent 停止时的收尾语**不是审计结论**。判据只能是
「沙箱里有没有留下可复核的产物」+「有没有输出可验证的具体问题（带观测原文）」。
**没有任何带红/绿观测的发现 ⇒ 记为『未完成』，不记为『没发现问题』。**

#### ③ 一次只派一件小事

两轮失败的共同形态：给单个 agent **同时**派「找缺陷」+「搭变异工具」+
「评估守卫无牙」三件事，它会在准备阶段耗尽预算。⇒ 拆成互不依赖的小任务。

若确实要用 subagent（例如任务之间**没有文件重叠**且**都不做变异验证**），必须：
1. 预先告知它「工作区可能有他人未提交改动，**只 `git add` 自己的文件**」；
2. **明令禁止** `git stash` / `git checkout -- .` / `git restore` / `git add -A`；
3. 告诉它判断成败要用**自己的**测试文件，全量测试只作参考。


---

## 7. 深细节按需索引（docs/agent-notes/ 全 33 份导航）

> **按需阅读原则**：以下 33 份专项笔记**不进每轮默认上下文**。改动某个 provider 或触及对应主题前，**必须先按表定位并完整阅读对应笔记**；历史长篇摘要索引已无损归档于 `docs/agent-notes/README.md`。

### 7.1 通用架构、UI、网关与专题笔记（9 份）

| 文档路径 | 何时必读 | 核心红线与主题速览 |
|---|---|---|
| `docs/agent-notes/client-ui.md` | 改动前端面板、RPC 开关或错误展示前 | `notice` 状态形状、`if(false)` 死分支守卫、插件身份四处同源、目录并集与关闭判据、`AUTH`/`QUOTA` 吞文案、`errorDetail` 双出口、面板开关与 `useRef` 序号闸门 |
| `docs/agent-notes/protocol-wire.md` | 改动 OpenAI 网关、图片预算、登录轮询或积分锁前 | 网关通配地址 `isLegalHostText` 防护、请求体 413 断连保护、图片像素预算边界、`login.poll` 三态终态与三段式落库、`reasoning.efforts` 强度序、空名 tool call 剔除与 `assignOutputIndex` |
| `docs/agent-notes/misc.md` | 改动通用适配器、思考档位策略或全局代理前 | 一文件两套同义判据、包装 `prepareCall` 忌 `stream`、十家协议总览、禁用 `settings.models.provider-card`、`dsh` peer 枚举并集、默认最强思考档策略、Gemini 出口代理 |
| `docs/agent-notes/dev-tasks.md` | 排查协议/网关细节、重放会话或查历史事故案底前 | 「常见开发任务」的详细排障步骤与 `openai-compat` / 工具流诊断补充记录 |
| `docs/agent-notes/backup.md` | 改动备份导出、合并导入或第三方账号转换前 | 三种「只加不覆盖」边界、请求前三处裁剪、合并导入三层判重（`IDENTITY_FIELDS`）、`permanent-locks.json` 交叉与反向验证记录 |
| `docs/agent-notes/promo-badge-issue-101.md` | 改动模型选择器活动徽标、slot 渲染或边界定时器前 | 活动徽标现算与 `promos` 白名单、TRAE 闲时折算、客户端身份裁剪、`Intl.DateTimeFormat` 缓存、占 `conversation.input.model.label` single 槽代价与出图闸门 |
| `docs/agent-notes/rate-limit-resume.md` | 改动限流中断后自动继续续跑逻辑前 | 解禁时刻三级取值（retry-after / 文案 / 号池）、离线钩子保存与 2 分钟重试、只认 `source.kind === 'user'` 撤消、自有 `rate-limit-resume` 来源防冒用 |
| `docs/agent-notes/provider-abstraction-g3-exceptions.md` | 改动 provider 抽象骨架或核对行为等价性前 | 2026-10-08 抽象重构 G3「零行为变化」的 6 处逐项登记例外、基线对比与变异验证结论 |
| `docs/agent-notes/pr102-manual-acceptance.md` | 验收聚合未接入渠道放行、手工排序或余额缓存时 | PR #102（`IKL7F9` / `IKLQR2`）7 项真机手工验收清单及离线探针脚本局限说明 |

### 7.2 各 Provider 专属实测与事故笔记（24 份）

| 文档路径 | 对应 Provider | 关键协议特征与必防陷阱 |
|---|---|---|
| `docs/agent-notes/providers-accio.md` | `accio` | OAuth+PKCE、token 进 body、`system_instruction` 须字符串、`utdid` 风控拦截、`rundll32` 开窗、`multimodal` 按模型拦截、`slug <-> modelCode` 反查、`SELF_HEAL` 与聚合两层接线 |
| `docs/agent-notes/providers-agnescode.md` | `agnescode` / `agnescodeintl` | Windows DPAPI 解桌面登录态、`bffPublicBaseUrl` 域钉扎、全账号级目录冷缓存必空、`/api/v2/subscription/credits-balance`、无逐笔日期须置 `expiryUnknown` |
| `docs/agent-notes/providers-astudio.md` | `astudio` | 推理仅走 `/model-gateway/v1/responses`（`/chat/completions` 恒 404）、控制面 Cookie 双域分离、401 经 `/bot/models/configs` 自愈换取 Bearer token |
| `docs/agent-notes/providers-autoclaw.md` | `autoclaw` / `autoclawintl` | 禁编造 7 天假过期（一律解 JWT `exp`）、流水 `remaining = creditsLimit - used`、严格判 `wallet.display === true`、批次包名后缀避开 `DAILY_POOL_NAMES` |
| `docs/agent-notes/providers-baizhi.md` | `baizhi` | 目录声明 `maxTokens` 防静默回落 4096、只留一份按模型上限夹取、`baizhiCapabilityOf` 大小写不敏感、无推理档位不可静默升级预算 |
| `docs/agent-notes/providers-buddy.md` | `buddy` 系 / 全局风控 | 腾讯系 5 条系统提示词风控指纹（含 Web 运行面 221 字符与 `11128` 区分）、`reasoning_effort` 强制思考开关、CodeArts benefit 通道与压缩插件 |
| `docs/agent-notes/providers-cline.md` | `cline` | `workos:` 前缀不可剥、免费集合、429 倒计时取报文可读时长（402 不倒计）、目录构建按数组身份记忆化消除 O(N^2) |
| `docs/agent-notes/providers-codearts.md` | `codearts` | 华为 WAF 推理侧官方 IDE UA 覆盖、`TM.00000001`/`1041`/`10051` 独立分类、上下文窗口取内核日志与 `524_288` 兜底、`image_url` 收图与 `analyzeImage` 块保留 |
| `docs/agent-notes/providers-deveco.md` | `deveco` | 浏览器 OAuth 换证（JWT 续期、`refreshToken` 恒空）+ 自研 SSE（每帧带 `usage`）+ **新建会话 ≈5 次/分闸门 ⇒ 必须会话复用**；**200 里藏错误帧**（先判 `type` 再映射状态）、未知模型 `InvalidModel` 不回落、`max_tokens` 必须按目录 `output` 本地夹取 |
| `docs/agent-notes/providers-doubao.md` | `doubao` | 纯 Cookie 鉴权、签到 `a_bogus` 沙箱内置 `bdms` SDK、确定性 19 位设备号防串号、`quota_balance_overview` 与唯一 `end_time` 临期折算、多轮会话增量复用 |
| `docs/agent-notes/providers-kukuai.md` | `kukuai` | 明文登录态免 DPAPI、`freepoint/homenew` 常量 query、余额走 `getgfvipremain`、`rewardClaim` 为写入型请求 |
| `docs/agent-notes/providers-loomy-raccoon-minimax.md` | `loomy` / `raccoon` / `minimax` 系 | Loomy 图片覆盖与 UTC+8 24:00 冷却；Raccoon `/authorize` 回调防复用与立即关口；MiniMax 双 id 隔离、`minimaxFetchWithRetry` 与国际站公开目录边界 |
| `docs/agent-notes/providers-magicrew.md` | `magicrew` / `magicrewintl` | 统一 `MAGICREW_USER_AGENT` 防 Chrome/141.0.0.0 WAF 403/405、SSTable+Snappy 解码与 sequence 去重、`MAGIC:user:` 整套配对、5 处必带 `referer` |
| `docs/agent-notes/providers-marvis.md` | `marvis` | 同域双鉴权（推理禁带 UAL 签名）、Request 阶段截停 code 并带 Guid 兑换、每号随机 guid、`text/plain` SSE 放行、字符串数字余额与 `expiryUnknown` |
| `docs/agent-notes/providers-monkeycode.md` | `monkeycode` / `monkeycodeintl` | 避开 `fetch` 拦截改用 `undici.request` 直连（继承代理、非 `node:https`）、205/600 状态码边界与 3xx 不跟随 |
| `docs/agent-notes/providers-teleagent.md` | `teleagent` | v1 两轮 HMAC-SHA256（JWT 第三段密钥、秒级时间戳、请求体只序列化一次）、静态三档模型、导入旧连接器/粘贴 token、`current_points_balance` 字符串余额、`checkTask` GET 领取后重查、无 refresh 端点、自动签到 + 聚合（有余额即 NEVER） |
| `docs/agent-notes/providers-officeace.md` | `officeace` | V11 签名三铁律（GET 无 CT、hex key、LF+尾斜杠）、同步池/Promise 兼容、`maasBaseUrl` 动态路由、无痕切号、聚合 `WIRED_EXPIRY_PROVIDERS` 与按账号 ref 透传 |
| `docs/agent-notes/providers-opencode.md` | `opencode` | Key 放行 `oc_sk_` 及合法 ref 防撞、同源 `proxyFetch`、models.dev `provider.api` 权威可达性、`src/models-dev-cache.ts` 白名单三级缓存 |
| `docs/agent-notes/providers-qiniu.md` | `qiniu` | 无余额/无 refresh、模型 id 原样透传、非空静态快照防误判已关闭、UTC+8 自然日 250 额度冷却、超限映射 `CONTEXT_WINDOW_EXCEEDED_CODE`、`QINIU` ref 哈希后缀 |
| `docs/agent-notes/providers-qoder.md` | `qoder` / `qodercn` | WASM 签名与 `COSY_VERSION` 门槛、`chat ∪ app` 场景去重、`QoderAuth.fetchModels(pool)`、企业版 `orgResourcePackage` 与 `expiryUnknown`、出口代理三域修复、业务码 `110` 链 |
| `docs/agent-notes/providers-qwenwork.md` | `qwenwork` / `qwenworkintl` | T1→T2 两层令牌与动态 `base_url` 禁写死、四协议分流、钱包 `valid_to` 精确临期折算、仅国内站有任务中心签到（只读进度 + 需人工 `actionRequired`，不自动领取，自动签到短状态单列 `N 个需在官方客户端完成`）；国际站 `qwenworkintl` `dailyCheckin: false` 仅查余额（显示 `无签到接口`），每日赠送 `daily_credits.total_balance >= 100` 判据（`今日登录赠送已到账 ✓` / `今日登录赠送未到账（登录或 00:00 服务端补发）`） |
| `docs/agent-notes/trae-agent-task.md` | `trae`（`create_agent_task` 主对话协议） | AES-256-GCM pin/at 加密、设备头复用 `traeSOLOHeaders` 避开字面量守卫、`thought` 事件正文在 `d.thought`、工具结果末尾尾注防重调、图片先传 TOS 拿 `image_id`（按 uid 缓存）、无 code 断流抛 `SERVER` 不伪造 4011 |
| `docs/agent-notes/providers-trae.md` | `trae` | `Cloud-IDE-JWT` 与多身份头、多通道合并档位保护、`code=4006` 映射 `CONTEXT_WINDOW_EXCEEDED` 防 5 次大包重发、`ScreenName` 脱敏与倍率字段解析 |
| `docs/agent-notes/providers-workbuddy-intl-checkin.md` | `workbuddy` 国际版 | 签到端点与国内版同形、`41000`/`40901` 归 `inactive`、`userId` 必填激活 `/v2/report` 连登、`DSH_WORKBUDDY_INTL_WEB_SESSION` 防污染会话 |
| `docs/agent-notes/providers-qurwork.md` | `qurwork` | QuWork 标准 OpenAI 兼容网关、网页登录读 `localStorage['quwork-chat-auth'].session.llmToken`、`access_token` 只服务积分且会自动续期、出图/视频/向量模型过滤、未接签到与临期折算 |
| `docs/agent-notes/providers-zcode.md` | `zcode` | `3012` 版本号与身份块同代不变式、`405` 与 `a_bogus`/captcha、按模型分桶（取号传空防死锁）、`marketing/touch` 版本抬升与 `pendingPlans` 防提前派发 |
