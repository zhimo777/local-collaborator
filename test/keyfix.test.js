// v1.0.19 回归：投影回读把正文裸时长再剥一遍，导致同一步两个计时键、面板已用显示 0s。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeStrayTimes, todoLabel } from '../lib/index.js'

test('投影回读不再剥正文裸时长，键与原文一致', () => {
  const raw = '真实等待 40 秒，验证耗时计时（约1m）'
  const projected = '真实等待 40 秒，验证耗时计时〔已用 6s/预计 1m〕'
  assert.equal(todoLabel(raw), '真实等待 40 秒，验证耗时计时')
  assert.equal(todoLabel(projected), todoLabel(raw))
})

test('普通标题的原文键与投影回读键一致', () => {
  assert.equal(todoLabel('查资料（约3m）'), '查资料')
  assert.equal(todoLabel('查资料〔已用 5s/预计 3m〕'), '查资料')
  assert.equal(todoLabel('等待到点（60s）'), '等待到点')
  assert.equal(todoLabel('等待到点〔已用 10s/预计 1m〕'), '等待到点')
})

test('旧错位键并回规范键，取累计更大的那份', () => {
  const todos = [
    { content: '真实等待 40 秒，验证耗时计时（约1m）', status: 'completed' },
    { content: '记录插件状态基线（约1m）', status: 'completed' },
  ]
  const times = new Map([
    ['真实等待 40 秒，验证耗时计时', { acc: 6098, pred: 60000 }],
    ['真实等待，验证耗时计时', { acc: 27687, pred: 60000 }],
    ['记录插件状态基线', { acc: 6071, pred: 60000 }],
  ])
  assert.equal(mergeStrayTimes(times, todos), true)
  assert.equal(times.has('真实等待，验证耗时计时'), false)
  assert.equal(times.get('真实等待 40 秒，验证耗时计时').acc, 27687)
  assert.equal(times.get('记录插件状态基线').acc, 6071)
})

test('规范键还没记录时直接搬过去', () => {
  const todos = [{ content: '再等 25 秒，验证预计与已用投影（约1m）', status: 'completed' }]
  const times = new Map([['再等，验证预计与已用投影', { acc: 32391, pred: 60000 }]])
  assert.equal(mergeStrayTimes(times, todos), true)
  assert.equal(times.get('再等 25 秒，验证预计与已用投影').acc, 32391)
  assert.equal(times.has('再等，验证预计与已用投影'), false)
})

test('匹配到多条规范键时不合并，避免并错步', () => {
  const todos = [
    { content: 'A 等待 5 秒 收尾（约1m）', status: 'pending' },
    { content: 'A 等待 6 秒 收尾（约1m）', status: 'pending' },
  ]
  const times = new Map([['A 等待 收尾', { acc: 1000 }]])
  assert.equal(mergeStrayTimes(times, todos), false)
  assert.equal(times.get('A 等待 收尾').acc, 1000)
})
