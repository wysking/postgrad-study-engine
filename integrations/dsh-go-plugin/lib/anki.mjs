/**
 * Zero-dependency read-only AnkiDroid backup (.colpkg / .tsv / .csv) parser
 * and adaptive new-card limit controller ported faithfully from
 * integrations/ankiweb-sync/sync_anki_vocab.py and anki_adaptive.py.
 *
 * Privacy invariants:
 * - Only reads field 0 (Word) and field 1 (Core Exam Meaning).
 * - Field 2+ (e.g., Private_Hook personal mnemonics) are NEVER read or kept.
 * - Uses Node 24 built-in node:zlib (Deflate + Zstd) and node:sqlite readOnly.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as zlib from 'node:zlib'

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_LOCAL_SIG = 0x04034b50
const MAX_ARCHIVE_ENTRY_BYTES = 64 * 1024 * 1024
const ROLLOVER_HOUR = 4
const CORE_DEF_RE = /<div\s+class="core-def">([\s\S]*?)<\/div>/i
const TAG_RE = /<[^>]+>/g

export const DEFAULT_ANKI_SCAN_CONFIG = Object.freeze({
  storageRoots: Object.freeze(['/sdcard', '/storage/emulated/0']),
  directPaths: Object.freeze([
    '/sdcard/AnkiDroid/collection.anki2',
    '/sdcard/AnkiDroid/collection.anki21',
    '/storage/emulated/0/AnkiDroid/collection.anki2',
    '/storage/emulated/0/AnkiDroid/collection.anki21',
    '/sdcard/Android/data/com.ichi2.anki/files/AnkiDroid/collection.anki2',
    '/sdcard/Android/data/com.ichi2.anki/files/AnkiDroid/collection.anki21',
    '/storage/emulated/0/Android/data/com.ichi2.anki/files/AnkiDroid/collection.anki2',
    '/storage/emulated/0/Android/data/com.ichi2.anki/files/AnkiDroid/collection.anki21',
  ]),
  scanDirs: Object.freeze([
    '/sdcard/AnkiDroid/backups',
    '/storage/emulated/0/AnkiDroid/backups',
    '/sdcard/Download',
    '/storage/emulated/0/Download',
    '/sdcard/Documents',
    '/storage/emulated/0/Documents',
  ]),
  extensions: Object.freeze(['.colpkg', '.apkg', '.anki2']),
})

export const DEFAULT_ADAPTIVE_CONFIG = Object.freeze({
  target_deck: '',
  target_minutes_per_day: 10.0,
  min_new_per_day: 0,
  max_new_per_day: 15,
  max_daily_step: 3,
  rolling_active_days: 3,
  default_sec_per_review_card: 20.0,
  default_sec_per_new_card: 40.0,
  emergency_again_rate: 0.25,
  emergency_eff_again_rate: 0.22,
  emergency_due_reviews: 35,
  heavy_eff_again_rate: 0.16,
  moderate_eff_again_rate: 0.10,
  smooth_eff_again_rate: 0.06,
  red_flag_cap_threshold: 5,
  red_flag_cap_new_per_day: 5,
})

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeHtmlEntities(input) {
  return String(input || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    return HTML_ENTITIES[lower] ?? full
  })
}

export function stripHtml(raw) {
  const withoutTags = String(raw || '').replace(TAG_RE, ' ')
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim()
}

/** Read only field 0 (Word) and field 1 (Meaning); ignore field 2+ (Private_Hook). */
export function extractWordAndDef(flds) {
  const parts = String(flds || '').split('\x1f')
  const word = parts.length > 0 ? stripHtml(parts[0]) : ''
  const meaningRaw = parts.length > 1 ? parts[1] : ''
  const match = meaningRaw.match(CORE_DEF_RE)
  const shortDef = match ? stripHtml(match[1]) : stripHtml(meaningRaw).slice(0, 60)
  return { word, shortDef }
}

/** Banker's rounding (round half to even) to match Python round(). */
export function roundHalfEven(value) {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff === 0.5) {
    return floor % 2 === 0 ? floor : floor + 1
  }
  return Math.round(value)
}

function roundDecimal(value, digits = 1) {
  const factor = 10 ** digits
  return roundHalfEven(value * factor) / factor
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function dayStringFromUtcMs(ms) {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** Return YYYY-MM-DD study day using local timezone offset (minutes) and 04:00 rollover. */
export function studyDayForEpochMs(tsMs, tzOffsetMinutes = 480) {
  const shiftedMs = tsMs + tzOffsetMinutes * 60_000 - ROLLOVER_HOUR * 3_600_000
  return dayStringFromUtcMs(shiftedMs)
}

export function studyDayBoundsMs(dayStr, tzOffsetMinutes = 480) {
  const match = String(dayStr).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) throw new Error(`无效日期格式：${dayStr}`)
  const [, y, m, d] = match
  const startUtcMs = Date.UTC(Number(y), Number(m) - 1, Number(d), ROLLOVER_HOUR, 0, 0) - tzOffsetMinutes * 60_000
  return [startUtcMs, startUtcMs + 86_400_000]
}

function addDays(dayStr, deltaDays) {
  const [y, m, d] = dayStr.split('-').map(Number)
  return dayStringFromUtcMs(Date.UTC(y, m - 1, d + deltaDays))
}

function isSqliteHeader(buf) {
  return buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)
}

/** Parse ZIP Central Directory and return the named entry bytes safely. */
function listZipEntries(zipBytes) {
  if (zipBytes.length < 22) throw new Error('文件不完整，请确认是有效的 Anki 备份包')
  const searchStart = Math.max(0, zipBytes.length - 65_557)
  let eocdOffset = -1
  for (let i = zipBytes.length - 22; i >= searchStart; i -= 1) {
    if (zipBytes.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('打不开这个压缩包，请确认是 .colpkg / .apkg 文件')
  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10)
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16)
  if (cdOffset >= zipBytes.length) throw new Error('ZIP 目录偏移无效')

  const entries = new Map()
  let pos = cdOffset
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > zipBytes.length || zipBytes.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new Error('ZIP 中央目录损坏')
    }
    const method = zipBytes.readUInt16LE(pos + 10)
    const compressedSize = zipBytes.readUInt32LE(pos + 20)
    const uncompressedSize = zipBytes.readUInt32LE(pos + 24)
    const nameLen = zipBytes.readUInt16LE(pos + 28)
    const extraLen = zipBytes.readUInt16LE(pos + 30)
    const commentLen = zipBytes.readUInt16LE(pos + 32)
    const localHeaderOffset = zipBytes.readUInt32LE(pos + 42)
    const nameStart = pos + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > zipBytes.length) throw new Error('ZIP 条目名越界')
    const name = zipBytes.subarray(nameStart, nameEnd).toString('utf8')
    entries.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset })
    pos = nameEnd + extraLen + commentLen
  }
  return entries
}

function readZipEntry(zipBytes, entry) {
  const { method, compressedSize, uncompressedSize, localHeaderOffset } = entry
  if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
    throw new Error('备份超过 64 MB，请在 AnkiDroid 导出时取消勾选「包含媒体」')
  }
  if (localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_SIG) {
    throw new Error('ZIP 文件头损坏')
  }
  const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26)
  const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28)
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + compressedSize
  if (dataEnd > zipBytes.length) throw new Error('ZIP 条目数据越界')
  const compressed = zipBytes.subarray(dataStart, dataEnd)

  if (method === 0) {
    return Buffer.from(compressed)
  }
  if (method === 8) {
    return zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ARCHIVE_ENTRY_BYTES })
  }
  throw new Error(`不支持的 ZIP 压缩方式：${method}`)
}

function decompressZstdBounded(rawBytes) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('当前运行时不支持 Zstd 解压，请改用 .tsv 词表导入')
  }
  try {
    return zlib.zstdDecompressSync(rawBytes, { maxOutputLength: MAX_ARCHIVE_ENTRY_BYTES })
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('解压后的 Anki 数据库超过 64 MB 上限，请取消勾选媒体后重试')
    }
    throw new Error(`解压 Anki collection.anki21b 失败：${err?.message || '未知错误'}`)
  }
}

/** Extract SQLite bytes from raw .anki2/.anki21 or .colpkg ZIP archive. */
export function extractSqliteFromArchive(rawInput) {
  const bytes = Buffer.isBuffer(rawInput) ? rawInput : Buffer.from(rawInput)
  if (isSqliteHeader(bytes)) return { sqliteBytes: bytes, sourceName: 'sqlite' }

  const entries = listZipEntries(bytes)
  for (const candidate of ['collection.anki21b', 'collection.anki21', 'collection.anki2']) {
    if (!entries.has(candidate)) continue
    const rawEntry = readZipEntry(bytes, entries.get(candidate))
    if (candidate === 'collection.anki21b') {
      if (isSqliteHeader(rawEntry)) return { sqliteBytes: rawEntry, sourceName: candidate }
      const inflated = decompressZstdBounded(rawEntry)
      if (!isSqliteHeader(inflated)) throw new Error('解压后的 collection.anki21b 不是有效的 SQLite 文件')
      return { sqliteBytes: inflated, sourceName: candidate }
    }
    if (!isSqliteHeader(rawEntry)) throw new Error(`${candidate} 不是有效的 SQLite 文件`)
    return { sqliteBytes: rawEntry, sourceName: candidate }
  }
  throw new Error('里面没找到 Anki 数据库，请导出 .colpkg / .apkg 或选择 collection.anki2')
}

function isReadableAnkiCandidate(filePath, allowedExts) {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('-wal') || lower.endsWith('-shm') || lower.endsWith('-journal')) return null
  if (allowedExts && !allowedExts.includes(extname(lower))) return null
  const st = statSync(filePath)
  if (!st.isFile() || st.size <= 0 || st.size > MAX_ARCHIVE_ENTRY_BYTES) return null
  const fd = openSync(filePath, 'r')
  try {
    const probe = Buffer.alloc(16)
    const read = readSync(fd, probe, 0, probe.length, 0)
    if (read <= 0) return null
  } finally {
    closeSync(fd)
  }
  return st
}

function isReadableDir(dirPath) {
  try {
    const st = statSync(dirPath)
    if (!st.isDirectory()) return false
    readdirSync(dirPath)
    return true
  } catch {
    return false
  }
}

function detectStorageState(storageRoots) {
  let storageMounted = false
  let hasAndroidData = false
  for (const root of storageRoots) {
    for (const marker of ['Download', 'Documents', 'DCIM', 'Android']) {
      const candidate = join(root, marker)
      if (isReadableDir(candidate)) {
        storageMounted = true
        if (marker === 'Android') {
          try {
            if (statSync(join(candidate, 'data')).isDirectory()) hasAndroidData = true
          } catch {
            // Android/data may be hidden or restricted.
          }
        }
      }
    }
  }
  return { storageMounted, hasAndroidData }
}

/**
 * Auto-discover AnkiDroid collection or latest exported backup in priority order.
 * Only probes read-only access and never modifies source files.
 * Returns a precise `reason` when nothing is found so the UI can give actionable guidance.
 */
export function discoverAnkiFile(options = {}) {
  const cfg = { ...DEFAULT_ANKI_SCAN_CONFIG, ...options }
  const storageRoots = Array.isArray(cfg.storageRoots) ? cfg.storageRoots : DEFAULT_ANKI_SCAN_CONFIG.storageRoots
  const customPath = typeof cfg.customPath === 'string' ? cfg.customPath.trim() : ''
  const baseDirect = Array.isArray(cfg.directPaths) ? cfg.directPaths : []
  const baseScan = Array.isArray(cfg.scanDirs) ? cfg.scanDirs : []
  const directPaths = customPath ? [customPath, ...baseDirect] : baseDirect
  const scanDirs = customPath ? [customPath, ...baseScan] : baseScan
  const exts = (Array.isArray(cfg.extensions) ? cfg.extensions : DEFAULT_ANKI_SCAN_CONFIG.extensions).map((e) =>
    String(e || '').toLowerCase(),
  )
  const checkedPaths = []
  let sandboxBlocked = false

  for (const candidate of directPaths) {
    checkedPaths.push(candidate)
    try {
      const st = isReadableAnkiCandidate(candidate, null)
      if (!st) continue
      return {
        found: true,
        path: candidate,
        name: basename(candidate),
        mtimeMs: st.mtimeMs,
        size: st.size,
        sourceKind: 'direct',
      }
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') sandboxBlocked = true
    }
  }

  let best = null
  const considerCandidate = (fullPath, entryName) => {
    try {
      const st = isReadableAnkiCandidate(fullPath, exts)
      if (!st) return
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = {
          found: true,
          path: fullPath,
          name: entryName,
          mtimeMs: st.mtimeMs,
          size: st.size,
          sourceKind: 'backup',
        }
      }
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') sandboxBlocked = true
    }
  }

  for (const dir of scanDirs) {
    checkedPaths.push(dir)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') sandboxBlocked = true
      continue
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isFile()) {
        considerCandidate(fullPath, entry.name)
      } else if (entry.isDirectory() && /anki/i.test(entry.name)) {
        try {
          const subEntries = readdirSync(fullPath, { withFileTypes: true })
          for (const sub of subEntries) {
            if (sub.isFile()) considerCandidate(join(fullPath, sub.name), sub.name)
          }
        } catch (err) {
          if (err?.code === 'EACCES' || err?.code === 'EPERM') sandboxBlocked = true
        }
      }
    }
  }

  if (best) return best

  const { storageMounted, hasAndroidData } = detectStorageState(storageRoots)
  let reason = 'not_found'
  if (!storageMounted) {
    reason = 'storage_not_mounted'
  } else if (sandboxBlocked || hasAndroidData) {
    reason = 'android_data_restricted'
  }
  return { found: false, reason, sandboxBlocked, storageMounted, checkedPaths }
}

function normalizeDeckName(raw) {
  return String(raw || '').replace(/\x1f/g, '::')
}

function resolveTargetDeckId(db, targetDeck) {
  const norm = normalizeDeckName(targetDeck).trim()
  if (!norm) return null
  try {
    const rows = db.prepare('SELECT id, name FROM decks').all()
    for (const row of rows) {
      if (normalizeDeckName(row.name) === norm) return Number(row.id)
    }
    const lower = norm.toLowerCase()
    const partial = rows.filter((row) => normalizeDeckName(row.name).toLowerCase().includes(lower))
    return partial.length === 1 ? Number(partial[0].id) : null
  } catch {
    return null
  }
}

function estimateTodayDayIndex(db, latestDay, tzOffsetMinutes) {
  try {
    const row = db.prepare('SELECT crt FROM col LIMIT 1').get()
    if (!row || row.crt === null || row.crt === undefined) return null
    const crtMs = Number(row.crt) * 1000 + tzOffsetMinutes * 60_000
    const crtDay = dayStringFromUtcMs(crtMs)
    const [ly, lm, ld] = latestDay.split('-').map(Number)
    const [cy, cm, cd] = crtDay.split('-').map(Number)
    const diff = Math.floor((Date.UTC(ly, lm - 1, ld) - Date.UTC(cy, cm - 1, cd)) / 86_400_000)
    return Math.max(0, diff)
  } catch {
    return null
  }
}

/** Pure deterministic adaptive-new-limit-v1 control law (parity with anki_adaptive.py). */
export function computeAdaptiveDecision(telemetry, rawConfig = {}) {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG, ...rawConfig }
  const minNew = Math.max(0, Math.floor(Number(cfg.min_new_per_day ?? 0)))
  const maxNew = Math.max(minNew, Math.floor(Number(cfg.max_new_per_day ?? 15)))
  const maxStep = Math.max(1, Math.floor(Number(cfg.max_daily_step ?? 3)))
  const targetMin = Math.max(3.0, Number(cfg.target_minutes_per_day ?? 10.0))

  const latestAgain = Number(telemetry.latest_again_rate)
  const rollingAgain = Number(telemetry.rolling_again_rate)
  const effAgain = 0.5 * latestAgain + 0.5 * rollingAgain
  const dueTomorrow = Math.floor(Number(telemetry.tomorrow_due_reviews))
  const secRev = Number(telemetry.avg_sec_per_review_card)
  const secNew = Number(telemetry.avg_sec_per_new_card)
  const latestMin = Number(telemetry.latest_minutes)
  const redFlagged = Math.floor(Number(telemetry.red_flagged))
  const currentLimit =
    telemetry.current_limit === null || telemetry.current_limit === undefined
      ? null
      : Math.floor(Number(telemetry.current_limit))

  const estReviewSec = dueTomorrow * secRev
  const freeSec = Math.max(0, targetMin * 60.0 - estReviewSec)
  const timeBudgetNew = freeSec / Math.max(1.0, secNew)

  const emergencyAgain = Number(cfg.emergency_again_rate)
  const emergencyEff = Number(cfg.emergency_eff_again_rate)
  const emergencyDue = Math.floor(Number(cfg.emergency_due_reviews))
  const heavyEff = Number(cfg.heavy_eff_again_rate)
  const moderateEff = Number(cfg.moderate_eff_again_rate)
  const smoothEff = Number(cfg.smooth_eff_again_rate)

  const isEmergency =
    latestAgain >= emergencyAgain || effAgain >= emergencyEff || dueTomorrow >= emergencyDue

  let gamma
  let regime
  if (isEmergency) {
    gamma = 0.0
    regime = 'emergency_brake'
  } else if (effAgain >= heavyEff) {
    gamma = 0.45
    regime = 'heavy_load'
  } else if (effAgain >= moderateEff) {
    gamma = 0.75
    regime = 'moderate_load'
  } else if (effAgain < smoothEff && latestMin <= targetMin * 0.9) {
    gamma = 1.1
    regime = 'smooth_cruise'
  } else {
    gamma = 1.0
    regime = 'normal'
  }

  const rawTarget = roundHalfEven(timeBudgetNew * gamma)
  let bounded = Math.max(minNew, Math.min(maxNew, rawTarget))

  const redFlagThreshold = Math.floor(Number(cfg.red_flag_cap_threshold))
  const redFlagCap = Math.floor(Number(cfg.red_flag_cap_new_per_day))
  let redFlagCapped = false
  if (redFlagged >= redFlagThreshold && bounded > redFlagCap) {
    bounded = Math.max(minNew, redFlagCap)
    redFlagCapped = true
  }

  let recommended
  if (isEmergency) {
    recommended = minNew
  } else if (currentLimit !== null) {
    recommended = Math.max(currentLimit - maxStep, Math.min(currentLimit + maxStep, bounded))
    recommended = Math.max(minNew, Math.min(maxNew, recommended))
  } else {
    recommended = bounded
  }

  const reason = buildPlainLimitReason({
    regime,
    effAgain,
    dueTomorrow,
    redFlagCapped,
    redFlagged,
    recommended,
    targetMin,
  })

  return {
    controller_version: 'adaptive-new-limit-v1',
    target_deck: String(cfg.target_deck || ''),
    previous_limit: currentLimit,
    recommended_limit: recommended,
    raw_target: rawTarget,
    bounded_target: bounded,
    regime,
    gamma,
    eff_again_rate: roundDecimal(effAgain, 4),
    est_review_minutes: roundDecimal(estReviewSec / 60.0, 1),
    free_minutes: roundDecimal(freeSec / 60.0, 1),
    red_flag_capped: redFlagCapped,
    overload_brake: isEmergency,
    reason,
    telemetry,
  }
}

function buildPlainLimitReason({
  regime,
  effAgain,
  dueTomorrow,
  redFlagCapped,
  redFlagged,
  recommended,
  targetMin,
}) {
  const pct = roundDecimal(effAgain * 100, 1)
  if (regime === 'emergency_brake') {
    return `最近重来率 ${pct}% 或明天待复习 ${dueTomorrow} 张偏高，明天先停加新词（设为 0），专心消化旧词`
  }
  const base =
    regime === 'heavy_load'
      ? `近期重来率 ${pct}% 偏高，自动收紧新词`
      : regime === 'moderate_load'
        ? `近期重来率 ${pct}% 稍高，稳一点少加些新词`
        : regime === 'smooth_cruise'
          ? `近期记忆稳（重来率 ${pct}%），按 ${targetMin} 分钟预算可适度多学`
          : `节奏正常（重来率 ${pct}%，明天待复习 ${dueTomorrow} 张）`
  if (redFlagCapped) {
    return `${base}；因为还有 ${redFlagged} 个红旗词待改助记，暂时封顶 ${recommended} 个`
  }
  return base
}

/** Run read-only SQLite analysis on a temporary collection SQLite path. */
function analyzeAnkiSqlitePath(sqlitePath, options = {}) {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG, ...(options.config || {}) }
  const tzOffsetMinutes = options.tzOffsetMinutes ?? 480
  const latestDay = options.latestDay || studyDayForEpochMs(Date.now(), tzOffsetMinutes)
  const rollingDays = Math.max(1, Math.floor(Number(cfg.rolling_active_days || 3)))
  const [lookbackStartMs] = studyDayBoundsMs(addDays(latestDay, -14), tzOffsetMinutes)
  const [, endMs] = studyDayBoundsMs(latestDay, tzOffsetMinutes)
  const [dayStartMs, dayEndMs] = studyDayBoundsMs(latestDay, tzOffsetMinutes)

  let db
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true })
    const targetDid = resolveTargetDeckId(db, cfg.target_deck)
    const todayDayIndex =
      options.todayDayIndex !== undefined
        ? options.todayDayIndex
        : estimateTodayDayIndex(db, latestDay, tzOffsetMinutes)

    const revRows =
      targetDid !== null
        ? db
            .prepare(
              `SELECT r.id, r.cid, r.ease, r.time, r.type
               FROM revlog r JOIN cards c ON c.id = r.cid
               WHERE c.did = ? AND r.id >= ? AND r.id < ?
               ORDER BY r.id ASC`,
            )
            .all(targetDid, lookbackStartMs, endMs)
        : db
            .prepare(
              `SELECT id, cid, ease, time, type
               FROM revlog WHERE id >= ? AND id < ?
               ORDER BY id ASC`,
            )
            .all(lookbackStartMs, endMs)

    let dueTomorrow = 0
    let learningNow = 0
    let redFlagged = 0
    const cardRows =
      targetDid !== null
        ? db.prepare('SELECT queue, due, flags FROM cards WHERE did = ?').all(targetDid)
        : db.prepare('SELECT queue, due, flags FROM cards').all()
    for (const row of cardRows) {
      const q = Number(row.queue)
      if ((Number(row.flags) & 7) === 1) redFlagged += 1
      if (q === 1 || q === 3) {
        learningNow += 1
      } else if (q === 2) {
        if (todayDayIndex === null || Number(row.due) <= todayDayIndex + 1) {
          dueTomorrow += 1
        }
      }
    }

    const byDay = new Map()
    for (const row of revRows) {
      const d = studyDayForEpochMs(Number(row.id), tzOffsetMinutes)
      if (d > latestDay) continue
      let bucket = byDay.get(d)
      if (!bucket) {
        bucket = {
          clicks: 0,
          again: 0,
          hard: 0,
          timeMs: 0,
          revTimeMs: 0,
          revCids: new Set(),
          newTimeMs: 0,
          newCids: new Set(),
        }
        byDay.set(d, bucket)
      }
      const tMs = Math.max(0, Number(row.time) || 0)
      bucket.clicks += 1
      const ease = Number(row.ease)
      if (ease === 1) bucket.again += 1
      else if (ease === 2) bucket.hard += 1
      bucket.timeMs += tMs
      if (Number(row.type) === 0) {
        bucket.newTimeMs += tMs
        bucket.newCids.add(Number(row.cid))
      } else {
        bucket.revTimeMs += tMs
        bucket.revCids.add(Number(row.cid))
      }
    }

    const activeDays = Array.from(byDay.keys()).sort().slice(-rollingDays)
    const latestBucket =
      byDay.get(latestDay) || (activeDays.length ? byDay.get(activeDays[activeDays.length - 1]) : null)

    let totalClicks = 0
    let totalAgain = 0
    let totalHard = 0
    let totalRevTime = 0
    let totalRevCards = 0
    let totalNewTime = 0
    let totalNewCards = 0
    let sumTimeMs = 0
    for (const d of activeDays) {
      const b = byDay.get(d)
      totalClicks += b.clicks
      totalAgain += b.again
      totalHard += b.hard
      totalRevTime += b.revTimeMs
      totalRevCards += b.revCids.size
      totalNewTime += b.newTimeMs
      totalNewCards += b.newCids.size
      sumTimeMs += b.timeMs
    }

    const avgSecPerReview =
      totalRevCards >= 5
        ? Math.max(8.0, Math.min(45.0, totalRevTime / 1000.0 / totalRevCards))
        : Number(cfg.default_sec_per_review_card)
    const avgSecPerNew =
      totalNewCards >= 3
        ? Math.max(15.0, Math.min(90.0, totalNewTime / 1000.0 / totalNewCards))
        : Number(cfg.default_sec_per_new_card)

    const rollingAgainRate = totalClicks > 0 ? totalAgain / totalClicks : 0.0
    const rollingHardRate = totalClicks > 0 ? totalHard / totalClicks : 0.0
    const latestAgainRate = latestBucket && latestBucket.clicks > 0 ? latestBucket.again / latestBucket.clicks : rollingAgainRate
    const latestMinutes = latestBucket ? roundDecimal(latestBucket.timeMs / 60_000.0, 1) : 0.0
    const latestClicks = latestBucket ? latestBucket.clicks : 0
    const avgDailyMinutes = activeDays.length ? roundDecimal(sumTimeMs / (60_000.0 * activeDays.length), 1) : 0.0

    const telemetry = {
      latest_day: latestDay,
      active_days_count: activeDays.length,
      latest_clicks: latestClicks,
      latest_minutes: latestMinutes,
      avg_daily_minutes: avgDailyMinutes,
      latest_again_rate: roundDecimal(latestAgainRate, 4),
      rolling_again_rate: roundDecimal(rollingAgainRate, 4),
      rolling_hard_rate: roundDecimal(rollingHardRate, 4),
      avg_sec_per_review_card: roundDecimal(avgSecPerReview, 1),
      avg_sec_per_new_card: roundDecimal(avgSecPerNew, 1),
      tomorrow_due_reviews: dueTomorrow + learningNow,
      due_review_only: dueTomorrow,
      learning_now: learningNow,
      red_flagged: redFlagged,
      current_limit: options.currentLimit ?? null,
    }

    const decision = computeAdaptiveDecision(telemetry, cfg)

    // Extract stubborn words (recent 2 days window, top 20). Never read field 2+.
    const [twoDayStartMs] = studyDayBoundsMs(addDays(latestDay, -1), tzOffsetMinutes)
    const stubbornRows =
      targetDid !== null
        ? db
            .prepare(
              `SELECT n.flds,
                      SUM(CASE WHEN r.ease = 1 THEN 1 ELSE 0 END) AS again_cnt,
                      c.lapses
               FROM revlog r
               JOIN cards c ON c.id = r.cid
               JOIN notes n ON n.id = c.nid
               WHERE c.did = ? AND r.id >= ? AND r.id < ?
               GROUP BY c.id
               HAVING again_cnt > 0 OR c.lapses >= 3
               ORDER BY again_cnt DESC, c.lapses DESC, c.id ASC
               LIMIT 20`,
            )
            .all(targetDid, twoDayStartMs, dayEndMs)
        : db
            .prepare(
              `SELECT n.flds,
                      SUM(CASE WHEN r.ease = 1 THEN 1 ELSE 0 END) AS again_cnt,
                      c.lapses
               FROM revlog r
               JOIN cards c ON c.id = r.cid
               JOIN notes n ON n.id = c.nid
               WHERE r.id >= ? AND r.id < ?
               GROUP BY c.id
               HAVING again_cnt > 0 OR c.lapses >= 3
               ORDER BY again_cnt DESC, c.lapses DESC, c.id ASC
               LIMIT 20`,
            )
            .all(twoDayStartMs, dayEndMs)

    const stubbornWords = []
    const seenStubborn = new Set()
    for (const row of stubbornRows) {
      const { word, shortDef } = extractWordAndDef(row.flds)
      if (!word) continue
      const key = word.toLowerCase()
      if (seenStubborn.has(key)) continue
      seenStubborn.add(key)
      stubbornWords.push({
        word,
        meaning: shortDef,
        again_recent: Number(row.again_cnt) || 0,
        lapses: Number(row.lapses) || 0,
        flagged: false,
        source: 'anki',
      })
    }

    const flaggedRows =
      targetDid !== null
        ? db
            .prepare(
              `SELECT n.flds, c.lapses
               FROM cards c JOIN notes n ON n.id = c.nid
               WHERE c.did = ? AND (c.flags & 7) = 1
               ORDER BY c.id DESC LIMIT 15`,
            )
            .all(targetDid)
        : db
            .prepare(
              `SELECT n.flds, c.lapses
               FROM cards c JOIN notes n ON n.id = c.nid
               WHERE (c.flags & 7) = 1
               ORDER BY c.id DESC LIMIT 15`,
            )
            .all()

    const flaggedWords = []
    const seenFlagged = new Set()
    for (const row of flaggedRows) {
      const { word, shortDef } = extractWordAndDef(row.flds)
      if (!word) continue
      const key = word.toLowerCase()
      if (seenFlagged.has(key)) continue
      seenFlagged.add(key)
      flaggedWords.push({
        word,
        meaning: shortDef,
        lapses: Number(row.lapses) || 0,
        flagged: true,
        source: 'anki',
      })
    }

    // Recent single-day stats for study_records.jsonl summary.
    const dayRow = db
      .prepare(
        `SELECT COUNT(*) AS clicks,
                COUNT(DISTINCT cid) AS cards,
                COALESCE(SUM(time), 0) AS ms,
                SUM(CASE WHEN ease = 1 THEN 1 ELSE 0 END) AS again_n
         FROM revlog WHERE id >= ? AND id < ?`,
      )
      .get(dayStartMs, dayEndMs)

    const summaryLines = [
      `Anki 备份导入（${latestDay}）：近 ${telemetry.active_days_count} 个活跃日混合重来率 ${roundDecimal(decision.eff_again_rate * 100, 1)}%，明天待复习 ${telemetry.tomorrow_due_reviews} 张，建议新词上限 ${decision.recommended_limit} 个。`,
    ]
    if (Number(dayRow?.clicks || 0) > 0) {
      summaryLines.push(
        `当日点击 ${Number(dayRow.clicks)} 次（${Number(dayRow.cards)} 张卡，重来 ${Number(dayRow.again_n || 0)} 次，约 ${roundDecimal(Number(dayRow.ms) / 60_000, 1)} 分钟）。`,
      )
    }
    if (stubbornWords.length) {
      summaryLines.push(`易忘词：${stubbornWords.slice(0, 10).map((w) => w.word).join(', ')}。`)
    }
    if (flaggedWords.length) {
      summaryLines.push(`红旗词：${flaggedWords.slice(0, 10).map((w) => w.word).join(', ')}。`)
    }

    return {
      decision,
      stubborn_words: stubbornWords,
      flagged_words: flaggedWords,
      record_summary: summaryLines.join('\n'),
      target_deck: cfg.target_deck || (targetDid !== null ? 'matched' : 'all'),
    }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
}

/** Run read-only SQLite analysis on an extracted Anki collection byte buffer. */
export function analyzeAnkiCollection(sqliteBytes, options = {}) {
  const tempDir = join(tmpdir(), `dsh-go-study-anki-${randomUUID().slice(0, 8)}`)
  const tempPath = join(tempDir, 'collection.anki2')
  mkdirSync(tempDir, { recursive: true })
  writeFileSync(tempPath, sqliteBytes, { mode: 0o600 })
  try {
    return analyzeAnkiSqlitePath(tempPath, options)
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of temp sqlite copy.
    }
  }
}

/**
 * Safely read and analyze an Anki file (.anki2 / .colpkg / .apkg) via a temp snapshot.
 * Never opens the live AnkiDroid SQLite database directly so it cannot lock or corrupt it.
 */
export function readAnkiFileSnapshot(filePath, options = {}) {
  const st = statSync(filePath)
  if (!st.isFile() || st.size <= 0) throw new Error('选中的文件是空的')
  if (st.size > MAX_ARCHIVE_ENTRY_BYTES) {
    throw new Error('文件超过 64 MB，请在 AnkiDroid 导出时取消勾选「包含媒体」')
  }
  const lower = String(filePath).toLowerCase()
  const isRawDb = lower.endsWith('.anki2') || lower.endsWith('.anki21')
  if (isRawDb) {
    const tempDir = join(tmpdir(), `dsh-go-study-snap-${randomUUID().slice(0, 8)}`)
    const tempPath = join(tempDir, 'collection.anki2')
    mkdirSync(tempDir, { recursive: true })
    try {
      copyFileSync(filePath, tempPath)
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${filePath}${suffix}`
        if (existsSync(sidecar)) {
          try {
            copyFileSync(sidecar, `${tempPath}${suffix}`)
          } catch {
            // Sidecar may disappear or be unreadable; main snapshot still works.
          }
        }
      }
      const analysis = analyzeAnkiSqlitePath(tempPath, options)
      return { analysis, stat: { mtimeMs: st.mtimeMs, size: st.size, name: basename(filePath) } }
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup of temp snapshot copy.
      }
    }
  }
  const bytes = readFileSync(filePath)
  const { sqliteBytes } = extractSqliteFromArchive(bytes)
  const analysis = analyzeAnkiCollection(sqliteBytes, options)
  return { analysis, stat: { mtimeMs: st.mtimeMs, size: st.size, name: basename(filePath) } }
}

const HEADER_WORD_RE = /^(?:word|spelling|term|单词|词条|词汇|序号|#|id|index|no\.?)$/i
const PHONETIC_LINE_RE = /^([A-Za-z][A-Za-z'’ -]{0,60}?)\s+(?:\/[^/]+\/|\[[^\]]+\])\s*(.*)$/
const COLON_DASH_RE = /^([A-Za-z][A-Za-z'’ -]{0,60}?)\s*[:：\-—–]\s*(.+)$/

function parseDelimitedRow(line, delimiter) {
  const cols = line.split(delimiter).map((c) => stripHtml(c.replace(/^"|"$/g, '')))
  if (cols.length >= 2 && /^\d+$/.test(cols[0]) && cols[1]) {
    // Eudic CSV/TSV often starts with a row index column.
    return { word: cols[1], meaning: cols[2] || '' }
  }
  return { word: cols[0] || '', meaning: cols[1] || '' }
}

/**
 * Parse TSV/CSV/TXT vocab lists (up to 5,000 words).
 * Supports Anki TSV/CSV (reads only first 2 columns, skips col 2+ private hooks),
 * Eudic CSV/TSV (skips leading numeric index column), and MoMo/Bubei/Shanbay/Baicizhan TXT exports.
 */
export function parseVocabDelimited(rawInput, options = {}) {
  const maxWords = Math.max(1, Math.min(5000, Number.isInteger(options.maxWords) ? options.maxWords : 5000))
  const text = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput || '')
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const words = []
  const seen = new Set()
  let sep = null
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      if (line.toLowerCase().startsWith('#separator:tab')) sep = '\t'
      else if (line.toLowerCase().startsWith('#separator:comma')) sep = ','
      continue
    }
    let word = ''
    let meaning = ''
    const effectiveSep = sep && line.includes(sep) ? sep : null
    if (effectiveSep || line.includes('\t') || (line.includes(',') && !line.includes('，'))) {
      const delimiter = effectiveSep || (line.includes('\t') ? '\t' : ',')
      const parsed = parseDelimitedRow(line, delimiter)
      word = parsed.word
      meaning = parsed.meaning
    } else {
      const phoneticMatch = line.match(PHONETIC_LINE_RE)
      if (phoneticMatch) {
        word = phoneticMatch[1].trim()
        meaning = phoneticMatch[2].trim()
      } else {
        const pairMatch = line.match(COLON_DASH_RE)
        if (pairMatch) {
          word = pairMatch[1].trim()
          meaning = pairMatch[2].trim()
        } else if (/^[A-Za-z][A-Za-z'’-]{0,50}$/.test(line)) {
          word = line
          meaning = ''
        } else {
          const spIdx = line.search(/\s{2,}|\s(?=[\u4e00-\u9fff])/)
          if (spIdx > 0) {
            word = line.slice(0, spIdx).trim()
            meaning = line.slice(spIdx).trim()
          }
        }
      }
    }
    word = stripHtml(word).slice(0, 80)
    meaning = stripHtml(meaning).slice(0, 120)
    if (!word || HEADER_WORD_RE.test(word)) continue
    const key = word.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    words.push({ word, meaning, flagged: false, lapses: 0, source: 'import' })
    if (words.length >= maxWords) break
  }
  return words
}

function sanitizeTsvCell(value) {
  return String(value || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\t/g, ' ')
    .trim()
}

/** Export standard Anki 2.17+ bulk-update TSV (match first column to update mnemonics). */
export function exportAnkiUpdateTsv(words) {
  const lines = ['#separator:tab', '#html:false', '#columns:Word\tMeaning\tMnemonic']
  for (const item of words || []) {
    const word = sanitizeTsvCell(item.word)
    if (!word) continue
    const meaning = sanitizeTsvCell(item.meaning)
    const mnemonic = sanitizeTsvCell(item.mnemonic)
    lines.push(`${word}\t${meaning}\t${mnemonic}`)
  }
  return `${lines.join('\n')}\n`
}

/** Write the Anki update TSV straight into the mounted Download folder when available. */
export function exportAnkiTsvToDownload(words, options = {}) {
  const tsv = exportAnkiUpdateTsv(words)
  const targetDirs = Array.isArray(options.targetDirs)
    ? options.targetDirs
    : ['/sdcard/Download', '/storage/emulated/0/Download']
  const fileName = String(options.fileName || 'dsh-go-study-anki.tsv').replace(/[^A-Za-z0-9._-]/g, '_')
  let sawExisting = false
  for (const dir of targetDirs) {
    try {
      const st = statSync(dir)
      if (!st.isDirectory()) continue
      sawExisting = true
      const outPath = join(dir, fileName)
      const tmpPath = `${outPath}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmpPath, tsv, 'utf8')
      renameSync(tmpPath, outPath)
      return { ok: true, path: outPath, count: (words || []).length, tsv }
    } catch {
      // Try next mounted Download path.
    }
  }
  return {
    ok: false,
    reason: sawExisting ? 'write_failed' : 'storage_not_mounted',
    tsv,
  }
}
