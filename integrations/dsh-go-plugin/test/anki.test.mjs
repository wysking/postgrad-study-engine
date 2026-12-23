import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, zstdCompressSync } from 'node:zlib'
import test from 'node:test'
import {
  analyzeAnkiCollection,
  DEFAULT_ADAPTIVE_CONFIG,
  discoverAnkiFile,
  exportAnkiTsvToDownload,
  exportAnkiUpdateTsv,
  exportJsonBackupToDownload,
  extractSqliteFromArchive,
  extractWordAndDef,
  parseVocabDelimited,
  readAnkiFileSnapshot,
  studyDayBoundsMs,
} from '../lib/anki.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_ROOT = resolve(HERE, '..', '..', '..')

/** Build a minimal valid ZIP archive containing a single file (stored or deflate). */
function makeSingleFileZip(entryName, dataBytes, method = 8) {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const compressed = method === 0 ? dataBytes : deflateRawSync(dataBytes)

  const local = Buffer.alloc(30 + nameBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(0, 14) // crc32 omitted (not checked by reader)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(dataBytes.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28)
  nameBuf.copy(local, 30)

  const cdOffset = local.length + compressed.length
  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0, 8)
  cd.writeUInt16LE(method, 10)
  cd.writeUInt32LE(0, 16)
  cd.writeUInt32LE(compressed.length, 20)
  cd.writeUInt32LE(dataBytes.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt16LE(0, 30)
  cd.writeUInt16LE(0, 32)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([local, compressed, cd, eocd])
}

/** Create a fictional Anki SQLite fixture with secret Private_Hook mnemonics. */
function buildFictionalCollection(colPath, { overload = false } = {}) {
  const db = new DatabaseSync(colPath)
  db.exec(`
    CREATE TABLE col (crt INTEGER PRIMARY KEY);
    CREATE TABLE decks (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT NOT NULL);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER NOT NULL, did INTEGER NOT NULL, queue INTEGER NOT NULL, due INTEGER NOT NULL, lapses INTEGER NOT NULL, flags INTEGER NOT NULL);
    CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, ease INTEGER NOT NULL, time INTEGER NOT NULL, type INTEGER NOT NULL);
  `)
  const crtSec = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000)
  db.prepare('INSERT INTO col (crt) VALUES (?)').run(crtSec)
  db.prepare('INSERT INTO decks (id, name) VALUES (?, ?)').run(100, 'ExamVocab\x1fCore')

  const secretHook = 'TOP_SECRET_PRIVATE_HOOK_NEVER_LEAK'
  const words = [
    [1, `ubiquitous\x1f<div class="core-def">无处不在的</div><span>extra</span>\x1f${secretHook}`, 1, 0], // red flag
    [2, `ephemeral\x1f短暂的\x1f${secretHook}`, 0, 4], // stubborn
    [3, `pragmatic\x1f务实的\x1f${secretHook}`, 0, 1],
    [4, `candid\x1f坦率的\x1f${secretHook}`, 1, 2],
    [5, `lucid\x1f清晰的\x1f${secretHook}`, 0, 0],
  ]
  const insertNote = db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)')
  const insertCard = db.prepare('INSERT INTO cards (id, nid, did, queue, due, lapses, flags) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const [id, flds, flag, lapses] of words) {
    insertNote.run(id, flds)
    insertCard.run(10 + id, id, 100, 2, 18, lapses, flag) // due <= todayDayIndex(18) + 1
  }
  if (overload) {
    for (let i = 20; i < 60; i += 1) {
      insertCard.run(i, 5, 100, 2, 18, 0, 0)
    }
  }

  const insertRev = db.prepare('INSERT INTO revlog (id, cid, ease, time, type) VALUES (?, ?, ?, ?, ?)')
  const days = ['2026-12-17', '2026-12-18', '2026-12-19']
  let offset = 0
  for (const day of days) {
    const [startMs] = studyDayBoundsMs(day, 480)
    for (let i = 0; i < 6; i += 1) {
      const ease = overload && i < 2 ? 1 : day === '2026-12-19' && i === 0 ? 1 : 3
      const rtype = i < 2 ? 0 : 1
      const cid = 11 + (i % 5)
      insertRev.run(startMs + 3600_000 + offset * 1000, cid, ease, rtype === 0 ? 35000 : 18000, rtype)
      offset += 1
    }
  }
  db.close()
}

test('extractWordAndDef strictly ignores Private_Hook field 2+', () => {
  const { word, shortDef } = extractWordAndDef(
    '<b>ubiquitous</b>\x1f<div class="core-def">无处不在的</div>\x1fSECRET_HOOK_XYZ',
  )
  assert.equal(word, 'ubiquitous')
  assert.equal(shortDef, '无处不在的')
  assert.equal(shortDef.includes('SECRET_HOOK'), false)
})

test('unpacks stored, deflate, and zstd .colpkg archives and matches Python anki_adaptive.py', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-anki-test-'))
  try {
    const colPath = join(dir, 'collection.anki2')
    buildFictionalCollection(colPath, { overload: false })
    const rawSqlite = readFileSync(colPath)

    // 1. Stored ZIP (collection.anki21)
    const storedZip = makeSingleFileZip('collection.anki21', rawSqlite, 0)
    const storedOut = extractSqliteFromArchive(storedZip)
    assert.equal(storedOut.sourceName, 'collection.anki21')
    assert.equal(storedOut.sqliteBytes.equals(rawSqlite), true)

    // 2. Deflate ZIP (collection.anki21)
    const deflateZip = makeSingleFileZip('collection.anki21', rawSqlite, 8)
    const deflateOut = extractSqliteFromArchive(deflateZip)
    assert.equal(deflateOut.sqliteBytes.equals(rawSqlite), true)

    // 3. Zstd-compressed collection.anki21b inside Deflate ZIP
    const zstdBytes = zstdCompressSync(rawSqlite)
    const modernColpkg = makeSingleFileZip('collection.anki21b', zstdBytes, 8)
    const modernOut = extractSqliteFromArchive(modernColpkg)
    assert.equal(modernOut.sourceName, 'collection.anki21b')
    assert.equal(modernOut.sqliteBytes.equals(rawSqlite), true)

    // Analyze in JS
    const jsResult = analyzeAnkiCollection(modernOut.sqliteBytes, {
      latestDay: '2026-12-19',
      tzOffsetMinutes: 480,
      todayDayIndex: 18,
      currentLimit: 8,
      config: { ...DEFAULT_ADAPTIVE_CONFIG, target_deck: 'ExamVocab::Core' },
    })

    // Privacy check: Private_Hook must NEVER appear anywhere in output.
    const serialized = JSON.stringify(jsResult)
    assert.equal(serialized.includes('TOP_SECRET_PRIVATE_HOOK_NEVER_LEAK'), false)
    assert.equal(jsResult.flagged_words.map((w) => w.word).includes('ubiquitous'), true)
    assert.equal(jsResult.stubborn_words.map((w) => w.word).includes('ephemeral'), true)

    // Cross-language parity check against Python integrations/ankiweb-sync/anki_adaptive.py
    const pyScript = `
import json, sys
from datetime import date
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(ENGINE_ROOT, 'integrations', 'ankiweb-sync'))})
from anki_adaptive import DEFAULT_CONFIG, extract_telemetry, compute_adaptive_decision
cfg = dict(DEFAULT_CONFIG)
cfg["target_deck"] = "ExamVocab::Core"
tel = extract_telemetry(Path(${JSON.stringify(colPath)}), date(2026, 12, 19), cfg, today_day_index=18, current_limit=8)
dec = compute_adaptive_decision(tel, cfg)
print(json.dumps(dec, ensure_ascii=False))
`
    const pyJson = execFileSync('python', ['-c', pyScript], { encoding: 'utf8' })
    const pyDecision = JSON.parse(pyJson)

    assert.equal(jsResult.decision.recommended_limit, pyDecision.recommended_limit)
    assert.equal(jsResult.decision.raw_target, pyDecision.raw_target)
    assert.equal(jsResult.decision.bounded_target, pyDecision.bounded_target)
    assert.equal(jsResult.decision.u_time, pyDecision.u_time)
    assert.equal(jsResult.decision.damping_alpha, pyDecision.damping_alpha)
    assert.equal(jsResult.decision.regime, pyDecision.regime)
    assert.ok(Math.abs(jsResult.decision.effective_strain_rate - pyDecision.effective_strain_rate) <= 1e-4)
    assert.equal(jsResult.decision.kappa, pyDecision.kappa)
    assert.equal(jsResult.decision.peak_expected_reviews, pyDecision.peak_expected_reviews)
    assert.equal(jsResult.decision.est_review_minutes, pyDecision.est_review_minutes)
    assert.equal(jsResult.decision.free_minutes, pyDecision.free_minutes)
    assert.equal(jsResult.decision.overload_brake, pyDecision.overload_brake)
    assert.equal(jsResult.decision.telemetry.avg_sec_per_review_card, pyDecision.telemetry.avg_sec_per_review_card)
    assert.equal(jsResult.decision.telemetry.avg_sec_per_new_card, pyDecision.telemetry.avg_sec_per_new_card)
    assert.equal(jsResult.decision.telemetry.tomorrow_due_reviews, pyDecision.telemetry.tomorrow_due_reviews)
    assert.equal(jsResult.decision.telemetry.red_flagged, pyDecision.telemetry.red_flagged)

    // Overload brake case parity
    const overloadCol = join(dir, 'overload.anki2')
    buildFictionalCollection(overloadCol, { overload: true })
    const overloadJs = analyzeAnkiCollection(readFileSync(overloadCol), {
      latestDay: '2026-12-19',
      tzOffsetMinutes: 480,
      todayDayIndex: 18,
      currentLimit: 10,
      config: { ...DEFAULT_ADAPTIVE_CONFIG, target_deck: 'ExamVocab::Core' },
    })
    assert.equal(overloadJs.decision.overload_brake, true)
    assert.equal(overloadJs.decision.regime, 'emergency_brake')
    assert.equal(overloadJs.decision.recommended_limit, 0)
    assert.match(overloadJs.decision.reason, /设 0/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parses TSV/CSV ignoring col 2+ and exports Anki bulk-update TSV', () => {
  const input = 'Word\tMeaning\tPrivate\nubiquitous\t无处不在的\tSECRET_COL\nephemeral\t短暂的\tSECRET_2\n'
  const words = parseVocabDelimited(input)
  assert.equal(words.length, 2)
  assert.equal(words[0].word, 'ubiquitous')
  assert.equal(JSON.stringify(words).includes('SECRET_'), false)

  const exported = exportAnkiUpdateTsv([{ word: 'ephemeral', meaning: '短暂的', mnemonic: '一飞\t没了\n真好记' }])
  assert.match(exported, /^#separator:tab/m)
  assert.match(exported, /^ephemeral\t短暂的\t一飞 没了 真好记$/m)
})

test('discoverAnkiFile respects priority order and readAnkiFileSnapshot parses temp copy safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-scan-'))
  try {
    const direct1 = join(dir, 'primary', 'collection.anki2')
    const direct2 = join(dir, 'fallback', 'collection.anki2')
    const backups = join(dir, 'backups')
    mkdirSync(join(dir, 'primary'), { recursive: true })
    mkdirSync(join(dir, 'fallback'), { recursive: true })
    mkdirSync(backups, { recursive: true })

    // No files yet and no storage markers -> storage_not_mounted
    const unmounted = discoverAnkiFile({ storageRoots: [join(dir, 'empty-root')], directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(unmounted.found, false)
    assert.equal(unmounted.reason, 'storage_not_mounted')

    // Storage mounted (Download exists) but empty -> not_found
    const mountedRoot = join(dir, 'mounted-root')
    mkdirSync(join(mountedRoot, 'Download'), { recursive: true })
    const notFound = discoverAnkiFile({ storageRoots: [mountedRoot], directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(notFound.found, false)
    assert.equal(notFound.reason, 'not_found')

    // Storage mounted with Android/data directory present -> android_data_restricted
    mkdirSync(join(mountedRoot, 'Android', 'data'), { recursive: true })
    const restricted = discoverAnkiFile({ storageRoots: [mountedRoot], directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(restricted.found, false)
    assert.equal(restricted.reason, 'android_data_restricted')

    // Backup directory picks newest .colpkg/.apkg/.anki2 (including /anki/i subfolder) and skips -wal/-shm
    const oldBk = join(backups, 'old.colpkg')
    const subDir = join(backups, 'AnkiExport')
    mkdirSync(subDir, { recursive: true })
    const newBk = join(subDir, 'new.apkg')
    const colPath = join(dir, 'src.anki2')
    buildFictionalCollection(colPath)
    const rawSqlite = readFileSync(colPath)
    writeFileSync(oldBk, makeSingleFileZip('collection.anki21', rawSqlite, 8))
    writeFileSync(newBk, makeSingleFileZip('collection.anki21', rawSqlite, 8))
    writeFileSync(`${newBk}-wal`, Buffer.from('ignore'))
    utimesSync(oldBk, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'))
    utimesSync(newBk, new Date('2026-12-10T00:00:00Z'), new Date('2026-12-10T00:00:00Z'))

    const foundBk = discoverAnkiFile({ directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(foundBk.found, true)
    assert.equal(foundBk.path, newBk)
    assert.equal(foundBk.sourceKind, 'backup')

    // Direct path takes priority over backups
    writeFileSync(direct2, rawSqlite)
    const foundDirect2 = discoverAnkiFile({ directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(foundDirect2.found, true)
    assert.equal(foundDirect2.path, direct2)
    assert.equal(foundDirect2.sourceKind, 'direct')

    writeFileSync(direct1, rawSqlite)
    const foundDirect1 = discoverAnkiFile({ directPaths: [direct1, direct2], scanDirs: [backups] })
    assert.equal(foundDirect1.path, direct1)

    // Snapshot reads temp copy without leaking Private_Hook or modifying source bytes
    const before = readFileSync(direct1)
    const snap = readAnkiFileSnapshot(direct1, {
      latestDay: '2026-12-19',
      tzOffsetMinutes: 480,
      todayDayIndex: 18,
      config: { ...DEFAULT_ADAPTIVE_CONFIG, target_deck: 'ExamVocab::Core' },
    })
    assert.equal(JSON.stringify(snap).includes('TOP_SECRET_PRIVATE_HOOK_NEVER_LEAK'), false)
    assert.equal(snap.analysis.flagged_words.some((w) => w.word === 'ubiquitous'), true)
    assert.equal(readFileSync(direct1).equals(before), true)

    // customPath takes highest priority over direct paths
    const customDir = join(dir, 'custom')
    mkdirSync(customDir, { recursive: true })
    const customDb = join(customDir, 'custom.anki2')
    writeFileSync(customDb, rawSqlite)
    const foundCustom = discoverAnkiFile({
      customPath: customDb,
      directPaths: [direct1, direct2],
      scanDirs: [backups],
    })
    assert.equal(foundCustom.found, true)
    assert.equal(foundCustom.path, customDb)
    assert.equal(foundCustom.sourceKind, 'direct')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseVocabDelimited supports 30,000-word cap and MoMo/Bubei/Eudic/Shanbay/Baicizhan formats', () => {
  const mixedText = [
    '#separator:tab',
    '序号,单词,释义',
    '1,abandon,v. 放弃',
    'adapt\t适应\tIGNORED_SECRET_COL',
    'ephemeral /ɪˈfemərəl/ adj. 短暂的',
    'pragmatic - 务实的',
    'candid: 坦率的',
    'lucid 清晰的',
    'resilience',
  ].join('\n')
  const parsedMixed = parseVocabDelimited(mixedText)
  assert.deepEqual(
    parsedMixed.map((w) => w.word),
    ['abandon', 'adapt', 'ephemeral', 'pragmatic', 'candid', 'lucid', 'resilience'],
  )
  assert.equal(parsedMixed[0].meaning, 'v. 放弃')
  assert.equal(parsedMixed[2].meaning, 'adj. 短暂的')
  assert.equal(JSON.stringify(parsedMixed).includes('IGNORED_SECRET_COL'), false)

  // Verify >200 works and hard cap stops at 30,000
  const lines600 = Array.from({ length: 600 }, (_, i) => `word${i}\t释义${i}`).join('\n')
  assert.equal(parseVocabDelimited(lines600).length, 600)
  const lines5200 = Array.from({ length: 5200 }, (_, i) => `big${i}\t释义${i}`).join('\n')
  assert.equal(parseVocabDelimited(lines5200).length, 5200)
  const lines30100 = Array.from({ length: 30100 }, (_, i) => `huge${i}\t释义${i}`).join('\n')
  assert.equal(parseVocabDelimited(lines30100).length, 30000)
})

test('exportAnkiTsvToDownload writes atomically to target dir and falls back when unmounted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-export-'))
  try {
    const words = [
      { word: 'ephemeral', meaning: '短暂的', mnemonic: '一飞没了' },
      { word: 'lucid', meaning: '清晰的', mnemonic: '思路明亮' },
    ]
    const okOut = exportAnkiTsvToDownload(words, { targetDirs: [dir] })
    assert.equal(okOut.ok, true)
    assert.equal(okOut.count, 2)
    assert.equal(okOut.path, join(dir, 'dsh-go-study-anki.tsv'))
    const written = readFileSync(okOut.path, 'utf8')
    assert.match(written, /^#separator:tab/m)
    assert.match(written, /^ephemeral\t短暂的\t一飞没了$/m)

    const fallbackOut = exportAnkiTsvToDownload(words, { targetDirs: [join(dir, 'missing-dir')] })
    assert.equal(fallbackOut.ok, false)
    assert.equal(fallbackOut.reason, 'storage_not_mounted')
    assert.match(fallbackOut.tsv, /^#separator:tab/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exportJsonBackupToDownload writes atomically and falls back when unmounted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-bak-dl-'))
  try {
    const ok = exportJsonBackupToDownload({ format: 'dsh-go-study-backup', ok: true }, { targetDirs: [dir], fileName: 'test-bak.json' })
    assert.equal(ok.ok, true)
    assert.equal(JSON.parse(readFileSync(ok.path, 'utf8')).ok, true)

    const fallback = exportJsonBackupToDownload({ format: 'dsh-go-study-backup' }, { targetDirs: [join(dir, 'nonexistent')] })
    assert.equal(fallback.ok, false)
    assert.equal(fallback.reason, 'storage_not_mounted')
    assert.ok(fallback.json.includes('dsh-go-study-backup'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
