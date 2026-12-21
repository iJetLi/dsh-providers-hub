# 多渠道 DeepSeek 模型 Dubias 概率指纹实测记录（2026-12-21 / 12-22）

> **⚠️ 重要声明**：本文档记录的是**第三方概率指纹，非契约；仅记录，不得直接作为 `src/canonical-models.ts` 默认路由或聚合归组依据**（相关讨论见 [Issue #280](https://github.com/iJetLi/dsh-providers-hub/issues/280)）。

## 测试环境与口径

- **工具**：[Dubias (`lmfpd`)](https://github.com/Ikaleio/dubias)，参考库 `built_at: 2026-12-18`，共 84 个模型。
- **采样命令**：`lmfpd detect -a cc --count 3 -p 1 -n 1 -r 0 --no-update-check --json`（串行执行，避免同账号并发撞锁；首批 3 个慢模型补测放宽至 `--timeout 180` / 进程上限 480s；后续剩余 10 个模型采用跨渠道穿插补测、同渠道 15s 冷却、先导探针区分连通与限额，慢模型 `modelscope/deepseek-ai/DeepSeek-V4-Pro-0813` 放宽至 `--timeout 240` / 660s）。
- **参考库收录的 DeepSeek 型号（仅 8 个）**：
  - `deepseek-v3.2`
  - `deepseek-v4-flash`
  - `deepseek-v4-flash-0731`
  - `deepseek-v4-pro`
  - `deepseek-v4-pro-0813`
  - `deepseek-v4.1-flash`
  - `deepseek-v4.1-flash-1017`
  - `deepseek-v4.1-flash-1214`
- **判定边界**：Dubias 为基于随机数分布偏置的封闭集合概率匹配；**不在上述 8 模型参考库内的结果一律排除不算数**，也不作为默认路由变更依据。
- **覆盖总数**：**28 个**非聚合 DeepSeek 模型（在库采样 **22**〔完整 3/3 为 **20** 个、部分采样为 **2** 个：`lobsterai/deepseek-v4-pro` 2/3、`modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1214` 1/3〕/ 库外排除 **3** / 账号受限未完成 **3**）。

---

## 一、在样本库内、完成采样（22 个）

| 渠道 / 模型 ID | 默认规范键 | Top-1（概率 / 排序分） | Top-2（概率 / 排序分） | 采样说明 |
|---|---|---|---|---|
| `buddy/deepseek-v3-2-volc` | `deepseek-v3-2-volc` | `deepseek-v4.1-flash-1017`（96.7%） | `qwen3.8-max-0902`（1.7%） | 3/3 有效样本；疑似后台槽位已映射至 V4.1 Flash 1017 |
| `buddy/deepseek-v4-flash` | `deepseek-v4-flash` | `deepseek-v4.1-flash-1214`（56.8%） | `deepseek-v4.1-flash-1017`（42.9%） | 3/3 有效样本；合计 99.7% 偏向 V4.1 Flash |
| `buddy/deepseek-v4-pro` | `deepseek-v4-pro` | `deepseek-v4-pro`（86.0%） | `deepseek-v4-pro-0813`（14.0%） | 3/3 有效样本；符合 V4 Pro |
| `buddy/deepseek-v4.1-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1214`（53.9%） | `deepseek-v4.1-flash-1017`（34.8%） | 3/3 有效样本；符合 V4.1 Flash |
| `codearts/deepseek-v4.1-flash-1017` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1017`（97.2%） | `deepseek-v4.1-flash-1214`（1.9%） | 3/3 有效样本；符合 V4.1 Flash 1017 |
| `doubao/person-deepseek-v4-1-flash-261017` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1214`（100.0%） | `deepseek-v4.1-flash`（0.0%） | 3/3 有效样本；槽位名带 `261017`，实测偏向 1214 |
| `doubao/person-deepseek-v4-pro-ga-260813` | `deepseek-v4-pro` | `deepseek-v4-pro-0813`（74.6%） | `deepseek-v4-pro`（6.7%） | 3/3 有效样本；符合 V4 Pro 0813 |
| `lobsterai/deepseek-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1017`（75.4%） | `deepseek-v4.1-flash-1214`（23.8%） | 3/3 有效样本；符合 V4.1 Flash（偏 1017） |
| `lobsterai/deepseek-v4-flash` | `deepseek-v4-flash` | `deepseek-v4.1-flash-1214`（100.0%） | `gpt-5.5`（0.0%） | 3/3 有效样本；槽位名 `v4-flash`，实测偏向 1214 |
| `lobsterai/deepseek-v4-pro` | `deepseek-v4-pro` | `deepseek-v4-pro-0813`（score `2.89`） | `deepseek-v4-pro`（score `2.37`） | 补测 2/3 有效样本（200.3s；无概率仅排序分） |
| `modelscope/deepseek-ai/DeepSeek-V4-Pro-0813` | `deepseek-v4-pro` | `deepseek-v4-pro-0813`（89.2%，score `4.44`） | `deepseek-v4-pro`（10.8%，score `3.95`） | 跨渠道补测 3/3 有效样本（SSE，330.4s）；符合 V4 Pro 0813 |
| `modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1017`（86.1%） | `deepseek-v4.1-flash`（12.7%） | 3/3 有效样本；符合 V4.1 Flash 1017 |
| `modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1214` | `deepseek-v4-1-flash-1214` | `deepseek-v4.1-flash-1017`（score `2.75`） | `deepseek-v4.1-flash-1214`（score `2.74`） | 跨渠道补测仅 1/3 有效样本（另 2 次返回空文本 `text_len=0`，无概率且两项近乎打平，样本不足） |
| `today/deepseek-v4.1-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1017`（62.8%） | `qwen3.8-max-0902`（29.4%） | 3/3 有效样本；中等置信度偏向 1017 |
| `todayintl/deepseek-v4.1-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash`（58.9%） | `claude-fable-5`（16.8%） | 3/3 有效样本；中等置信度偏向原版 V4.1 Flash |
| `trae/DeepSeek-V4-Flash` | `deepseek-v4-flash` | `deepseek-v4-flash-0731`（97.7%） | `deepseek-v4-flash`（1.6%） | 单独复测 3/3 有效样本（SSE，108.9s；先导探针 HTTP 200 / 1.67s，带 `reasoning_content`）；首轮批量扫描疑因短时限流失败 |
| `trae/DeepSeek-V4-Pro` | `deepseek-v4-pro` | `deepseek-v4-pro-0813`（81.6%，score `3.95`） | `deepseek-v4-pro`（18.4%，score `3.60`） | 跨渠道补测 3/3 有效样本（SSE，273.6s）；偏向 V4 Pro 0813 |
| `trae/DeepSeek-V4-Pro-Official` | `deepseek-v4-pro-official` | `deepseek-v4-pro-0813`（53.8%，score `3.44`） | `deepseek-v4-pro`（46.0%，score `3.40`） | 跨渠道补测 3/3 有效样本（SSE，247.5s）；`0813` 与普通版接近（非流式瞬断，流式正常） |
| `trae/deepseek-v4.1-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1017`（86.6%，score `3.24`） | `deepseek-v4.1-flash`（8.7%，score `2.71`） | 跨渠道补测 3/3 有效样本（SSE，56.3s）；实测偏向 1017 |
| `trae/deepseek-v4.1-flash-1214` | `deepseek-v4-1-flash-1214` | `deepseek-v4.1-flash-1214`（95.7%，score `3.15`） | `deepseek-v4.1-flash-1017`（4.0%，score `2.41`） | 跨渠道补测 3/3 有效样本（SSE，117.6s）；符合 V4.1 Flash 1214 |
| `workbuddy/deepseek-v4.1-flash` | `deepseek-v4-1-flash` | `deepseek-v4.1-flash-1214`（99.8%） | `deepseek-v4.1-flash-1017`（0.1%） | 补测 3/3 有效样本（68.9s）；符合 V4.1 Flash 1214 |
| `workbuddy/deepseek-v4.1-flash-sg` | `deepseek-v4-1-flash-sg` | `deepseek-v4.1-flash-1214`（98.1%） | `deepseek-v4.1-flash`（1.8%） | 3/3 有效样本；符合 V4.1 Flash 1214（新加坡独立通道） |

---

## 二、不在参考库内（3 个，排除不算数）

- `trae/deepseek-V3`：参考库未收录 V3，结果无效，不作参考。
- `trae/deepseek-V3.1`：探针 HTTP 200 连通正常，但参考库未收录 V3.1，结果无效，不作参考。
- `lobsterai/deepseek-v4-flash-vision-exp`：参考库未收录视觉实验版，结果无效，不作参考。

---

## 三、未完成采样（3 个，账号受限）

以下 3 个 `opencode` 模型在跨渠道补测中均因上游账号额度受限返回 HTTP 502 `QUOTA_EXCEEDED`：

- `opencode/deepseek-v4.1-flash-free`（`free_usage_limit`）
- `opencode/deepseek-v4.1-flash`（余额不足）
- `opencode/deepseek-v4-pro`（非流式瞬断；流式返回 502 `QUOTA_EXCEEDED`，余额不足）

---

## 四、工程结论与边界（Issue #280 共识）

1. **维持 `src/canonical-models.ts` 默认映射不变**：遵循「宁可漏合并，不可错合并」原则；不能因为一次概率指纹追随上游静默升级而改变所有用户的默认路由。
2. **保留区域通道与日期后缀边界**：`workbuddy/deepseek-v4.1-flash-sg` 继续独立；`-0731` / `-1214` / `-official` 继续作为独立规范键，仅补齐 `CANONICAL_NAMES` 展示名。
3. **个人偏好覆盖走 `model-aliases.json`**：希望按快照细分或合并轮换池的用户，使用 `src/aggregate-aliases.ts` 支持的 `{ aliases, groups, names }` 扩展配置自行覆盖。
4. **未来若拟调整默认映射，需同时满足**：① 可复现 fixture / 原始输出；② 多天多次稳定采样或官方/客服确认；③ 更新文档笔记并补充对应单测守卫。
