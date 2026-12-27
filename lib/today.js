/** Read-only projections for the daily overview and the per-task practice picker. */
const list = value => Array.isArray(value) ? value : []
const presetKey = ref => ref.bankId + ':' + ref.questionId

// Use calendar dates for day counts, including on 23-hour and 25-hour days.
function calendar(timeZone) {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: timeZone || undefined })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    format = new Intl.DateTimeFormat('en-CA', options)
  }
  return instant => {
    const part = Object.fromEntries(format.formatToParts(instant).map(p => [p.type, p.value]))
    return part.year + '-' + part.month + '-' + part.day + 'T' + part.hour + ':' + part.minute + ':' + part.second
  }
}

export function localDate(now = new Date(), timeZone) {
  return calendar(timeZone)(new Date(now)).slice(0, 10)
}

export function selectPrep({ preps, selectedPrepId, now = new Date(), timeZone }) {
  const clock = calendar(timeZone)
  const instant = new Date(now)
  const wallTime = clock(instant)
  const date = wallTime.slice(0, 10)
  let scheduled, unscheduled
  for (const prep of list(preps)) {
    if (prep.status === 'done') continue
    const input = prep.interviewAt || ''
    const stamp = Date.parse(input)
    // Bare dates and datetime-local values belong to the user's calendar, not UTC.
    const floating = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(:\d\d)?(?:\.\d+)?)?$/.exec(input)
    const local = !Number.isFinite(stamp) ? '' : floating
      ? floating[1] + 'T' + (floating[2] ? floating[2] + (floating[3] || ':00') : '23:59:59')
      : clock(stamp)
    const days = local ? (Date.parse(local.slice(0, 10)) - Date.parse(date)) / 86400000 : null
    if (prep.id === selectedPrepId) return { prep, date, days }
    if (!local) {
      unscheduled ??= prep
    } else if (floating ? local >= wallTime : stamp >= instant.getTime()) {
      // Compare instants when possible, even during the repeated hour at the end of DST.
      if (!scheduled || (floating || scheduled.floating ? local < scheduled.local : stamp < scheduled.stamp)) {
        scheduled = { prep, days, stamp, local, floating }
      }
    }
  }
  return { date, prep: scheduled?.prep ?? unscheduled, days: scheduled?.days ?? null }
}

const norm = text => String(text ?? '').normalize('NFKC').toLowerCase().trim()

// Match literal technical terms, not loose fragments such as Go in MongoDB or Java in JavaScript.
function term(text) {
  const key = norm(text)
  if (key.length < 2 || !/[\p{L}\p{N}]/u.test(key)) return null
  const escaped = key.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&')
  const prefix = /^[a-z0-9_]/.test(key) ? '(?<![a-z0-9_])' : ''
  const suffix = /[a-z0-9_+#]$/.test(key) ? '(?![a-z0-9_])' : ''
  const pattern = new RegExp(prefix + escaped + suffix, 'u')
  return { text, matches: value => pattern.test(value) }
}

function questionIndex({ prep, questions, interviews, presetStems, presetProgress }) {
  const byId = new Map()
  const byPreset = new Map()
  const sessions = new Map(list(interviews).map(item => [item.id, item]))
  const company = norm(prep.company)
  const role = norm(prep.role)
  function describe(ref) {
    const interview = sessions.get(ref.interviewId)
    const from = interview?.company || ref.company
    const job = interview?.role
    const differentRole = Boolean(role && job && role !== norm(job))
    const sameCompany = Boolean(company && company === norm(from))
    const sameRole = Boolean(role && role === norm(job))
    return {
      cross: differentRole || Boolean(company && from && !sameCompany),
      relevant: sameRole || (sameCompany && !differentRole),
      label: [from, job].filter(Boolean).join(' · '),
    }
  }

  const records = list(questions).filter(q => q.id && q.text).map(q => {
    const sources = list(q.sourceRefs)
    const real = sources.filter(ref => /^iv-.+/i.test(ref.interviewId)).map(describe)
    const mock = sources.find(ref => /^mk-.+/i.test(ref.interviewId))
    const from = real.find(ref => !ref.cross && ref.relevant) ?? real.find(ref => ref.relevant) ?? real[0] ?? (mock && describe(mock))
    const kind = real.length ? '面试真题' : mock ? '模拟面试' : q.preset ? '预置题库' : '个人整理'
    const source = [from?.cross && '跨岗位', kind, from?.label || list(q.companies).join(' / '), q.preset?.bankTitle].filter(Boolean).join(' · ')
    const record = {
      id: q.id, real: real.length > 0, relevant: real.some(ref => ref.relevant), sources,
      haystack: [q.text, ...list(q.aliases), q.category, q.preset?.bankTitle].map(norm).join('\n'),
      target: { ref: { questionId: q.id }, question: q.text, mastery: q.mastery || 'weak', source },
    }
    byId.set(q.id, record)
    for (const id of list(q.mergedQuestionIds)) byId.set(id, record)
    if (q.preset?.bankId) byPreset.set(presetKey(q.preset), record)
    return record
  })

  function resolve(ref) {
    if (!ref.bankId) return byId.get(ref.questionId)
    const key = presetKey(ref)
    const stem = presetStems?.byKey?.get(key)
    if (!stem?.question) return null
    const mine = byPreset.get(key)
    const bank = stem.bankTitle || ref.bankId
    const source = mine?.target.source || '预置题库'
    return {
      id: mine?.id || key, real: mine?.real,
      sources: mine?.sources ?? [], haystack: norm(stem.question) + '\n' + (mine?.haystack || ''),
      target: {
        ref, question: stem.question,
        mastery: mine?.target.mastery || presetProgress?.items?.[key]?.mastery || '',
        source: source.endsWith(' · ' + bank) ? source : source + ' · ' + bank,
      },
    }
  }
  return { records, resolve, describe }
}

function recommend(context) {
  const { records, resolve, describe } = questionIndex(context)
  const open = list(context.weaknesses).filter(w => w.topic && w.status !== 'mastered').map(w => ({
    id: w.id, topic: w.topic, term: term(w.topic), evidence: list(w.evidence),
    relevant: list(w.evidence).some(ref => describe(ref).relevant),
  }))
  const focus = (context.prep.focus || '').split(/[,，、；;\n]/).map(term).filter(Boolean)
  const matches = (record, weakness) => weakness.term?.matches(record.haystack)
    || weakness.evidence.some(e => e.interviewId && e.quote && record.sources.some(ref =>
      ref.interviewId === e.interviewId && ref.quote === e.quote))

  function relatedWeaknesses(entry) {
    const scope = entry ? norm(entry.title + '\n' + list(entry.topics).join('\n')) : norm(context.prep.focus)
    return open.filter(w => (entry ? list(entry.weaknessIds).includes(w.id) : w.relevant) || w.term?.matches(scope))
  }

  function links(entry) {
    const linked = new Map()
    const missing = []
    const originals = []
    const related = entry.questionRefs?.length ? relatedWeaknesses(entry) : []
    for (const item of list(entry.questionRefs)) {
      if (!item?.questionId) continue
      const ref = { questionId: item.questionId }
      if (item.bankId) ref.bankId = item.bankId
      const record = resolve(ref)
      if (!record) {
        missing.push(ref)
        continue
      }
      // Editors must round-trip the raw references even when several now share a history.
      originals.push({ ref, question: record.target.question, source: record.target.source })
      if (linked.has(record.id)) continue
      const weakness = related.find(w => matches(record, w))
      const reason = '计划「' + entry.title + '」关联的' + (record.real ? '面试真题' : '练习题')
      const target = { ...record.target, taskId: entry.id, reason }
      const rank = target.mastery === 'strong' ? 5 : record.real ? 0 : weakness ? 1 : 2
      linked.set(record.id, { id: record.id, rank, target, explicit: true, weakness })
    }
    return { linked: Array.from(linked.values()), missing, originals }
  }

  // Task suggestions are not links. Never pick an arbitrary question from the same interview.
  function suggestions(entry) {
    const topics = entry ? list(entry.topics).map(term).filter(Boolean) : focus
    const related = relatedWeaknesses(entry)
    if (entry && !related.length && !topics.length) return []
    const result = []
    for (const record of records) {
      if (record.target.mastery === 'strong') continue
      const weakness = related.find(w => matches(record, w))
      const topic = topics.find(t => t.matches(record.haystack))
      let reason
      if (weakness) reason = '关联薄弱点「' + weakness.topic + '」'
      else if (topic) reason = (entry ? '匹配计划主题' : '匹配备战重点') + '「' + topic.text + '」'
      else if (!entry && record.relevant) reason = '来自同公司或同岗位的面试'
      else continue
      const target = { ...record.target, taskId: entry?.id || '', reason }
      result.push({ id: record.id, rank: weakness ? 1 : entry ? 3 : 4, target, weakness })
    }
    return result
  }
  return { links, suggestions }
}

function ranked(rows, limit) {
  // A weakness can lift a linked question without changing its chosen stem or task.
  const explicit = new Map()
  for (const row of rows) {
    if (row.explicit && !explicit.has(row.id)) explicit.set(row.id, row.target)
  }
  const selected = new Map()
  for (const row of rows.sort((a, b) => a.rank - b.rank)) {
    if (selected.has(row.id)) continue
    const linked = explicit.get(row.id)
    const target = linked && row.weakness
      ? { ...linked, reason: linked.reason + '，对应薄弱点「' + row.weakness.topic + '」' }
      : linked || row.target
    selected.set(row.id, target)
    if (selected.size >= limit) break
  }
  return Array.from(selected.values())
}

export function planPractice(context) {
  const { links, suggestions } = recommend(context)
  return Object.fromEntries(list(context.prep.plan?.items).map(entry => {
    const { linked, missing, originals } = links(entry)
    const choices = !linked.length && !missing.length && entry.type === 'practice' ? ranked(suggestions(entry), 3) : []
    return [entry.id, { linked: linked.map(row => row.target), originals, missing, suggestions: choices }]
  }))
}

export function buildToday(context, { prep, date, days } = selectPrep(context)) {
  const tasks = list(prep?.plan?.items).filter(task => task.date === date)
  const pending = tasks.filter(task => !task.done)
  const rows = []
  if (prep) {
    const { links, suggestions } = recommend({ ...context, prep })
    for (const entry of pending) {
      const { linked, missing } = links(entry)
      if (linked.length) rows.push(...linked)
      else if (!missing.length && entry.type === 'practice') rows.push(...suggestions(entry))
    }
    rows.push(...suggestions())
  }
  return {
    date, days, prepId: prep?.id || '', selectedPrepId: prep && prep.id === context.selectedPrepId ? prep.id : '',
    tasks: tasks.map(({ id, title, type, minutes, done }) => ({ id, title, type, minutes, done: done === true })),
    remaining: pending.length, minutes: pending.reduce((total, task) => total + (Number(task.minutes) || 0), 0),
    candidates: ranked(rows, 12),
  }
}
