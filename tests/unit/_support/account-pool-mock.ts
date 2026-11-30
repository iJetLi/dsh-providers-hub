/**
 * 从 `account-pool.spec.ts` 搬出来的一份 `createMockContext`（仅测试用）。
 *
 * ⚠️ 为什么复制而不是引用：`account-pool.spec.ts` 里它是**私有函数**，
 * 而我们新增的 `account-pool-add-dedupe.spec.ts` 也要用它。
 * 复制一份比改动既有 spec 的风险小（原 spec 有 700+ 行历史用例）。
 */
export function createMockContext(
  initialAccounts: ProviderAccountEntry[] = [],
  options: {
    staleReads?: boolean
    initialDisabledModels?: Record<string, Record<string, boolean>>
    /**
     * 初始的 Loomy 永久积分锁定状态 —— 模拟**升级前**落盘的老状态文档
     * （只有镜像字段、没有独立文档），用于验证一次性迁移。
     *
     * ⚠️ 锁定表本体不在这里：它住在 `$DSH_HOME/jet-hub/permanent-locks.json`
     * （由 `DSH_JET_HUB_STATE_DIR` 指到临时目录），测试用 `readLockDoc()` 读。
     */
    initialLoomyPermanentLocked?: boolean
    /**
     * 让 `replace()` 变成**可乱序的异步写**（模拟 `SettingsStore` 的真实后端）。
     *
     * 入参是本次要写的载荷，返回延迟毫秒数：延迟大的那次 `replace` 会**后**
     * 完成，从而用它**更早**的快照覆盖磁盘。`undefined` = 立即完成
     * （`FileStore` 的同步行为）。
     *
     * ⚠ 这是「磁盘级竞态」用例的唯一复现手段：内存副本总是收敛的，
     * 分叉只发生在 `await store.save(...)` 的**完成顺序**上。
     */
    replaceDelayOf?: (value: { accounts?: ProviderAccountEntry[] }) => number | undefined
    /**
     * 让某次 `replace()` 抛错（模拟落盘失败）。判据是**调用序号**（0 基）。
     *
     * ⚠ 与 `replaceDelayOf` 的区别：这个决定「这次写失不失败」，用于验证
     * 写队列**不被一次失败打断**（见对应用例）。
     */
    failReplaceOf?: (call: number) => boolean
    /**
     * 让某次 `get()` 抛错（模拟**读盘失败**）。判据是**调用序号**（0 基）。
     *
     * ⚠️ 这是三审 P0-1 的复现手段：`ensureLoaded()` 若在 `store.load()` **之前**
     * 就置 `loaded = true`，一次瞬时读盘失败会让本进程**永不**再读盘 ⇒ 下一次
     * 写入用空缓存整体覆盖磁盘文档（账号 / 黑名单 / 关闭意图全丢，全程零报错）。
     */
    failGetOf?: (call: number) => boolean
  } = {},
) {
  let stored: {
    accounts?: ProviderAccountEntry[]
    disabledModels?: Record<string, Record<string, boolean>>
    loomyPermanentLocked?: boolean
  } = {
    accounts: initialAccounts,
    ...options.initialDisabledModels !== undefined ? { disabledModels: options.initialDisabledModels } : {},
    ...options.initialLoomyPermanentLocked !== undefined
      ? { loomyPermanentLocked: options.initialLoomyPermanentLocked }
      : {},
  }
  // 滞后读：get() 返回的这个值只在"下一次 replace 之后"才追平
  let visible = stored
  const replaceCalls: Array<ProviderAccountEntry[]> = []
  // 每次 replace 的完整载荷：用于断言「写账号时没有把黑名单抹掉」这类
  // 整体替换语义带来的数据丢失。
  const replacePayloads: Array<Record<string, unknown>> = []
  let replaceCount = 0
  /**
   * 真正「落盘」的那份文档 —— 与 `stored` 的区别是它只被**完成**的写更新。
   *
   * `replaceDelayOf` 未配置时两者恒等（同步后端）；配置后它就是
   * 「进程重启后会读到什么」，也就是竞态的可观测结果。
   */
  let onDisk: typeof stored = stored
  let getCount = 0
  const mockSettings = {
    register: (_ns: string, _schema: unknown) => ({
      get: () => {
        const call = getCount
        getCount += 1
        if (options.failGetOf?.(call) === true) throw new Error('EACCES: permission denied, open state.json')
        return options.staleReads ? visible : stored
      },
      replace: async (value: {
        accounts?: ProviderAccountEntry[]
        disabledModels?: Record<string, Record<string, boolean>>
        loomyPermanentLocked?: boolean
      }) => {
        const call = replaceCount
        replaceCount += 1
        if (options.failReplaceOf?.(call) === true) throw new Error('disk full')
        const delay = options.replaceDelayOf?.(value)
        if (delay !== undefined) {
          await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
        }
        if (options.staleReads) {
          // 模拟滞后：get() 始终慢一拍，本次写入要等下一次 replace 才可见
          visible = stored
        }
        stored = value
        // ⚠ 只有**完成**的写才落到"磁盘"上。乱序完成时后写的旧快照会覆盖新快照。
        onDisk = value
        replaceCalls.push(value.accounts ?? [])
        replacePayloads.push(value as Record<string, unknown>)
      },
    }),
    describe: () => [{ ns: 'jet-hub', value: stored }],
  }
  const mockCredentials = new Map<string, string>()
  return {
    replaceCalls,
    replacePayloads,
    /** 已经**完成**的写最后落成的那份文档（= 模拟重启后读到的内容）。 */
    diskAccounts: (): ProviderAccountEntry[] => onDisk.accounts ?? [],
    /**
     * 直接改写「后端里的文档」，用于模拟**同机另一条工作区里的旧版本代码**
     * 全量重写账号池文档（只带它认识的那几个键）。
     */
    overwriteStored(value: Record<string, unknown>): void {
      stored = value as typeof stored
      onDisk = stored
      if (options.staleReads) visible = stored
    },
    logger: { warn: () => {}, info: () => {} },
    get: (key: string) => key === 'settings' ? mockSettings : undefined,
    credentials: {
      describe: async (ref: ReturnType<typeof credentialRef>) => {
        const key = typeof ref === 'string' ? ref : String(ref)
        return { configured: mockCredentials.has(key), source: 'test' as const, writable: true }
      },
      resolve: async (ref: ReturnType<typeof credentialRef>) => {
        const key = typeof ref === 'string' ? ref : String(ref)
        const value = mockCredentials.get(key)
        return value ? { value, source: 'test' as const } : undefined
      },
      set: async (ref: ReturnType<typeof credentialRef>, value: string) => {
        const key = typeof ref === 'string' ? ref : String(ref)
        mockCredentials.set(key, value)
      },
      unset: async (ref: ReturnType<typeof credentialRef>) => {
        const key = typeof ref === 'string' ? ref : String(ref)
        mockCredentials.delete(key)
      },
    },
  }
}
