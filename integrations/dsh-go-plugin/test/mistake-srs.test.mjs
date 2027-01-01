import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeBetaRisk,
  findSimilarMistake,
  fitHalfLife,
  isMistakeDueForRetest,
  markMistakeSelfFixed,
  mistakeRetrievabilityPct,
  normalizeMistakeEntry,
  recallPrediction,
  recordMistakeOutcome,
} from '../lib/mistake-srs.mjs'

const DAY_MS = 86_400_000

test('fitHalfLife matches learning-models-0.2 behavior (prior shrink, expansion, decay, ordered interval)', () => {
  // No samples -> shrinks to 3.0d prior
  const priorOnly = fitHalfLife([])
  assert.equal(priorOnly.status, 'prior_only')
  assert.equal(priorOnly.sample_count, 0)
  assert.ok(Math.abs(priorOnly.half_life_days - 3.0) < 0.05)
  assert.ok(priorOnly.model_interval_90_days[0] < priorOnly.half_life_days)
  assert.ok(priorOnly.model_interval_90_days[1] > priorOnly.half_life_days)

  // Repeated long-interval successes raise half-life
  const strong = fitHalfLife([
    { id: 'e1', elapsed_days: 7, recalled: 1 },
    { id: 'e2', elapsed_days: 14, recalled: 1 },
    { id: 'e3', elapsed_days: 28, recalled: 1 },
  ])
  assert.equal(strong.status, 'fitted_uncalibrated')
  assert.ok(strong.half_life_days > 10, `expected >10d, got ${strong.half_life_days}`)

  // Short-interval failures lower half-life
  const fragile = fitHalfLife([
    { id: 'f1', elapsed_days: 1, recalled: 0 },
    { id: 'f2', elapsed_days: 1.5, recalled: 0 },
    { id: 'f3', elapsed_days: 2, recalled: 0 },
  ])
  assert.ok(fragile.half_life_days < 2.0, `expected <2d, got ${fragile.half_life_days}`)

  // Duplicate event IDs are deduplicated safely
  const deduped = fitHalfLife([
    { id: 'dup-1', elapsed_days: 5, recalled: 1 },
    { id: 'dup-1', elapsed_days: 5, recalled: 1 },
  ])
  assert.equal(deduped.sample_count, 1)

  // Recall prediction invariant R(H, H) == 0.5
  assert.ok(Math.abs(recallPrediction(7, 7) - 0.5) < 1e-9)
  assert.ok(Math.abs(computeBetaRisk(0, 0) - 0.5) < 1e-9)
  assert.ok(computeBetaRisk(0, 3) > computeBetaRisk(3, 0))
})

test('markMistakeSelfFixed keeps item in consolidating queue and scales conservatively with count', () => {
  const t0 = Date.UTC(2027, 0, 1, 8, 0, 0)
  const mild = normalizeMistakeEntry({ title: '换元漏改积分上下限', count: 1, status: 'active' }, t0)
  const stubborn = normalizeMistakeEntry({ title: '条件概率分母写反', count: 4, relapse_count: 1, status: 'active' }, t0)

  const resMild = markMistakeSelfFixed(mild, [mild, stubborn], t0)
  const resStub = markMistakeSelfFixed(stubborn, [mild, stubborn], t0)

  assert.equal(mild.status, 'consolidating')
  assert.equal(stubborn.status, 'consolidating')
  assert.equal(mild.independent_correct, 0)
  assert.ok(resMild.intervalDays >= 0.5 && resMild.intervalDays <= 3.0)
  assert.ok(resStub.intervalDays >= 0.5 && resStub.intervalDays <= 1.5)
  assert.ok(resStub.intervalDays <= resMild.intervalDays)
  assert.equal(isMistakeDueForRetest(mild, t0), false)
  assert.equal(isMistakeDueForRetest(mild, mild.due_at + 1000), true)
  assert.ok(mistakeRetrievabilityPct(mild, t0 + DAY_MS) < 100)
})

test('recordMistakeOutcome enforces evidence gate for independent/assisted/fail transitions', () => {
  const t0 = Date.UTC(2027, 0, 1, 8, 0, 0)
  const item = normalizeMistakeEntry({ title: '忽略对数定义域', count: 1, status: 'active' }, t0)
  const pool = [item]

  // 1. Assisted pass (hinted) -> consolidating, next-day recheck, zero independent_correct credit
  const assisted = recordMistakeOutcome(item, 'assisted_pass', pool, t0)
  assert.equal(item.status, 'consolidating')
  assert.equal(item.assisted_count, 1)
  assert.equal(item.independent_correct, 0)
  assert.equal(assisted.intervalDays, 1)
  assert.equal(item.anchor_at, null)

  // 2. First independent pass (no prior anchor) -> sets anchor & extends interval >= 2d
  const pass1 = recordMistakeOutcome(item, 'independent_pass', pool, t0 + DAY_MS)
  assert.equal(item.independent_correct, 1)
  assert.equal(item.independent_streak, 1)
  assert.ok(pass1.intervalDays >= 2)
  assert.ok(item.anchor_at !== null)
  assert.equal(item.status, 'consolidating')

  // 3. Delayed independent pass after 7 days -> logs sample, expands half-life and interval
  const pass2 = recordMistakeOutcome(item, 'independent_pass', pool, t0 + 8 * DAY_MS)
  assert.equal(item.review_samples.length, 1)
  assert.equal(item.review_samples[0].recalled, 1)
  assert.ok(pass2.intervalDays >= 14)

  // 4. Additional delayed passes under learning-models-0.2 log-normal prior promote to stable
  // (3 delayed passes: MAP H≈13.1d still consolidating; 4th delayed pass: MAP H≈20.5d >= 14d -> stable)
  recordMistakeOutcome(item, 'independent_pass', pool, t0 + 28 * DAY_MS)
  recordMistakeOutcome(item, 'independent_pass', pool, t0 + 60 * DAY_MS)
  assert.equal(item.status, 'consolidating')
  recordMistakeOutcome(item, 'independent_pass', pool, t0 + 120 * DAY_MS)
  assert.equal(item.status, 'stable')

  // 5. Relapse/fail -> returns immediately to active, increments relapse_count, resets streak & anchor
  const prevHl = item.half_life_days
  const fail = recordMistakeOutcome(item, 'fail', pool, t0 + 125 * DAY_MS)
  assert.equal(fail.intervalDays, 0)
  assert.equal(item.status, 'active')
  assert.equal(item.relapse_count, 1)
  assert.equal(item.independent_streak, 0)
  assert.equal(item.anchor_at, null)
  assert.ok(item.half_life_days < prevHl)
})

test('findSimilarMistake clusters paraphrased same-root errors and supports ID match', () => {
  const existing = [
    normalizeMistakeEntry({ id: 'err-math1', title: '定积分换元后漏改上下限', subject: '数学', count: 2 }),
    normalizeMistakeEntry({ id: 'err-eng1', title: '定语从句关系代词误用', subject: '英语', count: 1 }),
  ]

  // Paraphrased Chinese mistake with same root
  const hit1 = findSimilarMistake(existing, { title: '换元积分总是忘记改上下限', subject: '数学' })
  assert.ok(hit1)
  assert.equal(hit1.id, 'err-math1')

  // Explicit matchedMistakeId takes highest priority
  const hit2 = findSimilarMistake(existing, { title: '完全不同的标题', matchedMistakeId: 'err-eng1' })
  assert.equal(hit2?.id, 'err-eng1')

  // Unrelated mistake does not falsely merge
  const miss = findSimilarMistake(existing, { title: '矩阵特征值符号抄反', subject: '数学' })
  assert.equal(miss, null)
})
