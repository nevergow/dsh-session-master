/**
 * File-backed, zero-dependency project ledger shared by every DSH session that
 * works in the same directory. One JSON state file is the truth; LEDGER.md is a
 * generated human-readable mirror. Every mutation takes a short-lived lock file
 * so concurrent sessions (even from separate host processes) cannot clobber
 * each other's writes.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const DEFAULT_DIR = '.dsh/session-master'
export const TASK_STATUSES = ['open', 'doing', 'blocked', 'done', 'dropped']
export const ACTIONS = [
  'status', 'claim', 'release',
  'task_add', 'task_update', 'task_list',
  'question_add', 'question_answer', 'question_list',
  'message', 'inbox',
  'brief', 'brief_set', 'handover', 'handover_set',
]

const STATE_VERSION = 1
const STATE_FILE = 'state.json'
const MIRROR_FILE = 'LEDGER.md'
const LOCK_FILE = 'lock'
const LOCK_STALE_MS = 20_000
const LOCK_TIMEOUT_MS = 5_000
const MAX_TASKS = 300
const MAX_QUESTIONS = 300
const MAX_MESSAGES = 400
const STATUS_TASK_LIMIT = 30
const STATUS_QUESTION_LIMIT = 15
const INBOX_LIMIT = 50

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Resolve the ledger directory and refuse to write outside the project. */
export function resolveLedgerDir(cwd, configured) {
  if (typeof cwd !== 'string' || cwd.trim() === '') throw new Error('session-master: 当前会话没有工作目录')
  const setting = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : DEFAULT_DIR
  const dir = isAbsolute(setting) ? resolve(setting) : resolve(cwd, setting)
  const rel = relative(resolve(cwd), dir)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`session-master: 账本目录必须位于工作目录内的子目录中（当前配置为 ${setting}）`)
  }
  return dir
}

function freshState(now) {
  return {
    version: STATE_VERSION,
    createdAt: now,
    updatedAt: now,
    counters: { task: 0, question: 0, message: 0 },
    master: null,
    brief: null,
    handover: null,
    tasks: [],
    questions: [],
    messages: [],
  }
}

function statePath(dir) {
  return join(dir, STATE_FILE)
}

function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) {
    throw new Error(`session-master: 账本版本不受支持（需要 version ${STATE_VERSION}）`)
  }
  parsed.counters ??= { task: 0, question: 0, message: 0 }
  parsed.tasks ??= []
  parsed.questions ??= []
  parsed.messages ??= []
  parsed.master ??= null
  parsed.brief ??= null
  parsed.handover ??= null
  for (const task of parsed.tasks) task.notes ??= []
  for (const message of parsed.messages) message.readBy ??= []
  return parsed
}

async function loadState(dir) {
  let text
  try {
    text = await readFile(statePath(dir), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return freshState(new Date().toISOString())
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`session-master: ${statePath(dir)} 不是有效的 JSON：${error.message}`)
  }
  return normalizeState(parsed)
}

async function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temp, text, 'utf8')
  await rename(temp, path)
}

function shortId(value) {
  const text = String(value ?? '')
  return text.startsWith('session-') ? text.slice(8, 16) : text.slice(0, 12)
}

function stamp(value) {
  return String(value ?? '').replace('T', ' ').slice(0, 19)
}

function oneLine(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…（已截断，完整内容见账本）` : text
}

function buildMirror(state) {
  const lines = [
    '# session-master 账本',
    '',
    '> 由 dsh-session-master 根据 state.json 自动生成，请通过 session_master 工具修改，不要手改本文件。',
    '',
    `- 更新时间：${stamp(state.updatedAt)}`,
    `- 主会话：${state.master ? `\`${state.master.sessionId}\`${state.master.label ? `（${state.master.label}）` : ''}，自 ${stamp(state.master.since)}` : '未认领'}`,
    '',
  ]

  lines.push('## 简报 brief', '', state.brief?.text?.trim() ? state.brief.text.trim() : '（未设置）', '')
  lines.push('## 交接 handover', '', state.handover?.text?.trim() ? state.handover.text.trim() : '（未设置）', '')

  lines.push(`## 任务 tasks（${state.tasks.length}）`, '')
  if (state.tasks.length === 0) {
    lines.push('（无）', '')
  } else {
    lines.push('| id | 状态 | 负责人 | 标题 |', '| --- | --- | --- | --- |')
    for (const task of state.tasks.slice(-200)) {
      lines.push(`| ${task.id} | ${task.status} | ${task.owner ?? ''} | ${oneLine(task.title, 120).replace(/\|/gu, '\\|')} |`)
    }
    lines.push('')
  }

  lines.push(`## 问题 questions（${state.questions.length}）`, '')
  if (state.questions.length === 0) {
    lines.push('（无）', '')
  } else {
    for (const question of state.questions.slice(-100)) {
      lines.push(`- **${question.id}** [${question.status}] ${oneLine(question.question, 240)}`)
      if (question.answer) lines.push(`  - 回答（${shortId(question.answeredBy)}，${stamp(question.answeredAt)}）：${oneLine(question.answer, 400)}`)
    }
    lines.push('')
  }

  lines.push(`## 最近消息 messages（共 ${state.messages.length}，显示最近 50 条）`, '')
  if (state.messages.length === 0) {
    lines.push('（无）', '')
  } else {
    for (const message of state.messages.slice(-50)) {
      const target = message.to ? `→ ${shortId(message.to)}` : '→ 全体'
      lines.push(`- ${stamp(message.at)} ${message.id} ${shortId(message.from)} ${target}：${oneLine(message.text, 300)}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

async function saveState(dir, state) {
  state.updatedAt = new Date().toISOString()
  await writeAtomic(statePath(dir), `${JSON.stringify(state, null, 2)}\n`)
  await writeAtomic(join(dir, MIRROR_FILE), `${buildMirror(state)}\n`)
}

async function withLock(dir, fn) {
  await mkdir(dir, { recursive: true })
  const lockPath = join(dir, LOCK_FILE)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = await stat(lockPath).catch(() => null)
      if (info !== null && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => {})
        continue
      }
      if (Date.now() > deadline) throw new Error('session-master: 账本正被另一个调用占用，请稍后重试')
      await sleep(20 + Math.floor(Math.random() * 30))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

/* ------------------------------------------------------------------ */
/* argument helpers                                                    */
/* ------------------------------------------------------------------ */

function textArg(args, key, { required = false, max = 4000 } = {}) {
  const value = args?.[key]
  if (value === undefined || value === null) {
    if (required) throw new Error(`session-master: 缺少参数 ${key}`)
    return undefined
  }
  if (typeof value !== 'string') throw new Error(`session-master: 参数 ${key} 必须是字符串`)
  const trimmed = value.trim()
  if (required && trimmed === '') throw new Error(`session-master: 参数 ${key} 不能为空`)
  // An explicitly empty optional string means "clear this field" (handled as null by callers).
  if (trimmed === '') return undefined
  if (trimmed.length > max) throw new Error(`session-master: 参数 ${key} 超过长度上限 ${max}`)
  return trimmed
}

function normId(args) {
  const raw = textArg(args, 'id', { required: true, max: 32 }).toUpperCase()
  if (!/^[TQ]\d+$/u.test(raw)) throw new Error('session-master: id 应形如 T1（任务）或 Q1（问题）')
  return raw
}

function normStatus(value) {
  if (!TASK_STATUSES.includes(value)) {
    throw new Error(`session-master: status 只能是 ${TASK_STATUSES.join(' | ')}`)
  }
  return value
}

/* ------------------------------------------------------------------ */
/* views                                                               */
/* ------------------------------------------------------------------ */

function taskView(task, { compact = false } = {}) {
  const view = {
    id: task.id,
    title: task.title,
    status: task.status,
    owner: task.owner ?? null,
  }
  if (compact) {
    const last = task.notes?.[task.notes.length - 1]
    if (last) view.note = `${last.by ? `[${shortId(last.by)}] ` : ''}${oneLine(last.text, 240)}`
    if (task.description) view.description = oneLine(task.description, 240)
    return view
  }
  view.description = task.description ?? null
  view.by = task.by ?? null
  view.createdAt = task.createdAt ?? null
  view.updatedAt = task.updatedAt ?? null
  if (task.notes?.length) view.notes = task.notes.slice(-5)
  return view
}

function questionView(question, { compact = false } = {}) {
  const view = {
    id: question.id,
    question: question.question,
    status: question.status,
    owner: question.owner ?? null,
    by: question.by ?? null,
    createdAt: question.createdAt ?? null,
  }
  if (!compact || question.status === 'answered') {
    view.answer = question.answer ?? null
    view.answeredBy = question.answeredBy ?? null
    view.answeredAt = question.answeredAt ?? null
  }
  return view
}

function unreadFor(state, sessionId) {
  return state.messages.filter((message) => (
    (message.to === null || message.to === undefined || message.to === sessionId)
    && message.from !== sessionId
    && !message.readBy.includes(sessionId)
  ))
}

function masterView(state, sessionId, isAlive) {
  if (!state.master) return null
  const { sessionId: holder, label, since, pid } = state.master
  const alive = typeof isAlive === 'function' ? Boolean(isAlive(holder, pid)) : true
  return { sessionId: holder, label: label ?? null, since: since ?? null, alive, mine: holder === sessionId }
}

function requireMaster(state, sessionId) {
  if (!state.master) throw new Error('session-master: 还没有主会话，请先 action=claim 取得主会话')
  if (state.master.sessionId !== sessionId) {
    throw new Error(`session-master: 该操作需要主会话。当前主会话是 ${state.master.sessionId}${state.master.label ? `（${state.master.label}）` : ''}。`)
  }
}

function findTask(state, id) {
  const task = state.tasks.find((item) => item.id === id)
  if (!task) throw new Error(`session-master: 没有找到任务 ${id}`)
  return task
}

function findQuestion(state, id) {
  const question = state.questions.find((item) => item.id === id)
  if (!question) throw new Error(`session-master: 没有找到问题 ${id}`)
  return question
}

/* ------------------------------------------------------------------ */
/* the action switch                                                   */
/* ------------------------------------------------------------------ */

function statusView(state, dir, sessionId, isAlive) {
  const openTasks = state.tasks.filter((task) => task.status !== 'done' && task.status !== 'dropped')
  const openQuestions = state.questions.filter((question) => question.status === 'open')
  const unread = unreadFor(state, sessionId)
  const view = {
    ok: true,
    action: 'status',
    ledger: dir,
    me: sessionId,
    now: new Date().toISOString(),
    master: masterView(state, sessionId, isAlive),
    brief: state.brief ? { text: truncate(state.brief.text, 4000), by: state.brief.by ?? null, at: state.brief.at ?? null } : null,
    handover: state.handover ? { text: truncate(state.handover.text, 3000), by: state.handover.by ?? null, at: state.handover.at ?? null } : null,
    counts: {
      tasks: state.tasks.length,
      openTasks: openTasks.length,
      openQuestions: openQuestions.length,
      unreadMessages: unread.length,
    },
    tasks: openTasks.slice(-STATUS_TASK_LIMIT).map((task) => taskView(task, { compact: true })),
    questions: openQuestions.slice(0, STATUS_QUESTION_LIMIT).map((question) => questionView(question, { compact: true })),
  }
  const omittedTasks = Math.max(0, openTasks.length - STATUS_TASK_LIMIT)
  const omittedQuestions = Math.max(0, openQuestions.length - STATUS_QUESTION_LIMIT)
  if (omittedTasks > 0 || omittedQuestions > 0) {
    view.omitted = {
      tasks: omittedTasks,
      questions: omittedQuestions,
      hint: '用 task_list(all=true) / question_list(all=true) 查看全部',
    }
  }
  return view
}

/** Apply one validated action against an in-memory state. Returns [result, dirty]. */
function applyAction(state, action, args, context) {
  const { sessionId, isAlive } = context
  const now = new Date().toISOString()

  switch (action) {
    case 'claim': {
      const label = textArg(args, 'label', { max: 80 })
      if (state.master && state.master.sessionId === sessionId) {
        if (label !== undefined) state.master.label = label
        return [{ ok: true, action: 'claim', alreadyMaster: true, master: masterView(state, sessionId, isAlive) }, label !== undefined]
      }
      let replaced = null
      if (state.master) {
        const alive = typeof isAlive === 'function' ? Boolean(isAlive(state.master.sessionId, state.master.pid)) : true
        if (alive) {
          const holder = state.master
          throw new Error(
            `session-master: 主会话已被 ${holder.sessionId}${holder.label ? `（${holder.label}）` : ''}占用（自 ${holder.since}）。`
            + '不要抢占；请先 action=status 查看共享账本，并在必要时 action=message 联系对方。只有对方 action=release，或原进程/会话已经结束时才能 claim。',
          )
        }
        replaced = { sessionId: state.master.sessionId, label: state.master.label ?? null, since: state.master.since ?? null }
      }
      state.master = { sessionId, label: label ?? null, since: now, pid: context.pid ?? null }
      return [{ ok: true, action: 'claim', master: masterView(state, sessionId, isAlive), ...(replaced ? { replaced } : {}) }, true]
    }

    case 'release': {
      if (!state.master) return [{ ok: true, action: 'release', released: false, note: '当前没有主会话' }, false]
      if (state.master.sessionId !== sessionId) {
        throw new Error('session-master: 只有当前主会话可以 release')
      }
      state.master = null
      return [{ ok: true, action: 'release', released: true }, true]
    }

    case 'task_add': {
      if (state.tasks.length >= MAX_TASKS) throw new Error(`session-master: 任务数量达到上限 ${MAX_TASKS}，请先清理已完成任务`)
      const title = textArg(args, 'title', { required: true, max: 200 })
      const description = textArg(args, 'description', { max: 4000 }) ?? null
      const owner = textArg(args, 'owner', { max: 80 }) ?? null
      state.counters.task += 1
      const task = {
        id: `T${state.counters.task}`,
        title,
        description,
        status: 'open',
        owner,
        by: sessionId,
        createdAt: now,
        updatedAt: now,
        notes: [],
      }
      state.tasks.push(task)
      return [{ ok: true, action: 'task_add', task: taskView(task) }, true]
    }

    case 'task_update': {
      const id = normId(args)
      const task = findTask(state, id)
      let changed = false
      if (args.status !== undefined) {
        const status = normStatus(args.status)
        if (task.status !== status) {
          task.status = status
          if (status === 'done') {
            task.completedBy = sessionId
            task.completedAt = now
          }
          changed = true
        }
      }
      if (args.title !== undefined) {
        const title = textArg(args, 'title', { required: true, max: 200 })
        if (task.title !== title) { task.title = title; changed = true }
      }
      if (args.description !== undefined) {
        const description = textArg(args, 'description', { max: 4000 }) ?? null
        if ((task.description ?? null) !== description) { task.description = description; changed = true }
      }
      if (args.owner !== undefined) {
        const owner = textArg(args, 'owner', { max: 80 }) ?? null
        if ((task.owner ?? null) !== owner) { task.owner = owner; changed = true }
      }
      const note = textArg(args, 'note', { max: 2000 })
      if (note !== undefined && note !== '') {
        task.notes.push({ by: sessionId, at: now, text: note })
        if (task.notes.length > 20) task.notes = task.notes.slice(-20)
        changed = true
      }
      if (changed) task.updatedAt = now
      return [{ ok: true, action: 'task_update', changed, task: taskView(task) }, changed]
    }

    case 'question_add': {
      if (state.questions.length >= MAX_QUESTIONS) throw new Error(`session-master: 问题数量达到上限 ${MAX_QUESTIONS}`)
      const questionText = textArg(args, 'question', { required: true, max: 2000 })
      const owner = textArg(args, 'owner', { max: 80 }) ?? null
      state.counters.question += 1
      const question = {
        id: `Q${state.counters.question}`,
        question: questionText,
        status: 'open',
        owner,
        by: sessionId,
        createdAt: now,
        answer: null,
        answeredBy: null,
        answeredAt: null,
      }
      state.questions.push(question)
      return [{ ok: true, action: 'question_add', question: questionView(question) }, true]
    }

    case 'question_answer': {
      const id = normId(args)
      const question = findQuestion(state, id)
      const answer = textArg(args, 'answer', { required: true, max: 4000 })
      question.answer = answer
      question.status = 'answered'
      question.answeredBy = sessionId
      question.answeredAt = now
      return [{ ok: true, action: 'question_answer', question: questionView(question) }, true]
    }

    case 'message': {
      const text = textArg(args, 'text', { required: true, max: 2000 })
      const to = textArg(args, 'to', { max: 120 }) ?? null
      state.counters.message += 1
      const message = { id: `M${state.counters.message}`, from: sessionId, to: to || null, text, at: now, readBy: [] }
      state.messages.push(message)
      if (state.messages.length > MAX_MESSAGES) state.messages = state.messages.slice(-MAX_MESSAGES)
      return [{ ok: true, action: 'message', message: { id: message.id, to: message.to, at: message.at } }, true]
    }

    case 'inbox': {
      const peek = args.peek === true
      const unread = unreadFor(state, sessionId)
      const shown = unread.slice(0, INBOX_LIMIT)
      if (!peek) {
        for (const message of shown) message.readBy.push(sessionId)
      }
      return [{
        ok: true,
        action: 'inbox',
        peek,
        messages: shown.map((message) => ({ id: message.id, from: message.from, to: message.to ?? null, text: message.text, at: message.at })),
        remaining: Math.max(0, unread.length - shown.length),
        markedRead: !peek && shown.length > 0,
      }, !peek && shown.length > 0]
    }

    case 'brief': {
      return [{
        ok: true,
        action: 'brief',
        brief: state.brief ? { text: state.brief.text, by: state.brief.by ?? null, at: state.brief.at ?? null } : null,
      }, false]
    }

    case 'brief_set': {
      requireMaster(state, sessionId)
      const text = textArg(args, 'brief', { required: true, max: 20000 })
      state.brief = { text, by: sessionId, at: now }
      return [{ ok: true, action: 'brief_set', brief: state.brief }, true]
    }

    case 'handover': {
      return [{
        ok: true,
        action: 'handover',
        handover: state.handover ? { text: state.handover.text, by: state.handover.by ?? null, at: state.handover.at ?? null } : null,
      }, false]
    }

    case 'handover_set': {
      requireMaster(state, sessionId)
      const text = textArg(args, 'handover', { required: true, max: 20000 })
      state.handover = { text, by: sessionId, at: now }
      return [{ ok: true, action: 'handover_set', handover: state.handover }, true]
    }

    default:
      throw new Error(`session-master: 未知 action ${action}`)
  }
}

/** list actions never take the write lock and never create files. */
function readAction(state, action, args, context) {
  const { sessionId, isAlive } = context
  switch (action) {
    case 'status':
      return statusView(state, context.dir, sessionId, isAlive)

    case 'task_list': {
      const all = args.all === true
      const hidden = all ? [] : state.tasks.filter((task) => task.status === 'done' || task.status === 'dropped')
      const tasks = (all ? state.tasks : state.tasks.filter((task) => task.status !== 'done' && task.status !== 'dropped'))
      return {
        ok: true,
        action: 'task_list',
        all,
        hiddenDoneOrDropped: hidden.length,
        total: state.tasks.length,
        tasks: tasks.map((task) => taskView(task, { compact: true })),
      }
    }

    case 'question_list': {
      const all = args.all === true
      const open = state.questions.filter((question) => question.status === 'open')
      return {
        ok: true,
        action: 'question_list',
        all,
        open: open.length,
        total: state.questions.length,
        questions: (all ? state.questions : open).map((question) => questionView(question, { compact: true })),
      }
    }

    default:
      throw new Error(`session-master: 未知 action ${action}`)
  }
}

const READ_ACTIONS = new Set(['status', 'task_list', 'question_list'])

/**
 * Run one ledger action.
 * @param {string} dir absolute ledger directory
 * @param {{sessionId: string, pid?: number, action: string, args?: object, isAlive?: (sessionId: string, pid?: number) => boolean}} request
 */
export async function runAction(dir, request) {
  const { sessionId, pid = null, action, args = {}, isAlive } = request
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session-master: 缺少会话身份 sessionId')
  if (!ACTIONS.includes(action)) throw new Error(`session-master: 未知 action ${action}`)
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('session-master: 参数必须是对象')

  const context = { dir, sessionId, pid, isAlive }

  if (READ_ACTIONS.has(action)) {
    const state = await loadState(dir)
    return readAction(state, action, args, context)
  }

  return withLock(dir, async () => {
    const state = await loadState(dir)
    const [result, dirty] = applyAction(state, action, args, context)
    if (dirty) await saveState(dir, state)
    return result
  })
}

/** Read-only helpers for tests and other callers. */
export { loadState }
