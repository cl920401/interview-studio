import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOperations } from '../lib/operations.js'
import { registerCommands } from '../lib/commands.js'
import { registerRpc } from '../lib/rpc.js'
import { registerTools } from '../lib/tools.js'

const utc = { timeZone: 'UTC' }

async function reflectionRefs(ops) {
  return await Promise.all(['java', 'golang'].map(async bankId => {
    const { items } = await ops.presetQuestions({ bankId, query: '什么是反射' })
    const match = items.find(item => item.question.endsWith('什么是反射？'))
    assert.ok(match, bankId)
    return { bankId, questionId: match.id }
  }))
}

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interview-today-'))
  let ops
  const reopen = () => {
    ops?.dispose()
    ops = createOperations({ config: { dataDir }, getSpeech: () => assert.fail('unexpected microphone request') })
    return ops
  }
  reopen()
  t.after(async () => {
    ops.dispose()
    await fs.rm(dataDir, { recursive: true, force: true })
  })
  let handler, tool
  const ctx = {
    inject: (_, fn) => fn(ctx), effect: fn => fn(),
    connection: { rpc: { handle: (_, fn) => { handler = fn; return () => {} } } },
    tools: { register(def) { if (def.name === 'interview_prep') tool = def; return () => {} } },
  }
  registerRpc(ctx, ops)
  registerTools(ctx, ops)
  const rpc = (name, args, kind = 'owner') => handler(name, args, undefined, { principal: { kind } })
  return { ops, reopen, rpc, tool, dataDir }
}

test('the prep command uses the same active job as today unless explicitly overridden', async t => {
  const { ops } = await fixture(t)
  let invoke
  const ctx = {
    inject: (_, fn) => fn(ctx), effect: fn => fn(),
    commands: { register(def) { if (def.name === 'interview-prep') invoke = def.handler; return () => {} } },
  }
  registerCommands(ctx, ops)
  const prompts = []
  const send = rawInput => invoke({ rawInput, agent: { followup: msg => prompts.push(msg.content[0].text) } })
  const first = await ops.createPrep({ role: '上次面试', interviewAt: '2020-01-01' })
  assert.equal((await send('')).kind, 'error')
  assert.equal(prompts.length, 0)
  const nearest = await ops.createPrep({ role: '最近面试', interviewAt: '2099-01-01' })
  const later = await ops.createPrep({ role: '稍后面试', interviewAt: '2099-02-02' })
  await send('')
  assert.ok(prompts.at(-1).includes(nearest.id))
  await ops.selectTodayPrep({ prepId: later.id })
  await send('')
  assert.ok(prompts.at(-1).includes(later.id))
  assert.match(prompts.at(-1), /questionRefs/)
  await send(first.id)
  assert.ok(prompts.at(-1).includes(first.id))
  assert.equal((await ops.getToday()).prepId, later.id)
})

test('today selection is owner-only, persists independently of chat and falls back when unavailable', async t => {
  const { ops, rpc, reopen } = await fixture(t)
  for (const name of ['today.get', 'today.select', 'prep.linkPractice']) {
    assert.equal((await rpc(name, {}, 'guest')).error.code, 'interview-workbench/forbidden')
  }
  const empty = (await rpc('today.get', utc)).value
  assert.equal(empty.prep, null)
  assert.deepEqual(empty.choices, [])
  const { id } = await ops.createPrep({ role: '目标岗位' })
  const nearest = await ops.createPrep({ role: '最近面试', interviewAt: '2099-01-01' })
  for (let i = 0; i < 6; i++) await ops.createPrep({ role: '其他' + i, interviewAt: '2099-02-02' })
  const initial = (await rpc('today.get', utc)).value
  assert.equal(initial.choices.length, 8)
  assert.equal(initial.prep.id, nearest.id)
  const [picked] = await Promise.all([
    rpc('today.select', { prepId: id }), ops.bindSession({ sessionId: 'work' }),
  ])
  assert.deepEqual(picked.value, { prepId: id })
  assert.equal((await ops.getSettings()).sessionId, 'work')
  await ops.clearSession()
  const restarted = reopen()
  const saved = await restarted.getToday(utc)
  assert.equal(saved.selectedPrepId, id)
  assert.equal(saved.prep.id, id)
  assert.equal(saved.days, null)
  await restarted.selectTodayPrep({ prepId: '' })
  assert.equal((await restarted.getToday(utc)).prepId, nearest.id)
  await restarted.selectTodayPrep({ prepId: id })
  await restarted.updatePrep({ id, status: 'done' })
  await assert.rejects(restarted.selectTodayPrep({ prepId: id }), { code: 'invalid-status' })
  await assert.rejects(restarted.selectTodayPrep({ prepId: 'pr-unknown' }), { code: 'not-found' })
  const fallback = await restarted.getToday(utc)
  assert.equal(fallback.prepId, nearest.id)
  assert.ok(!fallback.choices.some(prep => prep.id === id))
  await restarted.selectTodayPrep({ prepId: nearest.id })
  await restarted.removeItem({ id: nearest.id })
  assert.notEqual((await restarted.getToday(utc)).prepId, nearest.id)
})

test('a tool-generated plan links exact personal and same-title preset questions without preloading answers or importing', async t => {
  const { ops, tool, rpc, dataDir } = await fixture(t)
  const [java, go] = await reflectionRefs(ops)
  const refsSchema = tool.parameters.properties.items.items.properties.questionRefs
  assert.deepEqual(refsSchema.items.required, ['questionId'])
  assert.equal(refsSchema.maxItems, 10)
  const { item } = await ops.upsertQuestion({
    text: '如何避免超时后重复下单？', outline: '不能提前泄露的个人提纲',
    source: { interviewId: 'iv-20261201-test', company: '另一家公司', quote: '面试原始引文' },
  })
  const mine = { questionId: item.id }
  const { id } = await tool.execute({ action: 'create', role: '后端' })
  const date = new Date().toISOString().slice(0, 10)
  const questionRefs = [java, go, mine]
  const { plan } = await tool.execute({ action: 'save_plan', id, items: [
    { type: 'practice', date, title: '口述三题', questionRefs, minutes: 20 },
    { type: 'recite', date, title: '项目讲述', minutes: 5 },
    { type: 'review', date, title: '复习资料', minutes: 30, done: true },
    { type: 'mock', date: '2099-01-01', title: '模拟面试' },
  ] })
  const itemId = plan.items[0].id
  assert.deepEqual((await tool.execute({ action: 'get', id })).plan.items[0].questionRefs, questionRefs)
  assert.ok(!Object.hasOwn(await ops.getPlan({ id }), 'practice'))
  const detail = (await rpc('prep.plan', { id, practice: true, ...utc })).value
  assert.equal(detail.date, date)
  assert.deepEqual(detail.practice[itemId].linked.map(target => target.ref), questionRefs)
  assert.equal(detail.practice[itemId].linked[0].mastery, '', 'unrated presets have no assessment yet')
  const today = (await rpc('today.get', utc)).value
  assert.equal(today.date, date)
  assert.equal(today.remaining, 2)
  assert.equal(today.minutes, 25)
  assert.deepEqual(today.candidates[0].ref, mine)
  assert.equal(today.candidates[0].taskId, itemId)
  const payload = JSON.stringify([detail, today])
  assert.ok(!payload.includes('不能提前泄露的个人提纲'))
  assert.ok(!payload.includes('面试原始引文'))
  assert.ok(!payload.includes('"answer":'))
  assert.equal((await ops.listQuestions()).total, 1)
  await assert.rejects(fs.stat(path.join(dataDir, 'insights', 'practice-log.jsonl')), { code: 'ENOENT' })
  await ops.savePractice({ ...go, result: 'pass', attemptId: 'try-go' })
  assert.equal((await ops.getToday(utc)).remaining, 2)
  assert.equal((await ops.getPlan({ id })).plan.items[0].done, false)
  await ops.togglePlanItem({ id, itemId, done: true })
  const after = await ops.getToday(utc)
  assert.equal(after.remaining, 1)
  assert.equal(after.minutes, 5)
  assert.ok(!after.candidates.some(target => target.taskId === itemId))
})

test('manual association and checkmarks survive stale regeneration and concurrent links use previousRefs', async t => {
  const { ops, rpc, tool, reopen } = await fixture(t)
  const [java, go] = await reflectionRefs(ops)
  const { id } = await ops.createPrep({ role: 'Go' })
  const { plan } = await ops.setPlan({ id, items: [{ title: '反射', type: 'practice', questionRefs: [java] }] })
  const itemId = plan.items[0].id
  const args = { id, itemId, questionRefs: [go], previousRefs: [java] }
  const [linked, stale] = await Promise.all([
    rpc('prep.linkPractice', args), rpc('prep.linkPractice', { ...args, questionRefs: [] }),
    ops.togglePlanItem({ id, itemId, done: true }),
  ])
  assert.ok(linked.ok)
  assert.equal(stale.error.code, 'plan-conflict')
  await tool.execute({ action: 'save_plan', id, items: plan.items })
  const recent = (await tool.execute({ action: 'get', id })).plan.items[0]
  assert.equal(recent.done, true)
  assert.deepEqual(recent.questionRefs, [go])
  for (const key of Object.keys(recent)) assert.ok(Object.hasOwn(tool.parameters.properties.items.items.properties, key))
  await ops.linkPlanPractice({ id, itemId, previousRefs: [go], questionRefs: [] })
  const restarted = reopen()
  const saved = await restarted.setPlan({ id, items: [recent] })
  assert.deepEqual(saved.plan.items[0].questionRefs, [])
  assert.equal(saved.plan.items[0].done, true)
})

test('legacy tasks can be linked in place and resolve a merged personal ID without rewriting the plan', async t => {
  const { ops, reopen } = await fixture(t)
  const [java] = await reflectionRefs(ops)
  const { id } = await ops.createPrep({ role: 'Java' })
  const itemId = 'pl-legacy'
  const timeZone = 'Pacific/Kiritimati'
  const date = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date())
  await ops.store.update(id, prep => {
    prep.plan.items = [{ id: itemId, date, title: '复习反射', type: 'practice', minutes: 20, done: false }]
  })
  const old = await ops.getPlan({ id, timeZone, practice: true })
  assert.equal(old.date, date)
  assert.deepEqual(old.practice[itemId].linked, [])
  const { record } = await ops.supplementPresetQuestion(java)
  const previousRef = { questionId: record.id }
  await ops.linkPlanPractice({ id, itemId, previousRefs: [], questionRefs: [previousRef] })
  const { item } = await ops.upsertQuestion({ text: '讲一讲你在项目里如何使用反射' })
  await ops.linkQuestionPreset({ questionId: item.id, bankId: java.bankId, presetQuestionId: java.questionId })
  const restarted = reopen()
  const today = await restarted.getToday({ timeZone })
  const plan = await restarted.getPlan({ id, practice: true, timeZone })
  assert.equal(today.date, date)
  assert.deepEqual(plan.plan.items[0].questionRefs, [previousRef])
  assert.deepEqual(today.candidates[0].ref, { questionId: item.id })
  assert.deepEqual(plan.practice[itemId].linked[0].ref, today.candidates[0].ref)
  assert.equal((await restarted.getPractice(today.candidates[0].ref)).question, item.text)
})

test('plan associations validate exact keys atomically and support cleaning up deleted questions separately', async t => {
  const { ops } = await fixture(t)
  const [java, go] = await reflectionRefs(ops)
  const { id } = await ops.createPrep({ role: 'Go' })
  const { plan } = await ops.setPlan({ id, items: [{ title: '复习', type: 'practice' }] })
  const itemId = plan.items[0].id
  const link = questionRefs => ops.linkPlanPractice({ id, itemId, questionRefs })
  for (const input of [null, {}, [null], [{ questionId: '' }], [{ ...go, bankId: 'java' }],
    [go, go], [go, { questionId: 'qs-missing' }], [go, { ...java, answer: '不应写入' }], Array(11).fill(go)]) {
    await assert.rejects(link(input))
  }
  await assert.rejects(ops.linkPlanPractice({ id, itemId: 'pl-missing', questionRefs: [go] }), { code: 'not-found' })
  await assert.rejects(ops.setPlan({ id, items: [{ title: '无效', questionRefs: [{ questionId: 'qs-missing' }] }] }))
  assert.deepEqual((await ops.getPlan({ id })).plan, plan)
  const first = { questionId: (await ops.upsertQuestion({ text: '手工例题甲' })).item.id }
  const second = { questionId: (await ops.upsertQuestion({ text: '手工例题乙' })).item.id }
  await link([go, first, second])
  await ops.removeQuestion({ id: first.questionId })
  await ops.removeQuestion({ id: second.questionId })
  const detail = await ops.getPlan({ id, practice: true })
  assert.deepEqual(detail.practice[itemId].missing, [first, second])
  assert.deepEqual(detail.practice[itemId].linked.map(target => target.ref), [go])
  await link([go, second])
  await link([java])
  const restored = await ops.getPlan({ id, practice: true })
  assert.deepEqual(restored.practice[itemId].missing, [])
  assert.deepEqual(restored.practice[itemId].linked[0].ref, java)
})
