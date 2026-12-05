// 解释风格按对话独立：A 会话切风格不影响 B 会话；重启后各自保留。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const DSH = mkdtempSync(join(tmpdir(), 'dsh-collab-style-'))
const STATE_DIR = join(DSH, 'dsh-go', 'state')
const STATE_FILE = join(STATE_DIR, 'collaborator-state.json')

function clearState() {
  mkdirSync(STATE_DIR, { recursive: true })
  for (const name of ['collaborator-state.json', 'collaborator-style.json', 'todo-projection.json', 'todo-times.json']) {
    try { unlinkSync(join(STATE_DIR, name)) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  }
}

// 写入旧版风格文件（顺带验证迁移）；先清掉状态文件，保证每个测试从干净状态开始。
function seed(value) {
  clearState()
  writeFileSync(join(STATE_DIR, 'collaborator-style.json'), JSON.stringify(value))
}

// 启动一个隔离的插件实例：返回面板、提示词快照函数，以及当前会话用到的样式。
async function boot(tag) {
  process.env.DSH_HOME = DSH
  const mod = await import(`${MOD}?${tag}`)
  const panels = {}
  const ctx = {
    handlers: {},
    injected: {},
    on(event, cb) { this.handlers[event] = cb },
    inject(names, cb) { this.injected[names.join(',')] = cb },
  }
  mod.apply(ctx)

  // 系统提示词：拿 agent/created 的注册回调，便于给假 agent 装快照。
  let onCreated
  const agentsCb = ctx.injected['agents']
  if (agentsCb !== undefined) {
    agentsCb({ agents: { list: () => [] }, on(event, cb) { if (event === 'agent/created') onCreated = cb } })
  }
  ctx.injected['dshGo']({ dshGo: { on() {}, panel(id, def) { panels[id] = def } } })

  function styleSnapshot(sid) {
    let text
    const prompt = { section() {}, context(entry) { text = entry.text } }
    onCreated({ agent: { session: { id: sid, header: { delegationDepth: 0, origin: 'startup' } }, ctx: { systemPrompt: prompt } } })
    return text({ agent: { session: { id: sid } } })
  }

  function panelStyle(sid) {
    let data
    const cancel = panels.board.data({ sessionId: sid }, (value) => { data = value })
    if (typeof cancel === 'function') cancel()
    return data.style
  }

  return { panels, panelStyle, styleSnapshot, setStyle: (sid, value) => panels.board.actions.style({ sessionId: sid }, { value: { value } }) }
}

test('一个对话切风格，不影响另一个对话', async () => {
  seed({ style: 'simple' })
  const app = await boot('a')
  assert.equal(app.panelStyle('sess-A'), 'simple')
  assert.equal(app.panelStyle('sess-B'), 'simple')

  app.setStyle('sess-A', 'expert')

  assert.equal(app.panelStyle('sess-A'), 'expert', 'A 应变成专业精准')
  assert.equal(app.panelStyle('sess-B'), 'simple', 'B 不应被 A 影响')
})

test('重启后每个对话各自保留自己的风格', async () => {
  seed({ style: 'simple' })
  const first = await boot('r1')
  first.setStyle('sess-A', 'expert')
  first.setStyle('sess-B', 'simple')

  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  assert.equal(raw.v, 3, '迁移后应是新版状态文件')
  assert.equal(raw.style.default, 'simple', '旧的全局值保留为默认回落')
  assert.deepEqual(raw.style.sessions, { 'sess-A': 'expert', 'sess-B': 'simple' })

  const second = await boot('r2')
  assert.equal(second.panelStyle('sess-A'), 'expert')
  assert.equal(second.panelStyle('sess-B'), 'simple')
  assert.equal(second.panelStyle('sess-C'), 'simple', '没设过的对话回落到默认')
})

test('提示词快照只注入本对话的风格，没设过的不注入', async () => {
  seed({ style: 'default', sessions: { 'sess-X': 'expert' } })
  const app = await boot('snap')
  assert.match(app.styleSnapshot('sess-X'), /专业精准/)
  assert.equal(app.styleSnapshot('sess-Y'), '', '没设风格的对话不注入')
})

test('没有会话上下文的面板不能改全局默认风格', async () => {
  seed({ style: 'default', sessions: {} })
  const app = await boot('nosid')
  const result = app.panels.board.actions.style({}, { value: { value: 'simple' } })
  assert.match(result.toast, /请在对话里打开面板/, '应提示去对话里切换')
  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  assert.equal(raw.style.default, 'default', '全局默认不该被改成简单')
  assert.deepEqual(raw.style.sessions, {}, '也不该写出任何会话条目')
})
