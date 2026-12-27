import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PINNED_PROVIDER_IDS,
  RAIL_PINYIN_LOCALE,
  buildRailSections,
  compareRailNames,
  createRailCollator,
  groupProviders,
  isPinnedProvider,
  railCollatorInfo,
  railInitial,
  railName,
  railRegionRank,
  splitPinnedProviders,
} from '../../plugin-src/client/provider-toggle.js'
import { PROVIDER_REGISTRY } from '../../src/provider-registry.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const hub = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub.js'), 'utf8').replace(/\r\n/g, '\n')
const toggleSource = readFileSync(resolve(HERE, '../../plugin-src/client/provider-toggle.js'), 'utf8').replace(/\r\n/g, '\n')
const styles = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub-styles.js'), 'utf8').replace(/\r\n/g, '\n')
const css = styles.replace(/\/\*[\s\S]*?\*\//g, '')

const P = (id: string) => ({ id })

describe('buildRailSections（左侧导航的分区，行为级）', () => {
  // ⚠️ 这一格挡的是「源码断言可绕」：`renderRail` 是闭包、只能靠正则验证，
  // 而 `const { pinned } = splitPinnedProviders(PROVIDERS); const channels = PROVIDERS;`
  // 这种写法能让三条源码断言全绿（实测 9 条绿）、聚合却回到了渠道组里。
  // 把「拆分 + 分组」抽成纯函数后，这里传**真的 PROVIDERS** 进来断言。
  it('聚合不在任何一组里（已打开 / 已关闭都不得出现它），其余渠道一个不少', () => {
    const sections = buildRailSections(PROVIDER_REGISTRY, {})
    expect(sections.pinned.map((p) => p.id)).toEqual(['aggregate'])
    const groupIds = [...sections.open, ...sections.closed].map((p) => p.id)
    expect(groupIds).not.toContain('aggregate')
    expect(groupIds).toHaveLength(PROVIDER_REGISTRY.length - 1)
  })

  it('状态缺失（statuses === null）时只把普通渠道交给列表', () => {
    const sections = buildRailSections(PROVIDER_REGISTRY, null)
    expect(sections.pinned.map((p) => p.id)).toEqual(['aggregate'])
    expect(sections.channels.map((p) => p.id)).not.toContain('aggregate')
    expect(sections.open).toEqual([])
    expect(sections.closed).toEqual([])
  })
})

describe('splitPinnedProviders（纯逻辑）', () => {
  it('聚合被拆到置顶块，其余保持原顺序', () => {
    const list = [P('codearts'), P('buddy'), P('aggregate'), P('qoder')]
    const { pinned, channels } = splitPinnedProviders(list)
    expect(pinned.map((p) => p.id)).toEqual(['aggregate'])
    expect(channels.map((p) => p.id)).toEqual(['codearts', 'buddy', 'qoder'])
  })

  it('分组与计数只作用于普通渠道（不再把聚合算成一个渠道）', () => {
    const { channels } = splitPinnedProviders([P('codearts'), P('aggregate'), P('trae')])
    const { open, closed } = groupProviders(channels, { trae: { closed: true } })
    expect(open.map((p) => p.id)).toEqual(['codearts'])
    expect(closed.map((p) => p.id)).toEqual(['trae'])
  })

  it('入参异常时不抛', () => {
    expect(splitPinnedProviders(null as never)).toEqual({ pinned: [], channels: [] })
    expect(splitPinnedProviders([null, P('aggregate')] as never).pinned).toHaveLength(1)
  })

  it('置顶清单里的 id 都真实存在，且都不是普通渠道（channel: false）', () => {
    for (const id of PINNED_PROVIDER_IDS) {
      const descriptor = PROVIDER_REGISTRY.find((d) => d.id === id)
      expect(descriptor, `${id} 必须在注册表里`).toBeDefined()
      expect(descriptor?.channel, `${id} 必须登记为 channel: false`).toBe(false)
    }
    expect(isPinnedProvider('aggregate')).toBe(true)
    expect(isPinnedProvider('codearts')).toBe(false)
  })
})

describe('侧栏按名称排序（纯逻辑）', () => {
  const rows = Object.freeze([
    { id: 'z', label: 'ZCode' },
    { id: 'aggregate', label: '聚合' },
    { id: 'b', label: '百智云' },
    { id: 'c10', label: 'Code 10' },
    { id: 'd', label: '豆包 (字节)' },
    { id: 'c2', label: 'code 2' },
    { id: 'a', label: 'AgnesCode' },
  ])
  const ids = (list: { id?: string }[]) => list.map(row => row.id)

  it('加载期间按显示名混排拼音、英文和数字，新增渠道无需写入手动顺序', () => {
    const next = [...rows, { id: 'new', label: '腾讯 Marvis' }]
    const view = buildRailSections(next, null)
    expect(ids(view.pinned)).toEqual(['aggregate'])
    expect(ids(view.channels)).toEqual(['a', 'b', 'c2', 'c10', 'd', 'new', 'z'])
    expect(view.open).toEqual([])
    expect(view.closed).toEqual([])
  })

  it('开关分组独立排序，不受注册顺序影响，也不改变注册表', () => {
    const status = { z: { closed: true }, b: { closed: true } }
    const view = buildRailSections(rows, status)
    expect(ids(view.open)).toEqual(['a', 'c2', 'c10', 'd'])
    expect(ids(view.closed)).toEqual(['b', 'z'])
    expect(buildRailSections([...rows].reverse(), status)).toEqual(view)
    expect(rows[0].id).toBe('z')
  })

  it('同名国内版在国际版前，比较时忽略厂商括注', () => {
    // ⚠️ id 故意与期望**相反**：旧 fixture 里 `intl` vs `cn` 的 id 序恰好天然正确，
    // 于是把整条地区判据删掉（M6）时旧用例仍是绿的 ⇒ 测不出地区键是否真的生效。
    const view = buildRailSections([
      { id: 'a-intl', label: 'AutoClaw (国际版)' },
      { id: 'z-cn', label: 'AutoClaw (智谱)' },
      { id: 'm-early', label: 'Accio (阿里)' },
    ], {})
    expect(ids(view.open)).toEqual(['m-early', 'z-cn', 'a-intl'])
  })
})

describe('侧栏按名称排序：真实 PROVIDER_REGISTRY 回归（F1）', () => {
  const view = buildRailSections(PROVIDER_REGISTRY, {})
  const sortedIds = view.channels.map((p: { id: string }) => p.id)
  const listIds = (list: readonly { id?: string }[]) => list.map((p) => p.id)

  it('聚合置顶、普通渠道一个不少、数量不变式', () => {
    expect(listIds(view.pinned)).toEqual(['aggregate'])
    expect(view.channels).toHaveLength(PROVIDER_REGISTRY.length - 1)
    expect(listIds(view.channels)).not.toContain('aggregate')
    expect(listIds(view.open)).toEqual(sortedIds)
    expect(view.closed).toEqual([])
    expect(new Set(sortedIds).size).toBe(sortedIds.length)
  })

  it('★ qodercn（Qoder 中国版）的索引必须小于 qoder（国际版）', () => {
    // 归一后两者都叫 Qoder；若地区档位缺失，就落到 id 比较 qoder < qodercn ⇒ 反了。
    expect(sortedIds.indexOf('qodercn')).toBeGreaterThanOrEqual(0)
    expect(sortedIds.indexOf('qoder')).toBeGreaterThan(sortedIds.indexOf('qodercn'))
  })

  it('★ 所有「railName 归一后同名」的组：国内/中性成员都在国际版之前，且组内相邻', () => {
    const groups = new Map<string, Array<{ id: string; label: string }>>()
    for (const provider of view.channels as Array<{ id: string; label: string }>) {
      const key = railName(provider)
      const bucket = groups.get(key) ?? []
      bucket.push(provider)
      groups.set(key, bucket)
    }
    const sameNameGroups = [...groups.values()].filter((members) => members.length > 1)
    // 防真空：现有注册表至少有 6 组同名站点（Qoder / MiniMax / Today / AgnesCode /
    // AutoClaw / MonkeyCode）。若哪天 railName 归一坏了导致分组为空，这里会先红。
    expect(sameNameGroups.length).toBeGreaterThanOrEqual(6)
    for (const members of sameNameGroups) {
      const intl = members.filter((p) => railRegionRank(p) === 2)
      const before = members.filter((p) => railRegionRank(p) < 2)
      if (intl.length === 0) continue
      expect(before.length, `${members.map((p) => p.id).join('/')} 必须有国内/中性成员`).toBeGreaterThan(0)
      for (const a of before) {
        for (const b of intl) {
          expect(
            sortedIds.indexOf(a.id),
            `${a.id} 必须排在 ${b.id} 之前（同名站点国内/中性在前）`,
          ).toBeLessThan(sortedIds.indexOf(b.id))
        }
      }
      // 组内相邻：把地区档位挪到最前当主键（E7）会把国际版甩到列表底部、拆散同名组。
      const indices = members.map((p) => sortedIds.indexOf(p.id)).sort((x, y) => x - y)
      expect(
        indices[indices.length - 1] - indices[0],
        `${members.map((p) => p.id).join('/')} 必须相邻`,
      ).toBe(members.length - 1)
    }
  })

  it('输入顺序（注册表声明序）不影响结果：逆序输入排出同一顺序', () => {
    const reversed = buildRailSections([...PROVIDER_REGISTRY].reverse(), {})
    expect(listIds(reversed.channels)).toEqual(sortedIds)
    // 排好序的相邻对比较器必须单调不增（≤ 0）——顺带锁住 compareRailNames 的导出契约。
    for (let i = 1; i < view.channels.length; i += 1) {
      expect(compareRailNames(view.channels[i - 1], view.channels[i])).toBeLessThanOrEqual(0)
    }
  })
})

describe('侧栏按名称排序：地区判据（有牙）', () => {
  type Row = { id: string; label?: string }
  const order = (list: Row[]) => buildRailSections(list, {}).channels.map((p: Row) => p.id)

  it('地区档位映射：中国版/国内版=0，中性=1，国际版/国际站=2', () => {
    expect(railRegionRank({ label: 'Qoder (中国版)' })).toBe(0)
    expect(railRegionRank({ label: 'Today (国内版)' })).toBe(0)
    expect(railRegionRank({ label: 'AutoClaw (智谱)' })).toBe(1)
    expect(railRegionRank({ label: 'AutoClaw (国际版)' })).toBe(2)
    expect(railRegionRank({ label: 'MonkeyCode 国际站' })).toBe(2)
    expect(railRegionRank({ label: 'Qoder' })).toBe(1)
    expect(railRegionRank({ label: 'Qoder (国际版)' })).toBe(2)
    expect(railRegionRank({ label: 'MonkeyCode (国际版)' })).toBe(2)
  })

  it('id 故意与期望相反：国内版仍在国际版前（删掉地区判据整行会变红）', () => {
    expect(order([
      { id: 'a-intl', label: 'AutoClaw (国际版)' },
      { id: 'z-cn', label: 'AutoClaw (智谱)' },
    ])).toEqual(['z-cn', 'a-intl'])
  })

  it('「国内版」也归国内档（不是只认「中国版」）', () => {
    expect(order([
      { id: 'a', label: 'Today' },
      { id: 'z', label: 'Today (国内版)' },
    ])).toEqual(['z', 'a'])
  })

  it('「国际站」后缀同样被识别为国际档（正则少了「站」会变红）', () => {
    expect(railRegionRank({ label: 'MonkeyCode 国际站' })).toBe(2)
    expect(order([
      { id: 'a-intl', label: 'MonkeyCode 国际站' },
      { id: 'z-cn', label: 'MonkeyCode' },
    ])).toEqual(['z-cn', 'a-intl'])
  })

  it('地区档位是同名之后的次级键，不是主键（挪到最前会变红）', () => {
    expect(order([
      { id: 'z1', label: 'ZCode' },
      { id: 'i1', label: 'AutoClaw (国际版)' },
      { id: 'c1', label: 'AutoClaw (智谱)' },
      { id: 'w1', label: 'WorkBuddy (国际版)' },
    ])).toEqual(['c1', 'i1', 'w1', 'z1'])
    // 真实注册表同理：WorkBuddy（国际版）还在 W 段，不会沉底。
    const real = buildRailSections(PROVIDER_REGISTRY, {}).channels.map((p: { id: string }) => p.id)
    expect(real.indexOf('workbuddy')).toBeLessThan(real.indexOf('zcode'))
    expect(real.indexOf('workbuddy')).toBeGreaterThan(0)
  })
})

describe('侧栏按名称排序：归一化 / 回退 / tie-break / 数字 / 大小写', () => {
  type Row = { id: string; label?: string }
  const order = (list: Row[]) => buildRailSections(list, {}).channels.map((p: Row) => p.id)

  it('id tie-break：同名同档时与输入顺序无关', () => {
    const rows: Row[] = [{ id: 'b', label: 'Same' }, { id: 'a', label: 'Same' }]
    expect(order(rows)).toEqual(['a', 'b'])
    expect(order([...rows].reverse())).toEqual(['a', 'b'])
  })

  it('无 label 回退用 id（不是空名字）', () => {
    expect(railName({ id: 'zzz' })).toBe('zzz')
    expect(order([{ id: 'zzz' }, { id: 'aaa', label: 'Alpha' }])).toEqual(['aaa', 'zzz'])
  })

  it('NFKC：全角字母/全角括号先归一，与半角写法同名同组', () => {
    expect(railName({ label: 'Ｑｏｄｅｒ（中国版）' })).toBe('Qoder')
    expect(railInitial('１２Ｘ')).toBe('12')
    expect(order([
      { id: 'a-half', label: 'Qoder' },
      { id: 'z-full', label: 'Ｑｏｄｅｒ（中国版）' },
    ])).toEqual(['z-full', 'a-half'])
  })

  it('「国际站」后缀剥除（归一后与国内站同名）', () => {
    expect(railName({ label: 'MonkeyCode 国际站' })).toBe('MonkeyCode')
    expect(railName({ label: 'MonkeyCode 国际站' })).toBe(railName({ label: 'MonkeyCode' }))
    expect(railName({ label: 'MonkeyCode (国际版)' })).toBe('MonkeyCode')
    expect(railName({ label: 'Qoder (国际版)' })).toBe(railName({ label: 'Qoder' }))
  })

  it('数字开头按整段前导数字作首键：2X 排在 10X 前面', () => {
    expect(railInitial('10X')).toBe('10')
    expect(railInitial('2X')).toBe('2')
    expect(order([{ id: 'a', label: '10X' }, { id: 'b', label: '2X' }])).toEqual(['b', 'a'])
  })

  it('sensitivity: base —— 大小写不同但忽略大小写同名的 label 由 id 决定先后', () => {
    // 'Code 2' 的 id 更小：base 下两个名字相等 ⇒ 走 id tie-break ⇒ a 在前；
    // 若无 sensitivity: 'base'（变体序里小写 'code 2' < 大写 'Code 2'），b 会排到前面。
    expect(order([
      { id: 'a', label: 'Code 2' },
      { id: 'b', label: 'code 2' },
    ])).toEqual(['a', 'b'])
    // 对照组：数字大小写混合、数值不同时仍按数字大小（base + numeric）。
    expect(order([
      { id: 'x', label: 'Code 10' },
      { id: 'y', label: 'code 2' },
    ])).toEqual(['y', 'x'])
  })

  it('首键用 Array.from 取首个码点：代理对不会被劈成半个', () => {
    const initial = railInitial('𠮷野家')
    expect(initial).toBe('𠮷')
    expect(Array.from(initial)).toHaveLength(1)
  })

  it('同首字母内中文在拉丁字母前（ICU zh 约定）', () => {
    // 百智云（b）与 Bala（B）同首键；railCollator 的全名比较把中文排在拉丁字母前。
    expect(order([{ id: 'latin', label: 'Bala' }, { id: 'han', label: '百智云' }]))
      .toEqual(['han', 'latin'])
    expect(railCollatorInfo().pinyin).toBe(true)
  })
})

describe('拼音首字母：内置首读音表（F2 回归）', () => {
  it('已知错判的边界字全部归对：他她它→t、西夕希吸→x、噢→o、鹅→e、嘎→g', () => {
    const expected: Record<string, string> = {
      他: 't', 她: 't', 它: 't',
      西: 'x', 夕: 'x', 希: 'x', 吸: 'x',
      噢: 'o', 鹅: 'e', 嘎: 'g',
    }
    for (const [ch, letter] of Object.entries(expected)) {
      expect(railInitial(ch), `${ch} 的首字母`).toBe(letter)
    }
  })

  it('多音字按数据源第一条读音归组（长→z、弹→d），其余常见字按字母抽样', () => {
    const samples: Record<string, string> = {
      a: '啊挨哀蔼碍鞍俺岸肮凹翱奥',
      b: '芭霸般膀保辈绷毙编憋炳帛',
      c: '擦苍茬产嘲趁持酬除床磁簇',
      d: '搭待诞到堤帝店爹丢豆度蹲',
      e: '蛾峨鹅俄额讹娥恶厄扼遏鄂',
      f: '发番范防肥吩忿疯夫伏辅赋',
      g: '噶肝港歌个攻共箍固官规贵',
      h: '蛤寒航禾痕宏葫华还蝗蛔绘',
      j: '击急忌坚贱酱教戒近径疚炬',
      k: '槛慨慷烤科课恐哭挎款况馈',
      l: '垃览涝黎傈敛疗邻令陇赂绿',
      m: '妈卖芒卯煤闷靡棉藐闽膜陌',
      n: '拿纳南恼嫩尼溺捻捏涅拧脓',
      o: '哦欧鸥殴藕呕偶沤',
      p: '辟排畔刨陪彭坯疲骗品屏扑',
      q: '期歧启牵前墙鞘秦清球取犬',
      r: '然瓤让惹人认扔茸熔冗茹如',
      s: '匙僧膳绍审尸拭授蜀霜肆速',
      t: '塌泰潭堂绦梯剃眺挺统屠屯',
      w: '挖弯皖网韦萎胃温翁沃梧侮',
      x: '昔熄虾贤线像啸蟹猩雄许癣',
      y: '压岩央姚铱邑荫蝇优愚峪猿',
      z: '长躁炸彰蛰征殖滞昼祝拙棕',
    }
    for (const [letter, chars] of Object.entries(samples)) {
      for (const ch of chars) expect(railInitial(ch), `${ch} 应归 ${letter}`).toBe(letter)
    }
    expect(railInitial('长')).toBe('z')
    expect(railInitial('弹')).toBe('d')
  })

  it('表外字符（扩展 B 等）回退到首字本身，不会抛错', () => {
    expect(railInitial('𠮷野家')).toBe('𠮷')
    expect(railInitial('')).toBe('')
  })
})

describe('拼音排序器 canary（small-icu 会静默退化成码点序）', () => {
  it('当前运行时是真 pinyin collation', () => {
    expect(railCollatorInfo()).toMatchObject({ pinyin: true, fallback: null, collation: 'pinyin' })
  })

  it('resolvedOptions().collation 不是 pinyin 时显式降级，并标注 pinyin=false', () => {
    const degraded = createRailCollator((_locale, options) => new Intl.Collator('en', options))
    expect(degraded.pinyin).toBe(false)
    expect(degraded.fallback).toBe('zh-CN')
    expect(degraded.collator.compare('a', 'b')).toBeLessThan(0)
  })

  it('构造器直接抛错时同样回退，不把异常带到模块加载', () => {
    const degraded = createRailCollator((locale, options) => {
      if (locale === RAIL_PINYIN_LOCALE) throw new RangeError('bad locale')
      return new Intl.Collator('en', options)
    })
    expect(degraded.pinyin).toBe(false)
    expect(degraded.fallback).toBe('zh-CN')
  })

  it('源码级：canary 判据就是 resolvedOptions().collation === \'pinyin\'', () => {
    expect(toggleSource).toContain("resolvedOptions().collation === 'pinyin'")
  })
})

describe('左侧导航接线（源码级）', () => {
  const start = hub.indexOf('const renderRail = () =>')
  // ⚠️ 先剥注释再断言：函数体里用注释写了「不要这样写」的**反例**（含
  // `splitPinnedProviders(PROVIDERS)` 等字样），不剥注释会让 `not.toContain`
  // 反而红。注释不是接线。
  const rail = hub
    .slice(start, hub.indexOf('};', start))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

  it('renderRail 的分区来自 buildRailSections（拆分 + 分组都在纯函数里）', () => {
    expect(hub).toContain('buildRailSections(PROVIDERS, providerStatuses, providerOrder)')
    expect(rail).toContain('const sections = railSections;')
    // ⚠️ 拆分/分组**不得**写回这个闭包：闭包没有导出、只能靠源码正则验证，
    // 而实测有两种写法（`const { pinned } = splitPinnedProviders(PROVIDERS); const channels = PROVIDERS;`
    // 与把 `groupProviders(channels, …)` 换成别名）能让「拆出置顶块」「分组只吃普通渠道」
    // 这三条断言**全绿**、聚合却回到渠道组里。行为级守卫见上面的 `buildRailSections` describe。
    expect(rail).not.toContain('splitPinnedProviders(PROVIDERS)')
    expect(rail).not.toContain('groupProviders(')
  })

  it('★ railSections 的 useMemo 依赖锁定 [providerStatuses, providerOrder]（空依赖会让状态到达后侧栏不再更新）', () => {
    // 真 React 下 deps=[] 会缓存首次渲染（providerStatuses=null 的平铺结果），
    // 状态到达后侧栏只剩「聚合」一行；checkin 的 React 替身忽略 deps 测不到，
    // 因此在源码上把依赖钉死。
    // ⚠️ 2026-12-28（Gitee IL6FBH）：多一个依赖 `providerOrder`（自定义拖拽顺序）——
    //    漏了它会让用户拖完顺序后左栏不更新（同款「缓存首次渲染」病）。
    expect(hub).toMatch(/buildRailSections\(PROVIDERS, providerStatuses, providerOrder\)/)
    expect(hub).toMatch(/\[providerStatuses, providerOrder\]/)
  })

  it('置顶块排在两个分组之前；状态未读到时也排在最前', () => {
    expect(rail).toMatch(/return \[\s*pinnedBlock,/)
    expect(rail).toContain('return [pinnedBlock, ...sections.channels.map(')
  })

  it('置顶行带强调类名与副标题，且仍是 role=tab 的按钮（导航语义不变）', () => {
    const rowStart = hub.indexOf('const renderProviderRow = (p) => {')
    const row = hub.slice(rowStart, start)
    expect(row).toContain("'dim-jh-provider dim-jh-provider--pinned'")
    expect(row).toContain("'data-pinned': pinned ? 'true' : undefined")
    expect(row).toContain('dim-jh-providerSub')
    expect(row).toContain("role: 'tab'")
  })
})

describe('样式', () => {
  it('宽屏：置顶块与强调样式都有规则', () => {
    expect(css).toMatch(/\.dim-jh-railPinned \{[^}]*border-bottom:/)
    expect(css).toMatch(/\.dim-jh-provider--pinned \{[^}]*var\(--dsw-alias-brand-primary, #1677ff\)/)
    expect(css).toMatch(/\.dim-jh-providerSub \{[^}]*text-overflow: ellipsis/)
  })

  it('窄屏：置顶块展平进横向标签条、用竖线隔开、副标题收起', () => {
    const block = css.slice(css.indexOf('@media (max-width: 720px) {\n  .dim-jh-layout'))
    const narrow = block.slice(0, block.indexOf('\n}\n'))
    expect(narrow).toMatch(/\.dim-jh-railPinned \{ display: contents; \}/)
    expect(narrow).toMatch(/\.dim-jh-providerRow\[data-pinned="true"\] \{[^}]*border-right:/)
    expect(narrow).toMatch(/\.dim-jh-providerSub \{ display: none; \}/)
  })
})
