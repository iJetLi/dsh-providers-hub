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

// 推理路径只取目标渠道的 ID，避免全量目录采集触发几百次 resolveModelInfo。
// 按运行时隔离，允许同进程的鉴权层与网关复用同一份目录。
const caches = new WeakMap<GatewayModelSource, Map<string, TtlCache<string[]>>>()

function idsFor(source: GatewayModelSource, provider: string): Promise<string[]> {
  let providers = caches.get(source)
  if (!providers) {
    providers = new Map()
    caches.set(source, providers)
  }
  let cache = providers.get(provider)
  if (!cache) {
    cache = new TtlCache<string[]>({
      ttlMs: 15_000,
      ttlFor: ids => ids.length === 0 ? 2_000 : 15_000,
      load: async () => {
        // listModels 不接受 signal。慢目录不能无限阻塞显式请求。
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<string[]>(resolve => {
          timer = setTimeout(() => resolve([]), 2_000)
        })
        try {
          const read = source.listModels(provider).then(rows => rows.map(row => row.id))
          return await Promise.race([read, timeout])
        } catch {
          return []
        } finally {
          clearTimeout(timer)
        }
      },
    })
    providers.set(provider, cache)
  }
  return cache.get()
}

/**
 * 只纠正大小写，不补后缀。无目录或无匹配时保留显式模型名，歧义返回 null。
 * 宿主可补充未展示的禁用 ID，防止隐藏项与可见项仅大小写不同时误路由。
 */
export async function resolveGatewayModelId(
  source: GatewayModelSource,
  requested: string,
  hidden?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<string | null> {
  const slash = requested.indexOf('/')
  if (slash <= 0 || slash === requested.length - 1) return requested
  const prefix = requested.slice(0, slash)
  const bare = requested.slice(slash + 1)
  try {
    const provider = matchId(source.listProviders().map(row => row.id), prefix)
    if (provider === null) return null
    if (!provider) return requested
    const ids = await idsFor(source, provider)
    const extra = hidden?.get(provider)
    const model = matchId(extra ? [...ids, ...extra] : ids, bare)
    return model === null ? null : provider + '/' + (model ?? bare)
  } catch {
    return requested
  }
}
