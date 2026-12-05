// P0 修复的回归测试：
// 1) 等待时间只扣一次（WAIT_TOOLS 不再二次 exclude）
// 2) 结果文本里的 cancelled / timed out 不再误扣真实执行时间
// 3) 标题里的裸数字不再被当成预估（只认括号或「约/预计/耗时/等待」前缀）
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExplicitRange, stripDeclaredDuration, isResultWaitMarker, applyToolResult } from '../lib/index.js'
import { BusyClock } from '../lib/busy.js'

test('等待只扣一次：工作100s + 等300s + 工作50s = 150s', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  clock.markIdle(100000) // tool/call ask_user_question → 冻结 100s
  // tool/result：只恢复计时，不再 exclude
  applyToolResult(clock, { name: 'ask_user_question', at: 100000 }, { content: '用户选择：A' }, 400000)
  assert.equal(clock.elapsed(0, 450000), 150000)
})

test('结果里的 cancelled / timed out 不扣真实执行时间', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  applyToolResult(clock, { name: 'bash', at: 30000 }, { content: 'log: command timed out after 180s\n超时 取消' }, 210000)
  assert.equal(clock.elapsed(0, 210000), 210000)
})

test('名单外的工具真在等授权：仍回扣这一段', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  applyToolResult(clock, { name: 'other_tool', at: 30000 }, { content: '需要用户授权后继续' }, 130000)
  assert.equal(clock.elapsed(0, 130000), 30000)
})

test('等待标记只认开头的明确说法', () => {
  assert.equal(isResultWaitMarker('authorization_required'), true)
  assert.equal(isResultWaitMarker('authorization denied'), true)
  assert.equal(isResultWaitMarker('等待用户授权：确认删除'), true)
  assert.equal(isResultWaitMarker('需要你确认授权'), true)
  assert.equal(isResultWaitMarker('Command output: timed out after 180s'), false)
  assert.equal(isResultWaitMarker('退出码 1，日志含「超时」'), false)
  assert.equal(isResultWaitMarker('操作已取消'), true)
})

test('标题里的裸数字不再当预估，也不从标题删掉', () => {
  for (const text of ['生成5秒视频', '3分类文本整理', '512张图片批量导出']) {
    assert.equal(parseExplicitRange(text), undefined, text)
    assert.equal(stripDeclaredDuration(text), text, text)
  }
})

test('明确前缀或括号仍然算预估', () => {
  assert.deepEqual(parseExplicitRange('等待60s'), { low: 60000, high: 60000 })
  assert.equal(stripDeclaredDuration('等待60s'), '等待')
  assert.deepEqual(parseExplicitRange('耗时约2分钟'), { low: 120000, high: 120000 })
  assert.deepEqual(parseExplicitRange('查资料（约3m）'), { low: 180000, high: 180000 })
  // 括号优先于前面的裸时长
  assert.deepEqual(parseExplicitRange('等 20s 后（约2m）'), { low: 120000, high: 120000 })
})
