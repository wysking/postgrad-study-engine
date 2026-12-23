/**
 * Zero-dependency read-only AnkiDroid backup (.colpkg / .tsv / .csv) parser
 * wired to the balanced FSRS Renewal MPC v3.1 controller (lib/adaptive.mjs),
 * staying in exact numeric parity with integrations/ankiweb-sync/anki_adaptive.py.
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
import {
  clampRetention,
  computeAdaptiveDecision,
  DEFAULT_ADAPTIVE_CONFIG,
  estimateEffectiveStrain,
  FSRS_FACTOR,
  fsrsRetrievability,
  impliedStabilityFromInterval,
  PASS_GROWTH,
  roundDecimal,
  roundHalfEven,
} from './adaptive.mjs'

export { computeAdaptiveDecision, DEFAULT_ADAPTIVE_CONFIG, roundHalfEven }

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

function parseFsrsStability(rawData) {
  if (!rawData) return null
  try {
    const parsed = typeof rawData === 'string' || Buffer.isBuffer(rawData) ? JSON.parse(String(rawData)) : rawData
    if (parsed && typeof parsed === 'object' && parsed.s !== undefined && parsed.s !== null) {
      const val = Number(parsed.s)
      if (Number.isFinite(val) && val > 0.0) return val
    }
  } catch {
    return null
  }
  return null
}

function readDesiredRetentionFromDb(db, targetDid, fallback) {
  try {
    const row = db.prepare('SELECT decks, dconf FROM col LIMIT 1').get()
    if (!row || !row.dconf) return fallback
    const dconf = JSON.parse(String(row.dconf))
    let confId = '1'
    if (targetDid !== null && row.decks) {
      const decks = JSON.parse(String(row.decks))
      const deckObj = decks?.[String(targetDid)]
      if (deckObj?.conf !== undefined) confId = String(deckObj.conf)
    }
    const rawDr = dconf?.[confId]?.desiredRetention
    if (typeof rawDr === 'number' && Number.isFinite(rawDr) && rawDr >= 0.70 && rawDr <= 0.99) {
      return rawDr
    }
  } catch {
    // Minimal mock schemas or modern protobuf deck_config fall back to configured desired_retention.
  }
  return fallback
}

/** Run read-only SQLite analysis on a temporary collection SQLite path (MPC v3.1). */
function analyzeAnkiSqlitePath(sqlitePath, options = {}) {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG, ...(options.config || {}) }
  const tzOffsetMinutes = options.tzOffsetMinutes ?? 480
  const latestDay = options.latestDay || studyDayForEpochMs(Date.now(), tzOffsetMinutes)
  const rollingDays = Math.max(1, Math.floor(Number(cfg.rolling_active_days || 3)))
  const horizon = Math.max(2, Math.floor(Number(cfg.mpc_horizon_days || 7)))
  const priorN0 = Math.max(1.0, Number(cfg.prior_strength ?? 10))
  const hardW = Math.max(0.0, Math.min(1.0, Number(cfg.hard_strain_weight ?? 0.15)))
  const wToday = Math.max(0.0, Math.min(1.0, Number(cfg.today_ewma_weight ?? 0.65)))
  const [lookbackStartMs] = studyDayBoundsMs(addDays(latestDay, -14), tzOffsetMinutes)
  const [, endMs] = studyDayBoundsMs(latestDay, tzOffsetMinutes)
  const [dayStartMs, dayEndMs] = studyDayBoundsMs(latestDay, tzOffsetMinutes)

  let db
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true })
    const cardCols = new Set(
      db
        .prepare('PRAGMA table_info(cards)')
        .all()
        .map((r) => String(r.name || '').toLowerCase()),
    )
    const hasDid = cardCols.has('did')
    const hasIvl = cardCols.has('ivl')
    const hasData = cardCols.has('data')

    const targetDid = resolveTargetDeckId(db, cfg.target_deck)
    const rawR =
      options.desiredRetention !== undefined && options.desiredRetention !== null
        ? options.desiredRetention
        : readDesiredRetentionFromDb(db, targetDid, cfg.desired_retention ?? 0.85)
    const rStar = clampRetention(Number(rawR))
    const pStar = 1.0 - rStar

    const todayDayIndex =
      options.todayDayIndex !== undefined
        ? options.todayDayIndex
        : estimateTodayDayIndex(db, latestDay, tzOffsetMinutes)
    const activeDayIndex = todayDayIndex

    const revRows =
      targetDid !== null && hasDid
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
    let overdueUnreviewed = 0
    let learningNow = 0
    let redFlagged = 0
    let newRemaining = 0
    const bucketMap = new Map()

    const ivlExpr = hasIvl ? 'ivl' : '0 AS ivl'
    const dataExpr = hasData ? 'data' : 'NULL AS data'
    const cardRows =
      targetDid !== null && hasDid
        ? db.prepare(`SELECT queue, due, flags, ${ivlExpr}, ${dataExpr} FROM cards WHERE did = ?`).all(targetDid)
        : db.prepare(`SELECT queue, due, flags, ${ivlExpr}, ${dataExpr} FROM cards`).all()

    for (const row of cardRows) {
      const q = Number(row.queue)
      if ((Number(row.flags) & 7) === 1) redFlagged += 1
      if (q === 0) {
        newRemaining += 1
      } else if (q === 1 || q === 3) {
        learningNow += 1
        const sVal = parseFsrsStability(row.data)
        const sEff = Math.max(0.5, sVal !== null ? sVal : 0.5)
        const rBase = roundDecimal(fsrsRetrievability(1.0, sEff), 4)
        const key = `0|3|${rBase}`
        bucketMap.set(key, (bucketMap.get(key) || 0) + 1)
      } else if (q === 2) {
        const dueInt = Number(row.due)
        if (activeDayIndex !== null && dueInt <= activeDayIndex) {
          overdueUnreviewed += 1
        }
        if (activeDayIndex === null || dueInt <= activeDayIndex + 1) {
          dueTomorrow += 1
        }
        let k = 0
        let overdueDays = 0
        if (activeDayIndex !== null) {
          const dueRel = dueInt - activeDayIndex
          k = dueRel <= 1 ? 0 : dueRel - 1
          overdueDays = Math.max(0, 1 - dueRel)
        }
        if (k < horizon) {
          const sVal = parseFsrsStability(row.data)
          let ivlEff
          if (hasIvl && row.ivl !== null && row.ivl !== undefined && Number(row.ivl) > 0) {
            ivlEff = Number(row.ivl)
          } else if (sVal !== null) {
            ivlEff = Math.max(1.0, sVal)
          } else {
            ivlEff = 2.0
          }
          const sEff = sVal !== null ? Math.max(0.25, sVal) : impliedStabilityFromInterval(ivlEff, rStar)
          const rBase = roundDecimal(fsrsRetrievability(ivlEff + overdueDays, sEff), 4)
          const nxt = Math.max(2, roundHalfEven(ivlEff * PASS_GROWTH))
          const key = `${k}|${nxt}|${rBase}`
          bucketMap.set(key, (bucketMap.get(key) || 0) + 1)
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
          earlyNewCids: new Set(),
          seenFirstRevCids: new Set(),
          firstRevLapses: 0,
          firstRevHards: 0,
        }
        byDay.set(d, bucket)
      }
      const tMs = Math.max(0, Number(row.time) || 0)
      const cidInt = Number(row.cid)
      const ease = Number(row.ease)
      const rtype = Number(row.type)
      bucket.clicks += 1
      if (ease === 1) bucket.again += 1
      else if (ease === 2) bucket.hard += 1
      bucket.timeMs += tMs
      if (rtype === 0) {
        bucket.newTimeMs += tMs
        bucket.newCids.add(cidInt)
        if (ease === 1 || ease === 2) bucket.earlyNewCids.add(cidInt)
      } else {
        bucket.revTimeMs += tMs
        bucket.revCids.add(cidInt)
        if (rtype === 1 && !bucket.seenFirstRevCids.has(cidInt)) {
          bucket.seenFirstRevCids.add(cidInt)
          if (ease === 1) bucket.firstRevLapses += 1
          else if (ease === 2) bucket.firstRevHards += 1
        }
      }
    }

    const activeDays = Array.from(byDay.keys()).sort().slice(-rollingDays)
    const latestBucket = byDay.get(latestDay) || null

    let totalClicks = 0
    let totalAgain = 0
    let totalHard = 0
    let winRevTimeS = 0
    let winRevCards = 0
    let winNewTimeS = 0
    let winNewCards = 0
    let winEarlyNew = 0
    let winN1 = 0
    let winA1 = 0
    let winH1 = 0
    let sumTimeMs = 0
    for (const d of activeDays) {
      const b = byDay.get(d)
      totalClicks += b.clicks
      totalAgain += b.again
      totalHard += b.hard
      winRevTimeS += b.revTimeMs / 1000.0
      winRevCards += b.revCids.size
      winNewTimeS += b.newTimeMs / 1000.0
      winNewCards += b.newCids.size
      winEarlyNew += b.earlyNewCids.size
      winN1 += b.seenFirstRevCids.size
      winA1 += b.firstRevLapses
      winH1 += b.firstRevHards
      sumTimeMs += b.timeMs
    }

    const defaultRevS = Number(cfg.default_sec_per_review_card ?? 16.0)
    const defaultNewS = Number(cfg.default_sec_per_new_card ?? 36.0)

    const tauRevWin = (winRevTimeS + 5.0 * defaultRevS) / (winRevCards + 5.0)
    let tauRev = tauRevWin
    if (latestBucket && latestBucket.revCids.size > 0) {
      const latRevCards = latestBucket.revCids.size
      const latRevS = latestBucket.revTimeMs / 1000.0
      const tauRevLat = (latRevS + 5.0 * defaultRevS) / (latRevCards + 5.0)
      tauRev = tauRevLat > tauRevWin ? 0.65 * tauRevLat + 0.35 * tauRevWin : tauRevWin
    }
    tauRev = Math.max(6.0, Math.min(60.0, tauRev))

    const tauNewWin = (winNewTimeS + 3.0 * defaultNewS) / (winNewCards + 3.0)
    let tauNew = tauNewWin
    if (latestBucket && latestBucket.newCids.size > 0) {
      const latNewCards = latestBucket.newCids.size
      const latNewS = latestBucket.newTimeMs / 1000.0
      const tauNewLat = (latNewS + 3.0 * defaultNewS) / (latNewCards + 3.0)
      tauNew = tauNewLat > tauNewWin ? 0.65 * tauNewLat + 0.35 * tauNewWin : tauNewWin
    }
    tauNew = Math.max(12.0, Math.min(120.0, tauNew))

    const pNewWin = (winEarlyNew + 4.0 * 0.35) / (winNewCards + 4.0)
    let pNewEarly = pNewWin
    if (latestBucket && latestBucket.newCids.size > 0) {
      const pNewLat = (latestBucket.earlyNewCids.size + 4.0 * 0.35) / (latestBucket.newCids.size + 4.0)
      pNewEarly = Math.max(pNewLat, pNewWin)
    }
    pNewEarly = Math.max(0.05, Math.min(0.95, pNewEarly))

    const rollingAgainRate = totalClicks > 0 ? totalAgain / totalClicks : 0.0
    const rollingHardRate = totalClicks > 0 ? totalHard / totalClicks : 0.0
    const rollingFirstRevLapse = winN1 > 0 ? winA1 / winN1 : pStar

    const todayN1 = latestBucket ? latestBucket.seenFirstRevCids.size : 0
    const todayA1 = latestBucket ? latestBucket.firstRevLapses : 0
    const todayH1 = latestBucket ? latestBucket.firstRevHards : 0
    const latestClicks = latestBucket ? latestBucket.clicks : 0
    const latestMinutes = latestBucket ? roundDecimal(latestBucket.timeMs / 60_000.0, 1) : 0.0
    const latestAgainRate = latestBucket && latestClicks > 0 ? latestBucket.again / latestClicks : rollingAgainRate
    const latestFirstRevLapse = todayN1 > 0 ? todayA1 / todayN1 : rollingFirstRevLapse

    const { p_win, p_today, p_eff } = estimateEffectiveStrain({
      win_n1: winN1,
      win_a1: winA1,
      win_h1: winH1,
      today_n1: todayN1,
      today_a1: todayA1,
      today_h1: todayH1,
      p_star: pStar,
      prior_n0: priorN0,
      hard_w: hardW,
      w_today: wToday,
    })

    const avgDailyMinutes = activeDays.length ? roundDecimal(sumTimeMs / (60_000.0 * activeDays.length), 1) : 0.0
    const horizonBuckets = Array.from(bucketMap.entries())
      .map(([key, count]) => {
        const [dStr, nStr, rStr] = key.split('|')
        return { day: Number(dStr), next_pass_ivl: Number(nStr), r_base: Number(rStr), count }
      })
      .sort((a, b) => a.day - b.day || a.next_pass_ivl - b.next_pass_ivl || a.r_base - b.r_base)

    const telemetry = {
      latest_day: latestDay,
      active_days_count: activeDays.length,
      desired_retention: roundDecimal(rStar, 4),
      latest_clicks: latestClicks,
      latest_minutes: latestMinutes,
      avg_daily_minutes: avgDailyMinutes,
      latest_again_rate: roundDecimal(latestAgainRate, 4),
      rolling_again_rate: roundDecimal(rollingAgainRate, 4),
      latest_first_rev_lapse_rate: roundDecimal(latestFirstRevLapse, 4),
      rolling_first_rev_lapse_rate: roundDecimal(rollingFirstRevLapse, 4),
      rolling_hard_rate: roundDecimal(rollingHardRate, 4),
      latest_effective_strain: roundDecimal(p_today, 4),
      rolling_effective_strain: roundDecimal(p_win, 4),
      effective_strain_rate: roundDecimal(p_eff, 4),
      win_n1: winN1,
      win_a1: winA1,
      win_h1: winH1,
      today_n1: todayN1,
      today_a1: todayA1,
      today_h1: todayH1,
      p_new_early: roundDecimal(pNewEarly, 4),
      avg_sec_per_review_card: roundDecimal(tauRev, 1),
      avg_sec_per_new_card: roundDecimal(tauNew, 1),
      tomorrow_due_reviews: dueTomorrow + learningNow,
      due_review_only: dueTomorrow,
      overdue_unreviewed: overdueUnreviewed,
      learning_now: learningNow,
      new_remaining: newRemaining,
      red_flagged: redFlagged,
      current_limit: options.currentLimit ?? null,
      horizon_buckets: horizonBuckets,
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
      `Anki 备份导入（${latestDay}）：近 ${telemetry.active_days_count} 个活跃日有效失稳率 ${roundDecimal(decision.effective_strain_rate * 100, 1)}%（κ=${decision.kappa}，阻尼α=${decision.damping_alpha}），明天待复习 ${telemetry.tomorrow_due_reviews} 张，7日预期峰 ${decision.peak_expected_reviews} 张，建议新词上限 ${decision.recommended_limit} 个。`,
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
 * Parse TSV/CSV/TXT vocab lists (up to 30,000 words).
 * Supports Anki TSV/CSV (reads only first 2 columns, skips col 2+ private hooks),
 * Eudic CSV/TSV (skips leading numeric index column), and MoMo/Bubei/Shanbay/Baicizhan TXT exports.
 */
export function parseVocabDelimited(rawInput, options = {}) {
  const maxWords = Math.max(1, Math.min(30000, Number.isInteger(options.maxWords) ? options.maxWords : 30000))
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

/** Write a full JSON backup archive straight into the mounted Download folder when available. */
export function exportJsonBackupToDownload(backupObj, options = {}) {
  const json = typeof backupObj === 'string' ? backupObj : `${JSON.stringify(backupObj, null, 2)}\n`
  const targetDirs = Array.isArray(options.targetDirs)
    ? options.targetDirs
    : ['/sdcard/Download', '/storage/emulated/0/Download']
  const dayStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const fileName = String(options.fileName || `dsh-go-study-backup-${dayStamp}.json`).replace(/[^A-Za-z0-9._-]/g, '_')
  let sawExisting = false
  for (const dir of targetDirs) {
    try {
      const st = statSync(dir)
      if (!st.isDirectory()) continue
      sawExisting = true
      const outPath = join(dir, fileName)
      const tmpPath = `${outPath}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmpPath, json, 'utf8')
      renameSync(tmpPath, outPath)
      return { ok: true, path: outPath, fileName, bytes: Buffer.byteLength(json, 'utf8'), json }
    } catch {
      // Try next mounted Download path.
    }
  }
  return {
    ok: false,
    reason: sawExisting ? 'write_failed' : 'storage_not_mounted',
    fileName,
    bytes: Buffer.byteLength(json, 'utf8'),
    json,
  }
}
