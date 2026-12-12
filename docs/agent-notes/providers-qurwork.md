# QuWork（`qurwork`）接入实测笔记

> 首次接入：2026-12-08。产品：QuWork（`quwork.cn`，基于 DeepSeek Harness 的 AI 工作台）。

## 1. 协议事实（真机实测）

| 用途 | 端点 | 鉴权 |
|---|---|---|
| 模型目录 | `GET https://llm.quwork.cn/v1/models` | `Authorization: Bearer <llm_token>` |
| 对话 | `POST https://llm.quwork.cn/v1/chat/completions` | 同上 |
| 网页登录 | `https://quwork.cn/chat/login` | 手机号验证码 / 微信扫码 + 阿里云滑块 |
| 积分 | `GET https://llm.rrzu.com/api/user/self` | `Authorization: Bearer <access_token>`（JWT） |
| 登录态续期 | `GET https://llm.rrzu.com/api/user/refresh` | 旧 `access_token` |

- 模型网关是**标准 OpenAI Chat Completions**：`stream: true`、`tools` 走
  `type: 'function'`、响应有 `reasoning_content`；**没有厂商签名或私有信封**，
  故请求体构造复用 `qiniu-messages.ts`（`buildQiniuPayload`），SSE 解帧复用
  `openai-compat.consumeOpenAiSse`。
- `/v1/models` 实测返回 61 条，含出图 / 视频 / TTS / embedding；本插件按
  `ability_tags`（`image` / `video` / `audio` / `embedding`）与 id 关键词剔除，
  只保留对话模型。网关**不下发** `context_length` / `max_tokens`，窗口与输出上限
  来自 `QURWORK_FALLBACK_MODELS`，查不到就留空，**绝不编造**。
- **兜底表的来源是官方远程配置**（公开静态 CDN，无需凭据）：

  ```
  https://img1.rrzuji.cn/qurvis-package/latest/qurvis-desktop-model-config.json
  ```

  它对应桌面端 `config/app.config.js` 的 `remoteConfig.modelConfigUrl.prod`
  （测试环境是 `qurvis-package-test/lastest/…-dev.json`，上游把 `latest` 拼成 `lastest`）。
  当前对齐 **v11 / `updatedAt: 2026-12-11`**（`QURWORK_MODEL_CONFIG_VERSION`）。
  ⚠️ **远端 `/v1/models` 不给窗口，这张表就是唯一来源**：远端目录里能选到、表里
  没有的模型 ⇒ `contextWindow` 缺失 ⇒ DSH `compaction-basic` 在切换预检抛
  `no context capacity`（**切换失败**，不是降级）。GitHub issue #240 的
  `qurwork/qwen4-max` 正是这个形态（v11 才收录），修法是把 v11 的
  `qwen4-max / glm-5.4 / MiniMax-M4` 同步进表；**上游再上新模型必须同步本表**，
  守卫见 `qurwork-adapter.spec.ts` 的「兜底表每一条都必须声明正整数窗口」。
- v11 里 `kimi-k2.7-code` / `glm-5.3` / `MiniMax-M2.5` / `kimi-k2.6` 标了
  `enabled: false`、`glm-5.2` 已从官方配置移除；本表**刻意保留**它们 —— 本表只服务
  「远端目录不可用时的兜底」，正常态远端目录优先。
- `deepseek-flash` / `deepseek-v4-pro` 的 `reasoning_effort` 支持
  `off | low | high | max`（桌面端 `compat.thinkingFormat = deepseek`）。

## 2. 网页登录与 `llm_token`

QuWork Chat 把登录响应归一化后写进：

```
localStorage['quwork-chat-auth'] = {
  "version": 2,
  "session": {
    "accessToken": "…", "expiresAt": 1796724986000,
    "llmToken": "sk-…", "user": { "id": 1, "phone": "…" }
  }
}
```

- `llmToken` 只在登录响应里下发一次，**没有换发端点** ⇒ 浏览器登录是拿到它的
  唯一自动化途径。
- 未激活账号登录时 `llm_token` 可能是空串（QuWork 桌面端 schema 明确允许），
  此时 `waitForLogin` 继续等，超时后给「账号未下发模型令牌」的可读文案。
- 读取方式与 `magicrew-browser-login.ts` 同款：`Target.getTargets` →
  `Target.attachToTarget { flatten: true }` → `Runtime.evaluate`（必须带
  `sessionId`）。**每轮都重新 attach**：登录成功后页面会从 `/chat/login`
  导航到 `/chat/`，旧 `sessionId` 失效。
- 浏览器使用**独立临时 profile**（`ChromiumSession` 的默认行为）⇒ 不会复用
  用户日常浏览器里的 QuWork 登录态，换账号登录不会被旧会话顶掉。

## 3. 凭据与续期

```json
{
  "llm_token": "sk-…",
  "access_token": "JWT",
  "access_expires_at": 1796724986000,
  "user_id": "1",
  "phone": "138****8000",
  "nickname": "QuWork 用户"
}
```

- **模型材料是 `llm_token`**：没有 refresh 端点，`refreshable` 恒 `false`；
  `refresh()` / `refreshAll()` 只做有效期对账（与 qiniu / baizhi 同型）。
- **`access_token` 只服务积分查询**：约 2 小时过期，`qurwork-credits.ts` 在 401
  时用 `/api/user/refresh` 换新并落盘；换不到只影响积分行，不影响对话。
- 身份判据用 `user_id`（`llm_token` 可能因重新登录而换发，不能当身份）。

## 4. 轮换的「类别 → 动作」表

| 类别 | 判据 | 换号？ | 写限流标记？ | 抛什么 |
|---|---|---|---|---|
| `auth` | 401 / 403 | 换 | **不写** | 全试完抛原文（`AUTH`） |
| `rate_limit` | 429 | 换 | 写（优先 `retry-after`，封顶 30 分钟） | `QUOTA_EXCEEDED` |
| `quota` | 402 | 换 | 写（到次日 UTC+8 零点） | `QUOTA_EXCEEDED` |
| `invalid_request` | 400/422 且非上下文超限 | **不换** | 不写 | `BAD_REQUEST` |
| `context_window` | 400/422 且报文是上下文超限 | **不换** | 不写 | `CONTEXT_WINDOW_EXCEEDED` |
| `server` | 5xx | 换 | 不写 | 全试完抛原文 |
| `transport` | 网络/连接失败 | 换 | 不写 | 全试完抛原文 |

⚠️ 认证类**绝不写限流标记**：否则网关切号抖动一次就会把整池账号标记掉
（AGENTS.md §5.1 的 2026-10-06 事故形态）。

## 5. 未接入（如实登记）

- **每日签到**：QuWork 有 `/api/user/daily-reward/*`，但本 PR 只做渠道接入
  （模型 + 账号 + 积分展示），registry 显式登记 `dailyCheckin: false`。
- **临期折算**：余额报文只有聚合标量、没有每账号重置时刻（订阅池除外）⇒
  登记在 `expiry-runtime-parity.spec.ts` 的 `NOT_EXPIRY_WIRED`，不接
  `WIRED_EXPIRY_PROVIDERS`；聚合候选层因此与 qiniu 同格。
- **API Key 管理页**：实测 QuWork 没有「生成 API Key」的公开页面，只有登录
  下发的 `llm_token`；不要引导用户去控制台抄 Key。
