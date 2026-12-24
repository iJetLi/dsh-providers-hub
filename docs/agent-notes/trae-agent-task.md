# TRAE `create_agent_task` 官方客户端对话协议（issue #292 PR2，2026-12-24）

> 本文记录把 TRAE 默认对话通道从 `/api/agent/v3/llm_utils_chat` 切到官方桌面客户端
> `/api/agent/v3/create_agent_task` 的实测依据、线协议形状、实现边界与反直觉陷阱。
> 相关笔记：`docs/agent-notes/providers-trae.md`。（若同时合入错误分类小步 PR，HTTP 403 JSON `access_rejected [U002]` 还会额外走快速失败，不刷 token、不写冷却；本 PR 独立不依赖它。）

## 1. 为什么必须换端点（实测事实，非猜测）

- 旧接口 `POST {agentHost}/api/agent/v3/llm_utils_chat`（`User-Agent: Trae/0.1.52`、`X-App-Version: default`、明文 JSON body）：
  - 本机 3 个账号（1 个 Lite 会员、2 个免费未充值）× 3 个模型（`deepseek-v4.1-flash-1214`、`kimi-k3.2-flash`、`minimax-m4`）在 2026-12-23T20:07Z 复测 **9/9 返回 HTTP 403 JSON `{"code":4011,"message":"access_rejected [U002]"}`**（48 字节，`application/json`，不是 SSE，55~71ms 即拒）。
  - 12 组头部与参数变体（官方 SOLO UA、`function` 切换、轮换 machine_id、15 位数字设备号、`X-Uid` 等）**12/12 全 403**，共 21/21 全拒。同账号同日早些时候的同端点请求仍有成功记录，说明这是上游对该明文端点/客户端形态的灰度或分批端点级拒绝，不是账号封禁、不是凭证过期、也不是传统按量限流。
- 同一批账号同一时刻改打 `POST {agentHost}/api/agent/v3/create_agent_task`：**9/9 HTTP 200 正常出字**。

## 2. 与 `/api/agent/v5/generate` 的取舍（重要：不要盲走 v5 的 MCP 延迟加载老路）

- 社区在 issue #44（`xunianooo/All-in`）等仓库记录过两条替代路径：`/api/agent/v5/generate` 与 `/api/agent/v3/create_agent_task`。
- 真机实测 `v5/generate` 在 `solo_agent_remote` 模型（如 `deepseek-v4.1-flash-1214`）上挂载业务 MCP 工具时，服务端 `metadata` 会把 `allowed_tool_names` 限制成 `["ToolSearch"]`（模型 `dynamic_tool_loading_cn_defer_execute` 云端延迟加载），模型只调云端 `ToolSearch` 然后以 `finish_reason="tool_calls"` 结束本轮，**不会返回业务工具调用**；把工具结果以无状态文本内联回传还会诱导模型重复调同一个工具。
- `create_agent_task`（`agent_type: "solo_agent"`、`function: "solo_agent"`）把工具放进 `mcp_tool_list` 后，模型直接发起 `run_mcp`（或 `client_<tool>`）工具调用，客户端在本地执行工具结果后再发一轮即可继续推进多步任务，且支持图片。因此本实现选 `create_agent_task`。

## 3. 加密体与设备头

- **AES-256-GCM**：
  - 固定根密钥（32B）：源码中以**掩码分片（逐字节 XOR 掩码后 base64）**存储、运行时还原，不写连续十六进制明文（2026-12-24 用户要求；仅提高随手复制的门槛，不是安全边界）。
  - 每次请求生成 8 字节随机 `salt`（hex 后 16 字符作为请求头 `X-Request-Pin`），实际密钥 = 根密钥**前 8 字节**与 `salt` 逐字节 XOR + 根密钥后 24 字节。
  - 12 字节随机 `nonce`；AAD = `String(unixSeconds)`（与请求头 `X-Requested-At` 完全一致）。
  - 密文传输格式：`base64(nonce || ciphertext || authTag)`，`Content-Type: application/json` 不变。
  - 验证方法：`unseal` 单测做加解密往返，并用 `node:crypto` 独立按 `pin` / `at` 解开线上抓到的真实请求体验证字段结构。
- **请求头**：
  - 直接复用 `traeSOLOHeaders(credential, product, true, machineIdGeneration)` 产出设备号（uid 派生 15 位纯数字）、机器指纹（`X-Machine-Id`）与账号身份头（`X-Uid`、`Authorization` 等）。
  - 再覆盖桌面客户端 3.4.38 头：`User-Agent: TraeClient/TTNet`、`App-Version` / `X-App-Version` / `X-Ide-Version: 3.4.38`、`X-Ide-Version-Code` / `X-App-Version-Code: 20261124`、`X-Device-Type: windows`、`X-Harness: 1`、`X-Bridge-Transport: aha` 等，并附 `X-Request-Pin` / `X-Requested-At`。
  - ⚠️ **设备头源码守卫红线**（`tests/unit/trae-device-id.spec.ts` 出站点③）：`src/` 下除 `trae.ts` 外任何 `.ts` 文件（含注释）都不得出现该设备头完整字符串字面量。因此 `buildAgentTaskHeaders` 一律从 `traeSOLOHeaders(...)` 展开继承，绝不自己手写该头键名。

## 4. 请求体要点与模型/工具约定

- 固定与映射字段：`function = channelFor(model)`，`agent_type` 对 `code_reviewer` 通道发 `"code_reviewer"`、其余对话通道发 `"solo_agent"`，`agent_version: "v3"`，非 Max 模式显式 `mode_type: 0`（避免服务端按 `__max` 变体策略选模型而报 4001），`maxMode` 时直接调用并展开 `traeMaxModeFields` 全 6 字段（`mode_type: 1`、`model_selection_strategy: "max"`、`model_auto_selection`、`context_window_size`、`prompt_max_tokens`、`max_tokens`）；`session_type: "side_chat"`、`permission_profile_id: "auto_approval"`、`config_name = model_name = model.split("__")[0]`。
- `system` 消息放进 `raw_rules`（`file_path: "SYSTEM_INSTRUCTIONS.md"`，`rule_type: "always_apply"`），其余消息经 `flatten` 拍平为 `User: ...` / `Assistant: ...` / `Tool result (call_id=..., name=...): ...` 文本。
- **工具挂载**：
  - `mcp_tool_list: [{ server_name: "client", defer_loading_server_name: "client", tools: [{ name, full_label: "client_"+name, description, input_schema: JSON.stringify(schema) }] }]`；
  - `mcp_tool_name` **必须是 `{ server_name: [names...] }` 的 map**（传数组上游报 400），无工具时为 `{}`；
  - 根级 `input_schema` 必须归一为 `type: "object"`（非 object 根级或缺 `properties` 会在上游报 4027 参数错）；
  - prompt 末尾拼 `toolNote`：指导模型通过 `run_mcp` 传 `server_name: "client"`、`tool_name: <业务工具名>` 调用。
- **回包解析（极易踩错字段！）**：
  - `thought` 事件里 **`d.thought` 是正文**，`d.reasoning_content` 才是思考（`output` / `message` 事件正文取 `d.response ?? d.content`）；
  - `tool_call` 事件按 `toolcall_id || tool_call_id || id` 聚合，同一工具参数可能按任意字符边界切成多段 JSON 字符串，也可能是 Trae 的逐 key 累积片段：`mergeArgs` 先尝试整体拼接后 `JSON.parse`，失败再走按 key 拼接；
  - 解包 `run_mcp` 的 `{ server_name, tool_name, args }` 还原真实工具名与参数（`args` 若是字符串再 `JSON.parse` 一次）；若模型直接以 `client_<name>` 作为工具名调用且去掉前缀后在已声明集合里，同样剥掉 `client_` 前缀；
  - 结束：收到 `turn_completion` / `done` / `chat_done` 才算正常结束（`finish_reason`：`end_turn`/`stop`→`stop`、`tool_use`/`tool_calls`→`tool_calls`、`max_tokens`→`length`）。

## 5. 工具结果回传「重复调同一工具」的坑与尾注修法

- 现象：把上一轮工具结果以 `Tool result (...)` 文本放进历史后，`deepseek-v4.1-flash-1214` 很容易**原参数再调一次同一个工具**，陷入重复调用。
- 实测解法：当消息含工具结果时，把 `TOOL_RESULT_FOLLOWUP_NOTE` 追加到 **prompt 最末尾**（必须在 `toolNote` **之后**），并同步写回 `query`、`user_input.query`、`user_input.messages`、`render_context.variables`（`input` 与 `raw_input`）四处。尾注明确告知工具结果已完成、不要以相同参数重调同一工具、信息足够就直接用纯文本作答。
- 实测对照（真机，1214）：
  - 加尾注前：回传天气结果后重复调 `get_weather`；
  - 加尾注后：单工具天气结果直接回答「杭州当前气温 19°C，多云。」；多步任务（先 `read` `/tmp/a.txt` 拿到结果后）正确推进到下一步 `write` `/tmp/b.txt`（内容含读到的 `hello trae 42`），不重复 `read`。
- 注意：**不要**把历史 assistant 消息里的工具调用名改写成 `run_mcp`（实测改写反而诱导重调，保持原工具名即可）。

## 6. 图片上传链路与顺序对应

- `llm_utils_chat` 直接塞 base64 data URL，而 `create_agent_task` 的 `user_input.messages` 图片项需要 `image_id`，必须先上传到对象存储：
  1. `POST {agentHost}/api/ide/v1/get_resource_upload_url`，body `{ targets: ["<uuid>.<ext>"], biz_type: "image" }`（头复用身份头、去掉一次性 `X-Request-Pin`/`X-Requested-At`）。响应可能包在 `Result` / `result` / `data` 里，取 `store_infos[0]` 的 `store_uri`、`auth`、`override_resource_id` 与 `session_key`、`upload_hosts`。
  2. `PUT <upload_host>/<store_uri>`（若 `store_uri` 本身是完整 URL 就直接用），头带 `Authorization: <auth>`、**`Content-CRC32: <8位hex CRC32>`**、`Content-Type: <mime>`，body 为原始字节。
  3. `POST {agentHost}/api/ide/v1/commit_resource_upload_result`（best-effort，失败不影响已上传对象），取 `override_resource_id || store_uri` 作为 `image_id`。
  - 上传缓存按 `uid + sha256(bytes)` 做进程内有界 LRU（上限 2048）：**`image_id` 与上传账号绑定**，不同账号必须各自上传，不可跨号复用 `image_id`。
- **编号对应**：文本中的 `[Image #1]`、`[Image #2]` 与 `user_input.messages` / `query` 里图片项的**数组先后顺序**一一对应（盲测交换 `image_id` 顺序后模型描述的图片顺序随之互换，已证实）。

## 7. SSE 桥接与 `consumeSse` 的契约边界

- 桥接层 `openAgentTaskStreamResponse` **把上游 agent SSE 实时转译回 SOLO SSE**（`event: output` / `token_usage` / `done` / `error`），塞进 `Response` 交还原有的 `TraeAdapter.consumeSse` 消费。
  - 好处：DSML 工具格式纠偏、死循环守卫、空白思考抑制、参数合法性校验、`resolveEmptyResponseReason` 等既有成熟逻辑 **100% 复用**，不重写第二份。
- **预缓冲策略（防错误重放与误写冷却）**：
  - 在 yield 第一段可见内容（非空正文 / 非空白思考 / 工具调用）之前先预读缓冲：
    - 若遇到带**结构化数字 code**（4011 / 1005 / 4008 等）的上游错误 → 返回 HTTP 200 的 SOLO `event: error {code, message}`，交 `consumeSse` 既有 `TRAE_ROTATABLE_STREAM_ERROR` 逻辑换号并写对应冷却（此时 `gotAnyContent` 为 false，换号安全）；
    - 若遇到**无结构化 code** 且属于空回答 / 未收到 `turn_completion` 提前断流 → 返回 HTTP 200 空 SSE 流，交 `consumeSse` 触发同账号一次空响应重试（不换号、不写冷却）；
    - 若遇到**无结构化 code** 的显式错误 → **直接抛 `LlmError(..., "SERVER")`**，**绝不伪造 4011**（伪造 4011 会把无辜账号写进 60s 冷却并触发无效换号）。
  - 一旦已经产出可见内容后流中断：带 code 的发 SOLO `event: error`（`consumeSse` 在 `gotAnyContent` 后不重放），无 code 的直接 `controller.error` 抛 `SERVER`，**绝不重放请求**（防重复扣费与重复正文拼接）。
  - 上游 HTTP 非 2xx：保留原 HTTP status 与 body 返回，交 `stream()` 既有 `!response.ok` 路径处理（PR1 #293 的 `access-rejected` 分类已合入：端点拒绝会自动走快速失败）。
- `token_usage` 映射成 SOLO 的**平铺** `prompt_tokens` / `completion_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens` / `reasoning_tokens`（`reasoning_tokens` 兼容从 `completion_tokens_details.reasoning_tokens` 取值），因为 `traeUsageFromTokenUsage` 只读平铺字段。

## 8. 开关与回退

- 默认启用 `create_agent_task`。
- 环境变量 `DSH_TRAE_CHAT_TRANSPORT=legacy`（兼容 `llm_utils_chat` / `off` / `0`，忽略大小写与首尾空格）切回旧 `llm_utils_chat` 明文通道。
- 适配器选项 `chatTransport: "agent-task" | "legacy"` 可显式指定（优先级高于环境变量，供测试与特殊调用方固定通道）。
- 仓库内断言 `llm_utils_chat` 线协议形状的既有单测已显式传 `chatTransport: "legacy"`，原有用例语义零改变。

## 9. 许可证与代码来源

- `src/trae-agent-task-wire.ts` 的线协议构造与事件解析参考自 `magpie-community/plugins`（包 `@magpie-community/opencode-trae-auth`）的 `packages/trae/agentv3.mjs`，**MIT License**，`Copyright (c) 2026 magpie-community contributors`（完整 MIT 许可声明已原样保留在该文件头部注释中）。
- 相对上游 `agentv3.mjs` 的改动：
  1. 改写为 TypeScript 严格类型并通过 `tsc`；
  2. **删除上游文件内的 `v3Headers` 导出**，请求头统一在本仓库 `trae-agent-task.ts` 经 `traeSOLOHeaders` 派生，以符合本仓库设备头单点守卫（设备号形态、轮换 machine_id 完全对齐）；
  3. `mergeArgs` 增加原始 JSON 字符流拼接容错（上游仅按 key 片段合并，遇到按字符切分的分片会丢参数）；
  4. `unwrapCall` 增加 `client_<name>` 直接调用的前缀还原。
- 图片上传流程参考 `shuishuipingan/trae2api-hub`（同为 **MIT License**）的 `trae_agent_v3.py` 实现，并独立用 TypeScript 编写（复用本仓库的 `crc32Hex` 与请求头构造函数）。
## 10. review-294 复审修订（2026-12-24）

- **B（生成参数与预算）**：真机探针证实 `create_agent_task` 服务端忽略 `max_tokens` / `temperature` / `stop`（探针发 `max_tokens=30`、`stop=[","]`，模型仍输出 230–320 token）。桥接层如实处理：① Max 模式直接复用 `traeMaxModeFields(maxContextWindow, maxModeOutputTokens)` 全字段写入（`mode_type`/`model_selection_strategy`/`model_auto_selection`/`context_window_size`/`prompt_max_tokens`/`max_tokens`）；非 Max 模式显式 `mode_type=0` 并清除 max 字段；② 把 `clampTraeMaxTokens` 与 session-title `titlePlan` 抬预算后的 `maxTokens` 同时写入 `max_tokens` 字段与 prompt 尾部英文软预算提示；③ 不伪造 `temperature` 下发，`stop` 仍由桥接 `stop` 截断 + 消费端 `isProseTruncatedByStopString` 守卫；④ 9 个既有 spec 文件（11 处）保留 legacy 标注测旧协议，同时在 `tests/unit/trae-agent-task.spec.ts` 镜像默认 agent-task 路径的 session-title / maxMode / blank-reasoning / EMPTY_RESPONSE / TOOL_ARGS_INVALID / REASONING_LOOP 止损 / 出站点设备头守卫。
- **C（通道映射）**：上游实测 `create_agent_task` 按 `agent_type` 查找 Function 配置（报错体 `config opt.Function` 等于 `agent_type` 值）。桥接发送 `function = channelFor(model)`；`agent_type` 为 `code_reviewer` 通道时发 `code_reviewer`、其余对话通道统一发 `solo_agent`（经全目录 41 模型实测：`chat_v3`/`solo_coder`/`builder_v3`/`solo_work_lite` 等目录模型以 `agent_type=solo_agent` 均 200 出字；直接把 `agent_type` 设成 `chat_v3` 会触发 `__max` 变体选择失败 4001，`git_ai`/`multimodal` 作 `agent_type` 报 5100000 unsupported agent）。目录中 `git_ai` 与 `multimodal` 两个非对话专用通道模型（`doubao-2.0-mini`、`multimodal_image_kimi-k2.5`）上游 agent 协议明确不支持对话，且旧 `llm_utils_chat` 同样被 403 `access_rejected [U002]` 拒绝，桥接对这两个通道本地抛 `INVALID_REQUEST`（422）说明原因、不浪费上游请求。
  - 全目录 41 模型真机实测（`function = channelFor(model)`）：39/41 在 `create_agent_task` 返回 HTTP 200 并出字（Lite 会员号 39/41，免费未充值号对 `chat_v3`/`solo_coder`/`builder_v3`/`solo_work_lite`/`code_reviewer`/`code_review_summary` 代表模型交叉验证全 200）。仅上述 2 个专用通道模型返回流内 `4001 config item is empty`（legacy 下亦为 403 U002）。
- **D（图片上传错误分类）**：只有本地校验类错误（非 `data:image/(png|jpeg|webp|gif);base64` URL、空图、单图/累计超限）抛 `INVALID_REQUEST`（422）；上传三步中的 HTTP 非 2xx（500/429 等）、超时（`AbortSignal.timeout`，默认 60s，可用 `DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS` 调）、响应非 JSON/字段缺失统一抛 `ImageUploadHttpError(status)`，外层转成对应 HTTP 状态响应交 `stream()` 既有 `classifyTraeError` 分类换号/冷却/可重试语义；外层 `signal` 主动取消原样抛出。http(s) 外部图片 URL 不再 fetch（杜绝 SSRF），只接受 adapter 读出的 `data:` 字节。
- **E（当前活动轮图片、同轮工具回灌保留与原子 20MiB 校验）**：只收集并上传**当前活动轮**的图片并在文本中标 `[Image #N]`（`image_id` 顺序与编号一一对应）——包括末尾连续 `role=user` 以及**同轮工具回灌**（`[user(image), assistant(tool_calls), tool(result), ...]` 与工具结果内嵌图载体 user 消息，向上回溯穿过带 `tool_calls` 的 `assistant` 直至触发本轮的 `user`，遇无 `tool_calls` 的已完结 `assistant` 回复即止），避免「发图 → 调工具 → 回灌后模型看不到图」的组合缺陷（且首步上传的图片已入缓存，工具回灌零重传）。更早已完成轮次的历史图片与 assistant 图片仅写占位文字 `HISTORICAL_IMAGE_PLACEHOLDER` 不重传。20MiB 累计上限采用**两阶段原子校验**：先解码并累加本轮所有**缓存未命中且去重后**的新上传字节，超限在任何网络上传与 `cachePutImage` 之前立刻抛 `INVALID_REQUEST`，杜绝前几张入缓存后重发绕过总上限；缓存命中不重复计大小，缓存 key 为 `uid:sha256` 按账号隔离。
- **usage 与事件兼容**：`tokensOf` 保留 `completion_tokens_details.reasoning_tokens` 并剔除平铺 `reasoning_tokens` 供 `turnUsage` 对多轮工具循环准确累加（防止平铺字段遮蔽合并后的 `reasoning_tokens`），发送 SOLO `token_usage` 时再统一转平铺字段；兼容 `input_tokens`/`output_tokens`/`cached_tokens`/`prompt_cache_hit_tokens`/`prompt_tokens_details.cached_tokens` 别名。`tool_call` id 兼容 `toolcall_id`/`tool_call_id`/`toolCallId`/`id`；`turn_completion`/`done`/`chat_done` 均作结束；坏参/半截 JSON 原样透传给消费端既有 `isTruncatedArguments`/`classifyToolArguments`。
- **空响应与无 code 断流边界**：预缓冲阶段「未收到 `turn_completion` 提前断流 / 纯空白无产出」返回 200 空流，由消费端原生 `upstream returned no events` 触发同账号一次空响应重试；明确带 `code` 的错误发 SOLO `event:error` 走既有 `streamErrorCode`/`isRotatableTraeStreamCode` 分类；无 code 的明确错误在出字前抛 `SERVER`，**出字后**的无 code 中断同样抛 `SERVER`（绝不伪造 4011、绝不重放已产出内容、绝不写冷却）。
- **其它细节**：`raw_rules` 更新时同步 `render_context.variables.custom_agent_prompt`；工具结果尾注 `TOOL_RESULT_FOLLOWUP_NOTE` 只在当前末尾是工具结果（含工具图载体 user 消息）时追加，后续普通用户轮不再误加；legacy 转换 `transformToSOLOBody` 移入 `send()` 的 legacy 分支（并对 `tools` 与 `messages[].tool_calls` 浅拷贝，避免原地改写），默认 agent-task 路径零 `transformToSOLOBody`/`structuredClone` 死开销。
- **变异反向验证脚本（入库可复核）**：`node scripts/check-trae-agent-task-mutations.mjs`（先跑基线确保全绿再逐个变异，结束后按 sha256 恢复原文件），覆盖审查指出的 M5/M6b/M9a/M12b/M14/M15(X7)/M21a/M23/X1(含 X-Harness)/X2/X3/X4/X5/X6 及二轮新补的 M24（同轮工具回灌丢图）/M25（20MiB 校验在缓存之后可绕过）/M26（多调用平铺 `reasoning_tokens` 遮蔽累加）共 **18 个变异**，实测 **18/18 全部检出**。加密参数测试使用 `node:crypto` `createDecipheriv` 独立按协议公式解密校验（不调用生产 `unseal` 自证）。
- **可运行真机 E2E（入库）**：`npm run test:e2e:trae-agent-task`（闸门 `DSH_TRAE_E2E=1 DSH_TRAE_E2E_CONFIRM=yes`），脚本 `tests/e2e/trae-agent-task-probe.e2e.spec.ts` 覆盖：① 文本、`get_weather` 工具调用+结果回传两步、session-title、maxMode 全走新通道且旧通道 0 调用；② 内存生成 64×64 纯红 PNG 经三步上传链路识别颜色；③ 同轮图片 + 工具调用 + 工具结果回传组合场景（确认回灌后模型同时结合图片颜色与工具结果作答且图片命中缓存零重传）。

## 合规 / 授权记录

- **2026-12-24**：用户在维护者会话中要求 —— 根密钥**不得以明文出现**（「把 aes key 加密或者 encode 一下」）。
  已把 `BASE_KEY` 改为**逐字节 XOR 掩码后 base64** 存储、运行时 `revealBaseKey()` 还原（源码与单测不再出现连续的密钥十六进制串）。
  ⚠️ 这只是提高「随手 grep / 直接复制」的门槛，**不是安全边界**：客户端必须能还原同一把钥匙，读代码的人也能。
- 路线说明：本实现按官方桌面客户端协议（AES-256-GCM 加密体 + `TraeClient/TTNet` 3.4.38 身份头）纯 JS 复刻 `create_agent_task` 对话；
  风险（封号史、逆向常量随客户端升级需维护、可能违反 ToS）由使用者承担。
- **2026-12-24 用户就此路线表态后合入**（先按上述要求改掉明文密钥，再合入）。

## 11. `session_id` 无状态轮次上限与每 3 轮轮换（GitHub #298，2026-12-25）

### 现象

默认 `create_agent_task` 通道下，**同一 DSH 会话第 4 轮**必报流内错误（HTTP 仍是 200）：

```
event: error {"code":4000105,"message":"missing history count exceeded for session <id>"}
```

且 4000105 不在 `TRAE_STREAM_ERROR_KINDS`，`streamErrorCode` 兜底成 `SERVER` ⇒ DSH 用**同一个 `session_id`** 重试 5 次（约 18s），每次都同样失败。

### 真机实测（本机 4 个 TRAE 账号 × `kimi-k3.2-flash`，2026-12-24）

| 轮次 | session_id | conversation_id | 结果 |
|---|---|---|---|
| 1-3 | 原 DSH 会话 id | 派生（稳定） | 200 出字 |
| 4 | 原 DSH 会话 id | 派生（稳定） | **4000105** missing history count exceeded |
| 5 | **新 id** | 保持派生值 | **200 恢复** |
| 6 | 原 DSH 会话 id | **新 UUID** | 仍 4000105 |

⇒ 上游的计数器**只认 `session_id`**（保持 `conversation_id` 不变、仅换 `session_id` 即可恢复）。
请求体是自包含的（`history_id_list: []`，每轮历史全拍平进 `query` / `render_context`），不依赖服务端历史。
TRAE CN 把无状态调用按 `session_id` 归到同一个 `[+] project` 行下，**最多 3 轮**。

### 修法（`src/trae-adapter.ts` / `src/trae-agent-task.ts`）

- 按 DSH 会话 id 记账 `{current, uses}`（Map，上限 256，**Map 插入序 FIFO** 淘汰 —— 不是 LRU）：
  - 首代 `current = DSH 会话 id 原值`（**前 3 轮逐字节同旧行为**）；
  - 每满 3 次 `send`（`TRAE_AGENT_TASK_SESSION_MAX_USES = 3`）换一个**随机** 24 位 hex
    （`newAgentTaskSessionId()` = `randomBytes(12).toString('hex')`，与 v3Body 默认同形）；
  - 计数口径是「wire send」：401 刷新重发 / 空响应重试 / 换号重发都会多计（只多不少 ⇒ 恒安全，每 id 最多出现 3 次）。
- 收到流内 `4000105` 且**尚未产出任何内容**（`!gotAnyContent`）⇒ 内部哨兵
  `TRAE_AGENT_TASK_SESSION_EXHAUSTED` ⇒ 外层**同账号** `forceNextAgentTaskSession` 换新 id
  **重发一次**（不写冷却、不换号、不 refresh），用 `sessionExhaustedRetried`（**per-stream** Set）限一次；
  换新仍 4000105 ⇒ 抛 `INVALID_REQUEST`（保留原文与 code，非 DSH 可重试码）。
  **已产出正文后**遇到 4000105 不重放（防重复计费），同样 `INVALID_REQUEST`。
- `BuildAgentTaskBodyOptions.taskSessionId`：线上下发的 `session_id`；**`conversation_id` 仍从原 DSH `sessionId` 派生**
  （不能跟着换 —— 实测只换 `session_id` 就恢复）。
- DSH 没传 `sessionId` ⇒ 不轮换（v3Body 每次 `randomBytes(12)`，本来就不受这条限制）。
- **进程重启**：Map 归零 ⇒ 首轮用回原 DSH 会话 id；若它此前已耗尽，会得到一次零产出 4000105，
  然后被「收到即换新重发」透明自愈（多 1 次必败请求）。**这就是新 id 必须随机、不能用 `hash(sessionId, gen)`
  确定性派生**的原因 —— 重启后确定的「新一代 id」可能早已用过。
- 上限 256 淘汰的会话等同「重启」：下次会用回原 id，由 4000105 兜底自愈。

### 验证

- 真机：同一 DSH `sessionId` 连续 **8 轮全 200**（修前第 4 轮必 4000105）。
- 单测：`tests/unit/trae-agent-task.spec.ts` 新增 10 条（前 3 轮原值 / 第 4 轮换新且 conversation_id 不变 / 每 3 轮轮换 /
  4000105 同账号重发成功不写冷却不换号 / 换新仍失败 ⇒ INVALID_REQUEST 只重发一次 / 已产出后不重放 /
  无 sessionId 不轮换 / 两会话独立计数 / 同 adapter 第二个 stream 仍能自愈 / forceNext 重置 uses / 256 上限）。
- 变异：去掉轮换 → 4 failed；去掉 4000105 哨兵 → 2 failed；删 INVALID_REQUEST 分支 → 1 failed；
  per-stream→实例字段 → 1 failed；forceNext 不重置 uses → 1 failed；删上限淘汰 → 1 failed。
- 残余风险：只验了 1 个模型 / 4 账号 / CN 端点；若上游以后改成也按 `conversation_id` 计，本修法需相应调整。
