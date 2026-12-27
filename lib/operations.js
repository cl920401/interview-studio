/** The single implementation of every interview-workbench operation; RPC, tools, and commands call these. */
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractText, isAudioFile, isDocumentFile, isImageFile } from './extract.js'
import { extractImageText } from './ocr.js'
import { DOCS, KIND_DIRS, checkId, createStore } from './store.js'
import { createTranscriber } from './transcribe.js'
import { createPracticeVoice } from './practice-voice.js'
import { buildToday, localDate, planPractice, selectPrep } from './today.js'
import { PRESET_SOURCE, createPresetStore, normalizeQuestionText } from './presets.js'
import { optimizeMp4File, supportsFaststart } from './mp4.js'
import { createUploadManager } from './uploads.js'
import { OpError, ensureDir, expandHome, int, newId, nowIso, readJson, sha256File, str, strList, writeJson } from './util.js'

const MAX_MOCK_RECORDS = 3
const MAX_KEY_POINTS = 8
const MAX_DOC_LIMIT = 60_000
const DEFAULT_DOC_LIMIT = 6_000
const MAX_SEARCH_DOC_CHARS = 2_000_000
const MOCK_STYLES = new Set(['standard', 'strict', 'stress'])
const WEAKNESS_STATUSES = new Set(['open', 'practicing', 'mastered'])
const SEVERITIES = new Set(['high', 'medium', 'low'])
const QUESTION_MASTERY = new Set(['weak', 'ok', 'strong'])
const PREP_STATUSES = new Set(['planned', 'preparing', 'ready', 'done'])
const DOC_UPLOAD_MAX_BYTES = 30 * 1024 * 1024
const DOC_UPLOAD_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.rtf', '.md', '.markdown', '.txt', '.text'])
const IMAGE_UPLOAD_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.heic', '.heif'])
const PRESET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'presets', PRESET_SOURCE)

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {{config?: object, getSpeech: () => any}} deps - plugin config and a lazy speechToText lookup.
 */
export function createOperations({ config = {}, getSpeech }) {
  const root = expandHome(config.dataDir ?? '~/Documents/dsh-interview-studio')
  const store = createStore(root)
  const transcriber = createTranscriber({ library: store, getSpeech, config })
  const presets = createPresetStore(PRESET_DIR)
  const uploads = createUploadManager({
    dir: path.join(root, '.uploads'),
    maxDocBytes: DOC_UPLOAD_MAX_BYTES,
    maxAudioBytes: int(config.maxUploadMb, 500, 1, 4096) * 1024 * 1024,
  })
  void uploads.ensureReady().catch(() => {})
  let rpc = { state: 'pending', error: null }
  let media = { state: 'pending', error: null }
  const mediaOptimized = new Set()
  const mediaOptimizeTasks = new Map()
  let insightChain = Promise.resolve()
  let settingsChain = Promise.resolve()
  const SETTINGS_FILE = 'settings.json'

  const baseName = file => path.basename(file, path.extname(file))

  /** Serialize updates to the insight files so read-modify-write cycles cannot lose entries. */
  function withInsights(task) {
    const next = insightChain.then(task, task)
    insightChain = next.catch(() => {})
    return next
  }

  async function readInsights(name) {
    const value = await readJson(path.join(root, 'insights', `${name}.json`))
    return value && Array.isArray(value.items) ? value : { version: 1, items: [] }
  }

  async function writeInsights(name, value) {
    await ensureDir(path.join(root, 'insights'))
    await writeJson(path.join(root, 'insights', `${name}.json`), value)
  }

  const practiceLog = path.join(root, 'insights', 'practice-log.jsonl')

  async function appendPracticeLog(entry, before) {
    await ensureDir(path.join(root, 'insights'))
    const prefix = before?.length && before.at(-1) !== 10 ? '\n' : ''
    const line = `${prefix}${JSON.stringify(entry)}\n`
    try {
      await fs.appendFile(practiceLog, line)
    } catch (error) {
      // A full disk can leave a partial JSON line. Remove only our own failed append.
      if (before) {
        const current = await readLogBytes()
        const added = current.subarray(before.length)
        if (added.length && current.subarray(0, before.length).equals(before)
            && Buffer.from(line).subarray(0, added.length).equals(added)) {
          await fs.truncate(practiceLog, before.length)
        }
      }
      throw error
    }
  }

  function normalizeProfile(value) {
    if (!isPlainObject(value)) return null
    const profile = {
      name: str(value.name, 80),
      title: str(value.title, 100),
      years: str(value.years, 40),
      stack: strList(value.stack, 40),
      highlights: strList(value.highlights, 20),
      projects: [],
    }
    if (Array.isArray(value.projects)) {
      for (const raw of value.projects.slice(0, 20)) {
        if (!isPlainObject(raw)) continue
        const name = str(raw.name, 100)
        if (name === '') continue
        profile.projects.push({ name, role: str(raw.role, 80), summary: str(raw.summary, 400) })
      }
    }
    return profile
  }

  function normalizeJdSummary(value) {
    if (!isPlainObject(value)) return null
    return {
      keywords: strList(value.keywords, 40),
      level: str(value.level, 40),
      focus: strList(value.focus, 20),
      rounds: strList(value.rounds, 12),
    }
  }

  function normalizeScores(value) {
    const scores = isPlainObject(value) ? value : {}
    const pick = key => {
      const n = Number(scores[key])
      return Number.isFinite(n) ? Math.round(Math.min(10, Math.max(0, n)) * 10) / 10 : null
    }
    const result = { intro: pick('intro'), tech: pick('tech'), project: pick('project'), design: pick('design'), total: pick('total') }
    const parts = [result.intro, result.tech, result.project, result.design].filter(v => v !== null)
    if (result.total === null && parts.length > 0) {
      result.total = Math.round((parts.reduce((a, b) => a + b, 0) / parts.length) * 10) / 10
    }
    return result
  }

  function normalizeQuestionRefs(value) {
    if (!Array.isArray(value) || value.length > 10) throw new OpError('invalid-argument', '每项任务最多关联 10 道题，请传入题目数组')
    const seen = new Set()
    return value.map(ref => {
      if (!isPlainObject(ref) || Object.keys(ref).some(key => key !== 'bankId' && key !== 'questionId')) {
        throw new OpError('invalid-argument', '请只传入题目 ID 和可选的预置题库 ID')
      }
      const key = practiceAddress(ref)
      if (ref.questionId.includes(':')) throw new OpError('invalid-argument', '请分别传入题库 ID 和题目 ID')
      if (seen.has(key)) throw new OpError('invalid-argument', '不能重复关联同一道题')
      seen.add(key)
      return ref.bankId ? { bankId: ref.bankId, questionId: ref.questionId } : { questionId: ref.questionId }
    })
  }

  async function validatePlanRefs(items, previous) {
    // Old links may point at deleted questions. Unrelated edits and removing just one such link must still work.
    const oldById = new Map(previous.map(item => [item.id, item]))
    const added = new Map()
    for (const item of items) {
      const old = new Set((oldById.get(item.id)?.questionRefs ?? []).map(practiceAddress))
      for (const ref of item.questionRefs) {
        const key = practiceAddress(ref)
        if (!old.has(key)) added.set(key, ref)
      }
    }
    if (added.size === 0) return
    let ids
    for (const ref of added.values()) {
      if (ref.bankId) {
        await presetStem(ref.bankId, ref.questionId)
      } else {
        if (!ids) {
          await ensureMigrated()
          const questions = await withInsights(() => readInsights('questions'))
          ids = new Set(questions.items.map(question => question.id))
        }
        if (!ids.has(ref.questionId)) throw new OpError('not-found', '个人题目已不存在，请刷新后重新选题')
      }
    }
  }

  function normalizePlanItems(value, previous = []) {
    if (!Array.isArray(value)) throw new OpError('invalid-plan', '计划条目必须是数组')
    const prevById = new Map(previous.map(item => [item.id, item]))
    const items = []
    for (const [index, raw] of value.slice(0, 120).entries()) {
      if (!isPlainObject(raw)) continue
      const title = str(raw.title, 160)
      if (title === '') continue
      const old = typeof raw.id === 'string' ? prevById.get(raw.id) : undefined
      const id = old ? old.id : `pl-${randomBytes(4).toString('hex')}`
      if (old && items.some(item => item.id === id)) throw new OpError('invalid-plan', '计划条目 ID 重复')
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date ?? '')) ? String(raw.date) : ''
      // Reusing an ID edits the plan, never a newer checkmark made while the agent was drafting it.
      const done = old ? old.done === true : raw.done === true
      const doneAt = done ? (old?.doneAt ?? nowIso()) : null
      items.push({
        id,
        day: int(raw.day, date === '' ? 0 : Number(date.slice(8, 10)), 0, 365),
        date,
        title,
        type: str(raw.type, 24) || 'review',
        topics: strList(raw.topics, 20),
        weaknessIds: strList(raw.weaknessIds, 20),
        // A user may also have intentionally cleared all links while the plan was being regenerated.
        questionRefs: old?.manualQuestionRefs || raw.questionRefs === undefined
          ? old?.questionRefs ?? [] : normalizeQuestionRefs(raw.questionRefs),
        ...(old?.manualQuestionRefs ? { manualQuestionRefs: true } : {}),
        minutes: int(raw.minutes, 30, 0, 480),
        done,
        doneAt,
        order: index,
      })
    }
    return items
  }

  function planStats(item) {
    const items = Array.isArray(item.plan?.items) ? item.plan.items : []
    const done = items.filter(entry => entry.done === true).length
    return { total: items.length, done, percent: items.length === 0 ? 0 : Math.round((done / items.length) * 100) }
  }

  function brief(item) {
    const base = {
      id: item.id,
      kind: item.kind,
      title: item.title,
      company: item.company,
      role: item.role,
      tags: item.tags ?? [],
      status: item.status,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      source: item.source === null || item.source === undefined
        ? null
        : { filename: item.source.filename, path: item.source.path, bytes: item.source.bytes },
      extraction: item.extraction,
      docs: item.docs ?? {},
      stats: item.stats ?? null,
    }
    if (item.kind === 'resume') {
      base.isDefault = item.isDefault === true
      base.profile = item.profile ?? null
    } else if (item.kind === 'jd') {
      base.summary = item.summary ?? null
      base.summaryText = item.summaryText ?? ''
    } else if (item.kind === 'interview') {
      base.inputType = item.inputType
      base.round = item.round ?? ''
      base.interviewDate = item.interviewDate ?? ''
      base.analyzedAt = item.analyzedAt ?? null
      base.debriefedAt = item.debriefedAt ?? null
      base.jobActive = transcriber.list().some(job => job.itemId === item.id && job.active)
    } else if (item.kind === 'mock') {
      base.style = item.style
      base.focus = item.focus ?? ''
      base.resumeId = item.resumeId ?? ''
      base.jdId = item.jdId ?? ''
      base.prepId = item.prepId ?? ''
      base.scores = item.scores ?? null
      base.techScope = item.techScope ?? []
      base.summary = item.summary ?? ''
      base.startedAt = item.startedAt ?? null
      base.finishedAt = item.finishedAt ?? null
    } else if (item.kind === 'prep') {
      base.round = item.round ?? ''
      base.interviewAt = item.interviewAt ?? ''
      base.focus = item.focus ?? ''
      base.jdId = item.jdId ?? ''
      base.resumeId = item.resumeId ?? ''
      base.planGeneratedAt = item.plan?.generatedAt ?? null
      base.planStats = planStats(item)
    }
    return base
  }

  async function statFile(file) {
    const info = await fs.stat(file).catch(() => null)
    if (!info) throw new OpError('file-not-found', `文件不存在：${file}`)
    if (!info.isFile()) throw new OpError('not-a-file', `不是普通文件：${file}`)
    return info
  }

  /**
   * Resolve the source file of an item. If the stored absolute path no longer exists
   * (for example after moving the data directory), fall back to the copied file under
   * the item's own `source/` folder.
   */
  async function resolveSourcePath(item) {
    const stored = typeof item?.source?.path === 'string' ? item.source.path : ''
    if (stored !== '') {
      const info = await fs.stat(stored).catch(() => null)
      if (info?.isFile()) return stored
    }
    const filename = typeof item?.source?.filename === 'string' ? path.basename(item.source.filename) : ''
    if (filename !== '' && filename !== '粘贴文本') {
      const local = path.join(store.dirOf(item), 'source', filename)
      const info = await fs.stat(local).catch(() => null)
      if (info?.isFile()) return local
    }
    return stored
  }

  /**
   * Make a copied MP4/M4A file faststart before playback. Never touches files outside the
   * workspace's own source copies. Concurrent requests share one rewrite task.
   */
  async function ensureMediaOptimized(item, file) {
    if (typeof file !== 'string' || file === '') return
    if (!supportsFaststart(file) || mediaOptimized.has(file)) return
    const resolved = path.resolve(file)
    const rootPrefix = path.resolve(root) + path.sep
    if (!resolved.startsWith(rootPrefix)) return
    const existing = mediaOptimizeTasks.get(file)
    if (existing !== undefined) return await existing
    const task = (async () => {
      try {
        await optimizeMp4File(file)
        mediaOptimized.add(file)
      } catch {
        // Playback still works for unoptimized files; try again on a later request.
      }
    })()
    mediaOptimizeTasks.set(file, task)
    try {
      await task
    } finally {
      if (mediaOptimizeTasks.get(file) === task) mediaOptimizeTasks.delete(file)
    }
  }

  async function copySource(item, file) {
    try {
      const sourceDir = path.join(store.dirOf(item), 'source')
      await ensureDir(sourceDir)
      await fs.copyFile(file, path.join(sourceDir, path.basename(file)))
    } catch {
      // The original stays referenced by path when the copy is not permitted.
    }
  }

  async function extractInto(item, file) {
    const result = isImageFile(file) ? await extractImageText(file) : await extractText(file, { pythonPath: config.pythonPath })
    const header = `# ${item.title}\n\n> 来源：${item.source.filename}（${result.method}）${item.company ? ` · ${item.company}` : ''}${item.role ? ` · ${item.role}` : ''}\n\n`
    const body = result.text.trim() === '' ? `（未能提取到文本：${result.note}）\n` : `${result.text}\n`
    await store.writeDoc(item, 'text', header + body)
    item.extraction = { status: result.status, method: result.method, chars: result.text.length, note: result.note }
    if (result.status !== 'ok') item.status = 'needs-text'
    await store.save(item)
    return result
  }

  // ---- overview & reading ----

  async function overview() {
    const [resumes, jds, interviews, mocks, preps] = await Promise.all([
      store.all('resume'), store.all('jd'), store.all('interview'), store.all('mock'), store.all('prep'),
    ])
    const insights = await Promise.all([readInsights('weaknesses'), readInsights('questions')])
    const weaknesses = insights[0].items
    const completedMocks = mocks.filter(item => item.status === 'completed')
      .sort((a, b) => String(b.finishedAt ?? b.updatedAt).localeCompare(String(a.finishedAt ?? a.updatedAt)))
      .slice(0, MAX_MOCK_RECORDS)
    const openPreps = preps.filter(item => item.status !== 'done')
      .sort((a, b) => String(a.interviewAt || '9999').localeCompare(String(b.interviewAt || '9999')))
    return {
      counts: {
        resume: resumes.length,
        jd: jds.length,
        interview: interviews.length,
        mock: completedMocks.length,
        prep: preps.length,
        weakness: weaknesses.length,
        openWeakness: weaknesses.filter(item => item.status !== 'mastered').length,
        masteredWeakness: weaknesses.filter(item => item.status === 'mastered').length,
        question: insights[1].items.length,
        presetQuestions: insights[1].items.filter(item => item.preset !== undefined).length,
      },
      defaultResume: resumes.find(item => item.isDefault) ? brief(resumes.find(item => item.isDefault)) : null,
      activePreps: openPreps.slice(0, 6).map(brief),
      recentMocks: completedMocks.map(brief),
      recentInterviews: interviews.slice(0, 6).map(brief),
      topWeaknesses: weaknesses.filter(item => item.status !== 'mastered')
        .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || b.practiceCount - a.practiceCount)
        .slice(0, 6),
      retention: { maxMocks: MAX_MOCK_RECORDS },
      rpc,
      media,
      draftMocks: mocks.filter(item => item.status === 'draft').length,
    }
  }

  function severityRank(value) {
    return value === 'high' ? 3 : value === 'medium' ? 2 : 1
  }

  async function list(input = {}) {
    const kind = str(input.kind, 20)
    if (kind !== '' && !KIND_DIRS[kind]) throw new OpError('invalid-kind', `未知条目类型：${kind}`)
    const status = str(input.status, 30)
    const company = str(input.company, 100).toLowerCase()
    const query = str(input.query, 100).toLowerCase()
    let items = await store.all(kind === '' ? undefined : kind)
    items = items.filter(item => {
      if (status !== '' && item.status !== status) return false
      if (company !== '' && !String(item.company ?? '').toLowerCase().includes(company)) return false
      if (query !== '') {
        const hay = `${item.title} ${item.company} ${item.role} ${(item.tags ?? []).join(' ')}`.toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })
    return { items: items.map(brief), total: items.length }
  }

  function defaultDoc(item) {
    return Object.keys(DOCS[item.kind] ?? {}).find(key => item.docs?.[key] !== undefined) ?? null
  }

  async function get(input = {}) {
    const id = str(input.id, 80)
    if (id === '') throw new OpError('missing-argument', 'get 需要 id')
    const item = await store.require(id)
    const result = { item: brief(item), docs: Object.keys(item.docs ?? {}) }
    if (input.includePlan && item.kind === 'prep') {
      // Return editable fields only so get → save_plan satisfies the strict tool schema.
      const { generatedAt = null, items = [] } = item.plan ?? {}
      result.plan = { generatedAt, items: items.map(({ doneAt, order, manualQuestionRefs, ...entry }) => entry) }
    }
    const wanted = str(input.doc, 40)
    const doc = wanted === '' ? defaultDoc(item) : wanted
    if (doc === null) {
      return { ...result, doc: null, total: 0, offset: 0, text: '', note: '该条目还没有文档' }
    }
    if (!DOCS[item.kind][doc]) throw new OpError('invalid-doc', `${item.kind} 不支持文档 ${doc}`)
    const text = await store.readDoc(item, doc)
    if (text === null) throw new OpError('doc-not-found', `条目 ${id} 没有文档 ${doc}`)
    const offset = int(input.offset, 0, 0, text.length)
    const limit = int(input.limit, DEFAULT_DOC_LIMIT, 200, MAX_DOC_LIMIT)
    return {
      ...result,
      doc,
      total: text.length,
      offset,
      limit,
      truncated: offset + limit < text.length,
      text: text.slice(offset, offset + limit),
    }
  }

  function excerptOf(text, terms) {
    const lower = text.toLowerCase()
    const positions = terms.map(term => lower.indexOf(term)).filter(pos => pos >= 0)
    const pos = positions.length > 0 ? Math.min(...positions) : 0
    const start = Math.max(0, pos - 40)
    const end = Math.min(text.length, start + 220)
    return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '')
  }

  async function search(input = {}) {
    const query = str(input.query, 100)
    if (query === '') throw new OpError('missing-argument', 'search 需要 query')
    const kind = str(input.kind, 20)
    if (kind !== '' && !KIND_DIRS[kind]) throw new OpError('invalid-kind', `未知条目类型：${kind}`)
    const offset = int(input.offset, 0, 0, 100_000)
    const limit = int(input.limit, 20, 1, 100)
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const hits = []
    for (const item of await store.all(kind === '' ? undefined : kind)) {
      const metaText = `${item.title}\n${item.company}\n${item.role}\n${(item.tags ?? []).join(' ')}`
      if (terms.every(term => metaText.toLowerCase().includes(term))) {
        hits.push({ id: item.id, kind: item.kind, title: item.title, company: item.company, doc: 'meta', excerpt: metaText.replace(/\n+/g, ' ').slice(0, 160) })
      }
      for (const doc of Object.keys(item.docs ?? {})) {
        const text = await store.readDoc(item, doc)
        if (text === null || text.length > MAX_SEARCH_DOC_CHARS) continue
        const lower = text.toLowerCase()
        if (terms.every(term => lower.includes(term))) {
          hits.push({ id: item.id, kind: item.kind, title: item.title, company: item.company, doc, excerpt: excerptOf(text, terms) })
        }
      }
      if (hits.length >= offset + limit + 200) break
    }
    return { query, total: hits.length, offset, limit, truncated: offset + limit < hits.length, hits: hits.slice(offset, offset + limit) }
  }

  async function requireItem(id) {
    return await store.require(str(id, 80))
  }

  // ---- resumes ----

  async function importResume(input = {}) {
    const file = expandHome(input.path)
    const info = await statFile(file)
    if (!isDocumentFile(file)) throw new OpError('unsupported-file', `不支持的简历文件类型：${path.extname(file) || '未知'}`)
    const hash = await sha256File(file)
    const existing = (await store.all('resume')).find(item => item.source?.sha256 === hash)
    if (existing) return { item: brief(existing), duplicate: true, warning: null }
    const resumes = await store.all('resume')
    const title = str(input.title, 120) || baseName(file)
    const item = await store.create('resume', {
      title,
      source: { path: file, filename: path.basename(file), bytes: info.size, sha256: hash },
      isDefault: resumes.length === 0,
      profile: null,
    })
    const result = await extractInto(item, file)
    await copySource(item, file)
    return { item: brief((await store.find(item.id)) ?? item), duplicate: false, warning: result.status === 'ok' ? null : result.note }
  }

  async function setDefaultResume(input = {}) {
    const id = checkId('resume', str(input.id, 80))
    const item = await store.require(id)
    if (item.kind !== 'resume') throw new OpError('invalid-kind', '不是简历条目')
    for (const other of await store.all('resume')) {
      if (other.id === id) continue
      if (other.isDefault) {
        other.isDefault = false
        await store.save(other)
      }
    }
    if (!item.isDefault) {
      item.isDefault = true
      await store.save(item)
    }
    return brief(item)
  }

  // ---- job descriptions ----

  async function importJd(input = {}) {
    const company = str(input.company, 100)
    const role = str(input.role, 100)
    const pasted = str(input.text, 200_000)
    const filePath = str(input.path, 500)
    if (pasted === '' && filePath === '') throw new OpError('missing-argument', '导入 JD 需要文本或文件路径')
    if (pasted !== '' && filePath !== '') throw new OpError('invalid-argument', '文本和文件路径只能二选一')
    let item
    let warning = null
    if (pasted !== '') {
      const title = str(input.title, 120) || [company, role].filter(Boolean).join(' · ') || '岗位 JD'
      item = await store.create('jd', {
        title,
        company,
        role,
        source: { path: null, filename: '粘贴文本', bytes: Buffer.byteLength(pasted, 'utf8'), sha256: null },
        summary: null,
      })
      await store.writeDoc(item, 'text', `# ${title}\n\n${pasted}\n`)
      item.extraction = { status: 'ok', method: 'pasted', chars: pasted.length, note: '' }
      await store.save(item)
    } else {
      const file = expandHome(filePath)
      const info = await statFile(file)
      if (!isDocumentFile(file) && !isImageFile(file)) throw new OpError('unsupported-file', `不支持的 JD 文件类型：${path.extname(file) || '未知'}`)
      const title = str(input.title, 120) || [company, role].filter(Boolean).join(' · ') || baseName(file)
      item = await store.create('jd', {
        title,
        company,
        role,
        source: { path: file, filename: path.basename(file), bytes: info.size, sha256: await sha256File(file) },
        summary: null,
      })
      const result = await extractInto(item, file)
      await copySource(item, file)
      warning = result.status === 'ok' ? null : result.note
    }
    return { item: brief((await store.find(item.id)) ?? item), warning }
  }

  // ---- interviews ----

  async function importAudio(input = {}) {
    const file = expandHome(input.path)
    const info = await statFile(file)
    if (!isAudioFile(file)) throw new OpError('unsupported-file', `不支持的音频或视频格式：${path.extname(file) || '未知'}`)
    let existing
    for (const item of await store.all('interview')) {
      if (item.inputType !== 'audio') continue
      if (item.source?.path === file || await resolveSourcePath(item) === file) {
        existing = item
        break
      }
    }
    if (existing) return { item: brief(existing), duplicate: true }
    const language = ['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(input.language) ? input.language : 'auto'
    const title = str(input.title, 120) || baseName(file)
    const item = await store.create('interview', {
      title,
      company: str(input.company, 100),
      role: str(input.role, 100),
      round: str(input.round, 40),
      interviewDate: str(input.interviewDate, 40),
      inputType: 'audio',
      language,
      source: { path: file, filename: path.basename(file), bytes: info.size },
      analyzedAt: null,
      debriefedAt: null,
    })
    return { item: brief(item), duplicate: false }
  }

  async function importNotes(input = {}) {
    const pasted = str(input.text, 500_000)
    const filePath = str(input.path, 500)
    if (pasted === '' && filePath === '') throw new OpError('missing-argument', '导入面试笔记需要文本或文件路径')
    if (pasted !== '' && filePath !== '') throw new OpError('invalid-argument', '文本和文件路径只能二选一')
    let item
    let warning = null
    const meta = {
      company: str(input.company, 100),
      role: str(input.role, 100),
      round: str(input.round, 40),
      interviewDate: str(input.interviewDate, 40),
      inputType: 'notes',
      analyzedAt: null,
      debriefedAt: null,
    }
    if (pasted !== '') {
      const title = str(input.title, 120) || [meta.company, meta.role].filter(Boolean).join(' · ') || '面试笔记'
      item = await store.create('interview', {
        ...meta,
        title,
        source: { path: null, filename: '粘贴文本', bytes: Buffer.byteLength(pasted, 'utf8') },
      })
      await store.writeDoc(item, 'notes', `# ${title}\n\n${pasted}\n`)
      item.extraction = { status: 'ok', method: 'pasted', chars: pasted.length, note: '' }
      await store.save(item)
    } else {
      const file = expandHome(filePath)
      const info = await statFile(file)
      if (!isDocumentFile(file)) throw new OpError('unsupported-file', `不支持的笔记文件类型：${path.extname(file) || '未知'}`)
      const title = str(input.title, 120) || [meta.company, meta.role].filter(Boolean).join(' · ') || baseName(file)
      item = await store.create('interview', {
        ...meta,
        title,
        source: { path: file, filename: path.basename(file), bytes: info.size, sha256: await sha256File(file) },
      })
      const result = await extractText(file, { pythonPath: config.pythonPath })
      const header = `# ${title}\n\n> 来源：${path.basename(file)}（${result.method}）${meta.company ? ` · ${meta.company}` : ''}${meta.role ? ` · ${meta.role}` : ''}\n\n`
      const body = result.text.trim() === '' ? `（未能提取到文本：${result.note}）\n` : `${result.text}\n`
      await store.writeDoc(item, 'notes', header + body)
      item.extraction = { status: result.status, method: result.method, chars: result.text.length, note: result.note }
      if (result.status !== 'ok') item.status = 'needs-text'
      await store.save(item)
      await copySource(item, file)
      warning = result.status === 'ok' ? null : result.note
    }
    return { item: brief((await store.find(item.id)) ?? item), warning }
  }

  async function startTranscription(input = {}) {
    const id = str(input.id, 80)
    let item
    if (id !== '') {
      item = await store.require(id)
      if (item.kind !== 'interview') throw new OpError('invalid-kind', '不是面试记录')
      if (item.inputType !== 'audio') throw new OpError('invalid-kind', '只有音频面试记录可以转写')
    } else {
      if (str(input.recordingPath, 1) === '') throw new OpError('missing-argument', '需要 id 或 recordingPath')
      const imported = await importAudio({
        path: input.recordingPath, company: input.company, role: input.role,
        round: input.round, title: input.title, language: input.language,
      })
      item = await store.require(imported.item.id)
    }
    const file = await resolveSourcePath(item)
    if (typeof file !== 'string' || file === '') throw new OpError('no-recording', '这条面试记录没有录音路径')
    const info = await fs.stat(file).catch(() => null)
    if (!info || !info.isFile()) throw new OpError('file-not-found', `录音文件不存在：${file}`)
    const active = transcriber.list().find(job => job.itemId === item.id && job.active)
    if (active) return { job: active, item: brief(item) }
    item.status = 'transcribing'
    await store.save(item)
    const job = transcriber.start({ item, recordingPath: file, language: input.language ?? item.language ?? 'auto' })
    return { job, item: brief(item) }
  }

  async function jobStatus(input = {}) {
    const jobId = str(input.jobId, 80)
    const job = transcriber.get(jobId)
    if (!job) throw new OpError('not-found', `找不到转写任务：${jobId}`)
    return job
  }

  async function removeInterview(input = {}) {
    const item = await store.require(str(input.id, 80))
    if (item.kind !== 'interview') throw new OpError('invalid-kind', '不是面试记录')
    for (const job of transcriber.list()) {
      if (job.itemId === item.id && job.active) transcriber.cancel(job.id)
    }
    await transcriber.settle(item.id)
    await store.remove(item)
    return { id: item.id }
  }

  // ---- document saving ----

  async function saveDocument(input = {}) {
    const id = str(input.id, 80)
    if (id === '') throw new OpError('missing-argument', 'save_document 需要 id')
    const doc = str(input.doc, 40)
    const text = typeof input.text === 'string' ? input.text : ''
    if (text.trim() === '') throw new OpError('missing-argument', 'save_document 需要非空的 text')
    if (text.length > 2_000_000) throw new OpError('text-too-long', '文档内容过长（上限 200 万字符）')
    const item = await store.update(id, async (item, write) => {
      if (!doc || !DOCS[item.kind][doc]) throw new OpError('invalid-doc', `${item.kind} 不支持文档 ${doc}`)
      if (item.kind === 'interview' && (doc === 'notes' || doc === 'raw')) {
        throw new OpError('invalid-doc', `面试记录的 ${doc} 文档由导入或转写生成，不能直接覆盖`)
      }
      if (input.keyPoints !== undefined) item.keyPoints = normalizeKeyPoints(input.keyPoints)
      await write(doc, text)

      if (item.kind === 'resume' && doc === 'resume') {
        const profile = normalizeProfile(input.profile)
        if (profile !== null) item.profile = profile
        item.status = 'ready'
      } else if (item.kind === 'jd' && doc === 'analysis') {
        // Older direct callers pass the structured tags in summary.
        const summary = normalizeJdSummary(input.jdSummary ?? input.summary)
        if (summary !== null) item.summary = summary
        if (typeof input.summary === 'string') item.summaryText = str(input.summary, 600)
        item.status = 'analyzed'
      } else if (item.kind === 'interview' && doc === 'analysis') {
        item.status = 'analyzed'
        item.analyzedAt = nowIso()
        item.debriefedAt = nowIso()
      } else if (item.kind === 'interview' && doc === 'transcript') {
        if (item.status === 'imported' || item.status === 'transcribed') item.status = 'transcribed'
      } else if (item.kind === 'prep') {
        if (item.status === 'planned') item.status = 'preparing'
      }
    })
    return { item: brief(item), doc, chars: text.length }
  }

  function normalizeKeyPoints(value) {
    if (!Array.isArray(value)) return null
    const points = []
    for (const raw of value.slice(0, MAX_KEY_POINTS)) {
      if (!isPlainObject(raw)) continue
      const title = str(raw.title, 40)
      if (title === '') continue
      const start = typeof raw.start === 'number' && Number.isFinite(raw.start) && raw.start >= 0 ? Math.round(raw.start) : null
      points.push({ title, summary: str(raw.summary, 300), quote: str(raw.quote, 120), start })
    }
    return points
  }

  // ---- mocks ----

  async function createMock(input = {}) {
    let company = str(input.company, 100)
    let role = str(input.role, 100)
    const style = MOCK_STYLES.has(input.style) ? input.style : 'standard'
    const prepId = str(input.prepId, 80)
    const prep = prepId ? await store.require(prepId) : null
    if (prep && prep.kind !== 'prep') throw new OpError('invalid-kind', '关联的不是备战')
    const focus = str(input.focus ?? prep?.focus, 200)
    const jdId = str(input.jdId, 80) || prep?.jdId || ''
    let jd = null
    if (jdId !== '') {
      jd = await store.require(jdId)
      if (jd.kind !== 'jd') throw new OpError('invalid-kind', '关联的不是 JD')
      if (company === '') company = jd.company ?? ''
      if (role === '') role = jd.role ?? ''
    }
    if (prep) {
      if (company === '') company = prep.company ?? ''
      if (role === '') role = prep.role ?? ''
    }
    let resumeId = str(input.resumeId, 80) || prep?.resumeId || ''
    if (resumeId === '') {
      const resumes = await store.all('resume')
      const current = resumes.find(item => item.isDefault) ?? resumes[0]
      resumeId = current?.id ?? ''
    }
    if (resumeId !== '') {
      const resume = await store.find(resumeId)
      if (!resume) throw new OpError('not-found', '关联简历已不存在，请重新指定简历后再开始模拟面试。')
      if (resume.kind !== 'resume') throw new OpError('invalid-kind', '关联的不是简历')
    }
    // A new mock discards unfinished drafts; drafts never count toward the three kept records.
    for (const old of await store.all('mock')) {
      if (old.status === 'draft') await store.remove(old)
    }
    const title = `${company || '模拟'}${role ? ` · ${role}` : ''} · 模拟面试`
    const item = await store.create('mock', {
      title,
      company,
      role,
      resumeId,
      jdId: jd?.id ?? '',
      prepId: prep?.id ?? '',
      style,
      focus,
      status: 'draft',
      startedAt: nowIso(),
      finishedAt: null,
      scores: null,
      techScope: [],
      summary: '',
    })
    return brief(item)
  }

  async function finishMock(input = {}) {
    const id = str(input.id, 80)
    const item = await store.require(id)
    if (item.kind !== 'mock') throw new OpError('invalid-kind', '不是模拟面试记录')
    if (item.status === 'completed') throw new OpError('already-completed', `模拟面试 ${id} 已经结束并保存`)
    const record = typeof input.record === 'string' ? input.record : ''
    const evaluation = typeof input.evaluation === 'string' ? input.evaluation : ''
    if (record.trim() === '') throw new OpError('missing-argument', 'finish_mock 需要非空的 record（整场问答记录）')
    if (evaluation.trim() === '') throw new OpError('missing-argument', 'finish_mock 需要非空的 evaluation（评估）')
    await store.writeDoc(item, 'record', record)
    await store.writeDoc(item, 'evaluation', evaluation)
    item.status = 'completed'
    item.finishedAt = nowIso()
    item.scores = normalizeScores(input.scores)
    item.techScope = strList(input.techScope, 30)
    item.summary = str(input.summary, 600)
    await store.save(item)

    const completed = (await store.all('mock'))
      .filter(entry => entry.status === 'completed')
      .sort((a, b) => String(b.finishedAt ?? b.updatedAt).localeCompare(String(a.finishedAt ?? a.updatedAt)))
    const removed = []
    for (const old of completed.slice(MAX_MOCK_RECORDS)) {
      await store.remove(old)
      removed.push(old.id)
    }
    const kept = completed.slice(0, MAX_MOCK_RECORDS).map(brief)
    return { item: brief(item), kept, removed, maxMocks: MAX_MOCK_RECORDS }
  }

  async function removeMock(input = {}) {
    const item = await store.require(str(input.id, 80))
    if (item.kind !== 'mock') throw new OpError('invalid-kind', '不是模拟面试记录')
    await store.remove(item)
    return { id: item.id }
  }

  // ---- preps ----

  async function createPrep(input = {}) {
    let company = str(input.company, 100)
    let role = str(input.role, 100)
    const jdId = str(input.jdId, 80)
    let jd = null
    if (jdId !== '') {
      jd = await store.require(jdId)
      if (jd.kind !== 'jd') throw new OpError('invalid-kind', '关联的不是 JD')
      if (company === '') company = jd.company ?? ''
      if (role === '') role = jd.role ?? ''
    }
    if (company === '' && role === '' && !jd) throw new OpError('missing-argument', '新建备战需要公司、岗位或关联 JD')
    let interviewAt = str(input.interviewAt, 40)
    if (interviewAt !== '' && Number.isNaN(Date.parse(interviewAt))) throw new OpError('invalid-time', `无效的面试时间：${interviewAt}`)
    let resumeId = str(input.resumeId, 80)
    if (resumeId === '') {
      const current = (await store.all('resume')).find(item => item.isDefault)
      resumeId = current?.id ?? ''
    }
    if (resumeId !== '') {
      const resume = await store.require(resumeId)
      if (resume.kind !== 'resume') throw new OpError('invalid-kind', '关联的不是简历')
    }
    const round = str(input.round, 40)
    const target = [company, role].filter(Boolean).join(' · ') || jd?.title || '岗位 JD'
    const title = str(input.title, 160) || `${target}${round ? ` · ${round}` : ''}备战`
    const item = await store.create('prep', {
      title,
      company,
      role,
      round,
      interviewAt,
      focus: str(input.focus, 300),
      jdId: jd?.id ?? '',
      resumeId,
      status: 'planned',
      plan: { items: [], generatedAt: null },
    })
    return brief(item)
  }

  async function updatePrep(input = {}) {
    const item = await store.update(str(input.id, 80), async item => {
      if (item.kind !== 'prep') throw new OpError('invalid-kind', '不是备战')
      for (const key of ['company', 'role', 'round', 'focus']) {
        if (typeof input[key] === 'string') item[key] = str(input[key], key === 'focus' ? 300 : 100)
      }
      if (typeof input.interviewAt === 'string') {
        const value = str(input.interviewAt, 40)
        if (value !== '' && Number.isNaN(Date.parse(value))) throw new OpError('invalid-time', `无效的面试时间：${value}`)
        item.interviewAt = value
      }
      if (typeof input.title === 'string' && str(input.title, 160) !== '') item.title = str(input.title, 160)
      if (typeof input.jdId === 'string') {
        if (input.jdId === '') item.jdId = ''
        else {
          const jd = await store.require(input.jdId)
          if (jd.kind !== 'jd') throw new OpError('invalid-kind', '关联的不是 JD')
          item.jdId = jd.id
        }
      }
      if (PREP_STATUSES.has(input.status)) item.status = input.status
    })
    return brief(item)
  }

  async function setPlan(input = {}) {
    const item = await store.update(str(input.id, 80), async item => {
      if (item.kind !== 'prep') throw new OpError('invalid-kind', '不是备战')
      const items = normalizePlanItems(input.items, item.plan?.items ?? [])
      if (items.length === 0) throw new OpError('invalid-plan', '计划至少需要一条有效条目')
      await validatePlanRefs(items, item.plan?.items ?? [])
      item.plan = { items, generatedAt: nowIso() }
      if (item.status === 'planned') item.status = 'preparing'
    })
    return { item: brief(item), plan: item.plan }
  }

  async function togglePlanItem(input = {}) {
    const item = await store.update(str(input.id, 80), item => {
      if (item.kind !== 'prep') throw new OpError('invalid-kind', '不是备战')
      const itemId = str(input.itemId, 40)
      const entry = (item.plan?.items ?? []).find(entry => entry.id === itemId)
      if (!entry) throw new OpError('not-found', `找不到计划条目：${itemId}`)
      entry.done = typeof input.done === 'boolean' ? input.done : !entry.done
      entry.doneAt = entry.done ? nowIso() : null
    })
    return { item: brief(item), plan: item.plan }
  }

  async function getPlan(input = {}) {
    const item = await store.require(str(input.id, 80))
    if (item.kind !== 'prep') throw new OpError('invalid-kind', '不是备战')
    const result = { item: brief(item), plan: item.plan ?? { items: [], generatedAt: null } }
    if (input.practice === true) {
      const data = await practiceContext(result.plan.items)
      result.date = localDate(new Date(), input.timeZone)
      result.practice = planPractice({ prep: item, ...data })
    }
    return result
  }

  async function linkPlanPractice(input = {}) {
    const questionRefs = normalizeQuestionRefs(input.questionRefs)
    const item = await store.update(checkId('prep', input.id), async item => {
      const entry = item.plan?.items?.find(one => one.id === input.itemId)
      if (!entry) throw new OpError('not-found', '计划条目已不存在，请刷新后重试')
      if (input.previousRefs !== undefined) {
        const previous = normalizeQuestionRefs(input.previousRefs).map(practiceAddress)
        const current = (entry.questionRefs ?? []).map(practiceAddress)
        if (current.length !== previous.length || current.some((key, i) => key !== previous[i])) {
          throw new OpError('plan-conflict', '关联题目已变更，请刷新计划后重新选题')
        }
      }
      await validatePlanRefs([{ id: entry.id, questionRefs }], [entry])
      entry.questionRefs = questionRefs
      entry.manualQuestionRefs = true
    })
    return { item: brief(item), plan: item.plan }
  }

  async function practiceContext(entries) {
    await ensureMigrated()
    const [interviews, [questions, weaknesses, presetProgress]] = await Promise.all([
      store.all('interview'),
      withInsights(() => Promise.all([readInsights('questions'), readInsights('weaknesses'), readPresetProgress()])),
    ])
    // Only touch banks named by the plan. Missing banks should not hide the remaining tasks.
    const byKey = new Map()
    const refs = entries.flatMap(entry => entry.questionRefs ?? [])
    for (const ref of refs) {
      if (!ref?.bankId) continue
      const key = presetKey(ref.bankId, ref.questionId)
      if (byKey.has(key)) continue
      try {
        byKey.set(key, await presetStem(ref.bankId, ref.questionId))
      } catch (error) {
        if (!['not-found', 'invalid-bank', 'preset-unavailable'].includes(error.code)) throw error
        byKey.set(key, null)
      }
    }
    return { interviews, questions: questions.items, weaknesses: weaknesses.items, presetStems: { byKey }, presetProgress }
  }

  async function getToday(input = {}) {
    const [all, settings] = await Promise.all([store.all('prep'), withSettings(readSettingsFile)])
    const preps = all.filter(prep => prep.status !== 'done')
    const selectedPrepId = settings.selectedPrepId ?? ''
    const selection = selectPrep({ preps, selectedPrepId, timeZone: input.timeZone })
    const pending = (selection.prep?.plan?.items ?? []).filter(task => task.date === selection.date && !task.done)
    const data = selection.prep ? await practiceContext(pending) : {}
    const today = buildToday({ ...data, selectedPrepId }, selection)
    const choices = preps.map(brief)
    return { ...today, choices, prep: choices.find(prep => prep.id === today.prepId) ?? null }
  }

  async function selectTodayPrep(input = {}) {
    const { prepId } = input
    return await withSettings(async () => {
      if (prepId !== '') {
        const prep = await store.require(checkId('prep', prepId))
        if (prep.status === 'done') throw new OpError('invalid-status', '已结束的备战不能设为当前岗位')
      }
      const current = await readSettingsFile()
      if (prepId) current.selectedPrepId = prepId
      else delete current.selectedPrepId
      await writeJson(path.join(root, SETTINGS_FILE), current)
      return { prepId }
    })
  }

  // ---- generic remove for resume/jd/prep ----

  async function removeItem(input = {}) {
    const item = await store.require(str(input.id, 80))
    await store.remove(item)
    return { id: item.id }
  }

  // ---- insights ----

  const normalizeKey = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

  function normalizeEvidence(value) {
    const list = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value])
    const out = []
    for (const raw of list.slice(0, 20)) {
      if (!isPlainObject(raw)) continue
      const quote = str(raw.quote, 500)
      const note = str(raw.note, 300)
      if (quote === '' && note === '') continue
      out.push({
        interviewId: str(raw.interviewId, 80),
        company: str(raw.company, 100),
        date: str(raw.date, 40),
        quote,
        note,
      })
    }
    return out
  }

  const evidenceKey = entry => `${entry.interviewId}|${entry.quote}|${entry.note}`

  async function upsertWeakness(input = {}) {
    return await withInsights(async () => {
      const file = await readInsights('weaknesses')
      const items = file.items
      const topic = str(input.topic, 160)
      if (topic === '') throw new OpError('missing-argument', 'upsertWeakness 需要 topic')
      let target = null
      if (typeof input.id === 'string' && input.id !== '') {
        target = items.find(entry => entry.id === input.id) ?? null
      }
      if (target === null && typeof input.mergeInto === 'string' && input.mergeInto !== '') {
        target = items.find(entry => entry.id === input.mergeInto) ?? null
      }
      if (target === null) {
        const key = normalizeKey(topic)
        target = items.find(entry => normalizeKey(entry.topic) === key) ?? null
      }
      const created = target === null
      if (created) {
        target = {
          id: `wk-${randomBytes(4).toString('hex')}`,
          topic,
          tags: [],
          severity: 'medium',
          status: 'open',
          suggestion: '',
          evidence: [],
          practiceCount: 0,
          lastPracticedAt: null,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        }
        items.push(target)
      }
      if (typeof input.topic === 'string' && input.topic.trim() !== '') target.topic = topic
      if (input.tags !== undefined) target.tags = strList(input.tags, 20)
      if (SEVERITIES.has(input.severity)) target.severity = input.severity
      if (WEAKNESS_STATUSES.has(input.status)) target.status = input.status
      if (typeof input.suggestion === 'string') target.suggestion = str(input.suggestion, 1000)
      for (const entry of normalizeEvidence(input.evidence)) {
        if (!target.evidence.some(old => evidenceKey(old) === evidenceKey(entry))) target.evidence.push(entry)
      }
      target.updatedAt = nowIso()
      await writeInsights('weaknesses', file)
      return { item: target, created, total: items.length }
    })
  }

  async function setWeaknessStatus(input = {}) {
    return await withInsights(async () => {
      const id = str(input.id, 80)
      const status = str(input.status, 20)
      if (!WEAKNESS_STATUSES.has(status)) throw new OpError('invalid-argument', `无效的掌握状态：${status}`)
      const file = await readInsights('weaknesses')
      const target = file.items.find(entry => entry.id === id)
      if (!target) throw new OpError('not-found', `找不到薄弱点：${id}`)
      target.status = status
      target.updatedAt = nowIso()
      await writeInsights('weaknesses', file)
      return { item: target }
    })
  }

  async function removeWeakness(input = {}) {
    return await withInsights(async () => {
      const file = await readInsights('weaknesses')
      const id = str(input.id, 80)
      const before = file.items.length
      file.items = file.items.filter(entry => entry.id !== id)
      if (file.items.length === before) throw new OpError('not-found', `找不到薄弱点：${id}`)
      await writeInsights('weaknesses', file)
      return { id }
    })
  }

  async function listWeaknesses(input = {}) {
    const file = await readInsights('weaknesses')
    const status = str(input.status, 20)
    const severity = str(input.severity, 20)
    const tag = str(input.tag, 60).toLowerCase()
    const query = str(input.query, 100).toLowerCase()
    const items = file.items.filter(item => {
      if (status !== '' && item.status !== status) return false
      if (severity !== '' && item.severity !== severity) return false
      if (tag !== '' && !(item.tags ?? []).some(value => value.toLowerCase() === tag)) return false
      if (query !== '' && !`${item.topic} ${item.suggestion} ${(item.tags ?? []).join(' ')}`.toLowerCase().includes(query)) return false
      return true
    })
    const tags = [...new Set(file.items.flatMap(item => item.tags ?? []))].sort()
    return { items, total: items.length, allTags: tags, counts: {
      open: file.items.filter(i => i.status === 'open').length,
      practicing: file.items.filter(i => i.status === 'practicing').length,
      mastered: file.items.filter(i => i.status === 'mastered').length,
    } }
  }

  function normalizeQuestionSources(value) {
    const list = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value])
    const out = []
    for (const raw of list.slice(0, 50)) {
      if (!isPlainObject(raw)) continue
      const interviewId = str(raw.interviewId, 80)
      const quote = str(raw.quote, 300)
      if (interviewId === '' && quote === '') continue
      out.push({ interviewId, company: str(raw.company, 100), quote })
    }
    return out
  }

  const sourceKey = entry => `${entry.interviewId}|${entry.quote}`

  const hasPersonalContent = item => Boolean(
    item.sourceRefs?.length || item.outline?.trim() || item.aliases?.length || item.companies?.length || item.lastPracticedAt,
  )

  // Quotes are evidence, not separate interview appearances. Keep every distinct quote.
  function refreshQuestionSource(item) {
    const ids = (item.sourceRefs ?? []).map(ref => ref.interviewId)
    const askedCount = new Set(ids.filter(id => /^iv-.+/i.test(id))).size
    let origin = 'manual'
    if (askedCount > 0) origin = 'interview'
    else if (ids.some(id => /^mk-.+/i.test(id))) origin = 'mock'
    else if (item.origin === 'preset' && !hasPersonalContent(item)) origin = 'preset'
    if (item.askedCount === askedCount && item.origin === origin) return false
    item.askedCount = askedCount
    item.origin = origin
    return true
  }

  async function upsertQuestion(input = {}) {
    await ensureMigrated()
    const text = str(input.text, 500)
    if (text === '') throw new OpError('missing-argument', 'upsertQuestion 需要 text')
    const key = normalizeQuestionText(text)
    // A broken preset bundle must not block saving interview questions.
    const stems = await presets.loadStems().catch(() => null)
    const matches = key ? stems?.byNorm.get(key) ?? [] : []
    const exact = matches.length === 1 ? matches[0] : null
    const sources = normalizeQuestionSources(input.sources ?? input.source)
    const outcome = await withInsights(async () => {
      const file = await readInsights('questions')
      const items = file.items
      let target = null
      if (typeof input.id === 'string' && input.id !== '') target = items.find(entry => entry.id === input.id) ?? null
      if (target === null && typeof input.mergeInto === 'string' && input.mergeInto !== '') {
        target = items.find(entry => entry.id === input.mergeInto) ?? null
      }
      if (!target && exact) {
        target = items.find(entry => entry.preset?.bankId === exact.bankId && entry.preset.questionId === exact.questionId) ?? null
      }
      if (target === null) {
        target = items.find(entry => {
          if (!key || (normalizeQuestionText(entry.text) !== key && !entry.aliases?.some(alias => normalizeQuestionText(alias) === key))) return false
          // Never put a fresh, ambiguous quote into the first bank already in the library.
          if (matches.length > 1) {
            if (entry.category !== str(input.category, 60)) return false
            return !entry.preset || sources.some(source => source.interviewId &&
              entry.sourceRefs?.some(ref => ref.interviewId === source.interviewId))
          }
          return true
        }) ?? null
      }
      const created = target === null
      if (created) {
        target = {
          id: `qs-${randomBytes(4).toString('hex')}`,
          text,
          aliases: [],
          category: '',
          companies: [],
          outline: '',
          mastery: 'weak',
          sourceRefs: [],
          askedCount: 0,
          origin: 'manual',
          createdAt: nowIso(),
          updatedAt: nowIso(),
        }
        items.push(target)
      }
      if (!Array.isArray(target.aliases)) target.aliases = []
      if (target.text && normalizeQuestionText(target.text) !== key && !target.aliases.includes(target.text)) {
        target.aliases.push(target.text)
      }
      target.text = text
      if (typeof input.category === 'string') target.category = str(input.category, 60)
      if (!Array.isArray(target.companies)) target.companies = []
      if (input.companies !== undefined) {
        target.companies = [...new Set([...target.companies, ...strList(input.companies, 20)])]
      }
      if (QUESTION_MASTERY.has(input.mastery)) assessQuestion(target, input.mastery)
      if (typeof input.outline === 'string') target.outline = str(input.outline, 3000)
      if (!Array.isArray(target.sourceRefs)) target.sourceRefs = []
      for (const entry of sources) {
        if (!target.sourceRefs.some(old => sourceKey(old) === sourceKey(entry))) {
          target.sourceRefs.push(entry)
          if (entry.company !== '' && !target.companies.includes(entry.company)) target.companies.push(entry.company)
        }
      }
      refreshQuestionSource(target)
      let linked = null
      let progress
      if (!target.preset && exact && !items.some(q => q.preset?.bankId === exact.bankId && q.preset.questionId === exact.questionId)) {
        const progressKey = presetKey(exact.bankId, exact.questionId)
        const saved = await readPresetProgress()
        if (saved.items[progressKey]) {
          if (created && !QUESTION_MASTERY.has(input.mastery)) inheritMastery(target, saved.items[progressKey])
          delete saved.items[progressKey]
          progress = saved
        }
        target.preset = { source: PRESET_SOURCE, bankId: exact.bankId, bankTitle: exact.bankTitle, group: exact.group, questionId: exact.questionId }
        target.link = { via: 'exact', linkedAt: nowIso(), unique: true }
        linked = { bankId: exact.bankId, bankTitle: exact.bankTitle, group: exact.group, questionId: exact.questionId, question: exact.question }
      }
      target.updatedAt = nowIso()
      await writeInsights('questions', file)
      if (progress) await writePresetProgress(progress)
      return { item: target, created, total: items.length, linked }
    })

    let suggestions = []
    if (stems && !outcome.item.preset) {
      const match = await presets.matchQuestion(outcome.item.text)
      const ignores = (await readPresetIgnores()).filter(entry => entry.questionId === outcome.item.id)
      const ignored = new Set(ignores.map(entry => `${entry.bankId}:${entry.presetQuestionId}`))
      suggestions = match.suggestions.filter(item => !ignored.has(`${item.bankId}:${item.questionId}`))
    }
    return { ...outcome, suggestions }
  }

  async function setQuestionMastery(input = {}) {
    await ensureMigrated()
    return await withInsights(async () => {
      const id = str(input.id, 80)
      const mastery = str(input.mastery, 20)
      if (!QUESTION_MASTERY.has(mastery)) throw new OpError('invalid-argument', `无效的掌握度：${mastery}`)
      const file = await readInsights('questions')
      const target = file.items.find(entry => entry.id === id)
      if (!target) throw new OpError('not-found', `找不到题目：${id}`)
      assessQuestion(target, mastery)
      await writeInsights('questions', file)
      return { item: target }
    })
  }

  async function removeQuestion(input = {}) {
    await ensureMigrated()
    return await withInsights(async () => {
      const file = await readInsights('questions')
      const id = str(input.id, 80)
      const before = file.items.length
      file.items = file.items.filter(entry => entry.id !== id)
      if (file.items.length === before) throw new OpError('not-found', `找不到题目：${id}`)
      await writeInsights('questions', file)
      return { id }
    })
  }

  async function listQuestions(input = {}) {
    await ensureMigrated()
    const file = await readInsights('questions')
    const category = str(input.category, 60)
    const mastery = str(input.mastery, 20)
    const bank = str(input.bank, 60)
    const source = str(input.source, 20)
    const query = str(input.query, 120).toLowerCase()
    const filtered = file.items.filter(item => {
      if (category !== '' && item.category !== category) return false
      if (mastery !== '' && item.mastery !== mastery) return false
      if (bank !== '' && item.preset?.bankId !== bank) return false
      if (source === 'preset' && item.preset === undefined) return false
      if (source === 'mine' && item.preset !== undefined) return false
      if (query !== '') {
        const hay = `${item.text} ${(item.aliases ?? []).join(' ')} ${item.category} ${(item.companies ?? []).join(' ')} ${item.preset?.bankTitle ?? ''} ${item.preset?.group ?? ''} ${item.outline}`.toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    }).sort((a, b) => (b.askedCount ?? 0) - (a.askedCount ?? 0))
    const total = filtered.length
    const offset = int(input.offset, 0, 0, 1_000_000)
    const limit = int(input.limit, 200, 1, 500)
    const items = filtered.slice(offset, offset + limit)
    const categories = [...new Set(file.items.map(item => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'))
    const bankCounts = new Map()
    for (const item of file.items) {
      if (item.preset === undefined) continue
      const id = item.preset.bankId
      const entry = bankCounts.get(id) ?? { bankId: id, title: item.preset.bankTitle, group: item.preset.group, count: 0 }
      entry.count++
      bankCounts.set(id, entry)
    }
    return {
      items, total, offset, limit, truncated: offset + items.length < total,
      allCategories: categories,
      allBanks: [...bankCounts.values()],
      counts: {
        total: file.items.length,
        preset: file.items.filter(item => item.preset !== undefined).length,
        mine: file.items.filter(item => item.preset === undefined).length,
      },
    }
  }

  // ---- bundled preset question banks: lazy per-bank files, progress-only until explicitly supplemented ----

  const presetKey = (bankId, questionId) => `${bankId}:${questionId}`

  async function readPresetProgress() {
    const value = await readJson(path.join(root, 'insights', 'presets-progress.json'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { version: 1, items: {}, meta: {} }
    return {
      version: 1,
      items: value.items !== null && typeof value.items === 'object' && !Array.isArray(value.items) ? value.items : {},
      meta: value.meta !== null && typeof value.meta === 'object' && !Array.isArray(value.meta) ? value.meta : {},
    }
  }

  async function writePresetProgress(value) {
    await ensureDir(path.join(root, 'insights'))
    await writeJson(path.join(root, 'insights', 'presets-progress.json'), value)
  }

  async function readPresetIgnores() {
    const value = await readJson(path.join(root, 'insights', 'preset-ignores.json'))
    return value !== null && typeof value === 'object' && Array.isArray(value.items) ? value.items : []
  }

  let migrationPromise = null

  /** One-time cleanup of the previous bulk-import model; idempotent and run lazily before question operations. */
  function ensureMigrated() {
    if (migrationPromise !== null) return migrationPromise
    migrationPromise = withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      for (const item of [...questions.items, ...Object.values(progress.items)]) {
        if (item?.masteryAt) lastAssessment = Math.max(lastAssessment, Date.parse(item.masteryAt) || 0)
      }
      let index = null
      try { index = await presets.loadIndex() } catch { index = null }
      const metaOf = bankId => index?.banks.find(bank => bank.id === bankId) ?? null
      let changed = false
      let progressChanged = false
      const kept = []
      // Older exact matches always chose the first bank. Recheck only those automatic links.
      const needsReview = item => item.link?.via === 'exact' && !item.link.unique && item.preset?.source === PRESET_SOURCE
      const catalog = questions.items.some(needsReview) ? await presets.loadStems().catch(() => null) : null
      for (const item of questions.items) {
        if (catalog && needsReview(item)) {
          const matches = catalog.byNorm.get(normalizeQuestionText(item.text)) ?? []
          if (matches.length > 1) {
            delete item.link
            delete item.preset
            changed = true
          } else if (matches.length === 1 && matches[0].questionId === item.preset.questionId) {
            item.link.unique = true
            changed = true
          }
        }
        let preset = item.preset && item.preset.source === PRESET_SOURCE && typeof item.preset.bankId === 'string'
          ? { ...item.preset }
          : null
        if (preset === null && item.referenceSource && typeof item.referenceSource.bankId === 'string') {
          const meta = metaOf(item.referenceSource.bankId)
          if (meta && typeof item.referenceSource.questionId === 'string') {
            preset = { source: PRESET_SOURCE, bankId: meta.id, bankTitle: meta.title, group: meta.group, questionId: item.referenceSource.questionId }
            changed = true
          }
        }
        if (preset !== null) {
          const meta = metaOf(preset.bankId)
          const filled = {
            source: PRESET_SOURCE,
            bankId: preset.bankId,
            bankTitle: preset.bankTitle || meta?.title || preset.bankId,
            group: preset.group || meta?.group || '',
            questionId: preset.questionId,
          }
          if (JSON.stringify(filled) !== JSON.stringify(preset)) { preset = filled; changed = true }
          const isBulkCopy = item.id.startsWith('qs-xlc-')
            && !hasPersonalContent(item)
            && (item.askedCount ?? 0) === 0
          if (isBulkCopy) {
            const key = presetKey(preset.bankId, preset.questionId)
            const existing = progress.items[key]
            if (!existing || ((item.mastery ?? 'weak') !== 'weak' && (existing.mastery ?? 'weak') === 'weak')) {
              progress.items[key] = {
                bankId: preset.bankId, questionId: preset.questionId, mastery: item.mastery || 'weak',
                createdAt: item.createdAt || nowIso(), updatedAt: item.updatedAt || nowIso(),
              }
              progressChanged = true
            }
            changed = true
            continue
          }
          if (!item.origin) { item.origin = 'preset'; changed = true }
          if (!item.link) { item.link = { via: 'exact', linkedAt: item.updatedAt || nowIso() }; changed = true }
          item.preset = preset
        }
        if ('referenceAnswer' in item || 'referenceSource' in item) {
          delete item.referenceAnswer
          delete item.referenceSource
          changed = true
        }
        if (refreshQuestionSource(item)) changed = true
        kept.push(item)
      }
      if (changed) { questions.items = kept; await writeInsights('questions', questions) }
      if (progressChanged) await writePresetProgress(progress)
      try { await fs.rm(path.join(root, 'insights', 'presets.json'), { force: true }) } catch { /* legacy file may not exist */ }
      return progress
    }).catch(error => { migrationPromise = null; throw error })
    return migrationPromise
  }

  const wasPracticed = item => Boolean(item?.lastPracticedAt || (item?.mastery && item.mastery !== 'weak'))

  // Keep assessment ordering independent of edits and links, including saves in the same millisecond.
  let lastAssessment = 0
  function assessQuestion(item, mastery, at = nowIso()) {
    lastAssessment = Math.max(Date.parse(at), lastAssessment + 1)
    item.mastery = mastery
    item.masteryAt = new Date(lastAssessment).toISOString()
    item.updatedAt = at
  }

  // Legacy records have no separate assessment timestamp. An initial weak is not a rating.
  function ratedAt(item) {
    if (item.masteryAt || item.lastPracticedAt) return item.masteryAt || item.lastPracticedAt
    return wasPracticed(item) ? item.updatedAt ?? item.createdAt ?? '' : null
  }

  function inheritMastery(target, prior) {
    if (!QUESTION_MASTERY.has(prior?.mastery)) return
    const current = ratedAt(target)
    const source = ratedAt(prior)
    if (source !== null && (current === null || source > current)) {
      target.mastery = prior.mastery
      target.masteryAt = source
    }
  }

  // The client updates expanded rows without reloading earlier pages of the bank.
  function presetState(record, progress) {
    return {
      mastery: record?.mastery ?? progress?.mastery ?? 'weak',
      inMine: Boolean(record), recordId: record?.id ?? null, origin: record?.origin ?? null,
      askedCount: record?.askedCount ?? 0, companies: record?.companies ?? [],
      hasRealEvidence: (record?.askedCount ?? 0) > 0, practiced: wasPracticed(record ?? progress),
    }
  }

  function collectBankStats(questionItems, progress) {
    const stats = new Map()
    const get = id => {
      if (!stats.has(id)) stats.set(id, { inMine: new Set(), practiced: new Set() })
      return stats.get(id)
    }
    for (const item of questionItems) {
      const preset = item.preset
      if (!preset || preset.source !== PRESET_SOURCE) continue
      const entry = get(preset.bankId)
      const key = presetKey(preset.bankId, preset.questionId)
      entry.inMine.add(key)
      if (wasPracticed(item)) entry.practiced.add(key)
    }
    for (const [key, entry] of Object.entries(progress.items)) {
      if (wasPracticed(entry) && !get(entry.bankId).inMine.has(key)) get(entry.bankId).practiced.add(key)
    }
    return stats
  }

  function canonicalByPresetKey(questionItems) {
    const map = new Map()
    for (const item of questionItems) {
      const preset = item.preset
      if (!preset || preset.source !== PRESET_SOURCE) continue
      const key = presetKey(preset.bankId, preset.questionId)
      if (!map.has(key)) map.set(key, item)
    }
    return map
  }

  function mergeCanonicalRecords(target, other) {
    // Older practice logs address the merged record by its original ID.
    target.mergedQuestionIds = [...new Set([...(target.mergedQuestionIds ?? []), other.id, ...(other.mergedQuestionIds ?? [])])]
    const refs = [...(target.sourceRefs ?? [])]
    for (const ref of other.sourceRefs ?? []) {
      if (!refs.some(old => sourceKey(old) === sourceKey(ref))) refs.push(ref)
    }
    target.sourceRefs = refs
    target.companies = [...new Set([...(target.companies ?? []), ...(other.companies ?? [])])]
    const aliases = new Set([...(target.aliases ?? []), ...(other.aliases ?? [])])
    if (other.text && normalizeKey(other.text) !== normalizeKey(target.text)) aliases.add(other.text)
    target.aliases = [...aliases]
    if (other.outline && !target.outline?.includes(other.outline)) {
      target.outline = [target.outline, other.outline].filter(Boolean).join('\n\n')
    }
    if (other.lastPracticedAt && other.lastPracticedAt > (target.lastPracticedAt ?? '')) target.lastPracticedAt = other.lastPracticedAt
    refreshQuestionSource(target)
    if (target.createdAt && other.createdAt && other.createdAt < target.createdAt) target.createdAt = other.createdAt
    target.updatedAt = nowIso()
  }

  async function listPresetBanks() {
    await ensureMigrated()
    const index = await presets.loadIndex()
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const stats = collectBankStats(questions.items, progress)
      return {
        source: index.source,
        fetchedAt: index.fetchedAt ?? null,
        groups: index.groups ?? [],
        totalQuestions: index.totalQuestions ?? 0,
        recent: progress.meta?.lastBankId
          ? { bankId: progress.meta.lastBankId, section: progress.meta.lastSection ?? '', questionId: progress.meta.lastQuestionId ?? '', visitedAt: progress.meta.visitedAt ?? null }
          : null,
        banks: index.banks.map(bank => {
          const entry = stats.get(bank.id)
          return {
            id: bank.id, title: bank.title, group: bank.group, questionCount: bank.questionCount,
            sectionCount: bank.sectionCount ?? 0, keywords: bank.keywords ?? [], sourceUrl: bank.sourceUrl,
            inMine: entry ? entry.inMine.size : 0, practiced: entry ? entry.practiced.size : 0,
          }
        }),
      }
    })
  }

  function termInText(text, term) {
    const t = String(term ?? '').toLowerCase()
    if (t === '' || text === '') return false
    if (/^[a-z0-9+#.]+$/.test(t) && t.length <= 3) {
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text)
    }
    return text.includes(t)
  }

  async function recommendPresetBanks() {
    await ensureMigrated()
    const index = await presets.loadIndex()
    const resumes = await store.all('resume')
    const resume = resumes.find(item => item.isDefault) ?? resumes[0] ?? null
    let resumeText = ''
    if (resume) resumeText = await store.readDoc(resume, 'resume') ?? await store.readDoc(resume, 'text') ?? ''
    const profile = resume?.profile ?? null
    const stack = (profile?.stack ?? []).map(value => String(value).trim()).filter(Boolean)
    const headline = [profile?.title, ...(profile?.highlights ?? [])].filter(Boolean).join(' ').toLowerCase()
    const lowerResume = resumeText.toLowerCase()
    const preps = (await store.all('prep')).filter(prep => prep.status !== 'done' && prep.jdId)
    const jdKeywords = []
    for (const prep of preps) {
      const jd = await store.find(prep.jdId)
      if (!jd) continue
      jdKeywords.push(...(jd.summary?.keywords ?? []), ...(jd.summary?.focus ?? []))
    }
    const weaknesses = (await readInsights('weaknesses')).items.filter(item => item.status !== 'mastered')
    const weaknessText = weaknesses.map(item => `${item.topic} ${(item.tags ?? []).join(' ')}`).join(' ').toLowerCase()
    const questions = await readInsights('questions')
    const progress = await readPresetProgress()
    const stats = collectBankStats(questions.items, progress)
    const hasSignal = resume !== null || jdKeywords.length > 0 || weaknesses.length > 0
    const recommendations = []
    for (const bank of index.banks) {
      let score = 0
      const reasons = []
      for (const rawKeyword of bank.keywords ?? []) {
        const keyword = String(rawKeyword).toLowerCase()
        if (keyword === '') continue
        let hit = false
        const stackHit = stack.find(value => {
          const lower = value.toLowerCase()
          return lower === keyword || (keyword.length >= 2 && lower.includes(keyword)) || (lower.length >= 2 && keyword.includes(lower))
        })
        if (stackHit) { score += 4; reasons.push(`简历：${stackHit}`); hit = true }
        if (!hit && termInText(headline, keyword)) { score += 1; reasons.push(`简历提到 ${keyword}`); hit = true }
        if (!hit && lowerResume !== '' && keyword.length >= 2 && termInText(lowerResume, keyword)) { score += 1; reasons.push(`简历提到 ${keyword}`); hit = true }
        const jdHit = jdKeywords.find(value => {
          const lower = String(value).toLowerCase()
          return lower === keyword || (keyword.length >= 2 && lower.includes(keyword)) || (lower.length >= 2 && keyword.includes(lower))
        })
        if (jdHit) { score += 3; reasons.push(`JD：${jdHit}`); hit = true }
        if (!hit && weaknessText !== '' && keyword.length >= 2 && termInText(weaknessText, keyword)) { score += 2; reasons.push(`薄弱点：${keyword}`); hit = true }
      }
      if (score > 0) {
        const entry = stats.get(bank.id)
        recommendations.push({
          bankId: bank.id, title: bank.title, group: bank.group, questionCount: bank.questionCount, score,
          reasons: [...new Set(reasons)].slice(0, 4),
          inMine: entry ? entry.inMine.size : 0, practiced: entry ? entry.practiced.size : 0,
        })
      }
    }
    recommendations.sort((a, b) => b.score - a.score)
    return {
      resume: resume
        ? { id: resume.id, title: resume.title, years: profile?.years ?? '', role: profile?.title ?? '', stack: stack.slice(0, 8), status: resume.status }
        : null,
      signals: { jdKeywords: [...new Set(jdKeywords)].slice(0, 8), weaknesses: weaknesses.length },
      recommendations: hasSignal ? recommendations.slice(0, 8) : [],
    }
  }

  async function presetQuestions(input = {}) {
    await ensureMigrated()
    const bank = await presets.loadBank(str(input.bankId, 60))
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const byKey = canonicalByPresetKey(questions.items)
      const sectionFilter = str(input.section, 20)
      const masteryFilter = str(input.mastery, 20)
      const query = str(input.query, 100).toLowerCase()
      const sections = (bank.sections ?? []).map((section, index) => ({
        id: `s${String(index + 1).padStart(2, '0')}`,
        title: section.title === '全部' ? bank.title : section.title,
        count: (section.questions ?? []).length,
      }))
      const all = []
      let number = 0
      for (const [index, section] of (bank.sections ?? []).entries()) {
        const sectionId = `s${String(index + 1).padStart(2, '0')}`
        const sectionTitle = section.title === '全部' ? bank.title : section.title
        for (const question of section.questions ?? []) {
          number++
          const key = presetKey(bank.id, question.id)
          const record = byKey.get(key) ?? null
          const entry = progress.items[key] ?? null
          all.push({
            id: question.id,
            number,
            question: question.question,
            section: sectionId,
            sectionTitle,
            ...presetState(record, entry),
          })
        }
      }
      const masteryCounts = { weak: 0, ok: 0, strong: 0 }
      for (const item of all) masteryCounts[item.mastery] = (masteryCounts[item.mastery] ?? 0) + 1
      let filtered = all
      if (sectionFilter !== '') filtered = filtered.filter(item => item.section === sectionFilter)
      if (masteryFilter !== '') filtered = filtered.filter(item => item.mastery === masteryFilter)
      if (query !== '') filtered = filtered.filter(item => item.question.toLowerCase().includes(query))
      const offset = int(input.offset, 0, 0, 1_000_000)
      const limit = int(input.limit, 20, 1, 100)
      const items = filtered.slice(offset, offset + limit)
      return {
        bank: { id: bank.id, title: bank.title, group: bank.group, questionCount: bank.questionCount, sourceUrl: bank.sourceUrl },
        sections,
        items,
        total: filtered.length,
        allTotal: all.length,
        offset,
        limit,
        truncated: offset + items.length < filtered.length,
        masteryCounts,
        inMineCount: all.filter(item => item.inMine).length,
        practicedCount: all.filter(item => item.practiced).length,
        realCount: all.filter(item => item.hasRealEvidence).length,
      }
    })
  }

  async function presetStem(bankId, questionId) {
    const bank = await presets.loadBank(bankId)
    for (const section of bank.sections ?? []) {
      const question = (section.questions ?? []).find(entry => entry.id === questionId)
      if (question) return {
        bankId: bank.id, bankTitle: bank.title, group: bank.group, questionId,
        question: question.question, answer: question.answer ?? '',
        followups: question.followups, criteria: question.criteria,
        section: section.title === '全部' ? bank.title : section.title,
      }
    }
    throw new OpError('not-found', `找不到预置题目：${bankId}/${questionId}`)
  }

  async function presetQuestion(input = {}) {
    await ensureMigrated()
    const stem = await presetStem(str(input.bankId, 60), str(input.questionId ?? input.id, 60))
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const key = presetKey(stem.bankId, stem.questionId)
      const record = canonicalByPresetKey(questions.items).get(key) ?? null
      return { ...stem, ...presetState(record, progress.items[key]), outline: record?.outline ?? '' }
    })
  }

  async function searchPresetQuestions(input = {}) {
    await ensureMigrated()
    const query = str(input.query, 100).trim()
    if (query === '') throw new OpError('missing-argument', '搜索需要关键词')
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const offset = int(input.offset, 0, 0, 1_000_000)
    const limit = int(input.limit, 20, 1, 50)
    const stems = await presets.loadStems()
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const byKey = canonicalByPresetKey(questions.items)
      const hits = []
      for (const item of stems.list) {
        const lowerQuestion = item.question.toLowerCase()
        const hay = `${lowerQuestion} ${item.bankTitle.toLowerCase()} ${item.section.toLowerCase()} ${item.answer.toLowerCase()}`
        if (!terms.every(term => hay.includes(term))) continue
        const key = presetKey(item.bankId, item.questionId)
        const record = byKey.get(key) ?? null
        const entry = progress.items[key] ?? null
        const questionMatch = terms.every(term => lowerQuestion.includes(term))
        let excerpt = item.answer.replace(/\s+/g, ' ').slice(0, 160)
        const lowerAnswer = item.answer.toLowerCase()
        const positions = terms.map(term => lowerAnswer.indexOf(term)).filter(pos => pos >= 0)
        if (!questionMatch && positions.length > 0) {
          const start = Math.max(0, Math.min(...positions) - 40)
          const flat = item.answer.replace(/\s+/g, ' ')
          excerpt = (start > 0 ? '…' : '') + flat.slice(start, start + 160) + '…'
        }
        hits.push({
          bankId: item.bankId, bankTitle: item.bankTitle, group: item.group, questionId: item.questionId,
          question: item.question, section: item.section,
          mastery: record?.mastery ?? entry?.mastery ?? 'weak', inMine: record !== null, recordId: record?.id ?? null,
          excerpt, questionMatch,
        })
      }
      hits.sort((a, b) => Number(b.questionMatch) - Number(a.questionMatch))
      return { query, total: hits.length, offset, limit, truncated: offset + limit < hits.length, items: hits.slice(offset, offset + limit) }
    })
  }

  // Prepare the link in memory. The caller owns the insights queue and commits the edits.
  function attachPreset(questions, progress, stem, { reuseUnlinked = false } = {}) {
    const { bankId, questionId, bankTitle, group } = stem
    const key = presetKey(bankId, questionId)
    const entry = progress.items[key]
    const defaultId = `qs-p-${bankId}-${questionId.split('-').pop()}`
    const previous = questions.items.find(item => item.id === defaultId)
    // Only an explicit re-supplement may reclaim a detached personal record.
    let record = canonicalByPresetKey(questions.items).get(key) ?? (reuseUnlinked && !previous?.preset ? previous : null)
    const created = !record
    const changed = !record?.preset || Boolean(entry)
    if (created) {
      const reserved = previous || questions.items.some(item => item.mergedQuestionIds?.includes(defaultId))
      record = {
        id: reserved ? `qs-${randomBytes(4).toString('hex')}` : defaultId,
        text: stem.question, aliases: [], category: stem.section, companies: [], outline: '',
        mastery: 'weak', sourceRefs: [], askedCount: 0, origin: 'preset', createdAt: entry?.createdAt ?? nowIso(),
      }
      questions.items.push(record)
    }
    if (!record.preset) {
      record.preset = { source: PRESET_SOURCE, bankId, bankTitle, group, questionId }
      record.link = { via: 'user', linkedAt: nowIso() }
    }
    if (entry) {
      inheritMastery(record, entry)
      delete progress.items[key]
    }
    if (changed) record.updatedAt = nowIso()
    return { record, created, changed }
  }

  async function supplementPresetQuestion(input = {}, { reuseUnlinked = true } = {}) {
    await ensureMigrated()
    const stem = await presetStem(str(input.bankId, 60), str(input.questionId, 60))
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const { record, created, changed } = attachPreset(questions, progress, stem, { reuseUnlinked })
      if (changed) {
        await writeInsights('questions', questions)
        await writePresetProgress(progress)
      }
      return { record, created, state: presetState(record) }
    })
  }

  async function markPresetQuestion(input = {}) {
    const marked = await supplementPresetQuestion(input, { reuseUnlinked: false })
    const mastery = str(input.mastery, 20)
    if (!QUESTION_MASTERY.has(mastery)) throw new OpError('invalid-argument', `无效的掌握度：${mastery}`)
    const record = await withInsights(async () => {
      const questions = await readInsights('questions')
      const target = questions.items.find(item => item.id === marked.record.id)
      if (!target) throw new OpError('not-found', `找不到题目：${marked.record.id}`)
      assessQuestion(target, mastery)
      await writeInsights('questions', questions)
      return target
    })
    return { record, created: marked.created, state: presetState(record) }
  }

  async function linkQuestionPreset(input = {}) {
    await ensureMigrated()
    const questionId = str(input.questionId, 80)
    const bankId = str(input.bankId, 60)
    const presetQuestionId = str(input.presetQuestionId, 60)
    if (questionId === '' || bankId === '' || presetQuestionId === '') throw new OpError('missing-argument', 'linkPreset 需要 questionId、bankId 和 presetQuestionId')
    const stems = await presets.loadStems()
    const stem = stems.byKey.get(presetKey(bankId, presetQuestionId))
    if (!stem) throw new OpError('not-found', `找不到预置题目：${bankId}/${presetQuestionId}`)
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const target = questions.items.find(item => item.id === questionId)
      if (!target) throw new OpError('not-found', `找不到题目：${questionId}`)
      const other = questions.items.find(item => item.id !== target.id && item.preset?.source === PRESET_SOURCE && item.preset.bankId === bankId && item.preset.questionId === presetQuestionId) ?? null
      const key = presetKey(bankId, presetQuestionId)
      inheritMastery(target, other ?? progress.items[key])
      let mergedFrom = null
      if (other) {
        mergeCanonicalRecords(target, other)
        questions.items = questions.items.filter(item => item.id !== other.id)
        mergedFrom = other.id
      }
      target.preset = { source: PRESET_SOURCE, bankId, bankTitle: stem.bankTitle, group: stem.group, questionId: presetQuestionId }
      target.link = { via: 'user', linkedAt: nowIso() }
      refreshQuestionSource(target)
      target.updatedAt = nowIso()
      delete progress.items[key]
      await writeInsights('questions', questions)
      await writePresetProgress(progress)
      return { record: target, mergedFrom }
    })
  }

  async function unlinkQuestionPreset(input = {}) {
    await ensureMigrated()
    const id = str(input.questionId, 80)
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const progress = await readPresetProgress()
      const target = questions.items.find(item => item.id === id)
      if (!target) throw new OpError('not-found', `找不到题目：${id}`)
      const preset = target.preset
      if (!preset) return { removed: false, unlinked: false, record: target, state: presetState(null) }
      const key = presetKey(preset.bankId, preset.questionId)
      if (target.origin === 'preset' && !hasPersonalContent(target)) {
        if (target.mastery && target.mastery !== 'weak') {
          progress.items[key] = {
            bankId: preset.bankId, questionId: preset.questionId, mastery: target.mastery,
            masteryAt: target.masteryAt ?? target.updatedAt,
            createdAt: target.createdAt, updatedAt: nowIso(),
          }
        }
        questions.items = questions.items.filter(item => item.id !== id)
        await writeInsights('questions', questions)
        await writePresetProgress(progress)
        return { removed: true, unlinked: true, id, state: presetState(null, progress.items[key]) }
      }
      delete target.preset
      delete target.link
      refreshQuestionSource(target)
      target.updatedAt = nowIso()
      await writeInsights('questions', questions)
      return { removed: false, unlinked: true, record: target, state: presetState(null, progress.items[key]) }
    })
  }

  async function matchPresetQuestion(input = {}) {
    await ensureMigrated()
    const questionId = str(input.questionId, 80)
    let text = str(input.text, 500)
    let record = null
    if (questionId !== '') {
      const questions = await readInsights('questions')
      record = questions.items.find(item => item.id === questionId) ?? null
      if (!record) throw new OpError('not-found', `找不到题目：${questionId}`)
      text = record.text
    }
    if (text === '') throw new OpError('missing-argument', '匹配需要 text 或 questionId')
    const result = await presets.matchQuestion(text)
    const ignored = new Set((await readPresetIgnores())
      .filter(entry => entry.questionId === questionId && questionId !== '')
      .map(entry => `${entry.bankId}:${entry.presetQuestionId}`))
    const brief = item => item === null ? null : ({
      bankId: item.bankId, bankTitle: item.bankTitle, group: item.group,
      questionId: item.questionId, question: item.question, section: item.section,
    })
    return {
      exact: brief(result.exact),
      suggestions: result.suggestions.filter(item => !ignored.has(`${item.bankId}:${item.questionId}`)),
      alreadyLinked: record?.preset ?? null,
    }
  }

  async function ignorePresetSuggestion(input = {}) {
    await ensureMigrated()
    const entry = {
      questionId: str(input.questionId, 80),
      bankId: str(input.bankId, 60),
      presetQuestionId: str(input.presetQuestionId, 60),
      ignoredAt: nowIso(),
    }
    if (entry.questionId === '' || entry.bankId === '' || entry.presetQuestionId === '') throw new OpError('missing-argument', '忽略候选需要 questionId、bankId 和 presetQuestionId')
    return await withInsights(async () => {
      const file = await readJson(path.join(root, 'insights', 'preset-ignores.json'))
      const items = file !== null && typeof file === 'object' && Array.isArray(file.items) ? file.items : []
      if (!items.some(old => old.questionId === entry.questionId && old.bankId === entry.bankId && old.presetQuestionId === entry.presetQuestionId)) items.push(entry)
      await ensureDir(path.join(root, 'insights'))
      await writeJson(path.join(root, 'insights', 'preset-ignores.json'), { version: 1, items })
      return { ignored: true }
    })
  }

  async function visitPreset(input = {}) {
    await ensureMigrated()
    const bankId = str(input.bankId, 60)
    if (!/^[a-z0-9_]+$/.test(bankId)) throw new OpError('invalid-bank', `无效的预置题库：${bankId}`)
    return await withInsights(async () => {
      const progress = await readPresetProgress()
      progress.meta = {
        ...progress.meta,
        lastBankId: bankId,
        lastSection: str(input.section, 20),
        lastQuestionId: str(input.questionId, 60),
        visitedAt: nowIso(),
      }
      await writePresetProgress(progress)
      return progress.meta
    })
  }

  function applyQuestionPractice(target, result, at) {
    assessQuestion(target, result === 'pass' ? 'strong' : result === 'partial' ? 'ok' : 'weak', at)
    target.lastPracticedAt = at
    refreshQuestionSource(target)
  }

  function practiceAddress({ bankId, questionId }) {
    if (!questionId || questionId !== str(questionId, 80) ||
        (bankId !== undefined && (!bankId || bankId !== str(bankId, 60)))) {
      throw new OpError('invalid-argument', '请选择有效的练习题目')
    }
    return bankId ? presetKey(bankId, questionId) : questionId
  }

  async function readLogBytes() {
    try {
      return await fs.readFile(practiceLog)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return Buffer.alloc(0)
    }
  }

  async function readPracticeLog() {
    const bytes = await readLogBytes()
    const entries = []
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (Array.isArray(entry?.questionIds) && ['pass', 'partial', 'fail'].includes(entry.result)) entries.push(entry)
      } catch {
        // A damaged historical line must not hide later complete attempts.
      }
    }
    return { entries, bytes }
  }

  function practiceHistory(record, entries) {
    const ids = new Set([record.id, ...(record.mergedQuestionIds ?? [])])
    let count = 0
    let previous = null
    for (const entry of entries) {
      if (!entry.questionIds.some(id => ids.has(id))) continue
      count++
      previous = { at: entry.at, result: entry.result, note: str(entry.note, 500) }
    }
    return { count, previous }
  }

  async function getPractice(input = {}) {
    const key = practiceAddress(input)
    await ensureMigrated()
    return await withInsights(async () => {
      const questions = await readInsights('questions')
      const record = input.bankId
        ? canonicalByPresetKey(questions.items).get(key) ?? null
        : questions.items.find(item => item.id === key)
      if (!input.bankId && !record) throw new OpError('not-found', '练习题目已不存在，请刷新题库')
      let stem
      if (input.bankId) {
        stem = await presetStem(input.bankId, input.questionId)
      } else if (record.preset) {
        try {
          stem = await presetStem(record.preset.bankId, record.preset.questionId)
        } catch (error) {
          // Personal outlines remain usable if the referenced bank is no longer installed.
          if (!['not-found', 'preset-unavailable'].includes(error.code)) throw error
        }
      }
      const history = record ? practiceHistory(record, (await readPracticeLog()).entries) : { count: 0, previous: null }
      return {
        record, question: input.bankId ? stem.question : record.text,
        outline: record?.outline ?? '', answer: stem?.answer ?? '', ...history,
        followups: record?.followups ?? stem?.followups, criteria: record?.criteria ?? stem?.criteria,
      }
    })
  }

  async function savePractice(input = {}) {
    const key = practiceAddress(input)
    const { result, attemptId } = input
    if (!attemptId || attemptId !== str(attemptId, 128)) throw new OpError('invalid-argument', '缺少有效的练习轮次 ID')
    if (!['pass', 'partial', 'fail'].includes(result)) throw new OpError('invalid-argument', '请选择本次自评结果')
    if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 500)) {
      throw new OpError('invalid-argument', '练习笔记最多 500 字')
    }
    const note = str(input.note, 500)
    await ensureMigrated()
    return await withInsights(async () => {
      const { entries, bytes } = await readPracticeLog()
      const questions = await readInsights('questions')
      const saved = entries.find(entry => entry.attemptId === attemptId)
      const response = record => ({ record, state: record.preset ? presetState(record) : null, ...practiceHistory(record, entries) })
      if (saved) {
        if (saved.practiceKey !== key || saved.result !== result || saved.note !== note) {
          throw new OpError('attempt-conflict', '本轮已保存其他自评，请刷新后再练')
        }
        // A delayed replay returns current progress without undoing newer assessments.
        const id = saved.questionIds[0]
        const record = questions.items.find(item => item.id === id || item.mergedQuestionIds?.includes(id))
        if (!record) throw new OpError('not-found', '已练题目已移除，请刷新题库')
        return response(record)
      }

      const before = structuredClone(questions)
      let record
      let progress
      let priorProgress
      if (input.bankId) {
        const stem = await presetStem(input.bankId, input.questionId)
        progress = await readPresetProgress()
        priorProgress = progress.items[key]
        record = attachPreset(questions, progress, stem).record
      } else {
        record = questions.items.find(item => item.id === key)
        if (!record) throw new OpError('not-found', '练习题目已不存在，请刷新题库')
      }
      const at = nowIso()
      applyQuestionPractice(record, result, at)
      const entry = { at, result, questionIds: [record.id], weaknessIds: [], note, attemptId, practiceKey: key }
      await writeInsights('questions', questions)
      try {
        if (priorProgress) await writePresetProgress(progress)
        await appendPracticeLog(entry, bytes)
      } catch (error) {
        // No other insights writer can run until these snapshots have been restored.
        await writeInsights('questions', before)
        if (priorProgress) {
          progress.items[key] = priorProgress
          await writePresetProgress(progress)
        }
        throw error
      }
      entries.push(entry)
      return response(record)
    })
  }

  async function recordPractice(input = {}) {
    await ensureMigrated()
    const result = ['pass', 'partial', 'fail'].includes(input.result) ? input.result : null
    if (result === null) throw new OpError('invalid-argument', 'result 必须是 pass、partial 或 fail')
    const weaknessIds = strList(input.weaknessIds, 30)
    const questionIds = strList(input.questionIds, 30)
    const note = str(input.note, 500)
    const updatedWeaknesses = []
    const updatedQuestions = []
    await withInsights(async () => {
      const weaknesses = await readInsights('weaknesses')
      let changed = false
      for (const id of weaknessIds) {
        const target = weaknesses.items.find(entry => entry.id === id)
        if (!target) continue
        target.practiceCount = (target.practiceCount ?? 0) + 1
        target.lastPracticedAt = nowIso()
        // Only a clear pass promotes to mastered; partial or fail puts the item back into practice.
        target.status = result === 'pass' ? 'mastered' : 'practicing'
        target.updatedAt = nowIso()
        updatedWeaknesses.push(target)
        changed = true
      }
      if (changed) await writeInsights('weaknesses', weaknesses)
      const questions = await readInsights('questions')
      let qChanged = false
      for (const id of questionIds) {
        const target = questions.items.find(entry => entry.id === id)
        if (!target) continue
        applyQuestionPractice(target, result, nowIso())
        updatedQuestions.push(target)
        qChanged = true
      }
      if (qChanged) await writeInsights('questions', questions)
      await appendPracticeLog({ at: nowIso(), result, weaknessIds, questionIds, note })
    })
    return { result, weaknesses: updatedWeaknesses, questions: updatedQuestions }
  }

  const compactQuestion = (item, outlineLimit) => ({
    id: item.id,
    text: item.text,
    category: item.category,
    companies: item.companies ?? [],
    mastery: item.mastery,
    askedCount: item.askedCount ?? 0,
    ...(item.preset ? { preset: { bankId: item.preset.bankId, bankTitle: item.preset.bankTitle } } : {}),
    ...(item.outline ? { outline: excerpt(item.outline, outlineLimit) } : {}),
    ...(item.preset ? { hasReferenceAnswer: true } : {}),
  })

  async function insightsSummary() {
    const [weaknesses, questions] = await Promise.all([listWeaknesses({}), listQuestions({ limit: 500 })])
    return {
      weaknessCounts: weaknesses.counts,
      weaknesses: weaknesses.items.filter(item => item.status !== 'mastered').slice(0, 40),
      questionCount: questions.total,
      topQuestions: questions.items.slice(0, 30).map(item => compactQuestion(item, 300)),
    }
  }

  // ---- context bundles for the agent ----

  const excerpt = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符，可用 get 读取完整内容）`)

  async function prepContext(input = {}) {
    const prepId = str(input.prepId ?? input.id, 80)
    const jdIdInput = str(input.jdId, 80)
    let prep = null
    let jd = null
    if (prepId !== '') {
      prep = await store.require(prepId)
      if (prep.kind !== 'prep') throw new OpError('invalid-kind', '不是备战')
      if (prep.jdId) jd = await store.find(prep.jdId)
    }
    if (jd === null && jdIdInput !== '') {
      jd = await store.require(jdIdInput)
      if (jd.kind !== 'jd') throw new OpError('invalid-kind', '不是 JD')
    }
    const company = str(input.company, 100) || prep?.company || jd?.company || ''
    const resume = prep?.resumeId
      ? await store.find(prep.resumeId)
      : (await store.all('resume')).find(item => item.isDefault) ?? null
    await ensureMigrated()
    const [interviews, mocks, weaknesses, questions] = await Promise.all([
      store.all('interview'), store.all('mock'), readInsights('weaknesses'), readInsights('questions'),
    ])
    const sameCompany = interviews.filter(item => item.status === 'analyzed' && company !== '' && item.company === company)
      .slice(0, 5)
    const interviewDocs = []
    for (const item of sameCompany) {
      const text = await store.readDoc(item, 'analysis')
      if (text === null) continue
      interviewDocs.push({ id: item.id, title: item.title, company: item.company, role: item.role, round: item.round, analysisExcerpt: excerpt(text, 2500) })
    }
    const resumeText = resume ? await store.readDoc(resume, 'resume') ?? await store.readDoc(resume, 'text') : null
    const jdText = jd ? await store.readDoc(jd, 'analysis') ?? await store.readDoc(jd, 'text') : null
    const existingDocs = {}
    for (const doc of Object.keys(prep?.docs ?? {})) {
      const text = await store.readDoc(prep, doc)
      existingDocs[doc] = text === null ? null : excerpt(text, doc === 'outline' ? 6000 : 3000)
    }
    return {
      prep: prep === null ? null : brief(prep),
      jd: jd === null ? null : { ...brief(jd), analysisExcerpt: jdText === null ? '' : excerpt(jdText, 5000) },
      resume: resume === null ? null : {
        ...brief(resume),
        resumeExcerpt: resumeText === null ? '' : excerpt(resumeText, 7000),
      },
      resumeWarning: prep?.resumeId && !resume ? '备战关联的简历已不存在，请确认要使用的简历。' : null,
      sameCompanyInterviews: interviewDocs,
      openWeaknesses: weaknesses.items.filter(item => item.status !== 'mastered').slice(0, 30),
      topQuestions: questions.items.slice().sort((a, b) => (b.askedCount ?? 0) - (a.askedCount ?? 0)).slice(0, 25).map(item => compactQuestion(item, 400)),
      linkedMocks: mocks.filter(item => item.status === 'completed' && ((prep && item.prepId === prep.id) || (jd && item.jdId === jd.id)))
        .sort((a, b) => String(b.finishedAt ?? '').localeCompare(String(a.finishedAt ?? '')))
        .slice(0, MAX_MOCK_RECORDS)
        .map(item => ({ id: item.id, title: item.title, finishedAt: item.finishedAt, scores: item.scores, summary: item.summary })),
      existingDocs,
    }
  }

  async function mockContext(input = {}) {
    const mockId = str(input.id, 80)
    const mock = await store.require(mockId)
    if (mock.kind !== 'mock') throw new OpError('invalid-kind', '不是模拟面试记录')
    const resume = mock.resumeId ? await store.find(mock.resumeId) : null
    const jd = mock.jdId ? await store.find(mock.jdId) : null
    const prep = mock.prepId ? await store.find(mock.prepId) : null
    const insights = await insightsSummary()
    const resumeText = resume ? await store.readDoc(resume, 'resume') ?? await store.readDoc(resume, 'text') : null
    const jdText = jd ? await store.readDoc(jd, 'analysis') ?? await store.readDoc(jd, 'text') : null
    const outline = prep ? await store.readDoc(prep, 'outline') : null
    const interviews = (await store.all('interview')).filter(item => item.status === 'analyzed' &&
      ((mock.company !== '' && item.company === mock.company) || (mock.role !== '' && item.role === mock.role))).slice(0, 3)
    const analyses = []
    for (const item of interviews) {
      const text = await store.readDoc(item, 'analysis')
      if (text !== null) analyses.push({ id: item.id, title: item.title, company: item.company, analysisExcerpt: excerpt(text, 1800) })
    }
    return {
      mock: brief(mock),
      resume: resume === null ? null : { ...brief(resume), profile: resume.profile ?? null, resumeExcerpt: resumeText === null ? '' : excerpt(resumeText, 7000) },
      resumeWarning: mock.resumeId && !resume ? '模拟面试关联的简历已不存在，请确认要使用的简历。' : null,
      jd: jd === null ? null : { ...brief(jd), analysisExcerpt: jdText === null ? '' : excerpt(jdText, 4500) },
      prep: prep === null ? null : { ...brief(prep), outlineExcerpt: outline === null ? '' : excerpt(outline, 6000) },
      openWeaknesses: insights.weaknesses,
      topQuestions: insights.topQuestions,
      relevantInterviews: analyses,
    }
  }

  // ---- plugin settings (bound work session) ----

  function withSettings(task) {
    const next = settingsChain.then(task, task)
    settingsChain = next.catch(() => {})
    return next
  }

  async function readSettingsFile() {
    const value = await readJson(path.join(root, SETTINGS_FILE))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  async function getSettings() {
    return await withSettings(async () => {
      const value = await readSettingsFile()
      return {
        sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
        boundAt: typeof value.boundAt === 'string' ? value.boundAt : null,
      }
    })
  }

  async function bindSession(input = {}) {
    const sessionId = str(input.sessionId, 200)
    if (sessionId === '') throw new OpError('missing-argument', 'sessionId 不能为空')
    return await withSettings(async () => {
      const current = await readSettingsFile()
      const next = { ...current, sessionId, boundAt: nowIso() }
      await ensureDir(root)
      await writeJson(path.join(root, SETTINGS_FILE), next)
      return { sessionId: next.sessionId, boundAt: next.boundAt }
    })
  }

  async function clearSession() {
    return await withSettings(async () => {
      const current = await readSettingsFile()
      const next = { ...current }
      delete next.sessionId
      delete next.boundAt
      await ensureDir(root)
      await writeJson(path.join(root, SETTINGS_FILE), next)
      return { sessionId: '', boundAt: null }
    })
  }

  // ---- single-file uploads ----

  function sanitizeUploadName(value) {
    const raw = typeof value === 'string' ? value : ''
    const last = raw.replace(/\\/g, '/').split('/').pop() ?? ''
    return last.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  }

  async function uploadBegin(input = {}) {
    const kind = str(input.kind, 20)
    if (!['resume', 'jd', 'audio', 'notes'].includes(kind)) throw new OpError('invalid-kind', `不支持的上传类型：${kind || '空'}`)
    const filename = sanitizeUploadName(input.filename)
    if (filename === '' || filename === '.' || filename === '..') throw new OpError('invalid-argument', '文件名无效')
    const ext = path.extname(filename).toLowerCase()
    const allowed = kind === 'audio'
      ? isAudioFile(filename)
      : DOC_UPLOAD_EXTENSIONS.has(ext) || (kind === 'jd' && IMAGE_UPLOAD_EXTENSIONS.has(ext))
    if (!allowed) {
      throw new OpError('unsupported-file', `不支持的文件类型：${ext || '未知'}`)
    }
    return await uploads.create({ kind, filename, ext, size: Number(input.size) })
  }

  async function importUploadedAudio(session, input, sha) {
    const filename = session.filename
    const language = ['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(input.language) ? input.language : 'auto'
    const title = str(input.title, 120) || baseName(filename)
    const item = await store.create('interview', {
      title,
      company: str(input.company, 100),
      role: str(input.role, 100),
      round: str(input.round, 40),
      interviewDate: str(input.interviewDate, 40),
      inputType: 'audio',
      language,
      source: { path: session.tempPath, filename, bytes: session.size, sha256: sha },
      analyzedAt: null,
      debriefedAt: null,
    })
    try {
      const sourceDir = path.join(store.dirOf(item), 'source')
      await ensureDir(sourceDir)
      const target = path.join(sourceDir, filename)
      try {
        await fs.rename(session.tempPath, target)
      } catch (error) {
        if (error.code !== 'EXDEV') throw error
        await fs.copyFile(session.tempPath, target)
        await fs.rm(session.tempPath, { force: true })
      }
      item.source.path = target
      await ensureMediaOptimized(item, target)
      await store.save(item)
    } catch (error) {
      // Never leave an interview pointing at a file that was not stored.
      await store.remove(item).catch(() => {})
      throw error
    }
    return { item: brief((await store.find(item.id)) ?? item), duplicate: false, warning: null }
  }

  async function uploadFinish(input = {}) {
    const id = str(input.uploadId, 80)
    if (!/^[a-f0-9]{32}$/.test(id)) throw new OpError('upload-not-found', '上传会话不存在或已过期')
    const session = uploads.get(id)
    if (!session) throw new OpError('upload-not-found', '上传会话不存在或已过期')
    if (session.state === 'consumed') return session.result
    if (session.state !== 'done') throw new OpError('upload-not-ready', '文件还没有上传完成')
    let sha = ''
    try {
      sha = await sha256File(session.tempPath)
    } catch {
      throw new OpError('upload-not-found', '上传的临时文件不存在，请重新选择文件')
    }
    const storeKind = session.kind === 'audio' || session.kind === 'notes' ? 'interview' : session.kind
    const existing = (await store.all(storeKind)).find(item =>
      item.source?.sha256 === sha && (storeKind !== 'interview' || item.inputType === session.kind))
    if (existing) {
      const result = { item: brief(existing), duplicate: true, warning: null }
      await uploads.complete(session, result)
      return result
    }
    let result
    if (session.kind === 'resume') {
      result = await importResume({ path: session.tempPath, title: input.title })
    } else if (session.kind === 'jd') {
      result = await importJd({ path: session.tempPath, company: input.company, role: input.role, title: input.title })
    } else if (session.kind === 'notes') {
      result = await importNotes({
        path: session.tempPath, company: input.company, role: input.role,
        round: input.round, interviewDate: input.interviewDate, title: input.title,
      })
    } else {
      result = await importUploadedAudio(session, input, sha)
    }
    await uploads.complete(session, result)
    return result
  }

  async function uploadAbort(input = {}) {
    return { aborted: await uploads.cancel(str(input.uploadId, 80)) }
  }

  async function handleUploadRequest(req, res, peer) {
    return await uploads.handleUpload(req, res, peer)
  }

  // ---- disposal / status ----

  const practiceVoice = createPracticeVoice(getSpeech)

  function dispose() {
    practiceVoice.dispose()
    transcriber.dispose()
    uploads.dispose()
  }

  return {
    root,
    store,
    overview,
    list,
    get,
    search,
    requireItem,
    resolveSourcePath,
    ensureMediaOptimized,
    brief,
    importResume,
    setDefaultResume,
    importJd,
    importAudio,
    importNotes,
    startTranscription,
    jobStatus,
    jobs: () => transcriber.list(),
    cancelJob: input => ({ cancelled: transcriber.cancel(str(input.jobId, 80)) }),
    removeInterview,
    saveDocument,
    createMock,
    finishMock,
    removeMock,
    createPrep,
    updatePrep,
    setPlan,
    getPlan,
    getToday,
    selectTodayPrep,
    linkPlanPractice,
    togglePlanItem,
    removeItem,
    upsertWeakness,
    setWeaknessStatus,
    removeWeakness,
    listWeaknesses,
    upsertQuestion,
    setQuestionMastery,
    removeQuestion,
    listQuestions,
    listPresetBanks,
    recommendPresetBanks,
    presetQuestions,
    presetQuestion,
    searchPresetQuestions,
    supplementPresetQuestion,
    markPresetQuestion,
    linkQuestionPreset,
    unlinkQuestionPreset,
    matchPresetQuestion,
    ignorePresetSuggestion,
    visitPreset,
    getPractice,
    savePractice,
    transcribePractice: practiceVoice.transcribe,
    recordPractice,
    insightsSummary,
    prepContext,
    mockContext,
    getSettings,
    bindSession,
    clearSession,
    uploadBegin,
    uploadFinish,
    uploadAbort,
    handleUploadRequest,
    dispose,
    setRpc: value => { rpc = value },
    setMedia: value => { media = value },
  }
}
