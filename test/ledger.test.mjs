import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, utimes, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTIONS, resolveLedgerDir, runAction } from '../lib/ledger.js'

const A = 'session-aaaaaaaa'
const B = 'session-bbbbbbbb'
const C = 'session-cccccccc'

async function withLedger(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-master-'))
  const dir = join(root, 'ledger')
  try {
    return await fn(dir, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const alwaysAlive = () => true
const neverAlive = () => false

test('resolveLedgerDir keeps the ledger inside the working directory', () => {
  const root = '/tmp/project'
  assert.equal(resolveLedgerDir(root, undefined), '/tmp/project/.dsh/session-master')
  assert.equal(resolveLedgerDir(root, 'custom/ledger'), '/tmp/project/custom/ledger')
  assert.throws(() => resolveLedgerDir(root, '../outside'), /必须位于工作目录内的子目录/u)
  assert.throws(() => resolveLedgerDir(root, '/etc/dsh'), /必须位于工作目录内的子目录/u)
  assert.throws(() => resolveLedgerDir(root, '.'), /必须位于工作目录内的子目录/u)
  assert.equal(resolveLedgerDir(root, '/tmp/project/abs-ledger'), '/tmp/project/abs-ledger')
})

test('claim: second live session cannot steal the master lock; release hands it over', async () => {
  await withLedger(async (dir) => {
    const claimA = await runAction(dir, { sessionId: A, pid: 111, action: 'claim', args: { label: 'planner' }, isAlive: alwaysAlive })
    assert.equal(claimA.master.sessionId, A)
    assert.equal(claimA.master.label, 'planner')
    assert.equal(claimA.master.mine, true)

    await assert.rejects(
      runAction(dir, { sessionId: B, pid: 222, action: 'claim', isAlive: alwaysAlive }),
      /主会话已被/u,
    )
    // claiming again by the holder is idempotent and can update the label
    const again = await runAction(dir, { sessionId: A, pid: 111, action: 'claim', args: { label: 'planner-2' }, isAlive: alwaysAlive })
    assert.equal(again.alreadyMaster, true)
    assert.equal(again.master.label, 'planner-2')

    const released = await runAction(dir, { sessionId: A, pid: 111, action: 'release', isAlive: alwaysAlive })
    assert.equal(released.released, true)
    assert.equal((await runAction(dir, { sessionId: B, action: 'status', isAlive: alwaysAlive })).master, null)

    const claimB = await runAction(dir, { sessionId: B, pid: 222, action: 'claim', isAlive: alwaysAlive })
    assert.equal(claimB.master.sessionId, B)

    // only the holder may release
    await assert.rejects(runAction(dir, { sessionId: A, action: 'release', isAlive: alwaysAlive }), /只有当前主会话/u)
  })
})

test('claim: a dead master session can be replaced', async () => {
  await withLedger(async (dir) => {
    await runAction(dir, { sessionId: A, pid: 111, action: 'claim', args: { label: 'old' }, isAlive: alwaysAlive })
    const taken = await runAction(dir, { sessionId: B, pid: 222, action: 'claim', isAlive: neverAlive })
    assert.equal(taken.master.sessionId, B)
    assert.equal(taken.replaced.sessionId, A)
    assert.equal(taken.replaced.label, 'old')
    assert.equal(typeof taken.replaced.since, 'string')
    const status = await runAction(dir, { sessionId: C, action: 'status', isAlive: alwaysAlive })
    assert.equal(status.master.sessionId, B)
    assert.equal(status.master.alive, true)
    assert.equal(status.master.mine, false)
  })
})

test('tasks: add, update, notes and status filters', async () => {
  await withLedger(async (dir) => {
    const added = await runAction(dir, { sessionId: A, action: 'task_add', args: { title: 'Write ledger', description: 'file backed' } })
    assert.equal(added.task.id, 'T1')
    assert.equal(added.task.status, 'open')
    const done = await runAction(dir, { sessionId: B, action: 'task_update', args: { id: 't1', status: 'done', note: 'done in 30 min' } })
    assert.equal(done.task.status, 'done')
    assert.equal(done.task.notes.length, 1)
    assert.equal(done.task.notes[0].by, B)

    const second = await runAction(dir, { sessionId: A, action: 'task_add', args: { title: 'Second', owner: 'reviewer' } })
    assert.equal(second.task.id, 'T2')

    const open = await runAction(dir, { sessionId: A, action: 'task_list', args: {} })
    assert.deepEqual(open.tasks.map((task) => task.id), ['T2'])
    assert.equal(open.hiddenDoneOrDropped, 1)

    const all = await runAction(dir, { sessionId: A, action: 'task_list', args: { all: true } })
    assert.deepEqual(all.tasks.map((task) => task.id), ['T1', 'T2'])

    const cleared = await runAction(dir, { sessionId: A, action: 'task_update', args: { id: 'T2', owner: '', description: '' } })
    assert.equal(cleared.task.owner, null)
    assert.equal(cleared.task.description, null)

    await assert.rejects(runAction(dir, { sessionId: A, action: 'task_update', args: { id: 'T9', status: 'doing' } }), /没有找到任务/u)
    await assert.rejects(runAction(dir, { sessionId: A, action: 'task_update', args: { id: 'T2', status: 'weird' } }), /status 只能是/u)
    await assert.rejects(runAction(dir, { sessionId: A, action: 'task_add', args: {} }), /缺少参数 title/u)

    const status = await runAction(dir, { sessionId: A, action: 'status' })
    assert.equal(status.tasks.length, 1)
    assert.equal(status.counts.openTasks, 1)
  })
})

test('questions: add, answer and list', async () => {
  await withLedger(async (dir) => {
    const added = await runAction(dir, { sessionId: A, action: 'question_add', args: { question: 'Which port?', owner: 'ops' } })
    assert.equal(added.question.id, 'Q1')
    const list = await runAction(dir, { sessionId: A, action: 'question_list' })
    assert.equal(list.questions.length, 1)
    assert.equal(list.questions[0].status, 'open')

    const answered = await runAction(dir, { sessionId: B, action: 'question_answer', args: { id: 'Q1', answer: '61067' } })
    assert.equal(answered.question.status, 'answered')
    assert.equal(answered.question.answeredBy, B)
    assert.equal(answered.question.answer, '61067')

    assert.equal((await runAction(dir, { sessionId: A, action: 'question_list' })).questions.length, 0)
    assert.equal((await runAction(dir, { sessionId: A, action: 'question_list', args: { all: true } })).questions.length, 1)
    await assert.rejects(runAction(dir, { sessionId: A, action: 'question_answer', args: { id: 'Q7', answer: 'x' } }), /没有找到问题/u)
  })
})

test('messages: broadcast and direct delivery, unread tracking, peek', async () => {
  await withLedger(async (dir) => {
    await runAction(dir, { sessionId: A, action: 'message', args: { text: 'build is broken' } })
    const direct = await runAction(dir, { sessionId: A, action: 'message', args: { text: 'only for B', to: B } })
    assert.equal(direct.message.to, B)

    // sender does not see its own messages as unread
    assert.equal((await runAction(dir, { sessionId: A, action: 'inbox' })).messages.length, 0)
    // C sees only the broadcast
    const cInbox = await runAction(dir, { sessionId: C, action: 'inbox' })
    assert.equal(cInbox.messages.length, 1)
    assert.equal(cInbox.messages[0].text, 'build is broken')
    assert.equal(cInbox.markedRead, true)

    const peek = await runAction(dir, { sessionId: B, action: 'inbox', args: { peek: true } })
    assert.equal(peek.messages.length, 2)
    assert.equal(peek.markedRead, false)
    assert.equal((await runAction(dir, { sessionId: B, action: 'status' })).counts.unreadMessages, 2)

    const bInbox = await runAction(dir, { sessionId: B, action: 'inbox' })
    assert.deepEqual(bInbox.messages.map((message) => message.text), ['build is broken', 'only for B'])
    assert.equal((await runAction(dir, { sessionId: B, action: 'inbox' })).messages.length, 0)
    // C still unread: reading by B did not consume C's copy
    assert.equal((await runAction(dir, { sessionId: C, action: 'status' })).counts.unreadMessages, 0)
    await assert.rejects(runAction(dir, { sessionId: A, action: 'message', args: { text: '   ' } }), /不能为空/u)
  })
})

test('brief and handover are readable by all but writable only by the master', async () => {
  await withLedger(async (dir) => {
    await assert.rejects(runAction(dir, { sessionId: A, action: 'brief_set', args: { brief: 'goal' } }), /还没有主会话/u)
    await runAction(dir, { sessionId: A, action: 'claim', isAlive: alwaysAlive })
    await assert.rejects(runAction(dir, { sessionId: B, action: 'brief_set', args: { brief: 'goal' } }), /需要主会话/u)

    await runAction(dir, { sessionId: A, action: 'brief_set', args: { brief: 'Goal: ship v0.1' } })
    await runAction(dir, { sessionId: A, action: 'handover_set', args: { handover: 'Next: tag release' } })

    const seenByB = await runAction(dir, { sessionId: B, action: 'status' })
    assert.equal(seenByB.brief.text, 'Goal: ship v0.1')
    assert.equal(seenByB.handover.text, 'Next: tag release')
    assert.equal((await runAction(dir, { sessionId: B, action: 'handover' })).handover.by, A)
    assert.equal((await runAction(dir, { sessionId: B, action: 'brief' })).brief.text, 'Goal: ship v0.1')
    await assert.rejects(runAction(dir, { sessionId: B, action: 'handover_set', args: { handover: 'hijack' } }), /需要主会话/u)
  })
})

test('concurrent task_add calls are serialized and lose nothing', async () => {
  await withLedger(async (dir) => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => (
      runAction(dir, { sessionId: A, action: 'task_add', args: { title: `task ${index}` } })
    )))
    const ids = results.map((result) => result.task.id).sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)))
    assert.deepEqual(ids, Array.from({ length: 20 }, (_, index) => `T${index + 1}`))
    const all = await runAction(dir, { sessionId: A, action: 'task_list', args: { all: true } })
    assert.equal(all.tasks.length, 20)
  })
})

test('a stale lock file from a crashed process is cleared', async () => {
  await withLedger(async (dir) => {
    await runAction(dir, { sessionId: A, action: 'task_add', args: { title: 'first' } })
    const lockPath = join(dir, 'lock')
    await writeFile(lockPath, '999999 0\n', 'utf8')
    const old = new Date(Date.now() - 60_000)
    await utimes(lockPath, old, old)
    const added = await runAction(dir, { sessionId: A, action: 'task_add', args: { title: 'after crash' } })
    assert.equal(added.task.id, 'T2')
  })
})

test('state.json is the truth and LEDGER.md is a generated mirror', async () => {
  await withLedger(async (dir) => {
    await runAction(dir, { sessionId: A, action: 'claim', args: { label: 'planner' }, isAlive: alwaysAlive })
    await runAction(dir, { sessionId: A, action: 'task_add', args: { title: 'Write | docs', description: 'mirror check' } })
    await runAction(dir, { sessionId: A, action: 'question_add', args: { question: 'Ship it?' } })
    await runAction(dir, { sessionId: A, action: 'message', args: { text: 'ping' } })
    await runAction(dir, { sessionId: A, action: 'brief_set', args: { brief: 'Shared goal' } })
    await runAction(dir, { sessionId: A, action: 'handover_set', args: { handover: 'Next step' } })

    const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.equal(state.version, 1)
    assert.equal(state.tasks[0].title, 'Write | docs')
    assert.equal(state.tasks[0].description, 'mirror check')

    const mirror = await readFile(join(dir, 'LEDGER.md'), 'utf8')
    assert.match(mirror, /Shared goal/u)
    assert.match(mirror, /Next step/u)
    assert.match(mirror, /Write \\\| docs/u)
    assert.match(mirror, /Ship it\?/u)
    assert.match(mirror, /ping/u)
    assert.match(mirror, /planner/u)
  })
})

test('argument validation and corrupt state give actionable errors', async () => {
  await withLedger(async (dir) => {
    await assert.rejects(runAction(dir, { sessionId: A, action: 'nope' }), /未知 action/u)
    await assert.rejects(runAction(dir, { sessionId: '', action: 'status' }), /缺少会话身份/u)
    await assert.rejects(runAction(dir, { sessionId: A, action: 'task_add', args: { title: 42 } }), /必须是字符串/u)
    assert.ok(ACTIONS.includes('claim'))

    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'state.json'), '{ not json', 'utf8')
    await assert.rejects(runAction(dir, { sessionId: A, action: 'status' }), /不是有效的 JSON/u)
  })
})

test('read actions do not create ledger files', async () => {
  await withLedger(async (dir) => {
    const status = await runAction(dir, { sessionId: A, action: 'status' })
    assert.equal(status.ok, true)
    assert.equal(status.master, null)
    assert.equal(status.counts.openTasks, 0)
    await assert.rejects(readFile(join(dir, 'state.json'), 'utf8'), { code: 'ENOENT' })
    assert.equal((await runAction(dir, { sessionId: A, action: 'inbox' })).messages.length, 0)
  })
})
