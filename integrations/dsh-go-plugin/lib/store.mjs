/**
 * Zero-config local vault storage compatible with postgrad-study-engine
 * Schema 1.0 open study records (records/study_records.jsonl).
 *
 * Uses atomic temp-file renames for JSON state and prefix-preserving appends
 * for JSONL ledgers. Rejects raw chat transcript payloads.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const CLIENT_ID = 'dsh-go-study'
export const SCHEMA_VERSION = '1.0'
export const MAX_SUMMARY_CHARS = 12_000
export const MAX_MISTAKE_TITLE_CHARS = 80
export const MAX_MISTAKE_DETAIL_CHARS = 1_500
export const MAX_WORD_CHARS = 80
export const MAX_MEANING_CHARS = 300
export const MAX_MNEMONIC_CHARS = 600
export const MAX_CONTEXT_CHARS = 4_000
export const ROLLOVER_HOUR = 4

const FORBIDDEN_TRANSCRIPT_KEYS = new Set([
  'transcript',
  'raw_transcript',
  'full_chat',
  'chat_history',
  'conversation',
  'messages',
])

const ALLOWED_RECORD_KEYS = new Set([
  'summary',
  'subject_label',
  'subject',
  'topic',
  'source_ref',
  'occurred_on',
  'occurred_at',
])

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function defaultVaultRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-go-study', 'vault')
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clipText(value, maxChars) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxChars)
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** Local study day key with 04:00 rollover (UTC+8 friendly fallback). */
export function studyDayKey(now = new Date(), tzOffsetMinutes = null) {
  const offset = tzOffsetMinutes === null ? -now.getTimezoneOffset() : tzOffsetMinutes
  const shiftedMs = now.getTime() + offset * 60_000 - ROLLOVER_HOUR * 3_600_000
  const d = new Date(shiftedMs)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** Match Python json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':')). */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Non-finite numbers are not allowed in canonical JSON')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const keys = Object.keys(value).sort()
  const pairs = []
  for (const key of keys) {
    if (value[key] === undefined) continue
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`)
  }
  return `{${pairs.join(',')}}`
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function rejectTranscriptFields(value) {
  if (Array.isArray(value)) {
    for (const item of value) rejectTranscriptFields(item)
    return
  }
  if (!isPlainObject(value)) return
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_TRANSCRIPT_KEYS.has(key.toLowerCase())) {
      throw new Error(`禁止存入完整聊天字段：${key}`)
    }
    rejectTranscriptFields(nested)
  }
}

export function normalizeStudyRecordPayload(raw) {
  if (!isPlainObject(raw)) throw new Error('学习记录内容必须是对象')
  rejectTranscriptFields(raw)
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RECORD_KEYS.has(key)) {
      throw new Error(`不支持的学习记录字段：${key}`)
    }
  }
  const summary = clipText(raw.summary, MAX_SUMMARY_CHARS + 1)
  if (!summary) throw new Error('学习记录摘要不能为空')
  if (raw.summary.trim().length > MAX_SUMMARY_CHARS) {
    throw new Error(`单条学习记录不能超过 ${MAX_SUMMARY_CHARS} 字`)
  }
  const out = { summary }
  const subjectLabel = clipText(raw.subject_label ?? raw.subject ?? '', 64)
  if (subjectLabel) out.subject_label = subjectLabel
  const topic = clipText(raw.topic ?? '', 120)
  if (topic) out.topic = topic
  const sourceRef = clipText(raw.source_ref ?? '', 200)
  if (sourceRef) out.source_ref = sourceRef
  if (raw.occurred_on !== undefined && raw.occurred_on !== '') {
    const day = String(raw.occurred_on).trim()
    if (!DATE_RE.test(day)) throw new Error('occurred_on 格式应为 YYYY-MM-DD')
    out.occurred_on = day
  } else if (raw.occurred_at !== undefined && raw.occurred_at !== '') {
    const ts = String(raw.occurred_at).trim()
    if (Number.isNaN(Date.parse(ts))) throw new Error('occurred_at 时间格式无效')
    out.occurred_at = ts
  }
  return out
}

function writeFileAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const fd = openSync(tmpPath, 'w', 0o600)
  try {
    writeSync(fd, buf, 0, buf.length)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Ignore cleanup failure after rename error.
    }
    throw err
  }
}

function writeJsonAtomic(filePath, data) {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`)
}

function appendJsonlAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true })
  const prefix = existsSync(filePath) ? readFileSync(filePath) : Buffer.alloc(0)
  const line = `${JSON.stringify(obj)}\n`
  const needsNewline = prefix.length > 0 && prefix[prefix.length - 1] !== 0x0a
  const payload = Buffer.from(needsNewline ? `\n${line}` : line, 'utf8')
  writeFileAtomic(filePath, Buffer.concat([prefix, payload]))
}

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function readJsonlRecords(filePath) {
  if (!existsSync(filePath)) return []
  const raw = readFileSync(filePath, 'utf8')
  const rows = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/^\uFEFF/, '').trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (isPlainObject(parsed)) rows.push(parsed)
    } catch {
      // Skip malformed trailing line without breaking readback.
    }
  }
  return rows
}

function normalizeMatchKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s,.;:!?，。；：！？、'"“”‘’()（）[\]【】]+/g, '')
}

export function createStudyStore(options = {}) {
  const rootDir = resolve(options.rootDir || defaultVaultRoot())
  const nowFn = options.now || (() => new Date())
  const paths = {
    records: join(rootDir, 'records', 'study_records.jsonl'),
    mistakes: join(rootDir, 'state', 'mistakes.json'),
    vocab: join(rootDir, 'state', 'vocab.json'),
    cursor: join(rootDir, 'state', 'review_cursor.json'),
    context: join(rootDir, 'analysis', 'learner_context.md'),
    dailyDir: join(rootDir, 'analysis', 'daily'),
  }

  const listeners = new Set()

  function notify() {
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // Keep listeners isolated.
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function ensureLayout() {
    for (const dir of [
      join(rootDir, 'records'),
      join(rootDir, 'state'),
      join(rootDir, 'analysis', 'daily'),
    ]) {
      mkdirSync(dir, { recursive: true })
    }
  }

  function loadMistakeState() {
    const data = readJsonSafe(paths.mistakes, { schema_version: SCHEMA_VERSION, items: [] })
    return Array.isArray(data?.items) ? data : { schema_version: SCHEMA_VERSION, items: [] }
  }

  function loadVocabState() {
    const data = readJsonSafe(paths.vocab, {
      schema_version: SCHEMA_VERSION,
      words: [],
      anki_summary: null,
      anki_source: null,
    })
    return {
      schema_version: SCHEMA_VERSION,
      words: Array.isArray(data?.words) ? data.words : [],
      anki_summary: isPlainObject(data?.anki_summary) ? data.anki_summary : null,
      anki_source: isPlainObject(data?.anki_source) ? data.anki_source : null,
    }
  }

  function loadCursorState() {
    const data = readJsonSafe(paths.cursor, {
      schema_version: SCHEMA_VERSION,
      processed_record_ids: [],
      last_review_day: null,
      last_review_at: null,
      archived_sessions: {},
    })
    return {
      schema_version: SCHEMA_VERSION,
      processed_record_ids: Array.isArray(data?.processed_record_ids) ? data.processed_record_ids : [],
      last_review_day: typeof data?.last_review_day === 'string' ? data.last_review_day : null,
      last_review_at: typeof data?.last_review_at === 'string' ? data.last_review_at : null,
      archived_sessions: isPlainObject(data?.archived_sessions) ? data.archived_sessions : {},
    }
  }

  function addRecord(rawPayload, meta = {}) {
    ensureLayout()
    const payload = normalizeStudyRecordPayload(rawPayload)
    const nowIso = nowFn().toISOString()
    const requestHash = sha256Hex(canonicalJson(payload))
    const recordId = clipText(meta.record_id || '', 96) || `dsh-${randomUUID().replace(/-/g, '')}`

    const existing = readJsonlRecords(paths.records)
    const dupById = existing.find((row) => row.record_id === recordId)
    if (dupById) {
      if (dupById.request_hash && dupById.request_hash !== requestHash) {
        throw new Error(`同一记录编号已存在且内容不同：${recordId}`)
      }
      return { record: dupById, duplicate: true }
    }
    if (meta.dedupeByHash === true) {
      const dupByHash = existing.find((row) => row.request_hash === requestHash)
      if (dupByHash) return { record: dupByHash, duplicate: true }
    }

    const record = {
      schema_version: SCHEMA_VERSION,
      record_id: recordId,
      request_hash: requestHash,
      request_created_at: nowIso,
      received_at: nowIso,
      client: clipText(meta.client || CLIENT_ID, 40) || CLIENT_ID,
      ...payload,
    }
    appendJsonlAtomic(paths.records, record)
    notify()
    return { record, duplicate: false }
  }

  function listRecords(opts = {}) {
    const rows = readJsonlRecords(paths.records)
    const query = clipText(opts.query || '', 120).toLowerCase()
    const filtered = query
      ? rows.filter((r) => {
          const text = [r.summary, r.subject_label, r.topic, r.source_ref].filter(Boolean).join('\n').toLowerCase()
          return text.includes(query)
        })
      : rows
    const ordered = filtered.slice().reverse()
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : ordered.length
    return ordered.slice(0, limit)
  }

  function deleteRecord(recordId) {
    ensureLayout()
    const rows = readJsonlRecords(paths.records)
    const next = rows.filter((r) => r.record_id !== recordId)
    if (next.length === rows.length) return false
    const content = next.length > 0 ? `${next.map((r) => JSON.stringify(r)).join('\n')}\n` : ''
    writeFileAtomic(paths.records, content)
    notify()
    return true
  }

  function addOrBumpMistake(input = {}) {
    ensureLayout()
    rejectTranscriptFields(input)
    const title = clipText(input.title, MAX_MISTAKE_TITLE_CHARS)
    if (!title) throw new Error('错因标题不能为空')
    const detail = clipText(input.detail || '', MAX_MISTAKE_DETAIL_CHARS)
    const subject = clipText(input.subject || '', 40)
    const nowIso = nowFn().toISOString()
    const matchKey = normalizeMatchKey(title)

    const state = loadMistakeState()
    const existing = state.items.find(
      (item) => item.status === 'active' && normalizeMatchKey(item.title) === matchKey,
    )
    if (existing) {
      existing.count = (Number(existing.count) || 1) + 1
      existing.updated_at = nowIso
      if (detail) existing.detail = detail
      if (subject && !existing.subject) existing.subject = subject
      writeJsonAtomic(paths.mistakes, state)
      notify()
      return { mistake: existing, bumped: true }
    }

    const mistake = {
      id: `err-${randomUUID().slice(0, 8)}`,
      title,
      detail,
      subject,
      count: 1,
      status: 'active',
      created_at: nowIso,
      updated_at: nowIso,
    }
    state.items.unshift(mistake)
    writeJsonAtomic(paths.mistakes, state)
    notify()
    return { mistake, bumped: false }
  }

  function resolveMistake(id, resolved = true) {
    ensureLayout()
    const state = loadMistakeState()
    const target = state.items.find((item) => item.id === id)
    if (!target) return null
    target.status = resolved ? 'resolved' : 'active'
    target.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.mistakes, state)
    notify()
    return target
  }

  function deleteMistake(id) {
    ensureLayout()
    const state = loadMistakeState()
    const next = state.items.filter((item) => item.id !== id)
    if (next.length === state.items.length) return false
    state.items = next
    writeJsonAtomic(paths.mistakes, state)
    notify()
    return true
  }

  function listMistakes(opts = {}) {
    const state = loadMistakeState()
    const status = opts.status || 'active'
    const query = clipText(opts.query || '', 120).toLowerCase()
    let items = status === 'all' ? state.items : state.items.filter((item) => item.status === status)
    if (query) {
      items = items.filter((item) =>
        [item.title, item.detail, item.subject].filter(Boolean).join('\n').toLowerCase().includes(query),
      )
    }
    items = items.slice().sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1
      const cDiff = (Number(b.count) || 1) - (Number(a.count) || 1)
      if (cDiff !== 0) return cDiff
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : items.length
    return items.slice(0, limit)
  }

  function upsertWord(input = {}) {
    ensureLayout()
    const word = clipText(input.word, MAX_WORD_CHARS)
    if (!word) throw new Error('单词不能为空')
    const meaning = clipText(input.meaning || '', MAX_MEANING_CHARS)
    const mnemonic = clipText(input.mnemonic || '', MAX_MNEMONIC_CHARS)
    const source = clipText(input.source || 'manual', 24)
    const pack = clipText(input.pack || '', 32)
    const lapses = Number.isFinite(input.lapses) ? Math.max(0, Math.floor(input.lapses)) : undefined
    const flagged = typeof input.flagged === 'boolean' ? input.flagged : undefined
    const nowIso = nowFn().toISOString()
    const key = word.toLowerCase()

    const state = loadVocabState()
    const existing = state.words.find((w) => String(w.word || '').toLowerCase() === key)
    if (existing) {
      if (meaning) existing.meaning = meaning
      if (mnemonic) existing.mnemonic = mnemonic
      if (flagged !== undefined) existing.flagged = flagged
      if (lapses !== undefined) existing.lapses = Math.max(existing.lapses || 0, lapses)
      if (source && source !== 'manual') existing.source = source
      if (pack && !existing.pack) existing.pack = pack
      existing.updated_at = nowIso
      writeJsonAtomic(paths.vocab, state)
      notify()
      return { word: existing, created: false }
    }

    const entry = {
      id: `w-${randomUUID().slice(0, 8)}`,
      word,
      meaning,
      mnemonic,
      flagged: flagged ?? false,
      lapses: lapses ?? 0,
      mastery: 0,
      last_reviewed_at: null,
      next_review_at: null,
      source,
      pack,
      updated_at: nowIso,
    }
    state.words.unshift(entry)
    writeJsonAtomic(paths.vocab, state)
    notify()
    return { word: entry, created: true }
  }

  function importWordPack(packId, entries = []) {
    ensureLayout()
    const cleanPack = clipText(packId || 'pack', 32) || 'pack'
    const nowIso = nowFn().toISOString()
    const state = loadVocabState()
    const byKey = new Map(state.words.map((w) => [String(w.word || '').toLowerCase(), w]))
    let imported = 0
    let skipped = 0

    for (const item of entries) {
      const word = clipText(item?.word, MAX_WORD_CHARS)
      if (!word) continue
      const key = word.toLowerCase()
      const meaning = clipText(item?.meaning || '', MAX_MEANING_CHARS)
      const mnemonic = clipText(item?.mnemonic || '', MAX_MNEMONIC_CHARS)
      const existing = byKey.get(key)
      if (existing) {
        let patched = false
        if (!existing.meaning && meaning) {
          existing.meaning = meaning
          patched = true
        }
        if (!existing.mnemonic && mnemonic) {
          existing.mnemonic = mnemonic
          patched = true
        }
        if (!existing.pack) existing.pack = cleanPack
        if (patched) existing.updated_at = nowIso
        skipped += 1
        continue
      }
      const entry = {
        id: `w-${randomUUID().slice(0, 8)}`,
        word,
        meaning,
        mnemonic,
        flagged: false,
        lapses: 0,
        mastery: 0,
        last_reviewed_at: null,
        next_review_at: null,
        source: 'pack',
        pack: cleanPack,
        updated_at: nowIso,
      }
      state.words.push(entry)
      byKey.set(key, entry)
      imported += 1
    }

    writeJsonAtomic(paths.vocab, state)
    notify()
    return { imported, skipped, total: state.words.length }
  }

  const KNOW_INTERVAL_HOURS = [12, 24, 72, 168, 360]

  function reviewWord(wordOrId, outcome) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    if (!targetKey) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    const nowDate = nowFn()
    const nowMs = nowDate.getTime()
    const nowIso = nowDate.toISOString()

    if (outcome === 'know') {
      const nextMastery = (Number(entry.mastery) || 0) + 1
      const hours = KNOW_INTERVAL_HOURS[Math.min(nextMastery - 1, KNOW_INTERVAL_HOURS.length - 1)]
      entry.mastery = nextMastery
      entry.next_review_at = nowMs + hours * 3_600_000
    } else if (outcome === 'forgot') {
      entry.lapses = (Number(entry.lapses) || 0) + 1
      entry.mastery = 0
      entry.next_review_at = nowMs + 2 * 60_000
    } else {
      throw new Error(`不支持的复习结果：${outcome}`)
    }
    entry.last_reviewed_at = nowIso
    entry.updated_at = nowIso
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function getFlashcardQueue(opts = {}) {
    const state = loadVocabState()
    const nowMs = nowFn().getTime()
    const excludeKey = String(opts.excludeWord || '').trim().toLowerCase()
    const preferredKey = String(opts.preferredWord || '').trim().toLowerCase()

    const isDue = (w) => !w.next_review_at || Number(w.next_review_at) <= nowMs
    const queue = state.words.slice().sort((a, b) => {
      const aDue = isDue(a)
      const bDue = isDue(b)
      if (aDue !== bDue) return aDue ? -1 : 1
      if (Boolean(b.flagged) !== Boolean(a.flagged)) return b.flagged ? 1 : -1
      const lDiff = (Number(b.lapses) || 0) - (Number(a.lapses) || 0)
      if (lDiff !== 0) return lDiff
      const mDiff = (Number(a.mastery) || 0) - (Number(b.mastery) || 0)
      if (mDiff !== 0) return mDiff
      const aNext = Number(a.next_review_at) || 0
      const bNext = Number(b.next_review_at) || 0
      if (aNext !== bNext) return aNext - bNext
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })

    if (excludeKey && queue.length > 1) {
      const idx = queue.findIndex((w) => String(w.word || '').toLowerCase() === excludeKey)
      if (idx >= 0) {
        const [moved] = queue.splice(idx, 1)
        queue.push(moved)
      }
    }

    let current = queue[0] || null
    if (preferredKey) {
      const found = queue.find(
        (w) => String(w.word || '').toLowerCase() === preferredKey || String(w.id || '').toLowerCase() === preferredKey,
      )
      if (found) current = found
    }

    const dueCount = state.words.filter((w) => isDue(w)).length
    const masteredCount = state.words.filter((w) => (Number(w.mastery) || 0) >= 1).length
    const flaggedCount = state.words.filter((w) => Boolean(w.flagged)).length

    return {
      current,
      queue,
      total: state.words.length,
      dueCount,
      masteredCount,
      flaggedCount,
    }
  }

  function getAnkiSource() {
    return loadVocabState().anki_source
  }

  function setAnkiSource(sourceInfo) {
    ensureLayout()
    const state = loadVocabState()
    const nowIso = nowFn().toISOString()
    state.anki_source = sourceInfo
      ? {
          path: clipText(sourceInfo.path || '', 500),
          label: clipText(sourceInfo.label || '', 120),
          mtime_ms: Number(sourceInfo.mtime_ms ?? sourceInfo.mtimeMs ?? 0) || 0,
          size: Number(sourceInfo.size ?? 0) || 0,
          synced_at: sourceInfo.synced_at || nowIso,
        }
      : null
    writeJsonAtomic(paths.vocab, state)
    notify()
    return state.anki_source
  }

  function clearAnkiSource() {
    return setAnkiSource(null)
  }

  function flagWord(wordOrId, flagged = true) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    if (!targetKey) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    entry.flagged = Boolean(flagged)
    entry.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function updateMnemonic(wordOrId, mnemonic, clearFlag = true) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    const cleaned = clipText(mnemonic, MAX_MNEMONIC_CHARS)
    if (!targetKey || !cleaned) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    entry.mnemonic = cleaned
    if (clearFlag) entry.flagged = false
    entry.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function deleteWord(wordOrId) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    const state = loadVocabState()
    const next = state.words.filter(
      (w) => String(w.id || '').toLowerCase() !== targetKey && String(w.word || '').toLowerCase() !== targetKey,
    )
    if (next.length === state.words.length) return false
    state.words = next
    writeJsonAtomic(paths.vocab, state)
    notify()
    return true
  }

  function listVocab(opts = {}) {
    const state = loadVocabState()
    let words = state.words.slice()
    if (opts.onlyFlagged) words = words.filter((w) => w.flagged)
    if (opts.onlyHard) words = words.filter((w) => w.flagged || (Number(w.lapses) || 0) >= 2)
    words.sort((a, b) => {
      if (Boolean(b.flagged) !== Boolean(a.flagged)) return b.flagged ? 1 : -1
      const lDiff = (Number(b.lapses) || 0) - (Number(a.lapses) || 0)
      if (lDiff !== 0) return lDiff
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : words.length
    return {
      words: words.slice(0, limit),
      total: state.words.length,
      anki_summary: state.anki_summary,
      anki_source: state.anki_source,
    }
  }

  function saveAnkiSnapshot(summary, importedWords = []) {
    ensureLayout()
    const nowIso = nowFn().toISOString()
    const state = loadVocabState()
    const byKey = new Map(state.words.map((w) => [String(w.word || '').toLowerCase(), w]))

    for (const item of importedWords) {
      const word = clipText(item.word, MAX_WORD_CHARS)
      if (!word) continue
      const key = word.toLowerCase()
      const meaning = clipText(item.meaning || '', MAX_MEANING_CHARS)
      const lapses = Math.max(0, Math.floor(Number(item.lapses) || 0))
      const flagged = Boolean(item.flagged)
      const source = clipText(item.source || 'anki', 24)
      const existing = byKey.get(key)
      if (existing) {
        if (meaning) existing.meaning = meaning
        existing.lapses = Math.max(existing.lapses || 0, lapses)
        if (flagged) existing.flagged = true
        existing.source = source
        existing.updated_at = nowIso
      } else {
        const entry = {
          id: `w-${randomUUID().slice(0, 8)}`,
          word,
          meaning,
          mnemonic: '',
          flagged,
          lapses,
          mastery: 0,
          last_reviewed_at: null,
          next_review_at: null,
          source,
          pack: '',
          updated_at: nowIso,
        }
        state.words.push(entry)
        byKey.set(key, entry)
      }
    }

    state.anki_summary = {
      ...summary,
      imported_at: nowIso,
    }
    writeJsonAtomic(paths.vocab, state)
    notify()
    return state.anki_summary
  }

  function getLearnerContext() {
    if (!existsSync(paths.context)) return ''
    try {
      return readFileSync(paths.context, 'utf8').trim()
    } catch {
      return ''
    }
  }

  function getReviewCursor() {
    return loadCursorState()
  }

  function pendingReviewRecords() {
    const records = readJsonlRecords(paths.records)
    const cursor = loadCursorState()
    const seen = new Set(cursor.processed_record_ids)
    return records.filter((r) => !seen.has(r.record_id))
  }

  function needsCrossDayReview(now = nowFn()) {
    const today = studyDayKey(now)
    const cursor = loadCursorState()
    const pending = pendingReviewRecords()
    return pending.length > 0 && cursor.last_review_day !== today
  }

  function saveDailyReview({ contextText, dailyText, processedRecordIds, dayKey }) {
    ensureLayout()
    const day = dayKey && DATE_RE.test(dayKey) ? dayKey : studyDayKey(nowFn())
    const cleanContext = clipText(contextText, MAX_CONTEXT_CHARS)
    const cleanDaily = clipText(dailyText || contextText, MAX_CONTEXT_CHARS)
    if (!cleanContext) throw new Error('整理后的学习画像不能为空')

    writeFileAtomic(paths.context, `${cleanContext}\n`)
    writeFileAtomic(join(paths.dailyDir, `${day}.md`), `${cleanDaily}\n`)

    const cursor = loadCursorState()
    const merged = new Set(cursor.processed_record_ids)
    for (const id of processedRecordIds || []) {
      if (typeof id === 'string' && id) merged.add(id)
    }
    // Bound cursor size while keeping newest ids.
    const nextIds = Array.from(merged).slice(-2000)
    writeJsonAtomic(paths.cursor, {
      schema_version: SCHEMA_VERSION,
      processed_record_ids: nextIds,
      last_review_day: day,
      last_review_at: nowFn().toISOString(),
      archived_sessions: cursor.archived_sessions,
    })
    notify()
    return { day, processed_count: nextIds.length }
  }

  function getSessionArchiveSeq(sessionId) {
    const key = String(sessionId || '').trim()
    if (!key) return 0
    const raw = loadCursorState().archived_sessions[key]
    return Number.isInteger(raw) && raw >= 0 ? raw : 0
  }

  function setSessionArchiveSeq(sessionId, seq) {
    const key = String(sessionId || '').trim()
    if (!key || !Number.isInteger(seq) || seq < 0) return
    ensureLayout()
    const cursor = loadCursorState()
    const nextMap = { ...cursor.archived_sessions, [key]: seq }
    const entries = Object.entries(nextMap)
    if (entries.length > 100) {
      const trimmed = Object.fromEntries(entries.slice(-100))
      cursor.archived_sessions = trimmed
    } else {
      cursor.archived_sessions = nextMap
    }
    writeJsonAtomic(paths.cursor, {
      schema_version: SCHEMA_VERSION,
      processed_record_ids: cursor.processed_record_ids,
      last_review_day: cursor.last_review_day,
      last_review_at: cursor.last_review_at,
      archived_sessions: cursor.archived_sessions,
    })
  }

  function getStats() {
    const records = readJsonlRecords(paths.records)
    const mistakes = loadMistakeState().items
    const activeMistakes = mistakes.filter((m) => m.status === 'active').length
    const vocabState = loadVocabState()
    const flaggedWords = vocabState.words.filter((w) => w.flagged).length
    const pending = pendingReviewRecords().length
    return {
      records: records.length,
      activeMistakes,
      resolvedMistakes: mistakes.length - activeMistakes,
      vocabCount: vocabState.words.length,
      flaggedWords,
      pendingReview: pending,
      hasContext: Boolean(getLearnerContext()),
      ankiImported: Boolean(vocabState.anki_summary),
      ankiSourcePath: vocabState.anki_source?.path || null,
      recommendedNewLimit: vocabState.anki_summary?.recommended_new_limit ?? null,
    }
  }

  function exportMarkdownSummary() {
    const stats = getStats()
    const context = getLearnerContext()
    const mistakes = listMistakes({ status: 'active', limit: 20 })
    const vocab = listVocab({ limit: 30 })
    const lines = [
      '# 学习搭子档案摘要',
      '',
      `- 学习记录：${stats.records} 条`,
      `- 待改错因：${stats.activeMistakes} 条（已改掉 ${stats.resolvedMistakes} 条）`,
      `- 生词本：${stats.vocabCount} 词（标红旗 ${stats.flaggedWords} 词）`,
    ]
    if (vocab.anki_summary) {
      lines.push(`- Anki 明日建议新词上限：${vocab.anki_summary.recommended_new_limit} 个（${vocab.anki_summary.reason}）`)
    }
    if (context) {
      lines.push('', '## AI 现在记住的你', '', context)
    }
    if (mistakes.length) {
      lines.push('', '## 常犯错因')
      for (const m of mistakes) {
        const sub = m.subject ? `[${m.subject}] ` : ''
        lines.push(`- ${sub}${m.title}（${m.count} 次）${m.detail ? `：${m.detail}` : ''}`)
      }
    }
    if (vocab.words.length) {
      lines.push('', '## 重点生词')
      for (const w of vocab.words) {
        const flag = w.flagged ? '[红旗] ' : ''
        lines.push(`- ${flag}${w.word}${w.meaning ? ` — ${w.meaning}` : ''}${w.mnemonic ? `｜助记：${w.mnemonic}` : ''}`)
      }
    }
    return lines.join('\n')
  }

  return {
    rootDir,
    paths,
    subscribe,
    addRecord,
    listRecords,
    deleteRecord,
    addOrBumpMistake,
    resolveMistake,
    deleteMistake,
    listMistakes,
    upsertWord,
    importWordPack,
    reviewWord,
    getFlashcardQueue,
    flagWord,
    updateMnemonic,
    deleteWord,
    listVocab,
    saveAnkiSnapshot,
    getAnkiSource,
    setAnkiSource,
    clearAnkiSource,
    getLearnerContext,
    getReviewCursor,
    getSessionArchiveSeq,
    setSessionArchiveSeq,
    pendingReviewRecords,
    needsCrossDayReview,
    saveDailyReview,
    getStats,
    exportMarkdownSummary,
  }
}
