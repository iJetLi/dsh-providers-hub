# feat(trae): 默认切换官方客户端 `create_agent_task` 对话协议，兼容加密体、工具与图片（#292 第 ② 步）

关联 issue：#292。按维护者在 #292 评论里建议的第 ② 步提交（第 ① 步「错误分类 + 快速失败」作为独立 PR 提交，本 PR 不依赖它）。

> **独立性说明**：本 PR **直接基于上游 `master`（`a1c2ba35`）**，不依赖第 ① 步 PR 也能独立编译、测试与真机运行；与第 ① 步 PR（错误分类 + 快速失败）改动区域正交，两者合入顺序任意。若两 PR 都合入，`legacy` 回退路径也会自动享受第 ① 步的 `access_rejected` 快速失败。

## 1. 结论先行：默认通道切换已在本机 3 个真实账号上全量真机验证

- **旧通道 `POST /api/agent/v3/llm_utils_chat`**（明文 JSON、`User-Agent: Trae/0.1.52`）：本机 3 个 Trae CN 账号（1 个 Lite 会员、2 个免费未充值）× 3 个模型共 **9/9 返回 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`**，12 组头部/参数变体 **12/12 全 403**（设备号已是 uid 派生 15 位纯数字、`X-Uid` 已带）。同账号在 12-21（336 次 0 错）/ 12-22（81 次 0 错）仍正常，本机自 2026-12-23T17:53:23Z 起转为 100% 拒绝。
- **新通道 `POST /api/agent/v3/create_agent_task`**（官方桌面客户端 3.4.38 对话协议，AES-256-GCM 加密体）：同一批账号 **9/9 HTTP 200 正常出字**。
- 用本 PR（独立基于 master `a1c2ba35`）编译后的 `lib/`（先 `npx tsc -p tsconfig.json` 确保产物新鲜）在本机真实凭据上跑 `TraeAdapter.stream()`（默认 `chatTransport` 未传，走新默认通道），**8 组真机场景全部通过**：`create_agent_task` 调用 8 次、`llm_utils_chat` 调用 **0** 次（另有第 4 组图片触发的 3 次对象存储上传请求）：

| # | 场景（真实上游，非 mock） | 耗时 | 实际观测结果 |
|---|---|---|---|
| 1 | `deepseek-v4.1-flash-1214` 纯文本 | 1269 ms | 正确回复「链路正常」 |
| 2 | 1214 声明 `get_weather` 工具 | 2295 ms | 产出 `get_weather({"city":"杭州"})`，`finishReason = tool-calls` |
| 3 | 1214 回传工具结果（19°C 多云） | 1196 ms | 直接回答「杭州当前气温 19°C，多云。」，`finish = stop`，**不再重复调工具** |
| 4 | 64×64 纯红 PNG 图片问答 | 1754 ms | 走完整上传链路（`get_resource_upload_url` → PUT 带 `Content-CRC32` → commit），正确答出「红色」 |
| 5 | `kimi-k3.2-flash` 纯文本 | 1310 ms | 正确回复「收到」 |
| 6 | `glm-5.1` 纯文本 | 1096 ms | 正确回复「收到」 |
| 7 | 多步任务第 1 步（读 `/tmp/a.txt` 再写 `/tmp/b.txt`） | 3006 ms | 调用 `read({"path":"/tmp/a.txt"})` |
| 8 | 多步任务第 2 步（回传 read 结果 `hello trae 42`） | 2774 ms | 正确发起下一步 `write({"path":"/tmp/b.txt","content":"hello trae 42"})`（内容与路径完全一致，仅 JSON 字段序差异），不重复 `read` |

## 2. 为什么选 `create_agent_task` 而不是 `v5/generate`

调研过社区提到的两条路（含 `xunianooo/All-in` #44 与 `trae2api-hub` 等 MIT 实现），真机对比后排除 `v5/generate`：
- `v5/generate` 在 `solo_agent_remote` 模型（如 `deepseek-v4.1-flash-1214`）上挂载业务 MCP 工具时，服务端 `metadata` 把 `allowed_tool_names` 强制为 `["ToolSearch"]`（`dynamic_tool_loading_cn_defer_execute` 云端延迟加载），模型只调云端 `ToolSearch` 然后以 `finish_reason="tool_calls"` 结束本轮，**不返回业务工具调用**；
- 把工具结果以无状态文本内联回传还会让模型重复调同一工具；
- 而 `create_agent_task`（`agent_type: "solo_agent"`）配合 `mcp_tool_list` + 末尾工具结果引导尾注后，业务工具调用与多步推进都稳定正常。

## 3. 代码来源与许可证（严格合规）

- `src/trae-agent-task-wire.ts`：线协议构造与事件解析移植自 `magpie-community/plugins` 仓库（npm 包 `@magpie-community/opencode-trae-auth`）的 `packages/trae/agentv3.mjs`。
  - **许可证**：**MIT License**，`Copyright (c) 2026 magpie-community contributors`。完整 MIT 许可原文已原样保留在 `src/trae-agent-task-wire.ts` 文件头部注释里。
  - 参考 commit：`26a436625712ad6693806c4cad6dc6766fff552c`（2026-12-23）。
- 图片上传三步流程参考 `shuishuipingan/trae2api-hub` 的 `trae_agent_v3.py`（同为 **MIT License**），在本仓库独立用 TypeScript 实现（复用本仓库 `crc32Hex` 与请求头构造函数）。

相对参考实现的**四处刻意改动**（每一处都有行为测试）：
1. **不导出上游的 `v3Headers`，请求头统一在本仓库 `src/trae-agent-task.ts` 经 `traeSOLOHeaders` 展开派生**：
   - 这样设备号天然是仓库标准的 `deriveDeviceId15(uid)` 15 位纯数字、`X-Machine-Id` / `X-Uid` 与仓库一致、支持 `DSH_TRAE_ROTATE_MACHINE_ID` 的 `machineIdGeneration`；
   - 同时满足 `tests/unit/trae-device-id.spec.ts` 出站点③ 的字面量守卫——**新文件（含注释）零次出现 `X-Device-Id` 字符串字面量**，也不破坏 `src/trae.ts` 内精确匹配数（`trae-device-id.spec.ts` 全绿）。
2. **`mergeArgs` 增加原始字符流拼接**：上游只支持逐 key 片段合并，实测上游 `tool_call.arguments` 也可能按任意字节/字符位置切分 JSON（如 `{"city":"北` + `京"}`），现在先拼接整体 `JSON.parse`，失败再走逐 key 合并。
3. **`unwrapCall` 增加 `client_<tool>` 前缀纠偏**：模型偶尔不经过 `run_mcp` 而直接以 `mcp_tool_list` 里的 `full_label`（`client_xxx`）发起 `tool_name` 调用，只要去掉 `client_` 后在已声明工具集合内就还原为业务工具名。
4. **错误与冷却边界收紧（不伪造 4011）**：见第 5 节。

## 4. 协议与桥接设计要点

### 4.1 加密与出站请求体
- **AES-256-GCM**：根密钥 32 字节的前 8 字节与 8 字节随机 `salt` XOR，派生每次请求的 key；`salt` hex（16 字符）放请求头 `X-Request-Pin`；12 字节随机 `nonce`；AAD = `String(unixSeconds)`（与请求头 `X-Requested-At` 严格一致）；密文为 `base64(nonce || ciphertext || tag)`。单测用 `node:crypto` 独立按 pin/at 解密验证（不止依赖 `unseal` 自证）。
- **固定体字段**：`agent_type: "solo_agent"`、`function: "solo_agent"`、`config_name = model_name = model.split("__")[0]`、`session_type: "side_chat"`、`permission_profile_id: "auto_approval"`；常规 `mode_type: 2`，`maxMode` 时 `mode_type: 1` + `model_selection_strategy: "max"` + `model_auto_selection`（复用 `traeMaxModeFields`）。
- `system` 提取进 `raw_rules`（`SYSTEM_INSTRUCTIONS.md`）；工具放 `mcp_tool_list`（`server_name: "client"`），`mcp_tool_name` 传 **map** `{ client: [names...] }`（传数组上游 400）；根级 `input_schema` 保证 `type: "object"`。

### 4.2 工具结果回传防重调尾注
`deepseek-v4.1-flash-1214` 在拍平文本历史里看到 `Tool result (...)` 后容易原参数重调同一工具。本实现把 `TOOL_RESULT_FOLLOWUP_NOTE` 放在 prompt **最末尾**（`toolNote` 之后），同步写回 `query`、`user_input.query`、`user_input.messages`、`render_context.variables`（`input`/`raw_input`）四处，明确要求「已完成工具结果不要同参重调，信息足够直接纯文本回答，确需推进下一步才调其它工具」。真机第 3、8 组就是这条的直接证据。

### 4.3 图片上传
从 `openaiBody.messages` 中的 `image_url`（data URL，已由 adapter 原有的 `readImage` 图片提升逻辑准备好）解码字节，执行：
1. `POST /api/ide/v1/get_resource_upload_url`（`{targets: ["<uuid>.<ext>"], biz_type: "image"}`）；
2. `PUT <upload_host>/<store_uri>`，带 `Authorization`、`Content-CRC32`（8 位 hex CRC32）、`Content-Type`；
3. `POST /api/ide/v1/commit_resource_upload_result`（best-effort）。

**缓存与安全边界**：`image_id` 与上传账号绑定，进程内缓存 key 为 `${uid}:${sha256(bytes)}`（有界 LRU，上限 2048），**绝不跨账号复用**；图片项在 `user_input.messages` / `query` 中的顺序与 prompt 文本里的 `[Image #N]` 编号严格一致（已用盲测顺序对调验证）。图片上传期间的 fetch 复用 `this.fetchImpl` 并传 `signal`（取消可中断）。

### 4.4 复用 `consumeSse` 而不是重写流消费
桥接 `openAgentTaskStreamResponse` 把上游 agent SSE 实时转译成 SOLO SSE（`event: output` / `token_usage` / `done` / `error`）包在 `Response` 里，**交回原 `TraeAdapter.consumeSse`**：
- DSML 工具格式归一化、思考死循环守卫、空白思考抑制、工具参数校验、`resolveEmptyResponseReason` 等全部自动生效；
- `thought` 事件**正文取 `d.thought`**（`reasoning_content` 才是思考），单测和变异都专门锁了这一点；
- `token_usage` 映射成平铺字段（`traeUsageFromTokenUsage` 只读平铺），并补出 `reasoning_tokens`；
- `openaiBody` 深拷贝（`structuredClone`）后再交给 `transformToSOLOBody`：原函数内部会把共享 `tool.function.parameters` **原地改写成 JSON 字符串**，若不深拷贝，同一会话的后续轮次或并发分支里的工具 schema 会被污染成字符串（变异 M10 专门验证了这一点）。

## 5. 错误分类与冷却边界（对照 AGENTS.md §5.1「类别→动作」表）

不照搬参考实现里「出错就报 4011」的做法。桥接层在**产出第一段可见内容之前**先预读缓冲：

| 上游情形 | 桥接动作 | 外层结果 | 写冷却？换号？重放？ |
|---|---|---|---|
| HTTP 非 2xx | 原 status + 原 body 透传 Response | 交 `stream()` 既有 `!response.ok` 路径（合并第 ① 步 PR 后 `access_rejected` 会直接快速失败） | 按既有分类处理 |
| 预缓冲内收到**带结构化数字 code**（如 4011 / 1005 / 4008）的 `error` 事件 | 返回 HTTP 200 SOLO `event: error {code, message}` | `consumeSse` 抛 `TRAE_ROTATABLE_STREAM_ERROR` 哨兵 | 沿用既有 `TRAE_STREAM_ERROR_KINDS`：4011 写 60s soft-rate 冷却并换号（与流内 4011 规则一致） |
| 预缓冲内**无 code** 报错 / 未收到 `turn_completion` 就断流 / 空回答 | **抛 `LlmError("SERVER")`**（不伪造 4011！） | `stream()` 原样上抛（`isTransportError` 不把 `SERVER` 文案误判为断连） | **绝不写 60s 冷却、绝不因假 4011 换号** |
| **已产出可见内容后**流中断（无 `turn_completion`） | 有 code 发 SOLO `event: error`；无 code `controller.error(LlmError SERVER)` | 报错终止本轮 | **绝不重发请求**（不重复扣费、不重复拼正文） |

## 6. 开关与兼容性

- **默认开启** `create_agent_task`。回退方式（二选一，优先级从高到低）：
  1. 适配器选项 `chatTransport: "legacy"`（或 `"agent-task"` 强制新通道）；
  2. 环境变量 `DSH_TRAE_CHAT_TRANSPORT=legacy`（兼容 `llm_utils_chat` / `off` / `0`，忽略大小写和首尾空格）。
- **既有单测适配方式**：原本断言 `llm_utils_chat` URL、SOLO 请求体形（如 `max_tokens`/`reasoning_effort`）、15 位设备头、`AUTH` 分类等旧线协议行为的 10 个既有测试文件，在构造 `TraeAdapter` 时统一显式传入 `chatTransport: "legacy"`，**保留原有断言逐字不动**，继续守护 legacy 通道不退化。
- 新增测试覆盖默认（不传 `chatTransport`）时的行为；另加一条 `chatTransport: "legacy"` 时确实请求 `llm_utils_chat` 的对照测试。
- 注意：AGENTS.md 6.2 说明宿主侧 `lib/` 不热重载，升级本 PR 后需重建并重启 DSH（web / desktop profile）生效。`create_agent_task` 的头与加密实现都在新增的 `src/trae-agent-task*.ts`，不涉及 `plugin-src/client/`。

## 7. 测试与变异反向验证

- **新增测试文件**：
  - `tests/unit/trae-agent-task.spec.ts`（**22 例**，全部行为级 mock 注入 `fetch`，零真实网络；已加入 `tsconfig.tests.json` include）：
    - 设备头继承与 15 位派生校验（断言不含 32hex 原始 `device_id`）、`X-Request-Pin`/`X-Requested-At` 与 AAD 加解密往返（用 `node:crypto` 独立解密）；
    - 模型名 `__dev`/`__max` 后缀剥离、`maxMode` 字段、env/选项开关优先级矩阵；
    - 工具 schema object 归一、`mcp_tool_name` 为 map、`toolChoice` 透传；
    - `adapter.stream` 端到端：验证传给上游的 `mcp_tool_list.tools[].input_schema` 仍是 object（防 `transformToSOLOBody` 原地污染）、`run_mcp` 解包、`client_xxx` 纠偏、`thought` 正文与 `reasoning` 增量分离、usage（含 `reasoning_tokens`）、工具结果尾注在四处同步且不残留旧 prompt；
    - 图片上传：URL 获取、PUT 的 `Content-CRC32` 与原始字节校验、commit、缓存按 uid 隔离（同 uid 二次命中不重复上传、换 uid 重新上传）、图片顺序与 `[Image #N]` 对应；
    - 错误矩阵：预缓冲 4011 → 外层写冷却换号；无 code 断流 → `SERVER` 且不写任何 `modelRateLimits`、不换号；产出后断流 → 报错且 fetch 仅 1 次不重放；
    - 开关回退：`chatTransport: "legacy"` 与 `DSH_TRAE_CHAT_TRANSPORT=legacy` 确实打到 `llm_utils_chat`。
- **类型检查与测试实跑**：
  - `npx tsc -p tsconfig.json --noEmit`：0 诊断；
  - `npx tsc -p tsconfig.tests.json --noEmit`：0 诊断；
  - 独立 PR2 分支（不含 PR1）下 12 个 Trae 与相关守卫测试文件：**415/415 全过**（若与第 ① 步 PR 合并后一并运行则为 13 个文件 **426/426 全过**）；
  - 全量 `npx vitest run tests/unit --maxWorkers=4`（在本独立 PR2 分支实跑）：**17178 例中 17146 通过、26 skipped、6 失败**；6 个失败分布在 5 个与本改动无关的文件（`doubao-aggregate` 1、`magicrew-browser-login` 1、`magicrew-local-browser` 1、`monkeycode-browser-login` 1、`rail-pinned-aggregate` 2——small-icu 缺拼音 collation），前 4 个已在未改动 master（`a1c2ba35`）基线单独复跑确认同样失败，**Trae 相关 0 失败**。
- **变异反向验证（12 个变异，12/12 全部检出，每次恢复并核对 sha256 一致）**：

| 编号 | 植入的缺陷 | 检出情况 |
|---|---|---|
| M1 | 删掉工具结果末尾尾注 | 检出 |
| M2 | `run_mcp` 不解包还原业务工具名 | 检出 |
| M3 | `client_` 前缀不剥离 | 检出 |
| M4 | `mergeArgs` 不拼接按字符切分的 JSON 片段 | 检出 |
| M5 | `thought` 事件正文误取 `d.response`（丢正文） | 检出 |
| M6 | 无 code 提前断流伪造 4011 写冷却 | 检出 |
| M7 | `DSH_TRAE_CHAT_TRANSPORT=legacy` 环境开关失效 | 检出 |
| M8 | adapter 默认改回 `llm_utils_chat` 旧通道 | 检出 |
| M9 | 出站设备头改回 32hex 原始 `device_id` | 检出 |
| M10 | `openaiBody` 改浅拷贝导致工具 schema 被 `transformToSOLOBody` 原地序列化成字符串 | 检出 |
| M11 | 图片 PUT 去掉 `Content-CRC32` 头或字节不匹配 | 检出 |
| M12 | 丢掉 `reasoning` 思考增量 | 检出 |

## 8. 影响面与后续维护提示

- 改动集中在 `trae` 渠道：`src/trae-adapter.ts` 增加可选 `chatTransport` 与 `rawOpenaiBody` 透传，`send()` 按开关分流到 `openAgentTaskStreamResponse`；旧 `llm_utils_chat` 代码原样保留作回退。
- 新增 `src/trae-agent-task-wire.ts`（MIT 移植，含完整许可声明）、`src/trae-agent-task.ts`（本仓库桥接），以及协议笔记 `docs/agent-notes/trae-agent-task.md`（含「为什么不走 v5」「为什么无 code 断流不能伪造 4011」「设备头字面量守卫」等踩坑记录），同步更新 `AGENTS.md` 第 7 章索引与 `docs/agent-notes/README.md`。
- 若上游未来调整 `X-App-Version` 客户端版本门槛，只需改 `src/trae-agent-task.ts` 顶部的 `V3_CLIENT` 常量（版本与版本号成对）。
- 文档与笔记按仓库约定用中文、按符号名引用不引用行号。