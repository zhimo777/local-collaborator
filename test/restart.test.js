// 重启恢复测试：重启后「已用」不能归零，完成百分比也要对得上。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const DSH = mkdtempSync(join(tmpdir(), 'dsh-collab-restart-'))

async function boot(tag) {
  process.env.DSH_HOME = DSH
  const mod = await import(`${MOD}?${tag}`)
  const ctx = { handlers: {}, on(e, cb) { this.handlers[e] = cb }, inject() {} }
  mod.apply(ctx)
  return ctx.handlers['session/event']
}

function sess(id, appends) {
  return { id, header: { delegationDepth: 0, origin: 'startup' }, append: (t, d) => appends.push(d.todos.map((x) => x.content)) }
}

test('重启后已用时间从落盘区间恢复，不归零', async () => {
  const T0 = Date.now() - 120_000
  const todos = [
    { content: '甲（约2m）', status: 'in_progress' },
    { content: '乙（约2m）', status: 'pending' },
  ]

  // ---- 第一次运行 ----
  const fire1 = await boot('run1')
  const ap1 = []
  const s1 = sess('s-restart', ap1)
  fire1(s1, { type: 'turn/start', time: T0 })
  fire1(s1, { type: 'todo/write', data: { todos }, time: T0 })
  await sleep(300)
  const done = [
    { content: '甲（约2m）', status: 'completed' },
    { content: '乙（约2m）', status: 'completed' },
  ]
  fire1(s1, { type: 'todo/write', data: { todos: done }, time: T0 + 45_000 })
  await sleep(300)
  fire1(s1, { type: 'turn/end', time: T0 + 46_000 })
  await sleep(300)
  const before = ap1.at(-1).find((c) => c.includes('甲'))
  assert.match(before, /已用 4[0-9]s/, `重启前应有读数：${before}`)

  // ---- 模拟重启：换一份模块实例，从磁盘恢复 ----
  const fire2 = await boot('run2')
  const ap2 = []
  const s2 = sess('s-restart', ap2)
  fire2(s2, { type: 'turn/start', time: Date.now() })
  fire2(s2, { type: 'todo/write', data: { todos: done }, time: Date.now() })
  await sleep(400)
  const after = ap2.at(-1).find((c) => c.includes('甲'))
  assert.match(after, /已用 4[0-9]s/, `重启后不应归零：${after}`)
  assert.doesNotMatch(after, /已用 0s/)
})

test('还没做完的步骤，重启后也保留之前的累计用时', async () => {
  const T0 = Date.now() - 200_000
  const todos = [
    { content: '甲（约2m）', status: 'completed' },
    { content: '乙（约2m）', status: 'in_progress' },
  ]

  const fire1 = await boot('run-in1')
  const ap1 = []
  const s1 = sess('s-acc', ap1)
  fire1(s1, { type: 'turn/start', time: T0 })
  fire1(s1, { type: 'todo/write', data: { todos }, time: T0 })
  await sleep(300)
  fire1(s1, { type: 'turn/end', time: T0 + 30_000 })
  await sleep(300)
  const before = ap1.at(-1).find((c) => c.includes('乙'))
  assert.match(before, /已用 30s/, `重启前进行中的步骤应有读数：${before}`)

  const fire2 = await boot('run-in2')
  const ap2 = []
  const s2 = sess('s-acc', ap2)
  fire2(s2, { type: 'turn/start', time: Date.now() })
  fire2(s2, { type: 'todo/write', data: { todos }, time: Date.now() })
  await sleep(400)
  const after = ap2.at(-1).find((c) => c.includes('乙'))
  assert.match(after, /已用 30s/, `重启后累计值应保留：${after}`)
})
