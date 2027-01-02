# Freecode 真机证据（可复核记录）

> 维护者第三轮双审要求「真机证据落盘（实际 request-id / 响应样本）」。本文件记录
> **原始抓包的 request-id 与响应样本**、**证据来源与局限**，以及**可复跑的适配器级探针**。
> 本文件不含任何 relayKey / Cookie / 账号信息。

## 1. 原始抓包样本（官方引擎 → 本机中继）

来源：本机 loopback 抓包代理（`opencode.exe` 的真实请求 → 官方桌面端中继），
记录时间 **2026-12-31**（UTC）。原始文件未入库（体积大且含请求头），这里只摘录
响应状态、响应头中的请求号与 SSE 正文；正文为原样片段。

### 1.1 请求形状不对时：403（上游模型网关拒绝）

| 字段 | 值 |
|---|---|
| 时间 | `Thu, 31 Dec 2026 12:19:23 GMT` |
| HTTP 状态 | `403` |
| `x-freecode-request-id` | `mdl_71310612-f91b-4b60-afe3-f6dfa75167dd` |
| `x-should-retry` | `false` |
| 响应体 | `{"type":"error","error":{"type":"invalid_request_error","message":"Free Code hit an unexpected error. Try again in a moment."}}` |

### 1.2 形状正确时：200 + SSE 文本 `OK`

| 字段 | 值 |
|---|---|
| 时间 | `Thu, 31 Dec 2026 12:19:27 GMT` |
| HTTP 状态 | `200` |
| `content-type` | `text/event-stream; charset=utf-8` |
| `x-freecode-request-id` | `mdl_c3167efa-8fdd-4dd8-85a8-ae4abb27b7e6` |
| `x-freecode-trace-id` | `trc_9590d334-7487-41e0-9414-6cb13ed89968` |
| SSE `message_start.message.id` | `msg_a57a9c37-c168-4984-9dac-ef10389f0202` |
| 文本增量 | `OK` |
| `message_delta` | `stop_reason: end_turn`；`usage: { input_tokens: 19295, output_tokens: 24 }` |

## 2. 适配器级证据（本插件 → 同一中继）

- **2026-12-31 实测（记录于 `providers-freecode.md` §3）**：`freecode/free` → 200 `OK`
  （usage `inputTokens=1111 / outputTokens=23`）；`freecode/muse-ember`（`max_tokens≥256`）
  → 200 `OK`；带自定义 `read_file` 工具 → 200 `OK`。该次调用由已构建的适配器发起，
  但**原始响应头未留存**，故这里没有对应的 `x-freecode-request-id`。
- **2027-01-02 18:43 HKT（UTC 10:43）适配器级探针重跑成功**（用户启动官方桌面端后）：
  `pnpm test:e2e:freecode` 经**真实 `FreecodeAdapter`** 调用 `freecode/free`，结果如下（输出行
  原文见下，完整测试日志在 `D:\PR\_freecode-ref\freecode-live-run-2027-01-02.log`，未入库）：

  | 字段 | 值 |
  |---|---|
  | 时间 | `2027-01-02T10:43:03.327Z` |
  | 中继 | `http://127.0.0.1:54236`（官方桌面端 `0.1.0-rc.2046`；该配置目录当时只列出 `free` 模型） |
  | HTTP 状态 | **200** |
  | `x-freecode-request-id` | `mdl_d3945557-d580-4d8f-b69e-bd3afb1ae351` |
  | `x-freecode-trace-id` | `trc_37783fd0-9b7c-4081-bde7-de8363cd6cdd` |
  | 文本 | `OK`（`chunkCount: 5`） |
  | relayKey | 未包含（`relayKeyIncluded: false`） |

  ```text
  FREECODE_E2E {"provider":"freecode","model":"free","relay":"http://127.0.0.1:54236","requests":[{"status":200,"timestamp":"2027-01-02T10:43:03.327Z","requestId":"mdl_d3945557-d580-4d8f-b69e-bd3afb1ae351","traceId":"trc_37783fd0-9b7c-4081-bde7-de8363cd6cdd"}],"text":"OK","chunkCount":5,"relayKeyIncluded":false}
  ```

  说明：当天早些时候桌面端未运行时确实无法重跑（见修正前记录），用户启动桌面端后此探针
  一次通过。当前账号目录只有 `free`，因此本轮未重跑 `muse-ember` 与工具调用（2026-12-31
  记录仍保留在上面）。

### 可复跑探针（已入库）

`tests/e2e/freecode-live-probe.e2e.spec.ts`（默认 skip，零网络）经**真实适配器**调用中继，
用只读 fetch 包装记录响应头，并把不含密钥的元数据输出为一行 JSON：

```powershell
# 前提：官方 Freecode 桌面端已启动并登录
pnpm test:e2e:freecode 2>&1 | Tee-Object docs/agent-notes/freecode-live-run.log
# 输出里找：
# FREECODE_E2E {"provider":"freecode","model":"free","relay":"http://127.0.0.1:<port>","requests":[{"status":200,...,"requestId":"mdl_...","traceId":"trc_..."}],"text":"OK",...}
```

闸门：`DSH_FREECODE_E2E=1` 且 `DSH_FREECODE_E2E_CONFIRM=yes`（`pnpm test:e2e:freecode`
已带上）。**会消耗一次免费推理额度**。拿到输出后，把 `FREECODE_E2E` 那行补进本节即可闭合证据链。

## 3. 结论边界

| 结论 | 证据强度 |
|---|---|
| 官方引擎形状（`/messages?beta=true` + 会话头 + `gravity_index`）能拿到 200 + `OK` | **强**：原始抓包 request-id 与 SSE 原文（§1.2） |
| 形状不对（hex 会话 id / 缺工具声明）会 403 | **强**：原始抓包 request-id（§1.1） |
| 本插件适配器能走通同一中继拿到 200 + `OK` | **强**：2027-01-02 适配器级探针 HTTP 200、`OK`、`mdl_d3945557-d580-4d8f-b69e-bd3afb1ae351`（§2）；2026-12-31 的 muse-ember/工具调用记录原始头未留存 |
| 429 的放大/串线行为 | **单测**：mock fetch 覆盖（见 `freecode.spec.ts`）；本轮无真机 429 样本 |
