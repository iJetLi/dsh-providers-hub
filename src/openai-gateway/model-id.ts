import { TtlCache } from '../ttl-cache.js'
import type { GatewayModelSource } from './models.js'

// 精确拼写优先。多个候选只差大小写时，不能按目录顺序猜测路由。
function matchId(ids: Iterable<string>, requested: string): string | null | undefined {
  const folded = requested.toLowerCase()
  let hit: string | null | undefined
  for (const id of ids) {
    if (id === requested) return id
    if (id.toLowerCase() === folded && hit !== id) hit = hit === undefined ? id : null
  }
  return hit
}

/**
 * 目录读取降级的报告回调。
 *
 * `provider` 由本模块解析后回传（调用方拿不到它 —— 渠道段是请求里的前缀，
 * 与目录里的真实 id 可能只差大小写）。
 */
export type GatewayModelDegradeReporter = (provider: string, reason: 'timeout' | 'error') => void

/**
 * 一个渠道的目录缓存 + 它的降级报告回调。
 *
 * ⚠️ 回调**单独存**而不是塞进 `TtlCache` 的闭包：缓存是按 (运行时, 渠道)
 * 建一次、长期复用的，而回调由调用方每次传入 —— 首次建缓存时那个调用方
 * 未必带回调。存进闭包会让「后来才带回调的调用方」永远收不到降级信号。
 */
interface IdCache {
  cache: TtlCache<string[]>
  /** 可变字段：`idsFor` 每次调用就地更新，缓存的 `load` 读它。 */
  state: { report: GatewayModelDegradeReporter | undefined }
}

// 推理路径只取目标渠道的 ID，避免全量目录采集触发几百次 resolveModelInfo。
// 按运行时隔离，允许同进程的鉴权层与网关复用同一份目录。
const caches = new WeakMap<GatewayModelSource, Map<string, IdCache>>()

function idsFor(
  source: GatewayModelSource,
  provider: string,
  onDegrade?: GatewayModelDegradeReporter,
): Promise<string[]> {
  let providers = caches.get(source)
  if (!providers) {
    providers = new Map()
    caches.set(source, providers)
  }
  let entry = providers.get(provider)
  if (!entry) {
    const state: IdCache['state'] = { report: undefined }
    const cache = new TtlCache<string[]>({
      ttlMs: 15_000,
      ttlFor: ids => ids.length === 0 ? 2_000 : 15_000,
      load: async () => {
        // listModels 不接受 signal。慢目录不能无限阻塞显式请求。
        let timer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        const timeout = new Promise<string[]>(resolve => {
          timer = setTimeout(() => {
            timedOut = true
            resolve([])
          }, 2_000)
        })
        try {
          const read = source.listModels(provider).then(rows => rows.map(row => row.id))
          const ids = await Promise.race([read, timeout])
          // 超时与失败都降级成「无目录」。降级本身必须可见（见 onDegrade 的注释）。
          if (timedOut) state.report?.(provider, 'timeout')
          return ids
        } catch {
          state.report?.(provider, 'error')
          return []
        } finally {
          clearTimeout(timer)
        }
      },
    })
    entry = { cache, state }
    providers.set(provider, entry)
  }
  // 每次调用都用**本次**的回调（见 IdCache 的理由）：回调是可变字段，不冻结。
  entry.state.report = onDegrade ?? entry.state.report
  return entry.cache.get()
}

/**
 * 只纠正大小写，不补后缀。无目录或无匹配时保留显式模型名，歧义返回 null。
 *
 * ## `hidden` 为什么是**回调**而不是 Map
 *
 * 两个理由，缺一都不成立：
 * - **渠道是这里解析出来的**：调用方只拿到用户写的 `provider/model` 前缀，
 *   真实渠道 id 要经 `matchId` 归一（`DEMO` ⇒ `demo`）。Map 形式要求调用方
 *   先知道键，天然接不上；回调在归一之后按渠道取值。
 * - **黑名单是活的**：用户在设置页关掉/打开模型后必须立刻生效，快照会让
 *   网关一直按挂载那一刻的黑名单判大小写。
 *
 * 语义：返回的 ID 视同「存在于目录」，参与大小写归一，但**不进 `/v1/models`**
 * （那份清单由各适配器的 `listModels` 自己过滤）。这样隐藏项与可见项仅大小写
 * 不同时，显式请求不会被改写成那个可见项。
 *
 * ## `onDegrade` 为什么单独一个参数
 *
 * 目录读超时（2s）与读失败都降级成「无目录 ⇒ 原样放行」。降级**完全静默**时，
 * 「大小写没被纠正 ⇒ 上游 404」这件事在事后无从解释。回调带 `provider`，
 * 让调用方能按渠道去重告警而不刷屏。
 */
export async function resolveGatewayModelId(
  source: GatewayModelSource,
  requested: string,
  hidden?: (provider: string) => ReadonlySet<string> | undefined,
  onDegrade?: GatewayModelDegradeReporter,
): Promise<string | null> {
  const slash = requested.indexOf('/')
  if (slash <= 0 || slash === requested.length - 1) return requested
  const prefix = requested.slice(0, slash)
  const bare = requested.slice(slash + 1)
  try {
    const provider = matchId(source.listProviders().map(row => row.id), prefix)
    if (provider === null) return null
    if (!provider) return requested
    const ids = await idsFor(source, provider, onDegrade)
    const extra = hidden?.(provider)
    const model = matchId(extra ? [...ids, ...extra] : ids, bare)
    return model === null ? null : provider + '/' + (model ?? bare)
  } catch {
    return requested
  }
}
