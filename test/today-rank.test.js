import test from 'node:test'
import assert from 'node:assert/strict'
import { buildToday, localDate, planPractice } from '../lib/today.js'

const now = new Date('2026-12-31T16:20:00Z')
const timeZone = 'Asia/Shanghai'
const date = '2027-01-01'
const prep = (id, interviewAt, items = []) => ({ id, interviewAt, status: 'planned', plan: { items } })
const task = (id, extra = {}) => ({ id, title: '任务' + id, type: 'practice', date, minutes: 15, ...extra })
const today = context => buildToday({ now, timeZone, ...context })
const ref = questionId => ({ questionId })
const question = (id, text, extra = {}) => ({ id, text, mastery: 'weak', ...extra })

test('today uses the requested time zone across midnight and DST, including date-only interview dates', () => {
  assert.equal(localDate(now, timeZone), date)
  assert.equal(localDate(now, 'America/New_York'), '2026-12-31')
  assert.equal(localDate(now, 'bad/timezone'), localDate(now))
  const result = today({
    now: new Date('2027-03-14T04:50:00Z'), timeZone: 'America/New_York',
    preps: [prep('after-dst', '2027-03-15T00:05:00-04:00')],
  })
  assert.equal(result.date, '2027-03-13')
  assert.equal(result.days, 2)
  const dateOnly = today({ timeZone: 'America/New_York', preps: [prep('today', '2026-12-31')] })
  assert.equal(dateOnly.days, 0)
  assert.equal(dateOnly.prepId, 'today')
})

test('an explicit open prep wins, otherwise compare actual times, skip expired or closed interviews and fall back to undated', () => {
  const finished = { ...prep('done', '2027-01-01T00:21+08:00'), status: 'done' }
  const undated = prep('undated', '')
  const past = prep('past', '2027-01-01T00:19:59')
  const upcoming = prep('upcoming', '2027-01-01T00:25+08:00')
  const later = prep('later', '2026-12-31T16:30Z')
  const preps = [finished, undated, past, later, upcoming]
  for (const selectedPrepId of ['', 'done', 'deleted']) {
    const result = today({ preps, selectedPrepId })
    assert.equal(result.prepId, 'upcoming')
    assert.equal(result.selectedPrepId, '')
    assert.equal(result.days, 0)
  }
  for (const selectedPrepId of ['past', 'later', 'undated']) {
    const result = today({ preps, selectedPrepId })
    assert.equal(result.prepId, selectedPrepId)
    assert.equal(result.selectedPrepId, selectedPrepId)
  }
  const fallback = today({ preps: [finished, undated, past] })
  assert.equal(fallback.prepId, 'undated')
  assert.equal(fallback.days, null)
  assert.deepEqual(today({ preps: [finished, past] }), {
    date, prepId: '', selectedPrepId: '', days: null, tasks: [], remaining: 0, minutes: 0, candidates: [],
  })
})

test('today counts only unfinished local-date tasks without treating reads, recitals and finished tasks as drills', () => {
  const items = [
    task('yesterday', { date: '2026-12-31' }), task('tomorrow', { date: '2027-01-02' }), task('undated', { date: '' }),
    task('read', { type: 'review', topics: ['幂等'], minutes: 10 }),
    task('recite', { type: 'recite', topics: ['幂等'] }),
    task('finished', { done: true, questionRefs: [ref('q')] }),
  ]
  const result = today({ preps: [prep('p', '', items)], questions: [question('q', '如何保证幂等性？')] })
  assert.deepEqual(result.tasks.map(row => row.id), ['read', 'recite', 'finished'])
  assert.equal(result.remaining, 2)
  assert.equal(result.minutes, 25)
  assert.deepEqual(result.candidates, [])
})

test('explicit unmastered interview questions come first with cross-role attribution and no spoilers', () => {
  const full = '高峰期如何确保订单不被重复提交？'.repeat(8)
  const preset = { bankId: 'bank', questionId: 'bank-01' }
  const questions = [
    question('q-manual', '如何限流？', { outline: '保密' }),
    question('q-real', full, {
      mastery: 'ok', mergedQuestionIds: ['q-old'], sourceRefs: [{ interviewId: 'iv-1', quote: '保密' }],
      preset: { ...preset, bankTitle: '交易题库' }, outline: '保密',
    }),
    question('q-strong', '什么是事务？', { mastery: 'strong', sourceRefs: [{ interviewId: 'iv-1' }] }),
  ]
  const items = [task('p-1', { questionRefs: [ref('q-manual'), ref('q-strong'), ref('q-old'), preset] })]
  const selected = { ...prep('p', '', items), company: '甲', role: '数据库工程师' }
  const context = {
    questions, interviews: [{ id: 'iv-1', company: '乙公司', role: '后端工程师' }],
    presetStems: { byKey: new Map([['bank:bank-01', { question: '预置题干', answer: '保密', bankTitle: '交易题库' }]]) },
  }
  const result = today({ preps: [selected], ...context })
  assert.deepEqual(result.candidates.map(row => row.ref), [ref('q-real'), ref('q-manual'), ref('q-strong')])
  const first = result.candidates[0]
  assert.equal(first.question, full)
  assert.match(first.source, /跨岗位.*乙公司.*后端工程师/)
  assert.match(first.reason, /真题/)
  assert.equal(first.taskId, 'p-1')
  assert.equal(first.mastery, 'ok')
  assert.doesNotMatch(JSON.stringify(result), /保密/)
  const choices = planPractice({ prep: selected, ...context })['p-1']
  assert.equal(choices.linked.length, 3)
  assert.equal(choices.linked[1].mastery, 'strong')
  assert.deepEqual(choices.missing, [])
  assert.deepEqual(choices.suggestions, [])
})

test('identically named preset questions keep separate IDs, mastery and missing links', () => {
  const refs = [{ bankId: 'a', questionId: 'q' }, { bankId: 'b', questionId: 'q' }]
  const lost = [ref('gone'), { bankId: 'x', questionId: 'q' }]
  const selected = prep('p', '', [task('p-1', { questionRefs: [...refs, ...lost] })])
  const byKey = new Map(refs.map(r => [r.bankId + ':q', { question: '同名题', bankTitle: '题库' + r.bankId }]))
  const context = {
    presetStems: { byKey }, presetProgress: { items: { 'a:q': { mastery: 'strong' } } },
    questions: [question('q-b', '个人题干', { preset: { ...refs[1], bankTitle: '题库b' }, mastery: 'ok' })],
  }
  const result = planPractice({ prep: selected, ...context })['p-1']
  assert.deepEqual(result.linked.map(row => row.ref), refs)
  assert.deepEqual(result.missing, lost)
  assert.deepEqual(result.linked.map(row => row.mastery), ['strong', 'ok'])
  assert.match(result.linked[1].source, /题库b/)
  assert.equal(result.linked[1].question, '同名题')
  assert.deepEqual(today({ preps: [selected], ...context }).candidates.map(row => row.ref), [refs[1], refs[0]])
})


test('legacy practice tasks suggest matching open weaknesses, exact evidence and topics without rewriting the plan', () => {
  const selected = prep('p', '', [task('legacy', { topics: ['Redis'], weaknessIds: ['wk-a', 'wk-b'] })])
  const before = structuredClone(selected)
  const context = {
    questions: [
      question('topic', 'Redis 热点如何处理？', { sourceRefs: [{ interviewId: 'mk-2', company: '甲' }] }),
      question('evidence', '怎样保证多次收到同一个请求时只扣一次库存？', { sourceRefs: [{ interviewId: 'iv-3', quote: '原问句' }] }),
      question('irrelevant', '同一场另一个问题', { sourceRefs: [{ interviewId: 'iv-3', quote: '其它问句' }] }),
      question('weak', '如何保证订单幂等？'),
      question('mastered', '怎样防止死锁？'),
      question('done', '什么是订单幂等？', { mastery: 'strong' }),
    ],
    weaknesses: [
      { id: 'wk-a', topic: '订单幂等', status: 'open', evidence: [{ interviewId: 'iv-3', quote: '原问句' }] },
      { id: 'wk-b', topic: '死锁', status: 'mastered' },
    ],
  }
  const result = planPractice({ prep: selected, ...context }).legacy
  assert.deepEqual(result.linked, [])
  assert.deepEqual(result.suggestions.map(row => row.ref.questionId), ['evidence', 'weak', 'topic'])
  assert.match(result.suggestions[0].reason, /订单幂等/)
  assert.match(result.suggestions[1].source, /个人整理/)
  assert.match(result.suggestions[2].source, /模拟面试/)
  assert.deepEqual(today({ preps: [selected], ...context }).candidates, result.suggestions)
  assert.deepEqual(selected, before)
})

test('a weakness needs a real link to the selected position, and weak evidence alone does not make a question match', () => {
  const selected = { ...prep('p', ''), company: '甲', role: '支付后端' }
  const context = {
    preps: [selected],
    interviews: [{ id: 'iv-current', company: '甲', role: '支付后端' }, { id: 'iv-other', company: '甲', role: '翻译' }],
    questions: [
      question('role', '上次实际问过什么？', { sourceRefs: [{ interviewId: 'iv-current' }] }),
      question('other', '怎样做同声传译？', { sourceRefs: [{ interviewId: 'iv-other' }] }),
      question('weak', '如何做到订单幂等？'),
      question('noise', '如何避免热点？'),
    ],
    weaknesses: [
      { topic: '订单幂等', evidence: [{ interviewId: 'iv-current' }] },
      { topic: '热点', evidence: [{ interviewId: 'iv-other' }] },
    ],
  }
  const result = today(context)
  assert.deepEqual(result.candidates.map(row => row.ref.questionId), ['weak', 'role'])
  assert.equal(result.candidates[0].taskId, '')
  assert.match(result.candidates[0].reason, /订单幂等/)
  assert.deepEqual(today({ ...context, preps: [prep('another', '')] }).candidates, [])
})

test('avoid loose term matches and bound the number of unique recommendations', () => {
  const selected = prep('p', '', [task('legacy', { topics: ['Go', 'Java', 'C++', '索引失效'] })])
  const questions = [question('a', 'MongoDB 是什么？'), question('b', 'JavaScript 原型链'), question('c', 'C 内存管理')]
  assert.deepEqual(today({ preps: [selected], questions }).candidates, [])
  questions.push(question('plus', '如何排查 C++ 内存错误？'), question('index', 'MySQL索引失效的场景？'))
  for (let n = 0; n < 25; n++) questions.push(question('q' + n, 'Go 问题' + n))
  const result = today({ preps: [selected], questions })
  assert.equal(result.candidates.length, 12)
  assert.deepEqual(result.candidates.slice(0, 2).map(row => row.ref.questionId), ['plus', 'index'])
})


test('a still-upcoming interview in the repeated DST hour wins over an earlier wall time that already passed', () => {
  const result = today({
    now: new Date('2027-11-07T01:50:00-04:00'), timeZone: 'America/New_York',
    preps: [
      prep('expired', '2027-11-07T01:30:00-04:00'),
      prep('second-hour', '2027-11-07T01:10:00-05:00'),
      prep('first-hour', '2027-11-07T01:55:00-04:00'),
    ],
  })
  assert.equal(result.prepId, 'first-hour')
  assert.equal(result.days, 0)
})

test('retry a mastered explicit link only after unmastered alternatives, without attributing a mock to a real interview', () => {
  const preset = { bankId: 'bank', questionId: '01' }
  const selected = {
    ...prep('p', '', [task('today', { questionRefs: [preset] })]),
    company: '甲', focus: '缓存，队列',
  }
  const result = today({
    preps: [selected],
    questions: [
      question('mastered', '排查慢查询', {
        preset, sourceRefs: [{ interviewId: 'mk-3', company: '乙' }], mastery: 'strong',
      }),
      question('available', '如何缓解队列堆积？'),
    ],
    presetStems: { byKey: new Map([['bank:01', { bankTitle: 'SQL题库', question: '慢查询' }]]) },
  })
  assert.deepEqual(result.candidates.map(row => row.ref), [ref('available'), preset])
  assert.match(result.candidates[0].reason, /备战重点.*队列/)
  assert.match(result.candidates[1].source, /跨岗位.*模拟面试.*乙.*SQL题库/)
  assert.doesNotMatch(result.candidates[1].reason, /真题/)
})


test('picker preserves all original refs and stems while practice deduplicates the merged record', () => {
  const preset = { bankId: 'bank', questionId: '01' }
  const questionRefs = [ref('old'), preset, ref('new')]
  const selected = prep('p', '', [task('t', { questionRefs })])
  const context = {
    prep: selected,
    questions: [question('new', '个人题干', { preset, mergedQuestionIds: ['old'], outline: '隐藏提纲' })],
    presetStems: { byKey: new Map([['bank:01', { bankTitle: '示例题库', question: '预置题干', answer: '隐藏答案' }]]) },
  }
  const result = planPractice(context).t
  assert.deepEqual(result.linked.map(row => row.ref), [ref('new')])
  assert.deepEqual(result.originals.map(row => row.ref), questionRefs)
  assert.deepEqual(result.originals.map(row => row.question), ['个人题干', '预置题干', '个人题干'])
  assert.match(result.originals[1].source, /示例题库/)
  assert.deepEqual(result.missing, [])
  assert.doesNotMatch(JSON.stringify(result), /隐藏/)
})

test('deleted links do not assign an unrelated replacement to the task on the overview or in the plan', () => {
  const selected = prep('p', '', [task('missing', { topics: ['幂等'], questionRefs: [ref('gone')] })])
  const questions = [question('other', '如何保证幂等性？')]
  const detail = planPractice({ prep: selected, questions }).missing
  assert.deepEqual(detail.missing, [ref('gone')])
  assert.deepEqual(detail.suggestions, [])
  assert.deepEqual(today({ preps: [selected], questions }).candidates, [])
  const independent = today({ preps: [{ ...selected, focus: '幂等' }], questions })
  assert.equal(independent.candidates[0].taskId, '')
})

test('open weaknesses outrank ordinary links but keep explicit task identity and the selected preset stem', () => {
  const preset = { bankId: 'bank', questionId: '01' }
  const selected = {
    ...prep('p', '', [
      task('by-topic', { weaknessIds: ['w'] }),
      task('explicit', { questionRefs: [ref('manual'), ref('done'), preset, ref('real')] }),
    ]),
    company: '乙',
  }
  const result = today({
    preps: [selected],
    questions: [
      question('manual', '事务'),
      question('other', '锁竞争？'),
      question('linked', '幂等性？', { preset }),
      question('done', '事务隔离级别', { mastery: 'strong' }),
      question('real', '消息队列', { sourceRefs: [{ interviewId: 'iv-1', company: '甲' }] }),
    ],
    weaknesses: [
      { id: 'w', topic: '幂等' },
      { id: 'w2', topic: '锁竞争', evidence: [{ company: '乙' }] },
    ],
    presetStems: { byKey: new Map([['bank:01', { bankTitle: '示例题库', question: '如何保证幂等？' }]]) },
  })
  assert.deepEqual(result.candidates.map(row => row.ref), [ref('real'), preset, ref('other'), ref('manual'), ref('done')])
  assert.equal(result.candidates[1].taskId, 'explicit')
  assert.equal(result.candidates[1].question, '如何保证幂等？')
  assert.match(result.candidates[1].reason, /薄弱点/)
  assert.equal(result.candidates[2].taskId, '')
})
