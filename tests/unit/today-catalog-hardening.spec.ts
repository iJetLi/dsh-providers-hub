import { afterEach, describe, expect, it, vi } from 'vitest'
import { TODAY, TODAY_INTL } from '../../src/today-product.js'
import {
  clearTodayRuntimeCaches,
  fetchTodayModels,
  parseTodayModelItems,
} from '../../src/today.js'
import { TodayAdapter, clearTodayThreadCache } from '../../src/today-adapter.js'

/**
 * 2026-12-19 三审补齐：目录读取失败 fail-open / 新账号重读 / 5s 超时守卫 /
 * `catalog-failed` 词表 / 可选条目优先 / 报错文案。
 *
 * 每一条都对应一处**已实测的缺陷**或**无牙的注释承诺**（变异复核清单见
 * 交付说明）—— 别把它们当同义反复合并。
 */

afterEach(() => {
  clearTodayRuntimeCaches()
  clearTodayThreadCache()
  vi.useRealTimers()
})

function okJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeCred(tok: string) {
  return { cookie_raw: `__Secure-better-auth.session_token=${tok}`, realm: 'global' } as const
}

describe('Today 三审补齐（目录失败 fail-open、新账号重读、超时守卫与限制原因）', () => {
  const catalog = '/v1/model-services/catalog'
  const selection = '/v1/model-services/selection'
  const luna = { optionId: 'model.gpt-6-luna', name: 'GPT-6 Luna', description: '消耗 1 倍 | 对话、任务执行免费' }
  const pro = { optionId: 'model.gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: '消耗 5.5 倍', tags: [{ text: 'Pro' }] }
  const hi = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never

  it.each([TODAY, TODAY_INTL])('$id 手动刷新绕过账号目录缓存，普通读取继续命中', async product => {
    let calls = 0
    const adapter = new TodayAdapter({
      product,
      slots: async () => [{ accountId: 'a', credential: { ...makeCred('manual.sig'), realm: product.realm } }],
      fetchImpl: async input => {
        const url = String(input)
        if (url.endsWith('/api/token')) return okJson({ token: 'a' })
        if (new URL(url).pathname === catalog) {
          calls++
          return okJson({ data: { official: { items: [{ ...pro, disabled: calls === 1 }] } } })
        }
        throw new Error('不应发起其它请求')
      },
    })
    expect(await adapter.listModels(product.id)).toHaveLength(0)
    expect(await adapter.listModels(product.id)).toHaveLength(0)
    expect(calls).toBe(1)
    await adapter.refreshForPanel()
    expect(await adapter.listModels(product.id)).toHaveLength(1)
    expect(adapter.listAllModels()[0]?.accountRestrictions).toBeUndefined()
    expect(calls).toBe(2)
  })

  /**
   * F1（回归）：目录读取失败是「未知」，不是「该账号没有这个模型」。
   *
   * 失败条目会按 `WARM_THROTTLE_MS` 缓存 60s，这 60s 内既不会重读、前置复查也不触发
   * ⇒ 若把失败当否定，用户看到的是「没有该模型（目录 0 项）」，而推理端点当时可能
   * 完全正常（Cookie 401 / 网关 5xx / 网络抖动都会被误报成权限问题）。
   */
  it('F1：目录 500 时发送仍然发生（fail-open），不报「没有该模型」', async () => {
    let catalogCalls = 0
    const adapter = new TodayAdapter({
      product: { ...TODAY_INTL, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{ accountId: 'acc1', credential: makeCred('fail-open.sig') }],
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.endsWith('/api/token')) return okJson({ token: 'jwt' })
        const path = new URL(url).pathname
        if (path === catalog) {
          catalogCalls += 1
          return new Response(null, { status: 500 })
        }
        if (path === selection) return okJson({ data: { selection: { type: 'official', optionId: luna.optionId } } })
        if (path === '/v1/messages') return okJson({ threadId: 'th-fo', messageId: 'u-fo' }, 202)
        if (url.includes('/v1/conversations/messages')) {
          return okJson({
            data: {
              items: [{
                id: 'a-fo',
                threadId: 'th-fo',
                role: 'assistant',
                state: 'completed',
                isFinal: true,
                body: { parts: [{ messageType: 'text', content: { text: '目录挂了也能发' } }] },
              }],
            },
          })
        }
        throw new Error('unexpected request: ' + url)
      },
    })
    // 生产路径（`prepareCall` → `resolveModel`，以及面板的 `listModels`）会**先**读一次目录；
    // 这一次 500 就是「失败条目进缓存」的现场。
    expect(await adapter.listModels('todayintl')).toEqual([])
    expect(catalogCalls).toBe(1)
    const text: string[] = []
    for await (const chunk of adapter.stream({
      provider: 'todayintl', model: 'gpt-6-luna', messages: hi,
    } as never)) {
      if (chunk.type === 'text-delta') text.push(chunk.text)
    }
    // 「发送仍发生」是行为判据：不接受「换成另一个错误」，必须真的把消息发出去。
    expect(text.join('')).toContain('目录挂了也能发')
    // 且失败条目仍在节流窗口内 ⇒ 不会为了这次发送再打一遍目录请求。
    expect(catalogCalls).toBe(1)
  })

  /**
   * F2（回归）：`lastCatalog` 是**按账号**的快照。新登录 / 换了 Cookie 的账号在里面
   * 根本没有条目 ⇒ 判据会把它当成「目录里没有该模型」直接拒掉，而它一次都没被读过。
   *
   * 判据用 **`catalog` 请求数**，不用「发送成功」：失败侧已被 F1 的 fail-open 兜住，
   * 光看「发出去了」无法区分「真的读过 B」与「蒙对了」。
   */
  it('F2：新增账号不在 lastCatalog 时先重读目录再判定（catalog 请求数 +1）', async () => {
    let slots = [{ accountId: 'acct-a', credential: makeCred('acct-a.sig') }]
    const catalogCalls: string[] = []
    const adapter = new TodayAdapter({
      product: { ...TODAY_INTL, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => slots,
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        if (url.endsWith('/api/token')) return okJson({ token: headers.get('cookie')?.includes('acct-a') ? 'a' : 'b' })
        const token = headers.get('authorization') ?? ''
        const path = new URL(url).pathname
        if (path === catalog) {
          catalogCalls.push(token)
          // A 只有 luna；B 有 pro（A 没有）
          return okJson({ data: { official: { items: token === 'Bearer a' ? [luna] : [pro] } } })
        }
        if (path === selection) {
          return okJson({ data: { selection: { type: 'official', optionId: token === 'Bearer a' ? luna.optionId : pro.optionId } } })
        }
        if (path === '/v1/messages') return okJson({ threadId: 'th-b', messageId: 'u-b' }, 202)
        if (url.includes('/v1/conversations/messages')) {
          return okJson({
            data: {
              items: [{
                id: 'a-b',
                threadId: 'th-b',
                role: 'assistant',
                state: 'completed',
                isFinal: true,
                body: { parts: [{ messageType: 'text', content: { text: 'B 收到了' } }] },
              }],
            },
          })
        }
        throw new Error('unexpected request: ' + url)
      },
    })
    // 只加载过 A 的目录（A 没有 pro）
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gpt-6-luna' }])
    expect(catalogCalls).toEqual(['Bearer a'])
    // 新登录账号 B（有 pro 权限），档案里还没有它
    slots = [...slots, { accountId: 'acct-b', credential: makeCred('acct-b.sig') }]
    const text: string[] = []
    for await (const chunk of adapter.stream({
      provider: 'todayintl', model: 'gemini-4-hydrogen', messages: hi,
    } as never)) {
      if (chunk.type === 'text-delta') text.push(chunk.text)
    }
    expect(text.join('')).toContain('B 收到了')
    // 关键断言：B 被**真的读过**（A 的缓存仍新鲜，故只有 B 那次新请求）
    expect(catalogCalls).toEqual(['Bearer a', 'Bearer b'])
  })

  /**
   * F3（M6 无牙的反例）：注释承诺「5s 超时 / 每份目录最多补查一次」，原先零用例 ——
   * 删掉 `AbortSignal.timeout(5000)` 仍然全绿。
   *
   * 这里用 fake timers 驱动平台超时（`AbortSignal.timeout` 内部是原生定时器，
   * 单测的假时钟碰不到它，故按它的语义用 setTimeout 复刻一份），并让 mock fetch
   * **只在 abort 时 reject**（真实 fetch 就是这样），从而真正走「到点放弃」这条路。
   */
  it('F3：pricing/status 5s 不返回就放弃，保留目录限制；每个账号每份目录只补查一次', async () => {
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms)
      return controller.signal
    })
    try {
      const statusCalls: string[] = []
      const adapter = new TodayAdapter({
        product: TODAY_INTL,
        slots: async () => ['a', 'b'].map((id) => ({ accountId: id, credential: makeCred('slow-' + id + '.sig') })),
        fetchImpl: async (input, init) => {
          const url = String(input)
          const headers = new Headers(init?.headers)
          if (url.endsWith('/api/token')) return okJson({ token: headers.get('cookie')?.includes('slow-a') ? 'a' : 'b' })
          const path = new URL(url).pathname
          if (path === catalog) {
            return okJson({ data: { official: { items: [{ ...pro, disabled: true, action: { toast: { message: '用量额度已耗尽' } } }] } } })
          }
          if (path === '/v1/pricing/status') {
            statusCalls.push(headers.get('authorization') ?? '')
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
            })
          }
          throw new Error('unexpected request: ' + url)
        },
      })
      const pending = adapter.listModels('todayintl')
      // 目录是**按账号串行**读的：a 的补查超时之后才会去读 b 的目录 ⇒ 两次 5s。
      await vi.advanceTimersByTimeAsync(5_010)
      // 两个账号各补查一次（每账号每份目录一次）
      expect(statusCalls).toEqual(['Bearer a', 'Bearer b'])
      await vi.advanceTimersByTimeAsync(5_010)
      // 超时只放弃「额度补查」，**不**吞掉目录：限制仍在、且没有凭空的 resetAt。
      expect(await pending).toEqual([])
      expect(adapter.listAllModels()).toMatchObject([
        { id: 'gemini-4-hydrogen', accountRestrictions: [{ accountId: 'a', reason: 'quota' }, { accountId: 'b', reason: 'quota' }] },
      ])
      for (const row of adapter.listAllModels()) {
        for (const restriction of row.accountRestrictions ?? []) expect(restriction).not.toHaveProperty('resetAt')
      }
      // 同一份目录再读一次（仍在 TTL 内）⇒ 不再补查第二次
      expect(await adapter.listModels('todayintl')).toEqual([])
      expect(statusCalls).toHaveLength(2)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  /**
   * F4：`unavailable` 原先吞三种成因（目录读挂 / 目录里没这模型 / 官方禁用无标签），
   * 面板无法区分。目录读挂必须单独成词，否则「Cookie 401」会被显示成「没有该模型」。
   */
  it('F4：目录读取失败的原因单独成词 catalog-failed，与「目录里没有该模型」区分', async () => {
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [
        { accountId: 'ok', credential: makeCred('cat-ok.sig') },
        { accountId: 'broken', credential: makeCred('cat-broken.sig') },
        { accountId: 'no-model', credential: makeCred('cat-nomodel.sig') },
      ],
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        if (url.endsWith('/api/token')) {
          const cookie = headers.get('cookie') ?? ''
          return okJson({ token: cookie.includes('broken') ? 'broken' : cookie.includes('nomodel') ? 'nomodel' : 'ok' })
        }
        if (new URL(url).pathname === catalog) {
          const token = headers.get('authorization')
          if (token === 'Bearer broken') return new Response(null, { status: 500 })
          if (token === 'Bearer nomodel') return okJson({ data: { official: { items: [pro] } } })
          return okJson({ data: { official: { items: [luna, pro] } } })
        }
        throw new Error('unexpected request: ' + url)
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gpt-6-luna' }, { id: 'gemini-4-hydrogen' }])
    expect(adapter.listAllModels()).toMatchObject([
      {
        id: 'gpt-6-luna',
        accountRestrictions: [
          { accountId: 'broken', reason: 'catalog-failed' },
          { accountId: 'no-model', reason: 'unavailable' },
        ],
      },
      // 该账号读挂了 ⇒ 对它**每个**模型都成立（`ok` / `no-model` 都有 pro ⇒ 都被跳过）
      { id: 'gemini-4-hydrogen', accountRestrictions: [{ accountId: 'broken', reason: 'catalog-failed' }] },
    ])
  })

  /**
   * F5：同 id 多账号时，受限账号排在前面会覆盖**可选账号**的展示（倍率/名称可能错）。
   */
  it.each([
    { label: '受限在前', order: ['limited', 'usable'] },
    { label: '可选在前', order: ['usable', 'limited'] },
  ])('F5：同 id 多账号时可选条目优先（$label）', async ({ order }) => {
    const restricted = { ...pro, name: 'Gemini Restricted', disabled: true }
    const selectable = { optionId: pro.optionId, name: 'Gemini Selectable', description: '消耗 2 倍' }
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => order.map((id) => ({ accountId: id, credential: makeCred('f5-' + id + '.sig') })),
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        if (url.endsWith('/api/token')) return okJson({ token: headers.get('cookie')?.includes('limited') ? 'limited' : 'usable' })
        const path = new URL(url).pathname
        if (path === catalog) {
          return okJson({ data: { official: { items: headers.get('authorization') === 'Bearer limited' ? [restricted] : [selectable] } } })
        }
        if (path === '/v1/pricing/status') return okJson({ data: { status: { plan: 'free' } } })
        throw new Error('unexpected request: ' + url)
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gemini-4-hydrogen', name: 'Gemini Selectable · x2' }])
    // 展示用可选账号那份（名称/倍率），限制原因仍如实列出受限账号
    expect(adapter.listAllModels()).toEqual([{
      id: 'gemini-4-hydrogen',
      name: 'Gemini Selectable · x2',
      accountRestrictions: [{ accountId: 'limited', reason: 'membership' }],
    }])
  })

  /**
   * F8：标签 → 会员限制的判据必须是**整词**。`promo`（促销）/ `Pro Max`（另一档）
   * 被子串或前缀判据命中时，面板会把促销标签显示成「需 Pro 会员」。
   */
  it.each([
    { text: 'Pro', expected: 'membership' },
    { text: 'pro+', expected: 'membership' },
    { text: ' Ultra ', expected: 'membership' },
    { text: 'promo', expected: 'unavailable' },
    { text: 'Pro Max', expected: 'unavailable' },
    { text: 'Pro+ Lite', expected: 'unavailable' },
  ])('F8：标签「$text」只按整词认会员（$expected）', ({ text, expected }) => {
    const [model] = parseTodayModelItems([{ optionId: 'model.gemini-4-hydrogen', disabled: true, tags: [{ text }] }])
    expect(model?.restriction).toBe(expected)
  })

  it.each([
    'out of credits',
    'You are out of credits for this model',
    'usage limit reached',
    'quota exhausted',
  ])('F8：英文额度文案 %s 归额度而不是会员', (message) => {
    const [model] = parseTodayModelItems([
      { optionId: 'model.gemini-4-hydrogen', disabled: true, action: { toast: { message } }, tags: [{ text: 'Pro' }] },
    ])
    expect(model?.restriction).toBe('quota')
  })

  it.each([
    { plan: 'pro', expected: 'quota' },
    { plan: 'pro+', expected: 'quota' },
    { plan: 'Professional', expected: 'quota' },
    { plan: 'ultra', expected: 'quota' },
    { plan: 'Ultra Max', expected: 'quota' },
    { plan: 'free', expected: 'membership' },
    { plan: 'team-pro', expected: 'membership' },
    { plan: '', expected: 'membership' },
  ])('F8：usage_locked 且套餐以 pro/ultra 开头才升级成额度（plan=$plan ⇒ $expected）', async ({ plan, expected }) => {
    const rows = await fetchTodayModels(makeCred('plan-' + plan.replace(/\W/g, '') + '.sig'), TODAY_INTL, {
      fetcher: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith(catalog)) return okJson({ data: { official: { items: [{ ...pro, disabled: true }] } } })
        return okJson({ data: { status: { serviceState: 'usage_locked', plan } } })
      },
    })
    expect(rows[0]?.restriction).toBe(expected)
  })

  it('F8：usage_locked 且 plan 是对象（{ id }）时同样升级成额度', async () => {
    const rows = await fetchTodayModels(makeCred('plan-object.sig'), TODAY_INTL, {
      fetcher: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith(catalog)) return okJson({ data: { official: { items: [{ ...pro, disabled: true }] } } })
        return okJson({ data: { status: { serviceState: 'usage_locked', plan: { id: 'pro' } } } })
      },
    })
    expect(rows[0]?.restriction).toBe('quota')
  })

  /**
   * F9：文案里的 N 原先只数**可选**条目，却写「目录 N 项」——与面板列出的条目数
   * 对不上（13 条目录只报 5）。两个数都要给，且必须出自同一份读数。
   */
  it('F9：报错同时给出目录总数与可选数（受限条目不计入可选）', async () => {
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'a', credential: makeCred('size-mixed.sig') }],
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith(catalog)) {
          return okJson({ data: { official: { items: [luna, { ...pro, disabled: true }] } } })
        }
        return okJson({ data: { status: { plan: 'free' } } })
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gpt-6-luna' }])
    const stream = adapter.stream({
      provider: 'todayintl',
      model: 'gpt-6-luna-typo',
      messages: hi,
    } as never)
    await expect(stream[Symbol.asyncIterator]().next())
      .rejects.toThrow('（本账号目录 2 项 / 其中可选 1 项）')
  })

  /**
   * F7（回归）：没有账号时 `catalog()` 必须早退，**但不得清空 `lastCatalog`** ——
   * 它是 `accountRestrictions` 的唯一数据源，清空会把「受限原因」一起丢掉。
   */
  it('F7：账号全部消失后早退，先前的受限原因不被清空', async () => {
    let slots = [{ accountId: 'a', credential: makeCred('vanish.sig') }]
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => slots,
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith(catalog)) return okJson({ data: { official: { items: [{ ...pro, disabled: true }] } } })
        return okJson({ data: { status: { plan: 'free' } } })
      },
    })
    expect(await adapter.listModels('todayintl')).toEqual([])
    expect(adapter.listAllModels()).toMatchObject([{ id: 'gemini-4-hydrogen', accountRestrictions: [{ accountId: 'a', reason: 'membership' }] }])
    slots = []
    // 早退：不重读、不清空 —— 受限原因仍然在（否则面板会从「受限」退化成「从未见过」）
    expect(await adapter.listModels('todayintl')).toEqual([])
    expect(adapter.listAllModels()).toMatchObject([{ id: 'gemini-4-hydrogen', accountRestrictions: [{ accountId: 'a', reason: 'membership' }] }])
  })
})

/**
 * 2026-12-20 双审 C / M12（PR #270）：
 * - 手动刷新失败**不得清空**上一次成功的目录（上游 500 只是「这次没读到」）；
 * - 失败如实回 `false`（RPC 据此报 `degraded`，不覆盖聚合快照）；
 * - 手动刷新**之前**开始的慢读取不得覆盖刷新结果（`catalogRevision` 守卫）。
 */
describe('Today 双审补齐：强制刷新失败保留旧目录 / 慢读不得覆盖刷新', () => {
  const catalog = '/v1/model-services/catalog'
  const pro = { optionId: 'model.gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: '消耗 5.5 倍', tags: [{ text: 'Pro' }] }

  function adapterWith(fetchImpl: (input: RequestInfo | URL) => Promise<Response>, accountId = 'a') {
    return new TodayAdapter({
      product: TODAY,
      slots: async () => [{ accountId, credential: { ...makeCred('keep.sig'), realm: TODAY.realm } }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
  }

  it('前一次成功 → force 刷新上游 500 ⇒ listModels 仍保留旧模型，refreshForPanel 返回 false', async () => {
    let calls = 0
    const adapter = adapterWith(async input => {
      const url = String(input)
      if (url.endsWith('/api/token')) return okJson({ token: 'a' })
      if (new URL(url).pathname === catalog) {
        calls++
        if (calls === 1) return okJson({ data: { official: { items: [pro] } } })
        return new Response('upstream down', { status: 500 })
      }
      throw new Error('不应发起其它请求')
    })
    const first = await adapter.listModels('today')
    expect(first.map(m => m.id)).toEqual(['gemini-4-hydrogen'])
    await expect(adapter.refreshForPanel(), '上游 500 不是可信成功').resolves.toBe(false)
    expect(calls).toBe(2)
    const after = await adapter.listModels('today')
    expect(after.map(m => m.id), '失败不得把上一份成功目录清空').toEqual(['gemini-4-hydrogen'])
    expect(adapter.listAllModels().map(m => m.id), '面板同步视图同样保留').toContain('gemini-4-hydrogen')
  })

  it('失败后的旧目录按 60s 节流重试：60s 内不重打上游，过 60s 普通读取会再试', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const T0 = new Date('2026-12-20T00:00:00Z').getTime()
    vi.setSystemTime(T0)
    let calls = 0
    let broken = false
    const adapter = adapterWith(async input => {
      const url = String(input)
      if (url.endsWith('/api/token')) return okJson({ token: 'a' })
      if (new URL(url).pathname === catalog) {
        calls++
        if (broken) return new Response('down', { status: 500 })
        return okJson({ data: { official: { items: [pro] } } })
      }
      throw new Error('不应发起其它请求')
    })
    await adapter.listModels('today')
    expect(calls).toBe(1)

    // T0+61s：TTL（300s）内，但 force 仍绕过缓存 → 打上游并失败。
    vi.setSystemTime(T0 + 61_000)
    broken = true
    await expect(adapter.refreshForPanel()).resolves.toBe(false)
    expect(calls).toBe(2)

    // 失败后 60s 内：普通读取命中「保留的旧目录」，不再打上游（节流）。
    vi.setSystemTime(T0 + 61_000 + 59_000)
    expect((await adapter.listModels('today')).map(m => m.id)).toEqual(['gemini-4-hydrogen'])
    expect(calls, '失败后 60s 内不得重打').toBe(2)

    // 过了 60s 节流（但仍未满 300s TTL）：普通读取必须再试一次。
    broken = false
    vi.setSystemTime(T0 + 61_000 + 60_001)
    expect((await adapter.listModels('today')).map(m => m.id)).toEqual(['gemini-4-hydrogen'])
    expect(calls, '失败 60s 后应重试（旧实现的 300s TTL 不会这么早重试）').toBe(3)
  })

  it('E：刷新成功后 listAllModels 的 accountRestrictions 仍保留', async () => {
    const adapter = adapterWith(async input => {
      const url = String(input)
      if (url.endsWith('/api/token')) return okJson({ token: 'a' })
      if (new URL(url).pathname === catalog) {
        return okJson({ data: { official: { items: [{ ...pro, disabled: true }] } } })
      }
      return okJson({ data: { status: { plan: 'free' } } })
    })
    await adapter.listModels('today')
    expect(adapter.listAllModels().find(m => m.id === 'gemini-4-hydrogen')?.accountRestrictions)
      .toEqual([{ accountId: 'a', reason: 'membership' }])
    await expect(adapter.refreshForPanel()).resolves.toBe(true)
    expect(adapter.listAllModels().find(m => m.id === 'gemini-4-hydrogen')?.accountRestrictions,
      '刷新后账号级限制丢失（面板会把受限账号误报成可选）').toEqual([{ accountId: 'a', reason: 'membership' }])
  })

  it('M12：手动刷新之前开始的慢读取不得覆盖刷新后的新目录', async () => {
    const pending: Array<(response: Response) => void> = []
    let calls = 0
    const adapter = adapterWith(async input => {
      const url = String(input)
      if (url.endsWith('/api/token')) return okJson({ token: 'a' })
      if (new URL(url).pathname === catalog) {
        calls++
        const n = calls
        return await new Promise<Response>((resolve) => { pending.push((r) => resolve(r)) })
      }
      throw new Error('不应发起其它请求')
    })
    const newModel = { optionId: 'model.deepseek-v4-1-flash', name: 'New Model' }
    // ① 先发起普通读取（修订 0），它的远端响应挂起（旧读）。
    const slow = adapter.listModels('today')
    await vi.waitFor(() => expect(pending.length).toBe(1))
    // ② 期间手动刷新（修订 1）并先返回新目录。
    const refresh = adapter.refreshForPanel()
    await vi.waitFor(() => expect(pending.length).toBe(2))
    pending[1]!(okJson({ data: { official: { items: [newModel] } } }))
    await expect(refresh).resolves.toBe(true)
    // ③ 迟到的旧读才返回旧目录。
    pending[0]!(okJson({ data: { official: { items: [pro] } } }))
    await slow
    // ④ 旧读不得把 lastCatalog 改回旧目录。
    const final = await adapter.listModels('today')
    expect(final.map(m => m.id), '慢的旧读覆盖了手动刷新结果').toEqual(['deepseek-v4-1-flash'])
  })
})
