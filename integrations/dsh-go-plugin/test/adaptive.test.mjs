import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildLocalTelemetryFromStore,
  computeAdaptiveDecision,
  CONTROLLER_VERSION,
  DEFAULT_ADAPTIVE_CONFIG,
  estimateEffectiveStrain,
  fsrsRetrievability,
  impliedStabilityFromInterval,
} from '../lib/adaptive.mjs'

test('FSRS power-law and implied stability invariants hold across targets', () => {
  assert.ok(Math.abs(fsrsRetrievability(5.0, 5.0) - 0.90) < 1e-6)
  for (const rTarget of [0.85, 0.90]) {
    const sImp = impliedStabilityFromInterval(6.0, rTarget)
    assert.ok(Math.abs(fsrsRetrievability(6.0, sImp) - rTarget) < 1e-6)
    assert.ok(fsrsRetrievability(9.0, sImp) < rTarget)
  }
})

test('asymmetric EWMA attacks immediately on worsening days and breaks 3-day lockout on recovery', () => {
  // Worsening day with sufficient sample (today_n1 >= 15) attacks with zero lag.
  const worsen = estimateEffectiveStrain({
    win_n1: 80,
    win_a1: 8,
    win_h1: 4,
    today_n1: 20,
    today_a1: 10,
    today_h1: 2,
    p_star: 0.15,
    prior_n0: 10,
    hard_w: 0.15,
    w_today: 0.65,
  })
  assert.ok(worsen.p_today > worsen.p_win)
  assert.equal(worsen.p_eff, worsen.p_today)

  // Dec 20 recovery pattern: heavy debt in 3-day window, clean today (45 cards, 5 Again, 3 Hard).
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG }
  const dec20Tel = {
    latest_day: '2026-12-20',
    active_days_count: 3,
    desired_retention: 0.85,
    win_n1: 105,
    win_a1: 27,
    win_h1: 9,
    today_n1: 45,
    today_a1: 5,
    today_h1: 3,
    p_new_early: 0.30,
    avg_sec_per_review_card: 7.4,
    avg_sec_per_new_card: 36.0,
    tomorrow_due_reviews: 28,
    due_review_only: 28,
    overdue_unreviewed: 0,
    learning_now: 0,
    new_remaining: 2555,
    red_flagged: 0,
    current_limit: 0,
  }
  const dec = computeAdaptiveDecision(dec20Tel, cfg)
  assert.equal(dec.controller_version, CONTROLLER_VERSION)
  assert.equal(dec.recommended_limit, 6)
  assert.equal(dec.regime, 'recovery_floor')
  assert.ok(dec.effective_strain_rate < 0.20)
  assert.equal(dec.damping_alpha, 1.0)
  assert.equal(dec.overload_brake, false)
})

test('Dec 14 soft damping restarts gently (3..5) and Dec 16 avalanche brakes immediately to 0', () => {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG }
  const dec14Tel = {
    latest_day: '2026-12-14',
    active_days_count: 3,
    desired_retention: 0.85,
    win_n1: 90,
    win_a1: 27,
    win_h1: 6,
    today_n1: 40,
    today_a1: 12,
    today_h1: 4,
    p_new_early: 0.55,
    avg_sec_per_review_card: 13.6,
    avg_sec_per_new_card: 34.5,
    tomorrow_due_reviews: 32,
    due_review_only: 32,
    overdue_unreviewed: 0,
    learning_now: 0,
    new_remaining: 2561,
    red_flagged: 0,
    current_limit: 0,
  }
  const dec14 = computeAdaptiveDecision(dec14Tel, cfg)
  assert.equal(dec14.regime, 'slew_ramp')
  assert.ok(dec14.recommended_limit >= 3 && dec14.recommended_limit <= 5)
  assert.ok(dec14.damping_alpha > 0.35 && dec14.damping_alpha < 1.0)

  const dec16Tel = {
    latest_day: '2026-12-16',
    active_days_count: 3,
    desired_retention: 0.85,
    win_n1: 60,
    win_a1: 31,
    win_h1: 6,
    today_n1: 21,
    today_a1: 13,
    today_h1: 4,
    p_new_early: 0.60,
    avg_sec_per_review_card: 12.5,
    avg_sec_per_new_card: 27.2,
    tomorrow_due_reviews: 59,
    due_review_only: 59,
    overdue_unreviewed: 24,
    learning_now: 0,
    new_remaining: 2555,
    red_flagged: 1,
    current_limit: 12,
  }
  const dec16 = computeAdaptiveDecision(dec16Tel, cfg)
  assert.equal(dec16.regime, 'emergency_brake')
  assert.equal(dec16.recommended_limit, 0)
  assert.equal(dec16.damping_alpha, 0.0)
  assert.equal(dec16.overload_brake, true)
})

test('7-day wave lookahead caps cruise and recovery floors at floor(u_time)', () => {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG }
  const waveTel = {
    latest_day: '2026-12-21',
    active_days_count: 3,
    desired_retention: 0.85,
    win_n1: 60,
    win_a1: 6,
    win_h1: 2,
    today_n1: 20,
    today_a1: 2,
    today_h1: 1,
    p_new_early: 0.30,
    avg_sec_per_review_card: 16.0,
    avg_sec_per_new_card: 36.0,
    tomorrow_due_reviews: 8,
    due_review_only: 8,
    overdue_unreviewed: 0,
    learning_now: 0,
    new_remaining: 2555,
    red_flagged: 0,
    current_limit: 0,
    due_by_day: [8, 70, 70, 35, 20, 15, 10],
  }
  const decWave = computeAdaptiveDecision(waveTel, cfg)
  const flatTel = { ...waveTel, due_by_day: [8, 8, 8, 8, 8, 8, 8] }
  const decFlat = computeAdaptiveDecision(flatTel, cfg)

  const uTimeFloor = Math.floor(decWave.u_time)
  assert.ok(uTimeFloor < 4)
  assert.ok(decWave.recommended_limit <= uTimeFloor)
  assert.ok(decWave.recommended_limit < decFlat.recommended_limit)
})

test('buildLocalTelemetryFromStore builds today and tomorrow horizons accurately', () => {
  const dayMs = 86_400_000
  const baseNow = Date.UTC(2026, 11, 20, 10, 0, 0) // 18:00+08 -> 2026-12-20
  const words = [
    // Overdue review card (due 2 days ago)
    {
      id: 'w1',
      word: 'overdue1',
      flagged: false,
      last_reviewed_at: new Date(baseNow - 6 * dayMs).toISOString(),
      srs: { state: 'review', stability: 4, difficulty: 5, reps: 2, lapses: 0, due_at: baseNow - 2 * dayMs, last_review_at: baseNow - 6 * dayMs },
    },
    // Review card due tomorrow
    {
      id: 'w2',
      word: 'tomorrow1',
      flagged: true,
      last_reviewed_at: new Date(baseNow - 3 * dayMs).toISOString(),
      srs: { state: 'review', stability: 4, difficulty: 5, reps: 1, lapses: 0, due_at: baseNow + dayMs, last_review_at: baseNow - 3 * dayMs },
    },
    // Brand new card
    {
      id: 'w3',
      word: 'fresh1',
      flagged: false,
      srs: { state: 'new', stability: 0, difficulty: 5, reps: 0, lapses: 0, due_at: 0, last_review_at: 0 },
    },
  ]
  const dayBuckets = {
    '2026-12-19': {
      reviewed: 20,
      new_learned: 5,
      again_count: 2,
      hard_count: 1,
      first_rev_count: 15,
      first_rev_again: 2,
      first_rev_hard: 1,
      new_early_count: 1,
      rev_time_ms: 200_000,
      rev_timed_cards: 15,
      new_time_ms: 180_000,
      new_timed_cards: 5,
    },
    '2026-12-20': {
      reviewed: 18,
      new_learned: 4,
      again_count: 6,
      hard_count: 2,
      first_rev_count: 16,
      first_rev_again: 6,
      first_rev_hard: 2,
      new_early_count: 2,
      rev_time_ms: 240_000,
      rev_timed_cards: 16,
      new_time_ms: 160_000,
      new_timed_cards: 4,
    },
  }
  const telToday = buildLocalTelemetryFromStore({
    words,
    dayBuckets,
    todayKey: '2026-12-20',
    nowMs: baseNow,
    settings: { fsrs_retention: 0.85 },
    mode: 'today',
    tzOffsetMinutes: 480,
  })
  assert.equal(telToday.overdue_unreviewed, 1)
  assert.equal(telToday.new_remaining, 1)
  assert.equal(telToday.red_flagged, 1)
  assert.equal(telToday.active_days_count, 1) // strictly < 2026-12-20
  assert.equal(telToday.today_n1, 15)

  const telTomorrow = buildLocalTelemetryFromStore({
    words,
    dayBuckets,
    todayKey: '2026-12-20',
    nowMs: baseNow,
    settings: { fsrs_retention: 0.85 },
    mode: 'tomorrow',
    tzOffsetMinutes: 480,
  })
  assert.equal(telTomorrow.active_days_count, 2) // includes 2026-12-20
  assert.equal(telTomorrow.today_n1, 16)
  assert.equal(telTomorrow.tomorrow_due_reviews, 2) // overdue1 + tomorrow1
  assert.ok(telTomorrow.horizon_buckets.length >= 1)
})
