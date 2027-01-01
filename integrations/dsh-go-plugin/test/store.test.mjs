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

    // Flashcard review: FSRS v4.5 good pushes due_at forward; again bumps lapses and re-queues.
    const k = store.reviewWord('abandon', 'know')
    assert.equal(k.mastery, 1)
    assert.equal(k.srs.state, 'review')
    assert.equal(k.srs.reps, 1)
    assert.ok(k.next_review_at > new Date('2026-12-19T12:00:00Z').getTime())
    assert.ok(k.intervalLabel)

    const f = store.reviewWord('adapt', 'forgot')
    assert.equal(f.lapses, 1)
    assert.equal(f.mastery, 0)
    assert.equal(f.srs.state, 'learning')

    const q = store.getFlashcardQueue({ excludeWord: 'adapt' })
    assert.equal(q.total, 3)
    assert.equal(q.masteredCount, 1)
    assert.notEqual(q.current.word, 'adapt')
    assert.ok(q.intervals.again && q.intervals.hard && q.intervals.good)

    // Anki source round-trip
    store.setAnkiSource({ path: '/sdcard/AnkiDroid/collection.anki2', label: 'collection.anki2', mtimeMs: 12345, size: 999 })
    assert.equal(store.getAnkiSource().path, '/sdcard/AnkiDroid/collection.anki2')
    assert.equal(store.getStats().ankiSourcePath, '/sdcard/AnkiDroid/collection.anki2')
    store.clearAnkiSource()
    assert.equal(store.getAnkiSource(), null)
  }))

test('settings persist with safe defaults and per-session study mode overrides work', () =>
  withTempStore((store) => {
    const defaults = store.getSettings()
    assert.equal(defaults.auto_archive, false)
    assert.equal(defaults.auto_consolidate, false)
    assert.equal(defaults.default_study_mode, true)
    assert.equal(defaults.anki_custom_path, '')

    assert.equal(store.isStudySession('chat-a'), true)
    assert.equal(store.isStudySession('chat-b'), true)

    assert.equal(store.toggleStudySession('chat-a'), false)
    assert.equal(store.isStudySession('chat-a'), false)
    assert.equal(store.isStudySession('chat-b'), true)

    store.updateSettings({
      auto_archive: true,
      auto_consolidate: true,
      default_study_mode: false,
      anki_custom_path: '/sdcard/Download/Anki',
    })
    const updated = store.getSettings()
    assert.equal(updated.auto_archive, true)
    assert.equal(updated.auto_consolidate, true)
    assert.equal(updated.default_study_mode, false)
    assert.equal(updated.anki_custom_path, '/sdcard/Download/Anki')
    // Unset session follows default_study_mode; explicit override still wins.
    assert.equal(store.isStudySession('chat-c'), false)
    store.setStudySession('chat-c', true)
    assert.equal(store.isStudySession('chat-c'), true)
  }))

test('importWordPack supports batchLimit continuation and queryVocab searches, filters, and pages', () =>
  withTempStore((store) => {
    const samplePack = [
      { word: 'alpha', meaning: '第一', mnemonic: '原始助记A' },
      { word: 'beta', meaning: '第二', mnemonic: '原始助记B' },
      { word: 'gamma', meaning: '第三', mnemonic: '原始助记C' },
    ]
    const firstBatch = store.importWordPack('cet', samplePack, { batchLimit: 2 })
    assert.equal(firstBatch.imported, 2)
    assert.equal(firstBatch.skipped, 0)
    assert.equal(firstBatch.remaining, 1)

    store.updateMnemonic('alpha', '自定义助记A', false)
    const secondBatch = store.importWordPack('cet', samplePack, { batchLimit: 2 })
    assert.equal(secondBatch.imported, 1)
    assert.equal(secondBatch.skipped, 2)
    assert.equal(secondBatch.remaining, 0)
    assert.equal(store.listVocab().words.find((w) => w.word === 'alpha').mnemonic, '自定义助记A')

    // Populate 45 words to verify paging, search, and filters
    const bulk = Array.from({ length: 42 }, (_, i) => ({
      word: `term${String(i + 1).padStart(2, '0')}`,
      meaning: i % 2 === 0 ? '偶数词义' : '奇数词义',
      mnemonic: `hook-${i + 1}`,
    }))
    store.importWordPack('bulk', bulk)
    store.flagWord('term05', true)
    store.reviewWord('term01', 'good')

    const page1 = store.queryVocab({ page: 1, pageSize: 20 })
    const page3 = store.queryVocab({ page: 3, pageSize: 20 })
    assert.equal(page1.totalAll, 45)
    assert.equal(page1.totalPages, 3)
    assert.equal(page1.items.length, 20)
    assert.equal(page3.items.length, 5)

    const flagged = store.queryVocab({ filter: 'flagged', page: 1, pageSize: 20 })
    assert.equal(flagged.totalFiltered, 1)
    assert.equal(flagged.items[0].word, 'term05')

    const mastered = store.queryVocab({ filter: 'mastered', page: 1, pageSize: 20 })
    assert.equal(mastered.totalFiltered, 1)
    assert.equal(mastered.items[0].word, 'term01')

    const searched = store.queryVocab({ query: 'term1', page: 1, pageSize: 20 })
    assert.equal(searched.totalFiltered, 10)
    assert.equal(store.queryVocab({ query: '偶数', page: 1, pageSize: 20 }).totalFiltered, 21)
  }))

test('daily new quota, rollover, boost, 7-day trend, streak, undo, and style samples work end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-fsrs-loop-'))
  try {
    let clock = new Date('2026-12-18T10:00:00Z') // 18:00+08 -> 2026-12-18
    const store = createStudyStore({ rootDir: dir, now: () => clock })

    // Defaults
    assert.equal(store.getSettings().daily_new_limit, 20)
    assert.equal(store.getSettings().fsrs_retention, 0.9)
    store.updateSettings({ daily_new_limit: 2, fsrs_retention: 0.85 })
    assert.equal(store.getSettings().daily_new_limit, 2)
    assert.equal(store.getSettings().fsrs_retention, 0.85)

    store.importWordPack('cet', [
      { word: 'w1', meaning: '一', mnemonic: 'w1 谐音“万一”记忆法' },
      { word: 'w2', meaning: '二', mnemonic: 'w2 对比 w1 字母顺延' },
      { word: 'w3', meaning: '三', mnemonic: 'w3 拼写末尾数字是三' },
      { word: 'w4', meaning: '四', mnemonic: 'w4 对应四季循环记法' },
    ])

    // Day 1: quota caps new cards to 2
    let q = store.getFlashcardQueue()
    assert.equal(q.dueReviewCount, 0)
    assert.equal(q.dueNewCount, 2)
    assert.equal(q.totalNewCount, 4)
    assert.equal(q.todayDone, false)
    assert.ok(q.intervals.again && q.intervals.hard && q.intervals.good && q.intervals.easy)

    store.reviewWord('w1', 'good')
    store.reviewWord('w2', 'easy')
    q = store.getFlashcardQueue()
    assert.equal(q.todayDone, true)
    assert.equal(q.progress.todayReviewed, 2)
    assert.equal(q.progress.todayNewLearned, 2)
    assert.equal(q.progress.streak, 1)
    assert.equal(q.progress.trend7d.length, 7)
    assert.equal(q.progress.trend7d[6], 2)

    // Undo restores card state & daily counter cleanly
    const undone = store.undoLastReview()
    assert.equal(undone.word.word, 'w2')
    q = store.getFlashcardQueue()
    assert.equal(q.todayDone, false)
    assert.equal(q.progress.todayReviewed, 1)
    assert.equal(q.progress.todayNewLearned, 1)
    assert.equal(q.progress.hasUndo, false)
    assert.equal(store.undoLastReview(), null)

    // Re-finish day 1, then boost +10 only for today
    store.reviewWord('w2', 'easy')
    assert.equal(store.getFlashcardQueue().todayDone, true)
    store.boostDailyNewQuota(10)
    q = store.getFlashcardQueue()
    assert.equal(q.todayDone, false)
    assert.equal(q.progress.effectiveNewLimit, 12)
    assert.equal(q.dueNewCount, 2)

    // Cross 04:00 rollover next day (safe in both UTC and UTC+8): extra quota resets, streak increments to 2
    clock = new Date('2026-12-19T10:00:00Z') // 10:00 UTC / 18:00+08 -> 2026-12-19
    q = store.getFlashcardQueue()
    assert.equal(q.progress.extraNewQuota, 0)
    assert.equal(q.progress.effectiveNewLimit, 2)
    assert.equal(q.progress.streak, 1)
    store.reviewWord('w3', 'again')
    const p2 = store.getVocabProgress()
    assert.equal(p2.streak, 2)
    assert.equal(p2.trend7d[5], 2)
    assert.equal(p2.trend7d[6], 1)
    assert.equal(p2.retentionPercent, 67) // 2 non-again out of 3 total

    // Style samples prioritize pinned style_sample, then user-authored hooks
    store.updateMnemonic('w1', 'w1 自写拆解画面：数字1像竖棍站最前', true, { source: 'user' })
    store.updateMnemonic('w2', 'w2 自写对比画面：二像天鹅戏水', true, { source: 'user' })
    store.updateMnemonic('w3', 'w3 收藏样本：三道杠稳稳记牢', true, { source: 'ai' })
    store.toggleStyleSample('w3', true)
    const samples = store.getStyleSamples(4, ['w4'])
    assert.equal(samples.length, 3)
    assert.equal(samples[0].word, 'w3') // pinned first
    assert.ok(samples.some((s) => s.word === 'w1'))
    assert.ok(samples.some((s) => s.word === 'w2'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adaptive MPC v3.1 offline pacing brakes on overload, restarts safely to 6, and undoes first-rev stats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-mpc-'))
  try {
    let clock = new Date('2026-12-18T10:00:00Z')
    const store = createStudyStore({ rootDir: dir, now: () => clock })
    assert.equal(store.getSettings().adaptive_pacing, true)
    assert.equal(store.getSettings().daily_budget_minutes, 15)

    // Seed 20 overdue review words + 10 brand new words to trigger emergency brake (overdue >= 15).
    const entries = []
    for (let i = 0; i < 10; i += 1) {
      entries.push({ word: `new${i}`, meaning: `新词${i}` })
    }
    store.importWordPack('cet', entries)
    for (let i = 0; i < 20; i += 1) {
      store.upsertWord({ word: `rev${i}`, meaning: `旧词${i}` })
    }
    const vocabState = JSON.parse(readFileSync(store.paths.vocab, 'utf8'))
    const pastDue = clock.getTime() - 2 * 86_400_000
    for (const w of vocabState.words) {
      if (w.word.startsWith('rev')) {
        w.srs = {
          state: 'review',
          stability: 4,
          difficulty: 5,
          reps: 2,
          lapses: 0,
          due_at: pastDue,
          last_review_at: pastDue - 4 * 86_400_000,
        }
        w.next_review_at = pastDue
        w.last_reviewed_at = new Date(pastDue - 4 * 86_400_000).toISOString()
        w.mastery = 2
      }
    }
    writeFileSync(store.paths.vocab, JSON.stringify(vocabState, null, 2))

    // Day 1: 20 overdue cards -> adaptive brakes new cards to 0 (emergency_brake).
    const pDay1 = store.getVocabProgress()
    assert.equal(pDay1.adaptivePlan.regime, 'emergency_brake')
    assert.equal(pDay1.todayBaseLimit, 0)
    assert.equal(pDay1.effectiveNewLimit, 0)
    assert.equal(store.getFlashcardQueue().dueNewCount, 0)

    // Review one review word with elapsedMs and verify undo restores first_rev_count cleanly.
    store.reviewWord('rev0', 'again', { elapsedMs: 14_000 })
    const statsAfter = JSON.parse(readFileSync(store.paths.vocabStats, 'utf8'))
    assert.equal(statsAfter.days['2026-12-18'].first_rev_count, 1)
    assert.equal(statsAfter.days['2026-12-18'].first_rev_again, 1)
    assert.equal(statsAfter.days['2026-12-18'].rev_timed_cards, 1)
    store.undoLastReview()
    const statsUndone = JSON.parse(readFileSync(store.paths.vocabStats, 'utf8'))
    assert.equal(statsUndone.days['2026-12-18'].first_rev_count, 0)
    assert.equal(statsUndone.days['2026-12-18'].first_rev_again, 0)
    assert.equal(statsUndone.days['2026-12-18'].rev_timed_cards, 0)

    // Clear all overdue cards smoothly (good) so tomorrow queue becomes light.
    for (let i = 0; i < 20; i += 1) {
      store.reviewWord(`rev${i}`, 'good', { elapsedMs: 9_000 })
    }
    // Advance to next study day -> previous day plan was 0, queue is now light -> safe restart to 6!
    clock = new Date('2026-12-19T10:00:00Z')
    const pDay2 = store.getVocabProgress()
    assert.equal(pDay2.adaptivePlan.previous_limit, 0)
    assert.equal(pDay2.adaptivePlan.recommended_limit, 6)
    assert.equal(pDay2.adaptivePlan.regime, 'recovery_floor')
    assert.equal(pDay2.todayBaseLimit, 6)
    assert.ok(pDay2.tomorrowPreview !== null)

    // Turning off adaptive pacing restores fixed daily_new_limit immediately.
    store.updateSettings({ adaptive_pacing: false, daily_new_limit: 15 })
    const pFixed = store.getVocabProgress()
    assert.equal(pFixed.adaptivePacing, false)
    assert.equal(pFixed.todayBaseLimit, 15)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('full backup/restore, expanded markdown summary, resetWordProgress, and decrementMistake work losslessly', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'dsh-go-study-bak1-'))
  const dir2 = mkdtempSync(join(tmpdir(), 'dsh-go-study-bak2-'))
  try {
    const s1 = createStudyStore({ rootDir: dir1 })
    s1.addRecord({ summary: '高数极限等价无穷小练习记录', subject_label: 'math', topic: '极限' })
    const m = s1.addOrBumpMistake({ title: '洛必达前提漏检', detail: '先确认 0/0 型', subject: 'math' }).mistake
    s1.addOrBumpMistake({ title: '洛必达前提漏检', detail: '先确认 0/0 型', subject: 'math' })
    s1.upsertWord({ word: 'abandon', phonetic: 'əˈbændən', meaning: '放弃', mnemonic: 'a+ban+don→放弃' })
    s1.reviewWord('abandon', 'again')
    s1.updateMnemonic('abandon', '谐音“阿班蹲”：蹲下不想跑了→放弃', true, { source: 'ai' })
    s1.saveDailyReview({
      contextText: '### 最近在学什么\n高数极限与核心单词。\n### 最常踩的错因\n洛必达前提漏检。',
      dailyText: '# 日报',
      processedRecordIds: [],
      dayKey: '2026-12-23',
    })

    const summary = s1.exportMarkdownSummary()
    assert.match(summary, /高数极限等价无穷小练习记录/)
    assert.match(summary, /洛必达前提漏检/)
    assert.match(summary, /abandon \/əˈbændən\//)
    assert.match(summary, /打卡连胜/)

    const backup = s1.exportFullBackup()
    assert.equal(backup.format, 'dsh-go-study-backup')

    // Restore into a fresh empty vault
    const s2 = createStudyStore({ rootDir: dir2 })
    const res = s2.importFullBackup(backup)
    assert.equal(res.records, 1)
    assert.equal(res.mistakes, 1)
    assert.equal(res.words, 1)
    assert.equal(res.restoredContext, true)
    assert.equal(s2.getLearnerContext().includes('洛必达前提漏检'), true)
    const restoredWord = s2.listVocab().words[0]
    assert.equal(restoredWord.phonetic, 'əˈbændən')
    assert.equal(restoredWord.mnemonic_rewrite_count, 1)
    assert.equal(restoredWord.rejected_mnemonics.length, 1)

    // Idempotent second restore produces zero duplicates
    const res2 = s2.importFullBackup(backup)
    assert.equal(res2.records, 0)
    assert.equal(res2.mistakes, 0)
    assert.equal(res2.words, 0)

    // resetWordProgress clears accidental lapses while preserving meaning/phonetic/mnemonic
    const reset = s2.resetWordProgress('abandon')
    assert.equal(reset.lapses, 0)
    assert.equal(reset.mastery, 0)
    assert.equal(reset.meaning, '放弃')
    assert.equal(reset.phonetic, 'əˈbændən')

    // decrementMistake reduces count first, then removes entry when count reaches 1
    const d1 = s2.decrementMistake(m.id)
    assert.equal(d1.deleted, false)
    assert.equal(d1.mistake.count, 1)
    const d2 = s2.decrementMistake(m.id)
    assert.equal(d2.deleted, true)
    assert.equal(s2.listMistakes({ status: 'all' }).length, 0)
  } finally {
    rmSync(dir1, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('handoff stays bounded, auto-backups self-heal corrupted JSON, and vocab queue prioritizes rescue & auto-clears flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-v06-'))
  try {
    const store = createStudyStore({ rootDir: dir })

    // 1. Handoff continuity slot stays bounded to 5 items and overwrites same topic
    for (let i = 1; i <= 7; i += 1) {
      store.saveHandoff({
        topic: `知识点${i}`,
        subject: '数学',
        stuck_at: `第${i}个卡点`,
        breakthrough: `第${i}个打通法`,
      })
    }
    assert.equal(store.listHandoffs(10).length, 5)
    store.saveHandoff({
      topic: '知识点7',
      subject: '数学',
      stuck_at: '新卡点',
      breakthrough: '更顺的打通法',
    })
    assert.equal(store.listHandoffs(10).length, 5)
    assert.equal(store.listHandoffs(1)[0].breakthrough, '更顺的打通法')

    // 2. Auto-backup snapshot & self-healing after corrupted mistakes.json
    store.addOrBumpMistake({ title: '分部积分正负号搞反', subject: '数学', check_cue: '先写uv再减积分' })
    const bakPath = store.writeAutoBackup()
    assert.ok(bakPath)
    writeFileSync(store.paths.mistakes, '{CORRUPTED_JSON', 'utf8')
    const healed = store.listMistakes({ status: 'active' })
    assert.equal(healed.length, 1)
    assert.equal(healed[0].title, '分部积分正负号搞反')

    // 3. Vocab queue: chat/manual new words precede pack new words; review 'good' auto-clears flag; clearAllFlags clears remaining
    store.importWordPack('cet4', [
      { word: 'packone', meaning: '词书词一', mnemonic: '助记一' },
      { word: 'packtwo', meaning: '词书词二', mnemonic: '助记二' },
    ])
    store.upsertWord({ word: 'chatword', meaning: '聊天生词', source: 'chat', flagged: true })
    store.upsertWord({ word: 'flagword', meaning: '红旗词', source: 'manual', flagged: true })
    const q = store.getFlashcardQueue()
    assert.equal(q.current.word === 'chatword' || q.current.word === 'flagword', true)
    store.reviewWord(q.current.word, 'good')
    const afterReview = store.listVocab({ limit: 20 }).words.find((w) => w.word === q.current.word)
    assert.equal(afterReview.flagged, false)
    assert.equal(store.clearAllFlags(), 1)
    assert.equal(store.getStats().flaggedWords, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
