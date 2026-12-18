import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { test, afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'

// 使用真实管理面板。独立的渲染环境不影响仓库默认的 Node 单测。
const dom = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL('../../plugin-src/client/jet-hub.js', import.meta.url))],
  bundle: true, platform: 'node', write: false, format: 'cjs', external: ['react', 'react-dom'],
})
const mod = { exports: {} }
new Function('module', 'require', outputFiles[0].text)(mod, createRequire(import.meta.url))
const Panel = mod.exports.__aggregatePanelForTest
let root
const main = document.querySelector('main')
const all = (selector, scope = main) => [...scope.querySelectorAll(selector)]
const dialog = () => main.querySelector('[role=dialog]')
const card = id => main.querySelector('.dim-jh-aggModel[data-id="' + id + '"]')
const click = async (text, scope = main) => {
  const button = all('button', scope).find(el => el.textContent.trim() === text)
  assert.ok(button && !button.disabled, '应能点击 ' + text)
  await act(async () => button.click())
}
const type = (el, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const drag = async (source, dest) => {
  for (const [el, name] of [[source, 'dragstart'], [dest, 'dragover'], [dest, 'drop'], [source, 'dragend']]) {
    await act(async () => el.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true })))
    if (name === 'dragover' && source.closest('[data-id]') !== dest.closest('[data-id]')) {
      assert.equal(dest.closest('[data-id]').dataset.drop, 'true')
    }
  }
}
const candidate = (provider, realId, extra) => ({
  provider, realId, realName: '渠道展示 ' + realId, state: 'allowed', expiryWired: true, via: 'id', ...extra,
})
function group(id, candidates, extra = {}) {
  return { canonicalId: id, name: id, defaultName: id, candidates,
    order: candidates.map(c => c.provider + '\0' + c.realId), ...extra }
}
async function mount(orderMode = 'expiry', warning = undefined) {
  const calls = []
  const config = { orderMode, aliasWarning: warning, models: [
    group('glm-10', [candidate('doubao', 'person-x'), candidate('buddy', 'two')]),
    group('glm-2', [candidate('trae', 'three', { defaultKey: 'alpha' })]),
    group('empty', [], { customGroup: true }),
    group('named', [candidate('buddy', 'four')], { name: '自定', hasCustomName: true }),
  ], aliases: [{ provider: 'trae', realId: 'three', target: 'glm-2' }, { provider: 'offline', realId: 'old', target: 'x' }],
  customNames: { named: '自定' } }
  if (orderMode === 'manual') config.models[0].order = []
  const rpcCall = async (method, payload) => {
    if (method === 'aggregate.catalog') return structuredClone(config)
    if (method === 'aggregate.expiryOrder') return {}
    calls.push({ method, payload })
    return payload
  }
  root = createRoot(main)
  await act(async () => root.render(React.createElement(Panel, { rpcCall })))
  assert.equal(all('.dim-jh-aggModel')[0], card('empty'))
  assert.equal(main.querySelector('button button, datalist'), null)
  return calls
}
afterEach(async () => { await act(async () => root.unmount()) })

test('空组置顶，创建空组、多选建组和规范 ID', async () => {
  const calls = await mount()
  await click('+ 新建聚合模型')
  await type(dialog().querySelector('input'), 'Test Pool')
  await click('一键转为规范 ID：test-pool')
  assert.match(dialog().textContent, /不会对外暴露/)
  await click('创建空分组')
  assert.deepEqual(calls[0], { method: 'aggregate.createGroup', payload: { target: 'test-pool', name: '', candidates: [] } })
  await click('+ 新建聚合模型')
  await type(dialog().querySelector('input'), 'multi')
  await type(dialog().querySelector('[type=search]'), 'glm-10')
  const boxes = all('[type=checkbox]', dialog())
  assert.equal(boxes.length, 2)
  for (const box of boxes) await act(async () => box.click())
  assert.match(dialog().querySelector('[role=alert]').textContent, /glm-10/)
  await click('创建并迁入 (2)')
  assert.equal(calls[1].payload.candidates.length, 2)
})

test('候选行搜索移组、拆分推荐和一键恢复默认', async () => {
  const calls = await mount()
  await click('glm-10')
  await click('移组 / 拆分')
  await type(dialog().querySelector('input'), 'glm-2')
  await act(async () => dialog().querySelector('.dim-jh-aliasOption').click())
  await click('确认合并')
  assert.equal(calls[0].method, 'aggregate.setAlias')
  assert.equal(calls[0].payload.target, 'glm-2')
  await click('移组 / 拆分')
  await click('拆分为独立新分组')
  assert.equal(all('.dim-jh-aliasFields button', dialog()).length, 3)
  await click('创建并迁入 (1)')
  assert.equal(calls[1].method, 'aggregate.createGroup')
  await click('恢复默认', card('glm-2'))
  assert.deepEqual(calls[2].payload, { provider: 'trae', realId: 'three', expected: 'glm-2', target: null })
})

test('改名与展开独立，改 ID 弹出断流告警', async () => {
  const calls = await mount()
  await click('改名', card('glm-10'))
  assert.equal(card('glm-10').querySelector('.dim-jh-aggModelToggle').getAttribute('aria-expanded'), 'false')
  const [name, id] = all('input', dialog())
  await type(name, 'GLM 池')
  assert.match(dialog().textContent, /保持不变/)
  await type(id, 'glm-x')
  assert.match(dialog().querySelector('[role=alert]').textContent, /全部 2 个候选/)
  await click('保存修改')
  assert.deepEqual(calls[0], { method: 'aggregate.renameGroup', payload: { from: 'glm-10', to: 'glm-x', name: 'GLM 池' } })
})

for (const mode of ['expiry', 'manual']) test(mode + ' 跨组投放先确认，同组手工排序直接提交', async () => {
  const calls = await mount(mode)
  await click('glm-10')
  const rows = all('.dim-jh-aggCandidate', card('glm-10'))
  await drag(rows[0], card('empty').querySelector('.dim-jh-aliasDrop'))
  assert.equal(calls.length, 0)
  assert.match(dialog().querySelector('[aria-pressed=true].dim-jh-aliasOption').textContent, /empty/)
  await click('取消')
  await drag(rows[0], card('glm-2').querySelector('.dim-jh-aggModelHead'))
  await click('确认合并')
  assert.equal(calls[0].payload.target, 'glm-2')
  const refreshed = all('.dim-jh-aggCandidate', card('glm-10'))
  await drag(refreshed[0], refreshed[1])
  assert.equal(dialog(), null)
  if (mode === 'manual') assert.deepEqual(calls[1], { method: 'aggregate.setOrder',
    payload: { canonicalId: 'glm-10', order: ['buddy\0two', 'doubao\0person-x'] } })
  else assert.equal(calls.length, 1)
})

test('总览叠加搜索，离线映射可清理', async () => {
  const calls = await mount()
  await click('模型映射 (4)')
  await act(async () => main.querySelector('.dim-jh-aggAliases input[type=checkbox]').click())
  assert.equal(card('glm-10'), null)
  assert.ok(card('named'))
  await type(main.querySelector('.dim-jh-aggSearchInput'), 'glm')
  assert.equal(all('.dim-jh-aggModel').length, 1)
  await click('清理')
  assert.deepEqual(calls[0].payload, { provider: 'offline', realId: 'old', target: null, expected: 'x' })
})

test('坏配置禁止拖动映射、建组、改名或清理', async () => {
  const calls = await mount('expiry', '请修复配置')
  await click('模型映射 (4) ⚠')
  assert.match(main.querySelector('[role=alert]').textContent, /修复/)
  assert.ok(all('button').filter(b => ['+ 新建聚合模型', '改名', '清理'].includes(b.textContent)).every(b => b.disabled))
  assert.equal(calls.length, 0)
})

test('整组合并预览、添加到空组、删除空组和全局检索', async () => {
  const calls = await mount()
  await click('glm-10')
  await click('整组合并到…')
  await act(async () => dialog().querySelector('.dim-jh-aliasOption').click())
  assert.match(dialog().textContent, /glm-10 2 → 0/)
  await click('确认合并')
  assert.deepEqual(calls[0], { method: 'aggregate.mergeGroup', payload: { from: 'glm-10', to: 'empty' } })
  await click('+ 添加候选', card('empty'))
  await act(async () => dialog().querySelector('[type=checkbox]').click())
  await click('添加候选 (1)')
  assert.equal(calls[1].method, 'aggregate.moveCandidates')
  await click('删除空分组', card('empty'))
  assert.equal(calls[2].method, 'aggregate.deleteGroup')
  await click('模型映射 (4)')
  await click('+ 搜索候选添加映射')
  await type(dialog().querySelector('input'), 'doubao person-x')
  assert.equal(all('.dim-jh-aliasOption', dialog()).length, 1)
  await act(async () => dialog().querySelector('.dim-jh-aliasOption').click())
  assert.match(dialog().textContent, /person-x/)
  assert.equal(calls.length, 3)
})
