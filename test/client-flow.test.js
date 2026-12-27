import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { registerCommands } from '../lib/commands.js'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// Exercise the plugin's registered slots with in-memory hooks and a deterministic clock.
function mount({ sessionDelay = 0, bound = '', createSession } = {}) {
  const slots = {}, sent = [], bindings = [], jobs = []
  const item = { id: 'iv-001', kind: 'interview', inputType: 'audio', docs: {} }
  let plugin, poll, effects = false, now = 0, readyAt = Infinity, state, hook
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useEffect: f => { if (effects) f() },
    useCallback: f => f,
    useRef: current => ({ current }),
    useSyncExternalStore: (_, get) => get(),
    useState(initial) {
      const values = state
      const index = hook++
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], v => { values[index] = typeof v === 'function' ? v(values[index]) : v }]
    },
  }
  const render = (fn, props) => {
    const values = []
    return () => { state = values; hook = 0; return fn(props) }
  }
  const activate = sessionId => {
    effects = true
    slots['conversation.input.left']({ sessionId })
    effects = false
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load(mod) { plugin = mod.factory(() => react) } } },
    Date: class extends Date { static now() { return now } },
    setInterval(f) { poll = f },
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
      if (createSession && name === 'sessions') return { create: createSession }
      if (createSession && name === 'workspaces') return { list: { getSnapshot: () => ({ items: [
        { workspaceId: 'other', sessionIds: [] }, { workspaceId: 'here', sessionIds: ['blank'] },
      ] }) } }
      if (name === 'connection') return { rpc: { call: (_, key, args) => ({ ok: true, value: rpc[key]?.(args) ?? {} }) } }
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
    await new Promise(resolve => setImmediate(resolve))
  }
  return { item, jobs, sent, bindings, activate, render, content, panel, rpc, mountView, tick: async () => { poll(); await new Promise(resolve => setImmediate(resolve)) } }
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
