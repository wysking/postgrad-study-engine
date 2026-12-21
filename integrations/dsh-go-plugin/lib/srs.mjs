/**
 * Zero-dependency pure-JS FSRS v4.5 spaced-repetition scheduler.
 * Uses the published FSRS v4.5 default 17 weights and deterministic math
 * (no random fuzzing) so every review produces reproducible intervals.
 */

export const FSRS_DEFAULT_W = Object.freeze([
  0.4872, 1.4003, 3.7145, 13.8206,
  5.1618, 1.2298, 0.8975, 0.031,
  1.6474, 0.1367, 1.0461, 2.1072,
  0.0793, 0.3246, 1.587, 0.2272,
  2.8755,
])

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_INTERVAL_DAYS = 365
const DECAY = -0.5
const FACTOR = 19 / 81

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function roundDays(days) {
  return clamp(Math.round(days), 1, MAX_INTERVAL_DAYS)
}

function initDifficulty(ratingNum, w = FSRS_DEFAULT_W) {
  return clamp(w[4] - Math.exp(w[5] * (ratingNum - 1)) + 1, 1, 10)
}

function initStability(ratingNum, w = FSRS_DEFAULT_W) {
  return Math.max(0.1, w[ratingNum - 1])
}

function nextDifficulty(d, ratingNum, w = FSRS_DEFAULT_W) {
  const nextD = d - w[6] * (ratingNum - 3)
  return clamp(w[7] * initDifficulty(3, w) + (1 - w[7]) * nextD, 1, 10)
}

function nextRecallStability(d, s, r, ratingNum, w = FSRS_DEFAULT_W) {
  const hardPenalty = ratingNum === 2 ? w[15] : 1
  const easyBonus = ratingNum === 4 ? w[16] : 1
  const growth =
    Math.exp(w[8]) *
    (11 - d) *
    Math.pow(s, -w[9]) *
    (Math.exp((1 - r) * w[10]) - 1) *
    hardPenalty *
    easyBonus
  return Math.max(0.1, s * (1 + growth))
}

function nextForgetStability(d, s, r, w = FSRS_DEFAULT_W) {
  return Math.max(
    0.1,
    Math.min(
      s,
      w[11] *
        Math.pow(d, -w[12]) *
        (Math.pow(s + 1, w[13]) - 1) *
        Math.exp((1 - r) * w[14]),
    ),
  )
}

export function normalizeRating(rating) {
  const key = String(rating || '').trim().toLowerCase()
  if (key === 'again' || key === 'forgot' || key === '1') return { key: 'again', num: 1 }
  if (key === 'hard' || key === '2') return { key: 'hard', num: 2 }
  if (key === 'good' || key === 'know' || key === '3') return { key: 'good', num: 3 }
  if (key === 'easy' || key === '4') return { key: 'easy', num: 4 }
  return null
}

/** Migrate a legacy word record (mastery/lapses/next_review_at) cleanly into FSRS state. */
export function createInitialSrs(legacyWord = null) {
  if (legacyWord?.srs && typeof legacyWord.srs === 'object' && Number.isFinite(legacyWord.srs.stability)) {
    return {
      state: legacyWord.srs.state || 'new',
      stability: Math.max(0, Number(legacyWord.srs.stability) || 0),
      difficulty: clamp(Number(legacyWord.srs.difficulty) || 5, 1, 10),
      reps: Math.max(0, Math.floor(Number(legacyWord.srs.reps) || 0)),
      lapses: Math.max(0, Math.floor(Number(legacyWord.srs.lapses ?? legacyWord.lapses) || 0)),
      due_at: Number(legacyWord.srs.due_at ?? legacyWord.next_review_at) || 0,
      last_review_at: Number(legacyWord.srs.last_review_at) || 0,
    }
  }
  const mastery = Math.max(0, Math.floor(Number(legacyWord?.mastery) || 0))
  const lapses = Math.max(0, Math.floor(Number(legacyWord?.lapses) || 0))
  const dueAt = Number(legacyWord?.next_review_at) || 0
  const lastAt = legacyWord?.last_reviewed_at ? Date.parse(legacyWord.last_reviewed_at) || 0 : 0
  if (mastery > 0) {
    const seedDays = [1, 3, 7, 14, 30][Math.min(mastery - 1, 4)]
    return {
      state: 'review',
      stability: seedDays,
      difficulty: clamp(5 + lapses * 0.4, 1, 10),
      reps: mastery,
      lapses,
      due_at: dueAt,
      last_review_at: lastAt,
    }
  }
  return {
    state: lapses > 0 ? 'relearning' : 'new',
    stability: 0,
    difficulty: clamp(5 + lapses * 0.3, 1, 10),
    reps: 0,
    lapses,
    due_at: dueAt,
    last_review_at: lastAt,
  }
}

/** Retrievability R = (1 + FACTOR * t / S)^DECAY, bounded to [0, 1]. */
export function retrievability(srs, nowMs = Date.now()) {
  const s = Number(srs?.stability) || 0
  const last = Number(srs?.last_review_at) || 0
  if (s <= 0 || last <= 0) return 0
  const elapsedDays = Math.max(0, (nowMs - last) / DAY_MS)
  return clamp(Math.pow(1 + (FACTOR * elapsedDays) / s, DECAY), 0, 1)
}

export function formatInterval(intervalMs, locale = 'zh-CN') {
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  const ms = Math.max(MINUTE_MS, Number(intervalMs) || MINUTE_MS)
  if (ms < HOUR_MS) {
    const mins = Math.max(1, Math.round(ms / MINUTE_MS))
    return en ? `${mins}m` : `${mins}分钟`
  }
  if (ms < DAY_MS) {
    const hrs = Math.max(1, Math.round(ms / HOUR_MS))
    return en ? `${hrs}h` : `${hrs}小时`
  }
  const days = Math.max(1, Math.round(ms / DAY_MS))
  if (days >= 60) {
    const months = Math.round(days / 30)
    return en ? `${months}mo` : `${months}个月`
  }
  return en ? `${days}d` : `${days}天`
}

/** Schedule one review using FSRS v4.5 state transitions. */
export function scheduleReview(inputSrs, rating, nowMs = Date.now(), options = {}) {
  const norm = normalizeRating(rating)
  if (!norm) throw new Error(`不支持的复习评分：${rating}`)
  const w = options.weights || FSRS_DEFAULT_W
  const requestRetention = clamp(Number(options.requestRetention) || 0.9, 0.7, 0.98)
  const prev = createInitialSrs({ srs: inputSrs })
  const locale = options.locale || 'zh-CN'

  let state = prev.state
  let stability = prev.stability
  let difficulty = prev.difficulty
  let reps = prev.reps
  let lapses = prev.lapses
  let intervalMs

  if (prev.state === 'new' || prev.stability <= 0) {
    stability = initStability(norm.num, w)
    difficulty = initDifficulty(norm.num, w)
    if (norm.num === 1) {
      state = 'learning'
      lapses += 1
      intervalMs = 10 * MINUTE_MS
    } else if (norm.num === 2) {
      state = 'learning'
      intervalMs = 12 * HOUR_MS
    } else {
      state = 'review'
      reps += 1
      const days = roundDays(stability * (Math.pow(requestRetention, 1 / DECAY) - 1) / FACTOR)
      intervalMs = Math.max(DAY_MS, days * DAY_MS)
    }
  } else {
    const r = prev.last_review_at > 0 ? retrievability(prev, nowMs) : 0.9
    difficulty = nextDifficulty(prev.difficulty, norm.num, w)
    if (norm.num === 1) {
      state = 'relearning'
      lapses += 1
      stability = nextForgetStability(difficulty, prev.stability, r, w)
      intervalMs = 10 * MINUTE_MS
    } else {
      state = 'review'
      reps += 1
      stability = nextRecallStability(difficulty, prev.stability, r, norm.num, w)
      const rawDays = (stability / FACTOR) * (Math.pow(requestRetention, 1 / DECAY) - 1)
      let days = roundDays(rawDays)
      if (norm.num === 2) {
        days = Math.max(1, Math.min(days, Math.max(1, Math.round(prev.stability * 1.2))))
      } else if (norm.num === 3) {
        const minGood = prev.state === 'learning' || prev.state === 'relearning' ? 1 : Math.max(1, Math.round(prev.stability) + 1)
        days = Math.max(minGood, days)
      } else if (norm.num === 4) {
        days = Math.max(Math.round(prev.stability * 1.3) + 1, days)
      }
      days = clamp(days, 1, MAX_INTERVAL_DAYS)
      intervalMs = days * DAY_MS
    }
  }

  const nextSrs = {
    state,
    stability: Math.round(stability * 1000) / 1000,
    difficulty: Math.round(difficulty * 1000) / 1000,
    reps,
    lapses,
    due_at: nowMs + intervalMs,
    last_review_at: nowMs,
  }
  return {
    nextSrs,
    intervalMs,
    intervalDays: Math.round((intervalMs / DAY_MS) * 100) / 100,
    label: formatInterval(intervalMs, locale),
  }
}

export function previewIntervals(legacyWordOrSrs, nowMs = Date.now(), locale = 'zh-CN', options = {}) {
  const srs =
    legacyWordOrSrs && typeof legacyWordOrSrs === 'object' && 'word' in legacyWordOrSrs
      ? createInitialSrs(legacyWordOrSrs)
      : createInitialSrs({ srs: legacyWordOrSrs })
  const schedOpts = { locale }
  if (options && options.requestRetention !== undefined) {
    schedOpts.requestRetention = options.requestRetention
  }
  if (options && options.weights !== undefined) {
    schedOpts.weights = options.weights
  }
  return {
    again: scheduleReview(srs, 'again', nowMs, schedOpts).label,
    hard: scheduleReview(srs, 'hard', nowMs, schedOpts).label,
    good: scheduleReview(srs, 'good', nowMs, schedOpts).label,
    easy: scheduleReview(srs, 'easy', nowMs, schedOpts).label,
  }
}
