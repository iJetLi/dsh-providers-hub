# dsh-providers-hub 专项词汇表

- **余额能力（credits.balance）**：Provider registry 声明可从上游读取当前余额，不等价于可读逐包额度、到期窗口或签到能力。
- **未知余额**：请求失败或响应 schema 无法识别时用 `balance: null` 与可读 error 表示，不等于零余额。
- **按账号 fetcher**：通过 `getChannelFetcher(provider, accountId)` 创建的隔离 HTTP 传输，使余额查询遵守该账号代理和网络设置。
- **余额表**：`createProviderCredits()` 生成的 provider → 查询实现映射；面板 RPC 与 runtime 缓存读取共用实现。
