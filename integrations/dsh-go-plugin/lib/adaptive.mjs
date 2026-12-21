/**
 * Zero-dependency Balanced FSRS Renewal Model Predictive Controller (MPC v3.1).
 *
 * Parity with postgrad-codex-vault/.github/scripts/anki_adaptive.py and
 * integrations/ankiweb-sync/anki_adaptive.py:
 *   - FSRS power-law retrievability R(dt; S) = (1 + (19/81) * dt / max(0.25, S))^(-0.5)
 *   - Asymmetric EWMA Empirical Bayes state estimator (Again = 1.0, Hard = 0.15)
 *     that attacks immediately on worsening days (today_n1 >= 15 && p_today > p_win)
 *     while letting healthy recovery days release multi-day lockout debt smoothly.
 *   - 7-day forward Markov propagation of active cards + unit new-card impulse a[j].
 *   - Time-budget prefix-integral conservation + terminal day balance, continuous
 *     soft damping alpha in [0.35, 1.0], genuine-overload emergency brake to 0,
 *     cruise floor (4), and safe light-queue restart floor (6) with +3/day ramp.
 */

export const FSRS_FACTOR = 19.0 / 81.0
export const FSRS_DECAY = -0.5
export const PASS_GROWTH = 2.5
export const CONTROLLER_VERSION = 'fsrs-renewal-mpc-v3.1'

const DAY_MS = 86_400_000

export const DEFAULT_ADAPTIVE_CONFIG = Object.freeze({
  schema_version: '1.0',
  controller_version: CONTROLLER_VERSION,
  enabled: true,
  target_deck: '',
  daily_budget_minutes: 15.0,
  desired_retention: 0.85,
  mpc_horizon_days: 7,
  max_new_per_day: 15,
  min_cruise_new_per_day: 4,
  recovery_floor_new_per_day: 6,
  max_daily_increase: 3,
  rolling_active_days: 3,
  prior_strength: 10,
  hard_strain_weight: 0.15,
  today_ewma_weight: 0.65,
  soft_damp_start_strain: 0.20,
  soft_damp_end_strain: 0.35,
  soft_damp_min_factor: 0.35,
  emergency_strain_rate: 0.38,
  emergency_overdue_unreviewed: 15,
  emergency_review_budget_ratio: 0.85,
  default_sec_per_review_card: 16.0,
  default_sec_per_new_card: 36.0,
})

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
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

export function roundDecimal(value, digits = 1) {
  const factor = 10 ** digits
  return roundHalfEven(value * factor) / factor
}

export function clampRetention(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0.85
  return clamp(n, 0.70, 0.97)
}

/** Official FSRS-4.5/5 power-law forgetting curve: R(S; S) == 0.90. */
export function fsrsRetrievability(elapsedDays, stability) {
  const dt = Math.max(0.0, Number(elapsedDays) || 0.0)
  const s = Math.max(0.25, Number(stability) || 0.25)
  return (1.0 + FSRS_FACTOR * (dt / s)) ** FSRS_DECAY
}

/** Invert R(I; S) == R* so overdue cards follow physical FSRS decay slope. */
export function impliedStabilityFromInterval(ivlDays, desiredRetention) {
  const r = clampRetention(desiredRetention)
  const denom = (r ** -2.0) - 1.0
  const ivl = Math.max(1.0, Number(ivlDays) || 1.0)
  return Math.max(0.25, (ivl * FSRS_FACTOR) / Math.max(1e-6, denom))
}

/**
 * Asymmetric EWMA Empirical Bayes cognitive strain estimator.
 * Significant worsening days (today_n1 >= 15 && p_today > p_win) attack with
 * zero lag; healthy recovery days blend via EWMA so 3-day bad history does not lock out.
 */
export function estimateEffectiveStrain({
  win_n1 = 0,
  win_a1 = 0,
  win_h1 = 0,
  today_n1 = 0,
  today_a1 = 0,
  today_h1 = 0,
  p_star = 0.15,
  prior_n0 = 10.0,
  hard_w = 0.15,
  w_today = 0.65,
}) {
  const p_win = (win_a1 + hard_w * win_h1 + prior_n0 * p_star) / (win_n1 + prior_n0)
  let p_today = p_win
  let p_eff = p_win
  if (today_n1 > 0) {
    p_today = (today_a1 + hard_w * today_h1 + prior_n0 * p_star) / (today_n1 + prior_n0)
    if (p_today > p_win && today_n1 >= 15) {
      p_eff = p_today
    } else {
      p_eff = w_today * p_today + (1.0 - w_today) * p_win
    }
  }
  return { p_win, p_today, p_eff }
}

function synthesizeFallbackBuckets(telemetry, horizon, rStar) {
  const buckets = []
  const overdue = Math.max(0, Math.floor(Number(telemetry.overdue_unreviewed) || 0))
  const learningNow = Math.max(0, Math.floor(Number(telemetry.learning_now) || 0))

  if (learningNow > 0) {
    buckets.push({
      day: 0,
      next_pass_ivl: 3,
      r_base: fsrsRetrievability(1.0, 0.5),
      count: learningNow,
    })
  }
  if (overdue > 0) {
    const sOver = impliedStabilityFromInterval(2.0, rStar)
    buckets.push({
      day: 0,
      next_pass_ivl: 5,
      r_base: fsrsRetrievability(3.0, sOver),
      count: overdue,
    })
  }

  if (Array.isArray(telemetry.due_by_day)) {
    const limit = Math.min(horizon, telemetry.due_by_day.length)
    for (let k = 0; k < limit; k += 1) {
      const cnt = Math.max(0, Math.floor(Number(telemetry.due_by_day[k]) || 0))
      if (cnt > 0) {
        buckets.push({ day: k, next_pass_ivl: 6, r_base: rStar, count: cnt })
      }
    }
    return buckets
  }

  const dueOnlyTotal =
    telemetry.due_review_only !== undefined
      ? Math.max(0, Math.floor(Number(telemetry.due_review_only) || 0))
      : Math.max(0, Math.floor(Number(telemetry.tomorrow_due_reviews) || 0) - learningNow)
  const dueTomorrowNonOverdue = Math.max(0, dueOnlyTotal - overdue)
  for (let k = 0; k < horizon; k += 1) {
    const cnt = k === 0 ? dueTomorrowNonOverdue : roundHalfEven(dueTomorrowNonOverdue * (0.72 ** k))
    if (cnt > 0) {
      buckets.push({ day: k, next_pass_ivl: 6, r_base: rStar, count: cnt })
    }
  }
  return buckets
}

function addEchoMass(arr, day, ivl, count) {
  if (count <= 0) return
  const map = arr[day]
  map.set(ivl, (map.get(ivl) || 0) + count)
}

function formatRegimeLabel(regime, locale) {
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  const mapZh = {
    emergency_brake: '防雪崩急刹',
    recovery_floor: '安全复工',
    slew_ramp: '平滑爬坡',
    cap_bound: '上限满载',
    soft_damp: '软阻尼减速',
    time_bound: '时间预算',
  }
  const mapEn = {
    emergency_brake: 'Emergency brake',
    recovery_floor: 'Safe restart',
    slew_ramp: 'Smooth ramp',
    cap_bound: 'At cap',
    soft_damp: 'Soft damp',
    time_bound: 'Time budget',
  }
  return (en ? mapEn : mapZh)[regime] || regime
}

export function formatAdaptiveBadge(decision, locale = 'zh-CN') {
  return formatRegimeLabel(decision?.regime || 'time_bound', locale)
}

export function formatAdaptiveReason(decision, locale = 'zh-CN') {
  if (!decision) return ''
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  const t = decision.telemetry || {}
  const strainPct = roundDecimal((Number(decision.effective_strain_rate) || 0) * 100.0, 1)
  const alpha = decision.damping_alpha ?? 1.0
  const due = Math.floor(Number(t.tomorrow_due_reviews) || 0)
  const overdue = Math.floor(Number(t.overdue_unreviewed) || 0)
  const peakQ = decision.peak_expected_reviews ?? due
  const rec = decision.recommended_limit ?? 0
  const regime = decision.regime

  if (en) {
    if (regime === 'emergency_brake') {
      const extra = overdue > 0 ? `, ${overdue} overdue` : ''
      return `Heavy load (strain ${strainPct}%, ${due} due${extra}). Pause new words (0) to clear reviews first.`
    }
    if (regime === 'recovery_floor') {
      return `Queue cleared (${due} due, strain ${strainPct}%). Safe restart at ${rec} new words.`
    }
    if (regime === 'soft_damp') {
      return `Moderate strain ${strainPct}% (α=${alpha}, 7d peak ${peakQ}). Gently paced to ${rec} new words.`
    }
    if (regime === 'slew_ramp') {
      return `Steady (strain ${strainPct}%, 7d peak ${peakQ}). Smoothly ramping to ${rec} new words.`
    }
    if (regime === 'cap_bound') {
      return `Smooth (strain ${strainPct}%, ${due} due). Running at your cap of ${rec} new words.`
    }
    return `Time-balanced (strain ${strainPct}%, 7d peak ${peakQ}). Set to ${rec} new words.`
  }

  if (regime === 'emergency_brake') {
    const extra = overdue > 0 ? `、积压 ${overdue} 张` : ''
    return `负载偏高（失稳率 ${strainPct}%、待复习 ${due} 张${extra}），先暂停新词（设 0）专心清债`
  }
  if (regime === 'recovery_floor') {
    return `队列轻松且状态回稳（待复习 ${due} 张、失稳率 ${strainPct}%），安全复工 ${rec} 词`
  }
  if (regime === 'soft_damp') {
    return `中度波动（失稳率 ${strainPct}%、阻尼 α=${alpha}、7日预期峰 ${peakQ} 张），柔和降速至 ${rec} 词`
  }
  if (regime === 'slew_ramp') {
    return `状态平稳（失稳率 ${strainPct}%、7日预期峰 ${peakQ} 张），平滑爬坡至 ${rec} 词`
  }
  if (regime === 'cap_bound') {
    return `记忆稳定（失稳率 ${strainPct}%、待复习 ${due} 张），按你的上限 ${rec} 词满载推进`
  }
  return `7日时间预算均衡（失稳率 ${strainPct}%、预期峰 ${peakQ} 张），建议 ${rec} 词`
}

/** Solve the balanced H-day FSRS Renewal Time-MPC with soft damping & safe recovery. */
export function computeAdaptiveDecision(telemetry, rawConfig = {}) {
  const cfg = { ...DEFAULT_ADAPTIVE_CONFIG, ...(rawConfig || {}) }
  const horizon = Math.max(2, Math.floor(Number(cfg.mpc_horizon_days ?? 7)))
  const maxNew = Math.max(0, Math.floor(Number(cfg.max_new_per_day ?? 15)))
  const minCruiseNew = Math.max(0, Math.min(maxNew, Math.floor(Number(cfg.min_cruise_new_per_day ?? 4))))
  const recoveryFloor = Math.max(minCruiseNew, Math.min(maxNew, Math.floor(Number(cfg.recovery_floor_new_per_day ?? 6))))
  const maxInc = Math.max(1, Math.floor(Number(cfg.max_daily_increase ?? cfg.max_daily_step ?? 3)))
  const rawBudget = cfg.daily_budget_minutes ?? cfg.target_minutes_per_day ?? 15.0
  const budgetMin = Math.max(3.0, Number(rawBudget) || 15.0)
  const tSec = budgetMin * 60.0

  const rawR =
    telemetry.desired_retention !== undefined && telemetry.desired_retention !== null
      ? telemetry.desired_retention
      : cfg.desired_retention ?? 0.85
  const rStar = clampRetention(Number(rawR))
  const pStar = 1.0 - rStar
  const priorN0 = Math.max(1.0, Number(cfg.prior_strength ?? 10))
  const hardW = clamp(Number(cfg.hard_strain_weight ?? 0.15), 0.0, 1.0)
  const wToday = clamp(Number(cfg.today_ewma_weight ?? 0.65), 0.0, 1.0)

  // 1. Asymmetric EWMA Empirical Bayes cognitive state estimator
  let pEff
  if (telemetry.win_n1 !== undefined && telemetry.win_n1 !== null) {
    const est = estimateEffectiveStrain({
      win_n1: Math.max(0, Math.floor(Number(telemetry.win_n1) || 0)),
      win_a1: Math.max(0, Math.floor(Number(telemetry.win_a1) || 0)),
      win_h1: Math.max(0, Math.floor(Number(telemetry.win_h1) || 0)),
      today_n1: Math.max(0, Math.floor(Number(telemetry.today_n1) || 0)),
      today_a1: Math.max(0, Math.floor(Number(telemetry.today_a1) || 0)),
      today_h1: Math.max(0, Math.floor(Number(telemetry.today_h1) || 0)),
      p_star: pStar,
      prior_n0: priorN0,
      hard_w: hardW,
      w_today: wToday,
    })
    pEff = est.p_eff
  } else if (telemetry.effective_strain_rate !== undefined && telemetry.effective_strain_rate !== null) {
    pEff = Number(telemetry.effective_strain_rate)
  } else {
    const latL = Number(telemetry.latest_first_rev_lapse_rate ?? telemetry.latest_again_rate ?? pStar)
    const rolL = Number(telemetry.rolling_first_rev_lapse_rate ?? telemetry.rolling_again_rate ?? pStar)
    const rolH = Number(telemetry.rolling_hard_rate ?? 0.0)
    pEff = Math.max(latL, rolL) + hardW * rolH
  }
  pEff = clamp(Number.isFinite(pEff) ? pEff : pStar, 0.01, 0.95)

  const rEff = clamp(1.0 - pEff, 0.05, 0.995)
  const kappa = clamp(Math.log(rEff) / Math.log(rStar), 0.5, 4.0)

  const tauRev = clamp(
    Number(telemetry.avg_sec_per_review_card ?? cfg.default_sec_per_review_card ?? 16.0),
    6.0,
    60.0,
  )
  const tauNew = clamp(
    Number(telemetry.avg_sec_per_new_card ?? cfg.default_sec_per_new_card ?? 36.0),
    12.0,
    120.0,
  )
  const pNewEarly = clamp(Number(telemetry.p_new_early ?? 0.35), 0.05, 0.95)

  // 2. Card-level H-day forward FSRS Markov propagation of existing cards
  const buckets = Array.isArray(telemetry.horizon_buckets)
    ? telemetry.horizon_buckets
    : synthesizeFallbackBuckets(telemetry, horizon, rStar)

  const directCount = new Array(horizon).fill(0.0)
  const schedLapses = new Array(horizon).fill(0.0)
  const echoMass = Array.from({ length: horizon + 10 }, () => new Map())

  for (const b of buckets) {
    const k = Math.floor(Number(b?.day ?? 0))
    if (k < 0 || k >= horizon) continue
    const cnt = Number(b?.count ?? 0)
    if (cnt <= 0) continue
    const rBase = clamp(Number(b?.r_base ?? rStar), 0.05, 0.999)
    const nxt = Math.max(2, Math.floor(Number(b?.next_pass_ivl ?? 3)))
    const qI = 1.0 - (rBase ** kappa)
    directCount[k] += cnt
    schedLapses[k] += cnt * qI
    addEchoMass(echoMass, k + 1, 1, cnt * qI)
    if (k + nxt < horizon) {
      addEchoMass(echoMass, k + nxt, nxt, cnt * (1.0 - qI))
    }
  }

  const qExist = new Array(horizon).fill(0.0)
  const lExist = new Array(horizon).fill(0.0)
  for (let k = 0; k < horizon; k += 1) {
    let eTot = 0.0
    for (const cnt of echoMass[k].values()) eTot += cnt
    qExist[k] = directCount[k] + eTot
    lExist[k] = schedLapses[k] + eTot * pEff
    for (const [ivlE, cnt] of echoMass[k].entries()) {
      const lC = cnt * pEff
      const pC = cnt - lC
      addEchoMass(echoMass, k + 1, 1, lC)
      const nxt = Math.max(2, roundHalfEven(ivlE * PASS_GROWTH))
      if (k + nxt < horizon) {
        addEchoMass(echoMass, k + nxt, nxt, pC)
      }
    }
  }

  // 3. Unit impulse response a[j] of 1 new card learned on day 0
  const newMass = Array.from({ length: horizon + 10 }, () => new Map())
  newMass[1].set(1, pNewEarly)
  newMass[3].set(3, 1.0 - pNewEarly)
  const aImp = new Array(horizon).fill(0.0)
  for (let j = 1; j < horizon; j += 1) {
    let sumJ = 0.0
    for (const cnt of newMass[j].values()) sumJ += cnt
    aImp[j] = sumJ
    for (const [ivlN, cnt] of newMass[j].entries()) {
      const lC = cnt * pEff
      const pC = cnt - lC
      addEchoMass(newMass, j + 1, 1, lC)
      const nxt = Math.max(2, roundHalfEven(ivlN * PASS_GROWTH))
      if (j + nxt < horizon) {
        addEchoMass(newMass, j + nxt, nxt, pC)
      }
    }
  }

  // 4. Solve time-budget Prefix-Integral MPC + terminal day H-1 balance
  const lBudget = pStar * (tSec / tauRev)
  let uTime = maxNew
  let sumQTime = 0.0
  let sumUTime = 0.0
  let cumA = 0.0

  for (let m = 1; m <= horizon; m += 1) {
    const k = m - 1
    if (k > 0) cumA += aImp[k]
    sumQTime += qExist[k] * tauRev
    sumUTime += tauNew + cumA * tauRev

    const freeTimeM = m * tSec - sumQTime
    uTime = Math.min(uTime, Math.max(0.0, freeTimeM / Math.max(1e-9, sumUTime)))
  }

  const freeLastTime = tSec - qExist[horizon - 1] * tauRev
  uTime = Math.min(uTime, Math.max(0.0, freeLastTime / Math.max(1e-9, tauNew + cumA * tauRev)))

  // 5. Emergency brake + continuous soft damping + cruise & light-queue recovery floors
  const tomorrowDue = Number(telemetry.tomorrow_due_reviews ?? qExist[0])
  const estReviewMin = (tomorrowDue * tauRev) / 60.0
  const overdue = Math.max(0, Math.floor(Number(telemetry.overdue_unreviewed) || 0))

  const sLo = Number(cfg.soft_damp_start_strain ?? 0.20)
  const sHi = Math.max(sLo + 1e-6, Number(cfg.soft_damp_end_strain ?? 0.35))
  const aMin = clamp(Number(cfg.soft_damp_min_factor ?? 0.35), 0.05, 1.0)
  const emergStrain = Number(cfg.emergency_strain_rate ?? 0.38)
  const emergOverdue = Math.max(1, Math.floor(Number(cfg.emergency_overdue_unreviewed ?? 15)))
  const emergRevRatio = Number(cfg.emergency_review_budget_ratio ?? 0.85)

  const isEmergency =
    overdue >= emergOverdue ||
    pEff >= emergStrain ||
    estReviewMin >= budgetMin * emergRevRatio

  let dampingAlpha
  let rawTarget
  let boundedTarget
  if (isEmergency) {
    dampingAlpha = 0.0
    rawTarget = 0.0
    boundedTarget = 0
  } else {
    let strainAlpha
    if (pEff <= sLo) {
      strainAlpha = 1.0
    } else if (pEff >= sHi) {
      strainAlpha = aMin
    } else {
      strainAlpha = 1.0 - ((1.0 - aMin) * (pEff - sLo)) / (sHi - sLo)
    }

    if (overdue > 0) {
      const overdueAlpha = Math.max(aMin, 1.0 - overdue / emergOverdue)
      dampingAlpha = Math.min(strainAlpha, overdueAlpha)
    } else {
      dampingAlpha = strainAlpha
    }

    rawTarget = uTime * dampingAlpha
    const uTimeInt = Math.max(0, Math.floor(uTime))
    boundedTarget = clamp(Math.floor(rawTarget), 0, maxNew)
    if (overdue === 0 && estReviewMin <= budgetMin * 0.70 && uTimeInt >= 1) {
      const cruiseFloor = Math.min(minCruiseNew, uTimeInt)
      boundedTarget = Math.max(cruiseFloor, boundedTarget)
    }
  }

  const currentLimit =
    telemetry.current_limit === null || telemetry.current_limit === undefined
      ? null
      : Math.floor(Number(telemetry.current_limit))
  let slewCapped = false
  let recoveryBoosted = false
  let recommended
  if (currentLimit !== null) {
    const cur = currentLimit
    if (boundedTarget <= cur) {
      recommended = clamp(boundedTarget, 0, maxNew)
    } else {
      const lightRecoveryOk =
        !isEmergency &&
        cur < recoveryFloor &&
        overdue === 0 &&
        estReviewMin <= budgetMin * 0.50 &&
        pEff < 0.25
      const allowedUp = lightRecoveryOk ? Math.max(cur + maxInc, recoveryFloor) : cur + maxInc
      recommended = Math.min(maxNew, boundedTarget, allowedUp)
      if (lightRecoveryOk && recommended > cur + maxInc) {
        recoveryBoosted = true
      }
      if (boundedTarget > allowedUp) {
        slewCapped = true
      }
    }
  } else {
    recommended = boundedTarget
  }

  const peakQ = qExist.length ? Math.max(...qExist) : 0.0
  const peakL = lExist.length ? Math.max(...lExist) : 0.0

  let regime
  if (isEmergency) {
    regime = 'emergency_brake'
  } else if (recoveryBoosted) {
    regime = 'recovery_floor'
  } else if (slewCapped) {
    regime = 'slew_ramp'
  } else if (boundedTarget >= maxNew && rawTarget >= maxNew) {
    regime = 'cap_bound'
  } else if (dampingAlpha < 0.999) {
    regime = 'soft_damp'
  } else {
    regime = 'time_bound'
  }

  const latestL = Number(telemetry.latest_first_rev_lapse_rate ?? pEff)
  const rollingL = Number(telemetry.rolling_first_rev_lapse_rate ?? pEff)
  const effLapse = (telemetry.today_n1 ?? 1) > 0 ? Math.max(latestL, rollingL) : rollingL

  const decision = {
    controller_version: String(cfg.controller_version || CONTROLLER_VERSION),
    target_deck: String(cfg.target_deck || ''),
    previous_limit: currentLimit,
    recommended_limit: recommended,
    raw_target: roundDecimal(rawTarget, 2),
    bounded_target: boundedTarget,
    u_time: roundDecimal(uTime, 2),
    u_retention: roundDecimal(rawTarget, 2),
    damping_alpha: roundDecimal(dampingAlpha, 2),
    regime,
    horizon_days: horizon,
    desired_retention: roundDecimal(rStar, 4),
    effective_strain_rate: roundDecimal(pEff, 4),
    eff_lapse_rate: roundDecimal(effLapse, 4),
    eff_again_rate: roundDecimal(pEff, 4),
    kappa: roundDecimal(kappa, 2),
    lapse_budget: roundDecimal(lBudget, 1),
    peak_expected_reviews: roundDecimal(peakQ, 1),
    peak_expected_lapses: roundDecimal(peakL, 1),
    est_review_minutes: roundDecimal(estReviewMin, 1),
    free_minutes: roundDecimal(Math.max(0.0, budgetMin - estReviewMin), 1),
    overload_brake: isEmergency,
    changed: currentLimit === null || currentLimit !== recommended,
    telemetry,
  }
  decision.reason = formatAdaptiveReason(decision, 'zh-CN')
  decision.reason_en = formatAdaptiveReason(decision, 'en-US')
  return decision
}

function isBrandNewLocalWord(word) {
  const srs = word?.srs
  const state = srs?.state || 'new'
  const reps = Number(srs?.reps ?? word?.mastery) || 0
  const lapses = Number(srs?.lapses ?? word?.lapses) || 0
  return state === 'new' && reps === 0 && lapses === 0 && !word?.last_reviewed_at
}

function dayEndMsForOffset(dayStartMs, dayOffset) {
  return dayStartMs + (dayOffset + 1) * DAY_MS
}

function startMsFromDayKey(dayKey, tzOffsetMinutes = null) {
  const [y, m, d] = String(dayKey).split('-').map(Number)
  const offset = tzOffsetMinutes === null ? -new Date().getTimezoneOffset() : tzOffsetMinutes
  return Date.UTC(y, m - 1, d, 4, 0, 0) - offset * 60_000
}

/**
 * Build MPC v3.1 telemetry purely from local dsh-go-study vault state.
 *   - mode === 'today': uses days strictly < todayKey as history, and today's window as Day 0.
 *   - mode === 'tomorrow': uses days <= todayKey as history, and tomorrow's window as Day 0.
 */
export function buildLocalTelemetryFromStore({
  words = [],
  dayBuckets = {},
  todayKey,
  nowMs = Date.now(),
  settings = {},
  currentLimit = null,
  mode = 'today',
  tzOffsetMinutes = null,
}) {
  const horizon = Math.max(2, Math.floor(Number(DEFAULT_ADAPTIVE_CONFIG.mpc_horizon_days)))
  const rollingDays = Math.max(1, Math.floor(Number(DEFAULT_ADAPTIVE_CONFIG.rolling_active_days)))
  const rStar = clampRetention(Number(settings.fsrs_retention ?? DEFAULT_ADAPTIVE_CONFIG.desired_retention))
  const pStar = 1.0 - rStar
  const priorN0 = Number(DEFAULT_ADAPTIVE_CONFIG.prior_strength)
  const hardW = Number(DEFAULT_ADAPTIVE_CONFIG.hard_strain_weight)
  const wToday = Number(DEFAULT_ADAPTIVE_CONFIG.today_ewma_weight)
  const isTomorrow = mode === 'tomorrow'

  const todayStartMs = startMsFromDayKey(todayKey, tzOffsetMinutes)
  const refStartMs = isTomorrow ? todayStartMs + DAY_MS : todayStartMs
  const refEndMs = dayEndMsForOffset(refStartMs, 0)
  const overdueCutoffMs = isTomorrow ? Math.max(nowMs, todayStartMs + DAY_MS) : todayStartMs

  let dueTomorrow = 0
  let overdueUnreviewed = 0
  let learningNow = 0
  let newRemaining = 0
  let redFlagged = 0
  const bucketMap = new Map()

  for (const w of words) {
    if (!w) continue
    if (w.flagged) redFlagged += 1
    if (isBrandNewLocalWord(w)) {
      newRemaining += 1
      continue
    }
    const srs = w.srs || {}
    const state = srs.state || 'review'
    const dueAt = Number(srs.due_at ?? w.next_review_at) || 0
    const sVal = Number(srs.stability) || 0
    const lastAt = Number(srs.last_review_at) || 0

    if (state === 'learning' || state === 'relearning') {
      if (!dueAt || dueAt <= refEndMs) {
        learningNow += 1
        const sEff = Math.max(0.5, sVal > 0 ? sVal : 0.5)
        const rBase = roundDecimal(fsrsRetrievability(1.0, sEff), 4)
        const key = `0|3|${rBase}`
        bucketMap.set(key, (bucketMap.get(key) || 0) + 1)
      }
      continue
    }

    if (dueAt > 0 && dueAt < overdueCutoffMs) {
      overdueUnreviewed += 1
    }
    if (!dueAt || dueAt < refEndMs) {
      dueTomorrow += 1
    }

    let k = 0
    let overdueDays = 0
    if (dueAt > refEndMs) {
      k = Math.floor((dueAt - refEndMs) / DAY_MS) + 1
    } else if (dueAt > 0 && dueAt < overdueCutoffMs) {
      overdueDays = Math.max(0, (overdueCutoffMs - dueAt) / DAY_MS)
    }

    if (k < horizon) {
      const sEff = sVal > 0 ? Math.max(0.25, sVal) : impliedStabilityFromInterval(2.0, rStar)
      let elapsedDays
      if (lastAt > 0) {
        const evalTime = dueAt > refEndMs ? dueAt : refEndMs
        elapsedDays = Math.max(0.5, (evalTime - lastAt) / DAY_MS)
      } else {
        elapsedDays = Math.max(1.0, sEff) + overdueDays
      }
      const rBase = roundDecimal(fsrsRetrievability(elapsedDays, sEff), 4)
      const ivlEff = Math.max(1.0, sEff * (((rStar ** -2.0) - 1.0) / FSRS_FACTOR))
      const nxt = Math.max(2, roundHalfEven(ivlEff * PASS_GROWTH))
      const key = `${k}|${nxt}|${rBase}`
      bucketMap.set(key, (bucketMap.get(key) || 0) + 1)
    }
  }

  const allDays = Object.keys(dayBuckets || {})
    .filter((d) => (isTomorrow ? d <= todayKey : d < todayKey))
    .filter((d) => (Number(dayBuckets[d]?.reviewed) || 0) > 0)
    .sort()
  const activeDays = allDays.slice(-rollingDays)
  const latestDay = activeDays.length ? activeDays[activeDays.length - 1] : todayKey
  const latestBucket = activeDays.length ? dayBuckets[activeDays[activeDays.length - 1]] : null

  let winN1 = 0
  let winA1 = 0
  let winH1 = 0
  let winNew = 0
  let winNewEarly = 0
  let winRevTimeS = 0
  let winRevTimed = 0
  let winNewTimeS = 0
  let winNewTimed = 0
  let totalReviewed = 0
  let totalAgain = 0
  let totalHard = 0

  for (const d of activeDays) {
    const b = dayBuckets[d] || {}
    winN1 += Number(b.first_rev_count) || 0
    winA1 += Number(b.first_rev_again) || 0
    winH1 += Number(b.first_rev_hard) || 0
    winNew += Number(b.new_learned) || 0
    winNewEarly += Number(b.new_early_count) || 0
    winRevTimeS += (Number(b.rev_time_ms) || 0) / 1000.0
    winRevTimed += Number(b.rev_timed_cards) || 0
    winNewTimeS += (Number(b.new_time_ms) || 0) / 1000.0
    winNewTimed += Number(b.new_timed_cards) || 0
    totalReviewed += Number(b.reviewed) || 0
    totalAgain += Number(b.again_count) || 0
    totalHard += Number(b.hard_count) || 0
  }

  const defaultRevS = Number(DEFAULT_ADAPTIVE_CONFIG.default_sec_per_review_card)
  const defaultNewS = Number(DEFAULT_ADAPTIVE_CONFIG.default_sec_per_new_card)

  const tauRevWin = (winRevTimeS + 5.0 * defaultRevS) / (winRevTimed + 5.0)
  let tauRev = tauRevWin
  if (latestBucket && (Number(latestBucket.rev_timed_cards) || 0) > 0) {
    const latRevS = (Number(latestBucket.rev_time_ms) || 0) / 1000.0
    const latRevCnt = Number(latestBucket.rev_timed_cards) || 0
    const tauRevLat = (latRevS + 5.0 * defaultRevS) / (latRevCnt + 5.0)
    tauRev = tauRevLat > tauRevWin ? 0.65 * tauRevLat + 0.35 * tauRevWin : tauRevWin
  }
  tauRev = clamp(tauRev, 6.0, 60.0)

  const tauNewWin = (winNewTimeS + 3.0 * defaultNewS) / (winNewTimed + 3.0)
  let tauNew = tauNewWin
  if (latestBucket && (Number(latestBucket.new_timed_cards) || 0) > 0) {
    const latNewS = (Number(latestBucket.new_time_ms) || 0) / 1000.0
    const latNewCnt = Number(latestBucket.new_timed_cards) || 0
    const tauNewLat = (latNewS + 3.0 * defaultNewS) / (latNewCnt + 3.0)
    tauNew = tauNewLat > tauNewWin ? 0.65 * tauNewLat + 0.35 * tauNewWin : tauNewWin
  }
  tauNew = clamp(tauNew, 12.0, 120.0)

  const pNewWin = (winNewEarly + 4.0 * 0.35) / (winNew + 4.0)
  let pNewEarly = pNewWin
  if (latestBucket && (Number(latestBucket.new_learned) || 0) > 0) {
    const pNewLat = ((Number(latestBucket.new_early_count) || 0) + 4.0 * 0.35) / ((Number(latestBucket.new_learned) || 0) + 4.0)
    pNewEarly = Math.max(pNewLat, pNewWin)
  }
  pNewEarly = clamp(pNewEarly, 0.05, 0.95)

  const todayN1 = latestBucket ? Number(latestBucket.first_rev_count) || 0 : 0
  const todayA1 = latestBucket ? Number(latestBucket.first_rev_again) || 0 : 0
  const todayH1 = latestBucket ? Number(latestBucket.first_rev_hard) || 0 : 0

  const rollingAgainRate = totalReviewed > 0 ? totalAgain / totalReviewed : 0.0
  const rollingHardRate = totalReviewed > 0 ? totalHard / totalReviewed : 0.0
  const rollingFirstRevLapse = winN1 > 0 ? winA1 / winN1 : pStar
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

  const horizonBuckets = Array.from(bucketMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => {
      const [dayStr, nxtStr, rStr] = key.split('|')
      return {
        day: Number(dayStr),
        next_pass_ivl: Number(nxtStr),
        r_base: Number(rStr),
        count,
      }
    })

  return {
    latest_day: latestDay,
    active_days_count: activeDays.length,
    desired_retention: roundDecimal(rStar, 4),
    latest_clicks: latestBucket ? Number(latestBucket.reviewed) || 0 : 0,
    latest_minutes: latestBucket
      ? roundDecimal(((Number(latestBucket.rev_time_ms) || 0) + (Number(latestBucket.new_time_ms) || 0)) / 60_000.0, 1)
      : 0.0,
    latest_again_rate:
      latestBucket && (Number(latestBucket.reviewed) || 0) > 0
        ? roundDecimal((Number(latestBucket.again_count) || 0) / Number(latestBucket.reviewed), 4)
        : roundDecimal(rollingAgainRate, 4),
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
    current_limit: currentLimit,
    horizon_buckets: horizonBuckets,
  }
}
