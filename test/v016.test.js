// v1.0.16 行为回归：空清单清除、同名步骤分键、改估时不换键、空会话不落盘、单次写盘、
// 无预估不显示「预计 —」、部分进度与超时文案、风格快照带定义。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 统计状态文件写盘次数：一次 todo 事件应该只写一次（以前 syncTimes + saveCache 各写一次）。
let writeCount = 0
const origWrite = fs.writeFileSync
fs.writeFileSync = (...args) => {
  if (String(args[0]).includes('collaborator-state.json')) writeCount += 1
  return origWrite(...args)
}
syncBuiltinESMExports()

async function boot(tag) {
  const dsh = mkdtempSync(join(tmpdir(), 'dsh-collab-v16-'))
  process.env.DSH_HOME = dsh
  const mod = await import(`${MOD}?${tag}`)
  const panels = {}
  const created = []
  const ctx = {
    handlers: {},
    on(event, cb) { this.handlers[event] = cb },
    inject(names, cb) {
      if (names.includes('agents')) {
        cb({ agents: { list: () => [] }, on(event, fn) { if (event === 'agent/created') created.push(fn) } })
      }
      if (names.includes('dshGo')) cb({ dshGo: { on() {}, panel(id, def) { panels[id] = def } } })
    },
  }
  mod.apply(ctx)
  return { dsh, fire: ctx.handlers['session/event'], panels, created }
}

function stateOf(dsh) {
  try { return JSON.parse(fs.readFileSync(join(dsh, 'dsh-go', 'state', 'collaborator-state.json'), 'utf8')) } catch { return {} }
}

function sess(id, log) {
  return { id, header: { delegationDepth: 0, origin: 'startup' }, append: (type, data) => log.push(data.todos.map((x) => x.content)) }
}

test('空清单 = 清除：缓存与计时清空，之后回合不再复活旧清单', async () => {
  const app = await boot('empty')
  const log = []
  const s = sess('s-empty', log)
  const T0 = Date.now() - 10_000
  const fire = (type, data, time) => app.fire(s, { type, data, time })

  fire('turn/start', undefined, T0)
  fire('todo/write', { todos: [{ content: '旧步骤（约2m）', status: 'in_progress' }] }, T0)
  await sleep(400)
  assert.ok(stateOf(app.dsh).times['s-empty'], '清除前应有计时')

  fire('todo/write', { todos: [] }, T0 + 2_000)
  await sleep(80)
  const afterClear = stateOf(app.dsh)
  assert.equal(afterClear.todos['s-empty'], undefined, '缓存应清空')
  assert.equal(afterClear.times['s-empty'], undefined, '计时应清空')

  const appendsAfterClear = log.length
  fire('turn/end', undefined, T0 + 3_000)
  await sleep(120)
  fire('turn/start', undefined, T0 + 4_000)
  await sleep(200)
  assert.equal(log.length, appendsAfterClear, '清除后不应再写回旧清单')
})

test('同名步骤分开计时，不再共用一个键', async () => {
  const app = await boot('dup')
  const log = []
  const s = sess('s-dup', log)
  const T0 = Date.now() - 10_000
  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos: [
    { content: '等待（60s）', status: 'in_progress' },
    { content: '等待（60s）', status: 'pending' },
  ] }, time: T0 })
  await sleep(400)
  const keys = Object.keys(stateOf(app.dsh).times['s-dup'] ?? {})
  assert.deepEqual(keys, ['等待', '等待#2'], `同名步骤应有独立键：${keys}`)
  assert.equal(log.at(-1).filter((c) => c.includes('等待')).length, 2)
})

test('模型改预估（约3m→约5m）不换计时键，已用不丢', async () => {
  const app = await boot('est')
  const log = []
  const s = sess('s-est', log)
  const T0 = Date.now() - 120_000
  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '查资料（约3m）', status: 'in_progress' }] }, time: T0 })
  await sleep(350)
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '查资料（约5m）', status: 'completed' }] }, time: T0 + 60_000 })
  await sleep(400)
  const times = stateOf(app.dsh).times['s-est']
  assert.deepEqual(Object.keys(times), ['查资料'], `键不含估时：${Object.keys(times)}`)
  assert.match(log.at(-1)[0], /已用 1m/)
  assert.match(log.at(-1)[0], /预计 5m/)
})

test('没有会话上下文的面板不往状态里写空 key', async () => {
  const app = await boot('nosid')
  const log = []
  const s = sess('s-nosid', log)
  const cancel = app.panels.board.data({}, () => {})
  if (typeof cancel === 'function') cancel()
  app.fire(s, { type: 'turn/start', time: Date.now() })
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '步骤（约1m）', status: 'in_progress' }] }, time: Date.now() })
  await sleep(400)
  const state = stateOf(app.dsh)
  assert.equal(Object.prototype.hasOwnProperty.call(state.times, ''), false, '不应出现空 sid')
})

test('一次 todo 事件只写一次状态文件', async () => {
  const app = await boot('writes')
  const log = []
  const s = sess('s-writes', log)
  const T0 = Date.now() - 10_000
  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '步骤（约1m）', status: 'in_progress' }] }, time: T0 })
  await sleep(450)

  writeCount = 0
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '步骤（约1m）', status: 'completed' }] }, time: T0 + 5_000 })
  await sleep(450)
  assert.equal(writeCount, 1, `一次事件应只落盘一次，实际 ${writeCount} 次`)
})

test('没有预估时不写「预计 —」，后缀只留已用', async () => {
  const app = await boot('noest')
  const log = []
  const s = sess('s-noest', log)
  const T0 = Date.now() - 5_000
  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '独立复算校验', status: 'in_progress' }] }, time: T0 })
  await sleep(400)
  const content = log.at(-1)[0]
  assert.match(content, /〔已用 \d+s〕$/, `不应出现预计：${content}`)
  assert.doesNotMatch(content, /预计/)
})

test('进行中的长步骤给部分进度；超时显示「已超时」', async () => {
  const app = await boot('progress')
  const log = []
  const T0 = Date.now() - 5 * 60_000

  // 10 分钟的一步，已跑 5 分钟 → 进度约一半
  const s1 = sess('s-part', log)
  app.fire(s1, { type: 'turn/start', time: T0 })
  app.fire(s1, { type: 'todo/write', data: { todos: [{ content: '长步骤（约10m）', status: 'in_progress' }] }, time: T0 })
  await sleep(400)
  let data
  const cancel1 = app.panels.board.data({ sessionId: 's-part' }, (value) => { data = value })
  if (typeof cancel1 === 'function') cancel1()
  assert.ok(data.done / data.total > 0.3 && data.done / data.total < 0.7, `部分进度异常：${data.done}/${data.total}`)
  assert.match(data.caption, /第 1 \/ 1 步/)

  // 1 分钟的步骤已跑 5 分钟 → 已超时，剩余不再显示 0s
  const s2 = sess('s-over', log)
  const T1 = Date.now() - 5 * 60_000
  app.fire(s2, { type: 'turn/start', time: T1 })
  app.fire(s2, { type: 'todo/write', data: { todos: [{ content: '短步骤（约1m）', status: 'in_progress' }] }, time: T1 })
  await sleep(400)
  const cancel2 = app.panels.board.data({ sessionId: 's-over' }, (value) => { data = value })
  if (typeof cancel2 === 'function') cancel2()
  assert.match(data.caption, /已超时/)
  assert.match(data.steps[0].detail, /· 超/)
})

test('风格快照带上这一档的一句话定义', async () => {
  const app = await boot('brief')
  app.panels.board.actions.style({ sessionId: 's-brief' }, { value: { value: 'expert' } })
  const onCreated = app.created.at(-1)
  let text
  onCreated({
    agent: {
      session: { id: 's-brief', header: { delegationDepth: 0, origin: 'startup' } },
      ctx: { systemPrompt: { section() {}, context(entry) { text = entry.text } } },
    },
  })
  const snapshot = text({ agent: { session: { id: 's-brief' } } })
  assert.match(snapshot, /专业精准/)
  assert.match(snapshot, /边界、前提、代价与依据/, `应带定义：${snapshot}`)
})
