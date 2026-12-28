import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it, expect } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { BlockAssembler, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { doubaoAmount, doubaoQuotaWindows, doubaoSubscriptionName, doubaoRemoteModels, doubaoTagList, doubaoTagSuffix, parseDoubaoEnvelope, doubaoErrorText } from '../../src/doubao-upstream.js'
import { DoubaoAdapter, parseDoubaoFrames, doubaoTextDeltaOf, doubaoStreamErrorOf, buildDoubaoChatBody, DOUBAO_FALLBACK_MODELS } from '../../src/doubao-adapter.js'
import { DOUBAO_BRIEF_LIST_PATH, DOUBAO_CHAT_PATH } from '../../src/doubao-upstream.js'
import { readCatalogCache, setCatalogCacheEnabledForTest, writeCatalogCache } from '../../src/model-catalog-cache.js'
import { doubaoConversationKeyOf, getDoubaoConversation, resetDoubaoConversationCacheForTest } from '../../src/doubao-conversation.js'

const options: GenerateOptions = {
  provider: 'doubao',
  model: 'person-deepseek-v4-1-flash-261017',
  messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
}

function adapterWithResponse(raw: string): DoubaoAdapter {
  return new DoubaoAdapter({
    credentialRef: credentialRef('DOUBAO_TEST'),
    slots: async () => [{ accountId: 'test', credential: { cookie: 'sessionid=test' } }],
    fetchImpl: async () => new Response(raw, { headers: { 'Content-Type': 'text/event-stream' } }),
  })
}

/** 合成的目录响应：所选模式只有一行，item_id 由用例显式给出。 */
function singleRowTaskCatalog(key: string, itemId: unknown, extra: Record<string, unknown> = {}) {
  return doubaoRemoteModels({
    mode_list: { item_list: [{
      mode_id: '3',
      show_reasoning_effort: true,
      model_list: { item_list: [{
        model_item_key: key,
        name: 'Synthetic task model',
        default_mode: 3,
        item_id: itemId,
        ...extra,
      }] },
    }] },
  })
}

beforeEach(() => resetDoubaoConversationCacheForTest())

describe('doubao quota parsing', () => {
  it('parses thousand-separated amounts and <1', () => {
    expect(doubaoAmount('1,600')).toBe(1600)
    expect(doubaoAmount('9,000')).toBe(9000)
    expect(doubaoAmount('<1')).toBe(1)
    expect(doubaoAmount('0.65x')).toBeUndefined()
    expect(doubaoAmount(1600)).toBe(1600)
  })

  it('reads windows from both sections', () => {
    const env = { code: 0, data: { current_subscription: { display: { short_name: '免费体验' } }, incentive_quota_section: { window_limit_groups: [{ feature_group: 'doubao_activity_reward_quota', feature_group_name: '活动赠送额度', window_limits: [{ total_amount: '1,600', used_amount: '<1', end_time: 1795413494808 }] }] }, window_limit_section: {} } }
    const wins = doubaoQuotaWindows(env)
    expect(wins).toHaveLength(1)
    expect(wins[0].total).toBe(1600)
    expect(wins[0].featureGroupName).toBe('活动赠送额度')
    expect(doubaoSubscriptionName(env)).toBe('免费体验')
  })

  it('reads quota from real captured response', () => {
    const raw = '{"data":{"current_subscription":{"display":{"product_name":"个人订阅","short_name":"免费体验"}},"incentive_quota_section":{"window_limit_groups":[{"feature_group":"doubao_activity_reward_quota","feature_group_name":"活动赠送额度","window_limits":[{"end_time":1795413494808,"total_amount":"1,600","used_amount":"<1","used_percent":0}]}]},"window_limit_section":{}},"code":0}'
    const env = parseDoubaoEnvelope(raw)!
    expect(env.code).toBe(0)
    expect(doubaoQuotaWindows(env)[0].total).toBe(1600)
  })

  it('surfaces upstream error text', () => {
    const env = parseDoubaoEnvelope('{"data":null,"code":710010202,"msg":"系统错误","message":"common invalid param"}')!
    expect(doubaoErrorText(env)).toBe('common invalid param')
  })
})

describe('doubao model catalog parsing', () => {
  it('extracts models from nested tree, de-dups by key', () => {
    const payload = { data: { entry_list: [
      { model_item_key: 'seed-lite-7b', name: '豆包 2.1 Lite', default_mode: 3, tag_list: ['限时优惠 0.01x'] },
      { model_item_key: 'seed-lite-7b', name: '' },
      { nested: [ { model_item_key: '5', name: '豆包 2.1 Pro', default_mode: 3, tag_list: [{ text: '0.65x' }] } ] },
    ] } }
    const models = doubaoRemoteModels(payload)
    expect(models).toHaveLength(2)
    expect(models[0].name).toBe('豆包 2.1 Lite')
    expect(models[0].modeId).toBe('3')
    expect(models[1].tags).toEqual(['0.65x'])
  })

  it('uses reasoning levels only from a model-menu mode that enables them', () => {
    const item = {
      model_item_key: 'flash', name: 'Flash', default_mode: 3,
      reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 7, name: '最高' }] },
    }
    const models = doubaoRemoteModels({ data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { mode_list: { item_list: [
      { mode_id: '1', show_reasoning_effort: false, model_list: { item_list: [item] } },
      { mode_id: '3', show_reasoning_effort: true, model_list: { item_list: [item] } },
    ] } } } }] } })
    expect(models).toHaveLength(1)
    expect(models[0].reasoning?.efforts).toEqual([{ id: '3', name: '低' }, { id: '7', name: '最高' }])
    const disabled = doubaoRemoteModels({ data: { entry_list: [{ active_switch_conf: {
      menu_conf_v2: { mode_list: { item_list: [{
        mode_id: '1', show_reasoning_effort: false, model_list: { item_list: [item] },
      }] } },
    } }] } })
    expect(disabled[0].reasoning).toBeUndefined()
  })

  /**
   * ⚠️ 2026-12-27（GitHub #331）**语义反转**：路由统一为工作模式后，
   * `default_mode: 1` 不再把整条模型降级到对话模式 ——
   * 工作模式菜单里的档位声明**是**这条路由的真实能力，必须保留。
   *
   * （旧用例名是「does not transfer task efforts to a default chat route」，
   * 那时路由会落到 `'1'`，转移档位属于谎报能力；现在路由就是 `'3'`。）
   */
  it('keeps task-menu efforts now that the route is work mode, regardless of menu order', () => {
    const model = { model_item_key: 'shared', name: 'Shared', default_mode: 1 }
    const chat = { mode_id: '1', show_reasoning_effort: false, model_list: { item_list: [model] } }
    const task = { mode_id: '3', show_reasoning_effort: true, model_list: { item_list: [{
      ...model, reasoning_effort_config: { option_list: [{ level: 7, name: '最高' }] },
    }] } }
    for (const modes of [[chat, task], [task, chat]]) {
      expect(doubaoRemoteModels({ mode_list: { item_list: modes } })).toEqual([
        {
          key: 'shared', name: 'Shared', modeId: '3', tags: [],
          reasoning: { efforts: [{ id: '7', name: '最高' }] },
        },
      ])
    }
  })

  /**
   * ⚠️⚠️ GitHub #331（2026-12-27）：上游**不只用 `mode_id` 标识工作模式菜单**。
   *
   * `menu_conf_v2` 里还有两种等价写法：`agent_mode: 1` 与
   * `default_conversation_mode: 'office'`。旧实现只认 `mode_id` ⇒ 这类菜单下的
   * 模型拿不到 `menuMode`，退化成按 `default_mode` 猜，chat/task 双入口时偏向 `'1'`。
   */
  describe('工作模式菜单的三种写法（#331）', () => {
    const model = { model_item_key: 'shared', name: 'Shared' }
    const withEfforts = {
      ...model, reasoning_effort_config: { option_list: [{ level: 7, name: '最高' }] },
    }
    /**
     * ⚠️ 判据必须落在 **`itemId` 的取值来源**上：`modeId` 现在恒为 `'3'`，
     * 无论菜单能否被识别都一样 ⇒ 只断言 `modeId` 是**恒真**的，
     * 抓不到「菜单没认出来」（该变异实测全绿）。两个菜单给不同 `item_id`，
     * 只有认出工作菜单才会选到 `10002`。
     */
    const chatRow = { ...withEfforts, item_id: 7 }
    const taskRow = { ...withEfforts, item_id: 10002 }
    const cases = [
      ['mode_id', { mode_id: '3', show_reasoning_effort: true, model_list: { item_list: [taskRow] } }],
      ['agent_mode', { agent_mode: 1, show_reasoning_effort: true, model_list: { item_list: [taskRow] } }],
      ['default_conversation_mode', { default_conversation_mode: 'office', show_reasoning_effort: true, model_list: { item_list: [taskRow] } }],
    ] as const

    it.each(cases)('以 %s 标识的工作菜单同样产出 modeId=3、档位与工作菜单的 itemId', (_kind, menu) => {
      const models = doubaoRemoteModels({
        // 同一模型同时在对话菜单（item_id=7）与工作菜单：必须选工作菜单那一条
        mode_list: {
          item_list: [
            { mode_id: '1', show_reasoning_effort: false, model_list: { item_list: [chatRow] } },
            menu,
          ],
        },
      })
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({
        key: 'shared',
        modeId: '3',
        itemId: 10002,
        reasoning: { efforts: [{ id: '7', name: '最高' }] },
      })
    })

    /**
     * ⚠️ 采纳 PR #332 的判据（2026-12-27）：工作菜单节点**自身也可能带 `item_list`**。
     * 旧写法多加了 `item_list === undefined` 条件 ⇒ 这类菜单认不出来、退回对话模式。
     * 判据只需「不是模型行」（模型行必带非空 `model_item_key`）。
     */
    it('★★ 工作菜单节点自身带 item_list 时仍要认出（PR #332 判据）', () => {
      const models = doubaoRemoteModels({
        mode_list: {
          item_list: [
            { mode_id: '1', model_list: { item_list: [{ ...withEfforts, item_id: 7 }] } },
            {
              agent_mode: 1,
              show_reasoning_effort: true,
              item_list: [{ ...withEfforts, item_id: 10003 }],
            },
          ],
        },
      })
      expect(models).toHaveLength(1)
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 10003 })
    })

    /**
     * ⚠️ 同一 key 在不同菜单下的 `total_window_size` 可能不同（PR #332）。
     * 窗口量必须取**选中的那套菜单**，不能被没被选中的对话菜单压过。
     */
    it('★★ 窗口量取自被选中的工作菜单行，而不是对话菜单行', () => {
      const withWindow = (window: number, itemId: number) => ({
        ...withEfforts,
        item_id: itemId,
        model_extra_params: { total_window_size: window },
      })
      const models = doubaoRemoteModels({
        mode_list: {
          item_list: [
            { mode_id: '1', model_list: { item_list: [withWindow(131_072, 7)] } },
            { mode_id: '3', model_list: { item_list: [withWindow(1_048_576, 10002)] } },
          ],
        },
      })
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 10002, contextWindow: 1_048_576 })
    })

    it('★ 只有对话菜单时也产出 modeId=3（路由与请求体同源）', () => {
      const models = doubaoRemoteModels({
        mode_list: { item_list: [{ mode_id: '1', model_list: { item_list: [{ ...model, item_id: 0 }] } }] },
      })
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 0 })
      // 对话菜单没有档位声明 ⇒ 不得凭空造出 reasoning
      expect(models[0]?.reasoning).toBeUndefined()
    })

    /**
     * ⚠️⚠️ 这条用例**必须断言会随守卫变化的值**（双审 F3，2026-12-28）。
     *
     * 旧版只断言 `modeId === '3'` —— 而 #331 之后 `modeId` **恒为** `'3'`，
     * 于是「删掉形状守卫」这个变异**全绿（270 passed）**，等于没测。
     * 实测（对抗审计给出的 payload）：模型行带 `agent_mode:1` 时，
     * 守卫是否存在会改变 `itemId`（7 ↔ 10001）与 `reasoning`。
     */
    it('★★ agent_mode 出现在模型行上时**不得**被误判成菜单（形状守卫，判 itemId 来源）', () => {
      const chatRow = { ...model, item_id: 7 }
      const models = doubaoRemoteModels({
        mode_list: {
          item_list: [
            // 对话菜单：同 key 的普通模型行（item_id 7）
            { mode_id: '1', model_list: { item_list: [chatRow] } },
            // 模型行**自己**带 agent_mode:1 —— 不得被当成菜单节点
            {
              model_list: {
                item_list: [
                  { ...model, agent_mode: 1, item_id: 10001, show_reasoning_effort: true,
                    reasoning_effort_config: { option_list: [{ level: 7, name: '最高' }] } },
                ],
              },
            },
          ],
        },
      })
      expect(models).toHaveLength(1)
      // 守卫在：该行不被当菜单 ⇒ 同一 key 仍有对话菜单行可用 ⇒ itemId 取 7、且不继承假档位
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 7 })
      expect(models[0]?.reasoning, '模型行的 show_reasoning_effort 不得被当成菜单能力').toBeUndefined()
    })

    /**
     * ⚠️ 双审 F4（2026-12-28）：`default_conversation_mode === 'office'` 这条推断
     * 原来**没有**形状守卫，模型行带该字段会被误标成任务菜单行，
     * 把同 key 的 `itemId` 从工作菜单的 10002 变成 `undefined`。
     */
    /**
     * ⚠️⚠️ 双审 A（2026-12-28）：窗口量的**兜底不能跨菜单**。
     *
     * 原写法 `chosen.find(...) ?? rows.find(...)`：当「选中的工作行没有
     * `total_window_size`、而对话行有」时，会拿到对话行的窗口 ——
     * 实测 `itemId:10002`（工作行）配 `contextWindow:131072`（对话行），
     * 正是 PR #332 想消灭的形态。
     */
    it('★★ 选中的工作行没有窗口量时**不得**取对话菜单的窗口（兜底不跨菜单）', () => {
      const withWindow = (window: number, itemId: number) => ({
        ...model, item_id: itemId, model_extra_params: { total_window_size: window },
      })
      const models = doubaoRemoteModels({
        mode_list: {
          item_list: [
            { mode_id: '1', model_list: { item_list: [withWindow(131_072, 7)] } },
            // 选中的工作行：有 item_id 但**没有** total_window_size
            { mode_id: '3', model_list: { item_list: [{ ...model, item_id: 10002 }] } },
          ],
        },
      })
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 10002 })
      expect(models[0]?.contextWindow, '不许拿对话菜单的 131072 冒充工作行的窗口').toBeUndefined()
    })

    it('★ 不属于任何菜单的行仍然可以作为窗口量来源（兜底的合法用途）', () => {
      const models = doubaoRemoteModels({
        // 顶层 model_list 里另有一条同 key 的普通声明（menuMode undefined）
        model_list: { item_list: [{ ...model, model_extra_params: { total_window_size: 262_144 } }] },
        mode_list: {
          item_list: [
            { mode_id: '3', model_list: { item_list: [{ ...model, item_id: 10002 }] } },
          ],
        },
      })
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 10002, contextWindow: 262_144 })
    })

    it('★★ 模型行带 default_conversation_mode:"office" 时也不得被误判成菜单', () => {
      const models = doubaoRemoteModels({
        mode_list: {
          item_list: [
            { mode_id: '1', model_list: { item_list: [{ ...model, item_id: 7 }] } },
            { mode_id: '3', model_list: { item_list: [{ ...model, item_id: 10002 }] } },
            // 模型行（在非菜单层级）带 office 字段
            { model_list: { item_list: [{ ...model, default_conversation_mode: 'office', item_id: 10001 }] } },
          ],
        },
      })
      expect(models[0]).toMatchObject({ key: 'shared', modeId: '3', itemId: 10002 })
    })
  })

  describe('模型目录同时包含完整项和引用项', () => {
    const key = 'person-qwen4-max'
    const ref = { model_item_key: key, item_id: '10001' }
    const item = {
      model_item_key: key, item_id: 10001, default_mode: '3', name: 'Qwen 4 Max',
      reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 6, name: '极高' }] },
    }
    const mode = { mode_id: '3', show_reasoning_effort: true }

    it.each([true, false])('保留完整项的档位，引用在前=%s', (first) => {
      const refs = { default_model: ref, support_models: [ref] }
      const list = { model_list: { item_list: [item] } }
      const [model] = doubaoRemoteModels({ ...mode, ...(first ? { ...refs, ...list } : { ...list, ...refs }) })
      expect(model?.reasoning?.efforts).toEqual([{ id: '3', name: '低' }, { id: '6', name: '极高' }])
      const body = JSON.parse(buildDoubaoChatBody({
        ...options, model: key, reasoningEffort: '6' as GenerateOptions['reasoningEffort'],
      }, model!))
      expect(body.option.need_deep_think).toBe(10001)
      expect(body.option.model_config).toMatchObject({ model_item_key: key, reasoning_effort: '6' })
    })

    it('引用仍参与路由编号判定，只有引用时不生成档位', () => {
      const [only] = doubaoRemoteModels({ ...mode, support_models: [ref] })
      expect(only).toMatchObject({ key, modeId: '3', itemId: 10001 })
      expect(only?.reasoning).toBeUndefined()
      const [conflict] = doubaoRemoteModels({
        ...mode, default_model: { ...ref, item_id: '10002' }, model_list: { item_list: [item] },
      })
      expect(conflict?.itemId).toBeUndefined()
    })

    it('完整项缺少档位、显式关闭或档位冲突时仍不公开档位', () => {
      for (const other of [
        { ...ref, name: 'Qwen 4 Max' },
        { ...item, show_reasoning_effort: false },
        { ...item, reasoning_effort_config: { option_list: [{ level: 5, name: '高' }] } },
      ]) {
        const [model] = doubaoRemoteModels({ ...mode, model_list: { item_list: [item, other] }, support_models: [ref] })
        expect(model?.key).toBe(key)
        expect(model?.reasoning).toBeUndefined()
      }
    })

    it('同一模式的两个完整声明档位相同仍公开；缺档位/不同档位在两种顺序下都隐藏', () => {
      // ⚠️ M19：如果 `sameEfforts` 的 JSON.stringify 比较被换成引用比较（===），
      //    两个**内容相同但对象不同**的完整声明会被误判为冲突 ⇒ 档位被整组隐藏。
      //    这里必须是两条独立的声明对象（各带自己的 reasoning_effort_config），
      //    所以 `declarations` 至少 2 项（引用项已被滤掉，不参与比较）。
      const twin = {
        model_item_key: key, item_id: 10001, default_mode: '3', name: 'Qwen 4 Max 副本',
        reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 6, name: '极高' }] },
      }
      const [same] = doubaoRemoteModels({ ...mode, model_list: { item_list: [item, twin] }, support_models: [ref] })
      expect(same?.reasoning?.efforts).toEqual([{ id: '3', name: '低' }, { id: '6', name: '极高' }])

      // 完整项缺档位：有 name / default_mode 等字段 ⇒ 不是引用项，必须参与一致性比较。
      const missing = { model_item_key: key, item_id: 10001, default_mode: '3', name: 'Qwen 4 Max（缺档位）' }
      // 完整项档位不同：与 item 冲突 ⇒ 整组隐藏（两种先后顺序都验）。
      const conflict = {
        ...twin,
        reasoning_effort_config: { option_list: [{ level: 5, name: '高' }] },
      }
      for (const other of [missing, conflict]) {
        for (const list of [[item, other], [other, item]]) {
          const [model] = doubaoRemoteModels({ ...mode, model_list: { item_list: list }, support_models: [ref] })
          expect(model?.key).toBe(key)
          expect(model?.reasoning).toBeUndefined()
        }
      }
    })
  })

  it('parses tag list (string + {text} shapes)', () => {
    expect(doubaoTagList(['小额免费', { text: '0.65x' }, 42])).toEqual(['小额免费', '0.65x'])
    expect(doubaoTagSuffix(['限时优惠 0.01x'])).toBe('限时优惠 0.01x')
  })

  it('has a 14+ model fallback snapshot', () => {
    expect(DOUBAO_FALLBACK_MODELS.length).toBeGreaterThanOrEqual(14)
    expect(DOUBAO_FALLBACK_MODELS.some((m) => m.key === 'person-qwen4-max')).toBe(true)
  })
})

describe('doubao stream frame parsing', () => {
  const sample = [
    'id: 0', 'event: SSE_HEARTBEAT', 'data: {}', '',
    'id: 1', 'event: STREAM_CHUNK', 'data: {"patch_op":[{"patch_value":{"content_block":[{"block_type":10000,"content":{"text_block":{"text":"你好"}}}]}}]}', '',
    'id: 2', 'event: STREAM_CHUNK', 'data: {"patch_op":[{"patch_value":{"block_type":10000,"content":{"text_block":{"text":"，世界"}}}}]}', '',
    'id: 3', 'event: SSE_REPLY_END', 'data: {"end_type":3}', '',
  ].join('\n')

  it('parses three-line frames', () => {
    const frames = parseDoubaoFrames(sample)
    expect(frames).toHaveLength(4)
    expect(frames[1].event).toBe('STREAM_CHUNK')
  })

  it('extracts text deltas from block_type 10000', () => {
    const frames = parseDoubaoFrames(sample)
    const deltas = frames.map((f) => doubaoTextDeltaOf(f.data)).filter((t) => t.length > 0)
    expect(deltas).toEqual(['你好', '，世界'])
  })

  it('detects in-stream business errors', () => {
    expect(doubaoStreamErrorOf('{"code":710022004,"msg":"rate limited"}')).toEqual({ code: 710022004, message: 'rate limited' })
    expect(doubaoStreamErrorOf('{"code":0}')).toBeUndefined()
  })

  it('preserves every text delta in the final DSH assistant block', async () => {
    const assembler = new BlockAssembler()
    const chunks: StreamChunk[] = []
    for await (const chunk of adapterWithResponse(sample).stream(options)) {
      chunks.push(chunk)
      assembler.push(chunk)
    }

    const deltas = chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : [])
    expect(deltas).toEqual(['你好', '，世界'])
    const block = { type: 'text', text: deltas.join('') }
    expect(assembler.blocks()).toEqual([block])
    expect(chunks.slice(-2)).toEqual([
      { type: 'block-end', index: 0, block },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('reports EMPTY_RESPONSE instead of success when there is no text', async () => {
    const raw = 'id: 0\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n'
    await expect(async () => {
      for await (const _chunk of adapterWithResponse(raw).stream(options)) void _chunk
    }).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
  })
})

describe('doubao chat body', () => {
  /**
   * ⚠️ 2026-12-27（GitHub #331）：路由参数**统一为工作模式**，
   * 旧契约「chat 模型走 `agent_mode=2` / `mode_id='1'`」已被推翻。
   * 这里锁的是新契约：连「只在对话菜单里存在」的 `'0'` 也走工作模式三件套，
   * 但 `model_item_key` 与 `need_deep_think` 仍是它自己的 `0`。
   */
  /**
   * ⚠️ 双审 C（2026-12-28）：`modeId` 现在是**目录元数据**，没有请求路径读它
   * （路由四件套是常量）。它的值仍要与「统一工作模式」一致，否则面板展示会与实际请求分叉；
   * 这条同时锁住「兜底表被改回 `'1'`」这类变异（原先实测 270 全绿）。
   */
  /**
   * ⚠️⚠️ 口径（2026-12-28 用户拍板）：**只有工作模式模型走工作模式**。
   * 兜底表里 `'0'`（豆包快速）/`'3'`（豆包专家）只在对话菜单存在 ⇒ 必须 `'1'`，
   * 否则会消耗会员付费额度（用户明确不接受）。
   */
  it('★ 兜底表的 modeId 与真实菜单一致：0/3 是对话，工作模型是工作模式', () => {
    const of = (key: string) => DOUBAO_FALLBACK_MODELS.find((m) => m.key === key)?.modeId
    expect(of('0'), '只在对话菜单').toBe('1')
    expect(of('3'), '只在对话菜单').toBe('1')
    for (const key of ['9', '5', 'person-deepseek-v4-1-flash-261017', 'person-qwen4-max']) {
      expect(of(key), key + ' 是工作模式模型').toBe('3')
    }
  })

  it('★★ 目录外自定义 id（合成条目）必须走**对话模式**，不得烧会员额度', () => {
    const synth = { key: 'my-custom-id', name: 'my-custom-id', modeId: '1', tags: [], synthesized: true }
    const body = JSON.parse(buildDoubaoChatBody(
      { provider: 'doubao', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], model: 'my-custom-id' },
      synth,
    ))
    expect(body.option.agent_mode, '自定义 id 用对话路由').toBe(2)
    expect(body.option.conversation_mode).toBe(1)
    expect(body.option.conversation_init_ext.mode_id).toBe('1')
    expect(body.option.aggregate_params.mode_id).toBe('1')
    expect(body.option.aggregate_params.agent_mode).toBe('2')
    expect(body.ext.agent_mode).toBe('2')
  })

  it('只在对话菜单的 "0" 走对话路由（agent_mode 2 / mode_id 1）', () => {
    const body = JSON.parse(buildDoubaoChatBody({ provider: 'doubao', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], model: '0' }, DOUBAO_FALLBACK_MODELS[0]!))
    expect(body.option.agent_mode).toBe(2)
    expect(body.option.conversation_mode).toBe(1)
    expect(body.ext.agent_mode).toBe('2')
    expect(body.option.conversation_init_ext.mode_id).toBe('1')
    expect(body.option.aggregate_params.mode_id).toBe('1')
    expect(body.option.aggregate_params.conversation_mode).toBe('1')
    expect(body.option.aggregate_params.agent_mode).toBe('2')
    expect(body.option.conversation_init_ext.model_item_key).toBe('0')
    expect(body.option.need_deep_think, 'item_id 仍取该模型自己的真实值').toBe(0)
  })

  /**
   * ⚠️⚠️ 这条走**真实 `DoubaoAdapter.stream()`**（不是手搓 `buildDoubaoChatBody`），
   * 目的是锁住 `resolveRemoteModel()` 对「目录外 id」的合成条目 —— 用户拍板要求
   * **自定义 id 绝不烧会员额度**，所以合成条目必须是对话模式（`mode_id:'1'`）。
   * 直接测 `buildDoubaoChatBody` 抓不到这条：合成条目由 adapter 内部生成。
   */
  it('★★ 目录外 id（真实 stream 路径）发出的 mode_id 必须是 1', async () => {
    let body: Record<string, any> | undefined
    const adapter = new DoubaoAdapter({
      credentialRef: credentialRef('DOUBAO_TEST'),
      slots: async () => [{ accountId: 'test', credential: { cookie: 'sessionid=test' } }],
      fetchImpl: async (_url: unknown, init?: { body?: unknown }) => {
        body = JSON.parse(String(init?.body)) as Record<string, any>
        return new Response('id: 0\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      },
    })
    await expect(async () => {
      for await (const _chunk of adapter.stream({
        provider: 'doubao',
        model: 'my-custom-id-not-in-catalog',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) void _chunk
    }).rejects.toBeDefined()
    expect(body, '必须真的发出过请求').toBeDefined()
    expect(body!.option.agent_mode, '自定义 id 用对话路由').toBe(2)
    expect(body!.option.conversation_mode).toBe(1)
    expect(body!.option.conversation_init_ext.mode_id).toBe('1')
    expect(body!.option.aggregate_params.mode_id).toBe('1')
  })

  it('★★ 工作模式模型走工作路由，且五处路由字段同源', () => {
    const model = DOUBAO_FALLBACK_MODELS.find((m) => m.key === 'person-deepseek-v4-1-flash-261017')!
    const body = JSON.parse(buildDoubaoChatBody({ provider: 'doubao', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], model: model.key }, model))
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_mode).toBe(2)
    expect(body.ext.agent_mode).toBe('1')
    expect(body.option.conversation_init_ext.mode_id).toBe('3')
    expect(body.option.aggregate_params.mode_id).toBe('3')
    expect(body.option.aggregate_params.agent_mode).toBe('1')
    expect(body.option.aggregate_params.conversation_mode).toBe('2')
  })
  it('routes task models to agent_mode 1 / mode_id 3', () => {
    // ⚠️ 兜底表现在**全部** modeId='3' ⇒ 按 modeId 取会恒取第一项「豆包 快速 '0'」，
    //    名字里的「任务模型」名不副实。按 key 显式取（双审 F5）。
    const model = DOUBAO_FALLBACK_MODELS.find((m) => m.key === 'person-deepseek-v4-1-flash-261017')!
    const body = JSON.parse(buildDoubaoChatBody({ provider: 'doubao', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], model: model.key }, model))
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_init_ext.mode_id).toBe('3')
  })

  it('uses the independent task-mode deep-think switch with an explicit effort', () => {
    const base = DOUBAO_FALLBACK_MODELS.find((m) => m.key === 'person-deepseek-v4-1-flash-261017')!
    const task = { ...base, modeId: '3' }
    const selected: GenerateOptions = { ...options, reasoningEffort: '6' as GenerateOptions['reasoningEffort'] }
    const body = JSON.parse(buildDoubaoChatBody(selected, task))
    expect(body.option.need_deep_think).toBe(10001)
    expect(body.ext.use_deep_think).toBe('10001')
    expect(body.option.conversation_init_ext.reasoning_effort).toBe('6')
  })

  it.each([
    ['0', 0], ['3', 3], ['5', 5], ['9', 9], ['seed-lite-7b', 10001],
    ['person-qwen4-max', 10001], ['person-glm-5-3-flash-261111', 10001],
    ['person-deepseek-v4-1-flash-261017', 10001],
  ] as const)('未选思考档位时，离线目录仍按 %s 路由', (key, itemId) => {
    const model = DOUBAO_FALLBACK_MODELS.find((m) => m.key === key)!
    const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, model))
    expect(body.option.need_deep_think).toBe(itemId)
    expect(body.ext.use_deep_think).toBe(String(itemId))
    expect(body.option.conversation_init_ext.reasoning_effort).toBe('4')
    expect(body.option.model_config.model_item_key).toBe(key)
  })

  it('只从所选模式读取 item_id，其它模式不参与', () => {
    const key = 'person-new'
    const item = { model_item_key: key, default_mode: 3 }
    const models = doubaoRemoteModels([
      { mode_id: '1', items: [{ ...item, item_id: 3 }, { model_item_key: '0', item_id: 0 }] },
      { mode_id: '3', items: [{ ...item, item_id: '10002' }] },
    ])
    expect(models[1]?.itemId).toBe(0)
    const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, models[0]!))
    expect(body.option.need_deep_think).toBe(10002)
    expect(body.ext.use_deep_think).toBe('10002')
  })

  it.each([
    ['10002', 10002],
    [10002, 10002],
  ])('所选模式仅一行 item_id=%s 时取到该项（只接受 number 的变异会红）', (itemId, expected) => {
    const key = 'person-only-row'
    const [model] = singleRowTaskCatalog(key, itemId)
    expect(model?.itemId).toBe(expected)
    const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, model!))
    expect(body.option.need_deep_think).toBe(expected)
    expect(body.ext.use_deep_think).toBe(String(expected))
  })

  it('同一模式下的编号冲突时按工作任务编号兜底', () => {
    const key = 'person-qwen4-max'
    const [model] = doubaoRemoteModels([5, 9].map(item_id => ({ model_item_key: key, item_id, default_mode: 3 })))
    expect(model?.itemId).toBeUndefined()
    const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, model!))
    expect(body.option.need_deep_think).toBe(10001)
    expect(body.ext.use_deep_think).toBe('10001')
  })

  it.each(['abc', '1.2', -1, 9007199254740992])(
    '单个无效 item_id=%s 时 itemId 为 undefined 且按工作任务编号兜底',
    (itemId) => {
      const key = 'person-qwen4-max'
      const [model] = singleRowTaskCatalog(key, itemId)
      expect(model?.itemId).toBeUndefined()
      const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, model!))
      expect(body.option.need_deep_think).toBe(10001)
      expect(body.ext.use_deep_think).toBe('10001')
    },
  )

  it('itemId=0 被保留并驱动工作任务路由，不退回应走的 10001 兜底', () => {
    const key = 'person-zero-route'
    const [model] = singleRowTaskCatalog(key, 0)
    expect(model?.itemId).toBe(0)
    expect(model?.modeId).toBe('3')
    const body = JSON.parse(buildDoubaoChatBody({ ...options, model: key }, model!))
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_init_ext.mode_id).toBe('3')
    expect(body.option.need_deep_think).toBe(0)
    expect(body.ext.use_deep_think).toBe('0')
  })

  it('显式思考档位与对话路由并存（路由由模型模式决定）', () => {
    const key = 'chat-with-efforts'
    const model = {
      key,
      name: 'Synthetic chat model',
      modeId: '1',
      tags: [],
      reasoning: { efforts: [{ id: '4', name: '中' }, { id: '7', name: '最高' }] },
    }
    const selected: GenerateOptions = {
      ...options,
      model: key,
      reasoningEffort: '7' as GenerateOptions['reasoningEffort'],
    }
    const body = JSON.parse(buildDoubaoChatBody(selected, model))
    expect(body.option.agent_mode).toBe(2)
    expect(body.option.conversation_init_ext.mode_id).toBe('1')
    /**
     * ⚠️ 2026-12-27（GitHub #331）：旧特例「对话路由 + 显式档位 ⇒ itemId=3」已随
     * 模式统一**不存在**；工作模式下一律 `10001`（`0/3/5/9` 取自身）。
     */
    expect(body.option.need_deep_think).toBe(10001)
    expect(body.ext.use_deep_think).toBe('10001')
    expect(body.option.conversation_init_ext.reasoning_effort).toBe('7')
    expect(body.option.model_config.reasoning_effort).toBe('7')
    expect(body.option.aggregate_params.reasoning_effort).toBe('7')
  })

  it('itemId 驱动路由，显式思考档位独立校验并写入三处', () => {
    // 语义锁定：itemId 决定路由、档位单独校验。若作者真机确认「带档位时 itemId
    // 会破坏档位」，再改实现；当前行为不改，只留回归。
    const key = 'person-combo-effort'
    const [model] = singleRowTaskCatalog(key, 10002, {
      reasoning_effort_config: { option_list: [{ level: 7, name: '最高' }] },
    })
    expect(model?.itemId).toBe(10002)
    expect(model?.reasoning?.efforts).toEqual([{ id: '7', name: '最高' }])
    const selected: GenerateOptions = {
      ...options,
      model: key,
      reasoningEffort: '7' as GenerateOptions['reasoningEffort'],
    }
    const body = JSON.parse(buildDoubaoChatBody(selected, model!))
    expect(body.option.need_deep_think).toBe(10002)
    expect(body.ext.use_deep_think).toBe('10002')
    expect(body.option.conversation_init_ext.reasoning_effort).toBe('7')
    expect(body.option.model_config.reasoning_effort).toBe('7')
    expect(body.option.aggregate_params.reasoning_effort).toBe('7')
  })

  it('明确指定第三方模型时拒绝默认模型回复，不根据 ACK 的回显误判成功', async () => {
    const raw = [
      'event: SSE_ACK', 'data: {"ack_client_meta":{"conversation_info":{"extra":{"model_item_key":"person-qwen4-max"}}}}', '',
      'event: CHUNK_DELTA', 'data: {"text":"错误模型的回答"}', '',
      'event: STREAM_CHUNK', 'data: {"patch_op":[{"patch_value":{"ext":{"model_choice":"default"}}}]}', '',
    ].join('\n')
    const chunks: StreamChunk[] = []
    await expect(async () => {
      for await (const c of adapterWithResponse(raw).stream({ ...options, model: 'person-qwen4-max' })) chunks.push(c)
    }).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(chunks).toHaveLength(0)
    for await (const c of adapterWithResponse(raw).stream({ ...options, model: '9' })) chunks.push(c)
    expect(chunks.length).toBeGreaterThan(0)
    const selected = raw.replace('"model_choice":"default"', '"model_choice":"qwen4-max"')
    const answer: StreamChunk[] = []
    for await (const c of adapterWithResponse(selected).stream({ ...options, model: 'person-qwen4-max' })) answer.push(c)
    expect(answer.some(c => c.type === 'text-delta')).toBe(true)
  })

  it('person-* 回复 model_choice=default 时抛 INVALID_RESPONSE 并清掉已写入的会话缓存', async () => {
    const sessionId = 'clear-cache'
    const accountId = 'clear-test'
    const conversationKey = doubaoConversationKeyOf(accountId, sessionId)
    const chatBodies: Array<Record<string, any>> = []
    let chatCalls = 0
    const ack = (id: string): string =>
      'event: SSE_ACK\ndata: ' + JSON.stringify({ ack_client_meta: { conversation_id: id } }) + '\n\n'
    const answer = 'event: CHUNK_DELTA\ndata: {"text":"ok"}\n\n'
    const defaultChoice = 'event: STREAM_CHUNK\ndata: ' + JSON.stringify({
      patch_op: [{ patch_value: { ext: { model_choice: 'default' } } }],
    }) + '\n\n'
    const adapter = new DoubaoAdapter({
      credentialRef: credentialRef('DOUBAO_TEST'),
      slots: async () => [{ accountId, credential: { cookie: 'sessionid=test' } }],
      fetchImpl: async (url, init) => {
        if (String(url).includes(DOUBAO_BRIEF_LIST_PATH)) return Response.json({ code: 0, data: {} })
        chatBodies.push(JSON.parse(String(init?.body)))
        chatCalls += 1
        if (chatCalls === 1) return new Response(ack('conv-round-1') + answer)
        if (chatCalls === 2) return new Response(ack('conv-round-2') + 'event: CHUNK_DELTA\ndata: {"text":"错误模型"}\n\n' + defaultChoice)
        return new Response(ack('conv-round-3') + answer)
      },
    })
    const firstMessages = [...options.messages]
    const nextMessages = [
      ...firstMessages,
      { role: 'assistant', content: [{ type: 'text', text: '上一轮回答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二轮' }] },
    ]
    // 第一轮：ACK 带 conversation_id ⇒ 缓存真正写入。
    for await (const chunk of adapter.stream({
      ...options,
      model: 'person-qwen4-max',
      sessionId,
      messages: firstMessages,
    })) void chunk
    expect(getDoubaoConversation(conversationKey)?.conversationId).toBe('conv-round-1')

    // 第二轮：命中缓存（请求确实带了上轮 conversation_id），随后被 default 拦截。
    const leaked: StreamChunk[] = []
    await expect(async () => {
      for await (const chunk of adapter.stream({
        ...options,
        model: 'person-qwen4-max',
        sessionId,
        messages: nextMessages,
      })) leaked.push(chunk)
    }).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(leaked).toHaveLength(0)
    expect(chatBodies[1]!.client_meta.conversation_id).toBe('conv-round-1')
    expect(chatBodies[1]!.option.need_create_conversation).toBe(false)
    expect(getDoubaoConversation(conversationKey)).toBeUndefined()

    // 第三轮：因为本地缓存已被清除，必须以空 conversation_id 重建并重新写回。
    for await (const chunk of adapter.stream({
      ...options,
      model: 'person-qwen4-max',
      sessionId,
      messages: nextMessages,
    })) void chunk
    expect(chatBodies[2]!.client_meta.conversation_id).toBe('')
    expect(chatBodies[2]!.option.need_create_conversation).toBe(true)
    expect(getDoubaoConversation(conversationKey)?.conversationId).toBe('conv-round-3')
  })

  it('同一会话切换模型时重建会话，全量重发 system/历史/工具契约/旧图；同 key 轮只发增量', async () => {
    const creates: boolean[] = []
    const chatBodies: Array<Record<string, any>> = []
    const uploadCalls: string[][] = []
    let chatCalls = 0
    const tool = {
      name: 'read',
      description: 'Read a UTF-8 text file',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    }
    const adapter = new DoubaoAdapter({
      credentialRef: credentialRef('DOUBAO_TEST'),
      slots: async () => [{ accountId: 'switch-test', credential: { cookie: 'sessionid=test' } }],
      fetchImpl: async (url, init) => {
        if (String(url).includes(DOUBAO_BRIEF_LIST_PATH)) return Response.json({ code: 0, data: {} })
        chatCalls += 1
        const body = JSON.parse(String(init?.body))
        chatBodies.push(body)
        creates.push(body.option.need_create_conversation)
        return new Response(
          'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"conv-switch-' + chatCalls + '"}}\n\n'
          + 'event: CHUNK_DELTA\ndata: {"text":"ok"}\n\n',
        )
      },
      readImageRequest: async () => ({ data: new Uint8Array([1, 2, 3, 4]), mediaType: 'image/png' }),
      uploadImages: async (_credential, images) => {
        uploadCalls.push(images.map((image) => image.sourceId))
        return images.map((image) => ({
          sourceId: image.sourceId,
          uri: 'tos-test/' + image.sourceId + '.png',
          name: image.name,
          format: image.format,
        }))
      },
    })
    const first = {
      role: 'user',
      content: [
        { type: 'text', text: '第一问（旧历史）' },
        { type: 'image', attachment: { attachmentId: 'old-image', mediaType: 'image/png', width: 640, height: 480 } },
      ],
    }
    const firstAnswer = { role: 'assistant', content: [{ type: 'text', text: '回答一' }] }
    const second = { role: 'user', content: [{ type: 'text', text: '第二问（增量）' }] }
    const secondAnswer = { role: 'assistant', content: [{ type: 'text', text: '回答二' }] }
    const third = { role: 'user', content: [{ type: 'text', text: '第三问（重建轮）' }] }
    const system = '系统提示-重建时必发'
    const base = {
      ...options,
      model: 'person-qwen4-max',
      system,
      tools: [tool],
      sessionId: 'switch',
    }
    const drain = async (input: Record<string, unknown>): Promise<void> => {
      for await (const chunk of adapter.stream(input as never)) void chunk
    }
    await drain({ ...base, messages: [first] })
    await drain({ ...base, messages: [first, firstAnswer, second] })
    await drain({ ...base, model: 'person-glm-5-3-261111', messages: [first, firstAnswer, second, secondAnswer, third] })

    expect(creates).toEqual([true, false, true])
    expect(uploadCalls).toEqual([['old-image'], ['old-image']])

    const promptOf = (index: number): string =>
      chatBodies[index]!.messages[0].content_block[0].content.text_block.text as string
    const blockTypesOf = (index: number): number[] =>
      chatBodies[index]!.messages[0].content_block.map((block: { block_type: number }) => block.block_type)
    const imageUriOf = (index: number): string =>
      chatBodies[index]!.messages[0].content_block
        .flatMap((block: { content?: { attachment_block?: { attachments?: Array<{ image: { uri: string } }> } } }) =>
          block.content?.attachment_block?.attachments?.map((attachment) => attachment.image.uri) ?? [])[0] as string

    // 首轮：新建会话，全量。
    expect(chatBodies[0]!.client_meta.conversation_id).toBe('')
    expect(promptOf(0)).toContain(system)
    expect(promptOf(0)).toContain('第一问（旧历史）')

    // 第二轮（同 key）：只发增量，不重发 system / 旧历史 / 工具契约 / 旧图。
    expect(chatBodies[1]!.client_meta.conversation_id).toBe('conv-switch-1')
    expect(promptOf(1)).not.toContain(system)
    expect(promptOf(1)).not.toContain('第一问（旧历史）')
    expect(promptOf(1)).not.toContain(tool.description)
    expect(promptOf(1)).not.toContain('doubao-tool')
    expect(promptOf(1)).toContain('回答一')
    expect(promptOf(1)).toContain('第二问（增量）')
    expect(blockTypesOf(1)).toEqual([10000])

    // 第三轮（切模型）：缓存不带 modelKey 判据时这里会错误复用 conv-switch-1。
    expect(chatBodies[2]!.client_meta.conversation_id).toBe('')
    expect(chatBodies[2]!.option.need_create_conversation).toBe(true)
    const rebuiltPrompt = promptOf(2)
    expect(rebuiltPrompt).toContain(system)
    expect(rebuiltPrompt).toContain('第一问（旧历史）')
    expect(rebuiltPrompt).toContain('回答一')
    expect(rebuiltPrompt).toContain('第二问（增量）')
    expect(rebuiltPrompt).toContain('回答二')
    expect(rebuiltPrompt).toContain('第三问（重建轮）')
    expect(rebuiltPrompt).toContain('read')
    expect(rebuiltPrompt).toContain(tool.description)
    expect(rebuiltPrompt).toContain(JSON.stringify(tool.parameters))
    expect(rebuiltPrompt).toContain('- read — ' + tool.description + ' — 参数: ' + JSON.stringify(tool.parameters))
    expect(blockTypesOf(2)).toEqual([10000, 10052])
    expect(imageUriOf(2)).toBe('tos-test/old-image.png')
  })

  it('rejects an effort not advertised for the selected model', () => {
    const chat = DOUBAO_FALLBACK_MODELS.find((m) => m.key === '0')!
    const selected: GenerateOptions = { ...options, reasoningEffort: '4' as GenerateOptions['reasoningEffort'] }
    expect(() => buildDoubaoChatBody(selected, chat)).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' }))
  })

  it('uses only a selected, model-advertised reasoning effort', () => {
    const model = DOUBAO_FALLBACK_MODELS.find((m) => m.key === 'person-deepseek-v4-1-flash-261017')!
    const selected: GenerateOptions = { ...options, reasoningEffort: '7' as GenerateOptions['reasoningEffort'] }
    const body = JSON.parse(buildDoubaoChatBody(selected, model))
    expect(body.option.need_deep_think).toBe(10001)
    expect(body.ext.use_deep_think).toBe('10001')
    expect(body.option.conversation_init_ext.reasoning_effort).toBe('7')
    expect(body.option.model_config.reasoning_effort).toBe('7')
    expect(body.option.aggregate_params.reasoning_effort).toBe('7')
  })
})

describe('doubao reasoning catalog and stream blocks', () => {
  const flash = 'person-deepseek-v4-1-flash-261017'

  const thinkingSample = [
    ['FULL_MSG_NOTIFY', { message: { user_type: 1, content: { content_block: [
      { block_type: 10000, block_id: 'user-echo', content: { text_block: { text: '不要回显用户消息' } } },
    ] } } }],
    ['STREAM_MSG_NOTIFY', { message: { content: { content_block: [
      { block_type: 10040, block_id: 'think-header', content: {} },
      { block_type: 10000, block_id: 'think-body', parent_id: 'think-header', content: { text_block: { text: '先分析' } } },
    ] } } }],
    ['STREAM_CHUNK', { patch_op: [
      { patch_object: 1, patch_value: { content_block: [
        { block_type: 10000, block_id: 'think-body', parent_id: 'think-header', content: { text_block: { text: '继续' } } },
      ] } },
      { patch_object: 111, patch_value: { content_block: [
        { block_type: 10000, block_id: 'tts-copy', content: { text_block: { text: '不能展示的TTS副本' } } },
      ] } },
    ] }],
    ['STREAM_CHUNK', { patch_op: [{ patch_value: { content_block: [
      { block_type: 10000, block_id: 'answer', content: { text_block: { text: '回答' } } },
    ] } }] }],
    // A late thinking completion and replay must not steal the answer's following deltas.
    ['STREAM_CHUNK', { patch_op: [{ patch_value: { content_block: [
      { block_type: 10000, block_id: 'think-body', content: { text_block: { text: '' } } },
    ] } }] }],
    ['CHUNK_DELTA', { text: '完' }],
    ['STREAM_MSG_NOTIFY', { message: { content: { content_block: [
      { block_type: 10000, block_id: 'think-body', content: { text_block: { text: '先分析' } } },
    ] } } }],
    ['CHUNK_DELTA', { text: '成' }],
    ['SSE_REPLY_END', { end_type: 3 }],
  ].map(([event, payload], index) => [
    'id: ' + index,
    'event: ' + event,
    'data: ' + JSON.stringify(payload),
    '',
  ].join('\n')).join('\n')

  it('从包含引用的菜单加载模型档位并只通知一次 DSH', async () => {
    let fetchCount = 0
    let loadedCount = 0
    const ref = { model_item_key: flash, item_id: '10001' }
    const model = {
      model_item_key: flash, item_id: 10001, name: 'Flash', default_mode: 3,
      reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 7, name: '最高' }] },
    }
    const envelope = {
      code: 0,
      data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { mode_list: { item_list: [
        { mode_id: '3', show_reasoning_effort: true, default_model: ref, model_list: { item_list: [model] }, support_models: [ref] },
      ] } } } }] },
    }
    const adapter = new DoubaoAdapter({
      credentialRef: credentialRef('DOUBAO_TEST'),
      slots: async () => [{ accountId: 'test', credential: { cookie: 'sessionid=test' } }],
      fetchImpl: async () => { fetchCount++; return new Response(JSON.stringify(envelope)) },
      onCatalogLoaded: () => { loadedCount++ },
    })
    const resolved = await adapter.resolveModel('doubao', flash)
    await adapter.resolveModel('doubao', flash)
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['3', '7'])
    expect(fetchCount).toBe(1)
    expect(loadedCount).toBe(1)
  })

  it('uses the remote-only route and efforts even with a fresh display-only disk cache', async () => {
    const id = 'remote-task-only'
    const home = mkdtempSync(join(tmpdir(), 'doubao-pr-catalog-'))
    const savedHome = process.env.DSH_HOME
    const bodies: Array<ReturnType<typeof JSON.parse>> = []
    const taskMenu = (level: number) => ({ code: 0, data: { mode_list: { item_list: [
      { mode_id: '3', show_reasoning_effort: true, model_list: { item_list: [{
        model_item_key: id, name: 'Fresh', default_mode: 3,
        reasoning_effort_config: { option_list: [{ level, name: '任务档位' }] },
      }] } },
    ] } } })
    try {
      process.env.DSH_HOME = home
      setCatalogCacheEnabledForTest(true)
      expect(writeCatalogCache('doubao', [{ id, name: 'Stale' }], true)).toBe(true)
      let level = 7
      const adapter = new DoubaoAdapter({
        credentialRef: credentialRef('DOUBAO_TEST'),
        slots: async () => [{ accountId: 'test', credential: { cookie: 'sessionid=test' } }],
        fetchImpl: async (input, init) => {
          const path = new URL(String(input)).pathname
          if (path === DOUBAO_BRIEF_LIST_PATH) return Response.json(taskMenu(level))
          expect(path).toBe(DOUBAO_CHAT_PATH)
          bodies.push(JSON.parse(String(init?.body)))
          const text = { patch_op: [{ patch_value: { block_type: 10000, content: { text_block: { text: '只有回答' } } } }] }
          return new Response('event: STREAM_CHUNK\ndata: ' + JSON.stringify(text) + '\n\nevent: SSE_REPLY_END\ndata: {}\n\n')
        },
      })
      expect(await adapter.listModels('doubao')).toEqual([expect.objectContaining({ id, name: 'Fresh' })])
      expect(readCatalogCache('doubao')?.[0]?.name).toBe('Stale')
      const prepared = await adapter.prepareCall('doubao', id)
      expect(prepared.model.reasoning).toEqual({ efforts: [{ id: '7', name: '任务档位' }] })
      // Refresh may change the menu, but cannot change the route/efforts of a prepared call.
      level = 5
      await adapter.refresh()
      expect((await adapter.resolveModel('doubao', id)).reasoning?.efforts.map((e) => e.id)).toEqual(['5'])
      const assembler = new BlockAssembler()
      const selected = { ...options, model: id, reasoningEffort: '7' as GenerateOptions['reasoningEffort'] }
      for await (const chunk of prepared.stream(selected)) assembler.push(chunk)
      expect(bodies).toHaveLength(1)
      expect(bodies[0].option).toMatchObject({
        agent_mode: 1, need_deep_think: 10001,
        conversation_init_ext: { model_item_key: id, mode_id: '3', reasoning_effort: '7' },
        model_config: { reasoning_effort: '7' }, aggregate_params: { reasoning_effort: '7' },
      })
      expect(assembler.blocks()).toEqual([{ type: 'text', text: '只有回答' }])
    } finally {
      setCatalogCacheEnabledForTest(false)
      if (savedHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('does not expose transport exception messages in warnings or chat errors', async () => {
    const cookie = 'sessionid=synthetic-secret-for-test'
    const warnings: string[] = []
    const adapter = new DoubaoAdapter({
      credentialRef: credentialRef('DOUBAO_TEST'),
      slots: async () => [{ accountId: 'test', credential: { cookie } }],
      fetchImpl: async () => { throw new Error('request included ' + cookie) },
      warn: (message) => { warnings.push(message) },
    })
    await expect(async () => {
      for await (const chunk of adapter.stream(options)) void chunk
    }).rejects.toMatchObject({ code: 'SERVER', message: '豆包：读取上游对话响应失败' })
    expect(warnings).toEqual(['[doubao] 模型目录读取失败，使用快照'])
  })

  it('exposes only efforts enabled by the model menu and flags no implicit default', async () => {
    const model = await adapterWithResponse('').resolveModel('doubao', flash)
    expect(model.reasoning?.efforts.map((effort) => [String(effort.id), effort.name])).toEqual([
      ['3', '低'], ['4', '中'], ['5', '高'], ['6', '极高'], ['7', '最高'],
    ])
    expect(model.reasoning?.defaultEffort).toBeUndefined()
    expect((await adapterWithResponse('').resolveModel('doubao', '0')).reasoning).toBeUndefined()
  })

  it('flushes pending marker prefixes in both reasoning and answer blocks', async () => {
    const sample = [
      ['STREAM_MSG_NOTIFY', { message: { content: { content_block: [
        { block_type: 10040, block_id: 'thought' },
        { block_type: 10000, block_id: 'thought-text', parent_id: 'thought', content: { text_block: { text: '先分析<' } } },
      ] } } }],
      ['STREAM_CHUNK', { patch_op: [{ patch_value: { content_block: [
        { block_type: 10000, block_id: 'answer-text', content: { text_block: { text: '回答<' } } },
      ] } }] }],
      ['SSE_REPLY_END', { end_type: 3 }],
    ].map(([event, payload], index) => [
      'id: ' + index,
      'event: ' + event,
      'data: ' + JSON.stringify(payload),
      '',
    ].join('\n')).join('\n')
    const assembler = new BlockAssembler()
    for await (const chunk of adapterWithResponse(sample).stream(options)) assembler.push(chunk)
    expect(assembler.blocks()).toEqual([
      { type: 'reasoning', text: '先分析<' },
      { type: 'text', text: '回答<' },
    ])
  })

  it('deduplicates replayed snapshots and emits only the cumulative block suffix', async () => {
    const fixture = [
      ['STREAM_MSG_NOTIFY', { message: { content: { content_block: [
        { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: 'ab' } } },
      ] } } }],
      ['STREAM_CHUNK', { patch_op: [{ patch_object: 1, patch_value: { content_block: [
        { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: 'ab' } } },
      ] } }] }],
      ['STREAM_CHUNK', { patch_op: [{ patch_object: 1, patch_value: { content_block: [
        { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: 'abc' } } },
      ] } }] }],
      ['STREAM_CHUNK', { patch_op: [{ patch_object: 1, patch_value: { content_block: [
        { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '' } } },
      ] } }] }],
      ['SSE_REPLY_END', { end_type: 3 }],
    ].map(([event, payload], index) => [
      'id: ' + index,
      'event: ' + event,
      'data: ' + JSON.stringify(payload),
      '',
    ].join('\n')).join('\n')
    const assembler = new BlockAssembler()
    const chunks: StreamChunk[] = []
    for await (const chunk of adapterWithResponse(fixture).stream(options)) {
      chunks.push(chunk)
      assembler.push(chunk)
    }
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)).toEqual(['ab', 'c'])
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'abc' }])
  })

  function emptyDeclarations(last: 'reasoning-only' | 'with-answer'): string {
    const frames: [string, unknown][] = [
      ['STREAM_MSG_NOTIFY', { message: { content: { content_block: [
        { block_type: 10040, block_id: 'thought' },
        { block_type: 10000, block_id: 'thought-text', parent_id: 'thought', content: { text_block: { text: '' } } },
      ] } } }],
      ['CHUNK_DELTA', { text: '思考内容' }],
    ]
    if (last === 'with-answer') frames.push(
      ['STREAM_CHUNK', { patch_op: [{ patch_value: { content_block: [
        { block_type: 10000, block_id: 'answer-text', content: { text_block: { text: '' } } },
      ] } }] }],
      ['CHUNK_DELTA', { text: '最终正文' }],
    )
    frames.push(['SSE_REPLY_END', { end_type: 3 }])
    return frames.map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n').join('')
  }

  it('lets new empty declarations own the subsequent id-less text', async () => {
    const assembler = new BlockAssembler()
    for await (const chunk of adapterWithResponse(emptyDeclarations('with-answer')).stream(options)) assembler.push(chunk)
    expect(assembler.blocks()).toEqual([
      { type: 'reasoning', text: '思考内容' },
      { type: 'text', text: '最终正文' },
    ])
  })

  /**
   * ★★★ **reasoning-only 必须判失败，但要用「不可重试」的码**（issue #150 第 4 条，四改）。
   *
   * ## 三次摇摆的完整记录（值得留）
   *
   * 1. **PR 原版**：判 `EMPTY_RESPONSE` ⇒ 在宿主可重试集合里 + 本循环先 `continue` 换号
   *    ⇒ 实测 2 账号 = **2 次完整请求**，每次都带着满满的思考正文 ⇒ **白烧额度**。
   * 2. **我第一版**：把「思考也算内容」⇒ 成功交给宿主。**对抗审计实测这是 P0**：
   *    宿主对「只有 reasoning 块、没有 text 块」的 assistant 消息判为**无答复**
   *    ⇒ 用户看到**零输出**、**不报错、不重试**。**比原版更糟**。
   * 3. **本版（正解）**：**保留「必须有正文」的判据**（不把半个响应当成功），
   *    但换成 **`INVALID_REQUEST`**（不在可重试集合）⇒ 既不会交付空答复，
   *    也不会逐账号重发。
   *
   * ⚠️ 所以这条用例**继续断言 rejects** —— 它原本防的东西是真的（半个响应不许当成功）。
   *    变的是**码**和**文案**。
   */
  it('rejects a reasoning-only response with a non-retryable code (issue #150)', async () => {
    await expect(async () => {
      for await (const chunk of adapterWithResponse(emptyDeclarations('reasoning-only')).stream(options)) void chunk
    }).rejects.toMatchObject({
      // ⚠️ 关键是**不在** `DEFAULT_RETRYABLE_CODES`（EMPTY_RESPONSE / RATE_LIMIT /
      //    SERVER / TIMEOUT / TRANSPORT）里 —— 否则宿主会重试，而重发同一份请求不会变好。
      code: 'INVALID_REQUEST',
    })
  })

  it('explains that reasoning-only means no deliverable answer (issue #150)', async () => {
    await expect(async () => {
      for await (const chunk of adapterWithResponse(emptyDeclarations('reasoning-only')).stream(options)) void chunk
    }).rejects.toThrow(/只返回了思考内容/)
  })

  it('keeps provider reasoning and answer in distinct finalized DSH blocks', async () => {
    const assembler = new BlockAssembler()
    const chunks: StreamChunk[] = []
    for await (const chunk of adapterWithResponse(thinkingSample).stream({ ...options, model: flash })) {
      chunks.push(chunk)
      assembler.push(chunk)
    }
    expect(chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text)).toEqual(['先分析', '继续'])
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)).toEqual(['回答', '完', '成'])
    expect(assembler.blocks()).toEqual([
      { type: 'reasoning', text: '先分析继续' },
      { type: 'text', text: '回答完成' },
    ])
    expect(chunks.slice(-3)).toEqual([
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先分析继续' } },
      { type: 'block-end', index: 1, block: { type: 'text', text: '回答完成' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })
})
