// lib/index.js —— 协作者（投影待办）：把每步的已用/预计写回 todo 标题，供 App 任务浮窗显示。
import {
  readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync, unlinkSync,
  openSync, fsyncSync, closeSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { BusyClock } from './busy.js'

// DSH 的 todos 投影在每个回合开始时清空（turn/start → null），所以任务条会随新回合消失。
// 这里把上一份未完成的待办缓存下来（也会落盘，重启后还在），新回合开始时补写回去。
//
// 三块状态（待办缓存 / 每步计时 / 解释风格）合并成一份文件、一次原子写落盘：
// 不会再出现「计时写成功了、待办没写成功」这种半截状态。
// 旧版本的三份文件（todo-projection / todo-times / collaborator-style）首次启动时自动迁移，旧文件保留不删。
const STATE_DIR = join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'dsh-go', 'state')
const STATE_FILE = join(STATE_DIR, 'collaborator-state.json')
const STATE_VERSION = 3
const LEGACY_FILES = {
  todos: join(STATE_DIR, 'todo-projection.json'),
  times: join(STATE_DIR, 'todo-times.json'),
  style: join(STATE_DIR, 'collaborator-style.json'),
}
// 事件空窗超过这个时长，就当成引擎被休眠 / 挂起过：空窗不算干活，面板提示「疑似挂起」。
const SUSPEND_GAP_MS = 10 * 60 * 1000
// 心跳：每 30s 更新一次 lastBeat。长工具执行期间事件循环仍在转，心跳会照常走；
// 只有进程被冻结 / 设备休眠时心跳才会停。所以「事件空窗大」且「心跳也停了」才判休眠，
// 光看事件间隔会把跑 20 分钟的工具当成休眠（实测会把 20m 剪成 1m）。
const HEARTBEAT_MS = 30 * 1000
let lastBeat = Date.now()
// 心跳自己发现「上一次间隔远超 30s」时，把冻结前的心跳时刻留在这里：
// 进程恢复后，定时器可能比挂起期间积压的事件先跑，单看 lastBeat 会以为进程一直活着。
let staleBeatAt = 0
// 被判定为疑似挂起的会话：只用来在面板上加一句提示，不参与计时。
const suspended = new Set()
const STYLE_LABELS = { simple: '通俗易懂', standard: '标准', expert: '专业精准' }
// 风格快照里各带一句定义：技能没被加载时，模型也知道这一档具体该怎么说话。
const STYLE_BRIEF = {
  simple: '短句，先说结论再讲怎么做；术语顺带解释，多用日常类比；风险后果直白说，不堆术语。',
  standard: '正常表达，结论 + 关键理由；术语按需解释；该给步骤就给步骤，长度适中。',
  expert: '直接用术语和数字；给边界、前提、代价与依据；少寒暄、少比喻，结论与依据分开。',
}

// 出错不再完全静默：默认不输出；设 DSH_COLLABORATOR_DEBUG=1 后写到 stderr，便于排查。
const DEBUG = process.env.DSH_COLLABORATOR_DEBUG === '1'
function debug(where, err) {
  if (!DEBUG) return
  try {
    console.debug(`[local-collaborator] ${where}:`, err?.stack ?? err?.message ?? err)
  } catch (err) { debug('caught', err) }
}

// 这些工具一调用就进入「等用户」，Agent 没在干活，忙时时钟要冻结。
// 除了询问卡，还包括会停下来等授权/确认的：定时任务授权、插件管理、交接给用户。
const WAIT_TOOLS = new Set([
  'ask_user_question',
  'schedule_create',
  'schedule_edit',
  'plugin_manager',
  'handoff',
  'mcp__phone__handoff',
])
// 名单外的工具只有在结果开头就明确写着「等授权 / 等用户」时才回扣这一段。
// 不再匹配 cancelled / timed out：命令行日志、代码、搜索结果里都可能有这些词，
// 一旦命中会把整段真实执行时间扣掉（实测一条跑 210s 的命令只剩 30s）。
const WAIT_RESULT = /^[\s{\["']*(?:authorization[_ ]required|authorization denied|waiting (?:for|on) (?:user|approval)|需要.{0,6}(?:授权|确认)|等待.{0,6}(?:授权|确认)|用户(?:已)?(?:取消|拒绝)|操作(?:已|被)?(?:取消|中止))/i

// 每步的预计耗时写在待办内容后面（App 的任务浮窗只显示内容+状态，没有别的字段可用）。
// 后缀统一成一种格式：〔已用 12s / 预计 30s〕，未开始的步骤已用记 0s，没有预估写「—」。
// 只要末尾〔〕里全是时间字符，就当成是插件加的后缀，反复剥到干净为止。
const SUFFIX = /〔[已用预计0-9smh/≈\s·–—超]+〕$/
const LEGACY_SUFFIX = /（[已预计0-9smh/≈\s·–]*(?:已|预计)[已预计0-9smh/≈\s·–]*）$/

// 待办缓存、计时、风格现在都在同一份状态文件里，加载统一走 loadPersisted()（见文件末尾的调用）。

// 按最近一次活动排序：Map 的插入顺序不是 LRU，长期会话不能被新会话挤掉。
function recentEntries(map) {
  return [...map].sort((a, b) => (lastEvents.get(b[0]) ?? 0) - (lastEvents.get(a[0]) ?? 0))
}

// 统一落盘：目录 0700、文件 0600，内容别再裸奔。
// 先写同目录临时文件再 rename：rename 在同一文件系统里是原子的，
// 写一半崩掉也只会留下临时文件，正式文件要么是旧的、要么是新的，不会是半截 JSON。
function saveJson(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    // 先落盘再 rename：没有 fsync 时，掉电可能只留下目录项、文件内容还是空的。
    // 文件 fsync 一定做；目录 fsync 在部分文件系统（含 proot 环境）不支持，失败就忽略。
    const fd = openSync(tmp, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, file)
    try {
      const dfd = openSync(dirname(file), 'r')
      try { fsyncSync(dfd) } finally { closeSync(dfd) }
    } catch (err) { debug('saveJson-dir-fsync', err) }
  } catch (err) {
    debug('saveJson', err)
    try { unlinkSync(tmp) } catch (err2) { debug('saveJson-cleanup', err2) }
  }
}

// 统一读入口：文件不存在当空；JSON 坏了先挪成 .corrupt-* 留证，再返回空，
// 免得下一次保存把坏文件直接覆盖掉、事故现场找不回来。
function readJson(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') debug('readJson', err)
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch (err) {
    debug('readJson', err)
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`)
    } catch (err2) { debug('readJson-quarantine', err2) }
    return undefined
  }
}

// 落盘状态：三个分区合成一份。加载时先读新文件，没有就迁移旧的三份文件。
const persisted = {
  todos: new Map(), // 会话 id → 待办原文（不含插件加的后缀）
  times: {},        // 会话 id → { 标题: { acc, pred, predLow, predHigh } }
  style: { fallback: 'default', bySession: new Map() },
}

function parseTodosSection(raw) {
  const out = new Map()
  if (raw === null || typeof raw !== 'object') return out
  for (const [sid, todos] of Object.entries(raw)) if (Array.isArray(todos)) out.set(sid, todos)
  return out
}

function parseStyleSection(raw) {
  const out = { fallback: 'default', bySession: new Map() }
  if (raw === null || typeof raw !== 'object') return out
  out.fallback = normalizeStyle(raw.default ?? raw.style)
  const sessions = raw.sessions
  if (sessions !== null && typeof sessions === 'object') {
    for (const [sid, value] of Object.entries(sessions)) {
      if (typeof sid === 'string' && sid !== '' && STYLE_VALUES.includes(value)) out.bySession.set(sid, value)
    }
  }
  return out
}

// 一次写全三个分区；各分区照旧保留自己的上限（待办 50 个会话、风格 200 个会话）。
function savePersisted() {
  try {
    const styleEntries = [...persisted.style.bySession].slice(-STYLE_SESSIONS_LIMIT)
    saveJson(STATE_FILE, {
      v: STATE_VERSION,
      todos: Object.fromEntries(recentEntries(persisted.todos).slice(0, 50)),
      times: persisted.times ?? {},
      style: { default: persisted.style.fallback, sessions: Object.fromEntries(styleEntries) },
    })
  } catch (err) { debug('savePersisted', err) }
}

// 启动时加载；没有新文件但有旧文件就迁移一次（迁移完立刻写新文件，旧文件不动）。
function loadPersisted() {
  try {
    const raw = readJson(STATE_FILE)
    let section
    let migratedFrom = ''
    if (raw !== undefined && raw !== null && raw.v === STATE_VERSION) {
      section = raw
    } else {
      const legacy = {
        todos: readJson(LEGACY_FILES.todos),
        times: readJson(LEGACY_FILES.times),
        style: readJson(LEGACY_FILES.style),
      }
      const found = Object.entries(legacy).filter(([, value]) => value !== undefined && value !== null).map(([key]) => key)
      if (found.length > 0) {
        section = { v: STATE_VERSION, todos: legacy.todos ?? {}, times: legacy.times ?? {}, style: legacy.style ?? {} }
        migratedFrom = found.join('、')
      }
    }
    if (section === undefined) return
    persisted.todos = parseTodosSection(section.todos)
    persisted.times = section.times !== null && typeof section.times === 'object' ? section.times : {}
    persisted.style = parseStyleSection(section.style)
    const keysMigrated = loadTimesSection(section.times)
    if (keysMigrated) persisted.times = rawTimesSnapshot()
    // v1.0.19 一次性修复：历史上「投影回读把正文裸时长再剥一遍」留下的孤立键并回规范键。
    let strayMerged = false
    for (const [sid, todos] of persisted.todos) {
      const times = sessionTimes.get(sid)
      if (times === undefined) continue
      if (mergeStrayTimes(times, todos)) strayMerged = true
    }
    if (strayMerged) persisted.times = rawTimesSnapshot()
    if (migratedFrom !== '' || keysMigrated || strayMerged) {
      debug('loadPersisted', keysMigrated ? '计时键已迁移到新算法' : `已从旧文件迁移：${migratedFrom}`)
      savePersisted()
    }
  } catch (err) { debug('loadPersisted', err) }
}

function saveCache(cache) {
  persisted.todos = cache
  syncTimes()
  savePersisted()
}

// 解释风格按对话独立：每个会话各存一份，没设过的会话回落到全局默认（兼容旧文件的 style 字段）。
// 文件结构：{ v: 2, style: 默认风格, sessions: { [sessionId]: 风格 } }
const STYLE_VALUES = ['simple', 'standard', 'expert']
const STYLE_SESSIONS_LIMIT = 200

function normalizeStyle(value) {
  return STYLE_VALUES.includes(value) ? value : 'default'
}

function loadStyleState() {
  return persisted.style
}

function saveStyleState(state) {
  persisted.style = state
  savePersisted()
}

// 每个会话里每一步的起止时刻（来自 todo/write 事件自带的时间戳）。
const sessionTimes = new Map()
// 每个会话的忙时时钟：只有 Agent 在干活（回合进行中）时才走，空闲 / 等待用户时暂停。
const sessionBusy = new Map()
// 上一次见到的一列步骤（标题 + 状态），用来识别「同一步骤被换了措辞」。
const sessionLists = new Map()
// 每个会话最后一个事件的时刻：落盘折叠累计值用它当「现在」，比 system 时间更贴近真实进度。
const lastEvents = new Map()
let appendingSid = null
const pendingAnnotate = new Map()
// 还没返回的工具调用：callId → { name, at }，用来事后扣掉“结果说是在等授权”的那一段。
const pendingCalls = new Map()
// 会话对象引用：周期刷新时要用 session.append 写回，事件处理里顺手记下。
const sessionRefs = new Map()

function busyOf(sid) {
  let clock = sessionBusy.get(sid)
  if (clock === undefined) {
    clock = new BusyClock()
    sessionBusy.set(sid, clock)
  }
  return clock
}

function stripSuffix(content) {
  let text = String(content ?? '').trim()
  for (let i = 0; i < 6; i += 1) {
    const next = text.replace(SUFFIX, '').replace(LEGACY_SUFFIX, '').trim()
    if (next === text) break
    text = next
  }
  return text
}

function fmt(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  if (total < 3600) {
    const m = Math.floor(total / 60)
    const s = total % 60
    return s === 0 ? `${m}m` : `${m}m${s}s`
  }
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  return m === 0 ? `${h}h` : `${h}h${m}m`
}

// 工具结果里的文本：用来判断这次调用是不是在等授权 / 被中止。
function resultText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((item) => (typeof item === 'string' ? item : item?.text ?? '')).join('\n')
  }
  return ''
}

export function isResultWaitMarker(text) {
  return WAIT_RESULT.test(String(text ?? ''))
}

// tool/result 的等待判定（抽成纯函数，方便测试）：
// · 名单里的工具：tool/call 那一刻已经 markIdle 把等待段排除在忙时之外了，
//   这里只负责恢复计时，绝不能再 exclude —— 否则同一段等待会被扣两次，
//   连续工作 100s + 等 300s + 再工作 50s 的步骤会显示 0s。
// · 名单外的工具：只有结果开头明确写着等授权才回扣，普通 cancelled / timed out 不算。
export function applyToolResult(clock, info, message, at) {
  if (info === undefined) return
  if (WAIT_TOOLS.has(info.name)) {
    clock.markBusy(at)
    return
  }
  if (isResultWaitMarker(resultText(message))) clock.exclude(info.at, at)
}

// 标题里写明的时长优先于历史平均：如「等待到点（60s）」「写稿（约 3–5 分钟）」。
// 一个标题里可能出现多个时长（「等 20s → 产出校验结果（约2m）」），所以预估只认一个：
// 优先取括号里的（末尾的为准），没有括号才退回第一个裸时长。
const DURATION_SRC = '(\\d+(?:\\.\\d+)?)\\s*(?:[–—~～\\-]\\s*(\\d+(?:\\.\\d+)?))?\\s*(秒钟|秒|s(?![a-z])|sec(?:ond)?s?|分钟|分|m(?![a-z])|min(?:ute)?s?|小时|h(?![a-z])|hr?s?)'

function unitFactor(unit) {
  return unit === '小时' || unit === 'h' || unit.startsWith('hr') ? 3600000
    : unit === '分钟' || unit === '分' || unit === 'm' || unit.startsWith('min') ? 60000
      : 1000
}

// 找出标题里该当作「预估」的那一个时长，返回 { low, high, unit, index, length }；解析不出返回 undefined。
function pickDeclaredDuration(content) {
  const text = String(content ?? '')
  const re = new RegExp(DURATION_SRC, 'gi')
  const found = []
  let match
  while ((match = re.exec(text)) !== null) {
    const before = text.slice(0, match.index)
    const after = text.slice(match.index + match[0].length)
    // 时长正好被括号包着，如「（约2m）」「（3–5 分钟）」「（60s）」。
    const bracketed = /[（(]\s*[约大概左右~\s～\-–—]*$/u.test(before) && /^\s*[)）]/u.test(after)
    // 括号外只有带「约 / 预计 / 耗时 / 等待」这类前缀的才算预估，
    // 否则「生成5秒视频」「3分类文本」里的数字会被当成耗时，还会被从标题里删掉。
    const prefixed = /(?:约|大约|大概|预计耗时|预计|耗时|需要|等待|等)\s*[约大概左右~\s～\-–—]*$/u.test(before)
    found.push({
      low: Number(match[1]),
      high: match[2] === undefined ? Number(match[1]) : Number(match[2]),
      unit: match[3].toLowerCase(),
      index: match.index,
      length: match[0].length,
      bracketed,
      prefixed,
    })
  }
  if (found.length === 0) return undefined
  const inside = found.filter((item) => item.bracketed)
  if (inside.length > 0) return inside[inside.length - 1]
  // 没有括号时，只接受带明确前缀的那个；都没有就当作「没写预估」。
  return found.find((item) => item.prefixed)
}

export function parseExplicitRange(content) {
  const match = pickDeclaredDuration(content)
  if (match === undefined) return undefined
  const factor = unitFactor(match.unit)
  const low = match.low
  const high = match.high
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= 0) return undefined
  return { low: Math.round(low * factor), high: Math.round(Math.max(low, high) * factor) }
}

// 标题里写的时长只是给「预计」用的：写回时把它从标题挪进后缀，
// 这样同一个数不会在标题和后缀里各出现一次。只挪被当成预估的那一个。
export function stripDeclaredDuration(content) {
  const text = String(content ?? '')
  const match = pickDeclaredDuration(text)
  if (match === undefined) return text
  const cut = `${text.slice(0, match.index)}${text.slice(match.index + match.length)}`
  return cut
    .replace(/[（(]\s*[约大概左右~\s～\-–—]*[)）]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([）)，。,、])/g, '$1')
    .replace(/[（(]\s*$/, '')
    .trim()
}

// 计时键：去掉插件后缀，再去掉标题里的估时。
// 模型改一次「约3m → 约5m」不该换一个计时键；以前键里带估时，全靠改名继承兜底。
// 同名步骤按出现顺序加 #2、#3：以前两条同名待办共用一个计时记录，会互相污染。
//
// 投影回读的标题（末尾带〔已用…/预计…〕）不再剥正文里的裸时长：
// 投影后正文里的估时已经挪进后缀了，剩下的「等待 40 秒」这类叙述不是预估。
// 以前照剥一遍，同一步会得到两个键（原文键 / 回读键），面板取不到已用，显示成 0s。
export function todoLabel(content) {
  const text = String(content ?? '')
  const suffixless = stripSuffix(text)
  const cleaned = (suffixless === text.trim() ? stripDeclaredDuration(suffixless) : suffixless).trim()
  return cleaned || text.trim()
}

export function todoKeys(todos) {
  const seen = new Map()
  return todos.map((todo, index) => {
    const label = todoLabel(todo?.content) || `步骤${index + 1}`
    const count = (seen.get(label) ?? 0) + 1
    seen.set(label, count)
    return count === 1 ? label : `${label}#${count}`
  })
}

// 统一写预计：pred 取区间中点，区间本身保留（展示和「超」判断都要用）。
function applyRange(rec, range) {
  if (rec === undefined || range === undefined) return
  rec.pred = Math.round((range.low + range.high) / 2)
  rec.predLow = range.low
  rec.predHigh = range.high
}

// 一步的预估区间：优先用标题里写死的，其次用开工时锁定的。
function predRangeOf(rec, key) {
  if (rec !== undefined && Number.isFinite(rec.predLow) && Number.isFinite(rec.predHigh)) {
    return { low: rec.predLow, high: rec.predHigh }
  }
  return parseExplicitRange(key)
}

// 展示用：有区间就写「3m–5m」，否则写锁定的单值。
function predText(rec, key) {
  const range = predRangeOf(rec, key)
  if (range !== undefined) return range.low === range.high ? fmt(range.low) : `${fmt(range.low)}–${fmt(range.high)}`
  return Number.isFinite(rec?.pred) ? fmt(rec.pred) : undefined
}

// 求和/算百分比用的代表值：区间取中点。
function predMid(rec, key) {
  const range = predRangeOf(rec, key)
  if (range !== undefined) return Math.round((range.low + range.high) / 2)
  return Number.isFinite(rec?.pred) ? rec.pred : undefined
}

function timesOf(sid) {
  if (!sessionTimes.has(sid)) sessionTimes.set(sid, new Map())
  return sessionTimes.get(sid)
}

// 计时记录落盘/恢复：每步只存「累计毫秒 + 预估」，不存时间段。
// 重启后直接把数读回来接着加，不依赖任何区间，也就不会算出 0。
const TIMES_LIMIT = 50

// 把内存里的计时折叠成「累计毫秒」写进 persisted，但不再自己落盘：
// 调用方把 todos/times 都更新好后统一 savePersisted() 一次，避免一次事件写两遍文件。
function syncTimes(foldNow) {
  try {
    const out = {}
    const now = Date.now()
    const kept = recentEntries(sessionTimes).filter(([sid]) => sid !== '').slice(0, TIMES_LIMIT)
    for (const [sid, times] of kept) {
      const clock = busyOf(sid)
      // 有明确时刻（周期刷新）就用它；否则以这个会话最后一个事件的时刻为准，
      // 没有事件记录才退回系统时间。只用事件时刻会把「长步骤中途的累计」折不进去。
      const foldAt = Number.isFinite(foldNow) ? foldNow : (lastEvents.get(sid) ?? now)
      const rows = {}
      for (const [key, rec] of times) {
        // 还在跑的步骤先把这一段折进累计值，重启后才不会少算这一段。
        if (Number.isFinite(rec.start)) {
          if (foldAt > rec.start) rec.acc = (Number.isFinite(rec.acc) ? rec.acc : 0) + clock.elapsed(rec.start, foldAt)
          rec.start = foldAt
        }
        rows[key] = {
          acc: Number.isFinite(rec.acc) ? rec.acc : 0,
          pred: rec.pred, predLow: rec.predLow, predHigh: rec.predHigh,
        }
      }
      out[sid] = rows
    }
    persisted.times = out
    // 被挤出的会话，连同它的内存状态一起清掉，Map 不会随会话数无限增长。
    // live 要包含「还没写过待办、但正在计时的会话」，否则会被别的会话写盘时误删。
    const live = new Set(kept.map(([sid]) => sid))
    for (const [sid, clock] of sessionBusy) if (clock.isBusy()) live.add(sid)
    for (const sid of pendingAnnotate.keys()) live.add(sid)
    pruneSessions(live)
  } catch (err) { debug('syncTimes', err) }
}

function pruneSessions(live) {
  for (const map of [sessionTimes, sessionBusy, sessionLists, lastEvents]) {
    for (const sid of [...map.keys()]) if (!live.has(sid)) map.delete(sid)
  }
  for (const sid of [...suspended]) if (!live.has(sid)) suspended.delete(sid)
  for (const sid of [...sessionRefs.keys()]) if (!live.has(sid)) sessionRefs.delete(sid)
}

function parseRec(rec) {
  if (rec === null || typeof rec !== 'object') return undefined
  // 老版本存的是 start/end 两个时刻：没有累计值就按完成时刻减开工时刻折一次。
  let acc = Number.isFinite(rec.acc) ? rec.acc : undefined
  if (acc === undefined) {
    acc = Number.isFinite(rec.start) && Number.isFinite(rec.end) && rec.end > rec.start ? rec.end - rec.start : 0
  }
  return {
    // start 只在本次运行里有意义（重启后内存时钟没了），恢复时一律不认。
    start: undefined,
    end: undefined,
    acc,
    pred: Number.isFinite(rec.pred) ? rec.pred : undefined,
    predLow: Number.isFinite(rec.predLow) ? rec.predLow : undefined,
    predHigh: Number.isFinite(rec.predHigh) ? rec.predHigh : undefined,
  }
}

// v1.0.16 起计时键从「带估时时长的标题」改成了「去掉时长的标签」。
// 升级时要把旧键上的累计毫秒搬到新键上，否则升级后每步都会从 0 开始（实际踩过）。
// 两个旧键搬成同一个新键时，取累计更大的那份，预估字段两个都留。
function migrateTimesKeys(times) {
  let changed = false
  const out = new Map()
  for (const [key, rec] of times) {
    const label = todoLabel(key) || key
    if (label === key) {
      out.set(key, rec)
      continue
    }
    changed = true
    const kept = out.get(label)
    if (kept === undefined) {
      out.set(label, rec)
      continue
    }
    const richer = (rec.acc ?? 0) > (kept.acc ?? 0) ? rec : kept
    out.set(label, {
      ...kept,
      ...richer,
      pred: kept.pred ?? rec.pred,
      predLow: kept.predLow ?? rec.predLow,
      predHigh: kept.predHigh ?? rec.predHigh,
    })
  }
  return { times: out, changed }
}

// v1.0.19 修复：投影回读的标题曾被再剥一次正文裸时长（「真实等待 40 秒」→「真实等待」），
// 同一步留下两条计时键：正文键有已用，面板按原文键取不到，显示成「0s / 预计 —」。
// normalizeKey 去掉所有时长表达式，用来认出「只差时长」的旧键，并回规范键。
function normalizeKey(key) {
  return String(key ?? '')
    .replace(new RegExp(DURATION_SRC, 'gi'), '')
    .replace(/[（(]\s*[约大概左右~\s～\-–—]*[)）]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([，。、；：])/g, '$1')
    .trim()
}

// 把「只差时长表达式」的孤立旧键并回当前规范键；两边都有时取累计更大的那份（和 migrateTimesKeys 同口径）。
export function mergeStrayTimes(times, todos) {
  if (!(times instanceof Map) || !Array.isArray(todos) || todos.length === 0) return false
  const keys = todoKeys(todos).filter((key) => key !== '')
  const wanted = new Set(keys)
  let changed = false
  for (const [strayKey, stray] of [...times]) {
    if (wanted.has(strayKey)) continue
    const norm = normalizeKey(strayKey)
    if (norm === '') continue
    const target = keys.filter((key) => key !== strayKey && normalizeKey(key) === norm)
    if (target.length !== 1) continue
    const kept = times.get(target[0])
    if (kept === undefined) {
      times.set(target[0], { ...stray })
    } else {
      const richer = (stray.acc ?? 0) > (kept.acc ?? 0) ? stray : kept
      times.set(target[0], {
        ...kept,
        ...richer,
        pred: kept.pred ?? stray.pred,
        predLow: kept.predLow ?? stray.predLow,
        predHigh: kept.predHigh ?? stray.predHigh,
      })
    }
    times.delete(strayKey)
    changed = true
  }
  return changed
}

function loadTimesSection(raw) {
  if (raw === undefined || raw === null) return false
  let anyChanged = false
  try {
    for (const [sid, entry] of Object.entries(raw)) {
      if (sid === '') continue // 旧版本从「无会话面板」写进来的空 key，直接丢掉
      if (entry === null || typeof entry !== 'object') continue
      // 兼容老格式：{ times: {...}, spans, ... } 或直接 { 标题: 记录 }。
      const timesRaw = entry.times === undefined ? entry : entry.times
      if (timesRaw === null || typeof timesRaw !== 'object') continue
      const times = new Map()
      for (const [key, rec] of Object.entries(timesRaw)) {
        const parsed = parseRec(rec)
        if (parsed !== undefined) times.set(key, parsed)
      }
      const migrated = migrateTimesKeys(times)
      if (migrated.changed) anyChanged = true
      sessionTimes.set(sid, migrated.times)
    }
  } catch (err) { debug('caught', err) }
  return anyChanged
}

// 把内存里的计时压成可落盘的原始快照（不折累计值，加载期没有时钟可用）。
function rawTimesSnapshot() {
  const out = {}
  for (const [sid, times] of sessionTimes) {
    if (sid === '') continue
    const rows = {}
    for (const [key, rec] of times) {
      rows[key] = {
        acc: Number.isFinite(rec.acc) ? rec.acc : 0,
        pred: rec.pred, predLow: rec.predLow, predHigh: rec.predHigh,
      }
    }
    out[sid] = rows
  }
  return out
}

// 三个分区从状态文件恢复；旧版三文件在 loadPersisted 里自动迁移。
loadPersisted()

// 只对 Lead 主会话生效：子 Agent / 队友是独立会话，各有各的上下文，
// 不该重复背这套「先建待办」的规则，也不该被这里的计时接管。
// 读不到层级信息时保守放行（宁可多算，不要整个插件失效）。
function isLead(ctx, sid, session) {
  let header = session?.header
  if (header === undefined || header === null) {
    try { header = ctx?.agents?.get?.(sid)?.session?.header } catch (err) { debug('isLead', err); header = undefined }
  }
  if (header === undefined || header === null) return true
  return (header.delegationDepth ?? 0) === 0 && header.origin !== 'subagent'
}

// 模型中途重列待办时经常把标题换个说法（「克隆到本地」→「下载全集」）。插件按标题文本当键，
// 一改就对不上，已用时间会变成「—」。这里按「同一位置 + 状态没退回待开始 + 旧标题已不在新列表里」
// 认出这是同一步，把旧的计时记录接过去，顺便用新标题自己写的预计时长覆盖旧的。
// 兜底：如果整份清单重排后同位置一个都对不上，但新旧各只剩一个未匹配项，直接配对。
function inheritRenamed(sid, keys, todos) {
  const prev = sessionLists.get(sid)
  if (prev === undefined || prev.length === 0) return
  const times = timesOf(sid)
  const curSet = new Set(keys.filter((key) => key !== ''))
  const taken = new Set()
  const move = (key, oldKey, content) => {
    const rec = times.get(oldKey)
    if (rec === undefined) return
    // 整条记录搬过去：改名不该让已用时间清零，也不该按新起点重算。
    times.set(key, { ...rec })
    taken.add(oldKey)
    applyRange(times.get(key), parseExplicitRange(content))
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (key === '' || times.has(key)) continue
    const status = todos[i]?.status
    if (status === 'pending') continue
    const old = prev[i]
    if (old === undefined || old.key === key) continue
    if (curSet.has(old.key) || taken.has(old.key)) continue
    if (times.get(old.key) === undefined) continue
    move(key, old.key, todos[i]?.content)
  }
  // 一对一兜底：重排导致同位置对不上时，唯一剩下的新/旧项就是同一步。
  const unmatchedNew = []
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] !== '' && !times.has(keys[i]) && todos[i]?.status !== 'pending') unmatchedNew.push({ key: keys[i], content: todos[i]?.content })
  }
  const unmatchedOld = prev
    .map((entry) => entry.key)
    .filter((oldKey) => oldKey !== '' && !curSet.has(oldKey) && !taken.has(oldKey) && times.has(oldKey))
  if (unmatchedNew.length === 1 && unmatchedOld.length === 1) move(unmatchedNew[0].key, unmatchedOld[0], unmatchedNew[0].content)
}

// 每步的已用 = 「之前累计的毫秒」 + 「这次开工以来的忙时」。存的是累计毫秒，
// 不是时间段：重启后直接把数读回来接着加，不需要还原区间，也不会算成 0。
function elapsedOf(rec, clock, now) {
  const base = Number.isFinite(rec?.acc) ? rec.acc : 0
  if (!Number.isFinite(rec?.start)) return base
  return base + clock.elapsed(rec.start, now)
}

// 模型偶尔跳过「进行中」，直接把某步标成完成；这时没有开工时刻。
// 口径：按时间轴取「上一个已知里程碑（上一步完成时刻，或本回合开始）」当起点。
// 同一批一起完成的步骤，后面的自然得 0s——宁可显示 0，也不把同一段时间算两遍。
// 极快的步骤本来就可能量不到，0s 就是它的真实读数，不写「—」。
function inferStart(sid, keys, index, time) {
  const times = timesOf(sid)
  for (let j = index - 1; j >= 0; j -= 1) {
    const prev = times.get(keys[j])
    if (prev === undefined) continue
    if (Number.isFinite(prev.end)) return Math.min(prev.end, time)
    if (Number.isFinite(prev.start)) return Math.min(prev.start, time)
  }
  const clock = busyOf(sid)
  const from = clock.open ?? clock.spans[clock.spans.length - 1]?.from
  if (Number.isFinite(from) && from <= time) return from
  return time
}

function trackTodos(sid, todos, time) {
  const times = timesOf(sid)
  const keys = todoKeys(todos)
  inheritRenamed(sid, keys, todos)
  for (let i = 0; i < todos.length; i += 1) {
    const todo = todos[i]
    const key = keys[i]
    if (key === '') continue
    let rec = times.get(key)
    if (rec === undefined) {
      // 只用标题里写明的时长/区间；没写就“无预估”，之后也不猜。
      rec = { start: undefined, end: undefined, acc: 0 }
      applyRange(rec, parseExplicitRange(todo?.content))
      times.set(key, rec)
    }
    const clock = busyOf(sid)
    if (todo.status === 'in_progress') {
      // 只有真正开始执行才算开始计时；预估在开工时已锁定，只允许标题里后来补的明确时长覆盖。
      if (rec.end !== undefined) {
        // 完成过的步骤又回到「进行中」= 新一轮（比如同一会话重跑同一份清单），累计值清零。
        rec.end = undefined
        rec.start = time
        rec.acc = 0
        applyRange(rec, parseExplicitRange(todo?.content))
      } else if (rec.start === undefined) {
        // 首次开工，或重启后接着算：保留已累计的毫秒，只补一个起点。
        rec.start = time
        applyRange(rec, parseExplicitRange(todo?.content))
      }
    } else if (todo.status === 'completed') {
      if (rec.end === undefined) {
        applyRange(rec, parseExplicitRange(todo?.content))
        // 没记录到开始时刻（改名、或跳过「进行中」直接完成）就推一个，别显示「—」。
        if (rec.start === undefined) rec.start = inferStart(sid, keys, i, time)
        rec.acc = (Number.isFinite(rec.acc) ? rec.acc : 0) + clock.elapsed(rec.start, time)
        rec.start = undefined
        rec.end = time
      }
    } else if (rec.end !== undefined) {
      rec.end = undefined
      rec.start = undefined
      rec.acc = 0
      rec.pred = undefined
      rec.predLow = undefined
      rec.predHigh = undefined
    }
  }
  // 记下这一版列表，下一次写回时用来识别「标题被改写了」。
  sessionLists.set(sid, todos.map((todo, i) => ({ key: keys[i], status: todo?.status })))
}

// 引擎重启后内存里的计时没了：正在进行的步骤从这一回合重新开始计，避免它一直不显示已用。
function seedRunning(sid, todos, at) {
  const times = timesOf(sid)
  const keys = todoKeys(todos)
  for (let i = 0; i < todos.length; i += 1) {
    const todo = todos[i]
    if (todo?.status !== 'in_progress') continue
    const key = keys[i]
    if (key === '') continue
    let rec = times.get(key)
    if (rec === undefined) {
      rec = { start: undefined, end: undefined, pred: undefined }
      times.set(key, rec)
    }
    if (rec.start === undefined) {
      if (!Number.isFinite(rec.acc)) rec.acc = 0
      rec.start = at
      if (!Number.isFinite(rec.pred)) applyRange(rec, parseExplicitRange(todo?.content))
    }
  }
}


// 把「已完成用时 / 进行中已过 / 预计耗时」写进每一步的标题后面。
// 已用时间只累计 Agent 干活的时间：停手（等待用户）时它会冻在当前值上。
// 标题里写的时长会被挪进后缀当「预计」（见 stripDeclaredDuration），正文里不再重复出现。
function annotate(sid, todos, now = Date.now()) {
  const times = timesOf(sid)
  const clock = busyOf(sid)
  const keys = todoKeys(todos)
  return todos.map((todo, i) => {
    const key = keys[i]
    const rec = times.get(key)
    const estText = predText(rec, todo.content)
    // 「超」以预估的最大值为准：区间 3–5m 要过 5m 才算超，单值预估过了它本身就算超。
    const range = predRangeOf(rec, todo.content)
    const limit = range !== undefined ? range.high : (Number.isFinite(rec?.pred) ? rec.pred : undefined)
    // 已用：未开始记 0s，进行中按忙时累计，已完成记实测；没记录到开始时刻就写「—」。
    let elapsedText = '0s'
    let over = ''
    if (todo.status === 'pending') {
      elapsedText = '0s'
    } else if (todo.status === 'completed') {
      elapsedText = fmt(Number.isFinite(rec?.acc) ? rec.acc : 0)
    } else if (rec !== undefined) {
      const elapsed = elapsedOf(rec, clock, now)
      elapsedText = fmt(elapsed)
      if (limit !== undefined && elapsed > limit) over = ' · 超'
    }
    const label = todoLabel(todo.content) || key
    // 没有预估时不再写「预计 —」，只留已用；有预估时用更短的「已用 12s/预计 30s」。
    const suffix = estText === undefined ? `〔已用 ${elapsedText}${over}〕` : `〔已用 ${elapsedText}/预计 ${estText}${over}〕`
    return { content: label + suffix, status: todo.status }
  })
}

function cleanTodos(todos) {
  return todos.map((todo) => ({ content: stripSuffix(todo.content), status: todo.status }))
}

// 读当前会话的待办（todos 投影）。
function readTodos(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let session
  try { session = ctx.get('sessions')?.get?.(sessionId) } catch (err) { debug('readTodos', err); return undefined }
  if (session === undefined) return undefined
  let snapshot
  try { snapshot = ctx.get('sessionProjections')?.snapshot(session, ['todos']) } catch (err) { debug('readTodos', err); return undefined }
  const todos = snapshot?.values?.todos
  return Array.isArray(todos) ? todos : undefined
}

const STEP_STATUS = { pending: 'todo', in_progress: 'current', completed: 'done' }

export const name = 'local-collaborator'

// 只保留一句：多步任务要有清单，任务浮窗才有数据。
const PROMPT = `多步任务先建 todo_write 清单，每步标题都要写估时，格式如「（约3m）」「（4–6m）」「（60s）」，不写就没有预计显示；之后只更新状态；更新待办和真实工具调用放同一步。
含糊且会改变结果→用 ask_user_question 问一次，别埋正文；给 2–3 个方案，带「你看着办」。
明确简单的指令→直接做，不建清单、不反复确认。
小意外（换材料、换路径）自己定，收尾交代一句。
解释默认用标准说法；其它按技能 agent-collaboration 办。`

export function apply(ctx) {
  const styles = loadStyleState()
  const cache = persisted.todos

  // 面板里切完风格后要留一行提示。渲染每 2 秒重跑一次，不能把提示写在这次 emit 里，
  // 否则一下就被下一次刷新冲掉了；按会话存着，下次切换再覆盖。
  const styleNotices = new Map()

  // 当前会话用的风格：本会话设过就用本会话的，否则回落全局默认。
  function styleFor(sid) {
    if (typeof sid === 'string' && sid !== '' && styles.bySession.has(sid)) return styles.bySession.get(sid)
    return styles.fallback
  }

  function setStyleFor(sid, value) {
    if (typeof sid === 'string' && sid !== '') {
      styles.bySession.delete(sid) // 先删再写：让 Map 顺序变成最近使用的放最后
      styles.bySession.set(sid, value)
    } else {
      styles.fallback = value
    }
    saveStyleState(styles)
  }

  // 空窗（休眠 / 引擎被挂起）不算干活：把空窗之前那一段封在最后一个事件时刻，
  // 再从当前事件重新开始计时；面板会提示「疑似挂起」。
  // 空窗大不代表休眠：20 分钟的工具调用期间也没有事件，但心跳还在走。
  // 所以还要「心跳也停了」才算休眠；心跳没有信息时退回只看事件间隔。
  function sealSuspendedGap(sid, prevAt, at, type) {
    if (!Number.isFinite(prevAt) || at - prevAt <= SUSPEND_GAP_MS) return
    const beatRef = staleBeatAt > 0 ? staleBeatAt : lastBeat
    if (Number.isFinite(beatRef) && at - beatRef <= SUSPEND_GAP_MS) return
    const clock = busyOf(sid)
    if (!clock.isBusy()) return
    clock.markIdle(prevAt)
    suspended.add(sid)
    // 停手类事件不加回忙时；其它事件说明 Agent 还在干，从这一刻接着算。
    if (type !== 'turn/end') clock.markBusy(at)
  }

  function appendTodos(session, sid, todos) {
    appendingSid = sid
    try {
      session.append('todo/write', { todos })
    } catch (err) { debug('caught', err) } finally {
      appendingSid = null
    }
  }

  // 待办变化后，把耗时/预估补进标题再写回一次（防抖，避免连续更新刷屏）。
  function scheduleAnnotate(session, sid, at) {
    const existing = pendingAnnotate.get(sid)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      pendingAnnotate.delete(sid)
      const base = cache.get(sid)
      if (!Array.isArray(base) || base.length === 0) return
      appendTodos(session, sid, annotate(sid, base, at))
    }, 250)
    timer.unref?.()
    pendingAnnotate.set(sid, timer)
  }

  // 空清单 = 清除这个会话的待办与计时，并立刻落盘；不能再留缓存，否则下一回合会复活。
  function clearSession(sid) {
    const timer = pendingAnnotate.get(sid)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingAnnotate.delete(sid)
    }
    cache.delete(sid)
    sessionTimes.delete(sid)
    sessionBusy.delete(sid)
    sessionLists.delete(sid)
    lastEvents.delete(sid)
    suspended.delete(sid)
    sessionRefs.delete(sid)
    persisted.todos = cache
    persistNow()
  }

  // 统一落盘入口：先把计时折进 persisted.times，再由 savePersisted 一次写全。
  function persistNow(at) {
    syncTimes(at)
    savePersisted()
  }

  // 心跳：只要进程活着就每 30s 刷新 lastBeat；进程被冻结 / 设备休眠时它会停。
  // unref 掉，不阻止 Node 退出；有 ctx.effect 时顺便注册清理。
  lastBeat = Date.now()
  const heartbeat = setInterval(() => {
    const now = Date.now()
    // 这次心跳来得太晚：说明进程刚被冻结过，把冻结前的心跳时刻留证。
    if (now - lastBeat > HEARTBEAT_MS * 2) staleBeatAt = lastBeat
    lastBeat = now
  }, HEARTBEAT_MS)
  heartbeat.unref?.()
  // 长步骤中途没有事件时，「已用」也要跟着走：只要会话还在干活（忙时时钟在走）、
  // 并且清单里有进行中的步骤，就每 5 秒把新读数写回一次。
  // 写的是会话事件（todo/write），不进模型提示词，不花 token。
  const REFRESH_MS = Number(process.env.DSH_COLLABORATOR_REFRESH_MS) || 5000
  const refresher = setInterval(() => {
    const now = Date.now()
    let touched = false
    for (const [sid, clock] of sessionBusy) {
      try {
        if (!clock.isBusy()) continue
        const session = sessionRefs.get(sid)
        const todos = cache.get(sid)
        if (session === undefined || !Array.isArray(todos) || todos.length === 0) continue
        if (!todos.some((todo) => todo?.status === 'in_progress')) continue
        appendTodos(session, sid, annotate(sid, todos, now))
        touched = true
      } catch (err) { debug('refresh', err) }
    }
    // 顺手落盘：长步骤中途重启时，最多只丢这 5 秒，而不是从上次事件起整段丢。
    if (touched) {
      try { persistNow(now) } catch (err) { debug('refresh-persist', err) }
    }
  }, REFRESH_MS)
  refresher.unref?.()

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => {
        clearInterval(heartbeat)
        clearInterval(refresher)
        for (const timer of pendingAnnotate.values()) clearTimeout(timer)
        pendingAnnotate.clear()
      })
    } catch (err) { debug('effect', err) }
  }

  try {
    ctx.on('session/event', (session, event) => {
      if (!session || typeof session.id !== 'string' || !event) return
      const sid = session.id
      sessionRefs.set(sid, session)
      if (appendingSid === sid) return // 自己写回的事件，不再处理，避免死循环
      if (!isLead(ctx, sid, session)) return // 子 Agent / 队友的会话不接管
      const at = typeof event.time === 'number' ? event.time : Date.now()
      const prevAt = lastEvents.get(sid)
      lastEvents.set(sid, at)
      sealSuspendedGap(sid, prevAt, at, event.type)
      staleBeatAt = 0
      // 每个事件都刷新心跳：事件本身就证明进程活着。
      lastBeat = Date.now()

      // 回合开始 = 开始干活；回合结束 = 停手。忙时时钟只在这两段之间走。
      if (event.type === 'turn/end') {
        busyOf(sid).markIdle(at)
        // 早就该返回却没回来的调用记录，顺手清掉，避免 Map 越攒越多。
        const cutoff = at - 30 * 60 * 1000
        for (const [id, info] of pendingCalls) if (info.at < cutoff) pendingCalls.delete(id)
        const last = cache.get(sid)
        // 停手时再写一次，让「已用」精确停在回合结束这一刻；
        // 清单已全部完成就不写，省掉每轮一条没有变化的 todo/write。
        if (Array.isArray(last) && last.length > 0 && last.some((todo) => todo?.status !== 'completed')) {
          appendTodos(session, sid, annotate(sid, last, at))
        }
        syncTimes()
        savePersisted()
        return
      }
      if (event.type === 'turn/start') {
        busyOf(sid).markBusy(at)
        const last = cache.get(sid)
        if (!Array.isArray(last) || last.length === 0) return
        if (last.every((todo) => todo?.status === 'completed')) return
        // 重启后缓存里的进行中步骤没有开始时刻，从这一回合补上，并让刷新循环跑起来。
        seedRunning(sid, last, at)
        syncTimes()
        savePersisted()
        const timer = setTimeout(() => {
          appendTodos(session, sid, annotate(sid, last))
        }, 80)
        timer.unref?.()
        return
      }
      // 询问框 / 授权确认出现 = 等用户，Agent 没在干活：立刻冻表；回答后继续。
      if (event.type === 'tool/call' || event.type === 'tool/result') {
        const data = event.data ?? {}
        const callId = event.type === 'tool/call' ? data.callId : data.message?.toolCallId
        if (event.type === 'tool/call') {
          const toolName = data.name
          if (typeof callId === 'string') pendingCalls.set(callId, { name: toolName, at })
          if (!WAIT_TOOLS.has(toolName)) return
          busyOf(sid).markIdle(at)
          const last = cache.get(sid)
          if (Array.isArray(last) && last.length > 0) appendTodos(session, sid, annotate(sid, last, at))
          return
        }
        const info = typeof callId === 'string' ? pendingCalls.get(callId) : undefined
        if (typeof callId === 'string') pendingCalls.delete(callId)
        applyToolResult(busyOf(sid), info, data.message, at)
        return
      }
      if (event.type === 'approval/asked') {
        busyOf(sid).markIdle(at)
        return
      }
      if (event.type === 'approval/decided') {
        busyOf(sid).markBusy(at)
        return
      }
      if (event.type !== 'todo/write') return
      const todos = event.data?.todos
      if (!Array.isArray(todos)) return
      // 空清单 = 模型/用户主动清除：把缓存和计时一起清掉，否则旧清单会在下个回合复活。
      if (todos.length === 0) {
        clearSession(sid)
        return
      }
      trackTodos(sid, todos, at)
      cache.set(sid, cleanTodos(todos))
      saveCache(cache) // 内部先 syncTimes 再 savePersisted，一次写盘
      scheduleAnnotate(session, sid, at)
    })
  } catch (err) { debug('caught', err) }

  // 提示词只注入 Lead 主会话：子 Agent / 队友是独立会话，各有自己的上下文，
  // 不该重复背这套「先建待办」的规则（顺带省下每个子会话一份固定前缀）。
  const installPrompt = (agent) => {
    const header = agent?.session?.header
    if (header !== undefined && header !== null && ((header.delegationDepth ?? 0) > 0 || header.origin === 'subagent')) return
    const prompt = agent?.ctx?.systemPrompt
    if (prompt === undefined || prompt === null) return
    try {
      prompt.section({
        name: 'local-collaborator',
        order: 860,
        text: PROMPT,
        interpolate: false,
      })
      // 默认风格已写死在 section；这里只在用户切换后追加一行小快照，避免整份提示词重发。
      // 快照按会话取：每个对话各自一份，互不串味。
      prompt.context({
        name: 'local-collaborator-style',
        order: 861,
        text: (context) => {
          const sid = context?.agent?.session?.id
          const current = styleFor(typeof sid === 'string' ? sid : '')
          if (current === 'default') return ''
          // 带上这一档的一句话定义：技能没被加载时，模型也知道该怎么说话。
          return `风格：${STYLE_LABELS[current]}（从现在起按此说话）。${STYLE_BRIEF[current]}`
        },
        interpolate: false,
      })
    } catch (err) { debug('caught', err) }
  }
  try {
    ctx.inject(['agents'], (ac) => {
      try {
        const live = ac?.agents?.list?.()
        if (Array.isArray(live)) for (const agent of live) installPrompt(agent)
      } catch (err) { debug('caught', err) }
      try {
        ac.on('agent/created', ({ agent } = {}) => installPrompt(agent))
      } catch (err) { debug('caught', err) }
    })
  } catch (err) { debug('caught', err) }

  ctx.inject(['dshGo'], (dshCtx) => {
    // 输入框上方的「协作者」胶囊：点按打开任务步骤面板。
    dshCtx.dshGo.on('open-board', () => ({ open: 'panel:board' }))
    dshCtx.dshGo.panel('board', {
      view: () => ({
        type: 'stack',
        children: [
          { type: 'progress', value: { $: 'data.done' }, max: { $: 'data.total' }, label: '任务进度', caption: { $: 'data.caption' } },
          { type: 'steps', items: { $: 'data.steps' } },
          { type: 'text', text: '解释风格（只影响当前对话，默认标准）', tone: 'muted' },
          { type: 'options', id: 'style', options: [
            { label: '通俗易懂', value: 'simple' },
            { label: '标准', value: 'standard' },
            { label: '专业精准', value: 'expert' },
          ], selected: { $: 'data.style' } },
          { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
        ],
      }),
      data: (scope, emit) => {
        const sid = typeof scope.sessionId === 'string' ? scope.sessionId : ''
        // 没有会话上下文的面板（全部功能入口等）不能往状态里写空 key。
        const hasSid = sid !== ''
        const render = () => {
          // 优先读缓存里的原始标题（含模型写的估时），这样标签和后缀都能统一处理。
          const cached = cache.get(sid)
          const todos = Array.isArray(cached) && cached.length > 0 ? cached : readTodos(dshCtx, sid)
          const times = hasSid ? timesOf(sid) : new Map()
          const clock = hasSid ? busyOf(sid) : new BusyClock()
          const busy = hasSid && clock.isBusy()
          const now = Date.now()
          const total = todos ? todos.length : 0
          const doneCount = todos ? todos.filter((t) => t.status === 'completed').length : 0
          const doing = todos ? todos.filter((t) => t.status === 'in_progress').length : 0
          const keys = todos ? todoKeys(todos) : []

          // 进度条按「预计时长」加权（10 分钟的一步比 10 秒的一步更重）；
          // 进行中的步骤按已用/预计给部分进度（最多 90%），否则长步骤期间进度条看起来是死的。
          // 没写预估的步骤用本清单其它步骤的平均值补权重；一个预估都没有时退回按步数。
          let shownWeight = doneCount
          let totalWeight = total > 0 ? total : 1
          let remainWeight
          let hasEstimate = false
          let overBy = false
          if (todos !== undefined && todos.length > 0) {
            const mids = todos.map((t, i) => predMid(times.get(keys[i]), t.content))
            const known = mids.filter((m) => Number.isFinite(m) && m > 0)
            hasEstimate = known.length > 0
            const fallback = hasEstimate ? known.reduce((a, b) => a + b, 0) / known.length : undefined
            shownWeight = 0
            totalWeight = 0
            remainWeight = 0
            for (let i = 0; i < todos.length; i += 1) {
              const weight = Number.isFinite(mids[i]) && mids[i] > 0 ? mids[i] : (fallback ?? 1)
              totalWeight += weight
              if (todos[i].status === 'completed') {
                shownWeight += weight
              } else if (todos[i].status === 'in_progress') {
                const rec = times.get(keys[i])
                const used = rec !== undefined ? elapsedOf(rec, clock, now) : 0
                shownWeight += Math.min(0.9, weight > 0 ? used / weight : 0) * weight
                const predicted = predMid(rec, todos[i].content)
                if (Number.isFinite(predicted) && predicted > 0 && used > predicted) overBy = true
                // 「剩余」要减去进行中这一步已经用掉的时间。
                remainWeight += Math.max(0, weight - used)
              } else remainWeight += weight
            }
          }

          let caption = '暂无任务步骤'
          if (total > 0 && doneCount === total) caption = '全部完成'
          else if (total > 0) {
            // 主显「第几步」：加权百分比在长步骤里会长时间不动，假精度大于价值。
            const currentStep = Math.min(doneCount + 1, total)
            caption = `第 ${currentStep} / ${total} 步 · 进行中 ${doing} · 待开始 ${total - doneCount - doing}`
            if (hasEstimate) caption += ` · 总预计 ${fmt(totalWeight)}`
            if (hasEstimate && !overBy) caption += ` · 剩余 ${fmt(remainWeight)}`
            if (overBy) caption += ' · 已超时'
            if (doing > 0 && !busy) caption += ' · 空闲暂停'
            if (hasSid && suspended.has(sid)) caption += ' · 疑似挂起'
          }
          const steps = todos
            ? todos.map((t, i) => {
              const key = keys[i]
              const rec = times.get(key)
              const estText = predText(rec, t.content)
              // 和待办标题用同一种格式：有预估写「已用 X/预计 Y」，没有就只写已用。
              let elapsedText = '0s'
              let actual = 0
              if (t.status === 'pending') elapsedText = '0s'
              else if (t.status === 'completed') {
                actual = Number.isFinite(rec?.acc) ? rec.acc : 0
                elapsedText = fmt(actual)
              } else if (rec !== undefined) {
                actual = elapsedOf(rec, clock, now)
                elapsedText = fmt(actual)
              }
              let detail = estText === undefined ? `已用 ${elapsedText}` : `已用 ${elapsedText}/预计 ${estText}`
              if (t.status === 'completed' && rec !== undefined) {
                const predicted = predMid(rec, t.content)
                if (Number.isFinite(predicted) && predicted > 0) detail += `（${Math.round((actual / predicted) * 100)}%）`
              }
              if (t.status === 'in_progress') {
                const predicted = predMid(rec, t.content)
                if (Number.isFinite(predicted) && predicted > 0 && actual > predicted) detail += ' · 超'
                if (!busy) detail += ' · 已暂停'
              }
              return { label: todoLabel(t.content) || key, status: STEP_STATUS[t.status] ?? 'todo', detail }
            })
            : []
          const hint = total > 0 ? '' : '模型用待办记录后会显示在这里'
          const current = styleFor(sid)
          emit({ done: shownWeight, total: totalWeight > 0 ? totalWeight : 1, caption, steps, hint, note: styleNotices.get(sid) ?? '', style: current === 'default' ? 'standard' : current })
        }
        render()
        // 面板开着时每 2 秒重算一次：长步骤的「已用」才会走，切风格后选中项也能即时刷新。
        const timer = setInterval(() => {
          try { render() } catch (err) { debug('panel', err) }
        }, 2000)
        timer.unref?.()
        return () => clearInterval(timer)
      },
      actions: {
        style: (scope, event) => {
          const value = event?.value?.value
          if (!STYLE_VALUES.includes(value)) return { toast: '未知风格' }
          const sid = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
          // 没有会话上下文的面板（比如「全部功能」里打开的）不能切风格：
          // 之前这里会把空 id 当成「改默认」，一次误触就把所有新对话的默认风格改了。
          if (sid === '') return { toast: '请在对话里打开面板再切换' }
          setStyleFor(sid, value)
          const notice = `已切换为「${STYLE_LABELS[value]}」（只影响当前对话，立即生效）`
          styleNotices.set(sid, notice)
          return { patch: { style: value, note: notice } }
        },
      },
    })
  })
}
