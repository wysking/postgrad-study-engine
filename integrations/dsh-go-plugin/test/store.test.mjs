import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { canonicalJson, createStudyStore, sha256Hex, studyDayKey } from '../lib/store.mjs'

function withTempStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-store-'))
  try {
    const store = createStudyStore({
      rootDir: dir,
      now: () => new Date('2026-12-19T12:00:00Z'),
    })
    return fn(store, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('store auto-initializes, preserves BOM/CRLF prefix on JSONL append, and dedupes records', () =>
  withTempStore((store) => {
    const first = store.addRecord({
      summary: '练习链式法则，最初漏乘内层导数，提示后补全。',
      subject: 'math',
      topic: '复合函数求导',
    })
    assert.equal(first.duplicate, false)
    assert.equal(first.record.subject_label, 'math')
    assert.equal(first.record.schema_version, '1.0')
    assert.equal(
      first.record.request_hash,
      sha256Hex(
        canonicalJson({
          summary: '练习链式法则，最初漏乘内层导数，提示后补全。',
          subject_label: 'math',
          topic: '复合函数求导',
        }),
      ),
    )

    // Inject UTF-8 BOM and no trailing newline to verify prefix preservation.
    const existingBytes = readFileSync(store.paths.records)
    const mutated = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), existingBytes.subarray(0, existingBytes.length - 1)])
    writeFileSync(store.paths.records, mutated)

    const dup = store.addRecord(
      {
        summary: '练习链式法则，最初漏乘内层导数，提示后补全。',
        subject_label: 'math',
        topic: '复合函数求导',
      },
      { record_id: first.record.record_id },
    )
    assert.equal(dup.duplicate, true)

    assert.throws(() =>
      store.addRecord({ summary: '不同内容' }, { record_id: first.record.record_id }),
    )

    const second = store.addRecord({ summary: '第二条记录：英语阅读长难句主干拆解。', subject_label: 'english' })
    assert.equal(second.duplicate, false)
    const afterBytes = readFileSync(store.paths.records)
    assert.equal(afterBytes.subarray(0, mutated.length).equals(mutated), true)

    assert.equal(store.listRecords().length, 2)
    assert.equal(store.listRecords({ query: '链式' }).length, 1)
    assert.equal(store.deleteRecord(second.record.record_id), true)
    assert.equal(store.listRecords().length, 1)
  }))

test('store rejects raw chat transcripts and invalid fields', () =>
  withTempStore((store) => {
    assert.throws(() => store.addRecord({ summary: 'x', messages: [] }), /完整聊天/)
    assert.throws(() => store.addRecord({ summary: 'x', transcript: 'hi' }), /完整聊天/)
    assert.throws(() => store.addRecord({ summary: '   ' }), /不能为空/)
    assert.throws(() => store.addRecord({ summary: 'ok', unknown_field: 1 }), /不支持/)
    assert.throws(() => store.addRecord({ summary: 'ok', occurred_on: '2026/12/19' }), /YYYY-MM-DD/)
  }))

test('mistakes merge by normalized title, resolve cleanly, and vocab tracks red flags', () =>
  withTempStore((store) => {
    const m1 = store.addOrBumpMistake({
      title: '求导漏乘内层！',
      detail: '复合函数忘记链式法则',
      subject: 'math',
    })
    const m2 = store.addOrBumpMistake({
      title: '求导漏乘内层',
      detail: '三角函数复合求导又漏了',
      subject: 'math',
    })
    assert.equal(m1.bumped, false)
    assert.equal(m2.bumped, true)
    assert.equal(m2.mistake.id, m1.mistake.id)
    assert.equal(m2.mistake.count, 2)

    store.resolveMistake(m1.mistake.id, true)
    assert.equal(store.listMistakes({ status: 'active' }).length, 0)
    assert.equal(store.listMistakes({ status: 'resolved' }).length, 1)

    const w = store.upsertWord({ word: 'ephemeral', meaning: '短暂的', source: 'chat' })
    assert.equal(w.created, true)
    store.flagWord('ephemeral', true)
    assert.equal(store.listVocab({ onlyFlagged: true }).words.length, 1)

    store.updateMnemonic('ephemeral', '谐音“一飞没了”，短暂的', true)
    const updated = store.listVocab({ onlyFlagged: true }).words
    assert.equal(updated.length, 0)
    assert.match(store.listVocab().words[0].mnemonic, /一飞没了/)
  }))

test('daily review cursor advances only on saveDailyReview and supports 04:00 rollover', () =>
  withTempStore((store) => {
    const r1 = store.addRecord({ summary: '第一条事实' })
    assert.equal(store.pendingReviewRecords().length, 1)
    assert.equal(studyDayKey(new Date('2026-12-19T19:30:00Z'), 480), '2026-12-19') // 03:30+08
    assert.equal(studyDayKey(new Date('2026-12-19T20:30:00Z'), 480), '2026-12-20') // 04:30+08

    store.saveDailyReview({
      contextText: '### 最近在学什么\n测试内容',
      dailyText: '# 今日复盘',
      processedRecordIds: [r1.record.record_id],
      dayKey: '2026-12-19',
    })
    assert.equal(store.pendingReviewRecords().length, 0)
    assert.match(store.exportMarkdownSummary(), /测试内容/)
  }))

test('word pack import, flashcard review queue, and anki source metadata work cleanly', () =>
  withTempStore((store) => {
    const res1 = store.importWordPack('cet', [
      { word: 'abandon', meaning: '放弃', mnemonic: '旧助记A' },
      { word: 'adapt', meaning: '适应', mnemonic: '旧助记B' },
    ])
    assert.equal(res1.imported, 2)
    assert.equal(res1.skipped, 0)

    // Existing custom mnemonic must not be overwritten on re-import.
    store.updateMnemonic('abandon', '自定义助记', false)
    const res2 = store.importWordPack('cet', [
      { word: 'abandon', meaning: '放弃2', mnemonic: '覆盖失败' },
      { word: 'assess', meaning: '评估', mnemonic: '坐下来评' },
    ])
    assert.equal(res2.imported, 1)
    assert.equal(res2.skipped, 1)
    const abandon = store.listVocab().words.find((w) => w.word === 'abandon')
    assert.equal(abandon.mnemonic, '自定义助记')

    // Flashcard review: know pushes next_review_at forward; forgot bumps lapses and re-queues.
    const k = store.reviewWord('abandon', 'know')
    assert.equal(k.mastery, 1)
    assert.ok(k.next_review_at > Date.now() - 10_000)

    const f = store.reviewWord('adapt', 'forgot')
    assert.equal(f.lapses, 1)
    assert.equal(f.mastery, 0)

    const q = store.getFlashcardQueue({ excludeWord: 'adapt' })
    assert.equal(q.total, 3)
    assert.equal(q.masteredCount, 1)
    assert.notEqual(q.current.word, 'adapt')

    // Anki source round-trip
    store.setAnkiSource({ path: '/sdcard/AnkiDroid/collection.anki2', label: 'collection.anki2', mtimeMs: 12345, size: 999 })
    assert.equal(store.getAnkiSource().path, '/sdcard/AnkiDroid/collection.anki2')
    assert.equal(store.getStats().ankiSourcePath, '/sdcard/AnkiDroid/collection.anki2')
    store.clearAnkiSource()
    assert.equal(store.getAnkiSource(), null)
  }))
