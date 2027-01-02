import { afterEach, describe, expect, it, vi } from 'vitest'
import { JetHubPage, __providersPanelForTest } from '../../plugin-src/client/jet-hub.js'
import { ChannelProxyModal, GeminiProxyModal } from '../../plugin-src/client/opencode-proxy-modal.js'
import {
  NETWORK_OPEN_SETTINGS,
  NETWORK_SETTINGS_CHANGED,
  accountProxyBadge,
} from '../../plugin-src/client/network-panel-ui.js'
import { NetworkProxySettingsSection } from '../../plugin-src/client/network-settings-section.js'

// 与仓库其他接线测试一样：在 Node 中执行实际组件与事件处理，不依赖浏览器或真实网络。
vi.mock('react', () => ({
  useState(initial: unknown) {
    const key = active.cursor++
    const slots = active.slots
    if (!(key in slots)) slots[key] = typeof initial === 'function' ? initial() : initial
    return [slots[key], (next: unknown) => { slots[key] = typeof next === 'function' ? next(slots[key]) : next }]
  },
  useRef(initial: unknown) {
    const key = active.cursor++
    return active.slots[key] ??= { current: initial }
  },
  useEffect(run: Effect, deps: unknown[]) { active.effects.push({ run, deps }) },
  useLayoutEffect() {},
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  createElement: (type: unknown, props: Element['props'], ...children: unknown[]) => ({ type, props: props ?? {}, children }),
  Fragment: 'Fragment',
  Component: class {},
}))

type Element = { type: unknown; props: Record<string, any>; children: unknown[] }
type Effect = () => undefined | (() => void)
type Instance = { cursor: number; slots: unknown[]; effects: { run: Effect; deps: unknown[] }[] }
let active: Instance

function mount<P>(component: (props: P) => unknown, props: P) {
  const instance: Instance = { cursor: 0, slots: [], effects: [] }
  return {
    effects: instance.effects,
    render(next = props) {
      active = instance
      instance.cursor = 0
      instance.effects.length = 0
      return component(next) as Element
    },
  }
}

function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (!tree || typeof tree !== 'object' || !('children' in tree)) return []
  const el = tree as Element
  return [el, ...el.children.flatMap(nodes)]
}

function text(tree: unknown): string {
  if (Array.isArray(tree)) return tree.map(text).join(' ')
  if (tree && typeof tree === 'object' && 'children' in tree) return text((tree as Element).children)
  return typeof tree === 'string' ? tree : ''
}

function button(tree: unknown, label: string) {
  const found = nodes(tree).find((el) => el.type === 'button' && text(el).trim() === label)
  expect(found, `找不到按钮：${label}`).toBeDefined()
  return found!
}

const inherit = { panelMode: 'inherit', mode: 'inherit', origin: 'builtin', label: '' }
const global = { panelMode: 'proxy', mode: 'proxy', origin: 'panel', label: 'socks5://global.test:1080' }
const envDirect = { panelMode: 'inherit', mode: 'direct', origin: 'environment', label: '' }
const channel = { id: 'gemini', name: 'Gemini', setting: inherit, fallback: inherit, inheritsGlobal: true }
const network = { global, channels: [channel] }

afterEach(() => vi.unstubAllGlobals())

describe('Jet Hub 渠道代理', () => {
  it('与模型同组且紧靠左侧；入口不依赖账号数量，只认 RPC 白名单', async () => {
    const rpcCall = vi.fn().mockResolvedValue({ accounts: [] })
    const props = { provider: 'gemini', rpcCall, networkState: network }
    const panel = mount(__providersPanelForTest, props)
    panel.render()
    const stop = panel.effects.find(({ deps }) => deps?.length === 1 && deps[0] === 'gemini')!.run()
    await Promise.resolve()
    const tree = panel.render()
    expect(text(tree)).toContain('尚未配置账号')
    const group = nodes(tree).find((el) => el.props.className === 'dim-jh-channelModelActions')!
    const [proxy, model] = group.children as Element[]
    expect(text(proxy).trim()).toBe('渠道代理')
    expect(proxy.props['aria-label']).toMatch(/^渠道代理：全局代理.*管理面板/)
    expect(proxy.props['data-proxy-mode']).toBe('proxy')
    expect(model.props['aria-label']).toBe('模型列表')
    expect(rpcCall).toHaveBeenCalledWith('account.list', { provider: 'gemini' })
    proxy.props.onClick()
    expect(nodes(panel.render()).find((el) => el.type === ChannelProxyModal)?.props.channel).toBe(channel)
    stop?.()
    const domestic = mount(__providersPanelForTest, { ...props, provider: 'qodercn' }).render()
    expect(nodes(domestic).some((el) => el.props.className?.includes('dim-jh-channelProxyBtn'))).toBe(false)
    expect(nodes(domestic).some((el) => el.props['aria-label'] === '模型列表')).toBe(true)
  })

  it('侧栏对白名单渠道标注代理层级（全局/渠道/直连），保存消息和重新进入都重读', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const rpcCall = vi.fn().mockResolvedValue(network)
    const page = mount(JetHubPage, { rpcCall })
    const firstTree = page.render()
    const selectedId = nodes(firstTree).find((el) => el.props['data-provider']
      && nodes(el.children).some((child) => child.props.role === 'tab' && child.props['aria-selected']))?.props['data-provider']
    expect(selectedId).toBeTruthy()
    const stop = page.effects.find(({ deps }) => deps?.[0] === rpcCall && deps[1] === selectedId)!.run()
    await Promise.resolve()
    const withMark = page.render()
    const marks = nodes(withMark).filter((el) => el.props.className === 'dim-jh-globalProxyMark')
    expect(marks.map((mark) => `${text(mark)}:${mark.props['data-proxy-tier']}`)).toEqual(['全局:global'])
    expect(marks.map((mark) => mark.props.title)).toEqual(['继承全局代理（socks5://global.test:1080） · 来源：管理面板'])
    expect(nodes(withMark).filter((el) => el.props['data-proxy-inherited'] === 'true').map((el) => el.props['aria-label']))
      .toEqual(['Gemini Code Assist（继承全局代理）'])
    rpcCall.mockResolvedValue({ ...network, channels: [{ ...channel, setting: envDirect, inheritsGlobal: false }] })
    events.dispatchEvent(new Event(NETWORK_SETTINGS_CHANGED))
    await Promise.resolve()
    const updatedMarks = nodes(page.render()).filter((el) => el.props.className === 'dim-jh-globalProxyMark')
    expect(updatedMarks.map((mark) => `${text(mark)}:${mark.props['data-proxy-tier']}`)).toEqual(['直连:direct'])
    expect(nodes(page.render()).some((el) => el.props['data-proxy-inherited'] === 'true')).toBe(false)
    stop?.()
    const enteredAgain = mount(JetHubPage, { rpcCall })
    enteredAgain.render()
    const cleanup = enteredAgain.effects.find(({ deps }) => deps?.[0] === rpcCall && deps[1] === selectedId)!.run()
    expect(rpcCall.mock.calls).toEqual(Array(3).fill(['network.settings.get', {}]))
    cleanup?.()
  })

  it('minimaxintl 页头顶部常驻地理分流说明，位于标题行与按钮组之间且不调用 minimax.getXff', () => {
    const rpcCall = vi.fn().mockResolvedValue({ accounts: [] })
    const tree = mount(__providersPanelForTest, { provider: 'minimaxintl', rpcCall, networkState: network }).render()
    const head = nodes(tree).find((el) => el.props.className === 'dim-jh-panelHead')!
    const children = (head.children as Array<Element | null>)
      .filter((el): el is Element => el !== null && typeof el === 'object' && 'props' in el)
    const titleIdx = children.findIndex((el) => el.props.className === 'dim-jh-panelTitleRow')
    const noticeIdx = children.findIndex((el) => el.props.className === 'dim-jh-probeNotice')
    const actionsIdx = children.findIndex((el) => el.props.className === 'dim-jh-headerActions')
    expect(titleIdx).toBeGreaterThanOrEqual(0)
    expect(noticeIdx).toBeGreaterThan(titleIdx)
    expect(actionsIdx).toBeGreaterThan(noticeIdx)
    const notice = children[noticeIdx]!
    expect(notice.props['data-tone']).toBeUndefined()
    // PR #317：展示名统一为 `MiniMax Code (国际版)`，提示文案与 `src/minimax.ts` 的
    // `describeMinimaxGeoRoute` 同口径（后端已改，前端不能留旧名）。
    expect(text(notice)).toContain('MiniMax Code (国际版) 按出口 IP 所在国家/地区分流')
    expect(text(notice)).toContain('渠道代理')
    expect(text(notice)).not.toContain('X-Forwarded-For')
    expect(rpcCall.mock.calls.some(([method]) => method === 'minimax.getXff')).toBe(false)
    expect(nodes(tree).some((el) => el.type === 'button' && text(el).includes('国际站分流'))).toBe(false)

    const geminiTree = mount(__providersPanelForTest, { provider: 'gemini', rpcCall, networkState: network }).render()
    const geminiHead = nodes(geminiTree).find((el) => el.props.className === 'dim-jh-panelHead')!
    expect(nodes(geminiHead).some((el) => el.props.className === 'dim-jh-probeNotice')).toBe(false)
  })

  it('opencode 页头顶部常驻通道与额度说明，位于标题行与按钮组之间且不设 data-tone', () => {
    const rpcCall = vi.fn().mockResolvedValue({ accounts: [] })
    const tree = mount(__providersPanelForTest, { provider: 'opencode', rpcCall, networkState: network }).render()
    const head = nodes(tree).find((el) => el.props.className === 'dim-jh-panelHead')!
    const children = (head.children as Array<Element | null>)
      .filter((el): el is Element => el !== null && typeof el === 'object' && 'props' in el)
    const titleIdx = children.findIndex((el) => el.props.className === 'dim-jh-panelTitleRow')
    const noticeIdx = children.findIndex((el) => el.props.className === 'dim-jh-probeNotice')
    const actionsIdx = children.findIndex((el) => el.props.className === 'dim-jh-headerActions')
    expect(titleIdx).toBeGreaterThanOrEqual(0)
    expect(noticeIdx).toBeGreaterThan(titleIdx)
    expect(actionsIdx).toBeGreaterThan(noticeIdx)
    const notice = children[noticeIdx]!
    expect(notice.props['data-tone']).toBeUndefined()
    expect(text(notice)).toContain('免费模型在所有通道间自动轮换，收费模型仅「API key 账号」可用。')
    expect(text(notice)).toContain('匿名通道无需 key，可添加多条、各自配代理；')
    expect(text(notice)).toContain('注意额度按「出口 IP」计算')

    const geminiTree = mount(__providersPanelForTest, { provider: 'gemini', rpcCall, networkState: network }).render()
    const geminiHead = nodes(geminiTree).find((el) => el.props.className === 'dim-jh-panelHead')!
    expect(nodes(geminiHead).some((el) => el.props.className === 'dim-jh-probeNotice')).toBe(false)
  })

  it('测试当前连接、草稿测试连接与保存严格分流；代理 URL 直接明文展示且不再渲染测试清除后按钮', async () => {
    const onSaved = vi.fn()
    const onClose = vi.fn()
    const privateUrl = 'http://draft-user:draft-password@proxy.test:8080'
    const configured = { ...channel, setting: { ...global, label: 'http://masked-user:***@saved.test:8080' }, fallback: envDirect }
    const rpcCall = vi.fn().mockResolvedValueOnce({ effectiveMode: 'proxy', exitIp: '192.0.2.1', latencyMs: 9 })
      .mockRejectedValueOnce(new Error(`代理认证失败：${privateUrl}`))
      .mockResolvedValueOnce(network)
    const props = ChannelProxyModal({ channel: configured, global, rpcCall, onSaved, onClose }) as Element
    const modal = mount(props.type as (props: Element['props']) => unknown, props.props)
    const getInput = (tree: Element) => nodes(tree).find((el) => el.props['aria-label'] === '代理地址')!
    let tree = modal.render()
    expect(text(tree)).toContain('渠道直连 · 来源：环境变量')
    expect(text(tree)).not.toContain('masked-user')
    expect(nodes(tree).some((el) => el.type === 'button' && text(el).trim() === '测试清除后')).toBe(false)
    expect(getInput(tree).props.type).toBe('text')
    expect(getInput(tree).props.value).toBe('http://saved.test:8080')
    expect(button(tree, '保存').props.disabled).toBe(true)
    await button(tree, '测试当前连接').props.onClick()
    tree = modal.render()
    expect(text(tree)).toContain('出口 IP 192.0.2.1')
    getInput(tree).props.onChange({ target: { value: privateUrl } })
    tree = modal.render()
    expect(getInput(tree).props.type).toBe('text')
    expect(button(tree, '保存').props.disabled).toBe(false)
    await button(tree, '测试连接').props.onClick()
    tree = modal.render()
    expect(text(tree)).toContain('代理认证失败：http://proxy.test:8080')
    expect(text(tree)).not.toContain('draft-password')
    await button(tree, '保存').props.onClick()
    expect(rpcCall.mock.calls).toEqual([
      ['network.settings.testChannel', { channel: 'gemini' }],
      ['network.settings.testChannel', { channel: 'gemini', proxy: privateUrl }],
      ['network.settings.setChannel', { channel: 'gemini', proxy: privateUrl }],
    ])
    expect(onSaved).toHaveBeenCalledWith(network)
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('账号复用相同表单；显示账号级回退来源与明文代理，且保存保持原账号 RPC', async () => {
    const rpcCall = vi.fn().mockResolvedValue({ ...network, accountFallback: envDirect })
    const originalAccountRpc = vi.fn()
    const wrapper = GeminiProxyModal({ ctx: { rpc: originalAccountRpc }, accountId: 'account-1', rpcCall,
      current: 'direct', onClose: vi.fn() }) as Element
    const account = mount(wrapper.type as (props: Element['props']) => unknown, wrapper.props)
    account.render()
    const cleanup = account.effects[0]!.run()
    await Promise.resolve()
    const form = account.render()
    expect(form.type).toBe((ChannelProxyModal({ channel, global, rpcCall }) as Element).type)
    const tree = mount(form.type as (props: Element['props']) => unknown, form.props).render()
    expect(text(tree)).toContain('账号留空或清除覆盖后：账号直连 · 来源：环境变量')
    expect(rpcCall).toHaveBeenCalledWith('network.settings.get', { channel: 'gemini', accountId: 'account-1' })
    await button(tree, '清除代理（继承默认）').props.onClick()
    expect(originalAccountRpc).toHaveBeenCalledWith({ method: 'gemini.setProxy', payload: { accountId: 'account-1', proxy: '' } })
    cleanup?.()

    const acctProxy = 'http://u:p@acct.test:8080'
    const authWrapper = GeminiProxyModal({ ctx: { rpc: originalAccountRpc }, accountId: 'account-2', rpcCall,
      current: acctProxy, onClose: vi.fn() }) as Element
    const authForm = mount(authWrapper.type as (props: Element['props']) => unknown, authWrapper.props).render()
    const authTree = mount(authForm.type as (props: Element['props']) => unknown, authForm.props).render()
    const authInput = nodes(authTree).find((el) => el.props['aria-label'] === '代理地址')!
    expect(authInput.props.type).toBe('text')
    expect(authInput.props.value).toBe(acctProxy)
    expect(text(authTree)).toContain(`当前：账号代理（${acctProxy}）`)
  })
})

const globalSettingsFixture = {
  global: { panelMode: 'proxy', mode: 'proxy', origin: 'panel', label: 'http://proxy.internal:8080' },
  channels: [
    channel,
    { id: 'opencode', name: 'OpenCode', setting: envDirect, fallback: envDirect, inheritsGlobal: false },
  ],
  noProxy: ['*.example.org'],
  builtinNoProxy: ['127.0.0.1', 'localhost', '::1'],
  inheritedNoProxy: ['10.0.0.0/8'],
}

const impactFixture = {
  affected: [{ id: 'gemini', name: 'Gemini' }],
  unaffected: [{ id: 'opencode', name: 'OpenCode', origin: 'network.yaml' }],
  unaffectedCount: 1,
  action: 'save',
  confirmation: 'signed-token',
  confirmations: {
    save: 'signed-token',
    override_all: 'override-all-token',
    direct: 'direct-token',
  },
}

describe('Jet Hub 设置弹窗内的网络与代理', () => {
  it('收到打开设置事件后，在设置弹窗中挂载 NetworkProxySettingsSection 并包含完整说明', () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const rpcCall = vi.fn().mockResolvedValue(globalSettingsFixture)
    const page = mount(JetHubPage, { rpcCall })
    let tree = page.render()
    const openEventEffect = page.effects.find((eff) => eff.deps?.[0] === NETWORK_OPEN_SETTINGS)
    expect(openEventEffect).toBeDefined()
    const cleanup = openEventEffect!.run()
    events.dispatchEvent(new CustomEvent(NETWORK_OPEN_SETTINGS, { detail: { section: 'network' } }))
    tree = page.render()
    const sectionEl = nodes(tree).find((el) => el.type === NetworkProxySettingsSection)
    expect(sectionEl).toBeDefined()
    const section = mount(NetworkProxySettingsSection, sectionEl!.props as any)
    const sectionTree = section.render()
    expect(text(sectionTree)).toContain('代理按三级继承：账号 > 渠道 > 全局')
    expect(text(sectionTree)).toContain('本地回环地址（127.0.0.1 / localhost / ::1）始终直连，不受代理影响。')
    cleanup?.()
  })

  it('未修改全局代理时不传 proxy 字段；取消影响确认弹窗不保存，点击「为这些渠道设为 direct」才保存并广播', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const dispatched: string[] = []
    events.addEventListener(NETWORK_SETTINGS_CHANGED, () => dispatched.push(NETWORK_SETTINGS_CHANGED))
    const rpcCall = vi.fn(async (method: string) => {
      if (method === 'network.settings.previewGlobal') return impactFixture
      return globalSettingsFixture
    })
    const section = mount(NetworkProxySettingsSection, { rpcCall, initialSettings: globalSettingsFixture })
    const formEl = nodes(section.render()).find((el) => typeof el.type === 'function')!
    const form = mount(formEl.type as (props: Element['props']) => unknown, formEl.props)
    let tree = form.render()
    const statusEl = nodes(tree).find((el) => typeof el.type === 'function')!
    const statusTree = mount(statusEl.type as (props: Element['props']) => unknown, statusEl.props).render()
    expect(text(statusTree)).toContain('覆盖 1 个渠道：Gemini')
    expect(text(statusTree)).not.toContain('密码已隐藏')
    const globalInput = nodes(tree).find((el) => el.props.id === 'dim-jh-global-proxy')!
    expect(globalInput.props.type).toBe('text')
    expect(globalInput.props.value).toBe('http://proxy.internal:8080')

    await nodes(tree).find((el) => el.type === 'form')!.props.onSubmit({ preventDefault() {} })
    expect(rpcCall.mock.calls.at(-1)).toEqual(['network.settings.previewGlobal', { noProxy: ['*.example.org'] }])

    tree = form.render()
    let dialogEl = nodes(tree).filter((el) => typeof el.type === 'function')[1]!
    expect(dialogEl).toBeDefined()
    let dialogTree = mount(dialogEl.type as (props: Element['props']) => unknown, dialogEl.props).render()
    expect(text(dialogTree)).toContain('确认全局代理影响面')
    expect(text(dialogTree)).toContain('这些海外渠道将经代理出网，代理不可用时登录/推理会失败或变慢')
    expect(text(dialogTree)).toContain('OpenCode（network.yaml）')

    button(dialogTree, '取消').props.onClick()
    tree = form.render()
    expect(nodes(tree).filter((el) => typeof el.type === 'function').length).toBe(1)
    expect(rpcCall.mock.calls.some(([m]) => m === 'network.settings.setGlobal')).toBe(false)

    await nodes(tree).find((el) => el.type === 'form')!.props.onSubmit({ preventDefault() {} })
    tree = form.render()
    dialogEl = nodes(tree).filter((el) => typeof el.type === 'function')[1]!
    dialogTree = mount(dialogEl.type as (props: Element['props']) => unknown, dialogEl.props).render()
    expect(button(dialogTree, '保存（仅应用到未配置项）').props['data-kind']).toBe('primary')
    await button(dialogTree, '保存并覆盖全部配置').props.onClick()
    expect(rpcCall).toHaveBeenCalledWith('network.settings.setGlobal', {
      noProxy: ['*.example.org'],
      confirmation: 'override-all-token',
      action: 'override_all',
    })
    expect(dispatched).toEqual([NETWORK_SETTINGS_CHANGED])
  })

  it('点击「清空」后保存仅触发一次 setGlobal，conflict 错时关闭弹窗并重读状态', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const rpcCall = vi.fn(async (method: string) => {
      if (method === 'network.settings.previewGlobal') return { affected: [], unaffectedCount: 1, confirmation: 'clear-token' }
      return globalSettingsFixture
    })
    const section = mount(NetworkProxySettingsSection, { rpcCall, initialSettings: globalSettingsFixture })
    const formEl = nodes(section.render()).find((el) => typeof el.type === 'function')!
    const form = mount(formEl.type as (props: Element['props']) => unknown, formEl.props)
    let tree = form.render()
    button(tree, '清空').props.onClick()
    tree = form.render()
    await nodes(tree).find((el) => el.type === 'form')!.props.onSubmit({ preventDefault() {} })
    tree = form.render()
    let dialogEl = nodes(tree).filter((el) => typeof el.type === 'function')[1]!
    let dialogTree = mount(dialogEl.type as (props: Element['props']) => unknown, dialogEl.props).render()
    expect(button(dialogTree, '保存（仅应用到未配置项）').props['data-kind']).toBe('primary')
    expect(button(dialogTree, '保存并覆盖全部配置').props.disabled).toBe(false)
    await button(dialogTree, '保存（仅应用到未配置项）').props.onClick()
    expect(rpcCall).toHaveBeenCalledWith('network.settings.setGlobal', {
      proxy: '',
      noProxy: ['*.example.org'],
      confirmation: 'clear-token',
      action: 'save',
    })

    // conflict 分支
    rpcCall.mockImplementation(async (method: string) => {
      if (method === 'network.settings.previewGlobal') return impactFixture
      if (method === 'network.settings.setGlobal') throw Object.assign(new Error('conflict'), { code: 'conflict' })
      return globalSettingsFixture
    })
    tree = form.render()
    await nodes(tree).find((el) => el.type === 'form')!.props.onSubmit({ preventDefault() {} })
    tree = form.render()
    dialogEl = nodes(tree).filter((el) => typeof el.type === 'function')[1]!
    dialogTree = mount(dialogEl.type as (props: Element['props']) => unknown, dialogEl.props).render()
    await button(dialogTree, '保存（仅应用到未配置项）').props.onClick()
    tree = form.render()
    expect(text(tree)).toContain('渠道设置已变化，请重新预览后确认。')
    expect(nodes(tree).filter((el) => typeof el.type === 'function').length).toBe(1)
  })

  it('从设置弹窗打开「供应商开关」后点击完成，关闭开关弹窗并返回设置弹窗', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const rpcCall = vi.fn().mockResolvedValue(globalSettingsFixture)
    const page = mount(JetHubPage, { rpcCall })
    let tree = page.render()
    button(tree, '设置').props.onClick()
    tree = page.render()
    expect(nodes(tree).find((el) => el.type === NetworkProxySettingsSection)).toBeDefined()

    button(tree, '打开供应商开关').props.onClick()
    await Promise.resolve()
    tree = page.render()
    const switchPanelEl = nodes(tree).find((el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'ProviderSwitchPanel')!
    expect(switchPanelEl).toBeDefined()
    expect(nodes(tree).find((el) => el.type === NetworkProxySettingsSection)).toBeUndefined()

    const switchTree = mount(switchPanelEl.type as (props: Element['props']) => unknown, switchPanelEl.props).render()
    button(switchTree, '完成').props.onClick()
    tree = page.render()
    expect(nodes(tree).find((el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'ProviderSwitchPanel')).toBeUndefined()
    expect(nodes(tree).find((el) => el.type === NetworkProxySettingsSection)).toBeDefined()
  })

  it('全局代理支持「测试连接」按钮并展示出口 IP 与脱敏报错', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const rpcCall = vi.fn(async (method: string) => {
      if (method === 'network.settings.testGlobal') return { effectiveMode: 'proxy', exitIp: '198.51.100.42', latencyMs: 42 }
      return globalSettingsFixture
    })
    const section = mount(NetworkProxySettingsSection, { rpcCall, initialSettings: globalSettingsFixture })
    const formEl = nodes(section.render()).find((el) => typeof el.type === 'function')!
    const form = mount(formEl.type as (props: Element['props']) => unknown, formEl.props)
    let tree = form.render()
    await button(tree, '测试连接').props.onClick()
    expect(rpcCall).toHaveBeenCalledWith('network.settings.testGlobal', { noProxy: ['*.example.org'] })
    tree = form.render()
    expect(text(tree)).toContain('经代理 · 出口 IP 198.51.100.42 · 42ms')

    rpcCall.mockRejectedValueOnce(new Error('proxy error http://u:p@proxy.test:8080'))
    await button(tree, '测试连接').props.onClick()
    tree = form.render()
    expect(text(tree)).toContain('proxy error http://proxy.test:8080')
    expect(text(tree)).not.toContain('u:p')
  })

  it('账号卡在「已启用」前准确标注代理连接模式及层级（账号 > 渠道 > 全局 > 直连）', async () => {
    expect(accountProxyBadge({ geminiProxy: 'http://proxy.test:8080' }, 'gemini', network)).toMatchObject({ tier: 'account', label: '账号代理' })
    expect(accountProxyBadge({ geminiProxy: 'direct' }, 'gemini', network)).toMatchObject({ tier: 'direct', label: '账号直连' })
    expect(accountProxyBadge({}, 'gemini', network)).toMatchObject({ tier: 'global', label: '全局代理' })
    expect(accountProxyBadge({}, 'gemini', {
      ...network,
      channels: [{ ...channel, setting: { panelMode: 'proxy', mode: 'proxy', origin: 'panel', label: 'http://channel.test:8080' } }],
    })).toMatchObject({ tier: 'channel', label: '渠道代理' })
    expect(accountProxyBadge({}, 'gemini', {
      global: inherit,
      channels: [{ ...channel, setting: inherit, inheritsGlobal: false }],
    })).toMatchObject({ tier: 'direct', label: '直连' })
    expect(accountProxyBadge({}, 'codearts', network)).toBeNull()

    const rpcCall = vi.fn().mockResolvedValue({ accounts: [{ id: 'g1', nickname: 'gem-1', enabled: true, geminiProxy: 'http://proxy.test:8080' }] })
    const panel = mount(__providersPanelForTest, { provider: 'gemini', rpcCall, networkState: network })
    panel.render()
    const stop = panel.effects.find(({ deps }) => deps?.length === 1 && deps[0] === 'gemini')!.run()
    await Promise.resolve()
    const tree = panel.render()
    const cardEl = nodes(tree).find((el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'AccountCard')!
    const cardTree = mount(cardEl.type as (props: Element['props']) => unknown, cardEl.props).render()
    const tags = nodes(cardTree).filter((el) => typeof el.props.className === 'string' && el.props.className.includes('dim-jh-accountTag'))
    expect(tags.map((tag) => text(tag).trim())).toEqual(['账号代理', '已启用'])
    stop?.()
  })
})
