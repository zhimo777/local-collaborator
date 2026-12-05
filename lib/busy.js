// lib/busy.js —— 忙时时钟
// 只累计 Agent 真正在干活的时段（回合开始 → 回合结束），等待用户 / 空闲的时间不算。
// 「已用时间」= 步骤开始以来，与这些工作时段的实际重叠时长，所以空闲时它会停住不动。

// 单个回合最多算 6 小时：万一漏掉了回合结束事件，也不会把后面整段空闲都算进去。
const MAX_SPAN_MS = 6 * 60 * 60 * 1000
const MAX_SPANS = 500

function overlap(fromA, toA, fromB, toB) {
  const from = Math.max(fromA, fromB)
  const to = Math.min(toA, toB)
  return to > from ? to - from : 0
}

export class BusyClock {
  constructor() {
    this.open = null // 正在工作的时段起点；null 表示空闲
    this.spans = [] // 已经结束的工作时段，互不相交
  }

  // 回合开始：时钟开始走。重复调用不重置起点。
  markBusy(at) {
    if (this.open === null) this.open = at
  }

  // 回合结束 / 等待用户：暂停，把这一段封存起来。
  markIdle(at) {
    if (this.open === null) return
    const from = this.open
    this.open = null
    const to = Math.min(at, from + MAX_SPAN_MS)
    if (to > from) this.addSpan({ from, to })
  }

  isBusy() {
    return this.open !== null
  }

  addSpan(span) {
    if (!Number.isFinite(span.from) || !Number.isFinite(span.to) || span.to <= span.from) return
    this.spans.push(span)
    if (this.spans.length > MAX_SPANS) this.spans.splice(0, this.spans.length - MAX_SPANS)
  }

  // 事后发现某段其实是在等用户（比如等授权确认 / 结果里写明等授权）：
  // 把这段直接从已记录的忙时里切掉，而不是先记「洞」再在 elapsed 里减。
  // 先记洞再减会和已经封存的忙时段重叠，导致同一段等待被扣两次（实测会少算一半）。
  // 切分后 spans 仍然互不相交，elapsed 只做简单求和。
  exclude(from, to) {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return
    const kept = []
    for (const span of this.spans) {
      if (span.to <= from || span.from >= to) {
        kept.push(span)
        continue
      }
      if (span.from < from) kept.push({ from: span.from, to: from })
      if (span.to > to) kept.push({ from: to, to: span.to })
    }
    this.spans = kept
    if (this.open === null || to <= this.open) return
    // 切到当前打开的忙碌段：open 之前那段仍算工作；之后从 to 重新开始。
    if (from > this.open) kept.push({ from: this.open, to: from })
    this.open = to
    if (this.spans.length > MAX_SPANS) this.spans.splice(0, this.spans.length - MAX_SPANS)
  }

  // [from, to] 这段时间里真正工作了多少毫秒；to 省略 = 到现在。
  elapsed(from, to = Date.now()) {
    if (!Number.isFinite(from)) return 0
    const end = Math.max(from, to)
    let total = 0
    for (const span of this.spans) total += overlap(span.from, span.to, from, end)
    if (this.open !== null) total += overlap(this.open, Math.min(end, this.open + MAX_SPAN_MS), from, end)
    return Math.max(0, total)
  }
}
