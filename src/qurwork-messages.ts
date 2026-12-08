/**
 * QuWork 的 chat 请求体构造。
 *
 * QuWork 网关是**标准 OpenAI Chat Completions**（无厂商信封、无签名、无自定义
 * 字段），与七牛云逐字节同形 ⇒ 直接复用 `qiniu-messages.ts` 里已被逐字节
 * 单测与线上流量验证过的实现：工具 `type:'function'` 包装、`sanitizeToolSchema`
 * 规范化、`system` 折进首条 `messages[]`、`stream` 恒 true、`max_tokens` 只放行
 * 安全正整数。
 *
 * ⚠️ **不要在这里再写第二份**：本仓库的红线是「同一语义只留一份实现」，
 * 而 QuWork 与七牛云在这一层没有任何协议差异，复制只会制造漂移。
 *
 * @module src/qurwork-messages.ts
 */

export {
  buildQiniuPayload as buildQurworkPayload,
  buildQiniuTools as buildQurworkTools,
  type QiniuHarnessTool as QurworkHarnessTool,
  type QiniuPayloadInput as QurworkPayloadInput,
  type QiniuWireTool as QurworkWireTool,
} from './qiniu-messages.js'
