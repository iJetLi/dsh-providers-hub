# Freecode（`freecode`）— 只复用官方桌面端本地中继

> 本文记录 2026-12-31 对**本机官方桌面端 0.1.0-rc.2046** 的只读核对结论，以及本接入
> **刻意不做**什么。协议属于第一方客户端内部实现（非公开稳定 API），上游随时可能变化。

## 1. 为什么不用「直连 api.freecode.sh」

Freecode 不发行 API Key，也没有公开推理 API。社区里的直连方案（DPoP 自签 + 自造
`x-freecode-machine-identity` + 可恢复推理封包）需要：

- 自行生成/轮换账号与设备身份；
- 自行签发 DPoP proof 去调 `api.freecode.sh` 的私有端点。

这两件事都与 Freecode 服务条款的「接受使用」条款冲突（原文禁止 *evade security or usage
limits*、*create or rotate accounts or devices to multiply free allowances*、*resell service
access without our permission*），且 Freecode 创始人已公开要求同类逆向项目下架。

⇒ 本接入**不做直连、不做多账号、不做伪装设备**，只做官方桌面端**已经支持**的那条路。

## 2. 实际使用的通路

官方桌面端登录后会在本机起一个中继（`127.0.0.1:<随机端口>`），并把地址与一次性 relayKey
写进 `~/.freecode/native/desktop/config/opencode/opencode.json`：

```jsonc
{
  "model": "freecode/free",
  "providers": {
    "freecode": {
      "canonical": "anthropic",
      "settings": { "baseURL": "http://127.0.0.1:65465/v1", "apiKey": "<relayKey>" },
      "models": {
        "free": { "name": "DeepSeek 4.1 Flash 12-14", "capabilities": { "tools": true, "input": ["text","image"] }, "limit": { "context": 200000, "output": 32768 } },
        "muse-ember": { "name": "Muse Ember 1.1", "…": "…" }
      }
    }
  }
}
```

本插件读取的**只有** `providers.freecode.settings.{baseURL,apiKey}`、`providers.freecode.models`
的展示字段与 `limit`，以及顶层 `model`。`plugins[].options.relayKey`、`account`、
`session.json` 一律不读、不落盘、不进日志。

请求形态（与官方引擎一致）：

```
POST {baseURL}/messages
authorization: Bearer {apiKey}
content-type: application/json
x-freecode-conversation / x-freecode-conversation-created-at / x-freecode-engine-session
x-freecode-account-turn / x-freecode-desktop-funded-catalog
body: 标准 Anthropic Messages（{"model":"freecode/<id>","messages":[…],"system":…,"tools":[…],"stream":true}）
```

响应是标准 Anthropic SSE，直接复用 `src/zcode-anthropic.ts` 的 `consumeAnthropicSse`。

## 3. 只读核对记录（2026-12-31，本机）

| 检查项 | 结果 |
|---|---|
| 桌面端版本 | `resources/app/package.json` → `0.1.0-rc.2046`；引擎 `resources/engine/version.json` → `2.5.1` |
| 中继监听 | 配置里的 `baseURL` 指向 `127.0.0.1:65465/v1`，进程在场（`freecode.exe` ×3） |
| 中继鉴权 | 无/错误 `Authorization` → `401`；正确 relayKey → 进入模型门禁 |
| 模型目录 | `GET /v1/models` → `405`（中继不提供目录端点，目录只能读配置） |
| 推理探测 | `POST /v1/messages`（含会话头、引擎 UA、`freecode/free` 与裸 `free`、`muse-ember`）→ 一律 `403 invalid_request_error`「Free Code hit an unexpected error」，请求头 `x-freecode-request-id: mdl_…`、`x-should-retry: false` |
| 直连对照 | 未登录访问 `https://api.freecode.sh/api/workspace/funded-models` → `401 authentication_required` |

**⇒ 本机这次探测期间官方中继未放行推理**（不是桩：鉴权通过后才走到模型门禁，并由桌面端自己
返回错误）。因此本 PR **无法声明「真机对话已跑通」**；单测覆盖的是配置解析、请求构造、
SSE 翻译与错误映射，真机联调需在桌面端正常放行时复测。

### 403 的归因（2026-12-31 进一步核对）

- 响带 `x-freecode-request-id: mdl_…` ⇒ 拒绝来自**上游模型网关**，不是本机中继
  （中继对错误的 relayKey 会回 401，两者可区分）。
- `runtime.mjs` 里引擎只在 `x-freecode-surface === 'desktop'` **且**同时具备
  `x-freecode-resumable` / `x-freecode-resume-id|protocol|created-at` 与
  gzip + `freecode_attempt` 封包时才走「可恢复推理」分支：
  `ep=!!(MR&&Re&&Sue(ce))`。本插件**没有**复刻这个私有封包。
- ⇒ 最可能的原因是「缺引擎私有封包」。**未验证**（验证需要桌面端在运行）：
  本机桌面端退出后 `Start-Process freecode.exe` 立即以 `0` 退出，无法完成对照实验。

**结论：把该封包复刻进来，等于照抄官方引擎的私有线格式** —— 这正是本接入刻意
不做的事（与 §1 的理由一致）。因此在该封包被官方公开或桌面端另有官方接入点之前，
本渠道**不保证可用**。

## 4. 刻意不做的事

| 不做 | 原因 |
|---|---|
| 直连 `api.freecode.sh` | 需自签 DPoP + 自造设备身份，违反服务条款 |
| 多账号池 / 换号 | 条款明确禁止轮换账号或设备放大免费额度 |
| 余额 / 用量 / 签到 | 官方中继不暴露用量接口；自签查询超出官方支持面 |
| 图片输入 | 首版只声明文本 + 工具；收到图片明确 `UNSUPPORTED_CONTENT` |
| 临期折算 | 见上：没有合规数据源 ⇒ 不进 `WIRED_EXPIRY_PROVIDERS` |
| 复刻引擎可恢复封包 | 与「不逆向私有线格式」冲突；见上面 403 的归因 |

## 4.1 「无账号渠道」的两处豁免（双审 P0-1 / P0-2）

本渠道 `channel: true` 但 **Jet Hub 里永远没有账号**，而两处共享判据都默认
「`channel: true` ⇒ 池里有账号」：

| 消费者 | 原判据 | 缺豁免的症状 |
|---|---|---|
| `providerCatalogVisible`（`account-pool.ts`）| `hasEnabledLoggedInAccount` | `listModels` 恒 `[]` ⇒ 选择器里一个模型都没有，而设置页 `listAllModels()` 非空 |
| 聚合 `availableByModel` / `targetAvailableNow` | `getAvailableAccount` 非 null | 候选在分发前被整条丢掉，手工 allowed 也救不回 |

⇒ registry 新增 `accountless?: boolean`（当前只有 `freecode`），由
`isAccountlessProvider()` 在**这两处**放行。**豁免范围很窄**：
模型黑名单、`providerClosedFor`（关闭整个供应商）、`modelRoutable` 三道判据仍然生效，
两条守卫都有反向用例（去掉豁免即变红，已实测）。

## 5. 若上游变化

- 中继端点/头变化：改 `src/freecode.ts`（解析）与 `src/freecode-adapter.ts`（请求构造）。
- 桌面端改为不写 `opencode.json`：`readFreecodeRelayConfigSync` 会抛「未找到…配置」，
  目录为空、对话给出可操作提示（不会静默失败）。
- 官方开放用量接口：从 `tests/unit/expiry-runtime-parity.spec.ts` 的 `NOT_EXPIRY_WIRED`
  删掉 `freecode`，并补 `WIRED_EXPIRY_PROVIDERS` + `createProviderExpiry()` + 折算原语三处。
