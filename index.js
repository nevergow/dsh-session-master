/**
 * dsh-session-master — a project-scoped, cross-session coordination ledger for
 * DeepSeek Harness. One host tool (`session_master`) edits a small JSON ledger
 * inside the working directory; a generated LEDGER.md mirrors it for humans.
 *
 * Inspiration: lsliwko/session-master-kit. DSH already ships subagents,
 * worktrees, goals and the per-session Timeline task tree, so this plugin only
 * adds what those lack: state shared between *separate* sessions of one project.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ACTIONS, TASK_STATUSES, resolveLedgerDir, runAction } from './lib/ledger.js'

export const name = 'dsh-session-master'
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

const SECTION_ORDER = 2950
const SECTION_NAME = 'session-master:ledger'

function configValue(field) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    try {
      return field.get()
    } catch {
      return undefined
    }
  }
  return field
}

function readOptions(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const dir = configValue(raw.dir)
  return {
    dir: typeof dir === 'string' && dir.trim() !== '' ? dir.trim() : undefined,
    prompt: configValue(raw.prompt) !== false,
  }
}

/** Whether the session recorded as master can still be holding the lock. */
function masterLooksAlive(ctx, sessionId, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true
  if (pid === process.pid) {
    try {
      const agents = ctx.get('agents')
      return agents?.get?.(sessionId) !== undefined
    } catch {
      return true
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const TOOL_DESCRIPTION = [
  '项目级跨会话协调账本（多个 DSH 会话共享，绑定当前工作目录；与只属于当前会话的 timeline/goals 不同）。需要与其他会话协作时使用：',
  'status: 只读概览（主会话、brief、未完成任务与问题、未读消息数）。',
  'claim(label?) 成为主会话 / release 释放；被活跃会话占用时不能抢占。',
  'task_add(title, description?, owner?) / task_update(id, status?, owner?, note?, title?, description?) / task_list(all?)；状态 open|doing|blocked|done|dropped。',
  'question_add(question, owner?) / question_answer(id, answer) / question_list(all?)。',
  'message(text, to?)：发消息，to 省略为广播；inbox(peek?) 读取并标记自己的未读消息。',
  'brief / brief_set(brief)；handover / handover_set(handover)，写入需主会话。',
  '典型流程：新会话先 status；需要协调时 claim；claim 后 brief_set 写清目标与约束；过程中用任务/问题/消息；结束前 handover_set。任务/问题/消息 id 自动生成（T1/Q1/M1）。',
].join('\n')

const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ACTIONS, description: '要执行的操作。' },
    id: { type: 'string', description: '任务 id（T1）或问题 id（Q1），用于 task_update / question_answer。' },
    title: { type: 'string', description: '任务标题（task_add 必填，task_update 可选）。' },
    description: { type: 'string', description: '任务说明；task_update 传空字符串可清空。' },
    owner: { type: 'string', description: '负责人标签（任务/问题）；task_update 传空字符串可清空。' },
    status: { type: 'string', enum: TASK_STATUSES, description: 'task_update 的新任务状态。' },
    note: { type: 'string', description: 'task_update 要向任务追加的进度备注。' },
    question: { type: 'string', description: 'question_add 的问题正文。' },
    answer: { type: 'string', description: 'question_answer 的回答正文。' },
    text: { type: 'string', description: 'message 的消息正文。' },
    to: { type: 'string', description: 'message 的收件会话 id（action=status 的 me 字段就是本会话 id）；省略为广播。' },
    peek: { type: 'boolean', description: 'inbox 为 true 时只查看不标记已读，默认 false。' },
    brief: { type: 'string', description: 'brief_set 的项目简报：目标、规则、验收标准、关键路径。' },
    handover: { type: 'string', description: 'handover_set 的交接记录：已完成什么、下一步、阻塞与注意事项。' },
    label: { type: 'string', description: 'claim 的主会话标签（如 planner）。' },
    all: { type: 'boolean', description: 'task_list / question_list 为 true 时包含已完成/已关闭条目，默认 false。' },
  },
  required: ['action'],
  additionalProperties: false,
}

export function apply(ctx, config) {
  const options = readOptions(config)
  const resolveDir = (cwd) => resolveLedgerDir(cwd, options.dir)

  const tool = {
    name: 'session_master',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined) throw new Error('session_master 需要一个调用它的会话（exec.agent 缺失）')
      const sessionId = typeof agent.id === 'string' && agent.id !== '' ? agent.id : agent.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session_master 取不到当前会话 id')
      const session = agent.session
      const cwd = ctx.workingDirectory.get(session)
      const dir = resolveDir(cwd)
      const { action, ...rest } = args ?? {}
      return runAction(dir, {
        sessionId,
        pid: process.pid,
        action,
        args: rest,
        isAlive: (holder, holderPid) => masterLooksAlive(ctx, holder, holderPid),
      })
    },
  }

  ctx.effect(() => ctx.tools.register(tool), 'session-master: session_master tool')

  if (options.prompt) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      interpolate: false,
      text: (assemble) => {
        const session = assemble?.session
        if (session === undefined) return ''
        try {
          const dir = resolveDir(ctx.workingDirectory.get(session))
          if (!existsSync(join(dir, 'state.json'))) return ''
          return `项目的共享协调账本 session-master 已有数据（${dir}）。跨会话协作时用 session_master 工具：先 action=status 看主会话、brief、待办与未读消息；需要成为协调者就 claim；消息用 message/inbox；结束前用 handover_set 留交接。timeline 任务树和 goals 只属于当前会话，不能代替这个共享账本。`
        } catch {
          return ''
        }
      },
    }), 'session-master: shared ledger pointer')
  }
}
