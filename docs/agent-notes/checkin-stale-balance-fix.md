# 页头签到后余额刷新修复

记录日期：2026-12-12。问题基线：master @ e7621e3c。现象：全渠道签到提示成功后，面板仍显示领取前的余额，单渠道手动刷新后才更新。

## 根因与验证

页头 checkinAll 只递增 version；ProviderPanel 重挂载后以普通 credits.balances 读取，能命中领取前的余额缓存。单渠道领取原本已有强刷，故两处入口表现不同。离线复现中，上游余额由 10 增至 110，修复前重读仍为 10。

普通 force 还会复用在途请求。若旧查询在领取前启动，即使领取后 force，也可能收到旧值。这与缓存已完成值的 TTL 是两个独立问题。

## 实现

- 页头**只有本次真有新领取**（`credits.claimAll` 的 `summary.claimed > 0`）的渠道才串行强刷 `credits.balances`，载荷为 provider、force:true、afterMutation:true。今日已领（claimed === 0）一次上游请求都不发，交给 TTL 兜底；同一渠道两次签到触发的强刷之间另有 60 秒最小间隔（2026-12-12 对抗审计 P1-1 修正，见下节）。
- 余额刷新单独处理异常及逐账号 error，附加警告说明；已成功的签到汇总保持原结果。补读**排在 `setCheckinBusy(false)` 之后**（按钮不被余额查询卡住），且每次补读自带 15 秒上限（`AbortController` + 可 `clearTimeout` 的定时器，见对抗审计 P1-2）。
- 通用余额 RPC 在 force 与 afterMutation 同为 true 时，先等待本次目标账号的共享缓存在途查询结束，再执行原强刷链路。特殊渠道原有余额协议及缓存实现保持原分派。
- BalanceCache.waitForPending 同步捕获目标账号的在途任务，未知键不建立缓存。TtlCache.waitForPending 等待调用时已有任务成功或失败结束；不发请求、不清缓存、不回抛旧查询异常。并发等待只观察已有任务，不引入并发上游取数。
- 普通挂载不强刷，普通 force 的在途去重保持原语义，停用账号仍按原账号列表参与余额查询。
- `credits.balances` 的失败读数在 `force` 下**原样交回**（`cachedBalanceOf`），不再被折成「缓存未命中」⇒ 不再每个账号打两次上游（对抗审计 P1-3）。
- 自动签到（`src/auto-checkin.ts`）在 `summary.claimed > 0` 时调 `AutoCheckinDeps.refreshBalances`，装配层用 `createCheckinBalanceRefresh` 调**同一个** `credits.balances` 端点 + 同样的 `{ force: true, afterMutation: true }` 载荷（fire-and-forget + 20 秒上限），不存在第二份实现（对抗审计 P2 / issue #241 的另一半）。

## 2026-12-12 独立对抗审计后的修正（四条）

| # | 问题（探针实测） | 修法 | 守卫用例 |
|---|---|---|---|
| P1-1 | 强刷门控成「无条件 `supportsCreditBalance`」⇒ 连点 2 次签到、1 渠道 3 账号 = **9 次上游请求**（TTL 完全不参与），qoder 系并发时一次签到 **14 路** | 判据改 `summary.claimed > 0`；另加 60 秒最小间隔（只约束签到触发的强刷，面板「刷新积分」按钮不受限） | `★ 今日已领（claimed === 0）⇒ 一次强刷都不发`、`★ 连点两次（都今日已领）⇒ 上游余额请求数不增加`、`★ 同一渠道一分钟内只强刷一次` |
| P1-2 | 补读在 `setCheckinBusy(false)` **之前**、且 `rpcCall` 无 signal/超时 ⇒ 某渠道余额卡住时签到按钮全程 disabled、串行累加、无法取消（PR 自己的用例把该缺陷写成了断言 `disabled === true`） | 补读移出 busy 覆盖范围；`rpcCallWithTimeout` 同时发 `AbortSignal` 与 15 秒 race，定时器在 `finally` 里清 | `★★ 补读在飞时签到按钮已可用`、`★★ 补读永不返回 ⇒ 15 秒后按失败收尾`；原 `disabled === true` 断言已改成 `false` |
| P1-3 | `readStale` 的 `value === undefined` 被端点折成「缓存未命中」⇒ 回退再查一次，探针 `fetchCount = 2/账号`；上游抖动时请求翻倍 | `cachedBalanceOf(reading, forced)`：`force && error` 时返回 `{ balance: null, error }`（确定失败），`collectCreditBalances` 见 `cached !== undefined` 即不再回源。**非 force 与成功路径逐字节不变** | `★★ force 下上游 503 ⇒ 上游总请求数必须是 1`、`★ 非 force 路径保持原样` |
| P2 | `src/auto-checkin.ts` 零处涉及余额缓存 ⇒ 自动签到后面板仍显示旧值（issue #241 的另一半） | 见上一节最后一条；自动签到在**宿主侧**执行，直接刷宿主共享缓存，无需给客户端发信号 | `★★ 自动签到后强刷余额` 5 条 + 接线 3 条（载荷/失败不上抛/装配点） |

**关于「领取响应异常」的口径变更**：PR #242 原来写「已领过、部分失败和领取响应异常也补读」。审计后改为：**异常路径拿不到 `summary` ⇒ 未证明有新领取 ⇒ 不刷**。理由是「为一次响应丢失在每次点击时都回源 N 个账号」正是 P1-1 要消灭的放大形态；那一档由 TTL（120 秒）与面板「刷新积分」按钮兜住。

**变异验证**（每条都实测变红，随后 `git checkout --` 还原）：门控改回无条件 ⇒ claimed===0 与连点两条红；补读移回 busy 内 ⇒「补读在飞时按钮已可用」红；`cachedBalanceOf` 改回返回 `undefined` ⇒「上游总请求数必须是 1」红；去掉 auto-checkin 的强刷 ⇒「有新增领取 ⇒ 逐渠道触发一次强刷」红；去掉最小间隔 ⇒「一分钟内只强刷一次」红。

## 回归证据

新增 10 项页面行为用例，使用真实 JetHubPage、余额 RPC 与缓存，仅替换上游领取和余额数据；覆盖旧缓存、今日已领、响应丢失、余额刷新整批/单号失败、无目标/能力门控、部分领取失败、签到中切换渠道及在途查询。页面挂载使用既有 React hooks 替身，不能替代真实浏览器验收。

新增 13 项缓存行为用例，覆盖等待与保留、旧查询异常、调用时快照、账号/渠道隔离、并发屏障后的新查询共享，以及普通 force 去重。

有效红态：修复前页面回归 6 项失败，旧余额与缺失错误提示均复现；缓存两文件 11 failed / 74 passed。实现后页面新增 10 项通过、缓存两文件 85 项通过。npm run build:all 已通过，包含宿主 TypeScript、资源拷贝与客户端 esbuild。

完整验证命令：npm test -- --reporter=dot --maxWorkers=4，含 pretest 的测试类型检查。结果为 737 个文件：731 passed / 4 failed / 2 skipped；16,102 项用例：16,072 passed / 4 failed / 26 skipped。新增 23 项均通过，相关五文件共 194 项均通过，git diff --check 通过。

全量的四项失败分别位于 autoclawintl-zai-wiring.spec.ts（登录测试 5 秒超时）、monkeycode-http.spec.ts（代理测试 5 秒超时）、today.spec.ts（固定的 2026-12-10 到期日已过去）、token-ledger-account-wiring.spec.ts（固定的 2026-11-11 历史用量格不可见）。在系统临时目录建立原始提交 e7621e3c 的独立工作树，并使用相同配置复跑这四份测试：原始与当前代码均为 2 failed / 76 passed，共 78 项；两项日期用例同样失败，另外两项超时用例均通过。本轮不修改这些无关用例，也不将全量结果记为全绿。

## 生效与验收

自动化验证阶段只构建工作区 lib，未触发真实签到。后续按用户要求将宿主、客户端及运行资源部署至 Desktop、Web 两个 profile，每处 1,436 个构建文件均通过 SHA-256 校验；旧产物已备份，重启由用户操作。

部署后用户再次实机测试，反馈「功能正常了」。这证明本次用户路径已经恢复；并发边界及失败场景的覆盖来自上述离线回归，不扩大为所有渠道均已真机验证。

后续回归可先打开某渠道以形成旧缓存，再执行页头签到。确认有新领取时余额更新；今日已领时以真实查询结果为准；失败提示应区分领取失败与余额刷新失败。签到中切换渠道后，已处理渠道的余额仍应更新。
