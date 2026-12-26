# PR：新增「analyzeImage 识图工具」总开关，由用户决定是否注入上下文

```
feat(analyzeImage): 新增识图工具总开关，由用户决定是否注入上下文
```

---

## 一、为什么要加这个开关

`analyzeImage` 是**进程级全局注册**的工具（本插件注册的所有渠道共用同一份工具表），
因此它会被注入到**每一个**会话的上下文里。

对**不需要**这个工具的用户 —— 尤其是主模型自己就能收图的多模态模型 ——
这份「白送的工具」是纯开销，而且有两笔：

| # | 开销 | 说明 |
|---|---|---|
| ① | **上下文注入** | 工具声明（description + JSON Schema）每一轮都要随请求发出去，占上下文、占 token |
| ② | **多一步判断** | 模型每轮都要在「要不要调用这个工具」上做一次判断，多一次思考开销 |

两笔开销对「用不上它」的用户是**净损失**：既没换来能力，又抬高了成本与首字延迟。

⇒ 加一个开关，**由用户自己决定**需不需要它：需要的人打开（默认即是打开，与改动前
逐字节一致），不需要的人关掉，工具就**彻底不出现在上下文里**。

---

## 二、开关语义

**Jet Hub → 设置 →「analyzeImage 识图工具」**，默认**开**：

| 开关 | 效果 |
|---|---|
| **开**（默认） | 与改动前**完全一致**：工具按既有行为注册，随 codearts 文本模型的路由注入 |
| **关** | 工具**全局不启用**：从**所有**渠道的工具表里消失（模型看不到、调不到），也不会再产生工具声明注入 |

- **默认开**：本功能先于开关上线，默认开才与用户升级前看到的行为一致；
  关掉是显式动作（反过来「默认关」等于把在用的能力悄悄撤掉）。
- **热切换**：改完对**下一次请求**立即生效，无需重启。
- **落盘**：`$DSH_HOME/jet-hub/state.json` 的 `analyzeImageEnabled` 键，重启后保持。
- **与应急闸的区别**：环境变量 `DSH_DISABLE_ANALYZE_IMAGE` 是**进程启动即不注册**的
  应急闸（要重启才生效）；本开关是**运行时**总闸（改完即生效）。两者语义独立。

---

## 三、关键实现：为什么必须动「注册」，而不是「摘请求」

### 踩过的坑（第一版实现是错的，已推翻）

第一版想当然地认为：「在适配器层把 `options.tools` 里的这一项过滤掉，模型就看不到了」。
**这是错的。** 用户实测反馈：设置里明明关了，会话里模型仍被告知有 `analyzeImage` 可用。

### 根因（读宿主源码确认，非推测）

宿主发给上游的工具表**不是** `options.tools`：

```
agent-loop 的 preStep()
  └─ systemPrompt.assemble()          ← 从 tool registry 编译出 assembly.tools
       └─ ToolStep.capture(tools, agent)
            └─ tools.getAll(agent)     ← 工具表的真正来源
  └─ buildRequest(config, call, assembly.tools, …)   ← 真正发给上游的
       └─ dispatch(options)            ← 适配器在这里才拿到 options.tools
```

- `assembly.tools` 在 `systemPrompt.assemble()` 时就**已定稿**，比适配器 `dispatch` 早一整层；
  适配器看到的 `options.tools` 只是它的下游副本。⇒ 在 `dispatch` 里过滤，改不到上下文里
  已经注入的工具声明。
- 更关键的是 `buildRequest` 会比对工具表变化，给会话追加
  `developer/message`（`tool-addition` / `tool-removal`）—— **这条消息本身就是一次上下文注入**。

### 正确做法：关闭时「真的不注册」

宿主契约 `tools.register(tool): () => void` —— 返回值就是**精确撤销该工具**的 disposer。
利用这一点实现动态注册：

```
关闭  → 调 disposer 真正从注册表注销   ⇒ systemPrompt.assemble 编不到它 ⇒ 上下文里没有它
打开  → 重新注册                       ⇒ 下一次 assemble 又出现
启动  → 立即按当前设置对齐一次          ⇒ 关闭态下「根本不注册」，不存在先注册再撤的窗口
```

- 用独立的 `registered` 状态位判断「是否已注册」（而不是看 disposer 是否为 `undefined`）：
  宿主返回函数，但测试替身可能返回 `undefined`，否则会反复重注册。
- 设置写入后由 RPC 显式 `notifyAnalyzeImageEnabledChanged()` 通知注册层同步；
  订阅用 `ctx.effect(() => off)` 随 scope 卸载回收（本仓库既有纪律）。
- 通知时**单个订阅者抛错不牵连其余、也不上抛 RPC**：设置已落盘成功，不能因注册层
  异常让用户以为「保存失败」。

### 保留的两道纵深防御（不是替代上面那条）

| 判据 | 覆盖什么 |
|---|---|
| 适配器层逐请求摘除 `options.tools` | 「刚关掉、但本轮会话的工具表已固化」这类时序窗口；以及**非本插件注册**的 provider |
| 工具 `execute` 兜底拒绝 | PTC `run_code` 之类**直接点名调用**的路径 |

---

## 四、改动清单

### 宿主侧

| 文件 | 改动 |
|---|---|
| `src/analyze-image.ts` | 注册逻辑重构为 `syncRegistration()`：按设置动态注册/注销；`ToolRegistrar.register` 返回 disposer；启动即对齐 + 订阅变化 |
| `src/codearts-vision.ts` | 进程级开关读取器槽位（沿用 `setCodeartsImageModels` 先例，避免与 `AccountPool` 循环依赖）；`onAnalyzeImageEnabledChanged` / `notifyAnalyzeImageEnabledChanged` 订阅机制；`stripAnalyzeImageToolEverywhere`（无条件摘除）；模块头补「为什么必须动注册」的完整取证 |
| `src/index.ts` | `setAnalyzeImageEnabledReader(() => pool.analyzeImageEnabled())` 接线（传**函数**不传快照，保证现读） |
| `src/jet-hub-store.ts` | 状态键 `analyzeImageEnabled` + schema + `sanitizeAnalyzeImageEnabled` + `SettingsStore`/`FileStore` 读写两侧 + bootstrap 默认值 |
| `src/account-pool.ts` | 进程内副本、载入、**落盘载荷带键**（防整体替换抹键）、`analyzeImageEnabled()` / `setAnalyzeImageEnabled()` |
| `src/jet-hub-rpc.ts` | `analyzeImage.getEnabled` / `analyzeImage.setEnabled`（不做默认值猜测，回读落盘值，写后通知注册层） |
| `src/types.ts` | 三个 RPC 接口类型 |

### 客户端侧

| 文件 | 改动 |
|---|---|
| `plugin-src/client/jet-hub.js` | 设置页新增「analyzeImage 识图工具」一节，与「渠道原生搜索」开关逐字同构：不做乐观更新、读取失败降级为默认值并提示（多为宿主还是旧代码） |

### 文档与测试

| 文件 | 改动 |
|---|---|
| `README.md` | 新增 §2.8「analyzeImage 识图工具开关」：开关表、默认开理由、热切换、与应急闸的区别、落盘位置 |
| `tests/unit/analyze-image-toggle.spec.ts` | 新增 27 条：归一化、跨实例落盘、无关写入不抹键、读取器热切换、无条件摘除纯函数、**注册/注销热切换**、execute 兜底、RPC 接线 |
| `tests/unit/jet-hub-store.spec.ts` | 三处 `toEqual` 期望补新键 |

---

## 五、验证

- `pnpm typecheck` 通过；`pnpm build:all` 四步全过（host `tsc` + 资源拷贝 + client esbuild + bootstrap 同步）。
- 新增用例 **27 条全绿**；相关回归 390 条全绿（`analyze-image-toggle` / `codearts-analyze-image` /
  `codearts-analyze-image-scope` / `jet-hub-store` / `account-pool`）。
- **反向验证**（确认用例有牙，不是同义反复）：
  - 把开关读取器改成恒 `true` → 6 条变红；
  - 把落盘载荷里的 `analyzeImageEnabled` 键删掉 → 「无关写入不抹键」变红；
  - 把注册改回「无条件注册」→ 「关闭态不注册」「热切换注销」变红。
- **真实 disposer 语义模拟**（用构建产物跑）：
  ```
  关闭态启动  → 注册表 []
  打开        → ['analyzeImage']
  再关        → []
  重复通知    → 不产生重复注册
  ```
- 全量 17601 条：15 条失败，**逐文件与改动前基线核对一致**，全部是 Windows 路径分隔符 /
  进程级 `HTTP_PROXY` 环境变量这类与本改动无关的环境问题（共 8 个文件，均为改动前既有失败）。

---

## 六、影响面

- **默认行为零变化**：开关缺键 ⇒ 启用，与改动前逐字节一致；老文档不需要迁移。
- **只在用户显式关闭时**才有行为差异：工具从注册表注销，上下文里不再出现该工具。
- 与现有 `nativeWebSearchEnabled` / `sessionBalanceEnabled` 等开关的存储与 RPC 范式完全同构。
