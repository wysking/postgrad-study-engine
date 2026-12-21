import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createInitialSrs,
  formatInterval,
  previewIntervals,
  retrievability,
  scheduleReview,
} from '../lib/srs.mjs'

const NOW = Date.UTC(2026, 11, 21, 8, 0, 0)
const DAY_MS = 86_400_000

test('createInitialSrs initializes new cards and migrates legacy mastery records', () => {
  const fresh = createInitialSrs()
  assert.equal(fresh.state, 'new')
  assert.equal(fresh.stability, 0)
  assert.equal(fresh.reps, 0)
  assert.equal(fresh.lapses, 0)

  const lapsed = createInitialSrs({ mastery: 0, lapses: 2, next_review_at: NOW })
  assert.equal(lapsed.state, 'relearning')
  assert.equal(lapsed.lapses, 2)
  assert.ok(lapsed.difficulty > 5)

  const migrated = createInitialSrs({
    mastery: 3,
    lapses: 1,
    next_review_at: NOW + 7 * DAY_MS,
    last_reviewed_at: new Date(NOW - 2 * DAY_MS).toISOString(),
  })
  assert.equal(migrated.state, 'review')
  assert.equal(migrated.stability, 7)
  assert.equal(migrated.reps, 3)
  assert.equal(migrated.lapses, 1)
  assert.equal(migrated.due_at, NOW + 7 * DAY_MS)
})

test('scheduleReview follows new -> learning -> review -> relearning with monotonic intervals', () => {
  const init = createInitialSrs()

  const rAgain = scheduleReview(init, 'again', NOW)
  const rHard = scheduleReview(init, 'hard', NOW)
  const rGood = scheduleReview(init, 'good', NOW)
  const rEasy = scheduleReview(init, 'easy', NOW)

  assert.equal(rAgain.nextSrs.state, 'learning')
  assert.equal(rAgain.nextSrs.lapses, 1)
  assert.equal(rHard.nextSrs.state, 'learning')
  assert.equal(rGood.nextSrs.state, 'review')
  assert.equal(rEasy.nextSrs.state, 'review')

  assert.ok(rAgain.intervalMs < rHard.intervalMs)
  assert.ok(rHard.intervalMs <= rGood.intervalMs)
  assert.ok(rGood.intervalMs <= rEasy.intervalMs)

  // Review card transitions to relearning on lapse, extends on good/easy
  const revTime = NOW + Math.round(rGood.intervalMs)
  const afterGood = scheduleReview(rGood.nextSrs, 'good', revTime)
  const afterHard = scheduleReview(rGood.nextSrs, 'hard', revTime)
  const afterEasy = scheduleReview(rGood.nextSrs, 'easy', revTime)
  const afterAgain = scheduleReview(rGood.nextSrs, 'again', revTime)

  assert.equal(afterAgain.nextSrs.state, 'relearning')
  assert.equal(afterAgain.nextSrs.lapses, 1)
  assert.equal(afterGood.nextSrs.state, 'review')
  assert.ok(afterAgain.intervalMs < afterHard.intervalMs)
  assert.ok(afterHard.intervalMs <= afterGood.intervalMs)
  assert.ok(afterGood.intervalMs <= afterEasy.intervalMs)

  // Legacy aliases map cleanly
  assert.deepEqual(scheduleReview(init, 'know', NOW).nextSrs, rGood.nextSrs)
  assert.deepEqual(scheduleReview(init, 'forgot', NOW).nextSrs, rAgain.nextSrs)
})

test('retrievability stays within (0, 1] and decays over elapsed time', () => {
  const init = createInitialSrs()
  assert.equal(retrievability(init, NOW), 0)

  const reviewed = scheduleReview(init, 'good', NOW).nextSrs
  const r0 = retrievability(reviewed, NOW)
  const r1 = retrievability(reviewed, NOW + DAY_MS)
  const r10 = retrievability(reviewed, NOW + 10 * DAY_MS)

  assert.equal(r0, 1)
  assert.ok(r1 > 0 && r1 < 1)
  assert.ok(r10 > 0 && r10 < r1)
})

test('formatInterval and previewIntervals return readable localized labels', () => {
  assert.equal(formatInterval(10 * 60_000, 'zh-CN'), '10分钟')
  assert.equal(formatInterval(10 * 60_000, 'en-US'), '10m')
  assert.equal(formatInterval(12 * 3_600_000, 'zh-CN'), '12小时')
  assert.equal(formatInterval(12 * 3_600_000, 'en-US'), '12h')
  assert.equal(formatInterval(4 * DAY_MS, 'zh-CN'), '4天')
  assert.equal(formatInterval(90 * DAY_MS, 'zh-CN'), '3个月')
  assert.equal(formatInterval(90 * DAY_MS, 'en-US'), '3mo')

  const zhPrev = previewIntervals(createInitialSrs(), NOW, 'zh-CN')
  const enPrev = previewIntervals(createInitialSrs(), NOW, 'en-US')
  assert.match(zhPrev.again, /分钟/)
  assert.match(zhPrev.hard, /小时|天/)
  assert.match(zhPrev.good, /天/)
  assert.match(zhPrev.easy, /天/)
  assert.match(enPrev.again, /m$/)
  assert.match(enPrev.good, /d$/)
  assert.match(enPrev.easy, /d$/)
})

test('requestRetention tunes FSRS intervals across 0.85 / 0.90 / 0.95 presets', () => {
  const init = createInitialSrs()
  const base = scheduleReview(init, 'good', NOW, { requestRetention: 0.9 })
  const revTime = NOW + base.intervalMs

  // Higher target retention produces shorter or equal intervals on the same card state.
  const easyRet = scheduleReview(base.nextSrs, 'good', revTime, { requestRetention: 0.85 })
  const balRet = scheduleReview(base.nextSrs, 'good', revTime, { requestRetention: 0.9 })
  const sprintRet = scheduleReview(base.nextSrs, 'good', revTime, { requestRetention: 0.95 })
  assert.ok(easyRet.intervalDays >= balRet.intervalDays)
  assert.ok(balRet.intervalDays >= sprintRet.intervalDays)
  assert.ok(easyRet.intervalDays > sprintRet.intervalDays)

  const prevLow = previewIntervals(base.nextSrs, revTime, 'en-US', { requestRetention: 0.85 })
  const prevHigh = previewIntervals(base.nextSrs, revTime, 'en-US', { requestRetention: 0.95 })
  assert.notEqual(prevLow.easy, prevHigh.easy)
})
