// 心跳判定：长工具执行期间事件循环在转、心跳在走，不能把 20 分钟当成休眠；
// 进程真的被冻结时心跳也停，才把空窗剪掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOD = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function boot(tag) {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), `dsh-collab-${tag}-`))
  const mod = await import(`${MOD}?${tag}`)
  const log = []
  const ctx = {
    handlers: {},
    on(event, cb) { this.handlers[event] = cb },
    inject(names, cb) {
      if (names.includes('agents')) cb({ agents: { list: () => [] }, on() {} })
      if (names.includes('dshGo')) cb({ dshGo: { on() {}, panel() {} } })
    },
  }
  mod.apply(ctx)
  const fire = ctx.handlers['session/event']
  const session = {
    id: `s-${tag}`,
    header: { delegationDepth: 0, origin: 'startup' },
    append: (type, data) => log.push(data.todos.map((x) => x.content)),
  }
  return { fire, session, log }
}

test('长工具期间心跳正常：20 分钟算工作，不判休眠', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  try {
    const app = await boot('longtool')
    const T0 = Date.now() - 60_000
    app.fire(app.session, { type: 'turn/start', time: T0 })
    app.fire(app.session, { type: 'todo/write', data: { todos: [{ content: '跑大任务（约20m）', status: 'in_progress' }] }, time: T0 })
    await sleep(350)

    app.fire(app.session, { type: 'tool/call', data: { callId: 'c1', name: 'bash' }, time: T0 + 60_000 })
    // 工具跑 20 分钟；事件循环没停，心跳每 30s 照走（逐次推进，别让 mock 把它当一次大跳）
    for (let i = 0; i < 40; i += 1) t.mock.timers.tick(30_000)
    app.fire(app.session, { type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'done' } }, time: T0 + 21 * 60_000 })
    await sleep(350)
    app.fire(app.session, { type: 'turn/end', time: T0 + 21 * 60_000 + 1_000 })
    await sleep(120)

    const content = app.log.at(-1)[0]
    assert.match(content, /已用 2[01]m/, `长工具不应被剪掉：${content}`)
    assert.doesNotMatch(content, /已用 对?0s/)
  } finally {
    t.mock.timers.reset()
  }
})

test('进程被冻结：心跳停摆 20 分钟，空窗不算工作', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  try {
    const app = await boot('freeze')
    const T0 = Date.now()
    app.fire(app.session, { type: 'turn/start', time: T0 })
    app.fire(app.session, { type: 'todo/write', data: { todos: [{ content: '等待挂起（约10m）', status: 'in_progress' }] }, time: T0 })
    await sleep(350)

    // 冻结 20 分钟：时间前进，但心跳定时器不执行
    t.mock.timers.setTime(T0 + 20 * 60_000)
    app.fire(app.session, { type: 'turn/end', time: T0 + 20 * 60_000 })
    await sleep(120)

    const content = app.log.at(-1)[0]
    assert.match(content, /已用 0s/, `冻结期间不应计入：${content}`)
  } finally {
    t.mock.timers.reset()
  }
})
