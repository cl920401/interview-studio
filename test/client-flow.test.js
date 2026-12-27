import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import { registerCommands } from '../lib/commands.js'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const settle = () => new Promise(resolve => setImmediate(resolve))

// Exercise the plugin's registered slots with in-memory hooks and a deterministic clock.
function mount({ sessionDelay = 0, bound = '', createSession, browser, models } = {}) {
  const slots = {}, sent = [], bindings = [], jobs = [], calls = []
  const item = { id: 'iv-001', kind: 'interview', inputType: 'audio', docs: {} }
  const intervals = new Set()
  let plugin, effects = false, now = 0, readyAt = Infinity, state, hook
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useEffect(f) {
      if (!state) return effects && f()
      const index = hook++
      if (!effects) return
      state.cleanups.get(index)?.()
      state.cleanups.set(index, f())
    },
    useCallback: f => f,
    useMemo: f => f(),
    useRef: current => react.useState(() => ({ current }))[0],
    useSyncExternalStore: (_, get) => get(),
    useState(initial) {
      const values = state.values
      const index = hook++
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], v => { values[index] = typeof v === 'function' ? v(values[index]) : v }]
    },
  }
  const render = (fn, props) => {
    const instance = { values: [], cleanups: new Map() }
    const view = () => {
      state = instance
      hook = 0
      try { return fn(props) } finally { state = undefined }
    }
    view.unmount = () => {
      for (const dispose of instance.cleanups.values()) dispose?.()
      instance.cleanups.clear()
    }
    return view
  }
  const activate = sessionId => {
    effects = true
    slots['conversation.input.left']({ sessionId })
    effects = false
  }
  runInNewContext(source, {
    crypto: webcrypto,
    window: { ...browser, crypto: webcrypto, __ModuleLoader__: { load(mod) { plugin = mod.factory(() => react) } } },
    Date: class extends Date { static now() { return now } },
    setInterval(f) { intervals.add(f); return f },
    clearInterval: f => intervals.delete(f),
    setTimeout(f, ms) {
      if (ms === 6000) return // panel toast
      now += ms
      if (now >= readyAt) activate('new')
      f()
    },
  })
  const rpc = {
    'settings.get': () => ({ sessionId: bound }),
    'settings.bind': ({ sessionId }) => bindings.push(sessionId),
    'interview.importAudio': () => ({ item }),
    'weakness.list': () => ({ items: [] }),
    'items.list': () => ({ items: [item] }),
    'transcribe.list': () => jobs,
    'transcribe.start': () => {
      const job = { id: 'job-' + jobs.length, itemId: item.id, phase: 'queued' }
      jobs.unshift(job)
      return { job, item }
    },
  }
  plugin.apply({
    effect() {},
    locale: { bind: () => k => k },
    slots: { inject: (_, f) => f(), register: ({ name }, fn) => { slots[name] = fn } },
    get(name) {
      if (name === 'remote.models') return models
      if (createSession && name === 'sessions') return { create: createSession }
      if (createSession && name === 'workspaces') return { list: { getSnapshot: () => ({ items: [
        { workspaceId: 'other', sessionIds: [] }, { workspaceId: 'here', sessionIds: ['blank'] },
      ] }) } }
      if (name === 'connection') return { rpc: { call(_, key, args) {
        calls.push({ key, ...args })
        return { ok: true, value: rpc[key]?.(args) ?? {} }
      } } }
      if (name === 'uiWorkspace') return { startSession() { readyAt = now + sessionDelay } }
    },
    remote: { commands: { execute(session, line) {
      sent.push([session, line])
      return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
    } } },
  })
  const panel = render(slots.main)
  const content = () => panel().children.at(-1).children[0]
  effects = true
  slots['shell.overlay']()
  effects = false
  async function mountView(view) {
    effects = true
    try { view() } finally { effects = false }
    await settle()
  }
  async function tick(ms = 0) {
    now += ms
    for (const f of intervals) f()
    await settle()
  }
  return { item, jobs, sent, bindings, calls, activate, render, content, panel, rpc, mountView, tick }
}

function find(node, match) {
  if (!node?.children) return
  if (match(node)) return node
  return node.children.flat().map(child => find(child, match)).find(Boolean)
}
function click(render, label) {
  const button = find(render(), n => n.children[0] === label)
  assert.ok(button && !button.props.disabled, 'missing or disabled: ' + label)
  return button.props.onClick()
}

test('native session creation binds the returned id without reusing the open blank conversation', async () => {
  const requests = []
  const h = mount({ createSession: async options => { requests.push({ ...options }); return 'created' } })
  h.activate('blank')
  await h.content().props.send('/jd-analyze jd-1')
  assert.deepEqual(requests, [{ workspaceId: 'here' }])
  assert.deepEqual(h.bindings, ['created'])
  assert.deepEqual(h.sent, [['created', '/jd-analyze jd-1']])
})

test('new and rebind preserves the old binding on failure, then switches to a fresh session', async () => {
  let attempt = 0
  const h = mount({ bound: 'blank', createSession: async () => {
    if (++attempt === 1) throw new Error('creation failed')
    return 'replacement'
  } })
  let clears = 0
  h.rpc['settings.clear'] = () => { clears++ }
  await h.content().props.send('/jd-analyze jd-1')
  await click(h.panel, '新建并改绑')
  assert.equal(clears, 0)
  assert.deepEqual(h.bindings, [])
  await click(h.panel, '新建并改绑')
  assert.deepEqual(h.bindings, ['replacement'])
  await h.content().props.send('/jd-analyze jd-2')
  assert.deepEqual(h.sent, [['blank', '/jd-analyze jd-1'], ['replacement', '/jd-analyze jd-2']])
})

test('creating a work session waits for the new id, even if the old one remains mounted', async () => {
  const h = mount({ sessionDelay: 1500 })
  h.activate('old')
  await h.content().props.send('/jd-analyze jd-1')
  assert.deepEqual(h.bindings, ['new'])
  assert.deepEqual(h.sent, [['new', '/jd-analyze jd-1']])
})

test('session timeout never binds or dispatches to the old conversation', async () => {
  const h = mount({ sessionDelay: Infinity })
  h.activate('old')
  assert.equal(await h.content().props.send('/jd-analyze jd-2'), null)
  assert.deepEqual(h.bindings, [])
  assert.deepEqual(h.sent, [])
})

test('open bank counters and the personal outline follow unlink and re-link without reloading', async () => {
  const h = mount()
  const id = 'golang-001'
  const linked = { inMine: true, recordId: 'qs-1', mastery: 'ok', practiced: true, hasRealEvidence: true, askedCount: 1 }
  const unlinked = { inMine: false, recordId: null, mastery: 'weak', practiced: false, hasRealEvidence: false, askedCount: 0 }
  h.rpc['preset.questions'] = () => ({
    bank: { title: 'Go', questionCount: 1 }, sections: [], allTotal: 1, total: 1,
    masteryCounts: { ok: 1 }, inMineCount: 1, practicedCount: 1, realCount: 1,
    items: [{ id, question: 'Go question', ...linked }],
  })
  h.rpc['preset.question'] = () => ({ ...linked, outline: '个人提纲' })
  h.rpc['preset.unlink'] = () => ({ state: unlinked, record: { outline: '个人提纲' } })
  h.rpc['preset.supplement'] = () => ({ state: linked, record: { outline: '个人提纲' } })
  h.content().props.openTab('question')
  const tab = h.content()
  const questions = h.render(tab.type, tab.props)
  questions().children[0].props.openBank('golang', { expandedId: id })
  const bank = questions().children[0]
  const show = h.render(bank.type, bank.props)
  await h.mountView(show)
  const check = n => {
    const tree = show()
    assert.ok(find(tree, row => row.children[0] === `已补充 ${n} · 已练 ${n} · 真题出现 ${n} · 共 1 题`))
    assert.equal(Boolean(find(tree, row => row.children[0] === '个人提纲')), Boolean(n))
  }
  check(1)
  click(show, '移出我的题库')
  await new Promise(resolve => setImmediate(resolve))
  check(0)
  click(show, '补充到我的题库')
  await new Promise(resolve => setImmediate(resolve))
  check(1)
})

test('only a usable result for the requested job triggers automatic organization, including retries', async () => {
  const h = mount({ bound: 'work' })
  h.content().props.openTab('interview')
  const tab = h.content()
  const form = h.render(tab.type, tab.props)
  click(form, '导入面试音频')
  click(form, '使用本机路径（高级）')
  find(form(), n => n.props?.placeholder?.endsWith('.m4a')).props.onChange('/sample.wav')
  await click(form, '导入并开始转写')
  assert.equal(h.jobs.length, 1)
  h.jobs.push({ id: 'old', itemId: h.item.id, phase: 'done', stats: { textChunks: 2 } })
  await h.tick()
  assert.deepEqual(h.sent, [])
  h.jobs[0].phase = 'failed'
  await h.tick()
  assert.deepEqual(h.sent, [])
  h.item.docs.raw = {}
  h.item.stats = { textChunks: 0 }
  tab.props.openDetail(h.item.id)
  const detail = find(h.panel(), n => n.props?.item === h.item)
  const show = h.render(detail.type, detail.props)
  assert.ok(!find(show(), n => n.children[0] === '整理转写稿和分析'))
  await click(show, '重新转写')
  Object.assign(h.jobs[0], { phase: 'done', stats: { textChunks: 0 } })
  await h.tick()
  assert.deepEqual(h.sent, [])
  await click(show, '重新转写')
  Object.assign(h.jobs[0], { phase: 'done', stats: { textChunks: 1, failedChunks: 1 } })
  await h.tick()
  await h.tick()
  assert.deepEqual(h.sent, [['work', '/interview-organize iv-001']])
})

test('organize command refuses a raw report with zero usable chunks', async () => {
  const commands = {}
  const ctx = {
    inject: (_, fn) => fn(ctx), effect: f => f(),
    commands: { register(def) { commands[def.name] = def.handler } },
  }
  const item = { id: 'iv-001', kind: 'interview', inputType: 'audio', docs: { raw: {} }, stats: { textChunks: 0 } }
  registerCommands(ctx, { requireItem: async () => item, brief: x => x })
  const followups = []
  const run = () => commands['interview-organize']({ rawInput: item.id, agent: { followup: task => followups.push(task) } })
  assert.equal((await run()).kind, 'error')
  assert.equal(followups.length, 0)
  item.stats.textChunks = 1
  assert.equal((await run()).kind, 'success')
  assert.equal(followups.length, 1)
})

const visible = (render, text) => Boolean(find(render(), node => node.children.includes(text) || node.props?.text === text))

async function mountChild(h, parent, name) {
  const child = find(parent(), n => n.type?.name === name)
  assert.ok(child, 'missing component: ' + name)
  const show = h.render(child.type, child.props)
  await h.mountView(show)
  return show
}

async function openToday({ empty = false } = {}) {
  const h = mount()
  const date = '2026-12-28'
  const prep = {
    id: 'pr-a', kind: 'prep', status: 'preparing', company: '甲公司', role: 'Go 后端', round: '技术二面',
    title: 'Go 后端备战', interviewAt: '2026-12-30T12:00:00+08:00', docs: {}, planStats: { done: 0, total: 2, percent: 0 },
  }
  const alternate = { ...prep, id: 'pr-b', title: '运维备战', company: '乙公司', role: '运维', interviewAt: '' }
  const first = {
    ref: { questionId: 'qs-11' }, question: '怎样避免重复下单？', mastery: 'weak',
    source: '甲公司 · 真题', reason: '今日计划关联的未掌握真题', taskId: 'pl-a',
  }
  const second = {
    ref: { bankId: 'golang', questionId: 'golang-071' }, question: '什么是反射？', mastery: 'ok',
    source: 'Golang面试题', reason: '今日计划关联的预置题', taskId: 'pl-b',
  }
  const tasks = [
    { date, id: first.taskId, title: '订单幂等口述', type: 'practice', minutes: 15, done: false, questionRefs: [first.ref] },
    { date, id: second.taskId, title: '反射专题', type: 'practice', minutes: 10, done: false, questionRefs: [second.ref] },
  ]
  const today = {
    date, prepId: prep.id, selectedPrepId: '', prep, choices: [prep, alternate], days: 2,
    tasks: tasks.map(({ id, title, type, minutes, done }) => ({ id, title, type, minutes, done })),
    remaining: 2, minutes: 25, candidates: [first, second],
  }
  if (empty) Object.assign(today, { prepId: '', prep: null, choices: [], days: null, tasks: [], remaining: 0, minutes: 0, candidates: [] })
  h.rpc.overview = () => ({ counts: {}, activePreps: [], recentMocks: [], topWeaknesses: [], recentInterviews: [] })
  h.rpc['items.list'] = () => ({ items: today.choices })
  h.rpc['today.get'] = () => ({ ...today })
  h.rpc['question.list'] = () => ({
    items: [{ id: first.ref.questionId, text: first.question, mastery: first.mastery }], total: 1,
  })
  h.rpc['prep.plan'] = () => ({
    date, item: prep, plan: { items: tasks.map(task => ({ ...task })) },
    practice: Object.fromEntries([first, second].map(q => [q.taskId, { linked: [q], missing: [], suggestions: [] }])),
  })
  h.rpc['prep.toggle'] = ({ itemId, done }) => {
    tasks.find(task => task.id === itemId).done = done
    today.tasks = today.tasks.map(task => task.id === itemId ? { ...task, done } : task)
    const remaining = today.tasks.filter(task => !task.done)
    today.remaining = remaining.length
    today.minutes = remaining.reduce((sum, task) => sum + task.minutes, 0)
    return { item: prep, plan: { items: tasks.map(task => ({ ...task })) } }
  }
  h.rpc['practice.get'] = () => ({ answer: '仅答完后显示的材料', count: 0 })
  h.rpc['practice.save'] = () => ({ record: { id: 'qs-20', mastery: 'ok' }, count: 1 })
  await h.content().props.refresh()
  const home = h.content()
  const overview = h.render(home.type, home.props)
  const show = await mountChild(h, overview, 'TodayPractice')
  return { h, show, today, first, second, alternate }
}

test('today rotates questions with their reasons and rates only the selected question without completing a task', async () => {
  const { h, show, first, second } = await openToday()
  assert.ok(visible(show, '甲公司 · Go 后端 · 技术二面'))
  assert.ok(visible(show, '还有 2 天'))
  assert.ok(visible(show, '今天还剩 2 项，预计 25 分钟'))
  assert.ok(visible(show, first.source))
  assert.ok(visible(show, first.question) && visible(show, first.reason))
  assert.ok(!visible(show, second.question))
  click(show, '换一题')
  assert.ok(visible(show, second.question) && visible(show, second.reason))
  assert.ok(!visible(show, first.reason))
  click(show, '练这题')
  const dialog = await mountChild(h, show, 'PracticeDialog')
  assert.ok(visible(dialog, second.question))
  assert.ok(!h.calls.some(c => c.key.startsWith('practice.')))
  await click(dialog, '我讲完了，看对照')
  assert.deepEqual(h.calls.at(-1), { key: 'practice.get', ...second.ref })
  assert.ok(visible(dialog, '仅答完后显示的材料'))
  click(dialog, '漏了关键点')
  await click(dialog, '保存自评')
  await click(dialog, '返回概览')
  await settle()
  const saves = h.calls.filter(c => c.key === 'practice.save')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].bankId, second.ref.bankId)
  assert.equal(saves[0].questionId, second.ref.questionId)
  assert.ok(!h.calls.some(c => c.key === 'prep.toggle'))
  await click(show, '标记任务完成')
  await settle()
  assert.deepEqual(h.calls.filter(c => c.key === 'prep.toggle'), [
    { key: 'prep.toggle', id: 'pr-a', itemId: second.taskId, done: true },
  ])
  assert.ok(visible(show, '今天还剩 1 项，预计 15 分钟'))
  assert.ok(!visible(show, '标记任务完成'))
  assert.deepEqual(h.sent, [])
})

test('leaving an unrated recommendation offers no completion shortcut and makes no changes', async () => {
  const { h, show } = await openToday()
  click(show, '练这题')
  const dialog = await mountChild(h, show, 'PracticeDialog')
  await click(dialog, '返回概览')
  await settle()
  assert.ok(!visible(show, '标记任务完成'))
  assert.ok(!h.calls.some(c => ['practice.get', 'practice.save', 'prep.toggle', 'prep.linkPractice'].includes(c.key)))
  assert.deepEqual(h.sent, [])
})

test('viewing today’s plan opens the right prep, and only a manual check completes the practiced task', async () => {
  const { h, show, today, first, second } = await openToday()
  click(show, '查看计划')
  const plan = await mountChild(h, h.panel, 'PrepDetail')
  const request = h.calls.find(c => c.key === 'prep.plan')
  assert.equal(request.id, today.prepId)
  assert.equal(request.practice, true)
  click(plan, '练这题')
  const dialog = await mountChild(h, plan, 'PracticeDialog')
  assert.ok(visible(dialog, first.question))
  await click(dialog, '我讲完了，看对照')
  assert.deepEqual(h.calls.at(-1), { key: 'practice.get', ...first.ref })
  click(dialog, '漏了关键点')
  await click(dialog, '保存自评')
  await click(dialog, '返回计划')
  await settle()
  const checkbox = taskId => find(plan(), n => n.props?.type === 'checkbox' &&
    n.props['aria-label'] === today.tasks.find(i => i.id === taskId).title)
  assert.equal(checkbox(first.taskId).props.checked, false)
  assert.ok(!h.calls.some(c => c.key === 'prep.toggle'))
  checkbox(first.taskId).props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(h.calls.filter(c => c.key === 'prep.toggle'), [
    { key: 'prep.toggle', id: today.prepId, itemId: first.taskId, done: true },
  ])
  assert.equal(checkbox(first.taskId).props.checked, true)
  assert.equal(checkbox(second.taskId).props.checked, false)
  assert.deepEqual(h.sent, [])
})

test('switching today’s prep persists the choice and drops stale questions when no match remains', async () => {
  const { h, show, today, alternate, first } = await openToday()
  const initial = { ...today }
  let resolveOld
  h.rpc['today.get'] = () => new Promise(resolve => { resolveOld = resolve })
  await h.tick(60000)
  h.rpc['today.get'] = () => ({ ...today })
  h.rpc['today.select'] = ({ prepId }) => {
    Object.assign(today, {
      prepId, selectedPrepId: prepId, prep: alternate, days: null, tasks: [], minutes: 0, remaining: 0, candidates: [],
    })
    return { prepId }
  }
  const select = find(show(), n => n.type === 'select')
  await select.props.onChange({ target: { value: alternate.id } })
  resolveOld(initial)
  await settle()
  const change = h.calls.findIndex(c => c.key === 'today.select')
  assert.deepEqual(h.calls[change], { key: 'today.select', prepId: alternate.id })
  assert.ok(h.calls.slice(change + 1).some(c => c.key === 'today.get'))
  assert.ok(visible(show, '未设置面试时间') && !visible(show, '还有 2 天'))
  assert.ok(!visible(show, first.question) && !visible(show, first.reason))
  assert.ok(visible(show, '选一道题'))
  assert.ok(!visible(show, '练这题'))
  assert.deepEqual(h.sent, [])
})

test('a new user can pick a preset without importing a question or editing a plan', async () => {
  const { h, show, second } = await openToday({ empty: true })
  const bank = { id: second.ref.bankId, title: 'Golang面试题' }
  h.rpc['question.list'] = () => ({ items: [], total: 0 })
  h.rpc['preset.list'] = () => ({ banks: [bank] })
  h.rpc['preset.questions'] = () => ({ bank, items: [{ id: second.ref.questionId, question: second.question }], total: 1 })
  assert.ok(!visible(show, '查看计划'))
  assert.ok(!visible(show, '练这题'))
  click(show, '选一道题')
  const pick = await mountChild(h, show, 'PracticePicker')
  click(pick, '从预置题库选题')
  await h.mountView(pick)
  assert.ok(visible(pick, second.question))
  find(pick(), n => n.type === 'button' && n.props.className === 'ivw-picker-row').props.onClick()
  const dialog = await mountChild(h, show, 'PracticeDialog')
  assert.ok(visible(dialog, second.question))
  assert.ok(!h.calls.some(c => c.key === 'preset.supplement'))
  await click(dialog, '我讲完了，看对照')
  assert.deepEqual(h.calls.at(-1), { key: 'practice.get', ...second.ref })
  click(dialog, '漏了关键点')
  await click(dialog, '保存自评')
  await click(dialog, '返回概览')
  await settle()
  assert.ok(!visible(show, '标记任务完成'))
  assert.ok(!h.calls.some(c => c.key.startsWith('prep.')))
  assert.deepEqual(h.sent, [])
})

test('retrying prep creation from the overview reuses the imported JD and opens the new plan', async () => {
  const { h, show, today, alternate } = await openToday({ empty: true })
  const form = await mountChild(h, show, 'NewPrepFromJd')
  const source = { id: 'jd-1', title: '乙公司 · 运维' }
  h.rpc['jd.import'] = () => ({ item: source })
  let fail = true
  h.rpc['prep.create'] = () => {
    if (fail) { fail = false; throw new Error('备战暂时无法保存') }
    today.choices = [alternate]
    return alternate
  }
  click(form, '粘贴 JD 建备战')
  const field = label => find(form(), n => n.props?.label === label).props
  field('粘贴岗位 JD').onChange('   ')
  assert.ok(find(form(), n => n.children[0] === '新建备战').props.disabled)
  field('粘贴岗位 JD').onChange('  熟悉故障排查  ')
  field('公司（可选）').onChange('乙公司')
  field('岗位（可选）').onChange('运维')
  await click(form, '新建备战')
  assert.ok(visible(form, source.title))
  assert.match(find(form(), n => n.props?.role === 'alert').children[0], /暂时无法保存/)
  await click(form, '新建备战')
  assert.deepEqual(h.calls.filter(c => c.key === 'jd.import' || c.key === 'prep.create'), [
    { key: 'jd.import', text: '熟悉故障排查', company: '乙公司', role: '运维' },
    { key: 'prep.create', jdId: source.id }, { key: 'prep.create', jdId: source.id },
  ])
  const detail = find(h.panel(), n => n.type?.name === 'PrepDetail')
  assert.equal(detail.props.item.id, alternate.id)
  assert.equal(detail.props.detailDoc, 'plan')
  assert.deepEqual(h.sent, [])
})

test('an external plan update refreshes the date, documents and progress alongside its tasks', async () => {
  const { h, show, today } = await openToday()
  click(show, '查看计划')
  const plan = await mountChild(h, h.panel, 'PrepDetail')
  const latest = {
    ...today.prep, interviewAt: '2027-01-02', docs: { outline: {}, plan: { updatedAt: 'v1' } },
    planStats: { total: 1, done: 1, percent: 100 },
  }
  h.rpc['prep.plan'] = () => ({
    date: today.date, item: latest,
    plan: { items: [{ id: 'new', date: today.date, title: '阅读新计划', type: 'review', done: true }] },
  })
  await h.tick(60000)
  assert.ok(visible(plan, '2027-01-02'))
  assert.ok(visible(plan, '计划进度 1/1'))
  assert.ok(visible(plan, '阅读新计划') && visible(plan, '查看准备大纲'))
  assert.equal(find(plan(), n => n.type?.name === 'DocPanel').props.doc, 'plan')
  latest.docs.plan.updatedAt = 'v2'
  await h.tick(60000)
  assert.equal(find(plan(), n => n.type?.name === 'DocPanel').props.key, 'v2')
})

test('today displays pending tasks first and can open a prep created after the initial item list', async () => {
  const { h, show, today } = await openToday()
  const prep = { ...today.prep, id: 'pr-new' }
  const tasks = [1, 2, 3, 4].map(n => ({ id: 'pl-' + n, title: '任务' + n, done: n < 4, minutes: 5 }))
  Object.assign(today, { prep, prepId: prep.id, choices: [prep], tasks, remaining: 1, minutes: 5, candidates: [] })
  await h.tick(60000)
  assert.ok(visible(show, '任务4') && !visible(show, '任务3'))
  click(show, '查看计划')
  await settle()
  assert.equal(find(h.panel(), n => n.type?.name === 'PrepDetail').props.item.id, prep.id)
})

test('a plan load failure exposes a retry and restores linked questions without writing any data', async () => {
  const { h, show, first } = await openToday()
  const getPlan = h.rpc['prep.plan']
  h.rpc['prep.plan'] = () => { throw new Error('读取计划失败') }
  click(show, '查看计划')
  const plan = await mountChild(h, h.panel, 'PrepDetail')
  assert.ok(find(plan(), n => n.props?.role === 'alert'))
  assert.ok(!visible(plan, '练这题'))
  h.rpc['prep.plan'] = getPlan
  await click(plan, '重试')
  assert.ok(!find(plan(), n => n.props?.role === 'alert'))
  assert.ok(visible(plan, first.question) && visible(plan, '练这题'))
  const calls = h.calls.filter(c => c.key.startsWith('prep.'))
  assert.deepEqual(calls.map(c => c.key), ['prep.plan', 'prep.plan'])
  assert.equal(calls[0].timeZone, h.calls.find(c => c.key === 'today.get').timeZone)
})

test('today’s tasks come first, missing links do not launch a substitute, and material opens its own document', async () => {
  const { h, show, today, first } = await openToday()
  today.prep.docs = { plan: {}, outline: {}, pitch: {} }
  const missing = { questionId: 'qs-removed' }
  h.rpc['prep.plan'] = () => ({
    date: today.date,
    plan: { items: [
      { id: 'review', date: '2026-12-27', type: 'review', title: '查看资料' },
      { id: 'recite', date: today.date, type: 'recite', title: '口述项目' },
      { id: 'stale', date: today.date, type: 'practice', title: '练习原题', questionRefs: [missing] },
    ] },
    practice: { stale: { linked: [], missing: [missing], suggestions: [first] } },
  })
  click(show, '查看计划')
  const plan = await mountChild(h, h.panel, 'PrepDetail')
  const firstGroup = find(plan(), n => n.props?.className === 'ivw-plan-group')
  assert.ok(visible(() => firstGroup, today.date))
  assert.ok(visible(plan, '编辑关联') && !visible(plan, '练这题'))
  const currentDoc = () => find(plan(), n => n.type?.name === 'DocPanel').props.doc
  assert.equal(currentDoc(), 'plan')
  click(plan, '查看项目讲述')
  assert.equal(currentDoc(), 'pitch')
  click(plan, '查看准备大纲')
  assert.equal(currentDoc(), 'outline')
  assert.ok(!h.calls.some(c => c.key === 'prep.toggle' || c.key === 'practice.get'))
  assert.deepEqual(h.sent, [])
})

test('editing a task in the picker adds and removes question IDs without importing, practicing or checking it off', async () => {
  const { h, show, today, first } = await openToday()
  const entry = { ...today.tasks[0], date: today.date, questionRefs: [] }
  h.rpc['prep.plan'] = () => ({
    date: today.date, plan: { items: [{ ...entry }] },
    practice: { [entry.id]: { linked: entry.questionRefs.length ? [first] : [], missing: [], suggestions: [] } },
  })
  h.rpc['prep.linkPractice'] = ({ questionRefs }) => {
    entry.questionRefs = questionRefs
    return { item: today.prep, plan: { items: [{ ...entry }] } }
  }
  click(show, '查看计划')
  const plan = await mountChild(h, h.panel, 'PrepDetail')
  for (const adding of [true, false]) {
    click(plan, adding ? '关联题目' : '编辑关联')
    const picker = await mountChild(h, plan, 'PracticePicker')
    const choice = find(picker(), n => n.props?.type === 'checkbox')
    assert.equal(choice.props.checked, !adding)
    choice.props.onChange({ target: { checked: adding } })
    await click(picker, '保存关联')
    await settle()
    const call = h.calls.filter(c => c.key === 'prep.linkPractice').at(-1)
    assert.equal(call.id, today.prepId)
    assert.equal(call.itemId, entry.id)
    assert.deepEqual(Array.from(call.previousRefs, ref => ({ ...ref })), adding ? [] : [first.ref])
    assert.deepEqual(Array.from(call.questionRefs, ref => ({ ...ref })), adding ? [first.ref] : [])
    assert.equal(visible(plan, '练这题'), adding)
  }
  assert.ok(!h.calls.some(c => ['practice.save', 'prep.toggle', 'preset.supplement'].includes(c.key)))
  assert.deepEqual(h.sent, [])
})

async function openPractice(h, source, entries, filters = {}) {
  const items = Array.isArray(entries) ? entries : [entries]
  h.rpc['preset.questions'] = () => ({
    bank: { title: 'Go', questionCount: items.length }, sections: [], allTotal: items.length, total: items.length,
    masteryCounts: { weak: items.length }, inMineCount: 0, practicedCount: 0, realCount: 0, items,
  })
  h.rpc['question.list'] = () => ({ items, total: items.length })
  h.content().props.openTab('question')
  const tab = h.content()
  const questions = h.render(tab.type, tab.props)
  const home = questions().children[0].props
  if (source === 'preset') home.openBank('golang', filters)
  else home.openMine(filters)
  const list = questions().children[0]
  const show = h.render(list.type, list.props)
  await h.mountView(show)
  click(show, '练这题')
  let lastKey
  async function mountRound() {
    const modal = questions().children[1]
    assert.ok(modal, 'practice opens directly from a collapsed question')
    assert.notEqual(modal.props.key, lastKey, 'React must remount to clear the previous round')
    lastKey = modal.props.key
    const round = h.render(modal.type, modal.props)
    await h.mountView(round)
    return round
  }
  return { dialog: await mountRound(), show, questions, mountRound }
}

test('practice shows the full preset question locally and loads answers only on request', async () => {
  const h = mount()
  const question = '订单系统'.repeat(25) + '什么时候可以安全重试？'
  const answer = '重复提交时查回原订单'
  const previous = { note: '记得说唯一约束', result: 'partial' }
  h.rpc['practice.get'] = () => ({ question, answer, outline: '', count: 1, previous })
  const { dialog, questions } = await openPractice(h, 'preset', { id: 'golang-001', question, mastery: 'weak' })
  assert.ok(visible(dialog, question))
  assert.ok(!visible(dialog, answer) && !visible(dialog, previous.note))
  assert.deepEqual(h.calls.map(c => c.key), ['preset.questions'])
  await click(dialog, '我讲完了，看对照')
  assert.deepEqual(h.calls.at(-1), { key: 'practice.get', bankId: 'golang', questionId: 'golang-001' })
  assert.ok(visible(dialog, answer))
  assert.ok(visible(dialog, previous.note))
  click(dialog, '返回列表')
  assert.ok(!questions().children[1])
  assert.deepEqual(h.calls.map(c => c.key), ['preset.questions', 'practice.get'])
  assert.deepEqual(h.sent, [])
})

test('personal practice without an outline preserves the rating, note and attempt ID through a failed save', async () => {
  const h = mount({ bound: 'work' })
  const item = { id: 'qs-001', text: '如何处理队列积压？', mastery: 'weak' }
  const note = '下次补充积压恢复的判断标准'
  h.rpc['practice.get'] = () => ({ question: item.text, outline: '', answer: '', count: 0, previous: null, record: item })
  let failed = false
  h.rpc['practice.save'] = ({ result, note }) => {
    if (!failed) { failed = true; throw new Error('写入失败') }
    return { record: { ...item, mastery: 'ok' }, state: null, previous: { result, note }, count: 1 }
  }
  const { dialog, show } = await openPractice(h, 'mine', item)
  assert.ok(visible(dialog, item.text))
  await click(dialog, '我讲完了，看对照')
  assert.deepEqual(h.calls.at(-1), { key: 'practice.get', questionId: item.id })
  click(dialog, '漏了关键点')
  const field = () => find(dialog(), n => n.type === 'textarea')
  field().props.onChange({ target: { value: note } })
  await click(dialog, '保存自评')
  assert.match(find(dialog(), n => n.props?.role === 'alert').children.join(''), /写入失败/)
  assert.equal(field().props.value, note)
  const save = find(dialog(), n => n.children[0] === '保存自评')
  assert.ok(save && !save.props.disabled)
  save.props.onClick()
  save.props.onClick()
  await settle()
  const saves = h.calls.filter(c => c.key === 'practice.save')
  assert.equal(saves.length, 2)
  assert.ok(saves[0].attemptId)
  assert.deepEqual(saves[0], { key: 'practice.save', questionId: item.id, attemptId: saves[0].attemptId, result: 'partial', note })
  assert.deepEqual(saves[1], saves[0])
  assert.ok(visible(dialog, '再练一次'))
  assert.ok(visible(show, '一般'))
  assert.deepEqual(h.sent, [])
  await click(dialog, 'AI 同类加练')
  assert.deepEqual(h.sent, [['work', '/weakness-drill --similar ' + item.text]])
})

test('AI practice checks the model only on demand and keeps the saved round open for retry', async () => {
  const groups = []
  let checks = 0
  const h = mount({ bound: 'work', models: { async catalog() {
    checks++
    return { ok: true, value: { groups } }
  } } })
  const item = { id: 'qs-02', text: '服务超时如何重试？', mastery: 'ok' }
  h.rpc['practice.get'] = () => ({ record: item })
  h.rpc['practice.save'] = () => ({ record: item, count: 1 })
  const { dialog, questions } = await openPractice(h, 'mine', [item])
  await click(dialog, '我讲完了，看对照')
  click(dialog, '漏了关键点')
  await click(dialog, '保存自评')
  assert.equal(checks, 0)
  await click(dialog, 'AI 同类加练')
  assert.equal(checks, 1)
  assert.deepEqual(h.sent, [])
  assert.ok(questions().children[1])
  assert.ok(visible(dialog, '再练一次'))
  assert.match(find(dialog(), n => n.props?.role === 'alert').children.join(''), /模型/)
  groups.push({ models: [{ id: 'demo' }] })
  await click(dialog, 'AI 同类加练')
  assert.deepEqual(h.sent, [['work', '/weakness-drill --similar ' + item.text]])
  assert.equal(h.calls.filter(c => c.key === 'practice.save').length, 1)
  assert.ok(!questions().children[1])
})

test('saving a preset updates the open bank once and repeating it starts a fresh round with hidden notes', async () => {
  const h = mount()
  const item = { id: 'golang-071', question: '什么是反射？', mastery: 'weak' }
  const record = { id: 'qs-73', text: item.question, mastery: 'strong' }
  const state = { recordId: record.id, mastery: record.mastery, inMine: true, practiced: true }
  let previous = null
  h.rpc['practice.get'] = () => ({ question: item.question, outline: '', answer: 'Go 反射', previous })
  h.rpc['practice.save'] = ({ result, note }) => {
    previous = { result, note }
    return { record, state, previous, count: 1 }
  }
  const { dialog, show, mountRound } = await openPractice(h, 'preset', item)
  await click(dialog, '我讲完了，看对照')
  assert.ok(find(dialog(), n => n.children[0] === '保存自评').props.disabled)
  click(dialog, '能独立讲清')
  const note = '补一个具体类型的例子'
  find(dialog(), n => n.type === 'textarea').props.onChange({ target: { value: note } })
  await click(dialog, '保存自评')
  const save = h.calls.find(c => c.key === 'practice.save')
  assert.equal(save.bankId, 'golang')
  assert.equal(save.questionId, item.id)
  assert.equal(save.result, 'pass')
  assert.ok(visible(show, '已补充 1 · 已练 1 · 真题出现 0 · 共 1 题'))
  click(dialog, '再练一次')
  const again = await mountRound()
  assert.ok(visible(again, item.question))
  assert.ok(!visible(again, note))
  await click(again, '我讲完了，看对照')
  assert.ok(visible(again, note))
  assert.equal(h.calls.filter(c => c.key === 'practice.save').length, 1)
  assert.deepEqual(h.sent, [])
})

test('skipping a question and changing to the next one only save the rated attempt', async () => {
  const h = mount()
  const first = { id: 'qs-001', text: '如何分片？', mastery: 'weak' }
  const second = { id: 'qs-002', text: '如何扩容？', mastery: 'weak' }
  const outline = '先评估读写比例和数据增长'
  h.rpc['practice.get'] = () => ({ question: second.text, outline, answer: '', count: 0, previous: null, record: second })
  h.rpc['practice.save'] = ({ result, note }) => ({ record: second, state: null, previous: { result, note }, count: 1 })
  const { dialog, mountRound } = await openPractice(h, 'mine', [first, second])
  click(dialog, '暂时跳过')
  const next = await mountRound()
  assert.ok(visible(next, second.text) && !visible(next, outline))
  assert.deepEqual(h.calls.map(c => c.key), ['question.list'])
  await click(next, '我讲完了，看对照')
  assert.ok(visible(next, outline))
  click(next, '没讲清')
  await click(next, '保存自评')
  click(next, '换一题')
  const again = await mountRound()
  assert.ok(visible(again, first.text) && !visible(again, outline))
  const saves = h.calls.filter(c => c.key === 'practice.save')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].questionId, second.id)
  assert.equal(saves[0].result, 'fail')
  assert.equal(saves[0].note, '')
  assert.deepEqual(h.sent, [])
})

test('a question that leaves the mastery filter stays available until the learner closes the round', async () => {
  const h = mount()
  const first = { id: 'qs-001', text: '如何分片？', mastery: 'weak' }
  const second = { id: 'qs-002', text: '如何扩容？', mastery: 'weak' }
  h.rpc['practice.get'] = () => ({ question: first.text, record: first })
  h.rpc['practice.save'] = () => ({ record: { ...first, mastery: 'strong' }, state: null, count: 1 })
  const { dialog, mountRound, show } = await openPractice(h, 'mine', [first, second], { mineMastery: 'weak' })
  assert.ok(visible(show, '从 2 题中抽一题'))
  await click(dialog, '我讲完了，看对照')
  click(dialog, '能独立讲清')
  await click(dialog, '保存自评')
  assert.ok(visible(show, first.text))
  click(dialog, '再练一次')
  const again = await mountRound()
  assert.ok(visible(again, first.text))
  click(again, '返回列表')
  assert.ok(!visible(show, first.text))
  assert.ok(visible(show, second.text))
  assert.ok(!visible(show, '从 2 题中抽一题'))
})

test('pausing, resetting and expiring a quick timer never reveal the answer or record a practice', async () => {
  const h = mount()
  const { dialog } = await openPractice(h, 'preset', { id: 'golang-071', question: '什么是反射？', mastery: 'weak' })
  const component = find(dialog(), n => n.type?.name === 'PracticeTimer')
  const timer = h.render(component.type, component.props)
  async function setClock(label) {
    click(timer, label)
    await h.mountView(timer)
  }
  assert.ok(visible(timer, '01:00'))
  await setClock('开始计时')
  await h.tick(15000)
  assert.ok(visible(timer, '00:45'))
  await setClock('暂停')
  await h.tick(20000)
  assert.ok(visible(timer, '00:45'))
  await setClock('继续计时')
  await h.tick(46000)
  assert.ok(visible(timer, '00:00'))
  await setClock('重新计时')
  await h.tick(5000)
  assert.ok(visible(timer, '00:55'))
  await setClock('重置')
  await h.tick(65000)
  assert.ok(visible(timer, '01:00'))
  assert.ok(visible(dialog, '我讲完了，看对照'))
  assert.deepEqual(h.calls.map(c => c.key), ['preset.questions'])
  assert.deepEqual(h.sent, [])
})

// Audio stays in memory. Microphone consent may arrive after cancellation or unmount.
async function openVoicePractice(permission) {
  const item = { id: 'qs-003', text: '如何判断死锁？', mastery: 'weak' }
  const answer = '检查阻塞的协程'
  const transcript = '我会先查看协程堆栈'
  const voice = { seconds: 1, requests: [], urls: new Set(), timers: new Map() }
  const track = { readyState: 'live', stop() { this.readyState = 'ended' } }
  const browser = {
    Blob, btoa,
    navigator: { mediaDevices: { async getUserMedia(constraints) {
      voice.requests.push(constraints)
      await permission?.()
      return { getTracks: () => [track] }
    } } },
    MediaRecorder: class {
      static isTypeSupported() { return true }
      mimeType = 'audio/webm'
      start() { this.state = 'recording'; voice.recorder = this }
      stop() {
        this.state = 'inactive'
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['mock recording'], { type: this.mimeType }) })
          this.onstop?.()
        })
      }
    },
    URL: {
      createObjectURL(blob) {
        assert.equal(blob.size, 'mock recording'.length)
        voice.urls.add('blob:recording')
        return 'blob:recording'
      },
      revokeObjectURL(url) { voice.urls.delete(url) },
    },
    OfflineAudioContext: class {
      constructor(channels, _, sampleRate) { voice.decode = { channels, sampleRate } }
      async decodeAudioData() {
        const samples = new Float32Array(16000 * voice.seconds)
        samples.set([0.5, -0.5])
        return { numberOfChannels: 1, sampleRate: 16000, getChannelData: () => samples }
      }
    },
    setTimeout(cb, ms) { voice.timers.set(cb, ms); return cb },
    clearTimeout(cb) { voice.timers.delete(cb) },
  }
  const h = mount({ browser })
  h.rpc['practice.get'] = () => ({ question: item.text, record: item, outline: answer })
  h.rpc['practice.transcribe'] = () => ({ text: transcript })
  h.rpc['practice.save'] = ({ result, note }) => ({ record: item, state: null, previous: { result, note }, count: 1 })
  const { dialog, questions } = await openPractice(h, 'mine', item)
  function exit() {
    click(dialog, '返回列表')
    assert.ok(!questions().children[1])
    dialog.unmount()
  }
  return { h, voice, track, item, answer, transcript, dialog, exit }
}

test('text-only practice never requests microphone access even on a supported browser', async () => {
  const { h, voice, dialog, item, answer, exit } = await openVoicePractice()
  assert.ok(visible(dialog, item.text))
  assert.ok(visible(dialog, '开始录音回答'))
  await click(dialog, '我讲完了，看对照')
  assert.ok(visible(dialog, answer))
  click(dialog, '能独立讲清')
  await click(dialog, '保存自评')
  assert.ok(visible(dialog, '再练一次'))
  exit()
  assert.equal(voice.requests.length, 0)
  assert.ok(!h.calls.some(c => c.key === 'practice.transcribe'))
  assert.deepEqual(h.sent, [])
})

test('recording starts on demand and keeps audio and transcripts out of the rating', async () => {
  const { h, voice, track, item, answer, transcript, dialog, exit } = await openVoicePractice()
  assert.ok(visible(dialog, item.text))
  assert.equal(voice.requests.length, 0)
  assert.equal(voice.recorder, undefined)
  click(dialog, '开始录音回答')
  await settle()
  assert.equal(voice.requests.length, 1)
  assert.ok(voice.requests[0].audio)
  assert.equal(voice.recorder.state, 'recording')
  assert.deepEqual(h.calls.map(c => c.key), ['question.list'])
  assert.ok(!visible(dialog, answer))
  click(dialog, '结束录音，看对照')
  await settle()
  assert.equal(track.readyState, 'ended')
  assert.equal(voice.recorder.state, 'inactive')
  assert.equal(voice.timers.size, 0)
  assert.ok(visible(dialog, answer))
  assert.ok(visible(dialog, transcript))
  assert.ok(voice.urls.has(find(dialog(), n => n.type === 'audio').props.src))
  assert.deepEqual(voice.decode, { channels: 1, sampleRate: 16000 })
  const transcriptions = h.calls.filter(c => c.key === 'practice.transcribe')
  assert.equal(transcriptions.length, 1)
  const pcm = Buffer.from(transcriptions[0].pcm, 'base64')
  assert.equal(pcm.length, 32000)
  assert.ok(Math.abs(pcm.readInt16LE(0) - 16384) <= 1)
  assert.ok(Math.abs(pcm.readInt16LE(2) + 16384) <= 1)
  assert.ok(!h.calls.some(c => c.key === 'practice.save'))
  click(dialog, '漏了关键点')
  await click(dialog, '保存自评')
  const save = h.calls.find(c => c.key === 'practice.save')
  assert.deepEqual(save, { key: 'practice.save', questionId: item.id, result: 'partial', note: '', attemptId: save.attemptId })
  assert.deepEqual(h.sent, [])
  exit()
  assert.equal(voice.urls.size, 0)
})

test('denying microphone access keeps manual comparison and self-rating available', async () => {
  const deny = () => { throw new DOMException('Permission denied', 'NotAllowedError') }
  const { h, voice, dialog, answer } = await openVoicePractice(deny)
  click(dialog, '开始录音回答')
  await settle()
  assert.equal(voice.requests.length, 1)
  assert.equal(voice.recorder, undefined)
  assert.ok(find(dialog(), n => n.props?.role === 'alert'))
  await click(dialog, '我讲完了，看对照')
  assert.ok(visible(dialog, answer))
  click(dialog, '能独立讲清')
  await click(dialog, '保存自评')
  assert.equal(h.calls.find(c => c.key === 'practice.save').result, 'pass')
  assert.ok(!h.calls.some(c => c.key === 'practice.transcribe'))
  assert.deepEqual(h.sent, [])
})

test('leaving while recording discards the last chunk and releases the microphone', async () => {
  const { h, voice, track, dialog, exit } = await openVoicePractice()
  click(dialog, '开始录音回答')
  await settle()
  assert.equal(voice.recorder.state, 'recording')
  exit()
  await settle()
  assert.equal(track.readyState, 'ended')
  assert.equal(voice.recorder.state, 'inactive')
  assert.equal(voice.timers.size, 0)
  assert.equal(voice.urls.size, 0)
  assert.deepEqual(h.calls.map(c => c.key), ['question.list'])
})

for (const action of ['cancel', 'exit']) {
  test(`late microphone consent after ${action} releases the stream without recording`, async () => {
    let grant
    const permission = new Promise(resolve => { grant = resolve })
    const { h, voice, track, dialog, exit } = await openVoicePractice(() => permission)
    click(dialog, '开始录音回答')
    await settle()
    assert.equal(voice.requests.length, 1)
    if (action === 'exit') exit()
    else click(dialog, '取消')
    grant()
    await settle()
    assert.equal(track.readyState, 'ended')
    assert.equal(voice.recorder, undefined)
    assert.deepEqual(h.calls.map(c => c.key), ['question.list'])
    if (action === 'cancel') {
      assert.ok(visible(dialog, '开始录音回答'))
      assert.ok(visible(dialog, '我讲完了，看对照'))
    }
  })
}

test('the three-minute recording limit releases the microphone without saving a rating', async () => {
  const { h, voice, track, dialog, exit } = await openVoicePractice()
  click(dialog, '开始录音回答')
  await settle()
  const limit = [...voice.timers].find(([, ms]) => ms === 180000)
  assert.ok(limit)
  limit[0]()
  await settle()
  assert.equal(track.readyState, 'ended')
  assert.equal(voice.recorder.state, 'inactive')
  assert.ok(visible(dialog, '我讲完了，看对照'))
  assert.ok(!h.calls.some(c => c.key === 'practice.get' || c.key === 'practice.save'))
  assert.deepEqual(h.sent, [])
  exit()
})

test('retrying transcription reuses the recording and sends no more than 20 seconds per clip', async () => {
  const { h, voice, dialog, answer, exit } = await openVoicePractice()
  voice.seconds = 21
  h.rpc['practice.transcribe'] = () => { throw new Error('模型正在准备') }
  click(dialog, '开始录音回答')
  await settle()
  click(dialog, '结束录音，看对照')
  await settle()
  assert.ok(visible(dialog, answer))
  assert.ok(voice.urls.has(find(dialog(), n => n.type === 'audio').props.src))
  const clips = []
  h.rpc['practice.transcribe'] = ({ pcm }) => {
    clips.push(Buffer.from(pcm, 'base64').length)
    return { text: '回答第' + clips.length + '段' }
  }
  await click(dialog, '重试转写')
  assert.equal(voice.requests.length, 1)
  assert.equal(clips.length, 2)
  assert.ok(clips.every(bytes => bytes > 0 && bytes <= 20 * 32000))
  assert.equal(clips[0] + clips[1], voice.seconds * 32000)
  assert.ok(visible(dialog, '回答第1段\n回答第2段'))
  assert.equal(h.calls.filter(c => c.key === 'practice.get').length, 1)
  assert.deepEqual(h.sent, [])
  exit()
})
