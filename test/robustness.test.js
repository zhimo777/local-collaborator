// 可靠性回归：原子写入 / 坏文件隔离 / 休眠空窗不干活 / 进度按预计时长加权。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const DSH = mkdtempSync(join(tmpdir(), 'dsh-collab-robust-'))
const STATE_DIR = join(DSH, 'dsh-go', 'state')
const STATE_FILE = join(STATE_DIR, 'collaborator-state.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function seed(file, text) {
  mkdirSync(STATE_DIR, { recursive: true })
  for (const name of ['collaborator-state.json', 'collaborator-style.json', 'todo-projection.json', 'todo-times.json']) {
    try { unlinkSync(join(STATE_DIR, name)) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  }
  writeFileSync(file, text)
}

async function boot(tag) {
  process.env.DSH_HOME = DSH
  const mod = await import(`${MOD}?${tag}`)
  const panels = {}
  const ctx = {
    handlers: {},
    appended: [],
    injected: {},
    on(event, cb) { this.handlers[event] = cb },
    inject(names, cb) { this.injected[names.join(',')] = cb },
  }
  mod.apply(ctx)
  ctx.injected['dshGo']({ dshGo: { on() {}, panel(id, def) { panels[id] = def } } })
  return { fire: ctx.handlers['session/event'], panels }
}

function sess(id, log) {
  return { id, header: { delegationDepth: 0, origin: 'startup' }, append: (type, data) => log.push(data.todos) }
}

test('状态文件坏了：先隔离留证，再正常写入，不静默覆盖', async () => {
  seed(STATE_FILE, '{这不是 JSON')
  const app = await boot('corrupt')
  app.panels.board.actions.style({ sessionId: 'sess-1' }, { value: { value: 'expert' } })

  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  assert.deepEqual(raw.style.sessions, { 'sess-1': 'expert' }, '坏文件被隔离后应能正常写入')
  const quarantined = readdirSync(STATE_DIR).filter((name) => name.includes('.corrupt-'))
  assert.equal(quarantined.length, 1, '坏文件应被改名留证')
})

test('休眠空窗不算干活：20 分钟空窗后已用不该涨到 20 分钟', async () => {
  seed(join(STATE_DIR, 'collaborator-style.json'), '{"style":"default","sessions":{}}')
  const app = await boot('gap')
  // 用「接近现在」的时间：心跳判定要求「事件间隔大」且「心跳也是旧的」。
  const T0 = Date.now() - 60_000
  const log = []
  const s = sess('sess-gap', log)
  const todos = [{ content: '等待挂起（约10m）', status: 'in_progress' }]

  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos }, time: T0 })
  await sleep(320)
  // 模拟引擎被挂起 20 分钟，期间没有事件、心跳也没走
  app.fire(s, { type: 'turn/end', time: T0 + 20 * 60_000 })
  await sleep(120)

  const last = log.at(-1)
  assert.match(last[0].content, /已用 0s/, `空窗不该算成干活：${last[0].content}`)
  assert.doesNotMatch(last[0].content, /已用 2[0-9]{2}|已用 1[0-9]{3}/)
})

test('进度按预计时长加权：1 分钟的步骤完成，总进度约 10% 而不是 50%', async () => {
  seed(join(STATE_DIR, 'collaborator-style.json'), '{"style":"default","sessions":{}}')
  const app = await boot('weight')
  const T0 = Date.now() - 60_000
  const log = []
  const s = sess('sess-weight', log)

  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, {
    type: 'todo/write',
    data: { todos: [
      { content: '快的一步（约1m）', status: 'in_progress' },
      { content: '慢的一步（约9m）', status: 'pending' },
    ] },
    time: T0,
  })
  await sleep(320)
  app.fire(s, {
    type: 'todo/write',
    data: { todos: [
      { content: '快的一步（约1m）', status: 'completed' },
      { content: '慢的一步（约9m）', status: 'pending' },
    ] },
    time: T0 + 60_000,
  })
  await sleep(320)

  let data
  const cancel = app.panels.board.data({ sessionId: 'sess-weight' }, (value) => { data = value })
  if (typeof cancel === 'function') cancel()
  // 主显改成「第几步」，加权百分比仍体现在进度条数据里（1m / 10m ≈ 10%）。
  assert.match(data.caption, /第 2 \/ 2 步/, `应显示步骤位置：${data.caption}`)
  assert.ok(data.done / data.total < 0.15 && data.done / data.total > 0.05, `加权比例异常：${data.done}/${data.total}`)
})

test('旧版三份状态文件自动迁移成一份，旧文件保留', async () => {
  seed(join(STATE_DIR, 'todo-projection.json'), JSON.stringify({
    'sess-old': [{ content: '旧步骤（约2m）', status: 'in_progress' }],
  }))
  writeFileSync(join(STATE_DIR, 'todo-times.json'), JSON.stringify({
    'sess-old': { '旧步骤': { acc: 12000, pred: 120000, predLow: 120000, predHigh: 120000 } },
  }))
  writeFileSync(join(STATE_DIR, 'collaborator-style.json'), JSON.stringify({
    style: 'expert', sessions: { 'sess-old': 'simple' },
  }))

  await boot('migrate')

  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  assert.equal(raw.v, 3, '应写出新版状态文件')
  assert.deepEqual(raw.todos['sess-old'].map((t) => t.content), ['旧步骤（约2m）'])
  assert.equal(raw.times['sess-old']['旧步骤'].acc, 12000)
  assert.equal(raw.style.default, 'expert', '旧的全局风格变成新默认')
  assert.deepEqual(raw.style.sessions, { 'sess-old': 'simple' })

  const names = readdirSync(STATE_DIR)
  assert.ok(names.includes('todo-projection.json'), '旧文件不删')
  assert.ok(names.includes('todo-times.json'), '旧文件不删')
  assert.ok(names.includes('collaborator-style.json'), '旧文件不删')
})
