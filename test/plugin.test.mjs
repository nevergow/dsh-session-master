import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTIONS } from '../lib/ledger.js'
import { apply, inject, name } from '../index.js'

function makeHarness(cwd) {
  const agents = new Map()
  const state = { tools: new Map(), sections: new Map() }
  const ctx = {
    tools: {
      register(tool) {
        assert.equal(state.tools.has(tool.name), false, 'tool registered twice')
        state.tools.set(tool.name, tool)
        return () => state.tools.delete(tool.name)
      },
    },
    workingDirectory: { get: () => cwd },
    systemPrompt: {
      section(section) {
        state.sections.set(section.name, section)
        return () => state.sections.delete(section.name)
      },
    },
    effect(fn) {
      return fn()
    },
    get(service) {
      if (service !== 'agents') return undefined
      return { get: (id) => agents.get(id) }
    },
  }
  return { ctx, agents, state }
}

async function withHarness(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-session-master-plugin-'))
  try {
    return await fn(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

const execAs = (id) => ({ agent: { id, session: { id } } })

test('plugin exports and registration contract', async () => {
  await withHarness(async (cwd) => {
    assert.equal(name, 'dsh-session-master')
    assert.deepEqual(inject, ['tools', 'workingDirectory', 'systemPrompt'])
    const { ctx, state } = makeHarness(cwd)
    apply(ctx, {})

    assert.deepEqual([...state.tools.keys()], ['session_master'])
    const tool = state.tools.get('session_master')
    assert.equal(tool.name, 'session_master')
    assert.equal(tool.parameters.type, 'object')
    assert.deepEqual(tool.parameters.required, ['action'])
    assert.deepEqual(tool.parameters.properties.action.enum, ACTIONS)
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(tool.output.schema.type, 'object')

    const rendered = tool.output.render({}, { ok: true, action: 'status' })
    assert.equal(rendered.length, 1)
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(JSON.parse(rendered[0].text), { ok: true, action: 'status' })
  })
})

test('tool executes against the session working directory and the prompt appears after first write', async () => {
  await withHarness(async (cwd) => {
    const { ctx, state, agents } = makeHarness(cwd)
    apply(ctx, {})
    const tool = state.tools.get('session_master')
    const section = state.sections.get('session-master:ledger')
    assert.ok(section)
    assert.equal(section.order, 2950)
    assert.equal(section.interpolate, false)
    assert.equal(section.text({ session: { id: 'session-A' } }), '')

    agents.set('session-A', { id: 'session-A' })
    const claimed = await tool.execute({ action: 'claim', label: 'planner' }, execAs('session-A'))
    assert.equal(claimed.master.sessionId, 'session-A')
    assert.equal(claimed.master.alive, true)
    assert.equal(claimed.master.mine, true)

    await assert.rejects(tool.execute({ action: 'claim' }, execAs('session-B')), /主会话已被 session-A（planner）占用/u)
    const status = await tool.execute({ action: 'status' }, execAs('session-B'))
    assert.equal(status.master.alive, true)
    assert.equal(status.master.mine, false)

    const prompt = section.text({ session: { id: 'session-B' } })
    assert.match(prompt, /session_master/u)
    assert.match(prompt, /^项目?的?共享协调账本/u)
    assert.ok(prompt.includes(join(cwd, '.dsh', 'session-master')))
    assert.equal(section.text({}), '')

    const added = await tool.execute({ action: 'task_add', title: 'from plugin' }, execAs('session-A'))
    assert.equal(added.task.id, 'T1')
    const stored = JSON.parse(await readFile(join(cwd, '.dsh', 'session-master', 'state.json'), 'utf8'))
    assert.equal(stored.tasks[0].title, 'from plugin')

    await assert.rejects(tool.execute({ action: 'bogus' }, execAs('session-A')), /未知 action/u)
    await assert.rejects(tool.execute({ action: 'status' }, {}), /exec\.agent/u)
  })
})

test('a master session that is no longer registered can be replaced; other live pids block claim', async () => {
  await withHarness(async (cwd) => {
    const { ctx, state, agents } = makeHarness(cwd)
    apply(ctx, {})
    const tool = state.tools.get('session_master')

    agents.set('session-A', { id: 'session-A' })
    await tool.execute({ action: 'claim' }, execAs('session-A'))

    const denied = await tool.execute({ action: 'claim' }, execAs('session-B'))
      .then(() => null, (error) => error)
    assert.match(denied.message, /占用/u)

    agents.delete('session-A')
    const taken = await tool.execute({ action: 'claim' }, execAs('session-B'))
    assert.equal(taken.master.sessionId, 'session-B')
    assert.equal(taken.replaced.sessionId, 'session-A')
  })
})

test('dir config must stay inside the project; prompt:false disables the section', async () => {
  await withHarness(async (cwd) => {
    const { ctx, state } = makeHarness(cwd)
    apply(ctx, { dir: 'custom-ledger', prompt: false })
    assert.equal(state.sections.size, 0)
    const tool = state.tools.get('session_master')
    const added = await tool.execute({ action: 'task_add', title: 'custom dir' }, execAs('session-A'))
    assert.equal(added.task.id, 'T1')
    await access(join(cwd, 'custom-ledger', 'state.json'))

    const bad = makeHarness(cwd)
    apply(bad.ctx, { dir: '../outside' })
    await assert.rejects(
      bad.state.tools.get('session_master').execute({ action: 'status' }, execAs('session-A')),
      /必须位于工作目录内的子目录/u,
    )
  })
})
