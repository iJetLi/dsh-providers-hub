# DevEco Code（`deveco`）接入实测笔记

> 首次接入：2026-12-12。产品：华为 **DevEco Code**（HarmonyOS 场景终端 AI Agent，官方口径「基于 OpenCode 扩展」），
> 内置模型通道的宿主是 DevEco Studio 的账号体系（`cn.devecostudio.huawei.com`），与
> 华为云 **CodeArts Agent**（`codearts.huaweicloud.com` + `snap-access`，本仓库 `codearts` 渠道）
> **是两套账号、两套鉴权、两套端点**。本文所有结论均标【实测】（本机真机，2026-12-12）/【代码】/【文档】。

## 1. 协议事实（真机实测）

| 用途 | 端点 | 鉴权 |
|---|---|---|
| 登录页 | `GET /console/DevEcoIDE/apply?port=<本地回调端口>&appid=1008&code=<32 位 hex nonce>` | 浏览器（中国站华为账号） |
| 本地回调 | `GET|POST http://localhost:<port>/callback?code&tempToken&siteId&quit` | 无（本机回环） |
| tempToken → JWT | `GET /authrouter/auth/api/temptoken/check?tempToken&site=CN&version=1.0.0&appid=1008` | 无（返回**裸 JWT 文本**） |
| JWT → userInfo | `GET /authrouter/auth/api/jwToken/check`，头 `refresh: false` + `jwtToken` | 同上 |
| 续期 | 同上，头 `refresh: true` + `jwtToken` | 同上 |
| 模型目录 | `GET /codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.<ver>` | `Authorization: Bearer <access>` |
| 流式对话 | `POST /sse/codeGenie/maas/v2/chat/completions` | Bearer + `Chat-Id` + `Session-Id` + `x-deveco-*` |
| 非流式对话 | `POST /sse/codeGenie/maas/v2/no-stream/chat/completions` | 同上 |

- 推理头全集（缺 `Chat-Id` 会被拒：`BadRequest` + `param.originalMessage:"SSE request missing header:Chat-Id"`）：
  `authorization` / `content-type` / `Chat-Id` / `Session-Id` / `x-deveco-client: cli` /
  `x-deveco-project: global` / `x-deveco-request` / `x-deveco-session` / `User-Agent: deveco/0.2.0` /
  `lang: en` / `Accept: */*`。
- 上游 SSE **不是标准 OpenAI**：每帧前有 `id: N` 行、**每帧都带 `usage`**（只取最后一帧，别累加）、
  `delta.content` 首帧常先给空串、终止帧 `data: [DONE]`、限流场景会夹**空 `data:` 帧**。
  ⚠️ 实测**不带** `stream_options.include_usage` 时每帧**仍然带** `usage` ⇒ 发它只为与官方
  CLI 同形，消费侧不得依赖它。
- 响应 `model` 是**内部名回显**（`DeepSeek_4_1_Flash_1017_w8a8_clone-1.0.0`、`GLM_5_3_w8a8c8-1.0.0`），
  ≠ 请求 id ⇒ 只能做「是否已知内部名」的黑名单式检测，**不能** `===` 比较。

## 2. 登录与凭据

- 登录是**浏览器 OAuth + 本机回调**，不是设备码、也没有粘贴 Key 的途径。
  `code` 是本地生成的 nonce，回调里必须逐字相等（不等要**继续等**，不是失败）；
  `siteId` 必须是 `"1"`（中国站），`quit` 非空或 `access_denied` 视为用户取消。
- 拿到 `tempToken` 后两步换证：`temptoken/check` 回**裸 JWT 文本**（不是 JSON），
  `jwToken/check` 回 `{status, userInfo{accessToken, refreshToken, userId, name, realName}}`。
- **`refreshToken` 实测恒为空串**：续期只靠 JWT，不靠 refresh token。
- access 约 **30 分钟**、JWT 约 **30 天** ⇒ 续期用 JWT 换新 access，JWT 自己也过期才需要重登。
- **续期不撤销旧 access**【实测】：同一 JWT 连刷两次（含并发两次）拿到**两个不同的** access，
  且「两次新 + 一次旧」三个 access **同时都可用**（目录与极小对话全 200）⇒ 多进程并发续期
  不会互相踢掉，按仓库惯例做的 per-ref 单飞只是为了控节奏，不是正确性要求。
  ⚠️ 这条决定了「同一个 `user_id` 的第二个账号要合并回既有卡片」是安全的：新 access 落进
  同一张卡不会让旧 access 失效，不需要为「续期后身份变了」另开账号。
- 凭据结构（`DevecoCredential`）里 `access_token` **既是被续期的材料、又是账号池的匹配键**；
  `expires_at` 存**毫秒**，归一化只在「换证 / 续期返回处」做一次。
- **实名不是硬门（实测）**：本机账号 `realName=false`，目录 / 流式 / 非流式全部 200，图片也通。
  官方 CLI 有实名校验，但服务端当前不拦 ⇒ 本渠道把它当**提示性状态**（落进凭据、UI 可提示），
  **不做硬拦**，避免把可用账号判死。
- **浏览器由宿主侧打开，客户端不再 `window.open`**：`startDevecoLogin` 在本地回调 server
  `listen` 成功后自己调 `openDevecoBrowser`（Windows 走 `rundll32 url.dll,FileProtocolHandler`），
  `account.create` 返回时窗口已开 ⇒ 客户端若再开一次，用户会同时看到两个登录页。
  ⚠️ **面板关闭「自动打开浏览器」时必须把 `loginUrl` 交给用户**：宿主的 `openDevecoBrowser`
  遇到这道闸门只把地址写进宿主日志、不开窗；而本渠道是唯一「有真实授权地址、却又只靠
  宿主开窗」的（qurwork 等没有地址可给）⇒ 客户端若把 `loginUrl` 丢掉，用户在面板上
  **没有任何办法**完成登录。故客户端在该开关闭时复用通用的「手动登录链接」兜底
  （自动复制到剪贴板 + 面板里显示可点击链接）。
- **JWT 形状判据必须逐字符校验**：只数 `.` 的个数会放行「JWT + 不含空白的尾巴」这种
  畸形响应体 ⇒ 带尾巴的坏票被存进凭据、再放进 `jwtToken` 请求头。尾部容许 1–2 个 `=`
  （个别实现的 padding），一律拒绝会把正常登录判成失败。
- **AUTH 兜底续期必须逐账号兜住**：`index.ts` 的 `refresh` 回调逐账号调
  `refreshAccountCredential`，而它对读不到凭据的条目（浏览器登录进行中的占位条目、
  残缺凭据）会直接 reject ⇒ 不逐条 `try/catch` 的话循环在坏条目处中断，排在后面的
  **真实过期账号永远续不到**，用户看到「凭据失效」而长期 JWT 明明可用。
  口径与 `DevecoAuth.refreshAll` 一致（读不到 = 只记日志、继续下一条）。

## 3. 会话与限流（本渠道最关键的实现约束）

- 官方口径：单账号 **50 次请求/分钟**、无月总量上限【文档】。
- 真正会拦人的闸是**「新建上游会话」≈ 5 次/分钟**【实测】：
  连续新建 `Session-Id` 时，第 5 个起返回 **HTTP 200 + SSE error 帧**
  `{"error":{"type":"UserSessionLimitExceeded","code":"403","message":"New session request rate exceeded. ..."}}`
  （`code` 是 `"403"` 但语义是**限流** ⇒ 映射状态必须先判 `type`，否则会被误判成 403）。
- **同一 `Session-Id` 内并发是安全的**【实测】：6 并发全 200（303 ms）、12 连发 12/12 全 200。
- ⇒ **必须做会话复用**：`1 Session-Id : 1 Chat-Id : N x-deveco-request`。
  DSH 一次交互会并发发「主回复 + 标题 + 压缩」三条，每请求新会话会在第一条消息就撞闸，
  表现为「200 但空回复」。
- 会话生命周期：默认 30 分钟 TTL 轮换；新建会话要有互斥 + 最小间隔（12 s），
  账号池换号时会话必须跟着换（`Session-Id` 的闸是**按账号**算的）。
  ⚠️ **现状缺口**（2026-12-15 记录，本次未修）：会话键取 `session:${dshSessionId}` 时
  **不含账号身份** ⇒ 多账号下换号后可能拿 A 号的 `Session-Id` 配 B 号的 token；
  只有 `dshSessionId` 缺失时才按 `account:<user_id>` 分桶（见 §4 末「AUTH 重试的边界」）。
- 撞闸后的冷却约 **40–60 s**【实测】：冷却期内再新建会话仍然得到同一个
  `UserSessionLimitExceeded` 帧。⇒ 本渠道把它冒泡成 `providerRetryAfterMs = 60 s`
  （取上界：宁可比上游多等一会儿，也不要让宿主在 15 秒内重试 5 次全部再撞一次）。
  ⚠️ **换账号救不了这个闸**（闸按账号的新会话数算，但根因是「又新建了会话」）⇒ 不要把它
  登记成账号级限流、也不要靠换号绕过，正确动作是不再新建（会话池已经在做）。
- **上游 ID 的形状复刻官方 CLI**【实测 + 代码】：`Session-Id` = `ses_` + 26 位主体
  （12 位 48 bit 时间戳 hex + 14 位 base62）= 30 字符，时间戳**降序**；`x-deveco-request` =
  `msg_` + 同形主体，时间戳**升序**；`Chat-Id` = 32 位小写 hex。上游对这几个头只校验
  **存在性**（`Chat-Id` 给 8 个字符也能过），但形状不对会被日志/风控当成非官方客户端
  ⇒ 仍按官方形状生成。

## 4. 失败的「类别 → 动作」表（**本渠道不做请求级轮换**）

> ⚠️ **本表 2026-12-15 合并审计（PR #246）按实现整体重写。** 旧表写满了「换号」与
> 「写冷却标记」，而实现里**两者都不存在** —— 照旧表去加轮换的人会直接落进
> AGENTS.md §5.1 记的那格真实事故（2026-10-06：认证类写冷却 ⇒ 上游对全池回 401 时
> 一个请求内把 6 个号各封 24 h，整个 provider 死一天）。

**本渠道不做请求级轮换**：`DevecoAdapter.stream()` 只用 `resolveCredential` 取到的
**那一个**账号凭据跑完，代码里**没有** `tried` 集合、也没有
`getAvailableAccount(exclude)` 循环。这与两件事自洽：

- §3 的结论 —— 真正会拦人的闸是「新建上游会话」，且**换号救不了**
  （闸按账号的新会话数算，根因是「又新建了会话」）；
- `src/provider-registry.ts` 登记 `rateLimit: false` —— 适配器全文**不写**
  `modelRateLimits`（连撞闸冷却也只经 `LlmError.providerRetryAfterMs` 冒泡给宿主），
  故客户端「重测 / 重置」两个按钮点下去是**零请求、零清除**。

⇒ 下表每一行的「换号」「写状态标记」都是**否**；唯一的自动动作是 AUTH 的
**同请求内续期一次**（边界见下方小节）。

| 类别 | 判据（本渠道专属，**按 `classifyDevecoFailureCode` 的判定顺序**） | 抛什么 | 续期并重试？ | 写状态标记？ |
|---|---|---|---|---|
| `rate_limit`（新会话闸） | `error.type === "UserSessionLimitExceeded"` —— **先判 type**：它的 `code` 是字符串 `"403"`，按 code 判会落到 403，进而被当成认证失败/无权限 | `QUOTA_EXCEEDED` + `providerRetryAfterMs = 60 s`（实测冷却 40–60 s，取上界） | 否 | **不写** |
| `auth` | `isDevecoAuthError`：`errorCode:4016` / `code:"401"` / 文案 `invalid accessToken` / `type` 含 `auth` 字样。⚠️ **`403` 本身不算认证失败**（本上游用 `code:"403"` 承载限流与未知模型） | `AUTH` | **是，一次**（见下方「AUTH 重试的边界」） | **不写**（AGENTS.md §5.1：认证类写冷却 = 把网关故障放大成全池不可用） |
| `context_window` | 宿主共享判据 `isContextWindowExceededError`（吃 `type` + `code` + `message` 的拼串） | `CONTEXT_WINDOW_EXCEEDED` | 否 | 不写 |
| `invalid_model` | `error.type === "InvalidModel"` | `INVALID_REQUEST`（模型不在目录白名单时**请求前**就抛，文案带可选列表） | 否 | 不写 |
| `invalid_request` | `error.type === "BadRequest"`（参数 / 多模态不匹配 / 缺头） | `INVALID_REQUEST` | 否 | 不写 |
| `server` | `error.type === "ModelServiceError"` | `SERVER` | 否 | 不写 |
| `rate_limit(429)` | 归一后的状态码恰为 429 —— 只有上游显式给 `code:"429"` 才走到这里（`UserSessionLimitExceeded` 已在第 1 行被截走） | `RATE_LIMIT`；⚠️ **不挂** `providerRetryAfterMs`（2026-12-15 记录，本次刻意未改） | 否 | 不写 |
| `invalid_request(400/422)` | 归一后的状态码恰为 400 / 422（无 `type` 时的兜底） | `INVALID_REQUEST` | 否 | 不写 |
| `server`（兜底） | 其余：`error` 归一不出来、5xx、语义不明（`devecoErrorStatus` 回 502） | `SERVER` | 否 | 不写 |
| `transport` | 见过 `data:` 帧但**没有 `[DONE]`** = 传输中断；读流失败；首帧 60 s / 帧间 300 s 空闲超时 | `TRANSPORT` | 否 | 不写 |
| `empty` | 一个 `data:` 帧都没有（网关直接回了 HTML/JSON），错误里带原文片段 | `SERVER` | 否 | 不写 |

⚠️ **没有 `quota` 这一类**：旧表那一行臆测了一个上游业务类型（`Free…Exception` 形态），
而代码里**零命中**（全仓 grep 无此符号名）—— 那是二手材料里的臆测类型，别照它去加分支。

⚠️ `WaitingInLine` 也**不是**错误类别：它只作为**首帧空闲超时**的依据（60 s，
避免把「排队」误报成超时），没有任何分支按它分类。

⚠️ `ModelServiceError` 的文案会被上游复用：实测**`max_tokens` 超模型 output 上限**时它回的是
`"Built-in model service is currently overloaded"`（看着像服务端故障，其实是**参数超限**）
⇒ 本地必须先按目录 `output` 夹取 `max_tokens`（`clampDevecoMaxTokens`：
`max(地板, min(请求值 ?? 上限, 上限))`）。

两条只在本表体现、别处容易漏的实现约束【实测】：

- **错误帧有两种壳**：标准壳 `{"error":{message,type,code,param:{originalMessage}}}` 与
  **裸对象壳** `{"type":"BadRequest","code":"400","param":{"originalMessage":…}}`（没有 `error` 键）。
  归一化必须两种都认；实现上把裸壳**再包一层 `{error}`** 复用同一条字段提取路径，
  不写第二份 `param.originalMessage` 解析。
- ⚠️ **不要照抄二手实现的夹取公式**：二手 TS 实现写的是 `Math.max(请求值, 128, min(上限, 8192))`，
  这是真缺陷 —— 请求值比上限大时 `Math.max` 会把它抬回去，**反而突破目录上限**；「硬顶 8192」
  也与目录（131072）矛盾。正确形状是「先取小、再抬到地板」：`max(地板, min(请求值 ?? 上限, 上限))`。
- 把 `stream:false` 打到流式端点 ⇒ **200 + 流内** `argument stream is false`（不是 400）⇒
  本适配器恒发 `stream:true`，非流式走另一个路径。

### AUTH 重试的边界（实现事实，别扩宽）

`stream()` 的重试由两个标志同时把住：

```ts
if (code === 'AUTH' && !refreshed && !delivered && this.options.refresh !== undefined) { … }
```

- **只续期一次**（`refreshed`）：第二次 AUTH 直接抛给宿主，不连环续期；
- **只在尚未吐出任何 chunk 时**（`delivered`）：已经流出去的内容不能重放 ——
  重试会造成「同一段回答出现两遍 + 工具调用可能被执行两次」；
- 续期**失败**不吞掉原始 AUTH 错误（只记一条 warn）：用户要看到的是「凭据失效」；
- 重试**重新取号**（`resolveCredential`，池内可用账号优先），**没有** `tried` 集合、
  也不为同一个请求逐个试账号 ⇒ 多账号场景下这一次可能落到另一个号上。
  ⚠️ 与会话键 `session:${dshSessionId}`（不含账号身份）叠在一起，就存在
  「A 号的 `Session-Id` 配 B 号的 token」这一缺口 —— **已知、本次未改**
  （trigger 面窄：只有 AUTH 且尚未出 chunk 才走到这里）。

⚠️ 将来若真要给本渠道加请求级轮换，**认证类仍然绝不能写冷却标记** —— 见 AGENTS.md §5.1。

## 5. 目录与模型白名单

```
GET /codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.0.2.0
→ { code:200, body:{ version, inner_models:[ { protocol, group_name,
      model_configs:[ { model_id, context_window, output, thinking_mode,
                        tool_call_mode, tool_choice, input_modalities,
                        reasoning_effort } ],
      task_default_model_map:{ blacklist, small_model, ui_verification } } ] } }
```

- `localVersion` **恒 `0`**（用当前版本号会被当成重复请求返回空增量）；
  `pluginVersion` 完全不敏感（`CLI.0.2.0` / `CLI.0.0.0` / `CLI.` 同结果）【实测】。
- **暴露列表 = 全部 `model_configs` − `task_default_model_map.blacklist`（逗号分隔）**。
  2026-12-12 本机实测目录：3 个模型，blacklist 命中 `Qwen3_5_397B_A17B_w8a8_single`
  ⇒ 暴露 **2 个**：`DeepSeek-V4.1-Flash-1017`（ctx 1048576 / out 131072）
  与 `GLM-5.3`（ctx 170000 / out 32000）。
- ⚠️ **目录会变**（二手材料里还是 `GLM-5.1 / GLM-5.3 / Qwen3_VL_235B`）⇒ 兜底表只作冷启动占位，
  运行期一律以远端目录为准，且兜底表每一条都必须声明**正整数窗口**（guard：
  `deveco-adapter.spec.ts`）。
- `thinking_mode` 为 `on` / `configurable` 的模型才提供思考档位；`reasoning_effort` 在目录里是
  **JSON 字符串**（`{"level":["low","high","max"],"default":"high"}`），也可能是纯数组。
- 未知模型**不再静默回落**【实测】：`InvalidModel` 报错（早期材料说会回落成
  `deepseek-v4-flash`，那是旧行为）。白名单仍要做 —— 它是「别让用户选到目录里没有的模型」的 UX 保证。
- **工具调用是 OpenAI function tool 形态**【实测】：`tools` + `tool_choice:"auto"` 正常出
  `finish_reason:"tool_calls"`，`delta.tool_calls[{index,id,type,function:{name,arguments}}]`
  增量拼接后参数是合法 JSON。
  ⚠️ **`tool_choice` 只接受字符串枚举** `none|auto|required`：**对象形态直接 HTTP 400**
  （Java 反序列化错：`ToolChoiceMode from Object value`）⇒ 一律归一成字符串再发。
  ⚠️ `temperature` / `top_p` / `stop` / `seed` **从未实测**，而上游是严格 Java 反序列化
  ⇒ 未验证的字段一律不发，避免「每个请求都 400」这一整类故障。

## 6. 思考与图片

- 传 `thinking:{type:"enabled"}` ⇒ 思考进 `delta.reasoning_content`、`content` 只出正文、**流里没有 `</think>`**【实测】。
- **不传** `thinking` ⇒ GLM-5.3 把内心推理裸写进 `content`（常见形态是**只有闭合 `</think>`**，
  也见过完全无标签的纯推理）⇒ 必须做「无标签整段按正文、有 `</think>` 就切分」的保命剥离。
- `reasoning_effort` 合法枚举实测是 **`none | minimal | low | medium | high | xhigh | max`**；
  传 `"off"` 得到的是 **HTTP 200 + 流内 `BadRequest`**（`param.originalMessage` 是
  `literal_error`，列出上面 7 个合法值）⇒ **永不传 `off`**，未知档位**不传该字段**。
  ⚠️ 二手材料把这条记成「403 ModelServiceError」，与实测不符：实测的 **HTTP 状态是 200**，
  错误藏在流内（错误对象里另带一个值为 `"400"` 的 `code` 字段，那是上游的内部校验码，
  不是 HTTP 状态）⇒ 不能靠 HTTP 状态码识别它，只能看流内错误帧。
- 思考吃预算：`max_tokens` 极小时会出现 `finish:"length" + content 空 + reasoning 非空`【实测】⇒
  适配器要单独识别并给可读错误。
- 图片：`DeepSeek-V4.1-Flash-1017` **能收图**（data URL，`prompt_tokens` 由 9 → 199）【实测】；
  `GLM-5.3` 带图 ⇒ HTTP 200 + `BadRequest` + `originalMessage:"GLM_5_3_… is not a multimodal model"`【实测】。
  ⇒ 按**逐模型**声明模态，非视觉模型带图在前置拦截里报 `UNSUPPORTED_CONTENT`，**别透传**。

## 7. 用量 / 积分查询（公开文档与源码证据）

- **修订此前结论**：旧版「未发现积分、余额端点」已过时。DevEco Code 第一方公开仓库的提交 `022f71a`（提交说明：`feat(deveco): replace the token quota with the credit balance`）明确记录：`/usage` 请求 `POST /codeGenie/credit/query` 并显示单条积分余额；当接口返回 `CreditDisabled`（409）、未部署（404/501）或网关边缘拒绝（401 + 124002）时回退到旧 token quota 页面。见[第一方变更记录](https://gitcode.com/openharmony-sig/deveco-code/commit/022f71a0ef9bc4b5444590602e81e29dfc709f5a?ref=develop)及其[GitCode API 提交元数据](https://gitcode.com/api/v5/repos/openharmony-sig/deveco-code/commits/022f71a0ef9bc4b5444590602e81e29dfc709f5a)。
- 官方 DevEco Code 模型配置文档描述了登录、模型配置及每账号默认 50 次/分钟的限流，但未公开记载上述查询接口或其响应 schema：[DevEco Code 配置 Models](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-deveco-code-model/)。因此结论应表述为「第一方客户端源码实现了内部用量查询」，**不能**称为有公开、受支持的 Huawei account quota API。
- 可交叉核对的实现细节来自非官方适配器：其 README 明确说明这是从 DevEco Code 0.2.6 MIT 源码读取端点、只用 fake server 测试且尚未用真实华为账号验证；该适配器将积分查询写为 `POST /codeGenie/credit/query`，未启用积分时查 `/sse/codeGenie/queryUsageQuota` 的 `userHourly` / `userWeekly` / `userMonthly` 窗口：[适配器 README](https://github.com/magpie-community/plugins/tree/main/packages/deveco)、[适配器实现](https://github.com/magpie-community/plugins/blob/main/packages/deveco/index.mjs)。此处只作为源码阅读线索，不视为华为服务端契约的独立验证。
- **响应 schema 未从第一方公开文档确认**：社区适配器按 `data.availableCredit`、`data.totalUsedCredit`、`data.totalGrantedCredit` 读取积分，quota 走 `data.userHourly/userWeekly/userMonthly` 与 `nextResetTime`；这些字段目前只能标为二手实现所读取的字段，不能保证稳定或对外兼容。
- 本仓库本机 2026-12-12 的探测范围只覆盖登录、目录和推理，并未探测用量查询端点；当前集成测试只用 fake fetch 验证查询与解析，不发真实华为账号请求。余额查询已接入，但 endpoint/schema 仍须标为第一方客户端内部实现及二手字段推断，而非公开稳定 API。
- **token 配额回退（2026-12-13 实测驱动，2026-12-14 修正两处）**：本机真实账号打 `/codeGenie/credit/query` 收到 `HTTP 401 + "用户修改的审核状态非法"`。按第一方客户端的回退条件（409 / 404 / 501 / 401 含 124002；401 无业务码时也回退；`HTTP 200 + code: 409` 的信封形态同样回退），`deveco-credits.ts` 会改查 `POST /sse/codeGenie/queryUsageQuota`。⚠️ 两处实测修正：① 配额端点在 `/sse/` 网关下，**必带 `Chat-Id` 头**（32 位 hex）—— 首版没带，网关回 `HTTP 400`，错误正文藏在 `param.originalMessage`（"SSE request missing header:Chat-Id"）而不是顶层 `message`，这就是「配额查询也失败（HTTP 400）」那次报障的根因；② 真实 schema 不是社区 README 简写的窗口级标量，而是 `data.userHourly/userWeekly/userMonthly` 各为 `{ enabled, usage: Record<model, { used, total }>, nextResetTime? }` —— **逐模型**给出 used/total，窗口级数值须对 usage 求和；`enabled: false` 的窗口整体跳过；`nextResetTime` 映射为包的 `cycleEndTime`。配额端点也失败时错误原文读 `message` / `param.originalMessage` / `error.msg` 三种形态，保留两段 HTTP 状态，不伪造 0。

## 7.1 聚合临期折算（2026-12-19 **已接入**，PR #266）

- **口径**：与 modelscope / autoclaw / marvis **同格** —— 折算原语 `devecoExpiry`
  走共享 `sharedPackageExpiry`：**无逐包到期时间 ⇒ 有余额即 `NEVER`（可路由、
  排最后但有资格被选中）、烧光即 `UNUSABLE`（剔除）**，查不到余额（null / 抛错）
  同样记 `UNUSABLE`（不把「不知道」当「可用」；`AbortError` 原样逃逸，不被吞成
  `UNUSABLE`）。
- **为什么不是「未接入」**：本渠道**有**余额端点（`/codeGenie/credit/query`，
  失败回退 `/sse/codeGenie/queryUsageQuota`），缺的只是**逐包临期档的数据源** ——
  积分端点只回三个聚合标量（`availableCredit` / `totalUsedCredit` /
  `totalGrantedCredit`），配额回退只有**窗口级** `nextResetTime`（映射为包的
  `cycleEndTime`）。窗口级重置时刻**不是**逐包扣费截止，拿它当临期会把长期积分
  误判成「马上作废」（有单测钉住：`cycleEndTime` 无论即将到来还是已过，折算恒
  `NEVER`）。
- **已知代价（用户已知并接受）**：积分烧光时**不会被提前剔出轮换**（上游既不下发
  逐包到期、也没有别的额度端点）⇒ 耗尽后仍可能被选中、失败一次再换号。
  ⚠️ **不许**用「猜一个每日 / 窗口级重置时刻」消除它（本仓红线「绝不编造数字」）。
- **三处同改**（漏一处即**静默**失效：用户报障「有额度却进不了候选池」且零日志）：
  `aggregate-expiry.ts` 的 `WIRED_EXPIRY_PROVIDERS` + `provider-expiry.ts` 的
  `createProviderExpiry()` 条目 + 客户端 `AGG_WIRED_CHANNEL_IDS`（集合相等有 spec 守着）。
  ⚠️ **不要**把它加回 `expiry-runtime-parity.spec.ts` 的 `NOT_EXPIRY_WIRED`
  豁免表 —— 清单与豁免表重叠 = 豁免是假的。

## 8. 暂不接入

- **图片生成 / 语音**：产物目录里没有这类模型，不做。
- **国际站**：登录页只接受 `siteId=1`（中国站），没有第二套站点 ⇒ 不做「同族两站」。
