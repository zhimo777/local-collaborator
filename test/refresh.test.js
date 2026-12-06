// 新版本两处回归：1) 进行中步骤的「已用」要周期性刷新；2) 计时键换算法时旧数据要迁移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const DSH = mkdtempSync(join(tmpdir(), 'dsh-collab-refresh-'))
const STATE_DIR = join(DSH, 'dsh-go', 'state')
const STATE_FILE = join(STATE_DIR, 'collaborator-state.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function clearState() {
  mkdirSync(STATE_DIR, { recursive: true })
  for (const name of ['collaborator-state.json', 'collaborator-style.json', 'todo-projection.json', 'todo-times.json']) {
    try { unlinkSync(join(STATE_DIR, name)) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  }
}

async function boot(tag, env = {}) {
  process.env.DSH_HOME = DSH
  Object.assign(process.env, env)
  const mod = await import(`${MOD}?${tag}`)
  const ctx = {
    handlers: {},
    on(event, cb) { this.handlers[event] = cb },
    inject() {},
    effect() {},
  }
  mod.apply(ctx)
  return { fire: ctx.handlers['session/event'] }
}

function sess(id, log) {
  return { id, header: { delegationDepth: 0, origin: 'startup' }, append: (type, data) => log.push(data.todos) }
}

test('进行中步骤的已用会周期性写回，不再停在旧读数', async () => {
  clearState()
  const app = await boot('refresh', { DSH_COLLABORATOR_REFRESH_MS: '150' })
  const T0 = Date.now() - 3000
  const log = []
  const s = sess('sess-refresh', log)

  app.fire(s, { type: 'turn/start', time: T0 })
  app.fire(s, { type: 'todo/write', data: { todos: [{ content: '长步骤（约10m）', status: 'in_progress' }] }, time: T0 })
  await sleep(400) // 先让初始的防抖写回落下来
  const before = log.length
  await sleep(500) // 这段里只可能是周期刷新写回

  assert.ok(log.length > before, `周期刷新没有写回：${before} -> ${log.length}`)
  const last = log.at(-1)[0].content
  assert.match(last, /已用 [1-9]/, `已用应是真实读数，不是 0：${last}`)
})

test('计时键从旧算法（带估时时长）迁移到新算法，累计毫秒不丢', async () => {
  clearState()
  // 模拟 1.0.15 的准状态文件：键里还带着「（约2m）」
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify({
    v: 3,
    todos: {},
    times: { 'sess-old': { '写稿（约2m）': { acc: 45000, pred: 120000, predLow: 120000, predHigh: 120000 } } },
    style: { default: 'default', sessions: {} },
  }))

  await boot('keymig')

  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  const rows = raw.times['sess-old']
  assert.equal(rows['写稿'].acc, 45000, `新键应继承旧累计：${JSON.stringify(rows)}`)
  assert.equal(rows['写稿（约2m）'], undefined, '旧键应被迁走')
})

test('从旧三文件迁移时，键也一起迁移', async () => {
  clearState()
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(join(STATE_DIR, 'todo-times.json'), JSON.stringify({
    'sess-legacy': { '查资料（约3m）': { acc: 30000, pred: 180000 } },
  }))
  writeFileSync(join(STATE_DIR, 'todo-projection.json'), JSON.stringify({
    'sess-legacy': [{ content: '查资料（约3m）', status: 'completed' }],
  }))

  await boot('keymig-legacy')

  const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  assert.equal(raw.times['sess-legacy']['查资料'].acc, 30000)
})

test('长步骤中途重启：最多丢一个刷新周期，不会整段归零', async () => {
  clearState()
  const T0 = Date.now() - 3000
  const first = await boot('midturn-1', { DSH_COLLABORATOR_REFRESH_MS: '150' })
  const log1 = []
  const s1 = sess('sess-mid', log1)
  first.fire(s1, { type: 'turn/start', time: T0 })
  first.fire(s1, { type: 'todo/write', data: { todos: [{ content: '长步骤（约10m）', status: 'in_progress' }] }, time: T0 })
  await sleep(500) // 这期间周期刷新会落盘

  // 模拟重启：同一份状态文件，新模块实例
  const second = await boot('midturn-2', { DSH_COLLABORATOR_REFRESH_MS: '150' })
  const log2 = []
  const s2 = sess('sess-mid', log2)
  second.fire(s2, { type: 'turn/start', time: Date.now() })
  second.fire(s2, { type: 'todo/write', data: { todos: [{ content: '长步骤（约10m）', status: 'in_progress' }] }, time: Date.now() })
  await sleep(200) // turn/start 的补写有 80ms 延迟

  const last = log2.at(-1)[0].content
  const match = last.match(/已用 (\d+)s/)
  assert.ok(match, `重启后应恢复累计读数：${last}`)
  assert.ok(Number(match[1]) >= 1, `重启后不该归零：${last}`)
})
