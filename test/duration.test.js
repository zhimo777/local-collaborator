// 标题时长解析：一个标题里出现多个时长时，预估只认括号里的那一个。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExplicitRange, stripDeclaredDuration } from '../lib/index.js'

test('两个时长：预估取括号里的，正文的等待时长保留', () => {
  const dual = '成员执行：环境预检 → 等 20s → 产出校验结果（约2m）'
  assert.deepEqual(parseExplicitRange(dual), { low: 120000, high: 120000 })
  assert.equal(stripDeclaredDuration(dual), '成员执行：环境预检 → 等 20s → 产出校验结果')
})

test('单时长行为保持原样', () => {
  assert.deepEqual(parseExplicitRange('查资料（约3m）'), { low: 180000, high: 180000 })
  assert.equal(stripDeclaredDuration('查资料（约3m）'), '查资料')
  assert.deepEqual(parseExplicitRange('等待到点（60s）'), { low: 60000, high: 60000 })
  assert.equal(stripDeclaredDuration('等待到点（60s）'), '等待到点')
  assert.deepEqual(parseExplicitRange('等待60s'), { low: 60000, high: 60000 })
  assert.equal(stripDeclaredDuration('等待60s'), '等待')
})

test('区间与浮点单位', () => {
  assert.deepEqual(parseExplicitRange('写稿（约 3–5 分钟）'), { low: 180000, high: 300000 })
  assert.equal(stripDeclaredDuration('写稿（约 3–5 分钟）'), '写稿')
  assert.deepEqual(parseExplicitRange('跑批（约 1.5h）'), { low: 5400000, high: 5400000 })
  assert.equal(stripDeclaredDuration('跑批（约 1.5h）'), '跑批')
})

test('末尾括号优先于前面的裸时长', () => {
  const text = '等 20s 后（约2m）'
  assert.deepEqual(parseExplicitRange(text), { low: 120000, high: 120000 })
  assert.equal(stripDeclaredDuration(text), '等 20s 后')
})

test('没有时长：不预估、不改标题', () => {
  assert.equal(parseExplicitRange('独立复算校验并收尾'), undefined)
  assert.equal(stripDeclaredDuration('独立复算校验并收尾'), '独立复算校验并收尾')
})
