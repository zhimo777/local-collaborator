// 忙时时钟：exclude 必须只切「已计入的忙时」，不能和空闲段重叠重复扣。
// 以前用 holes 先记后减，会扣到本来就没计入的空闲段，实测少算一半。
import test from 'node:test'
import assert from 'node:assert/strict'
import { BusyClock } from '../lib/busy.js'

test('exclude 切掉空闲段时，不会把后面的工作量一起扣掉', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  clock.markIdle(100_000) // 工作 0–100s
  clock.markBusy(200_000) // 工作 200–300s
  // 事后标记 0–150s 在等用户：其中 100–150s 本来就没计入
  clock.exclude(0, 150_000)
  assert.equal(clock.elapsed(0, 300_000), 100_000)
})

test('exclude 切当前打开的忙时段：之前那段仍算工作，之后从 to 重新开始', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  clock.exclude(30_000, 130_000)
  assert.equal(clock.elapsed(0, 130_000), 30_000)
  clock.markIdle(140_000)
  assert.equal(clock.elapsed(0, 140_000), 40_000)
})

test('同一段 exclude 两次不会重复扣', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  clock.markIdle(100_000)
  clock.markBusy(200_000)
  clock.exclude(0, 50_000)
  clock.exclude(0, 50_000)
  assert.equal(clock.elapsed(0, 300_000), 150_000)
})

test('名单外工具真的在等授权：只扣工具调用那一段', () => {
  const clock = new BusyClock()
  clock.markBusy(0)
  clock.exclude(30_000, 130_000)
  assert.equal(clock.elapsed(0, 130_000), 30_000)
})
