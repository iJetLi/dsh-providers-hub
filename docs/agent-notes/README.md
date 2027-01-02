# `docs/agent-notes/` 事故史与实测约束速查索引

本文件汇总 `docs/agent-notes/` 下全部 **31 份**专题笔记的高密度事故记录、实测数字、Issue/PR 编号与不可违背的工程约束（自原 `AGENTS.md` 首屏索引区无损归档，并补全此前历史截断句及缺失条目）。

> **使用规则**：改动某 provider 或跨渠道模块前，先在 `AGENTS.md` 第 7 章定位对应文件，再精读完整原始笔记。这里的每一条都是线上踩坑或对抗审计的实证。

## 目录

- [一、通用架构、UI、网关与专题笔记（9 份）](#一通用架构ui网关与专题笔记9-份)
- [二、各 Provider 专属协议与事故笔记（22 份）](#二各-provider-专属协议与事故笔记22-份)

---

## 一、通用架构、UI、网关与专题笔记（9 份）

### `docs/agent-notes/client-ui.md`（28 节）

- **`notice` 类状态必须是对象形状
- 接线层守卫只能靠行为级**（2026-10-22 白屏 + 2026-10-25 审计：三条源码文本断言各有一个真实旁路 —— 三元字面量 / `['length']` / `if (false)` 包归一化，三者同时注入时 41 条相关用例**全绿**而代码**确实抛** `TypeError`；注意：那个「`jet-hub.js` 根本 import 不了」的前提**是错的**，被仓库自己的 `jet-hub-tdz.spec.ts:99` 证伪 ⇒ 真守卫是 `tests/unit/jet-hub-panel-wiring.spec.ts`（真渲染 + 真调用 `useCallback` 回调）；注意：宿主 `SlotErrorBoundary` **从 `0.1.0-rc.8` 起就有** ⇒「插件内没有边界 ⇒ 整页清空」**归因不成立**，插件边界的价值是可读文案 + **可恢复**（宿主 abdicate 对非 chain 槽永久、失败记录只在插件重载时清除）；注意：「不必重启」**成立**（关掉设置再打开即恢复，宿主 `open && <SettingsPanel>`），真缺陷是**恢复路径不可发现**）
- **包名 = 插件身份** —— `package.json.name` / `cordis.patch.yml` 加载行 `name:` / `build.mjs` 产物注册 id / `jet-hub-styles.js` 的 `PLUGIN_ID` **四处必须逐字相同**，漏一处启动即 `N entry did not activate` 并被自动禁用（Issue IKLUME；含「闸门必须写在 build.mjs 里，`pnpm add git+…` 不跑 vitest」「判据必须打在行为上，源码正则有假红假绿」「第三条腿在用户 profile 的 `dependencies` + `dsh.profile.bundles`，失败全静默」）
- **注意**：注入的 `<style>` **必须署名 `data-plugin`**，否则被别的插件认领后连带删除（Issue IKK764）
- **源码文本断言的共同弱点：`if (false)` 短路禁用**（2026-10-16 对抗审计实测 5 条全绿：`setData` / `commitOrder` / `onSortByExpiry` / `onDragEnd` / 指纹 —— 字面量在死分支里照样存在）⇒ 修法是「常量假条件检测 + 缩进级无条件调用检测」，且**两条过程教训**：①判据没抓住先怀疑判据本身（我的启发式找到了**相邻**语句的 `if`）②**变异「全绿」可能是变异根本没注入**（CRLF 上 `replace` 静默不生效 ⇒ 必须打印实际片段确认，锚点未命中要报 `PATCH-NOT-APPLIED` 而非「无牙」）
- **注意**：一键签到的汇总**必须按单位分列**，不得跨单位求和（2026-10-04）
- **注意**：「通用面板」里的按钮与弹窗**必须按 provider 分支**（Issue IKJLK3）
- 账号池与多账号（含模型饱和 14003 不许换号）
- 模型黑名单（Jet Hub「显示列表」开关）
- **判「某个 id 在不在目录里」时两个目录来源（`listModels` / `listAllModels`）必须取并集**（Issue IKJW33：只用任一个都被实测证伪 —— 冷缓存下 `listAllModels` 是编译期兜底**子集**（cline 实测 3/460）⇒ 误报；而 `opencode` 的 `listAllModels` 恒兜底表 + `listModels` 匿名身份只给免费模型 ⇒ 反向误报 13/13；另含「黑名单必须在 `await` 之后读」与「源码级断言必须锚定片段、并列断言必须用计数」两条测试教训）
- **「关闭全部/关闭供应商」写黑名单前必须取同一份并集，且「远端读到但为空」也要判**（同一个 `fullCatalogIds` 缺陷的另一入口：远端 `[]` + 兜底表 1 条 ⇒ 只关那 1 条却返回成功 ⇒ 供应商**显示已关闭而模型仍可选**；判据**已按端点分道**（2026-08 修订，别再统一成 `complete`）：`provider.setEnabled` 判 `remoteError`（读到但为空要照常关闭，否则无账号供应商永远关不掉）、`model.setAllDisabled` 判 `complete` 但**并集已全在黑名单时幂等成功**（「全部已关闭」会让 `listModels` 被过滤成 `[]`、与「无账号」同形，不幂等就会误报「没有可关闭的模型」），`account.test` 是刻意例外「尽力而为」不得改拒绝）
- 目录门控：没有已登录账号就隐藏整个 provider
- **额度错误的码不得被客户端替换**（Issue IKJVCW：harness 常量 `QUOTA_EXCEEDED_CODE` 的字面值就是 `'QUOTA'`，客户端会丢掉 message 换成「当前请求的额度已用尽」；额度须用字面量 `'QUOTA_EXCEEDED'`，四处产出点缺一不可，含 `httpErrorCode` 的 401/403 短路；**不要给 codearts 加「地域封锁」判据** —— 141 个真实会话零命中，那套 marker 是从 cline 照搬的，已撤回）
- **`AUTH` 码会连 message 一起吞掉，这不是孤例而是复发形态**（Issue IKLBSH：opencode 的 `FreeTierError` 曾抛 `AUTH` ⇒ 用户只看到「API 密钥无效」而「根因是 session id 形状」这句**唯一指路文案**连同报文一起消失；**真实报文取证**于会话 `session-d7c80d34`。凡「文案本身就是出路」的错误（形状门禁 / 账号级拦截 / 需要用户做非登录动作的）码一律避开 `AUTH` / `QUOTA` / `ACCOUNT_QUOTA`，判据可复用 `dead-model-store` 的 `IGNORED_CODES`）
- **`errorDetail` 要认 `detail` 字段，但展示出口与分类出口必须分开**（IKLBSH A1 + 真实净回归，两轮审计独立确证：本仓库 6 份同义 `errorDetail` ⇒ 该腿只留一份实现 `openai-compat.ts` 的 `detailFieldText`；**但** `httpErrorCode` 拿它的**产物**跑 `isQuotaExceededError` ⇒ 无条件加 detail 腿会**翻转错误码**（detail 含 `out of credits` 时 `INVALID_REQUEST` → `QUOTA_EXCEEDED`；含超限措辞时 → `CONTEXT_WINDOW_EXCEEDED` 并**触发溢出压缩**）⇒ 两条出口 `errorDetail`（展示，含 detail）／`errorDetailForClassify`（分类，不含），分类点只有 `llm-adapter.ts` 两处；注意：证据强度如实标注：868 会话真实失败面零命中，旁证「harness 也产出该字段」**已被审计证伪** ⇒ 「结构上可达、零实测」）
- **页头按钮搬进侧边栏 + 「设置」弹窗 + 供应商开关（GitHub PR #52，2026-11-09 三域审计）**：① **PR 声称的「只写关闭意图、黑名单不动」是假的** —— `src/` 一行未改，`provider.setEnabled(false)` 仍把整个目录灌进黑名单（`writeModelsWithProviderClosed` 逐条 `perProvider[id]=true`），`(true)` 仍 `delete next[provider]` **整家清空**（探针 `expected {} to deeply equal { 'glm-5.3': true }`），而同一交互 `title` 写「黑名单保持不动」、confirm 写「将关闭它的 N 个模型」自相矛盾
- ② **删「第二个更新点」时把守卫一起删了** —— `providerStatusSeqRef` 仍承重（1 个 `++` + 2 个 `!==`）但 AST 闸门整段删除，变异实测「`++` 不递增 / 删失败分支比较」**12526 条全绿** ⇒ 正确做法是把计数 2 改成 1
- ③ **`disabled` 会把原生 tooltip 一起关掉** —— 原因只挂 `title`，Chromium 对 disabled 控件不显示 ⇒ 用户与 AT 都读不到「为什么点不动」，改 `aria-disabled` + onClick 早退（属性不是拦截，必须行为级守）
- ④ **循环指认** —— `model-center-panel.spec.ts` 写「行为守卫在 `provider-toggle.spec.ts`」，后者全是源码文本 ⇒ 变异（`onClick` 体包 `if (false)`）**148 全绿**
- ⑤ **`provider.status` 失败不许置 null**（一次瞬态失败让 29 个开关全灰、恢复入口没写进提示）
- ⑥ **死 import 让运行态圆点静默消失**（`gatewayButtonLabel` 引入了却不用，`openai-gateway-panel.spec.ts` 仍测那个纯函数 ⇒ 测试全绿）
- ⑦**react 替身的 `useRef` 只写 `cur` 不写 `current`** ⇒ `useRef(0)` 后 `++ref.current` = NaN ⇒ `NaN !== NaN` 恒真 ⇒ 任何「按序号丢弃过期响应」的闸门在该替身下**永远丢弃、state 恒 null**（这正是序号闸门没行为级用例的根因；替身少一个字段 ⇒ 整条分支静默失效）
- ⑧**二审补的三条行为级守卫**（AST 计数只挡「整段删掉」，挡不住「留着但失效」）：`if (false && …)` / 删 `return` 留空 `if` 体 / 把 `++` 搬到隔壁函数 ⇒ 三个计数全不变、34 条全绿 ⇒ 必须成对（AST 挡删除、行为级挡失效）
- 且 **`slice(at, at+4000)` 会越界**（函数体仅 900 余字符，窗口盖到隔壁 `commitProviderOrder`）⇒ 用 AST 取 `initializer` 精确范围
- **变异红在「超时」上 ≠ 红在「被测腿」上**（防双写用例只放行一个 resolver ⇒ 去重腿一删就超时，红因不是断言）⇒ 所有挂起的 resolver 收进数组一次放行
- …
- ★ 2026-11-23：登录授权页「自动打开浏览器」开关 —— **两条腿**（客户端 `window.open` + 宿主 `openBrowser` / 无痕窗 / Raccoon 授权页）少一条就静默失效
- 缺键方向必须是「开」
- CDP 渠道（豆包/百智云/超级麦吉/MonkeyCode/Marvis）刻意不受开关影响
- 同批把设置弹窗抬到 840/940 并参考「档次窗口」加实边框 + 内描边（分区间距保持 8/10，`overflow-y` 兜底不许删）

### `docs/agent-notes/protocol-wire.md`（19 节）

- **注意**：RPC 的 `catch` **不得**把失败包成 `ok:true`（Issue IKJOZA）
- **网关监听地址**：容器/端口映射下默认 `127.0.0.1` 使映射**永不可达**（Issue IKL7UN），修法是 `DSH_OPENAI_GATEWAY_HOST` 可配 + **拒绝通配地址**
- **注意**：通配判据**绝不能交给 `new URL()` 规范化**（初版如此、注释自称「无假阴性」，被两轮独立审计实测证伪：`::%eth0` / `::\u200b` / `[::]:8326` 等 14 条 fail-open），而**修法本身也被后两轮各证伪过一次** —— 不可见字符**必须按 Unicode 类别**（`\p{Cf}\p{Cc}\p{Cs}\p{Mn}\p{Me}\p{Zs}\p{Zl}\p{Zp}`）**+ NFKC**，**枚举码点必漏**（`Cf` 有 160+ 个，且 `\u034f` CGJ 是 `Mn` 不是 `Cf`；实测 25 条可绕）
- **注意**：更关键的是**「认不出来就放行」这条路线本身必须废弃**（fail-closed）—— 内核把 **`U+3002` 表意句号**（`Po`，NFKC 不折）当 `.`，实测 `0。0。0。0` **真绑全部网卡**
- 最终修法是加 `isLegalHostText` 只放行 `[A-Za-z0-9.:%_-]`，**先字符闸门（fail-closed）→ 再通配识别（放行未知）**
- 且**「判据串」与「listen 串」必须分两个函数**（判据剥 zone id、返回值保留 —— 剥了会让 Linux link-local `fe80::1%eth0` 绑不上）
- IPv4 还要兼容 `inet_aton` 紧凑写法（`0`/`0x0`/`00`/`0.0.0.0.` 在 Linux 上都是 `0.0.0.0`）
- 且**必须同步改四处把 127.0.0.1 当常量的 UI/日志文案**（客户端回环判据必须**复用宿主侧实现**，自己写正则会立刻漂移成假阳性）
- **注意**：网关请求体超限**必须是 413、不能是断连**（Issue IKKUBJ：销毁 socket 让 413 发不出去 ⇒ 客户端只看到连接重置、会话永久不可用；上限还须与自家图片声明自洽、`keepAliveTimeout` 必须显式设置）
- **注意**：图片必须按像素预算发**请求版本**，不能恒发原图（Issue !IKITT9）
- **注意**：该节的两条**已实测边界**（Issue IKKX0T）：**报文里的 `100001` 是常量哨兵 = `limit+1`，与张数无关**（12/15/20 三档报的都是它）⇒ **不能拿它反推每张 token**（「15 张估算 99,579、差 0.4%」那条是**巧合式吻合**，已删除）
- 且 **`617 px/token` 只在小图上成立**（1721×997 → 601~618；2560×1600 → 410~492 px/token，面积涨 2.39× 而 token 涨 3.25×）⇒ `DEFAULT_IMAGE_PIXEL_BUDGET` 的「约 96 张」是**乐观端**（悲观端约 64 张），引用余量必须带区间
- buddy 边界应读作**区间 `(8,15]`** 而非「= 15」
- 单次输出上限（`maxOutputTokens`）必须下发，不能只用来过滤
- **注意**：持久化：DSH 0.1.7 移除 `settings.register()` 之后（Issue IKI7WT）
- **注意**：「锁定永久积分」三家**共用一张表与一个端点**，但判据必须各算
- **`login.poll` 的失败终态**（Issue IKLI7J，真实报障）：`done:true` **只在成功时下发** ⇒ 其余 provider 失败后删占位条目，与「用户还没授权完」**同形**，而 OfficeAce 唯一那句 `{done:false, error}` 又被前端 `if (!pollRes?.done) return;` 丢掉 ⇒ **任何 provider 的登录失败都只剩静默转圈 5 分钟**（5 分钟是**客户端自己的**轮询上限、不是服务端超时；云侧其实已用 `200 + subscription:null` 讲清原因）
- 修法 = 三态契约 `{done:true, success:false, error}` + 十余处后台失败统一走 `failLogin()` 记终态（**读后不删**、TTL **读写两侧都判**、终态查询必须在查账号池**之前**、客户端「先判 `success===false` 再判 `done`」顺序不能反、**不得**把「占位条目在但凭据未写」判成失败）——**两轮独立审计各自打穿了第一版修法**，两处都是**用户数据被销毁**、都已修：① OfficeAce 分支原把「交换/落库/回填」罩在一个 `try` 里 ⇒ 落库后回填抛错、或客户端两拍重叠（`setInterval` 无 in-flight 闸门）都会**删掉刚登好的账号与凭据**（改为**三段式 + 单飞表**）
- ② `failLogin` 把「登录失败」与「登录**成功后的记账失败**」混为一谈 ⇒ 各 provider 的 `pool.updateAccount` 排在凭据落盘之后、落盘失败会抛错 ⇒ 报「登录失败」并删号（改为先判 **`loginCredentialLanded`：凭据在 ⇒ 就是成了**）
- 另记：**删除不可逆 ⇒ 「读不到池」绝不当成「没有」**（`poolEntryOf()` 返回 `'unknown'` 时只记终态不删号），且计数守卫必须**剥注释 + 两类收尾分开计数**（否则一行注释诱饵、或把 `failLogin` 换成 `recordLoginFailure` 都能配平）
- **`reasoning.efforts` 的数组顺序 = 强度序（弱 → 强），不是「默认档排第一」**（Issue IKLIDV）：DSH 把它当**展示顺序**（`dsh-llm` 类型注释 `adapter-preferred display order`）且官方客户端**直接 `map` 不排序** ⇒ 默认档排首位只在**纵向**列表成立，铺成**横向档位轴**就变成「左强右弱」（「开启」贴最左）
- 强度序权威是 `REASONING_EFFORT_RANK`，三处**我们自己构造**的两档已统一为 `关闭 → 开启`（`llm-adapter.ts` 的 `CODEARTS_REASONING_EFFORTS`＝**唯一定义处** —— 同一文件原先写了**两份**同义数组，只改一份会让用户手填模型 id 时档位轴反向；另两处 `raccoon-product.ts`、`minimax-adapter.ts` 的 switchable 追加档）
- **`defaultEffort` 与数组位置是两件事，且不得用 `array[0]` 反推默认档** —— raccoon 那处曾如此，顺序一改就会静默把默认档翻成「关闭」（该分支不可达 ⇒ **恒真断言抓不到**，我第一版就写成同义反复、被反向验证当场证伪；改为入参化纯函数 `raccoonDefaultEffort` 才测得动）
- **Qoder 刻意不重排**：其乱序是上游目录原样（实测 8 个账号键序**完全一致**），重排会让 `verify-qoder-model-meta.mjs` 对账全失效，**排序责任在渲染方**
- **网关是最后一道防线：空名工具调用必须「剔除」而不是 400**（Issue IKLRIK：客户端把 `{name:""}` 的 `function_call` 每轮原样重放 ⇒ /v1/responses 与 /v1/chat/completions 两条入口都硬 400、**整条会话永久报废**，而下游九个适配器的 `resolveToolPairing` 对同一份数据都是「剔除并继续」⇒ 同一仓库两套口径且更严的一套在最外层）
- 判据**可推广**：网关的消费者是「把历史全部回传」的客户端（Codex / Claude 系）**没法自愈** ⇒ 凡「下游会剔除」的坏数据网关不得比下游更严
- 修法四条缺一不可（入站两端口径共用 `hasUsableToolName` 且**只放宽 name 这一格**、`id`/`arguments` 缺失仍 400；**两处都要预扫并剔除配对的工具结果**否则留孤儿；出站三处 `name` 覆盖加非空守卫——空串**不是** `undefined`；**名字始终不可用的 `function_call` 一个事件都不发**，`added` 发了就改不了 `name`）
- **注意**：响应向**帧类型与已开项 kind 不符**时旧代码会用**该既有项的 id** 发事件（实测三方向：A `reasoning`+`tool-call-delta` 用 `rs_…` id 发增量=**本次报废会话的起点**、B `function_call`+`text-delta` 正文**静默丢失**，两者**有牙**；C `block-end` 撞已开项**无牙**——`closeItem`/`outputItemJson` 仍按 `item.kind` 输出、`output` 逐字节相同 ⇒ **刻意不写用例**，保留只为「流式与非流式同口径」）
- **`closeItem` 判据必须读「名字现在是否可用」，不能读「曾经发过 added（`announced`）」**——`block-end` 才是名字的**权威来源**（适配器在收尾循环补发），以 `announced` 为判据会把「名字与参数都齐全」的真实调用**整条丢弃**（比改前更糟，我第一版就写错了）
- **两条由独立审计打穿的真回归**（都在本修法内、且**全量测试全绿** ⇒ 只有盯不变式的审计才抓得到）：① **非流式 `output[]` 顺序被翻转**（`output_index` 语义＝**开项顺序**，而各适配器收尾顺序**相反**；我让流式在「名字可用」占号、非流式在「收尾」占号 ⇒ 三工具收尾逆序实测 `["cC","cB","cA"]` vs 流式 `["cA","cB","cC"]`；修法＝两条路径共用**同一时刻**的幂等 `assignOutputIndex`；注意：原有用例锁不住——「顺序正确的单工具」是**恒真**的，判据必须写成「两条路径给出相同顺序」且输入含**并行工具+收尾逆序**）
- ② **坏块会话产出「空 assistant 消息」把 400 挪到上游**（剔除坏调用后该 assistant 留成空 content、成为 wire 开头发言且无 user ⇒ `model_param_invalid`；修法＝`tool_calls` 全剔光**且**正文为空时整条剔除，**正文非空者必须保留**——那是模型真实发言）
- **方法论**：变异验证有一处**实测无牙**（非流式新建时急躁占号——该变异态与修复态**逐字节相同**）⇒ **无牙要如实登记，绝不为它编恒真用例**
- 且用跨模块副本做变异时 `instanceof` 断言会因**类身份不同**而**假红** ⇒「用例变红」**不自动等于**红因是被测变异
- **注意**：另：本守卫与权威实现 `BlockAssembler` **语义有分歧**（它对异类 `block-end` 是**采纳**、我是**忽略**，实测两方向各丢一个完整工具调用）——**已核实**且**有意保留**（采纳在流式**不可行**：`added` 已发就改不了类型，非流式单独采纳会让两路径分叉），代价已如实登记…

### `docs/agent-notes/misc.md`（11 节）

- **注意**：两条通用判据：一文件两套同义判据 / `String(undefined)`（PR !62）
- **注意**：包装适配器时必须包 `prepareCall`，不是 `stream`（PR !66）
- 项目概述（十个 provider 的协议源流与差异总览）
- 客户端**不得**注册 `settings.models.provider-card` 槽（Issue IKJLHQ）
- dsh peer 范围必须**枚举并集**，不能用 `^0.1.2-rc.1` 或 `<0.3.0-0`（Issue IKIZ36）
- LobsterAI 模型列表（三个易踩的坑）
- …

### `docs/agent-notes/dev-tasks.md`

- 「常见开发任务」的**调试与协议排障**细节（主文件只留导航表）

### `docs/agent-notes/backup.md`（7 节）

- **账号备份**：三种「只加不覆盖」的语义边界（选账号导出 / 合并导入 / 第三方转换）
- 裁剪必须在**发请求之前**且要裁三处
- 合并导入的判重是**三层**（第 2 层身份字段是关键，含 `IDENTITY_FIELDS` 候选表）
- `AccountPool.mergeAccounts` 只调 `writeAccounts`
- 与「永久积分锁定表」的交叉点
- 与 `pruneAccountsWithForeignDomain` 的交叉点（残余风险）
- 测试与反向验证表

### `docs/agent-notes/promo-badge-issue-101.md`（20 节）

- **TRAE 是第三条腿，也是唯一「上游不给文案」的一家（2026-11-17 真机：`activity_discount` 里只有数字，32/51 行带 `off_peak` 而 `current` 恒为 `none` ⇒ 本仓此前整个分支没被读过）**：徽标措辞只能是插件文案（只在整十时换算「x 折」，绝不补小数）、`weekdays` 是判定核心新增的唯一形状（边界搜索上界因此从 4 天放宽到 8 天，M2 有牙）、`time_zone` 缺席是**主路径**（26/32）⇒ 兜底必须与价格腿同值、member/subsidy 刻意不产候选（两条路不叠加，画出来会多打一折）、TRAE 价格腿**仍未接**（已登记）、M9 是**等价变异**（三态闸门在 `toModelInfo` 而非适配器层）
- **上游活动徽标的装配时刻判据**（issue #101 移植，2026-11-17）—— 徽标必须在 **toCatalogEntry 现算**、目录条目只存**未决候选表**，在解析时挑定 = 「夜间折扣第二天早上还挂在行上」
- **注意**：`promos` **必须**出现在 `reconcileWithFallback` 的白名单里（漏一行 ⇒ 解析层全绿、界面上零徽标、全仓零日志），且 `buddy-oauth` 要把它**补到 scoped 条目上**（scoped 不下发活动数组、而 merge 以 scoped 为准）
- **注意**：与参考实现**刻意分叉**的一处：Qoder 窗口外**不画**「还没到点」（宿主徽标没有悬停位），落地是 `standingEligible`
- **注意**：时区兜底必须与**价格腿**同值（Asia/Shanghai，两处都不是 UTC），但「时区非法」那一格两条腿**方向刻意相反**（价格不误杀 / 徽标不夸大），要统一先重跑报障证据
- **上游按客户端身份裁剪这份文档**（实测 App 身份 17 键含两个活动数组、纯 CLI 身份只剩 5 键且**两个数组都没有**）⇒「读不到活动」先问 UA 再问上游
- **注意**：宿主 0.2.2 起有 `LlmModelInfo.badge`（**首轮回复说的「宿主没有徽标 API」已过时**）、`resolveModel` 刻意不带、类型名不能从 dsh-llm 导入（peer 下界没有该字段）
- **注意**：边界播报器三条判据（只排最近一枚 / 超过 2^31-1 **必须分片**否则 Node 立刻触发成广播风暴 / 取不到边界**停表不轮询**）
- 注意：「boot 后改 getter」的反向对照是**假失败**（构造期已武装），要问播报器读到的源
- **注意**：M13/M14 曾**无牙**（替身换掉 getter 走不到真实实现）⇒ 取数点必须有自己的行为用例 + 反向对照
- **注意**：首轮回复那句「grep codebuddy 零命中 ⇒ 本仓没有 codebuddy provider」的**输出对、结论错**（大小写敏感；本家 id 是 `buddy`、展示名 `CodeBuddy (腾讯)`）⇒ 不需要另接一整家，真缺的只是腾讯 6020/6021/6022 的排队判据、本 PR 未做
- **判定路径必须缓存 Intl.DateTimeFormat**（实测构造 119µs/次 ⇒ 460 条一趟 52.7ms，缓存后 1.05ms；上限 16 个时区名、超了现造不入缓存，**绝不**因缓存满而判定失败），这与 cline 那次目录 O(N²) 是同一个形状
- **注意**：冷启动首轮只有 Qoder 兜底表能给边界 ⇒ **必须监听 `llm/adapters-updated` 重排**（变异 M15 有牙）
- **悬停那条腿必须占住宿主的 `conversation.input.model.label` 槽位**（`LlmModelInfo.badge` 只有 `{text, tone}`；实测 `dsh-llm` 里 `hover`/`tooltip`/`title` 各 0 次命中，宿主回落渲染也不带 `title`）—— 占 single 槽的代价与 `plugin-src/client/model-label.js` 的三档回落见 README
- **无头出图闸门**（`tools/model-label-shot.ts` + `tools/measure-model-label.mjs` + `vitest.shot.config.ts`）是新增的**第三条验证腿**：`tools/` 不在 `.gitignore` 的 `scripts/*` 约定内，故随 PR 入库注意： 聚合路由**刻意不接**徽标（虚拟模型的活动归属取决于实际选中账号，画出来会是别人的活动）

### `docs/agent-notes/rate-limit-resume.md`

- **限流中断后「解禁自动继续」（2026-11-20）** —— 「按钮有、到点没动静」的真根因是**解禁时刻只剩一条来源可用，而那一条本仓从不填**：扫本机 209 个会话取证，真实限流失败 **61** 条里带 `providerRetryAfterMs` 的 **0** 条、文案带「将于 … 解禁」的 **57** 条，且 `rate-limit-resume.json` 的 `hooks` 恒 `[]`、会话日志里自有来源的投递 **0** 条 ⇒ 该功能**从未生效过一次**（不是偶发时机问题）
- 三条判据分歧：①只读 `providerRetryAfterMs` ⇒ 恒退 1 小时兜底，而真解禁常是 18 分钟后 ⇒ 用户先自己补「继续」把钩子撤掉
- ②`no-live-agent` 直接放弃而「等一小时」必然跨重启/切会话
- ③把**任何** `user/message` 当人发言，而 `runtime-context`/`dsh-memory`/`skill-catalog`/`agent-instructions`/`tool-jobs` 全以 user/message 落盘（一个会话几百条）。修法：解禁时刻**记录那刻**就按 retry-after → 文案整句锚定 → 号池标记**取最早**算出来
- 会话不在内存**留钩子**（2 分钟重试 + `agent/created` 立刻补发，判「该不该抢跑」读 `unlockAtMs` 不是 `resetAtMs`）
- 只认 `source.kind === 'user'` 才撤
- 续跑消息带自有 `source.kind='rate-limit-resume'`（绝不伪造 user，`.tool-goal` 的授权据此）。五条 RPC 全走模块级单例（**没给 `registerJetHubRpc` 加位置形参**）。守卫 22 条，三条真缺陷回归旧实现都能精确变红

### `docs/agent-notes/provider-abstraction-g3-exceptions.md`

- **注意**：2026-10-08 provider 能力抽象重构（计划 1）**做不到「零行为变化」（G3）的 6 处例外**逐条登记（含基线 `ecbb268` → 现行的**可观测量**与变异验证结论）。**动 provider 抽象层、或核对「重构是否改变了行为」前先读它**：5 处确为行为变更（凭据损坏文案 / `account.refresh` 分派 / `onboarding.claim` 错误码 / `codearts` 未知 id 模态 / `buddy` 消歧集合）、1 处（签到文案）逐字节未变只是搬了位置，**5 处已于 2026-10-08 逐条复核后全部接受**
- **注意**：另一条独立教训：**「登记了一处例外」≠「这处例外有守卫」**，必须逐项变异验证（当时实测出 G3-4 **零守卫**）

### `docs/agent-notes/pr102-manual-acceptance.md`

- **PR #102 手工验收清单（规格 §8.4 的 7 条，关联 issue `IKL7F9` / `IKLQR2`）**：覆盖未接入临期折算渠道在聚合面板中可见但默认不参与、逐条手工放行后真的参与轮换、手工拖拽排序优先级、余额共享缓存命中及跨重启持久化验证
- **工具局限登记**：`scripts/probe-aggregate-candidates.mts` 为离线硬编码目录，不读 `state.json` 白名单，验收须以面板候选行状态与用量徽标实际转发渠道为准

---

## 二、各 Provider 专属协议与事故笔记（22 份）

### `docs/agent-notes/providers-accio.md`（14 节）

- **图片通路已接通（2026-10-14，issue IKLR7V）**：上游原生收图（`parts[].inline_data` 四色全对）⇒ U-D 未验证项关闭
- **但 `multimodal:false` 的模型不报错、而是静默忽略图片**（GLM 5.1 实测据此**幻觉**出答案）⇒ `inputModalities` 的 `false` 必须写 `['text']` 而非省略（省略 = 未知 = 放行 = 幻觉），且适配器 `stream()` 里有**同向**的第二处门禁
- **注意**：`multimodal` 字段可信（15 条可见模型从不缺失、与兜底表 100% 一致）但**「从不缺失」只是快照**
- **注意**：issue 说的「本机 NO_IMAGE 硬标记」**全仓零命中** —— 真实机制是「省略模态 ⇒ 聚合 `capabilityOf` 折算成 `imageCapable:false`」，效果等价
- **Accio（阿里）provider 的三条「与参考实现相反」的实测结论**：**有标准 OAuth 2.0 + PKCE（`client_id='accio-work'`，公开客户端）⇒ 可完全脱离 IDE**（不需要读本机 `credentials.enc`、不需要 DPAPI）
- **推理请求不需要 SecurityGuard 签名**（不带 `pctb-x-*` 同样 200 ⇒ 不需要 `security_guard.node` 与那串阿里 DLL，参考实现把它当必需是过度设计）
- **注意**：但 **token 必须放 body 的 `token` 字段**，放 `Authorization` 头恒**流内 402**（HTTP 仍是 200 ⇒ 不看流内 `error_code` 会误判成「成功但没内容」）。**两个真缺陷**：① **`cmd /c start` 会把授权 URL 在第一个 `&` 处截断**（cmd 把 `&` 当命令分隔符）⇒ 症状极具误导性：登录页误弹「请升级客户端」+ `explorer` 弹出**文件管理器**窗口 + 回调永不到达
- 必须用 `rundll32 url.dll,FileProtocolHandler`
- ② **`expires_at` 秒/毫秒混淆**（上游给**秒**，当毫秒用会判定「永久过期」⇒ 每请求续期 ⇒ 烧掉 refresh_token ⇒ 账号被标死，与 codearts 单向门同型；归一化只在兑换/续期返回处做**一次** + `> 1e12` 防御分支）。**实施阶段真机推翻设计的一条**：**`system_instruction` 必须是字符串，不是 Gemini 的 `{parts:[…]}` 对象** —— 对象形态恒回 **HTTP 200 + 流内 400**（最难看的一种失败），官方 proto 两处都用 `String()` 归一
- **教训可推广：「同族」只共享信封骨架，不共享每个字段的形状，逐字段仍要拿官方 proto 核对**。**接线陷阱（新 provider 通用）**：新注册的 provider **必须**同时进 `src/jet-hub-rpc.ts` 的 `SELF_HEAL_REFRESHABLE_PROVIDERS`（除非设计上无 refresh 端点，那要在 `credits-balance-self-heal.spec.ts` 的显式豁免表写明理由）—— **漏登记则过期账号在积分端点永不自愈**（症状与 issue IKKHL5 逐字相同：积分行报「未登录」而上游只需一次 refresh），且**日志零字**
- 该守卫原本只有正向、反向缺失，**accio 就是这么漏掉的**，现已补反向用例逐键点名。注意： 同理 `src/jet-hub-store.ts` 的 `ACCIO_ACCOUNT_*` 前缀表、`src/aggregate-adapter.ts` 的参与渠道清单、`src/provider-registry.ts` + `provider-runtime.ts` 两张注册表**缺一处都是静默失效**。**`rateLimit: false` 的判据**：该渠道**根本不写 `modelRateLimits`、也不在 `probeById` 里** ⇒「重测 / 重置」点下去**零请求、零清除**（恒惰性），与 loomy/gemini「真会限流但按钮管辖不到」**理由不同**
- **注意**：「省略 = true 以免老用户失去按钮」那条**不适用于全新 provider**（无存量用户，无功能回退可言），将来接上请求级换号 + 冷却时**本行要一起改回 true**。**「刷新每日额度」入口尚未实现**（面板刻意不渲染该按钮）：它本质是重新登录**既有**账号，需宿主侧**新增一条 RPC**（如 `account.relogin`）—— 现有 `account.create` 恒新造 id 与凭据 ref（拿它重登会造**幽灵账号**而原账号额度一点没刷新）、账号 `region` 没下发给客户端、`login.poll` 对已登录账号立刻回 `done: true`（假成功）⇒ 三条障碍
- 在那之前面板只做诚实展示（三类积分桶 + 重置倒计时 + 「删除该账号后重新登录」这条手动路径），文案**不得**写死每日额度数字（上游一调整就自相矛盾）。注意： 一条**方法论**教训：写对照矩阵时**必须检查每个变量是否真的独立** —— 把赋值写在公共路径上会让**所有格子共享它**，「四格都成功」≠「四个变量都被验证」（`sgcookie` 就这么被漏掉一轮，补做的干净对照才证明它也不必需）。另含：登录页 legacy 门禁真源（CDN 上的 `kiIt5C4K.js`，**不在 asar 里**）、积分「没有签到端点但**登录触发**按日发放」（`DAILY_REWARD 200`，24h、不累积）、15 个模型与倍率（0.013~2.8，**倍率必须进 `name`**）、工具调用**分片到达且共享消费者不合并**（须由适配器合并，否则 harness 把同一工具执行 N 次）、**思考关不掉但档位生效**（注意： 2026-10-13 修订：旧结论「四类字段实测全部无效 ⇒ 不声明档位」**已推翻**——旧探针用的是**非法值**且拿**思考字符数**当判据；重测见下）、与 Qoder **同属阿里但协议完全不同**（别照 Qoder 写）
- **但聚合渠道里必须把它当 Qoder 那样处理**（用户 2026-10-13 要求「聚合当中的 qwen3.8-flash 轮换列表里要有」）：accio 的 `modelCode` 是 `1Drift-…` 内部代号，**与 qoder 的 `qfmodel` 完全同因** ⇒ ① `canonical-models.ts` 的 `PRIMARY_CHANNEL` 必须加 `accio: 'name'`（否则它的每个模型各成一个孤立虚拟模型、跨渠道聚合**完全不发生**，症状**静默**：它只是不在候选表里）
- ② 同时需 `CANONICAL_OVERRIDES.accio` 把 `1Drift-F8hS3mK7pL2n` 显式指到 **`qwen3-8-flash`（无连字符）** —— accio 的展示名 `Qwen 3.8 Flash` 有空格 ⇒ name 通道得 `qwen-3-8-flash`（**多一个连字符**），而 loomy/trae/qoder 走 id 通道（id `qwen3.8-flash` 无空格）得 `qwen3-8-flash`，**同一模型被拆成两个键**
- **注意**：补丁**只加确知同模型的**（`Qwen 3.8 Max` 本来就一致、**无需**补丁；`27B`/`A3B`/`Standard`/`Professional`/`Ultimate` 是独立模型，猜着并入 = **请求打到错的模型且无提示**）
- **思考档位**（用户 2026-10-13 要求「用远端真实下发的档位、即使只有一档也要显示」）：**推翻了旧结论**「四类字段全部无效 ⇒ 目录里不声明档位」—— 旧探针用的是**非法值**（`off`/`none`/`minimal`，都不在远端声明的 `low`/`medium`/`high`/`xhigh`/`max` 里）且拿**思考字符数**当判据（同档内波动 186~490，信噪比太低）
- 改用**服务端权威计数 `thoughts_token_count`** 重测，Ultimate 五档中位数**单调递增 33→40→41→43→43** ⇒ 档位**真实生效**（但「**关不掉**」成立：`low` 也有 33 token ⇒ 会话命名仍走抬预算兜底）
- **注意**：远端 38 条里 **31 条 `efforts=null`**，其中 **6 条只给 `defaultReasoningEffort`**（GLM-5.3/5.2/5.3 Flash=`max`、DeepSeek V4.1 Flash/V4 Pro=`high`、MiniMax M3=`adaptive`）—— 实测**发过去服务端接受** ⇒ 是**真实单档**（正是「只有一档也要显示」那一格）
- 落地 `accioReasoningOf`（三格：有数组⇒全列且 `defaultEffort` 必须落在集合内否则丢弃它／只有 default⇒**单档**／都无⇒不声明）+ `normalizeAccioModel` 解析
- **另一条真缺陷：`utdid` 不带会被风控拦截**（实测：真实值与**自造随机值**均通过、**完全不带**或**只放 header 不放 `properties.utdid`** 均被拒）—— 风控响应是 **HTTP 200 + `content-type: text/html`**（跳转脚本 `bixi-intl.alicdn.com/punish/…` + `rgv587_flag:sm`），**不校验 content-type 就会静默退化成「模型未返回内容块」**（本轮探测被它误导过一轮）
- 已在 `stream()` 加 content-type 校验（归 `SERVER`、不重试）
- **注意**：目录端点不带 `utdid` 也正常 ⇒ 该约束**只在推理路径暴露**
- **对外 id 用「人话」slug、上行仍用 `modelCode`**（用户追问「为什么回复中的模型不是标准模型 id」）：DSH 把 `CatalogEntry.id` **注入给模型当身份**，而上游 `modelCode` 是 `1Drift-N8kP2Q7wR5mX` 这类**故意不可读**的内部代号 ⇒ 模型只能自报乱码
- 改为 `accioModelIdOf`（= `normalizeNameKey(展示名)`，**与聚合共用同一套归一**，不自己写第二份）产出的 slug（`qwen-3-8-flash`），**但上行必须经 `accioModelCodeOf` 反查回 `modelCode`** —— 服务端只认后者，漏映射的症状是「**模型不回复**」（不是参数错误，极具误导性）
- **连带失效**：`CANONICAL_OVERRIDES` 的索引键按 `realId` 查，而聚合读的是 `listModels` 的 `id` ⇒ id 改 slug 后**补丁索引也必须改成 slug**，否则恒不命中 ⇒ accio 掉回孤例键 ⇒ **聚合轮换列表里又看不到它**且无任何报错
- **但归一化补丁只是第 ① 层**（模型层归并）——**候选层另有闸门**：`aggregate-adapter.ts` 有 **4 处**按 `WIRED_EXPIRY_PROVIDERS` 过滤（探测/候选/虚拟模型/价格），**决定「轮换列表里有没有它」的是那张表、不是 `AGGREGATE_CHANNELS`**
- 2026-10-13 合并审计实测：accio 当时只加进了 `AGGREGATE_CHANNELS`，`canonicalKeyFor` 已返回 `via:'patch'`（第①层对），**但候选表里没有它**（第②层被剔）⇒ 用户要的「轮换列表里要有 accio」**并未实现**且**完全静默**（我最初只验了第①层就宣布通过，是**不完整的验证**）
- 修法两处同改（`accioExpiry` + 白名单 + `createProviderExpiry`，由 `expiry-runtime-parity.spec.ts` 锁一致）
- **officeace 已于 2026-10-13 接入那张表**（`026a7db` "接入聚合轮换"）⇒ 它在聚合候选表里（与 buddy 系同形，`officeaceExpiry`） **请求级账号轮换已接上（2026-10-18，issue IKM3ZV）**：此前整条请求路径**零换号** —— `resolveCredential` 取回一个号、不成即抛，池里第二个账号**从未被尝试**（实测复现：HTTP 402 与**流内** `error_code:402` 两条路径各一发）。**最关键的结构决定：HTTP 层与流内必须是「一个循环、两段」** —— 初版写成两个独立 `for`，实测被打穿三处（流内换号取回的号在 HTTP 层失败 ⇒ 把 402 的 JSON 体当 SSE 读、报「未返回任何内容块」；已产出内容后遇流内 402 ⇒ **连冷却都不记**；坏凭据被跳过后整池不再换号）。**判别力一律在「第二发的 `body.token`」**（只断言错误码是**恒真**的），且**必须有反向对照**（否则「凡错就换号」也全绿 = 白烧整池）。**两条无牙如实登记**：① `signal?.aborted` 那格是**防御性冗余**（`abort()` 下抛的是 `DOMException`/`AbortError`，**非 `LlmError`** ⇒ 已被上一条早退拦住）
- ② `modelId` 传空串的变异在「池替身不实现 `modelRateLimits` 过滤腿」时**无牙** ⇒ **替身缺一条真实实现里有的腿 ⇒ 对应变异全体无牙**
- **注意**：审计自查又发现一条更强的：本组那条「桩的自检」用例**自己曾恒真**（只断言新建 Map 为空、根本没碰过滤腿）⇒ 删掉过滤腿实测**全绿** ⇒ **「守卫全绿」不足以证明它有牙**，必须对所依赖的每条腿做一次「删掉该腿」的变异。注意： 顺带修了 `llm-adapter.ts` 的 CodeArts HTTP 层换号**漏传 `tried`**（与 2026-09-17 `81706da` 同构）
- **注意**：可推广：`getAvailableAccount` 的**第 3 参**是换号的承重件，而它**必然**叫 `tried` 之类的局部名 ⇒ **源码级 grep `excludeAccountIds` 查不到**（这正是 issue 判据错的那一格）。注意： accio 的 `rateLimit` 已随之改回 `true`（四处接线同改）。详见 §11。

### `docs/agent-notes/providers-agnescode.md`

- **AgnesCode（两站，2026-11-19，issue #125）是「读桌面客户端登录态」那一类** —— 会话 `%APPDATA%\AgnesCode\code-auth-session*.v1`（`v10` + AES-256-GCM）的 key 由 `Local State` 的 `os_crypt.encrypted_key`（`"DPAPI"` + 密文）解出 ⇒ 非 Windows 如实 `UNSUPPORTED_PLATFORM`
- **`bffPublicBaseUrl` 每账号下发、绝不硬编码**，且必须先钉扎 `https` + `*.agnes-ai.cn`/`*.agnes-ai.com` **域名边界**才允许挂 `Authorization`（`api.agnes-ai.cn.evil.example` 必须被拒）
- **目录完全账号级下发且刻意无静态兜底表** ⇒ `listAllModels()` 冷缓存必空，`model-catalog-parity` 那一格**改判据豁免**（理由与代价写在用例里），`refresh-targets-derived` ⑧ 同因
- **注意**：余额 `GET {apiRoot}/api/v2/subscription/credits-balance`（**不在 `/v1` 下**、信封 `code` 是字符串 `"000000"`）、目录 `GET {apiRoot}/v2/models`（须 `X-App-Id`/`X-Platform`、`auto` 是别名、`model_type` 非 text 剔除）、推理 `POST {bffBase}/chat/completions`
- **注意**：限时桶**必须** `expiryUnknown`（无逐笔日期，红线 IKTLMX），折算属「有余额即 NEVER」那类（三处同改，已复发 7 次的坑）。

### `docs/agent-notes/providers-astudio.md`

- **双域严格分离（AStudio / 星辰编程助手）**：推理网关固定走 Responses 协议（`POST /model-gateway/v1/responses`，`/chat/completions` 恒返回 404，早期「前缀下线」结论已于 2026-11-16 实测订正）；账号控制面使用 `Cookie: ssoSessionId=<sid>` 查询额度与签到
- **凭据自愈链与能力约定**：推理遇 `401 / no_valid_authorization` 时通过控制面 `/bot/models/configs` 刷新换取最新 `modelBearerToken`；`dailyCheckin: true`、支持 `creditPackages` / `permanentLock` / `usesExpiryWindow` 并已接入聚合路由

### `docs/agent-notes/providers-autoclaw.md`

- **AutoClaw（智谱）**：**P0（2026-10-19，IKOYEG）：access_token 是明文 JWT、寿命恒 24h，而登录响应不给 `expires_at`/`expires_in` 时旧实现**编造** `Date.now() + 7 * 86400_000`** ⇒ 这份假值同时是**唯一**的续期判据（`refreshAll` 的 lead-time 与积分按需自愈都读它）⇒ **过期前不自愈、过期后也不自愈、日志零字**，症状是「dsh web **刚启动还能看到积分**、过一会儿变『登录凭据失效』」（实测：22:50 启动正常 → 23:02 死线 → 23:19 报错）
- 肇因提交 `6da5505`（10-17 接入时**同一次**提交里就同时写进了兜底 + lead-time 跳过 + `SELF_HEAL` 登记 ⇒ **上线即带病**）
- **注意**：死线与 UI 上的「有效期」差 **6 天**（`expires_at` = 登录时刻 **恰好 +10080 分钟**）⇒ **判「账号是不是真过期」一律解 JWT 的 `exp`，不要信池/凭据里的 `expires_at`**
- 修法是 `autoclawJwtExpiresAtMs`（**JWT 优先、声明值兜底、都读不到就 `undefined`，绝不编造**）三写入点（登录/续期/桌面端探测）+ 解析点 `parseAutoclawCredential` 共用 ⇒ **纠正必须在「每次 parse」**，否则存量坏凭据不会自愈
- **变异验证归因**：砍 JWT 腿 6 条红、恢复 7 天兜底**只** 1 条红 ⇒ 两条腿的守卫**不可互相替代**
- **注意**：旧断言 `expires_at > Date.now()` 对「+7 天编造」**恒真**（本次补「差值 < 2 天」量级断言才钉得住）
- **症状每 24h 必然复发，而「重新登录」这个手动修法会重写 `createdAt` 与假有效期、顺延死线并销毁现场** ⇒ 报障者「以前好像没这问题」多半是这么来的。**P0：流水的 `amount` 是「历史发放额」、不是「批次剩余额」** —— 拿它当 `remaining` 求和 ⇒ 用户**消耗过积分后**批次和必然 ≠ `total_balance` ⇒ 守恒恒不成立 ⇒ 永远回退钱包包 ⇒ **逐批次分档（含红色「临期」+ 倒计时）永不出现**，表现为「刚登录那会儿对、用一段时间后静默失效」，无报错无日志 ⇒ **必须逐格对照 `trae-credits.ts` 的 `remaining = creditsLimit - used`（两腿都在才算得出剩余）**
- **注意**：教训可推广：「同款问题」只共享问题**形状**，不共享解法是否成立 —— 照抄别家判据前先确认**它依赖的那条腿在你家也在**
- **PR 引用的取证脚本 `scripts/probe-autoclaw-expiry.mjs` 不存在**，`docs/audit/pr111-autoclaw-audit.md` 亦记载钱包接口无时间字段 ⇒ 「实测 28/28 守恒 20700」**不得当作实测证据**
- **`display` 必须按官方 `wallet.display === true` 严格判断** —— `typeof … ? … : true` 在缺字段时 fail-open 会让「每日积分」池回归 ⇒ **原报障症状逐字复现**（实测钱包响应每个池都带 `display`，严格判断不误伤）
- **批次包名不得命中 `DAILY_POOL_NAMES`** —— `usage-badge.js` 是**先判先 return**（`formatPoolSplitLine` 非 null 就直接返回，根本走不到三档 + 倒计时）⇒ 上游下发一条「每日积分」就能把红色临期**整段短路**掉
- 修法是包名加「（批次）」后缀而**不是**改客户端那份共享名单（两份名单各存一处，`src/**` 与 `plugin-src/client/**` 不共享模块图，同步锁在单测里）
- **两个判据血泪点**：①「隐藏池余额恰好为 0」会让守卫无牙（换成「按 `balance===0` 剔除」仍全绿）**必须取非 0**
- ②「packages 长度为 1」区分不了「守恒不成立」与「流水失败」（同形）⇒ 要断言「真被问过流水端点」且「回退包里无 `deductionEndTime`」
- **更要紧**：原验收夹具到期时刻距真实当前 ~76.7 天 ⇒ 落在 15 天窗口外 ⇒ 即便全绿也只会渲染黄色「长期」，**永远不是用户诉求的红色临期** ⇒ 断言「`deductionEndTime` 算出来了」**不等于**断言「会变红」，必须喂给 `splitCreditsByExpiry` 断言 `expiring`/`earliestExpiringAt`。另含：负数（冲正/退款）判据 `<= 0`（客户端**静默 skip** `remaining<=0` ⇒ 合计与总额脱钩）、永久桶**按描述分列**（哨兵初值恰等于默认名 ⇒ 首条真名为「其他积分」时被下一条顶掉）、`metadata.description` **空串**要当「没有」（`??` 不落空串）、兜底造包**只在 `total>0`**、整段翻页**共用一份时间预算**（原每页各 arm 15s ⇒ 最坏 90s > 徽标 60s 轮询）。

### `docs/agent-notes/providers-baizhi.md`

- **百智云「4096 兜底 ⇒ 长回答被静默截断」（2026-11-08 三域 subagent 审计 + 16 条变异）**：根因是**目录条目不声明 `maxTokens`** ⇒ 宿主 `defaultMaxTokens` 恒 `undefined` ⇒ 请求头不带 `maxTokens`/`adapterDefaults` ⇒ Anthropic Messages 必填的 `max_tokens` 只能走插件兜底 4096（思考预算被夹到 `max_tokens - 1024`，推理一长正文零字）
- **叙事第 2 环「下一步就被删掉」被三域独立证伪**：`adapterDefaults` 是空对象时 `canonicalHeader`（`dsh-session/lib/index.js:604-612`）**整个丢掉**，`requestProposal` 首行 `if (header.adapterDefaults === void 0) return header.config` 直接返回 ⇒ 同实例内删不掉
- 真机制是 `prepareRequest`（`dsh-agent-loop/lib/index.js:1185`）**只读 `this.options.maxTokens`**，丢值发生在 **resume / 重建 agent** ⇒ **叙事错、修法对**
- **守卫两条腿缺一不可**（都是实测）：值必须写**字面量**（兜底值与声明值同值 ⇒ 常量对常量是同义反复：把 `BAIZHI_QWEN_MAX_OUTPUT_TOKENS` 改成 100,000 这个**上游必 400 的值**，113 条用例全绿）+ 必须断言**键存在**（`Object.hasOwn`，否则删条目测不出来）
- **按模型夹取只留一份实现**（`buildBaizhiMessagesPayload` 内部），adapter 里再夹一次会让两条腿**互为掩码**、删任一处全绿（同 officeace「只留一份实现」）
- **注意**：`baizhiCapabilityOf` 必须**大小写不敏感**（原精确 `===` ⇒ 上游写成 `Qwen3.6-Plus` 时静默回落 100,000 ⇒ 400，该路径原零守卫）
- **两家夹取策略刻意相反**（baizhi 逐模型硬限 100,000/65,536/32,768 是「上游会 400」的边界；monkeycode 只有 1,048,576 荒谬值上限 ⇒ 手填 500,000 原样上行），差异**证据驱动**，别为「统一」合并
- **与「刻意不声明 maxTokens」两份定案（`src/models.ts:105-124` AgentCenter、`src/llm-adapter.ts:2004-2029` codearts）方向相反，别当回归** —— 那两家出站预算已由别的常量单点决定，不声明也不改 wire 值
- baizhi/monkeycode 不声明就真发 4096
- **注意**：压缩算术已核对：`1,048,576 - 100,000 - 65,536 = 883,040 > 838,860` ⇒ **触发点不变**（`maxTokens > 144,180` 才开始降，`contextWindow <= maxTokens + 65,536` 才抛 `TargetPressureConfigError`，而它被 `agent/pre-step` 吞成一条 warn ⇒ **自动压缩静默关闭**，不是崩）
- **`minimax-m3.1-flash` 是唯一新增的「只有 maxTokens、无 contextWindow」条目** ⇒ 该模型自动压缩静默关闭（**已登记债务**：`src/model-catalog.ts:725-746` 只在 `entry === undefined` 时才走兜底；编 1,048,576 会让它 90 万 token 才压缩，比静默关闭更糟）
- **注意**：两家适配器都加了「目录未声明 maxTokens ⇒ **告警一次**」（否则症状与「上游就这德行」同形、无法诊断；`glm-5` 仍走 4096）
- **思考档位阶梯是死代码**（两家都不声明 `reasoning`，`dsh-llm/lib/index.js:2186-2196` 对未声明的 effort 直接抛 `UNSUPPORTED_REASONING_EFFORT`）⇒「思考预算 4095→8192 翻倍」**不会发生**。

### `docs/agent-notes/providers-buddy.md`（6 节）

- 模型计费倍率与同名模型（必须写进 `name`，不是 `description`）
- **注意**：CodeArts benefit（免费额度）模型：集合必须动态判定，不能硬编码模型名
- **注意**：腾讯系内容级风控：system 里的客户端模板句会被**整轮拦死**
- **注意**：第二条指纹（Claude Code 身份句，Issue IKLS2L）的锚点与第一条**相反** —— 该句是**行首锚定**（前接任意一个字符即放行），故新增指纹的探针必须**两侧都测**，只测「夹在句中」会得到**假阴性**
- **注意**：第三条指纹（Claude Code 反馈句，Issue IKLYCT）**每轮必带**且位置无关、`find` **必须写整句**（砍掉任一半即放行 ⇒ 写短了等于空跑）
- **第四条指纹 = DSH 自己的身份首句**（`You are an AI agent powered by DeepSeek Harness`，**每轮必带**、行首锚定），2026-10-21 起 `replace` 换成**官方同形**措辞 `You are an AI coding assistant, powered by a large language model`（取证：CodeBuddy 会话 `8c9dbeb1…` 的 reasoning 复述 + 客户端 `product.json` 提示词资产两条独立来源一致 ⇒ 官方首句是 `You are an AI coding assistant, powered by <模型展示名> model.`，**与本句同形、只差 Y 填模型名还是 harness 名**；旧 `replace` 把 `DeepSeek Harness` token 原样留着 = 只躲字面量不解决身份）—— [通过] 2026-10-21 实发验收通过（buddy 站新措辞干净 200，`pnpm test:e2e:buddy-fingerprint` 全文件 45/45、ds-v4.1-flash、两轮一致），注意： 且该句**端点相关**：`www.workbuddy.ai` 对同一句**两模型实测均不拦**，只有 `copilot.tencent.com` 拦（登记时只测过后者的账号）
- **第五条指纹 = DSH Web 运行面那两句**（`dsh-harness-dev-context` 的 `WEB_SURFACE_PROMPT` 前两句、221 字符，**只在 Web 运行时挂载** ⇒ CLI / 桌面面的「真实整段」测不到它）：2026-10-21 真实报障「只改第 1 行仍被拦」的**真凶** —— 该字面量**单独就能拦**且**位置无关**，而裸 token `DeepSeek Harness` **放行**（**不是**「认 token」）
- `find` 就是这 221 字符（220 前缀放行、**切句两半各自也放行** ⇒ 写短 / 写散都**空跑**）
- `www.workbuddy.ai` **不拦**
- 已补单测（含本机**漂移守卫**：读会话落盘的真实 system，往 find 注入一个空格即**精确变红**）+ e2e 第 5 节（含 `★★` **多出现位置**那一格）
- **漂移风险未解**（DSH 改这两句任一字符即静默失效）
- **`11128` 有两个同码子原因**（`unapproved channel`=内容级 / `request illegal`=**按账号**的渠道门控）⇒ 探针**必须先筛基线放行的账号再固定用它**，轮换账号会实测出「短前缀被拦、长超集放行」的**非单调假结论**
- **「不该把 11128 加进 `isContentRejection`」≠「判据不会因它误判」** —— 腿③ 扫**全文案**会绕过排除逻辑，2026-10-18 实测真会把内容级 11128 判成账号级⇒烧整池+锁 30 分钟（已加 `isContentBlockedIllegalBody` 同型早退）
- 且腾讯两站对**非流式**请求回 `11101`，探针不带 `stream:true` 会把「不支持非流式」误读成风控拦截
- **`reasoning_effort` 是 buddy 系 deepseek 的「思考开关」，不是可选强度** —— IKLMIY「为保住正文而不发它」已**撤回**（`e261cd6`，用户取舍「思考优先于前言」；复测：不发该字段 `reasoning_tokens` **10/10 恒为 0**，`thinking:{type:'enabled'}` 单独无效）

### `docs/agent-notes/providers-cline.md`（5 节）

- **注意**：Cline provider：`workos:` 前缀不可剥、免费集合
- **注意**：Cline 限流：倒计时用**报文里的人类可读时长**，402 不许倒
- **模型目录构建的 O(N²)**（Issue IKL3YH：`remoteModels.find` 热点 + `resolveModel` 每次整份重建目录；N=471 实测 312ms → 1.5ms；缓存失效判据必须按**数组身份**不能按长度，兜底表还须记忆化否则缓存被架空）

### `docs/agent-notes/providers-codearts.md`（5 节）

- **账号卡片显示名（2026-11-12）**：名字在 `refresh_token` 的 `user_profile`（内嵌 base64 JSON）里，**没有任何在线端点**（`statistics/plugin` 零用户名字段、`user/info` 全 404、IAM 403）
- 走 `src/codearts-identity.ts`（纯函数）+ `enrichAccountIdentity` 的 codearts 分支，**不写 `state.json`**
- `user_profile` 的 base64 **6 带填充 3 不带** ⇒ 必须两种都吃
- 用户手改过的昵称原样保留。**三个「非凭据问题」业务码必须各自单列（2026-11-05，Gitee PR #175 评审 + UA 修复兜底）**：`TM.00000001`（WAF 按 UA 首 product token 拒发，重试无效 → `PERMISSION`）/ `TM.00001041`（账号并发上限 3，等 1~2 分钟即好 → `RATE_LIMIT`）/ `TM.000010051`（模型未在本租户开通 → `PERMISSION`）—— **三码不可合并**，把 `TM.00000001` 归 `RATE_LIMIT` 会让确定性失败白重试 5 次（宿主 `DEFAULT_RETRYABLE_CODES` 含它）
- 判据必须「精确业务码 + 数字边界 + 大小写敏感」（`TM.00000001` 是 `TM.000000011` 的前缀，同 `429`/`4291` 那格）
- **注意**：只作用于 **403** 出口（400 形态的排队自愈逐字节未动），**SSE 流内不动**（PR #175 把流内该码改成立即抛错 = 拿掉自愈，是回归）
- 守卫 `tests/unit/codearts-gateway-classification.spec.ts` 10 条 + 变异 6/6 有牙（删 `isAuthError` 排除 ⇒ 3 红、去数字边界 ⇒ 2 红）
- **华为 WAF 按 UA 前缀拒发（2026-11-05 真机）**：宿主默认 UA `deepseek-harness/<ver> (+url)` 被 WAF 回 **403 `TM.00000001 网络繁忙`**（判据 = **行首前缀 `deepseek-harness/`**、大小写敏感；裸 `deepseek-harness` / `deepseek-harness-x/` / `DEEPSEEK-HARNESS/` / `VSCode/` / `Mozilla/` / `curl/` / `claude-code` / `opencode` / `cline` 全部 200 ⇒ 不是「拦所有 AI 客户端」）⇒ 403 落 `AUTH` ⇒ 客户端把报文**整条换成「API 密钥无效」**（假原因）+ 每次失败白跑一次**一次性轮换**的 `refresh_token`
- 修法 = 推理请求覆盖成官方 IDE UA（`codearts/1.0.0-1147257973136832`，逐字取自内核 `--user-agent=` 启动参数；**UA 不参与签名** ⇒ 覆盖不破验签）
- **只改推理腿** —— 目录（`fetchSignedGet`）/ 积分 / 签到**不显式设置 UA**（Node 的 `fetch` 会补 `user-agent: node`，实测放行），这正是「模型列表正常、一发消息就报密钥无效」的由来
- **上下文窗口：上游两个目录端点都不下发**（`/v1/model/builtin` 条目键全集实测无任何 context/window 字段；`gateway/config` 本机 4 账号全回 `4000 invalid channel`），权威来源是 **IDE 内核日志 `~/.codeartsdoer/codearts-data/log` 的 `provider["inferhub-provider"].models[*].limit.context`**，且**该值会变**（`GLM-5.2` 10-21 起由 `202_752` 改 `1_048_576`）
- **缺窗口的真实后果不是「显示 0%」而是占用条整条不渲染** —— `dsh-client-ui-conversation` 的 `contextOccupancy()` 在 `contextWindow === undefined` 时返回 `null`、`ContextMeter` 随之 `return null`（分子来自 `assistant/message.usage`，本家一直正常；**分母**才是唯一会错的地方，落盘判据看 `request/context` 事件有没有 `contextWindow` 键）
- **注意**：修法三条腿（静态表校准 + 具名兜底 `CODEARTS_FALLBACK_CONTEXT_WINDOW = 524_288` + 骨架可选回调 `unknownModelContextWindow?(modelId)` 仅 codearts 声明），注意： 两条踩过的坑：**回调必须传 `modelId`**（第一版无参返回常数 ⇒ `glm-5.3` 不在静态兜底目录里 ⇒ 离线拿到兜底值、分母错 2 倍，全量测试抓出），**`listModels` 的返回值里没有 `contextWindow`**（`LlmModelInfo` 没这个字段，只有 `LlmResolvedModelInfo` 有 ⇒ 断言写错会「假红」）
- **图片输入：能收图的不只 VL 模型** —— `kimi-k2.6-vl` / `Qwen3-VL-235B` 目录标 true
- `deepseek-v4.1-flash` 与 `-1017` **目录标 false 但 2026-11-05 wire 实测能收图**（红/蓝 PNG → 200 + 正确颜色），走 `CODEARTS_IMAGE_CAPABLE_OVERRIDES`（**只影响收图，不进 VL 表**，否则会摘掉它们的 `analyzeImage`）
- IDE 是**两段式**（VL 模型看图→文字→主模型，`analyzeImage` 工具 + `fetchMultimodalModelId` 恒定选 `kimi-k2.6-vl`）
- **注意**：wire 形态**四选一只有 `{type:'image_url',image_url:{url}}` 被接受**（字符串形态 406 / `{type:'image'}` 400 / `input_image` 406），而本机 IDE 日志里 `image_url` **零命中** ⇒ 只能实测
- **模态声明是唯一开关**：`dsh-llm` 在 dispatch 前对「声明不含 image」的模型把图替换成 `[image omitted…]` 占位文字，图**根本到不了适配器**
- **注意**：两条踩过的坑：`prepareCall` 里原有的 `inputModalities: ['text']` **硬覆盖**会静默抹平目录算出的模态、VL 模型**刻意不在目录里**所以必须改 `unknownModelInputModalities(modelId)`（只改 `toCatalogEntry` 恒无效）
- **`analyzeImage` 真机验收抓出的真缺陷：已拼好的 `image_url` 块被静默丢弃**（`userContentParts` 只认 harness 原生 `{type:'image',attachment}`；且 `serializeMessages` 在 `imageUrls === undefined` 时整段跳过 ⇒ 识图请求不传该表 ⇒ 两处同因，必须同修；症状是 HTTP 200 + 正文正常 + 上游零报错，只有答案是「我看不到图片」）
- **注意**：排查两坑：**`fetchImpl` 的 404 桩会把所有请求拦掉**（真机验收必须移除）、**CRLF 文件上跨行锚点的变异会静默不生效** ⇒ 先打印「锚点存在: True/False」自证

### `docs/agent-notes/providers-doubao.md`

- **鉴权与签到签名**：纯 Cookie 鉴权（`sessionid` / `sid_tt` / `ttwid`）；每日签到 `POST /alice/ug/campaign/landing/checkin` 须在 query 带 `a_bogus`（自 2026-11-26 起在 `node:vm` 沙箱执行随包内置官方 `bdms` SDK 生成，零浏览器、零外网下载）；多账号按 `sessionid` 确定性派生 19 位数字 `deviceId` / `webId` 防串号与配额共享
- **额度、模型目录与聚合路由**：额度读 `POST /alice/commerce/sale/subscription/overview/`（唯一 `end_time` 同步写入 `deductionEndTime` 供 `sharedPackageExpiry` 参与临期排序）；多轮对话按账号 + `sessionId` 缓存 `conversation_id` 并增量发送；`channel: true` 且 `AUTH_EXEMPT` 登记豁免，18 个模型归并入规范键、目录倍率规整为 `· x{n}`

### `docs/agent-notes/providers-kukuai.md`（7 节）

- **注意**：库库AI（百度 GenFlowPro）provider 的**实测**事实，**与 `docs/superpowers/specs/...-design.md` §1.5/§4 冲突时以它为准**：登录态**全明文**（`encrypted_value` 长度全 0，不需要 DPAPI）
- `freepoint/homenew` 必需的**常量** query（`clienttype=400&app_id=123971023&web=1&channel=chunlei&version=1.6.8`，缺则 `errno=2 params error`，而源码里传的是空对象 `{}`）
- **余额不在 `homenew`** 而在 `/bizapi/gfpro/getgfvipremain`（取 `data.list` 里 `assetType===1`，`totalPoint` 是**字符串**）
- **领积分是写操作**（`POST freepoint/rewardClaim`，参数放 **query** 且请求键是 `period_id` 而值取响应的 `period_no`）—— design doc 说的「服务端自动发放」与「`autoClaim` 自动领取」**均已被实测推翻**
- IDE 是 **cookie 登录不是 OAuth**，且三步都不依赖 IDE

### `docs/agent-notes/providers-loomy-raccoon-minimax.md`（3 节）

- **注意**：Loomy（讯飞）provider：七个不能凭直觉改的点（第 6 条 = **图片能力覆盖表**：远端对 `qwen-3.8-max` 漏报 `input_modalities`，2026-10-14 实测能读图 ⇒ 远端与兜底两条路径都必须过 `loomySupportsImage`；第 7 条 = **额度冷却终点是 UTC+8 当日 24:00，不是「撞墙 +24h」** —— 滑动窗口让 23:50 烧光的号被封到**次日 23:50**，用户看到「0 点后上游已能用、插件仍说没到重置时间」（Gitee **IKL80H**，2026-10-15 修；判据抽在 `loomyCooldownResetAtMs`，**别照抄 raccoon 的 +24h** —— 两家的**分类表**必须逐格同构，**冷却时长**刻意分开））
- **注意**：Raccoon Work（商汤小浣熊）provider：不能凭直觉改的（**2026-11-17：登录链整条换掉了** —— **扫码确认页 `/login/mp` 自 11-04 起全 404**（实测，含微信 UA）而**签发是成功的** ⇒ 用户扫进去只看到 404 页、界面上零报错；官方客户端现在走的是 `/authorize` 授权页 + **回环回调** + `login_with_authorization_code` 换码 ⇒ 本仓**让位**给那条链：`src/raccoon-authorize.ts`（新）+ 本地登录页**第三个 Tab「浏览器登录」**且**默认落在它上面**（默认停在扫码上 = 用户点开就看到一个必然 404 的二维码）；扫码与短信两条 Tab **都保留**（上游哪天修回来还能用）；注意：六条不能凭直觉改的：`iss` 是「**裸 host** + `/iam`」（**无 scheme**，等值比较 ⇒ 带 scheme 的严格等值会**误拒每一枚真令牌**，已用**真实凭据**复验）/ IAM 形态的判定**只看后缀**（与上面那条**分工不同**）/ 页面投递的参数名在 desktop 形态下是 **`code`**（不是 `authorization_code`）/ 本地页服务器**在登录落定那一刻就关了** ⇒ 页面那句「登录成功」是尽力而为的，**真信号是 Jet Hub 的 `login.poll`**/**上游形状单测锁不住**（各由一条 e2e 探针固定；**官方 `app.asar` 的三份源码是权威**）/ **回环接收端必须在「结果落定」时关掉**（真实**安全**缺陷：那是个「等着收凭据」的口子，而 `state` 是**公开**的 ⇒ 本机进程能投递一枚 code 换走凭据；且 `close()` **全仓无人调用** ⇒ 「授权等待中改用短信登录成功」会留着那个口子**整整 5 分钟**，实测还能**真的**再换一次码）⇒ 判据必须**行为级**（断言「那个端口还在不在」），**不是**源码文本断言；**换码失败必须让流程落定**（否则 `result` 永远悬挂 ⇒ 前端只转圈 5 分钟、占位账号条目永远留着）；注意：两条**够不着**的判据如实登记：URL 总长上限取 **4096** 而非官方 8192（Node 的 431 在 ~8160 就先回 ⇒ 8192 那条**永远走不到**）/ 协议相对 URL 靠 **`url.origin` 严格等值**那一腿，**不要**再加 `startsWith('//')`（同义判据且**无牙**）；注意：单测**绝不能真开窗**（会在用户桌面弹窗并**真的**投递回调、消费掉接收端）⇒ `startRaccoonLoginFlow` 有 `openAuthorizePage` 注入点）
- **注意**：MiniMax Code（中国版 + **国际版**）provider：不能凭直觉改的点（§0 = **双站点用两个 provider id**（`minimax`/`minimaxintl`，只差 6 个字段、其余共用全部实现）—— 为什么不走「单 id + 站点落凭据」：**模型目录按 provider 缓存一份**，单 id 下另一站的模型要么不进列表、要么被静默回退成本站模型（MiniMax 对不存在的模型名回 **HTTP 200 + 静默回退**）；注意：两站共用适配器类 ⇒ `probeById`/`WRITES_RATE_LIMIT_PROVIDERS`/`SELF_HEAL`/ref 前缀表/积分表**每处都要两站到位**，漏一处静默失效；**2026-10-15 真机验证通过**（推理/签到/积分全部 200，与国内站同形、认证同为 `Authorization: Bearer`；官方 mcode 探针实测的推理头也只有它）；**传输级重试已补齐**（`fetch failed` 真实缺陷：环境 HTTPS 检查代理约 50% 概率打断到本家的请求，插件的推理/目录/签到三处**共用同一份** `minimaxFetchWithRetry`，实测裸 fetch 5/10 → 10/10；四条边界：「只重试传输错误」「abort 不重试」「必须沿 cause 链找真因」「重试耗尽抛原错误保住 cause」）；**但中途一段「国际站要求阿里云 ALB 网关签名、不可用」的结论已被证伪**（那是把上游故障窗口当成了设计；决定性证据是官方 mcode 自己也连不上、`Code: 50112` = 官方枚举 `LLM_AUTH_ERROR`）—— 教训：**区分客户端 bug 与服务端故障时先让官方/参考实现复现**，且**诊断脚本绝不该对真实凭据发起 refresh**（我因此烧掉了用户两个账号的 token）；注意：另记仍然成立的判据：**国际站目录端点当前是公开的（无 token 也 200）⇒「目录能读到」不构成凭据有效的证据**；核验入口 `pnpm test:e2e:minimaxintl`；§8.7 = **请求级换号 + 冷却**与真机实测的错误报文形状，Issue IKJW32；注意：该家写标记后**必须**同时在 `probeById` 与 `WRITES_RATE_LIMIT_PROVIDERS` 里，否则标记清不掉）

### `docs/agent-notes/providers-magicrew.md`（9 节）

- **八审（2026-11-08，issue IKTPRV）：根因是硬编码 `User-Agent` 命中上游 WAF 黑名单** —— 「五审 / 七审」的「出口在境外 / 地区封锁」归因**被推翻**（那份 10 组出口矩阵**只变出口、UA 恒为仓库常量** ⇒ 无法把 UA 与出口分开；`r.jina.ai` 200 是代理转发不带我们的 UA）
- 同一出口、同一时刻只改 UA：`…Chrome/141.0.0.0 Safari/537.36` ⇒ 国际 **405** / 国内 **403**，`140.0.0.0` / `142.0.0.0` / **真实 build `141.0.7390.55`** ⇒ 两站 **200**
- 三条反直觉判据（**整串精确匹配**不是「主版本号 ≥ 141」、**全零 build `x.0.0.0` 正是被收录的形态**、大小写与**连续空白归一化**，`curl` / `MagicrewDesktop` 也在名单上 ⇒ 空 UA 通但不可靠）
- **影响面不止业务 API：`/v1/chat/completions` 同 405** ⇒ 国际站账号旧版**完全不可用**
- **注意**：上游**另有一层速率型封禁**（20 分钟 78 请求 ⇒ 全 UA 405，约 10 分钟自愈）⇒ 单次探针会把「层 2」误读成「层 1 不存在」
- 修法 = 五份 UA 副本（`magicrew-adapter` / `auth` / `catalog` / `credits` / `profile`）**收敛成 `MAGICREW_USER_AGENT` 一份** + 归因文案与「第一出手动作 = 升级插件」订正（`src/index.ts` 锁定态 + `src/magicrew-credits.ts` 403/405 分支）
- 守卫 4 条（五生产者行为级 / 聊天适配器 / 值级「不得是全零 build」/ 源码级「不得再出现 `Mozilla/5.0`」）+ **9 条变异全 RED**（其中顺序判据首版写成「改词 + 倒序」只红在存在性断言上 ⇒ 重做成「两句都在、只换顺序」才是真验证）
- **「加不上账号」的三条腿（2026-11-05 审计返工）**：`.ldb` 是 **SSTable + Snappy 压缩块**（旧实现 latin1 直读 ⇒ `"key":"authorization"` 0 命中；fixture 是裸文本 `.log` ⇒ 测试全绿、真机全废）⇒ 新增 `src/leveldb-sstable.ts`（footer 48B/magic/index/restart/5B trailer、literal+copy1/2/4、**重叠 copy 逐字节**、value `0x00`=UTF-16LE / `0x01`=Latin-1）
- **Snappy 声明长度必须先判上限（8 MiB，真实最大块 39 846 B 的 ~200 倍）再 `Buffer.alloc`** —— 5 字节 varint 可声明 `2^31` ⇒ 旧实现先吃 2 GiB 再抛「产出与声明不符」
- **解析失败必须 warn 一次**（文件名+原因、不带内容），且 `MagicrewAuth` 必须把 `options.warn` 转成 `log` **透传**（只靠默认 `console.warn` = 宿主收不到 = 假修）
- 否则「解析器坏了」与「用户没登录」同形（U1 由此关闭一半）
- `.sst` 与 `.ldb` 同格式必须一起解（否则退回原文扫描那条坏路）
- **CDP 键名带 `MAGIC:user:` 前缀，回退必须逐「整套键名」而不是逐键**（逐键会拼出从未共存的 jwt×org ⇒ 上游 200 + code:403）
- 配对逻辑落在导出的 `parseEvaluatedCredential`（行为级单测；旧守卫只断言源码文本，`(false && 前缀) || 裸键` 全绿）
- **`referer` 是硬要求**（`/contact/accounts/me/users` 与 `/model-gateway/tokens` 无它 = 403 空 body），**5 处构造点（覆盖 8 个出站请求）缺一不可**（聊天适配器那处曾零守卫）
- **tombstone 的配对歧义是刻意保守**（2026-11-05 复核：P2-6 的「空值遮蔽」**是误判**）——LevelDB 同 key 内 sequence **降序** ⇒ 空值在前 = 空值较新（登出/切组织），后面的有效值是**已删的陈旧值**
- 去够它 = 复活已登出组织（`jwt × org_stale` = 上游 200 + code:403）⇒ `credsNear` 只取第一个 org、空值即放弃
- [通过] **tombstone / 多版本已用 sequence 去重修复**（2026-11-05 返工）：`.ldb`/`.sst` 拆 internal key 尾部 `seq<<8|type`（未知 type 抛错）、`.log` 解 WriteBatch（kind 1=put / 0=delete，非 WAL 退回原文），**跨文件按 user key 取最大 seq、`type===0` 丢弃该 key** 后再渲染 ⇒ 「先登出再登录」不再漏读、「登出」不再复活旧 org
- **注意**：剩余边界：WAL 只接整条 `FULL`（分片退化为原文）、块 CRC 不校验
- 已知边界：CRC 不校验、跨文件 2000 字节窗口配对、登出复活、`.ldb` internal key 的 8 字节 trailer、未做 mtime 缓存

### `docs/agent-notes/providers-marvis.md`（13 节）

- **腾讯 Marvis（`yybadaccess.3g.qq.com`）同一个 base URL 下住着两套鉴权** —— 推理腿 `/v1/chat/completions` 要 `Ual-Access-{Openid,Access-Token,Login-Type,Guid}` + `Ual-Access-MarvisExt`（**紧凑 JSON，不能有空格**）且 **绝不能带 UAL 签名**（带上会把 `403 风控拦截` 伪装成 `401 登录态过期`），业务腿 `/v3/*` 才要 `Businessid/Timestamp/Nonce/Signature`（`md5(query+ts+accessKey+nonce)`，POST 的 query = body 原文）
- **登录回调不是成功证明而是一次性 code 的兑换入口**（`MARVIS_REDIRECT_URI` 预注册改不了）：浏览器开授权页 → **Request 阶段截停**（放出去 code 就被消费，二次兑换 `-107 RC_NO_AUTH_ERR`）→ Node 侧带 **`Ual-Access-Guid` 请求头**兑换（缺 guid / 放 query 都是 `-109 RC_PARAMS_INVALID`，浏览器顶层导航带不了自定义头）
- **guid 每号随机**（`randomBytes(16)`），复用本机 guid 会让第二个号顶掉第一个，**别把「读 svid + md5」造设备身份的实现加回来**（评审 M1 已删）
- **额度字段是字符串数字**（`typeof === 'number'` 判据恒假 ⇒ 静默读不到）、**读不到返回 `undefined` 绝不回落 0**、**响应无任何日期字段** ⇒ 只能 `expiryUnknown`，且**没有签到**（别照抄 astudio 的四件套）
- **`content-type` 闸门必须放行 `text/plain`**（上游对 `stream:true` 回 `text/plain; charset=utf-8` 而 body 是标准 SSE，照抄 modelscope 会把每个正常请求当风控页）、推理 UA 只能是 `AsyncOpenAI/Python 2.32.0`（换浏览器/magpie UA 报 `4100404`）、**不发 `stream_options`**（上游见它回 403 `4100404`；已真机确认删后 usage 正常下发）、工具必须包 `{type:'function',…}`
- **2026-12-23 起**：纯 JS uskey（`src/marvis-uskey.ts`）+ qimei36 申请（`src/marvis-qimei.ts`）现签接入；目录对齐 magpie 插件 **11 个文本模型**（10 个声明 `reasoning.efforts = low/high/max`，`hunyuan-turbos-vision` 无档位；`main-auto` 现为 200k 真实槽位，旧别名 `'0'` / `deepseek-v4-1-flash-261017` 仍归一到 `deepseek-v4-pro-external`）；**不声明 `maxTokens`**（`reasoning.efforts` 已改为声明）；`claude-*` 在部分账号实测 `400 4130001`
- **注意**：客户端 marvis **不在** `PROVIDERS_ASKING_OPTIONS` 白名单（加进去会弹成「添加 ZCode 账号」），走 `createAccount` 里独立的早退分支。

### `docs/agent-notes/providers-teleagent.md`

- **TeleAgent（天翼 AI，`teleagent`，2026-12）**：v1 两轮 HMAC-SHA256 签名（JWT 第三段为密钥、`/` 与 `\n` 分隔、秒级时间戳、请求体只序列化一次）、业务接口只要 `X-Token`；静态**九档**快照（来源：官方 `GET /api/v1/model-options?language=zh-CN` 目录）—— `chat-pro`（智能 · x0.3，**已对齐官方重映射**：旧版是「旗舰 100K/16384」）、`chat-flagship`（旗舰 · x1.0）、`chat-flash`（极速 · x0.1）、`xing4.1-preview`（免费）、`qwen4-max`（x1.7）、`kimi-k3.1-pro-a`（x2.3）、`deepseek-v4.1-flash-1214-53zmyk`（x0.4）与两个**兼容档** `chat-lite`（经典轻量 (Lite) · x0.5）、`chat-nano`（经典极简 (Nano) · x0.1）；展示名末尾的 `· x{n}` / `· 免费` 与 `priceFactorFromName()` 对齐并参与聚合排序；仅文本 + 工具、无思考档位；**图片**：官方目录里 `qwen4-max` / `kimi-k3.1-pro-a` / `deepseek-v4.1-flash-1214-53zmyk` 三档官方支持图片，但本插件首版未对接天翼多模态图片上传协议 ⇒ 九档一律保守声明纯文本，发图明确报错（`UNSUPPORTED_CONTENT`，不静默丢图）
- 登录：导入本机旧连接器 `TELEAGENT_ACCESS_TOKEN`（只读、沿用设备 id）或粘贴 token / `teleai-cowork://` 深链 / 旧凭据 JSON；授权 `code` 明确不是 token；按 `account_id` 判重；写入新 ref 失败撤卡；无 refresh 端点（约 30 天过期）
- 余额 `current_points_balance` 是字符串、`plan_display_name` 显示套餐；签到 `checkDayTask` 的 `daily_task` 映射 `CheckinStatus`，领取走 `GET checkTask?type=daily_login` 后重查确认（`precheckStatus:false` 因为 claim 自带预检）；已接自动签到与聚合（有余额即 NEVER）
- 与旧连接器同 provider id，不能同时启用；详见笔记正文与 `tests/unit/teleagent*.spec.ts`

### `docs/agent-notes/providers-freecode.md`

- **Freecode（freecode.sh，`freecode`，2026-12）**：不发行 API Key、无公开推理 API ⇒ 本接入**只复用官方桌面端本地中继**（`127.0.0.1:<随机端口>/v1` + 一次性 relayKey，写在 `~/.freecode/native/desktop/config/opencode/opencode.json`）
- **不做的三件事**：不直连 `api.freecode.sh`（需自签 DPoP + 自造设备身份）、不做多账号轮换、不读 `session.json`/Cookie/令牌 —— 均与服务条款「不得规避用量限制、不得轮换账号设备」冲突
- relayKey 只发回环地址、每次现读配置、不进凭据库/日志；401 时重读配置（确有轮换才重试一次）
- 目录读配置（`freecode/<id>` 路由前缀）；仅文本 + 工具，图片 `UNSUPPORTED_CONTENT`；无余额/签到/临期折算（`NOT_EXPIRY_WIRED` 已登记理由）
- 2026-12-31 本机核对：rc.2046 中继鉴权通过后推理返回 `403`（当日未跑通）；**2027-01-02 修正**：用户启动官方桌面端后，适配器级探针经真实 `FreecodeAdapter` 拿到 **HTTP 200 / `OK`**（`mdl_d3945557-…`），详见 `freecode-live-evidence.md` §2 与 `tests/unit/freecode.spec.ts`

### `docs/agent-notes/providers-monkeycode.md`

- **bili 拒发 `x-ohmyagent-signature` ⇒ `undici.request` 直连**（模块导入，bili 只替换 `globalThis.fetch`）
- **必须用 `undici.request` 而不是 `node:https`** —— 后者不读宿主 dispatcher/`HTTP(S)_PROXY`（需代理的用户整条渠道消失）、没有超时（undici 300s vs 0）、且 `new Response(body,{status:205})` 会在异步回调里抛未捕获异常**带走宿主进程**（205 是 null-body status、≥600 是 RangeError）
- 响应 gzip/deflate/br 自动解压
- 3xx 不跟随
- `Request` 入参显式抛错。

### `docs/agent-notes/providers-officeace.md`

- **OfficeAce（华为 MaaS / 果办）第 16 个 provider**：V11 签名的**三条铁律**（GET **不发** `Content-Type` / 密钥派生用 **hex 字符串**当 key 不是 raw bytes / 分隔符是 **LF** 且路径强制尾斜杠 —— 各自都曾导致 APIG.0301）
- **`expires_at` 无秒/毫秒混淆**（STS 给的是 ISO 字符串，**别顺手加** `> 1e12` 归一化，那是兄弟渠道的坑）
- **批量续期把同步池当 Promise**（Issue IKLPTZ：`listAccountsByProvider` 返回**数组**、没有 `.catch` ⇒ 恒抛 `TypeError`，被逐 provider `try` 吞成一条 warn、界面零提示；注意：该误判被**复制了两遍**（模块导出 + `index.ts` 的服务包装，定时器走后者的）⇒ 修法是**只留一份** `refreshAccountList`；**别声称「结构化接口能拦住它」**，`unknown as X` 恒被允许，有牙的是行为用例 + 只留一份实现）
- **它有一格是刻意的行为变更（不是等价重构）**：池**同步抛错**修复前会逃逸（.catch 接不住同步 throw），现吞成兜底 —— 方向正确但**必须登记**（守卫生效判据：读池抛错时兜底真被调用一次）
- **守卫网被两轮独立审计打穿七处**（第一轮 4 处：⑧ 正则对 `!`/`?.`/跨行全漏 ⇒ 改用 **AST 判据** + 判据自检；② 只断言「不抛错」⇒「读了池但不续期」仍全绿；⑤ 不验证自身声称的兜底语义；⑩ 只守 setup 一半 ⇒ `officeaceHome()` 不读 env 仍绿。**第二轮对抗性 3 处**：注意： ⑧ 对**间接写法**失明 —— `const list=q=>q.listAccountsByProvider(x); list(p).catch()` 这类**最像重构**的写法全漏，且**穷举间接写法不可判定**（要数据流分析）⇒ 换判据为 ⑦b **调用点普查**（「再写一份遍历」必然新增一个调用点，可判定且与写法无关）、⑧ 降级为辅助并如实标注射程；**第一版「只接受同步池」本身就是新引入的行为回归** —— Promise 池掉进 `for…of` 抛 `accounts is not iterable` 且**绕过兜底**，而旧代码 `await ….catch()` 能跑（doc 还把该格写成「等价」，**登记错了格子**）⇒ 恢复兼容（`await` + `Array.isArray` 归一）+ doc 改表；**`.office-claw` 未隔离** —— `readSessionCookie()` 直接 `os.homedir()`，审计实测真读到用户 cookie 并 **DPAPI 解密成功**（约 1.05s），当前不可达但属脆弱的绿）—— 另记 **⑩c 第一版是空的**（靠 `USERPROFILE` 第二道防线侥幸绿，实测把 env 覆盖改坏仍 18 passed）⇒ 判据内主动撤掉第二道防线
- **「守卫写好了」≠「守卫有牙」**
- **两处连带发现**：① 该缺陷**遮蔽**了 `jet-hub-rpc-auth-wiring` 的一处失败（`apply()` 的 fire-and-forget 首轮跑到 officeace 就抛错 ⇒ 背景噪声不产生；修好后噪声混进「只分派到自己实例」的断言，修法是**测量前清空背景链**而不是放宽断言）
- ② **单测会消费用户真实的一次性凭据**（`storeDir()` 落 `~/.dsh-officeace/session.json`；`apply()` 的首轮续期在 `afterEach` 恢复 `USERPROFILE` **之后**才跑到兜底分支 ⇒ 读真实凭据并真发 STS，实测出现真实报文 `STS5.1806 has been used`；**用例自己改 env 抢不过后台链**）⇒ 加 `DSH_OFFICEACE_HOME`（与 `DSH_JET_HUB_STATE_DIR` 同型）+ `refreshAccountList` 的 `fallbackRefresh` 注入点，`setup-isolation.ts` 进程级隔离
- **续期三件套（2026-10-13 审计补齐，此前一条都没有）**：per-ref `SerialQueue` + 锁内重读/lead-time + 判终态前重读 —— 最隐蔽的错法是「**加了锁但加错了一条腿**」（原 `refreshInFlight` 只包住兼容文件路径，生产主路径直接绕过它）
- **`SELF_HEAL_REFRESHABLE_PROVIDERS` 又漏一家**（该陷阱已复发两次）⇒ **生产 Set 至今仍是硬编码**（2026-10-13 合并审计实测）
- 改的是**守卫用例的期望值**（从 `PROVIDER_REGISTRY` 派生）⇒ 加新 provider 时**仍须手动往 Set 里加一行**，守卫只保证「忘了加会红」
- **改「单凭据 → 多凭据」时别只改主路径** —— 旧的单文件 `session.json` 读取点会一颗颗变成串号源（实测三处）。**换账号登录**：华为 `authui` 会**静默复用**浏览器已登录会话（`prompt=login` 被忽略、实测无重定向），只能靠**无痕窗口**（不能走 `authui/logout` —— 那是整域作用域，会连带登出用户的华为云控制台）
- **开窗的行为测试只能放 `tests/e2e/`**（用户明确要求）—— 单测里跑它会在用户桌面**弹出真实浏览器窗口**（我真实污染过两次：`example.invalid` 与 `auth.huaweicloud.com/stub`），被测代码须有 `NODE_ENV==='test'` 断路器且**不得按 URL 打补丁**
- **注意**：不要用「app 模式」开关开小窗（国产浏览器把它当**域名**解析 ⇒「域名解析错误」阻断登录，真机证伪）。**「加了账号却在模型选择器里看不到模型」= 打错 host**（2026-10-13 真机实测）：适配器原先硬编码 `defaultBaseUrl`，而华为**按账号下发专属网关**（本机 `modelgw-0004.officeace…`）⇒ `probe` 401 ⇒ `listModels` 返回 `[]` ⇒ 空返回与「无账号」**同形** ⇒ 整个 provider 被隐藏，**全程零日志**
- 修法是推理/探测三处改用**凭据里的 `maasBaseUrl`**（`maasBaseUrlOf`，缺失回退默认域）
- **只改 Basic 鉴权的推理面** —— V11 签名那套（`/v1/subscription`、`/v1/model-token-rates`）实测**两个 host 都存在且都要求 IAM 签名**，是**管理面 API**，一起改会把余额与倍率打挂
- **教训**：`maasBaseUrl` 写进凭据却从没被读 —— **「写进凭据却没人读的字段」要按「可能已是主路径」对待**，不能按注释里的推断定性（该缺口审计时已登记却**低估**，只要跑一次真实 `listModels` 就会暴露）。**聚合轮换：决定候选表可见性的是 `WIRED_EXPIRY_PROVIDERS`，不是 `AGGREGATE_CHANNELS`**（同款陷阱已复发**三次**：cline → accio → officeace，症状恒定静默 —— 该表里没有的渠道折算恒为 `UNUSABLE`，候选表里永远没有它，**零报错**）
- 接入必须**三处同改**（折算原语 + 白名单 + `createProviderExpiry()`，后两者由 `expiry-runtime-parity.spec.ts` 真跑 `apply()` 锁一致）
- **注意**：officeace 与 **buddy 系同形**（每个积分桶都带 `expiresAt`）⇒ 判据与 `sharedPackageExpiry` **逐格同构**，但**不能直接复用**它（它的 `fetchBalance` 泛型套不进 `fetchSubscriptionSummary` 的形状）
- **必须把 `credentialRef` 传下去**（给 `ProviderExpiryContext` 新增可选字段）—— 该余额入口只有拿到 ref 才走云侧直读，否则回落果办客户端的**全局单 cookie** ⇒ 多账号折算成同一份余额（实测两个账号都显示 6500）⇒ 聚合候选是每账号粒度 ⇒ **选错人**

### `docs/agent-notes/providers-opencode.md`（7 节）

- **key 形状闸不得绑死前缀（Issue IKPLRU）** —— 上游 2026-10-22 起签发 `oc_sk_…`，而形状闸写的是 `^sk-` ⇒ **新 key 被全数拒绝**，用户一个账号都加不进来
- 判据改为与上游命名无关的共性「≥20 位 + 无空白 + `[A-Za-z0-9_.-]`」，且**旧 `sk-` 必须继续可用**（也**不得**反过来只认新前缀）
- 同批挖出 `slotNamesOf` 把含 `-`/`.` 的 key 尾段原样拼进 `credentialRef()` 会抛 `TypeError`（`credential ref "…" must match …`，账号写不进去）⇒ **只在尾段不合法时**归一化 + key 短哈希（合法尾段逐字节不变 ⇒ 存量凭据引用不动；纯替换会让 `…ab-cd` 与 `…ab_cd` 撞成同一 ref、后者覆盖前者凭据）
- 生成地址从已 302 的 `/auth` 更正为 `/console/account`
- **注意**：OpenCode 出口代理：dispatcher 与 fetch **必须同源**（Issue IKK4BY）—— 外部 undici 的 dispatcher 配全局 fetch 会在 Node 22/24 上恒抛 `UND_ERR_INVALID_ARG`（内置 6/7 与外部 8 的 handler 契约不同源），必须走 `proxyFetch`
- `fetch failed` 的真因在 `cause` 里
- **可达性判据必须走远端 `provider.api`、不能硬编码（Issue IKM9LR）** —— 兜底表曾同时吃「兜底目录」与「协议白名单」两份职责 ⇒ Zen 新上线的 `deepseek-v4.1-flash-free` / `glm-5.3-flash-free` **远端明明下发却被本地表挡掉**（症状与「上游没这模型」同形）
- models.dev 的 `provider.api` 才是权威（实测 openai/v1 56 条支持、anthropic 17 条不支持、google 8 条不支持、无字段 4 ⇒**退回本地表而非判死**）
- **免费判定是同源的第二个 bug**（只看本地表 ⇒ 远端 `cost=0` 的新模型被判收费），且 **`listModels` 里必须先读能力表再取目录**（两张远端表是读能力表那一刻才注入的，顺序颠倒 ⇒ 冷启动首帧必然退化）
- **注意**：这道闸管不了地域封锁 / 上游 429 / 上游废弃（只能靠运行时错误分类）
- **`FreeTierError` 是逐请求随机的（与模型无关），单次探测判不了任何能力**（我据此作废过一轮图片结论）
- **注意**：models.dev 直读收敛到**全仓唯一直读点** `src/models-dev-cache.ts`（用户要求；改前 opencode 与 cline 各直连一次同一个 5 MB 站点）——三级降级（内存 → `cache/models-dev.json` → 本地表）**任何一级都不回退网络**、超时 90s + **重试 3 次**（指数 2s→4s）、周期 3h
- **注意**：三个耦合点各有守卫：死锁阈值 **480s 必须 > 单轮最坏 276s**（否则正常重试被误判卡死而再起一个）、**只缓存白名单 provider**（整份落盘 2.6 MB 会让启动路径的 `readFileSync` 变成 2026-10-02 那次事故的同型，白名单后 50.4 KB）、失败日志必须写「已重试 N 次」
- **OpenRouter 不能当备份源**（实测 470 条**无 `provider.api`**、id 命名空间与 opencode 零重叠 ⇒ 并进来会让可达性判据带歪）
- 另含 `officeace-inflight-guard` flaky 的根因（TTL=0 把判据退化成 `>0` ⇒ 同毫秒时幽灵条目留下）与 20 次对照验证

### `docs/agent-notes/providers-qiniu.md`（12 节）

- **Qiniu（七牛云 AI）provider（第 16 家）** 是 modelscope 同范式（静态 API Key + OpenAI 兼容 + **无 refresh** + **无余额端点**），协议基线 `https://api.qnaigc.com/v1`、鉴权 `Authorization: Bearer <API Key>`、Key 在 `portal.qiniu.com/ai-inference/api-key` 创建
- **`GET /models` 免鉴权也回 200** ⇒「目录能读到」不构成凭据有效（凭据只能靠推理 401 证伪）
- **模型 id 两形态混排**（带厂商前缀 `moonshotai/kimi-k3` 与裸名 `deepseek-v3`）**必须原样透传**，FAQ Q6 要求与模型广场「API model 参数」逐字一致 ⇒ `normalizeQiniuModelId` 只做 trim，`canonical-models.ts` 的归一化**绝不能回流**到发请求的 model 字段
- **兜底表必须非空**（`QINIU_FALLBACK_MODELS` = 2026-10-29 直连 `/v1/models` 的实测快照 `[id, context_length]`、`name=id`）：置空时 `listAllModels()` 冷缓存恒 `[]` ⇒ `models.total` 恒 0 ⇒ 设置页判据 `closed = total > 0 && disabled === total` 把整个 provider 误显示为「已关闭」且**无模型可关**（「删/归一 id」与「留离线快照」是两件事，Q6 只禁前者）
- **注意**：`contextWindow: 0` 是「不知道」哨兵，`resolveModel` 判 `> 0` 才下发 `context`
- **`supportsImage` 全表 false = 「没实测过」而不是「不收图」**（目录不下发模态；VL 系在目录里但七牛侧未实测），实测通过才改 true 并附取证
- 思考档位同理**整表不声明**（上游支持 low|medium|high 但目录不下发每模型支持情况）
- **无余额端点 ⇒ 三处同向处理**（`src/provider-registry.ts:870` 的 `credits:{balance:false,dailyCheckin:false}` 是实测结论：`src/qiniu-credits.ts` 刻意不存在、不进 `WIRED_EXPIRY_PROVIDERS` 并在 `expiry-runtime-parity.spec.ts:264` 的 `NOT_EXPIRY_WIRED` 与 `credits-balance-self-heal.spec.ts:702` 的 `SELF_HEAL_EXEMPT` 显式登记、不进 `SELF_HEAL_REFRESHABLE_PROVIDERS`），「查不到」与「没接线」的区别必须留在注释里
- **`rateLimit` 省略 = true 与 modelscope 的 false 刻意不同源**（本家**确实会写** `modelRateLimits`，见 `tests/helpers/provider-sets.ts:283`）
- **额度冷却对齐 UTC+8 当日 24:00**（`qiniuRetryAfterMs` 用 `nextUtc8DayStartMs()`）：七牛「每账号每日 250 额度、按 UTC+8 自然日重置、旗舰档模型**每次调用固定扣 2 额度**（≈125 次/天）」⇒ 固定 24h 会把 23:50 撞墙的号冷却到次日 23:50（旧 fork 用固定 1h TTL 近似 ⇒ 反复空试）
- **超限必须映射 `CONTEXT_WINDOW_EXCEEDED_CODE`、不能走 `httpErrorCode(status)`**（七牛超限回 HTTP 400 ⇒ 落 `INVALID_REQUEST` ⇒ 宿主 context-overflow 监听器 `if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE) return next()` **永不触发**、自动压缩不跑；与 `gemini-adapter.ts:888` 同修法），且 `classifyQiniuError` 的 `context_window` 判定必须排在 `rate_limit`/`quota` **之前**（超限报文常含 `too many tokens`）
- **Key 形状闸不绑前缀**（`KEY_PATTERN = /^[A-Za-z0-9_.-]{16,}$/`，opencode IKPLRU 教训）但**派生的 ref 名必须是合法标识符**（宿主 `credentialRef()` 只认 `/^[A-Za-z_][A-Za-z0-9_]*$/` ⇒ 末段含 `-`/`.` 的 Key 会直接抛 `credential ref … must match …`、一个账号都加不进来）：`qiniuSlotNamesOf` 在尾段合法时**逐字节不变**（保护存量引用）、不合法时剥非标识符 + 追加 Key 的 **sha256 前 8 位**防撞车
- 前缀必须是 `QINIU`（`src/jet-hub-store.ts:1286` 的 `REF_PREFIX_TO_PROVIDER`，该陷阱**第六次**复发）
- **注意**：凭据字段名必须是 `access_token`（`account-pool.ts:1271` 的 `identifierKey`）、重复 Key **复用同账号**、未知 RPC 方法**必须回 `undefined`**（回信封会把别家方法误判成格式错误）、`QiniuAuth` **刻意不提供 `refreshableOf`** 且 `refreshAll` 不判 `enabled`/`refreshable`
- 客户端入口是**粘贴 Key**（`plugin-src/client/qiniu-key-modal.js`，卡片 Key **由宿主打码下发** `account.qiniuKeyMask`，客户端不自己打码）。

### `docs/agent-notes/providers-qoder.md`（10 节）

- **出口代理与失败分类（2026-10-25 审计 3 域合规 + 2 域对抗 / 67 次变异）**：**网关 5xx 原先不换号，而它才是实测主导形态** —— 扫本机**全部 1374 会话 / 163 条真实失败**按形态计数：`504 Gateway Time-out`（HTML）**74 次** + `First Token Timeout`**6 次**都落 `other` ⇒ 不换号，且终态 `SERVER` 在宿主 `DEFAULT_RETRYABLE_CODES` 里 ⇒ **白重试 5 次**
- 而本 PR 原以为的核心目标 `provider_error` 只有 **16 次**
- **折算路径没接 per-账号代理 ⇒ 墙外环境下该渠道从聚合轮换里静默消失**（本 PR 接了四条腿、漏了折算；`index.ts` 明写「credits 与 expiry 两条腿缺一不可」，`minimaxIntlFetchFor` 的注释逐字点了同一个症状）
- **非法代理字符串会让账号永久不可用，且入口 UI 可达**（`backup.import` 真跑实测 `ftp://host:21` ⇒ ok:true + 落池 + 此后每次取 fetcher 都抛）
- **代理口令的泄漏面：去向决定定级**（对抗轮实测宿主 logger 0 命中 / 客户端 console 零命中 / 不落盘 / 不进会话历史 ⇒ 由 P0 降 P2，因为**没有一条后果链能到达「用户以外的人」**）—— 但仍修了两处（`testProxy` 文案不再自拆台、四家日志统一走中立 `proxy-mask.ts` 脱敏）
- **注意**：两处**未修已登记**（401/403 把额度判在认证之前 = 结构可达零实测且 A1 的修法会丢上游原文；`auth` 行的「换号」也没实现 ⇒ 池里第二个号永不被尝试，且 `'AUTH'` 永不入参 ⇒ 那格是死代码）
- **注意**：安装（git 插件）的 allowBuilds 键在 pnpm 10 / 11 语义**互不兼容**（Issue IKJCOC）
- **注意**：额度类业务码**不是一个值，是一条链** —— 只认 `110` 会让换号静默失效（Issue IKKJFH，码值腿 + 文案腿必须同时在）
- **静态兜底表必然腐坏 ⇒ 已改走远端 `/api/v2/model/list?Encode=1`**（2026-10-20 用户报障：上游 `dfmodel` 已 `price_factor=0`+`is_free`、IDE 显示 `0.1×`划掉`0×`，插件还写 0.1；同批 `mmodel` 已改名 `MiniMax-M3.1-Flash`）：`Encode=1` **不保证响应加密**（两站实测都回明文，官方 `rb()` 是「失败即明文」）、WASM 自己补 `/algo` 前缀、响应是 `{场景:[模型]}` 取 `chat`
- **`fast` 拿不到曾是版本闸门不是缺陷**（`minimal_version` 按**自称的客户端类型**选命名空间：cli 需 ≥1.1.70 / app 需 ≥1.1.66，IDE 是 app+1.1.69）—— **2026-11-07 起 `COSY_VERSION` 由 `1.1.49` 抬到 `1.1.79`**（用户要求；依据本机 IDE 0.5.6 的 `cli_version = 1.1.79-hotfix.18`，且**不带** `-hotfix.18`：预发布按 semver **低于**同位正式版，上游把闸门抬到 `1.1.79` 本身会静默判不过；该值同时进推理签名 ⇒ 已实测 200）
- **`QoDuck`（`lmodel`）只发布在 `app` 场景**（`chat` 14→15 多的是 `fast`，`lmodel` **任何版本都不进 `chat`**、条目**无 `minimal_version`** ⇒ 与版本无关）⇒ 目录已改 `chat ∪ app`（`QODER_CATALOG_SCENES`，`chat` 优先、跨场景按 id 去重），实解 `contextWindow 1000000` / `efforts xhigh,high,low` / 默认 `high` / 免费
- `lmodel` 与 `fast` 均已真机 200（91.4s / 64s）
- **目录按账号下发**（实测一个免费号只给 2 条），缓存是「上次成功那个账号的目录」
- **取数必须在 auth 服务里只读池**（`QoderAuth.fetchModels(pool)`），走 `resolveCredential` 会把「本次实际使用的账号」改写成目录用的账号 ⇒ 额度标记落错号
- **该端点对伪造凭据也回 200**（中途一版让单测真发 HTTPS 并拿到上游真表，4 条用例静默变随机真值）⇒ 适配器改为注入式取数、单测默认不接线
- **注意**：既有的 `qodercn` e2e「续期」用例**是写操作**（轮换 `refresh_token` 且不落盘）已加二次确认闸门
- 注意：「1017」版本串**不在模型列表里**（在 IDE 遥控文案 `/ide-text/latest`）
- **审计补记（2026-10-20 subagent 一轮审计 + 对抗审计）**：①**真缺陷** —— 远端目录是**按账号**下发的，把 `inputModalitiesFor()`/`stream()` 的元数据判据改成「只查远端」后，目录里没有的模型被**硬拒图片**且 name/context/reasoning/请求体元数据一并退化 ⇒ 修法是**能力与元数据取「远端 ∪ 静态表」、菜单仍远端独占**（`resolveModel` 用「静态表专用的第二个骨架实例」做回退，别在适配器里重写装配）
- ②`isFree` 从未透出（Jet Hub 免费桶只认它）
- ③**六条假绿**实测（`refresh()` 空转仍 49 passed / `supportsDisable` 恒真 175 passed / `parseEfforts` 排序 175 passed / `readString` 去非空 175 passed / 删池读 `.catch` 111 passed / 兜底表置空 9 passed —— 后者是 `toBe(fallbackModels.length)` 同义反复）
- ④解析口径按官方产物对齐（白名单 `k3` **6 值无 `minimal`**、`efforts` 认**数组/字符串/对象**、`available_reasoning_effort` 是**thinking_config 对象要包一层**且按短路语义只在「条目自身无档位也无 `disabled`」时读、顶层 `default_effort`、`isDefault` 驼峰、顶层 `supports_disabled`）
- ⑤**三条过程教训**：「守卫有牙」≠「取值域正确」（缺陷 ① 就是从这缝里漏的）、**新写的守卫自己可能是假绿**（我的图片用例没先把远端目录读进缓存 ⇒ 变异打不中）、变异锚点必须先自证（CRLF + 缩进变化 ⇒ 报 `PATCH-NOT-APPLIED` 而不是「无牙」）
- ⑥未修已登记：折扣展示口径与官方 `yo0()` 分叉（官方**不做 `before×discount` 乘法**）、`refresh()` 失败后 TTL 上界丢失、真加密分支零覆盖、黑名单 ⊃ 收缩目录 ⇒ provider 被隐藏
- ⑦**积分「永久」是假话（issue IKTLMX，2026-11-08）**：`addOnQuota`（个人资源包）**只有聚合标量、无任何日期字段**（8 个真实账号 + 13 个 `Cosy-ClientType` 取值逐字节相同 + 24 条候选端点全 404 + 官方网页端点要 Web Cookie 不认 OAuth，全部证实），而官方用量页写明「30 × 100 credits、逐笔 30 天后作废」⇒ 旧代码把「到期未知」渲染成「永久」，**废掉临期桶的救命功能**
- 修法是 `CreditPackage.expiryUnknown` **子量**（不是第 5 桶 —— `permanent` 同时承重永久锁 `allowPermanent` / 聚合轮换排序 / 与后端 `splitBuddyCreditsByExpiry` 逐格同判，拆桶会让「锁定永久积分」对 Qoder 直接失效）+ 展示层新增「到期未知」段（tone `warn`，绿字会读成「不用管」）
- **不得反推日期**（`remaining/100 = N` 只在「每天都领」时成立 ⇒ 是**乐观上界**，本仓红线绝不编造日期）
- **注意**：也不能反过来一律标未知（Loomy 那种平台明说永久的必须还是「永久」）
- 7 条变异全红 + 反向对照（不带标记 ⇒ 键不出现、仍显示「永久」）
- ⑧**企业账号（`userType:'enterprise'`）的额度在 `orgResourcePackage`**（PR #182，2026-11-09 真实凭据实测）：该形态 `userQuota`/`addOnQuota` **都不下发**、`displayMode` 仍是 `'qoder'`（与「企业版只给网页链接」那条早退分支**不是同一形态**）
- `cap` 即总额，但它会**缺失/给 0** ⇒ 必须用 `used+remaining` 兜底（否则面板渲染「3000 / 0」假分母），两者都读不到时**不产出包**（只有 `used` 的形状仍须 `null` = 查不到）
- 本层**无任何逐笔日期** ⇒ **必须置 `expiryUnknown`**（否则卡片又写「永久」）
- `available === false` ⇒ `active:false`（不得进聚合轮换）
- fixture 必须让 `cap ≠ remaining ≠ used+remaining`，否则 `total:cap` 改成 `total:remaining` **全绿**（初版就这么漏的）

### `docs/agent-notes/trae-agent-task.md`（10 节）

- **`create_agent_task` 主对话协议（2026-12-24，issue #292 PR2）** —— 旧 `llm_utils_chat` 被端点级 403 `access_rejected [U002]` 拒绝；不走 `v5/generate` 的 `solo_agent_remote` MCP 延迟加载老路（只调云端 `ToolSearch` 不出业务工具）；设备头从 `traeSOLOHeaders` 展开继承（严禁在 `trae.ts` 外写该头字符串字面量，注释也不行）；`thought` 事件 `d.thought` 才是正文；`mcp_tool_name` 必须是 map；工具结果回传末尾必须拼 `TOOL_RESULT_FOLLOWUP_NOTE` 否则重复调工具；图片走 `get_resource_upload_url` → PUT（带 `Content-CRC32`）→ commit，仅当前活动轮（含同轮工具回灌）附带、缓存 key 含 `uid`、20MiB 新上传上限在任何网络上传/缓存写入前原子校验；预缓冲阶段空断流返 200 空流触发同账号一次重试，显式无 code 报错抛 `SERVER` 绝不伪造 4011，产出后中断绝不重放

### `docs/agent-notes/providers-trae.md`（2 节）

- TRAE（字节跳动）协议要点（五个易踩的坑）
- **注意**：流内 `code=4006`（体积超限）**不得**归 `SERVER`（Issue IKKX0T：原先落 `SERVER` ⇒ 巨型请求体被**原样重发 5 次**；修法是抽出 `streamErrorCode()` 逐格表，4006 → `CONTEXT_WINDOW_EXCEEDED` 以**兼得「不重试」与「触发溢出压缩」**；注意：4001 与 4006 不可合并、`502+HTML` 刻意不动）

### `docs/agent-notes/providers-workbuddy-intl-checkin.md`（6 节）

- **WorkBuddy 国际版「后端无签到接口」是误判（2026-11-15，#86/#87）** —— 签到端点是 IDE/网页前端直接调的，CLI 内核里本来就不会有（与 `get-user-resource` 同型的坑，`credits.ts` 早记过一次）
- 国际版与国内版 `checkin-activity-status` / `daily-checkin` **逐字同形**，只有 baseURL 随 `product.endpoint` 不同
- **注意**：国际版每日奖励挂在**活动**上：活动未开回 `41000`（`40901` = 任务暂不可领）⇒ 归 `inactive`，**不要**判 `failed`（会让自动签到把它当可重试故障、一天反复打上游），此时到账靠活跃链：`POST /v2/report`（`chat_request_send` 事件，**`userId` 必填，缺了回 200 但静默丢弃**）点亮连登 → `GET /activity/growth/streak` 回读
- `POST /console/as/conversations/` 才进「当日活跃」计数（会在账号里留一个真实会话，故 `DSH_WORKBUDDY_INTL_WEB_SESSION=1` 才发）
- **注意**：幂等只保证「未知码 + 已签/已领/already 文案」，不能只看 HTTP 状态
- **注意**：不移植蓝本的 `POST /v2/chat/completions` 保活（只维持「账号有调用」、不进活跃计数、还烧额度）
- 核验 `pnpm test:e2e:workbuddy-claim`

### `docs/agent-notes/providers-zcode.md`（7 节）

- **3012 的「版本号 × 身份块同代」不变式（Issue #45，2026-11-05 真机 2×2）**：上游把 `X-ZCode-App-Version` 与 `system` 身份块文本当**同一代**校验，**跨代即 405 + `3012 unusual activity`**（同账号交叉验证排除「账号级风控」与频率：`acct 0` 3.17.2+3.17文本 200 → 3.16.3+3.17文本 405；`acct 2` 反向；连续两发间隔 1s 同为 200）
- 插件发 `max(凭据 app_version, 门槛)` ⇒ 官方升级后**重新登录过**的凭据（3.17.2）配 3.16 身份块 = **全量 3012**（「从未成功过一次」），而**只改身份块不改门槛**同样 3012（两处**必须同改**）
- 3.17 文本差异：cliPrefix `You are ZCode, an interactive coding agent`(42) → `…interactive agent`(35)、identity 首句换成「用自己判断推进目标」、`# Harness` 每项**多一个前导空格**、desktop 段逐字未变，合计 **2632 → 2643**
- **注意**：身份块在 `resources/glm/zcode.cjs`**不在** `app.asar`（报障者据此误判「官方删了」）
- 修法＝identity 重提 + 门槛 `3.17.1` + 诊断行新增「版本 X」（此前只看得到身份块字符数）+ 自检脚本 `scripts/verify-zcode-identity.mjs`（可从本机 bundle 现提并打印第一处差异）+ e2e `pnpm test:e2e:zcode-identity`
- **不做**「按账号熔断 3012」—— 同码多因（配置跨代是确定性的），记到账号头上会在插件自己配置错时**冤枉整个账号池**
- **注意**：ZCode（智谱）provider：「卡住 + 停止按钮无效」的两个根因（真实缺陷，2026-09-29）
- **注意**：ZCode 上游节流三件套（吸收自 `dsh-free-glm`，2026-09-30）
- **注意**：`3012` 的 HTTP 状态码是 **405**（不是 403），且身份块之外的变量已全部排除（Issue IKJI0Y，2026-10-03）
- **注意**：ZCode captcha 的真实形状（2026-10-01，3.14.4 之后）
- **额度按模型分桶**（8M = 3M `glm-5.3` + 5M `glm-5.3-flash`，判据是上游下发的 `capabilities: ["model:<小写 id>"]`）——折算层据此写池的按模型标记
- 四个最易写错的格（通用桶必须参与 / 证据不足不得判死 / 查不到不得判死 / 写标记**不得沉底**）与大小写陷阱（上游小写 vs 目录大写）
- **独立审计（53 个变异）查出的两个真缺陷**：① **死锁** —— 折算取号按 `probeModel` 过滤，而它恰是被标记的模型时账号被筛空 ⇒ **折算根本不跑** ⇒ 标记永不清除 ⇒ 整条渠道消失（修法：取号传空 `modelId`）
- ② **误封整天** —— 额度下发成字符串时 `num()` 判 0 ⇒ 写持久标记锁死账号（修法：`unreadableBuckets` 守卫）
- 另含「接线零守卫（删掉 158 条全绿）」「abort 被 `catch` 吞掉」与三条审计纪律
- **营销投放（`/api/v1/marketing/touch`）是签到的第二个 plan 来源**（2026-10-23，用户报障「1024 程序员节 5 亿 token 领不到」）：1024 活动**不在** `billing/preview`（实测该账号 preview 与 balance 全空）而只在营销横幅的按钮 `claim_zcode_plan{plan_id}` 里 ⇒ 只查 preview 时它与「今天没活动」**同形**（`plans: []`）
- **该端点按客户端版本投放** —— 同一账号同一套头，`X-ZCode-App-Version: 3.14.3`（我们凭据里记的）回 `deliveries: []`、`3.16.3` 才有 ⇒ 必须**按请求覆盖**版本（不许改凭据、不许全局抬 fallback）
- **`claim` 端点受同一个门控**（真机一发定音：同一账号其余头相同，`3.14.3` → **`400/1004 no permission`**、`3.16.2` → **`200/code 0`** + `data.plan`）⇒ **只抬投放版本会「看得到、领不到」**，而 `1004` 的官方文案「客户端版本不满足领取条件」极易被误读成「账号没资格」
- **注意**：逆向时「官方显式 headers 里没有 `X-Device-Mid`」是**假象**（那层公共头由 `Fa(apiClient,…)` 注入、片段里看不见）⇒ 照抄会回 `3001 parameter error`
- [通过] **真机验收（生产路径 `claimDailyFor` + 注水 captcha）**：`{"kind":"claimed","credit":500000000,"unit":"token"}`（5 亿，与截图一致）
- **注意**：领取后服务端**自己**会撤下该 campaign ⇒ 别拿「投放变 0」当 `confirm` 生效的证据
- **注意**：领取成功须回报 `POST /marketing/touch/action`（`confirm`），否则服务端反复投放 ⇒ 每轮签到白烧一个设备级 captcha，但**失败时绝不回报**（用户会白丢一次机会）
- **注意**：额度必须**求和** `entitlements[]`（3 亿 + 2 亿 = 5 亿，只取第一条会少报 2 亿）
- **注意**：一条方法论：`action.type` 判据的第一版用例**无牙**（`close` 的 `args` 是 `null`，被 plan_id 那条腿顺带挡住）⇒ 判据的用例必须让**其它腿都不足以挡住它**
- **「领取成功但额度仍是 0」是上游的 `effective_at`（实测 23:00），不是缺陷**（2026-10-23 21:19 报障）—— 上游 `balances` 桶为空、`plans[].status:"active"` 里额度已锁定 ⇒ **桶要等生效时刻才建** ⇒ 插件新增 `pendingPlans` 把它**单独显示成「待生效」包**（`remaining/total` 给 0、`cycleStartTime` 携带生效时刻）
- **绝不能并进 `remaining`/`total`** —— `zcodeExpiry` 判据是 `remaining > 0` ⇒ 并进去会让折算层在生效前**把 zcode 派发出去**（必然失败）
- **国际版（`zai`）同样能领**（实测 4 账号含 2 个国际版都拿到同一个 1024 计划）⇒ 服务端**不按 OAuth 渠道区分**，「只有中国版有」是官方**奖励中心分站**（`/cn/rewards` vs `/en/rewards`）的**入口**差异 ⇒ 插件**不做渠道特判**
- **注意**：补一条反直觉实测：用**渠道 token** 当 Bearer 查 `billing/balance` ⇒ **401**（该端点只认 `zcode_jwt`）
