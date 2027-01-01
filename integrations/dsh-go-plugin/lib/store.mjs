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
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  buildLocalTelemetryFromStore,
  computeAdaptiveDecision,
  formatAdaptiveBadge,
  formatAdaptiveReason,
} from './adaptive.mjs'
import {
  computeBetaRisk,
  findSimilarMistake,
  fitUserHalfLife,
  isMistakeDueForRetest,
  markMistakeSelfFixed,
  mistakeRetrievabilityPct,
  normalizeMistakeEntry,
  recordMistakeOutcome as applyMistakeOutcome,
} from './mistake-srs.mjs'
import {
  cleanExistingMistakes,
  stripSystemNoise,
  validateMistakeCandidate,
} from './sanitizer.mjs'
import { createInitialSrs, normalizeRating, previewIntervals, retrievability, scheduleReview } from './srs.mjs'

export const CLIENT_ID = 'dsh-go-study'
export const SCHEMA_VERSION = '1.0'
export const BACKUP_SCHEMA_VERSION = '2.0'
export const MISTAKE_SCHEMA_VERSION = '2.0'
export const MAX_AUTO_BACKUPS = 5
export const MAX_HANDOFF_ITEMS = 5
export const MAX_MNEMONIC_HISTORY = 3
export const AUTO_BACKUP_WRITE_THRESHOLD = 15
export const MAX_SUMMARY_CHARS = 12_000
export const MAX_MISTAKE_TITLE_CHARS = 80
export const MAX_MISTAKE_DETAIL_CHARS = 1_500
export const MAX_WORD_CHARS = 80
export const MAX_PHONETIC_CHARS = 60
export const MAX_MEANING_CHARS = 300
export const MAX_MNEMONIC_CHARS = 600
export const MAX_CONTEXT_CHARS = 4_000
export const MAX_REJECTED_MNEMONICS = 5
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

/** Shift a YYYY-MM-DD study day key by deltaDays in UTC calendar space. */
export function shiftStudyDay(dayStr, deltaDays) {
  const [y, m, d] = String(dayStr).split('-').map(Number)
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`
}

function clampDailyNewLimit(value, fallback = 20) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(200, n))
}

function clampBudgetMinutes(value, fallback = 15) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.max(5, Math.min(60, n)) * 10) / 10
}

function clampRetention(value, fallback = 0.9) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.max(0.7, Math.min(0.98, n)) * 100) / 100
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function emptyDayBucket() {
  return {
    reviewed: 0,
    new_learned: 0,
    again_count: 0,
    hard_count: 0,
    good_count: 0,
    easy_count: 0,
    first_rev_count: 0,
    first_rev_again: 0,
    first_rev_hard: 0,
    new_early_count: 0,
    rev_time_ms: 0,
    rev_timed_cards: 0,
    new_time_ms: 0,
    new_timed_cards: 0,
    seen_rev_ids: [],
  }
}

function normalizeDayBucket(raw, { keepSeenIds = true } = {}) {
  const seenIds =
    keepSeenIds && Array.isArray(raw?.seen_rev_ids)
      ? Array.from(new Set(raw.seen_rev_ids.map((id) => String(id || '')).filter(Boolean))).slice(-1000)
      : []
  return {
    reviewed: Math.max(0, Math.floor(Number(raw?.reviewed) || 0)),
    new_learned: Math.max(0, Math.floor(Number(raw?.new_learned) || 0)),
    again_count: Math.max(0, Math.floor(Number(raw?.again_count) || 0)),
    hard_count: Math.max(0, Math.floor(Number(raw?.hard_count) || 0)),
    good_count: Math.max(0, Math.floor(Number(raw?.good_count) || 0)),
    easy_count: Math.max(0, Math.floor(Number(raw?.easy_count) || 0)),
    first_rev_count: Math.max(0, Math.floor(Number(raw?.first_rev_count) || 0)),
    first_rev_again: Math.max(0, Math.floor(Number(raw?.first_rev_again) || 0)),
    first_rev_hard: Math.max(0, Math.floor(Number(raw?.first_rev_hard) || 0)),
    new_early_count: Math.max(0, Math.floor(Number(raw?.new_early_count) || 0)),
    rev_time_ms: Math.max(0, Math.floor(Number(raw?.rev_time_ms) || 0)),
    rev_timed_cards: Math.max(0, Math.floor(Number(raw?.rev_timed_cards) || 0)),
    new_time_ms: Math.max(0, Math.floor(Number(raw?.new_time_ms) || 0)),
    new_timed_cards: Math.max(0, Math.floor(Number(raw?.new_timed_cards) || 0)),
    seen_rev_ids: seenIds,
  }
}

function isBrandNewWord(word) {
  const srs = word?.srs
  const state = srs?.state || 'new'
  const reps = Number(srs?.reps ?? word?.mastery) || 0
  const lapses = Number(srs?.lapses ?? word?.lapses) || 0
  return state === 'new' && reps === 0 && lapses === 0 && !word?.last_reviewed_at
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
    vocabStats: join(rootDir, 'state', 'vocab_stats.json'),
    handoff: join(rootDir, 'state', 'handoff.json'),
    cursor: join(rootDir, 'state', 'review_cursor.json'),
    settings: join(rootDir, 'state', 'settings.json'),
    context: join(rootDir, 'analysis', 'learner_context.md'),
    dailyDir: join(rootDir, 'analysis', 'daily'),
    backupsDir: join(rootDir, 'backups'),
  }
  let writesSinceBackup = 0
  let inBackupOrHeal = false

  const DEFAULT_SETTINGS = {
    schema_version: SCHEMA_VERSION,
    auto_archive: false,
    auto_consolidate: false,
    default_study_mode: true,
    session_overrides: {},
    anki_custom_path: '',
    daily_new_limit: 20,
    fsrs_retention: 0.9,
    adaptive_pacing: true,
    daily_budget_minutes: 15,
  }

  function loadSettingsState() {
    const raw = readJsonSafe(paths.settings, DEFAULT_SETTINGS)
    return {
      schema_version: SCHEMA_VERSION,
      auto_archive: raw?.auto_archive === true,
      auto_consolidate: raw?.auto_consolidate === true,
      default_study_mode: raw?.default_study_mode !== false,
      session_overrides: isPlainObject(raw?.session_overrides) ? raw.session_overrides : {},
      anki_custom_path: typeof raw?.anki_custom_path === 'string' ? raw.anki_custom_path.trim().slice(0, 500) : '',
      daily_new_limit: clampDailyNewLimit(raw?.daily_new_limit, 20),
      fsrs_retention: clampRetention(raw?.fsrs_retention, 0.9),
      adaptive_pacing: raw?.adaptive_pacing !== false,
      daily_budget_minutes: clampBudgetMinutes(raw?.daily_budget_minutes, 15),
    }
  }

  function getSettings() {
    return loadSettingsState()
  }

  function updateSettings(patch = {}) {
    ensureLayout()
    const current = loadSettingsState()
    const next = {
      schema_version: SCHEMA_VERSION,
      auto_archive: typeof patch.auto_archive === 'boolean' ? patch.auto_archive : current.auto_archive,
      auto_consolidate: typeof patch.auto_consolidate === 'boolean' ? patch.auto_consolidate : current.auto_consolidate,
      default_study_mode:
        typeof patch.default_study_mode === 'boolean' ? patch.default_study_mode : current.default_study_mode,
      session_overrides: current.session_overrides,
      anki_custom_path:
        typeof patch.anki_custom_path === 'string'
          ? patch.anki_custom_path.trim().slice(0, 500)
          : current.anki_custom_path,
      daily_new_limit:
        patch.daily_new_limit !== undefined ? clampDailyNewLimit(patch.daily_new_limit, current.daily_new_limit) : current.daily_new_limit,
      fsrs_retention:
        patch.fsrs_retention !== undefined ? clampRetention(patch.fsrs_retention, current.fsrs_retention) : current.fsrs_retention,
      adaptive_pacing:
        typeof patch.adaptive_pacing === 'boolean' ? patch.adaptive_pacing : current.adaptive_pacing,
      daily_budget_minutes:
        patch.daily_budget_minutes !== undefined
          ? clampBudgetMinutes(patch.daily_budget_minutes, current.daily_budget_minutes)
          : current.daily_budget_minutes,
    }
    writeJsonAtomic(paths.settings, next)
    notify()
    return next
  }

  function isStudySession(sessionId) {
    const settings = loadSettingsState()
    const key = String(sessionId || '').trim()
    if (key && typeof settings.session_overrides[key] === 'boolean') {
      return settings.session_overrides[key]
    }
    return settings.default_study_mode
  }

  function setStudySession(sessionId, enabled) {
    const key = String(sessionId || '').trim()
    if (!key) {
      return updateSettings({ default_study_mode: Boolean(enabled) })
    }
    ensureLayout()
    const current = loadSettingsState()
    const nextOverrides = { ...current.session_overrides, [key]: Boolean(enabled) }
    const entries = Object.entries(nextOverrides)
    current.session_overrides = entries.length > 200 ? Object.fromEntries(entries.slice(-200)) : nextOverrides
    writeJsonAtomic(paths.settings, current)
    notify()
    return current
  }

  function toggleStudySession(sessionId) {
    const next = !isStudySession(sessionId)
    setStudySession(sessionId, next)
    return next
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
      paths.backupsDir,
    ]) {
      mkdirSync(dir, { recursive: true })
    }
  }

  function listBackupFiles() {
    if (!existsSync(paths.backupsDir)) return []
    try {
      return readdirSync(paths.backupsDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .reverse()
    } catch {
      return []
    }
  }

  function readLatestHealthyBackup(sectionKey) {
    const files = listBackupFiles()
    for (const name of files) {
      const fullPath = join(paths.backupsDir, name)
      try {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
        if (isPlainObject(parsed) && parsed[sectionKey] !== undefined && parsed[sectionKey] !== null) {
          return parsed
        }
      } catch {
        // 跳过损坏的备份继续向前找
      }
    }
    return null
  }

  function readJsonWithSelfHeal(filePath, fallback, sectionKey) {
    if (!existsSync(filePath)) return fallback
    try {
      const raw = readFileSync(filePath, 'utf8')
      if (!raw.trim()) throw new Error('empty json')
      return JSON.parse(raw)
    } catch {
      if (!inBackupOrHeal && sectionKey) {
        inBackupOrHeal = true
        try {
          const snap = readLatestHealthyBackup(sectionKey)
          if (snap) {
            let recovered = null
            if (sectionKey === 'mistakes' && Array.isArray(snap.mistakes)) {
              recovered = { schema_version: MISTAKE_SCHEMA_VERSION, items: snap.mistakes }
            } else if (sectionKey === 'handoffs' && Array.isArray(snap.handoffs)) {
              recovered = { schema_version: BACKUP_SCHEMA_VERSION, items: snap.handoffs }
            } else if (sectionKey === 'vocab' && isPlainObject(snap.vocab)) {
              recovered = snap.vocab
            } else if (sectionKey === 'vocab_stats' && isPlainObject(snap.vocab_stats)) {
              recovered = snap.vocab_stats
            } else if (sectionKey === 'settings' && isPlainObject(snap.settings)) {
              recovered = snap.settings
            }
            if (recovered) {
              try {
                writeJsonAtomic(filePath, recovered)
              } catch {
                // 自愈写回失败时至少返回内存恢复数据
              }
              return recovered
            }
          }
        } finally {
          inBackupOrHeal = false
        }
      }
      return fallback
    }
  }

  function maybeWriteAutoBackup({ tag = 'auto', force = false, rawMistakesOverride = undefined } = {}) {
    if (inBackupOrHeal) return null
    try {
      ensureLayout()
      if (tag === 'pre-migration-v1') {
        const migPath = join(paths.backupsDir, 'pre-migration-v1.json')
        if (existsSync(migPath) && !force) return null
        inBackupOrHeal = true
        const snap = {
          format: 'dsh-go-study-backup',
          schema_version: SCHEMA_VERSION,
          reason: 'pre-migration-v1',
          exported_at: nowFn().toISOString(),
          settings: readJsonSafe(paths.settings, DEFAULT_SETTINGS),
          context: getLearnerContext(),
          cursor: loadCursorState(),
          records: readJsonlRecords(paths.records),
          mistakes: rawMistakesOverride !== undefined
            ? rawMistakesOverride
            : (readJsonSafe(paths.mistakes, { items: [] })?.items || []),
          vocab: loadVocabState(),
          vocab_stats: loadVocabStatsState(),
          handoffs: readJsonSafe(paths.handoff, { items: [] })?.items || [],
        }
        writeJsonAtomic(migPath, snap)
        return migPath
      }

      writesSinceBackup += 1
      const today = studyDayKey(nowFn())
      const autoName = `auto-${today}.json`
      const autoPath = join(paths.backupsDir, autoName)
      const shouldWrite = force || !existsSync(autoPath) || writesSinceBackup >= AUTO_BACKUP_WRITE_THRESHOLD
      if (!shouldWrite) return null

      inBackupOrHeal = true
      const snap = exportFullBackup()
      writeJsonAtomic(autoPath, snap)
      writesSinceBackup = 0

      // 滚动保留最新 MAX_AUTO_BACKUPS 份 auto-*.json
      const autos = listBackupFiles().filter((f) => f.startsWith('auto-') && f.endsWith('.json'))
      for (const stale of autos.slice(MAX_AUTO_BACKUPS)) {
        try {
          rmSync(join(paths.backupsDir, stale), { force: true })
        } catch {
          // 忽略Windows文件锁清理失败
        }
      }
      return autoPath
    } catch {
      return null
    } finally {
      inBackupOrHeal = false
    }
  }

  function loadMistakeState() {
    const data = readJsonWithSelfHeal(
      paths.mistakes,
      { schema_version: MISTAKE_SCHEMA_VERSION, items: [] },
      'mistakes',
    )
    const rawItems = Array.isArray(data?.items) ? data.items : []
    const needsMigration =
      data?.schema_version !== MISTAKE_SCHEMA_VERSION ||
      rawItems.some((it) => !it || typeof it.half_life_days !== 'number' || it.status === 'resolved')

    if (!needsMigration) {
      return { schema_version: MISTAKE_SCHEMA_VERSION, items: rawItems }
    }

    const nowMs = nowFn().getTime()
    // 迁移前自动留底一份未改动快照（仅首次）
    if (existsSync(paths.mistakes) && rawItems.length > 0 && !inBackupOrHeal) {
      maybeWriteAutoBackup({ tag: 'pre-migration-v1', rawMistakesOverride: rawItems })
    }
    const { cleaned, removedCount } = cleanExistingMistakes(rawItems)
    const normalized = cleaned.map((it) => normalizeMistakeEntry(it, nowMs))
    const migrated = { schema_version: MISTAKE_SCHEMA_VERSION, items: normalized }
    if (existsSync(paths.mistakes) && (removedCount > 0 || data?.schema_version !== MISTAKE_SCHEMA_VERSION)) {
      try {
        writeJsonAtomic(paths.mistakes, migrated)
      } catch {
        // 只读场景下仅返回内存迁移视图
      }
    }
    return migrated
  }

  function loadHandoffState() {
    const data = readJsonWithSelfHeal(
      paths.handoff,
      { schema_version: BACKUP_SCHEMA_VERSION, items: [] },
      'handoffs',
    )
    return {
      schema_version: BACKUP_SCHEMA_VERSION,
      items: Array.isArray(data?.items) ? data.items : [],
    }
  }

  function saveHandoff(input = {}) {
    ensureLayout()
    rejectTranscriptFields(input)
    const topic = clipText(stripSystemNoise(input.topic || input.name || ''), 80) || '学习进度衔接'
    const subject = clipText(stripSystemNoise(input.subject || ''), 40)
    const stuckAt = clipText(stripSystemNoise(input.stuck_at ?? input.stuckAt ?? ''), 240)
    const breakthrough = clipText(stripSystemNoise(input.breakthrough ?? ''), 240)
    const nextStep = clipText(stripSystemNoise(input.next_step ?? input.nextStep ?? ''), 200)
    if (!stuckAt && !breakthrough) {
      return { skipped: true, reason: '卡点与打通方式不能同时为空', handoff: null }
    }
    const nowIso = nowFn().toISOString()
    const matchKey = normalizeMatchKey(topic)
    const state = loadHandoffState()
    const existingIdx = state.items.findIndex((it) => normalizeMatchKey(it.topic) === matchKey)
    const entry = {
      id: existingIdx >= 0 ? state.items[existingIdx].id : `ho-${randomUUID().slice(0, 8)}`,
      topic,
      subject,
      stuck_at: stuckAt,
      breakthrough,
      next_step: nextStep,
      updated_at: nowIso,
    }
    if (existingIdx >= 0) {
      state.items.splice(existingIdx, 1)
    }
    state.items.unshift(entry)
    state.items = state.items.slice(0, MAX_HANDOFF_ITEMS)
    writeJsonAtomic(paths.handoff, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return { skipped: false, handoff: entry }
  }

  function listHandoffs(limit = 3) {
    const items = loadHandoffState().items
      .slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    const cap = Number.isInteger(limit) && limit > 0 ? limit : items.length
    return items.slice(0, cap)
  }

  function loadVocabState() {
    const data = readJsonWithSelfHeal(
      paths.vocab,
      {
        schema_version: SCHEMA_VERSION,
        words: [],
        anki_summary: null,
        anki_source: null,
      },
      'vocab',
    )
    return {
      schema_version: SCHEMA_VERSION,
      words: Array.isArray(data?.words) ? data.words : [],
      anki_summary: isPlainObject(data?.anki_summary) ? data.anki_summary : null,
      anki_source: isPlainObject(data?.anki_source) ? data.anki_source : null,
    }
  }

  function loadVocabStatsState() {
    const data = readJsonWithSelfHeal(
      paths.vocabStats,
      {
        schema_version: SCHEMA_VERSION,
        days: {},
        extra_new_quota: null,
        last_undo: null,
        adaptive_plan: null,
      },
      'vocab_stats',
    )
    const days = {}
    if (isPlainObject(data?.days)) {
      for (const [key, val] of Object.entries(data.days)) {
        if (DATE_RE.test(key) && isPlainObject(val)) {
          days[key] = normalizeDayBucket(val)
        }
      }
    }
    const extraRaw = data?.extra_new_quota
    const extra_new_quota =
      isPlainObject(extraRaw) && DATE_RE.test(String(extraRaw.day || ''))
        ? { day: String(extraRaw.day), extra: Math.max(0, Math.min(200, Math.floor(Number(extraRaw.extra) || 0))) }
        : null
    const undoRaw = data?.last_undo
    const last_undo =
      isPlainObject(undoRaw) && DATE_RE.test(String(undoRaw.dayKey || '')) && isPlainObject(undoRaw.wordSnapshot)
        ? {
            dayKey: String(undoRaw.dayKey),
            wordSnapshot: cloneJson(undoRaw.wordSnapshot),
            daySnapshot: isPlainObject(undoRaw.daySnapshot) ? normalizeDayBucket(undoRaw.daySnapshot) : emptyDayBucket(),
          }
        : null
    const planRaw = data?.adaptive_plan
    const adaptive_plan =
      isPlainObject(planRaw) && DATE_RE.test(String(planRaw.day || '')) && Number.isFinite(Number(planRaw.recommended_limit))
        ? {
            day: String(planRaw.day),
            settings_sig: typeof planRaw.settings_sig === 'string' ? planRaw.settings_sig : '',
            previous_limit:
              planRaw.previous_limit === null || planRaw.previous_limit === undefined
                ? null
                : clampDailyNewLimit(planRaw.previous_limit, 0),
            recommended_limit: clampDailyNewLimit(planRaw.recommended_limit, 0),
            regime: typeof planRaw.regime === 'string' ? planRaw.regime : 'time_bound',
            damping_alpha: Number.isFinite(Number(planRaw.damping_alpha)) ? Number(planRaw.damping_alpha) : 1.0,
            effective_strain_rate: Number.isFinite(Number(planRaw.effective_strain_rate))
              ? Number(planRaw.effective_strain_rate)
              : 0.15,
            kappa: Number.isFinite(Number(planRaw.kappa)) ? Number(planRaw.kappa) : 1.0,
            peak_expected_reviews: Number.isFinite(Number(planRaw.peak_expected_reviews))
              ? Number(planRaw.peak_expected_reviews)
              : 0,
            est_review_minutes: Number.isFinite(Number(planRaw.est_review_minutes))
              ? Number(planRaw.est_review_minutes)
              : 0,
            u_time: Number.isFinite(Number(planRaw.u_time)) ? Number(planRaw.u_time) : 0,
            reason: typeof planRaw.reason === 'string' ? planRaw.reason : '',
            reason_en: typeof planRaw.reason_en === 'string' ? planRaw.reason_en : '',
          }
        : null
    return {
      schema_version: SCHEMA_VERSION,
      days,
      extra_new_quota,
      last_undo,
      adaptive_plan,
    }
  }

  function pruneAndSaveVocabStats(stats, todayKey = studyDayKey(nowFn())) {
    const minDay = shiftStudyDay(todayKey, -29)
    const prunedDays = {}
    for (const key of Object.keys(stats.days || {}).sort()) {
      if (DATE_RE.test(key) && key >= minDay && key <= shiftStudyDay(todayKey, 1)) {
        prunedDays[key] = normalizeDayBucket(stats.days[key], { keepSeenIds: key >= todayKey })
      }
    }
    const extra =
      stats.extra_new_quota && stats.extra_new_quota.day === todayKey
        ? { day: todayKey, extra: Math.max(0, Math.min(200, Math.floor(Number(stats.extra_new_quota.extra) || 0))) }
        : null
    const payload = {
      schema_version: SCHEMA_VERSION,
      days: prunedDays,
      extra_new_quota: extra,
      last_undo: stats.last_undo || null,
      adaptive_plan: stats.adaptive_plan || null,
    }
    writeJsonAtomic(paths.vocabStats, payload)
    return payload
  }

  function buildAdaptiveConfigForSettings(settings) {
    const cap = Math.max(0, settings.daily_new_limit)
    return {
      daily_budget_minutes: settings.daily_budget_minutes,
      desired_retention: settings.fsrs_retention,
      max_new_per_day: cap,
      min_cruise_new_per_day: Math.min(4, cap),
      recovery_floor_new_per_day: Math.min(6, cap),
      max_daily_increase: 3,
    }
  }

  function adaptiveSettingsSig(settings) {
    return `${settings.adaptive_pacing ? 1 : 0}|${settings.daily_budget_minutes}|${settings.daily_new_limit}|${settings.fsrs_retention.toFixed(2)}`
  }

  function resolveTodayAdaptivePlan(state, stats, settings, nowDate = nowFn()) {
    const today = studyDayKey(nowDate)
    if (!settings.adaptive_pacing) return null
    const sig = adaptiveSettingsSig(settings)
    const existing = stats.adaptive_plan
    if (existing && existing.day === today && existing.settings_sig === sig) {
      return existing
    }
    const hasPriorActiveDay = Object.keys(stats.days || {}).some(
      (d) => d < today && (Number(stats.days[d]?.reviewed) || 0) > 0,
    )
    const canCarryLimit =
      hasPriorActiveDay &&
      existing &&
      existing.day < today &&
      existing.settings_sig === sig
    const currentLimit = canCarryLimit ? existing.recommended_limit : null
    const telemetry = buildLocalTelemetryFromStore({
      words: state.words,
      dayBuckets: stats.days,
      todayKey: today,
      nowMs: nowDate.getTime(),
      settings,
      currentLimit,
      mode: 'today',
    })
    const decision = computeAdaptiveDecision(telemetry, buildAdaptiveConfigForSettings(settings))
    const plan = {
      day: today,
      settings_sig: sig,
      previous_limit: decision.previous_limit,
      recommended_limit: decision.recommended_limit,
      regime: decision.regime,
      damping_alpha: decision.damping_alpha,
      effective_strain_rate: decision.effective_strain_rate,
      kappa: decision.kappa,
      peak_expected_reviews: decision.peak_expected_reviews,
      est_review_minutes: decision.est_review_minutes,
      u_time: decision.u_time,
      reason: decision.reason,
      reason_en: decision.reason_en,
    }
    if (state.words.length > 0 || existsSync(paths.vocabStats)) {
      stats.adaptive_plan = plan
      pruneAndSaveVocabStats(stats, today)
    }
    return plan
  }

  function computeTomorrowPreview(state, stats, settings, todayPlan, nowDate = nowFn()) {
    if (!settings.adaptive_pacing || state.words.length === 0) return null
    const today = studyDayKey(nowDate)
    const currentLimit = todayPlan ? todayPlan.recommended_limit : null
    const telemetry = buildLocalTelemetryFromStore({
      words: state.words,
      dayBuckets: stats.days,
      todayKey: today,
      nowMs: nowDate.getTime(),
      settings,
      currentLimit,
      mode: 'tomorrow',
    })
    const decision = computeAdaptiveDecision(telemetry, buildAdaptiveConfigForSettings(settings))
    return {
      recommended_limit: decision.recommended_limit,
      regime: decision.regime,
      badge_zh: formatAdaptiveBadge(decision, 'zh-CN'),
      badge_en: formatAdaptiveBadge(decision, 'en-US'),
      damping_alpha: decision.damping_alpha,
      effective_strain_rate: decision.effective_strain_rate,
      kappa: decision.kappa,
      peak_expected_reviews: decision.peak_expected_reviews,
      est_review_minutes: decision.est_review_minutes,
      tomorrow_due_reviews: telemetry.tomorrow_due_reviews,
      overdue_unreviewed: telemetry.overdue_unreviewed,
      u_time: decision.u_time,
      reason: formatAdaptiveReason(decision, 'zh-CN'),
      reason_en: formatAdaptiveReason(decision, 'en-US'),
    }
  }

  function getAdaptivePreview(now = nowFn()) {
    const state = loadVocabState()
    const stats = loadVocabStatsState()
    const settings = loadSettingsState()
    const todayPlan = resolveTodayAdaptivePlan(state, stats, settings, now)
    const tomorrow = computeTomorrowPreview(state, stats, settings, todayPlan, now)
    return { today: todayPlan, tomorrow, settings }
  }

  function boostDailyNewQuota(delta = 10) {
    ensureLayout()
    const amount = Math.max(1, Math.min(100, Math.floor(Number(delta) || 10)))
    const today = studyDayKey(nowFn())
    const stats = loadVocabStatsState()
    const prevExtra = stats.extra_new_quota?.day === today ? stats.extra_new_quota.extra : 0
    stats.extra_new_quota = { day: today, extra: Math.min(200, prevExtra + amount) }
    pruneAndSaveVocabStats(stats, today)
    notify()
    return getVocabProgress()
  }

  function getVocabProgress(now = nowFn()) {
    const today = studyDayKey(now)
    const settings = loadSettingsState()
    const vocabState = loadVocabState()
    const stats = loadVocabStatsState()
    const todayBucket = normalizeDayBucket(stats.days[today])
    const extraNewQuota = stats.extra_new_quota?.day === today ? stats.extra_new_quota.extra : 0
    const dailyNewLimit = settings.daily_new_limit
    const adaptivePlan = resolveTodayAdaptivePlan(vocabState, stats, settings, now)
    const todayBaseLimit =
      settings.adaptive_pacing && adaptivePlan ? adaptivePlan.recommended_limit : dailyNewLimit
    const effectiveNewLimit = Math.min(200, todayBaseLimit + extraNewQuota)
    const remainingNewQuota = Math.max(0, effectiveNewLimit - todayBucket.new_learned)
    const tomorrowPreview = computeTomorrowPreview(vocabState, stats, settings, adaptivePlan, now)

    let streak = 0
    const cursorStart = todayBucket.reviewed > 0 ? today : shiftStudyDay(today, -1)
    for (let i = 0; i < 30; i += 1) {
      const dayKey = shiftStudyDay(cursorStart, -i)
      const bucket = stats.days[dayKey]
      if (bucket && bucket.reviewed > 0) streak += 1
      else break
    }

    const trend7d = []
    for (let i = 6; i >= 0; i -= 1) {
      const dayKey = shiftStudyDay(today, -i)
      trend7d.push(stats.days[dayKey]?.reviewed || 0)
    }

    let totalReviewed30d = 0
    let totalAgain30d = 0
    for (const bucket of Object.values(stats.days)) {
      totalReviewed30d += bucket.reviewed
      totalAgain30d += bucket.again_count
    }
    const retentionPercent =
      totalReviewed30d > 0 ? Math.max(0, Math.min(100, Math.round((1 - totalAgain30d / totalReviewed30d) * 100))) : null

    return {
      today,
      dailyNewLimit,
      adaptivePacing: settings.adaptive_pacing,
      dailyBudgetMinutes: settings.daily_budget_minutes,
      todayBaseLimit,
      adaptivePlan,
      tomorrowPreview,
      extraNewQuota,
      effectiveNewLimit,
      fsrsRetention: settings.fsrs_retention,
      todayReviewed: todayBucket.reviewed,
      todayNewLearned: todayBucket.new_learned,
      todayAgain: todayBucket.again_count,
      remainingNewQuota,
      streak,
      trend7d,
      totalReviewed30d,
      retentionPercent,
      hasUndo: Boolean(stats.last_undo),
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
    const rawTitle = typeof input.title === 'string' ? input.title.trim() : ''
    if (!rawTitle) {
      if (input.allowSkip) return { skipped: true, reason: '错因标题不能为空', mistake: null, bumped: false }
      throw new Error('错因标题不能为空')
    }
    const checked = validateMistakeCandidate(input)
    if (!checked.ok) {
      if (input.allowSkip) return { skipped: true, reason: checked.reason, mistake: null, bumped: false }
      throw new Error(checked.reason)
    }
    const { title, detail, subject, category, first_divergence, check_cue, episodeNote } = checked.cleaned
    const nowDate = nowFn()
    const nowMs = nowDate.getTime()
    const nowIso = nowDate.toISOString()

    const state = loadMistakeState()
    const existing = findSimilarMistake(state.items, {
      title,
      subject,
      matchedMistakeId: input.matchedMistakeId ?? input.matched_mistake_id,
    })
    if (existing) {
      const outcomeRes = applyMistakeOutcome(existing, 'fail', state.items, nowMs, {
        note: episodeNote || first_divergence || detail || title,
        targetRetention: loadSettingsState().fsrs_retention,
      })
      if (detail) existing.detail = detail
      if (subject && !existing.subject) existing.subject = subject
      if (category && !existing.category) existing.category = category
      if (first_divergence) existing.first_divergence = first_divergence
      if (check_cue) existing.check_cue = check_cue
      writeJsonAtomic(paths.mistakes, state)
      maybeWriteAutoBackup({ tag: 'auto' })
      notify()
      return { mistake: outcomeRes.mistake, bumped: true, skipped: false, relapsed: existing.relapse_count > 0 }
    }

    const mistake = normalizeMistakeEntry(
      {
        id: `err-${randomUUID().slice(0, 8)}`,
        title,
        detail,
        subject,
        category,
        first_divergence,
        check_cue,
        count: 1,
        status: 'active',
        episodes: [
          {
            at: nowIso,
            outcome: 'fail',
            note: episodeNote || first_divergence || '首次记下',
          },
        ],
        created_at: nowIso,
        updated_at: nowIso,
      },
      nowMs,
    )
    state.items.unshift(mistake)
    writeJsonAtomic(paths.mistakes, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return { mistake, bumped: false, skipped: false, relapsed: false }
  }

  function resolveMistake(id, resolved = true, opts = {}) {
    ensureLayout()
    const state = loadMistakeState()
    const target = state.items.find((item) => item.id === id)
    if (!target) return null
    const nowMs = nowFn().getTime()
    if (resolved) {
      const res = markMistakeSelfFixed(target, state.items, nowMs, {
        locale: opts.locale || 'zh-CN',
        targetRetention: loadSettingsState().fsrs_retention,
        note: opts.note,
      })
      writeJsonAtomic(paths.mistakes, state)
      maybeWriteAutoBackup({ tag: 'auto' })
      notify()
      return { ...res.mistake, intervalLabel: res.label, intervalDays: res.intervalDays }
    }
    target.status = 'active'
    target.due_at = 0
    target.anchor_at = null
    target.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.mistakes, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return target
  }

  function recordMistakeOutcome(idOrTitle, outcome, opts = {}) {
    ensureLayout()
    const state = loadMistakeState()
    const key = String(idOrTitle || '').trim()
    if (!key) return null
    const target =
      state.items.find((item) => item.id === key) ||
      findSimilarMistake(state.items, { title: key, subject: opts.subject || '' })
    if (!target) return null
    const nowMs = nowFn().getTime()
    const res = applyMistakeOutcome(target, outcome, state.items, nowMs, {
      locale: opts.locale || 'zh-CN',
      targetRetention: loadSettingsState().fsrs_retention,
      note: opts.note || '',
      variantLevel: opts.variantLevel || opts.variant_level || '',
    })
    writeJsonAtomic(paths.mistakes, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return {
      mistake: res.mistake,
      outcome: res.outcome,
      intervalLabel: res.label,
      intervalDays: res.intervalDays,
      halfLifeDays: res.halfLifeDays,
    }
  }

  function deleteMistake(id) {
    ensureLayout()
    const state = loadMistakeState()
    const next = state.items.filter((item) => item.id !== id)
    if (next.length === state.items.length) return false
    state.items = next
    writeJsonAtomic(paths.mistakes, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return true
  }

  function decrementMistake(id) {
    ensureLayout()
    const state = loadMistakeState()
    const idx = state.items.findIndex((item) => item.id === id)
    if (idx < 0) return null
    const target = state.items[idx]
    const currentCount = Number(target.count) || 1
    if (currentCount > 1) {
      target.count = currentCount - 1
      target.updated_at = nowFn().toISOString()
      writeJsonAtomic(paths.mistakes, state)
      maybeWriteAutoBackup({ tag: 'auto' })
      notify()
      return { deleted: false, mistake: target }
    }
    state.items.splice(idx, 1)
    writeJsonAtomic(paths.mistakes, state)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return { deleted: true, mistake: target }
  }

  function listMistakes(opts = {}) {
    const state = loadMistakeState()
    const nowMs = nowFn().getTime()
    const status = opts.status || 'active'
    const query = clipText(opts.query || '', 120).toLowerCase()
    let items = state.items.slice()
    if (status === 'active') {
      items = items.filter((item) => item.status === 'active' || isMistakeDueForRetest(item, nowMs))
    } else if (status === 'due_retest') {
      items = items.filter((item) => isMistakeDueForRetest(item, nowMs))
    } else if (status === 'tracking') {
      items = items.filter((item) => item.status !== 'active' && !isMistakeDueForRetest(item, nowMs))
    } else if (status === 'consolidating') {
      items = items.filter((item) => item.status === 'consolidating')
    } else if (status === 'stable') {
      items = items.filter((item) => item.status === 'stable')
    } else if (status === 'resolved') {
      items = items.filter((item) => item.status === 'consolidating' || item.status === 'stable')
    }
    if (query) {
      items = items.filter((item) =>
        [item.title, item.detail, item.subject, item.category, item.first_divergence, item.check_cue]
          .filter(Boolean)
          .join('\n')
          .toLowerCase()
          .includes(query),
      )
    }
    if (status === 'tracking') {
      items.sort((a, b) => (Number(a.due_at) || Infinity) - (Number(b.due_at) || Infinity))
    } else {
      items.sort((a, b) => {
        const aDue = isMistakeDueForRetest(a, nowMs)
        const bDue = isMistakeDueForRetest(b, nowMs)
        if (aDue !== bDue) return aDue ? -1 : 1
        const aActive = a.status === 'active'
        const bActive = b.status === 'active'
        if (aActive !== bActive) return aActive ? -1 : 1
        const relDiff = (Number(b.relapse_count) || 0) - (Number(a.relapse_count) || 0)
        if (relDiff !== 0) return relDiff
        const cDiff = (Number(b.count) || 1) - (Number(a.count) || 1)
        if (cDiff !== 0) return cDiff
        const riskA = computeBetaRisk(a.independent_correct, (a.independent_incorrect || 0) + (a.count || 1))
        const riskB = computeBetaRisk(b.independent_correct, (b.independent_incorrect || 0) + (b.count || 1))
        if (Math.abs(riskB - riskA) > 1e-6) return riskB - riskA
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      })
    }
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : items.length
    return items.slice(0, limit)
  }

  function getMistakeInsights(now = nowFn()) {
    const nowMs = now instanceof Date ? now.getTime() : Number(now) || nowFn().getTime()
    const all = loadMistakeState().items
    const activeCount = all.filter((m) => m.status === 'active').length
    const dueRetestCount = all.filter((m) => isMistakeDueForRetest(m, nowMs)).length
    const trackingCount = all.filter((m) => m.status !== 'active' && !isMistakeDueForRetest(m, nowMs)).length
    const stableCount = all.filter((m) => m.status === 'stable').length
    const userFit = fitUserHalfLife(all)
    const userHalfLifeDays = Math.round(userFit.half_life_days * 10) / 10

    const byCategory = new Map()
    let totalOccurrences = 0
    for (const m of all) {
      const cat = m.category || '未归类'
      const w = Number(m.count) || 1
      totalOccurrences += w
      const cur = byCategory.get(cat) || { category: cat, items: 0, count: 0 }
      cur.items += 1
      cur.count += w
      byCategory.set(cat, cur)
    }
    const rankedCats = Array.from(byCategory.values())
      .filter((c) => c.category !== '未归类')
      .sort((a, b) => b.count - a.count)
    const topCat = rankedCats[0] || null
    const topSharePct = topCat && totalOccurrences > 0 ? Math.round((topCat.count / totalOccurrences) * 100) : 0

    const zhParts = []
    if (topCat) zhParts.push(`高发：${topCat.category}（${topSharePct}%）`)
    if (userFit.sample_count > 0) zhParts.push(`拟合半衰期 ${userHalfLifeDays} 天`)
    if (dueRetestCount > 0) zhParts.push(`${dueRetestCount} 条巩固错因到期复测`)
    else if (trackingCount > 0) zhParts.push(`${trackingCount} 条巩固追踪中`)

    const enParts = []
    if (topCat) enParts.push(`Top: ${topCat.category} (${topSharePct}%)`)
    if (userFit.sample_count > 0) enParts.push(`Half-life ${userHalfLifeDays}d`)
    if (dueRetestCount > 0) enParts.push(`${dueRetestCount} due retest`)
    else if (trackingCount > 0) enParts.push(`${trackingCount} tracking`)

    return {
      total: all.length,
      activeCount,
      dueRetestCount,
      trackingCount,
      stableCount,
      userHalfLifeDays,
      userSampleCount: userFit.sample_count,
      topCategory: topCat ? topCat.category : '',
      topSharePct,
      summaryZh: zhParts.join(' · '),
      summaryEn: enParts.join(' · '),
    }
  }

  function upsertWord(input = {}) {
    ensureLayout()
    const word = clipText(input.word, MAX_WORD_CHARS)
    if (!word) throw new Error('单词不能为空')
    const phonetic = clipText(input.phonetic || '', MAX_PHONETIC_CHARS)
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
      if (phonetic && !existing.phonetic) existing.phonetic = phonetic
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
      ...(phonetic ? { phonetic } : {}),
      meaning,
      mnemonic,
      ...(mnemonic ? { mnemonic_source: source === 'manual' ? 'user' : source === 'pack' ? 'pack' : 'ai' } : {}),
      style_sample: Boolean(input.style_sample),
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

  function importWordPack(packId, entries = [], opts = {}) {
    ensureLayout()
    const cleanPack = clipText(packId || 'pack', 32) || 'pack'
    const batchLimit = Number.isInteger(opts.batchLimit) && opts.batchLimit > 0 ? opts.batchLimit : 0
    const nowIso = nowFn().toISOString()
    const state = loadVocabState()
    const byKey = new Map(state.words.map((w) => [String(w.word || '').toLowerCase(), w]))
    let imported = 0
    let skipped = 0
    let remaining = 0

    for (const item of entries) {
      const word = clipText(item?.word, MAX_WORD_CHARS)
      if (!word) continue
      const key = word.toLowerCase()
      const phonetic = clipText(item?.phonetic || '', MAX_PHONETIC_CHARS)
      const meaning = clipText(item?.meaning || '', MAX_MEANING_CHARS)
      const mnemonic = clipText(item?.mnemonic || '', MAX_MNEMONIC_CHARS)
      const existing = byKey.get(key)
      if (existing) {
        let patched = false
        if (!existing.phonetic && phonetic) {
          existing.phonetic = phonetic
          patched = true
        }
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
      if (batchLimit > 0 && imported >= batchLimit) {
        remaining += 1
        continue
      }
      const entry = {
        id: `w-${randomUUID().slice(0, 8)}`,
        word,
        ...(phonetic ? { phonetic } : {}),
        meaning,
        mnemonic,
        ...(mnemonic ? { mnemonic_source: cleanPack === 'import' ? 'pack' : 'pack' } : {}),
        style_sample: false,
        flagged: false,
        lapses: 0,
        mastery: 0,
        last_reviewed_at: null,
        next_review_at: null,
        srs: createInitialSrs(),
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
    return { imported, skipped, remaining, total: state.words.length }
  }

  function reviewWord(wordOrId, rating, opts = {}) {
    ensureLayout()
    const norm = normalizeRating(rating)
    if (!norm) throw new Error(`不支持的复习结果：${rating}`)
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
    const todayKey = studyDayKey(nowDate)
    const settings = loadSettingsState()
    const stats = loadVocabStatsState()
    const wordSnapshot = cloneJson(entry)
    const daySnapshot = normalizeDayBucket(stats.days[todayKey])
    const wasBrandNew = isBrandNewWord(entry)

    const prevSrs = createInitialSrs(entry)
    const requestRetention =
      opts.requestRetention !== undefined ? clampRetention(opts.requestRetention, settings.fsrs_retention) : settings.fsrs_retention
    const scheduled = scheduleReview(prevSrs, norm.key, nowMs, {
      locale: opts.locale || 'zh-CN',
      requestRetention,
    })
    entry.srs = scheduled.nextSrs
    entry.lapses = scheduled.nextSrs.lapses
    entry.mastery = scheduled.nextSrs.reps
    entry.next_review_at = scheduled.nextSrs.due_at
    entry.last_reviewed_at = nowIso
    entry.updated_at = nowIso

    const bucket = normalizeDayBucket(stats.days[todayKey])
    bucket.reviewed += 1
    const rawElapsed = Number(opts.elapsedMs)
    const validElapsedMs =
      Number.isFinite(rawElapsed) && rawElapsed >= 1000 && rawElapsed <= 120_000
        ? Math.round(rawElapsed)
        : 0
    if (wasBrandNew) {
      bucket.new_learned += 1
      if (norm.key === 'again' || norm.key === 'hard') {
        bucket.new_early_count += 1
      }
      if (validElapsedMs > 0) {
        bucket.new_time_ms += validElapsedMs
        bucket.new_timed_cards += 1
      }
    } else if (prevSrs.state === 'review') {
      const seenKey = String(entry.id || entry.word || '').toLowerCase()
      if (seenKey && !bucket.seen_rev_ids.includes(seenKey)) {
        bucket.seen_rev_ids.push(seenKey)
        bucket.first_rev_count += 1
        if (norm.key === 'again') bucket.first_rev_again += 1
        else if (norm.key === 'hard') bucket.first_rev_hard += 1
      }
      if (validElapsedMs > 0) {
        bucket.rev_time_ms += validElapsedMs
        bucket.rev_timed_cards += 1
      }
    }
    if (norm.key === 'again') bucket.again_count += 1
    else if (norm.key === 'hard') bucket.hard_count += 1
    else if (norm.key === 'good') bucket.good_count += 1
    else if (norm.key === 'easy') bucket.easy_count += 1
    // 认识/简单说明当前已记住，自动消掉红旗防止堆积
    if ((norm.key === 'good' || norm.key === 'easy') && entry.flagged) {
      entry.flagged = false
    }
    stats.days[todayKey] = bucket
    stats.last_undo = {
      dayKey: todayKey,
      wordSnapshot,
      daySnapshot,
    }

    writeJsonAtomic(paths.vocab, state)
    pruneAndSaveVocabStats(stats, todayKey)
    maybeWriteAutoBackup({ tag: 'auto' })
    notify()
    return { ...entry, intervalLabel: scheduled.label, intervalDays: scheduled.intervalDays }
  }

  function undoLastReview() {
    ensureLayout()
    const stats = loadVocabStatsState()
    if (!stats.last_undo) return null
    const { dayKey, wordSnapshot, daySnapshot } = stats.last_undo
    const state = loadVocabState()
    const snapId = String(wordSnapshot.id || '').toLowerCase()
    const snapWord = String(wordSnapshot.word || '').toLowerCase()
    const idx = state.words.findIndex(
      (w) => (snapId && String(w.id || '').toLowerCase() === snapId) || (snapWord && String(w.word || '').toLowerCase() === snapWord),
    )
    if (idx >= 0) {
      state.words[idx] = cloneJson(wordSnapshot)
    } else {
      state.words.unshift(cloneJson(wordSnapshot))
    }
    stats.days[dayKey] = normalizeDayBucket(daySnapshot)
    stats.last_undo = null
    const todayKey = studyDayKey(nowFn())
    writeJsonAtomic(paths.vocab, state)
    pruneAndSaveVocabStats(stats, todayKey)
    notify()
    return { word: cloneJson(wordSnapshot) }
  }

  function getFlashcardQueue(opts = {}) {
    const state = loadVocabState()
    const nowDate = nowFn()
    const nowMs = nowDate.getTime()
    const locale = opts.locale || 'zh-CN'
    const excludeKey = String(opts.excludeWord || '').trim().toLowerCase()
    const preferredKey = String(opts.preferredWord || '').trim().toLowerCase()
    const settings = loadSettingsState()
    const progress = getVocabProgress(nowDate)

    const dueOf = (w) => Number(w.srs?.due_at ?? w.next_review_at) || 0
    const stabOf = (w) => Number(w.srs?.stability) || 0
    const isDue = (w) => {
      const due = dueOf(w)
      return !due || due <= nowMs
    }

    const rTarget = Number(settings.fsrs_retention) || 0.9
    const isLearningState = (w) => {
      const st = w.srs?.state || 'new'
      return st === 'learning' || st === 'relearning'
    }
    const rescueScore = (w) => {
      const r = Number(w.srs?.stability) > 0 && Number(w.srs?.last_review_at) > 0
        ? retrievability(w.srs, nowMs)
        : 0
      // 临界可救区（刚跌破目标保持率，R 在 0.45..rTarget）优先级最高
      if (r >= 0.45 && r <= rTarget) return { band: 0, r }
      if (r > rTarget) return { band: 1, r }
      return { band: 2, r }
    }

    const baseDueReviews = state.words
      .filter((w) => !isBrandNewWord(w) && isDue(w))
      .sort((a, b) => {
        const aLearn = isLearningState(a)
        const bLearn = isLearningState(b)
        if (aLearn !== bLearn) return aLearn ? -1 : 1
        if (aLearn && bLearn) {
          const dDiff = dueOf(a) - dueOf(b)
          if (dDiff !== 0) return dDiff
        }
        const sa = rescueScore(a)
        const sb = rescueScore(b)
        if (sa.band !== sb.band) return sa.band - sb.band
        if (Math.abs(sa.r - sb.r) > 0.01) return sa.r - sb.r
        const dDiff = dueOf(a) - dueOf(b)
        if (dDiff !== 0) return dDiff
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      })

    // 红旗限量穿插：最多置顶 2 张红旗复习词，避免堆积红旗堵死正常队列
    const topFlags = []
    const restDue = []
    for (const w of baseDueReviews) {
      if (w.flagged && topFlags.length < 2) topFlags.push(w)
      else restDue.push(w)
    }
    const dueReviews = [...topFlags, ...restDue]

    const isPersonalWord = (w) => w.source === 'chat' || w.source === 'auto' || w.source === 'manual'
    const allNewWords = state.words
      .filter((w) => isBrandNewWord(w))
      .sort((a, b) => {
        const aP = isPersonalWord(a)
        const bP = isPersonalWord(b)
        if (aP !== bP) return aP ? -1 : 1
        if (Boolean(b.flagged) !== Boolean(a.flagged)) return b.flagged ? 1 : -1
        if (aP && bP) return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
        return 0
      })

    const todayNewWords = allNewWords.slice(0, progress.remainingNewQuota)
    const queue = [...dueReviews, ...todayNewWords]

    if (excludeKey && queue.length > 1) {
      const idx = queue.findIndex((w) => String(w.word || '').toLowerCase() === excludeKey)
      if (idx >= 0) {
        const [moved] = queue.splice(idx, 1)
        queue.push(moved)
      }
    }

    let current = queue[0] || null
    if (preferredKey) {
      const found = state.words.find(
        (w) => String(w.word || '').toLowerCase() === preferredKey || String(w.id || '').toLowerCase() === preferredKey,
      )
      if (found) current = found
    }

    const dueReviewCount = dueReviews.length
    const dueNewCount = todayNewWords.length
    const totalNewCount = allNewWords.length
    const dueCount = dueReviewCount + dueNewCount
    const masteredCount = state.words.filter((w) => (Number(w.srs?.reps ?? w.mastery) || 0) >= 1 && !isDue(w)).length
    const flaggedCount = state.words.filter((w) => Boolean(w.flagged)).length
    const todayDone = state.words.length > 0 && queue.length === 0 && !current
    const intervals = current
      ? previewIntervals(current, nowMs, locale, { requestRetention: settings.fsrs_retention })
      : null
    const currentRetr =
      current && !isBrandNewWord(current) && Number(current.srs?.stability) > 0 && Number(current.srs?.last_review_at) > 0
        ? Math.round(retrievability(current.srs, nowMs) * 100)
        : null

    return {
      current,
      queue,
      total: state.words.length,
      dueCount,
      dueReviewCount,
      dueNewCount,
      totalNewCount,
      todayDone,
      currentRetr,
      masteredCount,
      flaggedCount,
      intervals,
      progress,
    }
  }

  function queryVocab({ query = '', filter = 'all', page = 1, pageSize = 20 } = {}) {
    const state = loadVocabState()
    const nowMs = nowFn().getTime()
    const q = String(query || '').trim().toLowerCase()
    const mode = ['all', 'due', 'flagged', 'mastered'].includes(filter) ? filter : 'all'
    const size = Math.max(5, Math.min(50, Number.isInteger(pageSize) ? pageSize : 20))

    const dueOf = (w) => Number(w.srs?.due_at ?? w.next_review_at) || 0
    const isDue = (w) => {
      const due = dueOf(w)
      return !due || due <= nowMs
    }

    let rows = state.words.slice()
    if (mode === 'due') rows = rows.filter((w) => isDue(w))
    else if (mode === 'flagged') rows = rows.filter((w) => Boolean(w.flagged))
    else if (mode === 'mastered') rows = rows.filter((w) => (Number(w.srs?.reps ?? w.mastery) || 0) >= 1 && !isDue(w))

    if (q) {
      rows = rows.filter((w) =>
        [w.word, w.meaning, w.mnemonic].filter(Boolean).join('\n').toLowerCase().includes(q),
      )
    }

    rows.sort((a, b) => {
      if (Boolean(b.flagged) !== Boolean(a.flagged)) return b.flagged ? 1 : -1
      const aDue = isDue(a)
      const bDue = isDue(b)
      if (aDue !== bDue) return aDue ? -1 : 1
      const lDiff = (Number(b.lapses) || 0) - (Number(a.lapses) || 0)
      if (lDiff !== 0) return lDiff
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })

    const totalFiltered = rows.length
    const totalPages = Math.max(1, Math.ceil(totalFiltered / size))
    const safePage = Math.max(1, Math.min(totalPages, Number.isInteger(page) ? page : 1))
    const start = (safePage - 1) * size
    return {
      items: rows.slice(start, start + size),
      totalFiltered,
      totalAll: state.words.length,
      page: safePage,
      totalPages,
      pageSize: size,
      filter: mode,
      query: q,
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

  function updateMnemonic(wordOrId, mnemonic, clearFlag = true, opts = {}) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    const cleaned = clipText(mnemonic, MAX_MNEMONIC_CHARS)
    if (!targetKey || !cleaned) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    const prevHook = clipText(entry.mnemonic || '', MAX_MNEMONIC_CHARS)
    if (prevHook && prevHook !== cleaned && opts?.recordRejected !== false) {
      const history = Array.isArray(entry.rejected_mnemonics)
        ? entry.rejected_mnemonics.map((h) => clipText(h, MAX_MNEMONIC_CHARS)).filter(Boolean)
        : []
      const deduped = history.filter((h) => h !== prevHook)
      deduped.push(prevHook)
      entry.rejected_mnemonics = deduped.slice(-MAX_REJECTED_MNEMONICS)
      // 同时保存最近有效助记候选，便于一键回退或切换
      const mHistory = Array.isArray(entry.mnemonic_history)
        ? entry.mnemonic_history.map((h) => clipText(h, MAX_MNEMONIC_CHARS)).filter(Boolean)
        : []
      const mDeduped = mHistory.filter((h) => h !== prevHook)
      mDeduped.push(prevHook)
      entry.mnemonic_history = mDeduped.slice(-MAX_MNEMONIC_HISTORY)
    }
    entry.mnemonic = cleaned
    if (opts && (opts.source === 'user' || opts.source === 'ai' || opts.source === 'pack')) {
      entry.mnemonic_source = opts.source
    }
    if (opts?.source === 'ai') {
      entry.mnemonic_rewrite_count = (Number(entry.mnemonic_rewrite_count) || 0) + 1
    }
    if (opts && typeof opts.styleSample === 'boolean') {
      entry.style_sample = opts.styleSample
    }
    if (clearFlag) entry.flagged = false
    entry.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function clearAllFlags() {
    ensureLayout()
    const state = loadVocabState()
    let cleared = 0
    const nowIso = nowFn().toISOString()
    for (const w of state.words) {
      if (w.flagged) {
        w.flagged = false
        w.updated_at = nowIso
        cleared += 1
      }
    }
    if (cleared > 0) {
      writeJsonAtomic(paths.vocab, state)
      notify()
    }
    return cleared
  }

  function resetWordProgress(wordOrId) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    if (!targetKey) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    entry.srs = createInitialSrs()
    entry.lapses = 0
    entry.mastery = 0
    entry.flagged = false
    entry.last_reviewed_at = null
    entry.next_review_at = null
    entry.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function toggleStyleSample(wordOrId, enabled = undefined) {
    ensureLayout()
    const targetKey = String(wordOrId || '').trim().toLowerCase()
    if (!targetKey) return null
    const state = loadVocabState()
    const entry = state.words.find(
      (w) => String(w.id || '').toLowerCase() === targetKey || String(w.word || '').toLowerCase() === targetKey,
    )
    if (!entry) return null
    entry.style_sample = typeof enabled === 'boolean' ? enabled : !Boolean(entry.style_sample)
    entry.updated_at = nowFn().toISOString()
    writeJsonAtomic(paths.vocab, state)
    notify()
    return entry
  }

  function getStyleSamples(limit = 4, excludeWords = []) {
    const cap = Math.max(0, Math.min(8, Math.floor(Number(limit) || 4)))
    if (cap === 0) return []
    const excluded = new Set((excludeWords || []).map((w) => String(w || '').trim().toLowerCase()).filter(Boolean))
    const state = loadVocabState()
    const eligible = state.words.filter((w) => {
      if (!w || !String(w.mnemonic || '').trim()) return false
      if (excluded.has(String(w.word || '').trim().toLowerCase())) return false
      return Boolean(w.style_sample) || w.mnemonic_source === 'user'
    })
    const pinned = eligible
      .filter((w) => Boolean(w.style_sample))
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    const userAuthored = eligible
      .filter((w) => !w.style_sample && w.mnemonic_source === 'user')
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    return [...pinned, ...userAuthored].slice(0, cap).map((w) => ({
      word: w.word,
      meaning: w.meaning || '',
      mnemonic: String(w.mnemonic).trim(),
    }))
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
    const nowMs = nowFn().getTime()
    const mistakes = loadMistakeState().items
    const dueRetestMistakes = mistakes.filter((m) => isMistakeDueForRetest(m, nowMs)).length
    const activeMistakes = mistakes.filter((m) => m.status === 'active' || isMistakeDueForRetest(m, nowMs)).length
    const consolidatingMistakes = mistakes.filter((m) => m.status === 'consolidating' && !isMistakeDueForRetest(m, nowMs)).length
    const stableMistakes = mistakes.filter((m) => m.status === 'stable' && !isMistakeDueForRetest(m, nowMs)).length
    const handoffCount = loadHandoffState().items.length
    const vocabState = loadVocabState()
    const flaggedWords = vocabState.words.filter((w) => w.flagged).length
    const pending = pendingReviewRecords().length
    return {
      records: records.length,
      activeMistakes,
      dueRetestMistakes,
      consolidatingMistakes,
      stableMistakes,
      resolvedMistakes: mistakes.length - activeMistakes,
      handoffCount,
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
    const progress = getVocabProgress()
    const context = getLearnerContext()
    const activeMistakes = listMistakes({ status: 'active' })
    const resolvedMistakes = listMistakes({ status: 'tracking' })
    const handoffs = listHandoffs(5)
    const records = listRecords({ limit: 50 })
    const vocabState = loadVocabState()
    const allWords = vocabState.words.slice().sort((a, b) => {
      if (Boolean(b.flagged) !== Boolean(a.flagged)) return b.flagged ? 1 : -1
      const lDiff = (Number(b.lapses) || 0) - (Number(a.lapses) || 0)
      if (lDiff !== 0) return lDiff
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })
    const learnedCount = allWords.filter((w) => !isBrandNewWord(w)).length
    const importantWords = allWords.filter(
      (w) =>
        Boolean(w.flagged) ||
        (Number(w.lapses) || 0) > 0 ||
        !isBrandNewWord(w) ||
        w.mnemonic_source === 'user' ||
        w.mnemonic_source === 'ai' ||
        Boolean(w.style_sample),
    )
    const lines = [
      '# 学习搭子档案摘要',
      '',
      `- 导出时间：${nowFn().toISOString().slice(0, 19).replace('T', ' ')}`,
      `- 学习记录：${stats.records} 条（待整理 ${stats.pendingReview} 条）`,
      `- 待改错因：${stats.activeMistakes} 条（已改掉 ${stats.resolvedMistakes} 条）`,
      `- 生词本：${stats.vocabCount} 词（已学 ${learnedCount} 词｜标红旗 ${stats.flaggedWords} 词）`,
      `- 打卡连胜：${progress.streak} 天｜近 30 天保留率：${progress.retentionPercent !== null ? `${progress.retentionPercent}%` : '暂无'}（${progress.totalReviewed30d} 次复习）`,
    ]
    if (vocabState.anki_summary) {
      lines.push(`- Anki 明日建议新词上限：${vocabState.anki_summary.recommended_new_limit} 个（${vocabState.anki_summary.reason}）`)
    }
    if (context) {
      lines.push('', '## AI 现在记住的你', '', context)
    }
    if (handoffs.length) {
      lines.push('', `## 跨对话衔接（最近 ${handoffs.length} 条）`)
      for (const h of handoffs) {
        const label = [h.subject, h.topic].filter(Boolean).join('·')
        lines.push(`- [${label}] 卡点：${h.stuck_at || '无'} → 打通：${h.breakthrough || '待继续'}${h.next_step ? `（下次：${h.next_step}）` : ''}`)
      }
    }
    if (activeMistakes.length) {
      lines.push('', `## 待改与到期复测错因（共 ${activeMistakes.length} 条）`)
      for (const m of activeMistakes) {
        const sub = [m.subject, m.category].filter(Boolean).join('·')
        const tag = sub ? `[${sub}] ` : ''
        const cue = m.check_cue ? `｜避坑：${m.check_cue}` : m.detail ? `：${m.detail}` : ''
        lines.push(`- ${tag}${m.title}（${m.count} 次）${cue}`)
      }
    }
    if (resolvedMistakes.length) {
      lines.push('', `## 巩固防复发错因（共 ${resolvedMistakes.length} 条）`)
      for (const m of resolvedMistakes) {
        const sub = m.subject ? `[${m.subject}] ` : ''
        const pct = mistakeRetrievabilityPct(m, nowFn().getTime())
        const statusText = m.status === 'stable' ? '已稳固' : '巩固中'
        lines.push(`- ${sub}${m.title}（${statusText}，半衰期 ${Math.round((m.half_life_days || 3) * 10) / 10} 天${pct !== null ? `，保持 ${pct}%` : ''}）`)
      }
    }
    if (records.length) {
      lines.push('', `## 近期学习记录（展示 ${records.length} / 共 ${stats.records} 条）`)
      for (const r of records) {
        const dateTag = String(r.occurred_on || r.received_at || '').slice(0, 10)
        const label = [r.subject_label, r.topic].filter(Boolean).join('·')
        lines.push(`- [${dateTag}]${label ? `(${label}) ` : ' '}${r.summary}`)
      }
    }
    if (importantWords.length) {
      lines.push('', `## 重点与已学词本（共 ${importantWords.length} 词）`)
      for (const w of importantWords) {
        const tags = []
        if (w.flagged) tags.push('红旗')
        if ((Number(w.lapses) || 0) > 0) tags.push(`忘${w.lapses}次`)
        if (w.style_sample) tags.push('风格样本')
        const tagPrefix = tags.length ? `[${tags.join('/')}] ` : ''
        const phoneticPart = w.phonetic ? ` /${w.phonetic}/` : ''
        lines.push(
          `- ${tagPrefix}${w.word}${phoneticPart}${w.meaning ? ` — ${w.meaning}` : ''}${w.mnemonic ? `｜助记：${w.mnemonic}` : ''}`,
        )
      }
    }
    return lines.join('\n')
  }

  function exportFullBackup() {
    return {
      format: 'dsh-go-study-backup',
      schema_version: BACKUP_SCHEMA_VERSION,
      exported_at: nowFn().toISOString(),
      settings: loadSettingsState(),
      context: getLearnerContext(),
      cursor: loadCursorState(),
      records: readJsonlRecords(paths.records),
      mistakes: loadMistakeState().items,
      handoffs: loadHandoffState().items,
      vocab: loadVocabState(),
      vocab_stats: loadVocabStatsState(),
    }
  }

  function importFullBackup(rawPayload) {
    if (!isPlainObject(rawPayload)) throw new Error('备份文件内容无效')
    rejectTranscriptFields(rawPayload)
    ensureLayout()
    const nowIso = nowFn().toISOString()

    // 1. Records: dedupe by record_id and request_hash, preserve existing order.
    const existingRecords = readJsonlRecords(paths.records)
    const recIds = new Set(existingRecords.map((r) => r.record_id).filter(Boolean))
    const recHashes = new Set(existingRecords.map((r) => r.request_hash).filter(Boolean))
    const mergedRecords = existingRecords.slice()
    let restoredRecords = 0
    if (Array.isArray(rawPayload.records)) {
      for (const row of rawPayload.records) {
        if (!isPlainObject(row) || typeof row.summary !== 'string' || !row.summary.trim()) continue
        const id = clipText(row.record_id || '', 96) || `dsh-${randomUUID().replace(/-/g, '')}`
        const hash = clipText(row.request_hash || '', 128) || sha256Hex(canonicalJson({ summary: row.summary.trim() }))
        if (recIds.has(id) || recHashes.has(hash)) continue
        mergedRecords.push({
          ...row,
          schema_version: SCHEMA_VERSION,
          record_id: id,
          request_hash: hash,
          summary: clipText(row.summary, MAX_SUMMARY_CHARS),
        })
        recIds.add(id)
        recHashes.add(hash)
        restoredRecords += 1
      }
      if (restoredRecords > 0) {
        const content = mergedRecords.length > 0 ? `${mergedRecords.map((r) => JSON.stringify(r)).join('\n')}\n` : ''
        writeFileAtomic(paths.records, content)
      }
    }

    // 2. Mistakes: merge by id or similarity key, preserving curves/samples/episodes.
    const mistakeState = loadMistakeState()
    const nowMs = nowFn().getTime()
    const mistakeById = new Map(mistakeState.items.map((m) => [m.id, m]))
    const mistakeByKey = new Map(mistakeState.items.map((m) => [normalizeMatchKey(m.title), m]))
    let restoredMistakes = 0
    if (Array.isArray(rawPayload.mistakes)) {
      for (const rawItem of rawPayload.mistakes) {
        if (!isPlainObject(rawItem) || typeof rawItem.title !== 'string' || !rawItem.title.trim()) continue
        const check = validateMistakeCandidate(rawItem)
        if (!check.ok) continue
        const item = normalizeMistakeEntry({ ...rawItem, ...check.cleaned }, nowMs)
        const key = normalizeMatchKey(item.title)
        const existing = (item.id && mistakeById.get(item.id)) || mistakeByKey.get(key)
        if (existing) {
          existing.count = Math.max(Number(existing.count) || 1, Number(item.count) || 1)
          existing.relapse_count = Math.max(Number(existing.relapse_count) || 0, Number(item.relapse_count) || 0)
          existing.independent_correct = Math.max(Number(existing.independent_correct) || 0, Number(item.independent_correct) || 0)
          existing.independent_incorrect = Math.max(Number(existing.independent_incorrect) || 0, Number(item.independent_incorrect) || 0)
          existing.assisted_count = Math.max(Number(existing.assisted_count) || 0, Number(item.assisted_count) || 0)
          const mergedSamples = [...(existing.review_samples || []), ...(item.review_samples || [])]
          const seenSampleIds = new Set()
          existing.review_samples = mergedSamples.filter((s) => {
            if (!s?.id || seenSampleIds.has(s.id)) return false
            seenSampleIds.add(s.id)
            return true
          }).slice(-40)
          const incomingUpdated = String(item.updated_at || '')
          const existingUpdated = String(existing.updated_at || '')
          if (incomingUpdated > existingUpdated) {
            existing.updated_at = incomingUpdated
            if (item.detail) existing.detail = item.detail
            if (item.subject) existing.subject = item.subject
            if (item.category) existing.category = item.category
            if (item.first_divergence) existing.first_divergence = item.first_divergence
            if (item.check_cue) existing.check_cue = item.check_cue
            existing.status = item.status
            existing.half_life_days = item.half_life_days
            existing.anchor_at = item.anchor_at
            existing.due_at = item.due_at
            existing.independent_streak = item.independent_streak
          }
          if (Array.isArray(item.episodes) && item.episodes.length) {
            const seenEp = new Set((existing.episodes || []).map((e) => `${e.at}|${e.outcome}`))
            for (const ep of item.episodes) {
              const ek = `${ep.at}|${ep.outcome}`
              if (!seenEp.has(ek)) {
                existing.episodes.push(ep)
                seenEp.add(ek)
              }
            }
            existing.episodes = existing.episodes.slice(-5)
          }
        } else {
          mistakeState.items.push(item)
          mistakeById.set(item.id, item)
          mistakeByKey.set(key, item)
          restoredMistakes += 1
        }
      }
      writeJsonAtomic(paths.mistakes, mistakeState)
    }

    // 2b. Handoffs: merge bounded cross-chat continuity snapshots.
    if (Array.isArray(rawPayload.handoffs) && rawPayload.handoffs.length > 0) {
      const handoffState = loadHandoffState()
      const byTopic = new Map(handoffState.items.map((h) => [normalizeMatchKey(h.topic), h]))
      for (const h of rawPayload.handoffs) {
        if (!isPlainObject(h) || (!h.stuck_at && !h.breakthrough)) continue
        const topic = clipText(stripSystemNoise(h.topic || '学习进度衔接'), 80)
        const key = normalizeMatchKey(topic)
        const prev = byTopic.get(key)
        if (!prev || String(h.updated_at || '') > String(prev.updated_at || '')) {
          byTopic.set(key, {
            id: clipText(h.id || '', 40) || `ho-${randomUUID().slice(0, 8)}`,
            topic,
            subject: clipText(stripSystemNoise(h.subject || ''), 40),
            stuck_at: clipText(stripSystemNoise(h.stuck_at || ''), 240),
            breakthrough: clipText(stripSystemNoise(h.breakthrough || ''), 240),
            next_step: clipText(stripSystemNoise(h.next_step || ''), 200),
            updated_at: String(h.updated_at || nowIso),
          })
        }
      }
      handoffState.items = Array.from(byTopic.values())
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
        .slice(0, MAX_HANDOFF_ITEMS)
      writeJsonAtomic(paths.handoff, handoffState)
    }

    // 3. Vocab: merge by lowercase word, keep deeper/newer progress and backfill missing fields.
    const vocabState = loadVocabState()
    const wordByKey = new Map(vocabState.words.map((w) => [String(w.word || '').toLowerCase(), w]))
    const incomingVocab = isPlainObject(rawPayload.vocab) ? rawPayload.vocab : null
    let restoredWords = 0
    if (incomingVocab && Array.isArray(incomingVocab.words)) {
      for (const item of incomingVocab.words) {
        if (!isPlainObject(item) || typeof item.word !== 'string' || !item.word.trim()) continue
        const word = clipText(item.word, MAX_WORD_CHARS)
        const key = word.toLowerCase()
        const existing = wordByKey.get(key)
        if (existing) {
          if (!existing.phonetic && item.phonetic) existing.phonetic = clipText(item.phonetic, MAX_PHONETIC_CHARS)
          if (!existing.meaning && item.meaning) existing.meaning = clipText(item.meaning, MAX_MEANING_CHARS)
          if (!existing.mnemonic && item.mnemonic) {
            existing.mnemonic = clipText(item.mnemonic, MAX_MNEMONIC_CHARS)
            if (item.mnemonic_source) existing.mnemonic_source = item.mnemonic_source
          }
          const incomingReps = Number(item.srs?.reps ?? item.mastery) || 0
          const existingReps = Number(existing.srs?.reps ?? existing.mastery) || 0
          const incomingNewer = String(item.updated_at || '') > String(existing.updated_at || '')
          if (incomingReps > existingReps || (incomingReps === existingReps && incomingNewer)) {
            if (isPlainObject(item.srs)) existing.srs = cloneJson(item.srs)
            existing.mastery = Math.max(existingReps, incomingReps)
            existing.lapses = Math.max(Number(existing.lapses) || 0, Number(item.lapses) || 0)
            existing.last_reviewed_at = item.last_reviewed_at ?? existing.last_reviewed_at
            existing.next_review_at = item.next_review_at ?? existing.next_review_at
            existing.updated_at = item.updated_at || nowIso
          }
          if (item.flagged) existing.flagged = true
          if (item.style_sample) existing.style_sample = true
          if (Array.isArray(item.rejected_mnemonics) && item.rejected_mnemonics.length) {
            const mergedRejected = new Set([
              ...(Array.isArray(existing.rejected_mnemonics) ? existing.rejected_mnemonics : []),
              ...item.rejected_mnemonics.map((h) => clipText(h, MAX_MNEMONIC_CHARS)).filter(Boolean),
            ])
            existing.rejected_mnemonics = Array.from(mergedRejected).slice(-MAX_REJECTED_MNEMONICS)
          }
          existing.mnemonic_rewrite_count = Math.max(
            Number(existing.mnemonic_rewrite_count) || 0,
            Number(item.mnemonic_rewrite_count) || 0,
          )
        } else {
          const entry = {
            ...cloneJson(item),
            id: clipText(item.id || '', 40) || `w-${randomUUID().slice(0, 8)}`,
            word,
            ...(item.phonetic ? { phonetic: clipText(item.phonetic, MAX_PHONETIC_CHARS) } : {}),
            meaning: clipText(item.meaning || '', MAX_MEANING_CHARS),
            mnemonic: clipText(item.mnemonic || '', MAX_MNEMONIC_CHARS),
            flagged: Boolean(item.flagged),
            lapses: Math.max(0, Math.floor(Number(item.lapses) || 0)),
            mastery: Math.max(0, Math.floor(Number(item.mastery) || 0)),
            updated_at: item.updated_at || nowIso,
          }
          vocabState.words.push(entry)
          wordByKey.set(key, entry)
          restoredWords += 1
        }
      }
      if (!vocabState.anki_summary && isPlainObject(incomingVocab.anki_summary)) {
        vocabState.anki_summary = cloneJson(incomingVocab.anki_summary)
      }
      if (!vocabState.anki_source && isPlainObject(incomingVocab.anki_source)) {
        vocabState.anki_source = cloneJson(incomingVocab.anki_source)
      }
      writeJsonAtomic(paths.vocab, vocabState)
    }

    // 4. Vocab stats: merge daily buckets taking the larger value per counter.
    if (isPlainObject(rawPayload.vocab_stats) && isPlainObject(rawPayload.vocab_stats.days)) {
      const statsState = loadVocabStatsState()
      const numericKeys = [
        'reviewed',
        'new_learned',
        'again_count',
        'hard_count',
        'good_count',
        'easy_count',
        'first_rev_count',
        'first_rev_again',
        'first_rev_hard',
        'new_early_count',
        'rev_time_ms',
        'rev_timed_cards',
        'new_time_ms',
        'new_timed_cards',
      ]
      for (const [dayKey, incomingDay] of Object.entries(rawPayload.vocab_stats.days)) {
        if (!DATE_RE.test(dayKey) || !isPlainObject(incomingDay)) continue
        const cur = normalizeDayBucket(statsState.days[dayKey])
        const inc = normalizeDayBucket(incomingDay)
        for (const k of numericKeys) {
          cur[k] = Math.max(cur[k], inc[k])
        }
        cur.seen_rev_ids = Array.from(new Set([...cur.seen_rev_ids, ...inc.seen_rev_ids])).slice(-1000)
        statsState.days[dayKey] = cur
      }
      pruneAndSaveVocabStats(statsState, studyDayKey(nowFn()))
    }

    // 5. Context: restore if backup is non-empty and local is empty or shorter.
    let restoredContext = false
    const incomingContext = typeof rawPayload.context === 'string' ? clipText(rawPayload.context, MAX_CONTEXT_CHARS) : ''
    const localContext = getLearnerContext()
    if (incomingContext && (!localContext || incomingContext.length > localContext.length)) {
      writeFileAtomic(paths.context, `${incomingContext}\n`)
      restoredContext = true
    }

    // 6. Cursor: union processed record ids.
    if (isPlainObject(rawPayload.cursor)) {
      const cursor = loadCursorState()
      const mergedIds = Array.from(
        new Set([
          ...cursor.processed_record_ids,
          ...(Array.isArray(rawPayload.cursor.processed_record_ids) ? rawPayload.cursor.processed_record_ids : []),
        ]),
      ).slice(-2000)
      const mergedSessions = {
        ...(isPlainObject(rawPayload.cursor.archived_sessions) ? rawPayload.cursor.archived_sessions : {}),
        ...cursor.archived_sessions,
      }
      writeJsonAtomic(paths.cursor, {
        schema_version: SCHEMA_VERSION,
        processed_record_ids: mergedIds,
        last_review_day: cursor.last_review_day || rawPayload.cursor.last_review_day || null,
        last_review_at: cursor.last_review_at || rawPayload.cursor.last_review_at || null,
        archived_sessions: mergedSessions,
      })
    }

    // 7. Settings: restore safe numeric/boolean preferences.
    if (isPlainObject(rawPayload.settings)) {
      const inc = rawPayload.settings
      updateSettings({
        ...(typeof inc.auto_archive === 'boolean' ? { auto_archive: inc.auto_archive } : {}),
        ...(typeof inc.auto_consolidate === 'boolean' ? { auto_consolidate: inc.auto_consolidate } : {}),
        ...(typeof inc.default_study_mode === 'boolean' ? { default_study_mode: inc.default_study_mode } : {}),
        ...(typeof inc.anki_custom_path === 'string' ? { anki_custom_path: inc.anki_custom_path } : {}),
        ...(inc.daily_new_limit !== undefined ? { daily_new_limit: inc.daily_new_limit } : {}),
        ...(inc.fsrs_retention !== undefined ? { fsrs_retention: inc.fsrs_retention } : {}),
        ...(typeof inc.adaptive_pacing === 'boolean' ? { adaptive_pacing: inc.adaptive_pacing } : {}),
        ...(inc.daily_budget_minutes !== undefined ? { daily_budget_minutes: inc.daily_budget_minutes } : {}),
      })
    } else {
      notify()
    }

    return {
      records: restoredRecords,
      mistakes: restoredMistakes,
      words: restoredWords,
      restoredContext,
      totalRecords: mergedRecords.length,
      totalMistakes: mistakeState.items.length,
      totalWords: vocabState.words.length,
    }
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
    recordMistakeOutcome,
    decrementMistake,
    deleteMistake,
    listMistakes,
    getMistakeInsights,
    saveHandoff,
    listHandoffs,
    upsertWord,
    importWordPack,
    reviewWord,
    undoLastReview,
    boostDailyNewQuota,
    getVocabProgress,
    getAdaptivePreview,
    getFlashcardQueue,
    queryVocab,
    flagWord,
    clearAllFlags,
    updateMnemonic,
    resetWordProgress,
    toggleStyleSample,
    getStyleSamples,
    deleteWord,
    listVocab,
    saveAnkiSnapshot,
    getAnkiSource,
    setAnkiSource,
    clearAnkiSource,
    getSettings,
    updateSettings,
    isStudySession,
    setStudySession,
    toggleStudySession,
    getLearnerContext,
    getReviewCursor,
    getSessionArchiveSeq,
    setSessionArchiveSeq,
    pendingReviewRecords,
    needsCrossDayReview,
    saveDailyReview,
    getStats,
    exportMarkdownSummary,
    exportFullBackup,
    importFullBackup,
    writeAutoBackup: () => maybeWriteAutoBackup({ tag: 'auto', force: true }),
    listBackupFiles,
  }
}
