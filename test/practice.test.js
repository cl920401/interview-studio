import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOperations } from '../lib/operations.js'
import { registerRpc } from '../lib/rpc.js'

const go = { bankId: 'golang', questionId: 'golang-071' }
const java = { bankId: 'java', questionId: 'java-045' }
const rating = { attemptId: 'try-1', result: 'partial', note: '漏了具体例子' }

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'interview-self-practice-'))
  const log = path.join(dir, 'insights', 'practice-log.jsonl')
  const records = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  let ops
  function reopen() {
    ops?.dispose()
    ops = createOperations({ config: { dataDir: dir }, getSpeech() { assert.fail('unexpected speech service') } })
    return ops
  }
  t.after(async () => {
    ops?.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })
  return { ops: reopen(), reopen, dir, log, records }
}

test('owner can practice a precise preset without importing or logging until save', async t => {
  const { ops, log, records } = await fixture(t)
  let call
  const ctx = {
    inject: (_, fn) => fn(ctx), effect: fn => fn(),
    connection: { rpc: { handle: (_, fn) => { call = fn; return () => {} } } },
  }
  registerRpc(ctx, ops)
  const invoke = (name, input, kind = 'owner') => call(name, input, undefined, { principal: { kind } })
  for (const route of ['practice.get', 'practice.save']) {
    const denied = await invoke(route, { ...go, ...rating }, 'guest')
    assert.equal(denied.error.code, 'interview-workbench/forbidden')
  }
  const res = await invoke('practice.get', go)
  assert.equal(res.ok, true)
  const initial = res.value
  assert.equal(initial.question, (await ops.presetQuestion(go)).question)
  assert.equal(initial.answer, (await ops.presetQuestion(go)).answer)
  assert.notEqual(initial.answer, (await ops.presetQuestion(java)).answer)
  assert.ok(initial.answer.length > 0)
  assert.equal(initial.count, 0)
  assert.equal(initial.previous, null)
  assert.equal(initial.record, null)
  assert.equal((await ops.listQuestions()).total, 0)
  await assert.rejects(fs.stat(log), { code: 'ENOENT' })
  const saved = await invoke('practice.save', { ...go, ...rating })
  assert.equal(saved.ok, true)
  const { record, state, previous, count } = saved.value
  assert.equal(count, 1)
  assert.equal(record.mastery, 'ok')
  assert.equal(state.recordId, record.id)
  assert.equal(state.practiced, true)
  assert.equal(state.inMine, true)
  assert.equal(previous.note, rating.note)
  assert.equal(previous.result, rating.result)
  assert.equal((await records()).length, 1)
  const mine = (await invoke('practice.get', { questionId: record.id })).value
  assert.deepEqual(mine.previous, previous)
  assert.equal(mine.answer, initial.answer)
  assert.equal((await invoke('practice.get', java)).value.count, 0)
})

test('long personal questions, missing answers and old logs work without changing plans or weaknesses', async t => {
  const { ops, reopen, records } = await fixture(t)
  const text = '如何排查？'.repeat(28) + ' 请从第一步开始说。'
  const { item } = await ops.upsertQuestion({ text, outline: '先确认影响范围' })
  const loc = { questionId: item.id }
  const prep = await ops.createPrep({ role: '现场支持' })
  const { item: weakness } = await ops.upsertWeakness({ topic: '故障排查' })
  await ops.setPlan({ id: prep.id, items: [{ title: '演练排查', weaknessIds: [weakness.id] }] })
  await ops.recordPractice({ result: 'pass', questionIds: [item.id], note: '旧日志' })
  const read = await ops.getPractice(loc)
  assert.equal(read.question, text)
  assert.equal(read.outline, item.outline)
  assert.equal(read.answer, '')
  assert.equal(read.previous.note, '旧日志')
  assert.equal(read.count, 1)
  const saved = await ops.savePractice({ ...loc, ...rating, result: 'fail', weaknessIds: [weakness.id], prepId: prep.id })
  assert.equal(saved.record.mastery, 'weak')
  assert.equal(saved.count, 2)
  assert.equal(saved.state, null)
  assert.deepEqual((await records()).at(-1).weaknessIds, [])
  assert.equal((await ops.listWeaknesses()).items[0].status, 'open')
  assert.equal((await ops.getPlan({ id: prep.id })).plan.items[0].done, false)
  const after = await reopen().getPractice(loc)
  assert.deepEqual(after.previous, saved.previous)
  assert.equal(after.count, 2)
})

test('concurrent retries and replays after restart never double count or revert a newer rating', async t => {
  const { ops, reopen, records } = await fixture(t)
  const request = { ...go, ...rating }
  const results = await Promise.all(Array.from({ length: 8 }, () => ops.savePractice(request)))
  assert.equal((await ops.listQuestions()).total, 1)
  assert.ok(results.every(r => r.count === 1 && r.record.id === results[0].record.id))
  const latest = await ops.savePractice({ ...go, attemptId: 'try-2', result: 'pass', note: '能讲清楚了' })
  const restarted = reopen()
  const replay = await restarted.savePractice(request)
  assert.equal(replay.record.mastery, 'strong')
  assert.deepEqual(replay.previous, latest.previous)
  assert.equal(replay.count, 2)
  await assert.rejects(restarted.savePractice({ ...request, result: 'fail' }), { code: 'attempt-conflict' })
  await assert.rejects(restarted.savePractice({ ...request, ...java }), { code: 'attempt-conflict' })
  assert.equal((await records()).length, 2)
  assert.equal((await restarted.listQuestions()).total, 1)
})

test('merging keeps both histories and unlinking keeps them on the personal question', async t => {
  const { ops } = await fixture(t)
  const { item } = await ops.upsertQuestion({ text: '说说反射在 Go 中怎么用', outline: '举一个例子' })
  const mine = { questionId: item.id }
  await ops.savePractice({ ...mine, ...rating })
  await ops.savePractice({ ...go, result: 'pass', attemptId: 'try-2', note: '举了例子' })
  await ops.linkQuestionPreset({ ...mine, bankId: go.bankId, presetQuestionId: go.questionId })
  const merged = await ops.getPractice(mine)
  assert.equal(merged.question, item.text)
  assert.equal(merged.count, 2)
  assert.equal(merged.previous.note, '举了例子')
  assert.equal(merged.record.mastery, 'strong')
  const fromBank = await ops.getPractice(go)
  assert.notEqual(fromBank.question, item.text)
  assert.equal(fromBank.outline, item.outline)
  assert.equal(fromBank.count, 2)
  await ops.unlinkQuestionPreset(mine)
  assert.equal((await ops.getPractice(mine)).count, 2)
  assert.equal((await ops.getPractice(go)).count, 0)
  const separate = await ops.savePractice({ ...go, ...rating, attemptId: 'try-3' })
  assert.equal(separate.count, 1)
  assert.equal((await ops.getPractice(mine)).count, 2)
})

test('a later manual assessment wins a merge even after the other question was edited', async t => {
  const { ops, reopen } = await fixture(t)
  const { item } = await ops.upsertQuestion({ text: 'Go 反射的使用场景' })
  const mine = { questionId: item.id }
  await ops.savePractice({ ...go, ...rating })
  await ops.savePractice({ ...mine, attemptId: 'try-2', result: 'pass' })
  await ops.markPresetQuestion({ ...go, mastery: 'weak' })
  await ops.upsertQuestion({ id: item.id, text: item.text, outline: '只改提纲' })
  const restarted = reopen()
  const link = { ...mine, bankId: go.bankId, presetQuestionId: go.questionId }
  assert.equal((await restarted.linkQuestionPreset(link)).record.mastery, 'weak')
  const after = await restarted.getPractice(go)
  assert.equal(after.count, 2)
  assert.equal(after.previous.result, 'pass')
  await restarted.unlinkQuestionPreset(mine)
  await restarted.savePractice({ ...go, attemptId: 'try-3', result: 'fail' })
  await restarted.setQuestionMastery({ id: item.id, mastery: 'ok' })
  assert.equal((await restarted.linkQuestionPreset(link)).record.mastery, 'ok')
})

test('saving a preset again after unlink starts a separate history and keeps the old question intact', async t => {
  const { ops, reopen } = await fixture(t)
  const first = await ops.savePractice({ ...go, ...rating })
  const mine = { questionId: first.record.id }
  await ops.unlinkQuestionPreset(mine)
  const restarted = reopen()
  assert.equal((await restarted.getPractice(go)).count, 0)
  const next = await restarted.savePractice({ ...go, attemptId: 'try-2', result: 'pass' })
  assert.equal(next.count, 1)
  assert.notEqual(next.record.id, mine.questionId)
  assert.equal((await restarted.getPractice(go)).count, 1)
  const original = await restarted.getPractice(mine)
  assert.equal(original.count, 1)
  assert.deepEqual(original.previous, first.previous)
  assert.equal(original.record.mastery, 'ok')
  assert.equal(original.record.preset, undefined)
  assert.equal((await restarted.listQuestions()).total, 2)
})

test('invalid requests do not add a question or create an attempt', async t => {
  const { ops, log } = await fixture(t)
  for (const patch of [
    { result: 'wrong' }, { questionId: '' }, { questionId: java.questionId }, { bankId: false },
    { attemptId: '' }, { attemptId: 42 }, { note: 'a'.repeat(501) }, { note: {} },
  ]) await assert.rejects(ops.savePractice({ ...go, ...rating, ...patch }))
  await assert.rejects(ops.getPractice({ questionId: 'qs-deleted' }), { code: 'not-found' })
  await assert.rejects(ops.savePractice({ questionId: 'qs-deleted', ...rating }), { code: 'not-found' })
  assert.equal((await ops.listQuestions()).total, 0)
  await assert.rejects(fs.stat(log), { code: 'ENOENT' })
})

test('a failed log write leaves a preset untouched and permits retry with the same attempt', async t => {
  const { ops, log, records } = await fixture(t)
  const req = { ...go, ...rating }
  const original = fs.appendFile
  const stub = t.mock.method(fs, 'appendFile', async (file, ...args) => {
    if (file === log) throw new Error('disk full')
    return await original(file, ...args)
  })
  await assert.rejects(ops.savePractice(req), /disk full/)
  stub.mock.restore()
  assert.equal((await ops.listQuestions()).total, 0)
  assert.equal((await ops.savePractice(req)).count, 1)
  assert.equal((await records()).length, 1)
})

test('practice reuses existing follow-ups, criteria and complete historical attempts', async t => {
  const { ops, dir, log, reopen } = await fixture(t)
  const { item } = await ops.upsertQuestion({ text: '怎样协调一次跨团队排查？' })
  const file = path.join(dir, 'insights', 'questions.json')
  const questions = JSON.parse(await fs.readFile(file, 'utf8'))
  const materials = { followups: ['如何安排优先级？'], criteria: '说明如何确认影响范围' }
  Object.assign(questions.items[0], materials)
  await fs.writeFile(file, JSON.stringify(questions))
  const legacy = { at: '2026-12-01T09:00:00Z', questionIds: [item.id], result: 'partial', note: '缺少业务视角' }
  await fs.writeFile(log, '{broken\n' + JSON.stringify({ ...legacy, result: 'unknown' }) + '\n' + JSON.stringify(legacy))
  const loc = { questionId: item.id }
  const view = await ops.getPractice(loc)
  assert.deepEqual(view.followups, materials.followups)
  assert.equal(view.criteria, materials.criteria)
  assert.equal(view.previous.note, legacy.note)
  assert.equal(view.count, 1)
  await ops.savePractice({ ...loc, ...rating })
  assert.equal((await reopen().getPractice(loc)).count, 2)
})

test('failed save keeps earlier mastery and practice log even after writing a partial line', async t => {
  const { ops, log, records } = await fixture(t)
  const original = fs.appendFile
  await ops.savePractice({ ...go, ...rating, result: 'pass' })
  const stub = t.mock.method(fs, 'appendFile', async (file, data) => {
    if (file === log) {
      await original(file, data.slice(0, 20))
      throw new Error('disk full')
    }
    await original(file, data)
  })
  const req = { ...go, ...rating, attemptId: 'try-2', result: 'fail' }
  await assert.rejects(ops.savePractice(req), /disk full/)
  stub.mock.restore()
  const prior = await ops.getPractice(go)
  assert.equal(prior.record.mastery, 'strong')
  assert.equal(prior.count, 1)
  assert.equal((await ops.savePractice(req)).count, 2)
  assert.equal((await records()).length, 2)
})
