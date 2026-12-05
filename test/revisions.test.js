// 回归测试：步骤标题被改写 / 跳过「进行中」直接完成时，已用时间不能变成「—」；
// 另外提示词与计时只对 Lead 会话生效，子 Agent 会话不受影响。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 计时会落盘，测试要把它写到临时目录，别污染真实状态文件。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-collaborator-test-'))
const { apply } = await import('../lib/index.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function boot() {
  const created = []
  const sectioned = []
  const ctx = {
    handlers: {},
    on(ev, cb) { this.handlers[ev] = cb },
    inject(deps, cb) {
      if (deps.includes('agents')) cb({ agents: { list: () => [] }, on: (ev, fn) => created.push(fn) })
    },
  }
  apply(ctx)
  const mkPrompt = (tag) => ({
    section: (cfg) => sectioned.push({ tag, kind: 'section', name: cfg.name }),
    context: (cfg) => sectioned.push({ tag, kind: 'context', name: cfg.name }),
  })
  for (const fn of created) {
    fn({ agent: { session: { header: { delegationDepth: 0, origin: 'startup' } }, ctx: { systemPrompt: mkPrompt('lead') } } })
    fn({ agent: { session: { header: { delegationDepth: 1, origin: 'subagent' } }, ctx: { systemPrompt: mkPrompt('sub') } } })
  }
  return { ctx, onEvent: ctx.handlers['session/event'], sectioned }
}

function mkSession(id, header, appends) {
  return { id, header, append: (type, data) => appends.push({ sid: id, content: data.todos.map((t) => t.content) }) }
}

test('提示词只注入 Lead 会话', () => {
  const { sectioned } = boot()
  assert.equal(sectioned.filter((s) => s.tag === 'lead').length, 2)
  assert.equal(sectioned.filter((s) => s.tag === 'sub').length, 0)
})

test('标题改名后继承已用时间，不出现「—」', async () => {
  const { onEvent } = boot()
  const appends = []
  const lead = mkSession('s1', { delegationDepth: 0, origin: 'startup' }, appends)
  const T0 = Date.now() - 120_000
  const fire = (type, data, time) => onEvent(lead, { type, data, time })

  fire('turn/start', undefined, T0)
  fire('todo/write', { todos: [
    { content: '确认仓库并克隆到本地（约2m）', status: 'in_progress' },
    { content: '把全书转成手机可读的单文件（约6m）', status: 'pending' },
    { content: '放到手机并验证能打开（约2m）', status: 'pending' },
  ] }, T0)
  await sleep(400)

  // 模型重列待办：标题换说法，且第二步跳过了「进行中」
  fire('todo/write', { todos: [
    { content: '确认仓库并下载全集（约2m）', status: 'completed' },
    { content: '生成离线单文件 HTML + EPUB（约6m）', status: 'completed' },
    { content: '拷到 /sdcard/Download/DSH-Go/ 并验证渲染（约3m）', status: 'in_progress' },
  ] }, T0 + 60_000)
  await sleep(400)

  const last = appends.at(-1).content
  assert.equal(last.filter((c) => c.includes('已用 —')).length, 0, `不应出现「—」：${last.join(' | ')}`)
  assert.match(last[0], /已用 1m/)
  assert.match(last[2], /已用 /)
})

test('子 Agent 会话不被接管', async () => {
  const { onEvent } = boot()
  const appends = []
  const sub = mkSession('s2', { delegationDepth: 1, origin: 'subagent' }, appends)
  const T0 = Date.now() - 10_000
  onEvent(sub, { type: 'turn/start', data: undefined, time: T0 })
  onEvent(sub, { type: 'todo/write', data: { todos: [{ content: 'x（约1m）', status: 'in_progress' }] }, time: T0 })
  await sleep(400)
  assert.equal(appends.length, 0)
})

test('跳过「进行中」直接完成：不重复计时，也绝不写「—」', async () => {
  const { onEvent } = boot()
  const appends = []
  const lead = mkSession('s3', { delegationDepth: 0, origin: 'startup' }, appends)
  const T0 = Date.now() - 60_000
  const fire = (type, data, time) => onEvent(lead, { type, data, time })

  fire('turn/start', undefined, T0)
  fire('todo/write', { todos: [
    { content: '甲（约2m）', status: 'pending' },
    { content: '乙（约3m）', status: 'pending' },
  ] }, T0)
  await sleep(350)
  fire('todo/write', { todos: [
    { content: '甲（约2m）', status: 'completed' },
    { content: '乙（约3m）', status: 'completed' },
  ] }, T0 + 30_000)
  await sleep(350)

  const last = appends.at(-1).content
  assert.equal(last.filter((c) => c.includes('已用 —')).length, 0, `不应出现「—」：${last.join(' | ')}`)
  // 同一段忙时只算一次：后完成的那步得 0s，而不是把前一步的时间再算一遍
  assert.match(last[0], /已用 30s/)
  assert.match(last[1], /已用 0s/)
})

test('改名时预计时长不会丢成「—」', async () => {
  const { onEvent } = boot()
  const appends = []
  const lead = mkSession('s4', { delegationDepth: 0, origin: 'startup' }, appends)
  const T0 = Date.now() - 60_000
  const fire = (type, data, time) => onEvent(lead, { type, data, time })

  fire('turn/start', undefined, T0)
  fire('todo/write', { todos: [
    { content: '第一步（约2m）', status: 'in_progress' },
    { content: '第二步（约5m）', status: 'pending' },
  ] }, T0)
  await sleep(350)
  fire('todo/write', { todos: [
    { content: '第一步改说法', status: 'completed' },
    { content: '第二步改说法', status: 'completed' },
  ] }, T0 + 40_000)
  await sleep(350)

  const last = appends.at(-1).content
  assert.match(last[1], /预计 5m/, `预计应继承旧值：${last[1]}`)
})

test('同一会话重跑同名步骤：新一轮从 0 开始，不继承上一轮用时', async () => {
  const { onEvent } = boot()
  const appends = []
  const lead = mkSession('s-round', { delegationDepth: 0, origin: 'startup' }, appends)
  const T0 = Date.now() - 120_000
  const fire = (type, data, time) => onEvent(lead, { type, data, time })
  const step = (status, content = '同一件事（约2m）') => [{ content, status }]

  fire('turn/start', undefined, T0)
  fire('todo/write', { todos: step('in_progress') }, T0)
  await sleep(300)
  fire('todo/write', { todos: step('completed') }, T0 + 30_000)
  await sleep(300)
  const first = appends.at(-1).content[0]
  assert.match(first, /已用 30s/, `第一轮应是 30s：${first}`)

  // 第二轮：同样的标题、同样的步骤重新开始
  fire('todo/write', { todos: step('in_progress') }, T0 + 60_000)
  await sleep(300)
  const second = appends.at(-1).content[0]
  assert.match(second, /已用 0s/, `第二轮应从 0 开始：${second}`)
})
