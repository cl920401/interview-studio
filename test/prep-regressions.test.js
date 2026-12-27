import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOperations } from '../lib/operations.js'
import { registerCommands } from '../lib/commands.js'
import { registerTools } from '../lib/tools.js'

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-prep-'))
  const ops = createOperations({ config: { dataDir: path.join(dir, 'data') }, getSpeech: () => null })
  t.after(async () => {
    ops.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const commands = {}
  const tools = {}
  const parameters = {}
  const messages = []
  const host = {
    inject: (_, fn) => fn(host), effect: fn => fn(),
    commands: { register(def) { commands[def.name] = def.handler; return () => {} } },
    tools: { register(def) { tools[def.name] = def.execute; parameters[def.name] = def.parameters; return () => {} } },
  }
  registerCommands(host, ops)
  registerTools(host, ops)
  const invoke = (command, rawInput) => commands[command]({ rawInput, agent: { followup: msg => messages.push(msg) } })
  const resume = async title => {
    const file = path.join(dir, title + '.md')
    await fs.writeFile(file, title)
    return (await ops.importResume({ path: file, title })).item.id
  }
  return { ops, prep: tools.interview_prep, prepSchema: parameters.interview_prep, invoke, messages, resume }
}

test('an analyzed JD without separate company or role fields can start prep', async t => {
  const { ops, invoke, messages } = await fixture(t)
  const { item } = await ops.importJd({ text: '甲公司招聘 Go 后端工程师', title: '招聘公告' })
  await ops.saveDocument({ id: item.id, doc: 'analysis', text: '关注并发' })
  const result = await invoke('interview-prep', item.id)
  assert.equal(result.kind, 'success')
  const { items } = await ops.list({ kind: 'prep' })
  assert.equal(items.length, 1)
  assert.equal(items[0].jdId, item.id)
  assert.match(items[0].title, /招聘公告/)
  assert.equal(items[0].company, '')
  assert.equal(messages.length, 1)
  await assert.rejects(ops.createPrep({}), { code: 'missing-argument' })
  await assert.rejects(ops.createPrep({ jdId: items[0].id }), { code: 'invalid-kind' })
})

test('prep.get returns plan IDs alongside the default document, including when no document exists', async t => {
  const { prep, prepSchema } = await fixture(t)
  const { id } = await prep({ action: 'create', company: '乙公司' })
  const saved = await prep({ action: 'save_plan', id, items: [{ title: '幂等' }, { title: '幂等' }] })
  const empty = await prep({ action: 'get', id })
  assert.equal(empty.doc, null)
  assert.deepEqual(empty.plan.items.map(it => it.id), saved.plan.items.map(it => it.id))
  await prep({ action: 'save_document', id, doc: 'outline', text: '# 大纲' })
  const itemId = saved.plan.items[1].id
  const checked = await prep({ action: 'toggle_plan_item', id, itemId, done: true })
  const read = await prep({ action: 'get', id })
  assert.equal(read.doc, 'outline')
  assert.equal(read.text, '# 大纲')
  assert.equal(read.plan.items[1].id, itemId)
  assert.equal(read.plan.items[1].done, true)
  const inputFields = prepSchema.properties.items.items.properties
  for (const item of read.plan.items) {
    for (const key of Object.keys(item)) assert.ok(Object.hasOwn(inputFields, key), key)
  }
  const refreshed = await prep({ action: 'save_plan', id, items: [
    { ...read.plan.items[1], title: '幂等复习' },
    { title: '幂等' },
  ] })
  assert.equal(refreshed.plan.items[0].doneAt, checked.plan.items[1].doneAt)
  assert.equal(refreshed.plan.items[0].done, true)
  assert.equal(refreshed.plan.items[1].done, false)
})

test('regenerating from a stale plan cannot overwrite newer user checkmarks', async t => {
  const { prep } = await fixture(t)
  const { id } = await prep({ action: 'create', role: '后端' })
  const saved = await prep({ action: 'save_plan', id, items: [{ title: '任务 A' }, { title: '任务 B', done: true }] })
  for (const entry of saved.plan.items) {
    await prep({ action: 'toggle_plan_item', id, itemId: entry.id, done: !entry.done })
  }
  const refreshed = await prep({ action: 'save_plan', id, items: saved.plan.items.map(({ id, title, done }) => ({ id, title, done })) })
  assert.deepEqual(refreshed.plan.items.map(it => it.done), [true, false])
  assert.ok(refreshed.plan.items[0].doneAt)
  assert.equal(refreshed.plan.items[1].doneAt, null)
})

test('same-company history excludes unrelated employers and stays empty for unknown company', async t => {
  const { ops, prep } = await fixture(t)
  for (const company of ['甲', '乙', '']) {
    const { item } = await ops.importNotes({ company, role: '后端', text: '问题' })
    await ops.saveDocument({ id: item.id, doc: 'analysis', text: company + '公司分析' })
  }
  const history = async company => (await prep({ action: 'context', company })).sameCompanyInterviews
  assert.deepEqual((await history('乙')).map(it => it.company), ['乙'])
  assert.deepEqual(await history('丙'), [])
  assert.deepEqual(await history(''), [])
})

test('targeted mocks use the prep resume ahead of the default and respect an explicit choice', async t => {
  const { ops, invoke, prep, resume } = await fixture(t)
  const unbound = await ops.createPrep({ role: '设计' })
  const a = await resume('Go 后端')
  const { item: jd } = await ops.importJd({ company: '甲', text: '招聘后端' })
  const target = await ops.createPrep({ jdId: jd.id })
  const b = await resume('UI 设计')
  await ops.setDefaultResume({ id: b })
  for (const id of [target.id, jd.id]) {
    assert.equal((await invoke('mock-interview', id)).kind, 'success')
    const [draft] = (await ops.list({ kind: 'mock' })).items
    const context = await prep({ action: 'mock_context', mockId: draft.id })
    assert.equal(context.resume.id, a)
    assert.equal(context.prep.id, target.id)
  }
  assert.equal((await ops.createMock({ prepId: target.id, resumeId: b })).resumeId, b)
  assert.equal((await ops.createMock({ prepId: unbound.id })).resumeId, b)
})

test('a deleted resume binding cannot silently select another resume', async t => {
  const { ops, prep, resume } = await fixture(t)
  const a = await resume('Go 后端')
  const target = await ops.createPrep({ company: '甲' })
  const draft = await ops.createMock({ prepId: target.id })
  const b = await resume('UI 设计')
  await ops.setDefaultResume({ id: b })
  await ops.removeItem({ id: a })
  const context = await prep({ action: 'context', prepId: target.id })
  assert.equal(context.resume, null)
  assert.match(context.resumeWarning, /简历/)
  const mockContext = await prep({ action: 'mock_context', mockId: draft.id })
  assert.equal(mockContext.resume, null)
  assert.match(mockContext.resumeWarning, /简历/)
  await assert.rejects(ops.createMock({ prepId: target.id }), { code: 'not-found' })
  assert.equal((await ops.requireItem(draft.id)).status, 'draft')
  assert.equal((await ops.createMock({ prepId: target.id, resumeId: b })).resumeId, b)
})

test('mock_context exposes the focus chosen when a mock was created', async t => {
  const { prep } = await fixture(t)
  const focus = '队列削峰'
  const mock = await prep({ action: 'create_mock', focus })
  const context = await prep({ action: 'mock_context', mockId: mock.id })
  assert.equal(context.mock.focus, focus)
})

test('create_mock with only a prep ID inherits the bound JD and focus, with explicit overrides', async t => {
  const { ops, prep } = await fixture(t)
  const { item: jd } = await ops.importJd({ company: '甲', text: 'Go 订单系统' })
  const { item: other } = await ops.importJd({ company: '乙', text: '界面设计' })
  const target = await ops.createPrep({ jdId: jd.id, focus: '队列削峰' })
  const draft = await prep({ action: 'create_mock', prepId: target.id })
  const context = await prep({ action: 'mock_context', mockId: draft.id })
  assert.equal(context.jd?.id, jd.id)
  assert.equal(context.mock.focus, target.focus)
  const explicit = await prep({ action: 'create_mock', prepId: target.id, jdId: other.id, focus: '交互细节' })
  assert.equal(explicit.jdId, other.id)
  assert.equal(explicit.focus, '交互细节')
})
