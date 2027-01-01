/**
 * 错因遗忘曲线拟合、证据门禁与语义归并引擎（纯 JS 零依赖）。
 *
 * 严格对齐主仓库：
 * - scripts/learning_models.py（learning-models-0.2）：
 *   181 点有界对数半衰期网格 MAP 拟合 + 非均匀网格宽度后验积分 + Beta(1,1) 技能风险
 * - scripts/reducer.py & docs/ERROR_CLOSURE_PROTOCOL.md：
 *   区分「无提示独立做对 / 看提示通过 / 答错复发」，点「已改掉」转入巩固队列绝不消失。
 */
import { randomUUID } from 'node:crypto'
import { formatInterval } from './srs.mjs'

export const MISTAKE_MODEL_VERSION = 'learning-models-0.2'
export const MISTAKE_MODEL_POLICY = Object.freeze({
  prior_half_life_days: 3.0,
  log_prior_sigma: Math.LN2,
  minimum_half_life_days: 0.125,
  maximum_half_life_days: 365.0,
  grid_points: 181,
  minimum_elapsed_days: 1.0,
})

const DAY_MS = 86_400_000
const MAX_EPISODES = 5
const MAX_REVIEW_SAMPLES = 40

const STOPWORD_PATTERNS = [
  /总是|老是|经常性|经常|容易|忘记|忘了|又忘|老忘|搞错|写错|算错|做错|这道题|这题|题目|每次|老爱|一做就错|反复|老毛病|不太会|不会/g,
]

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100
}

function round4(value) {
  return Math.round(Number(value) * 10_000) / 10_000
}

/** 指数遗忘曲线：R(t, H) = exp(-ln(2) * t / H)，返回 [0, 1]。 */
export function recallPrediction(days, halfLife) {
  const t = Number(days)
  const h = Number(halfLife)
  if (!Number.isFinite(t) || t < 0 || !Number.isFinite(h) || h <= 0) {
    throw new RangeError('elapsed days must be finite/nonnegative and half-life finite/positive')
  }
  return clamp(Math.exp((-Math.LN2 * t) / h), 0, 1)
}

/**
 * 181 点有界对数半衰期网格 MAP 拟合（含非均匀网格宽度后验积分）。
 * 与 scripts/learning_models.py:fit_half_life 数值同构。
 */
export function fitHalfLife(samples = [], options = {}) {
  const p = MISTAKE_MODEL_POLICY
  const minH = Number(options.minimumHalfLifeDays ?? p.minimum_half_life_days)
  const maxH = Number(options.maximumHalfLifeDays ?? p.maximum_half_life_days)
  const priorH = clamp(Number(options.priorHalfLifeDays ?? p.prior_half_life_days) || p.prior_half_life_days, minH, maxH)
  const sigma = Math.max(1e-6, Number(options.logPriorSigma ?? p.log_prior_sigma) || p.log_prior_sigma)
  const gridPoints = Math.max(3, Math.floor(Number(options.gridPoints ?? p.grid_points) || p.grid_points))

  const seenIds = new Set()
  const validSamples = []
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (!s || typeof s !== 'object') continue
      const sid = typeof s.id === 'string' && s.id.trim()
        ? s.id.trim()
        : typeof s.event_id === 'string' && s.event_id.trim()
          ? s.event_id.trim()
          : ''
      if (sid && seenIds.has(sid)) continue
      const elapsed = Number(s.elapsed_days)
      const recalled = s.recalled
      if (
        !Number.isFinite(elapsed) ||
        elapsed < p.minimum_elapsed_days ||
        (recalled !== 0 && recalled !== 1)
      ) {
        continue
      }
      if (sid) seenIds.add(sid)
      validSamples.push({ id: sid || `s-${validSamples.length}`, elapsed_days: elapsed, recalled })
    }
  }

  const low = Math.log(minH)
  const high = Math.log(maxH)
  const logPrior = Math.log(priorH)
  const rawLogs = []
  for (let i = 0; i < gridPoints; i += 1) {
    rawLogs.push(low + ((high - low) * i) / (gridPoints - 1))
  }
  rawLogs.push(logPrior)
  // 去重并升序排列（保持与 Python sorted(set(logs + [log(prior)])) 一致）
  rawLogs.sort((a, b) => a - b)
  const logs = []
  for (const val of rawLogs) {
    if (logs.length === 0 || Math.abs(val - logs[logs.length - 1]) > 1e-12) {
      logs.push(val)
    }
  }

  const losses = new Array(logs.length)
  let bestIdx = 0
  let minLoss = Infinity
  for (let i = 0; i < logs.length; i += 1) {
    const logH = logs[i]
    const h = Math.exp(logH)
    let loss = 0.5 * ((logH - logPrior) / sigma) ** 2
    for (let j = 0; j < validSamples.length; j += 1) {
      const s = validSamples[j]
      const rawProb = recallPrediction(s.elapsed_days, h)
      const prob = clamp(rawProb, 1e-12, 1 - 1e-12)
      loss -= Math.log(s.recalled === 1 ? prob : 1 - prob)
    }
    losses[i] = loss
    if (loss < minLoss) {
      minLoss = loss
      bestIdx = i
    }
  }

  // 插入精确先验点会使网格非均匀，必须按区间宽度积分避免双计
  const edges = [logs[0]]
  for (let i = 0; i < logs.length - 1; i += 1) {
    edges.push((logs[i] + logs[i + 1]) / 2)
  }
  edges.push(logs[logs.length - 1])

  const weights = new Array(logs.length)
  let totalWeight = 0
  for (let i = 0; i < logs.length; i += 1) {
    const width = Math.max(0, edges[i + 1] - edges[i])
    const w = Math.exp(minLoss - losses[i]) * width
    weights[i] = w
    totalWeight += w
  }

  const quantile = (q) => {
    if (totalWeight <= 0) return priorH
    let cumulative = 0
    for (let i = 0; i < logs.length; i += 1) {
      cumulative += weights[i] / totalWeight
      if (cumulative >= q) return Math.exp(logs[i])
    }
    return Math.exp(logs[logs.length - 1])
  }

  return {
    status: validSamples.length > 0 ? 'fitted_uncalibrated' : 'prior_only',
    sample_count: validSamples.length,
    half_life_days: round4(Math.exp(logs[bestIdx])),
    model_interval_90_days: [round4(quantile(0.05)), round4(quantile(0.95))],
    interval_kind: 'conditional_quadrature_posterior_not_calibrated',
    fit_method: 'bounded_log_half_life_grid_MAP',
    at_parameter_bound: bestIdx === 0 || bestIdx === logs.length - 1,
    source_event_ids: validSamples.map((s) => s.id),
  }
}

/** 聚合其他错因中的有效延迟回忆样本，拟合用户个体全局半衰期先验（排除自身避免双重计权）。 */
export function fitUserHalfLife(mistakes = [], excludeId = '') {
  const allSamples = []
  if (Array.isArray(mistakes)) {
    for (const m of mistakes) {
      if (excludeId && m?.id === excludeId) continue
      if (!Array.isArray(m?.review_samples)) continue
      for (const s of m.review_samples) {
        allSamples.push(s)
      }
    }
  }
  return fitHalfLife(allSamples)
}

/** Beta(1,1) 平滑失误风险估计（对齐 scripts/learning_models.py:skill_risks）。 */
export function computeBetaRisk(correct = 0, incorrect = 0) {
  const c = Math.max(0, Math.floor(Number(correct) || 0))
  const inc = Math.max(0, Math.floor(Number(incorrect) || 0))
  return (inc + 1) / (c + inc + 2)
}

/** 给定拟合半衰期与目标保持率 R*，反解推荐复测间隔（天）。 */
export function intervalDaysForRetention(halfLifeDays, targetRetention = 0.85) {
  const h = Math.max(MISTAKE_MODEL_POLICY.minimum_half_life_days, Number(halfLifeDays) || MISTAKE_MODEL_POLICY.prior_half_life_days)
  const r = clamp(Number(targetRetention) || 0.85, 0.7, 0.96)
  const raw = (-h * Math.log(r)) / Math.LN2
  return clamp(raw, 0.5, MISTAKE_MODEL_POLICY.maximum_half_life_days)
}

function appendEpisode(existing, entry) {
  const list = Array.isArray(existing) ? existing.slice() : []
  list.push(entry)
  return list.slice(-MAX_EPISODES)
}

function appendSample(existing, sample) {
  const list = Array.isArray(existing) ? existing.slice() : []
  list.push(sample)
  return list.slice(-MAX_REVIEW_SAMPLES)
}

function normalizeOutcome(rawOutcome) {
  const k = String(rawOutcome || '').trim().toLowerCase()
  if (k === 'independent_pass' || k === 'independent' || k === 'pass' || k === 'good' || k === 'correct') {
    return 'independent_pass'
  }
  if (k === 'assisted_pass' || k === 'assisted' || k === 'hint' || k === 'hinted' || k === 'hard') {
    return 'assisted_pass'
  }
  if (k === 'fail' || k === 'incorrect' || k === 'wrong' || k === 'relapse' || k === 'again') {
    return 'fail'
  }
  return 'independent_pass'
}

/** 将旧版或残缺错因条目无损归一化为 v2.0 结构化遗忘曲线条目。 */
export function normalizeMistakeEntry(raw = {}, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString()
  const count = Math.max(1, Math.floor(Number(raw.count) || 1))
  const rawStatus = String(raw.status || 'active')
  const isLegacyResolved = rawStatus === 'resolved'
  let status = 'active'
  if (rawStatus === 'consolidating' || rawStatus === 'stable') status = rawStatus
  else if (isLegacyResolved) status = 'consolidating'

  const halfLifeRaw = Number(raw.half_life_days)
  const halfLifeDays =
    Number.isFinite(halfLifeRaw) && halfLifeRaw >= MISTAKE_MODEL_POLICY.minimum_half_life_days
      ? clamp(halfLifeRaw, MISTAKE_MODEL_POLICY.minimum_half_life_days, MISTAKE_MODEL_POLICY.maximum_half_life_days)
      : MISTAKE_MODEL_POLICY.prior_half_life_days

  let dueAt = Number(raw.due_at)
  if (!Number.isFinite(dueAt) || dueAt < 0) dueAt = 0
  if (isLegacyResolved && dueAt === 0) {
    // 旧版“已改掉”迁移到巩固区，温和排在 3 天后抽测
    dueAt = nowMs + 3 * DAY_MS
  }

  let anchorAt = typeof raw.anchor_at === 'string' && !Number.isNaN(Date.parse(raw.anchor_at))
    ? raw.anchor_at
    : null
  if (isLegacyResolved && !anchorAt) {
    anchorAt = typeof raw.updated_at === 'string' && !Number.isNaN(Date.parse(raw.updated_at))
      ? raw.updated_at
      : nowIso
  }

  const reviewSamples = Array.isArray(raw.review_samples)
    ? raw.review_samples
        .filter((s) => s && typeof s === 'object' && Number.isFinite(Number(s.elapsed_days)) && (s.recalled === 0 || s.recalled === 1))
        .slice(-MAX_REVIEW_SAMPLES)
    : []

  const episodes = Array.isArray(raw.episodes)
    ? raw.episodes.filter((e) => e && typeof e === 'object').slice(-MAX_EPISODES)
    : []

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `err-${randomUUID().slice(0, 8)}`,
    title: String(raw.title || '').trim().slice(0, 80),
    detail: String(raw.detail || '').trim().slice(0, 1500),
    subject: String(raw.subject || '').trim().slice(0, 40),
    category: String(raw.category || '').trim().slice(0, 20),
    first_divergence: String(raw.first_divergence || '').trim().slice(0, 300),
    check_cue: String(raw.check_cue || '').trim().slice(0, 200),
    count,
    relapse_count: Math.max(0, Math.floor(Number(raw.relapse_count) || 0)),
    independent_correct: Math.max(0, Math.floor(Number(raw.independent_correct) || 0)),
    independent_incorrect: Math.max(0, Math.floor(Number(raw.independent_incorrect) || 0)),
    assisted_count: Math.max(0, Math.floor(Number(raw.assisted_count) || 0)),
    independent_streak: Math.max(0, Math.floor(Number(raw.independent_streak) || 0)),
    status,
    half_life_days: round4(halfLifeDays),
    anchor_at: anchorAt,
    due_at: status === 'active' ? 0 : dueAt,
    review_samples: reviewSamples,
    episodes,
    created_at: typeof raw.created_at === 'string' && raw.created_at ? raw.created_at : nowIso,
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : nowIso,
  }
}

/** 计算当前时刻某条错因的预测保持率百分比（0..100），无锚点返回 null。 */
export function mistakeRetrievabilityPct(mistake, nowMs = Date.now()) {
  if (!mistake?.anchor_at) return null
  const anchorMs = Date.parse(mistake.anchor_at)
  if (Number.isNaN(anchorMs)) return null
  const elapsedDays = Math.max(0, (nowMs - anchorMs) / DAY_MS)
  const h = Number(mistake.half_life_days) || MISTAKE_MODEL_POLICY.prior_half_life_days
  return Math.round(recallPrediction(elapsedDays, h) * 100)
}

/** 判断巩固/稳固中的错因是否已到期需要回来重测。 */
export function isMistakeDueForRetest(mistake, nowMs = Date.now()) {
  if (!mistake || mistake.status === 'active') return false
  const due = Number(mistake.due_at) || 0
  return due > 0 && due <= nowMs
}

/**
 * 用户点「已改掉」：不删除、不消失、不伪造独立通过样本！
 * 依据用户全局 MAP 半衰期 + 本条错因 MAP 半衰期 + Beta(1,1) 失误风险，
 * 保守安排首次复测（若多次犯错或曾复发则更早回来确认）。
 */
export function markMistakeSelfFixed(mistake, allMistakes = [], nowMs = Date.now(), opts = {}) {
  const nowIso = new Date(nowMs).toISOString()
  const locale = opts.locale || 'zh-CN'
  const targetRetention = clamp(Number(opts.targetRetention) || 0.85, 0.7, 0.96)
  const userFit = fitUserHalfLife(allMistakes, mistake.id)
  const itemFit = fitHalfLife(mistake.review_samples, { priorHalfLifeDays: userFit.half_life_days })
  const risk = computeBetaRisk(mistake.independent_correct, mistake.independent_incorrect + (mistake.count || 1))
  const effectiveHalfLife = clamp(
    itemFit.half_life_days * (1.25 - 0.6 * risk),
    MISTAKE_MODEL_POLICY.minimum_half_life_days,
    MISTAKE_MODEL_POLICY.maximum_half_life_days,
  )
  const rawDays = intervalDaysForRetention(effectiveHalfLife, targetRetention)
  // 尚未经过延迟独立验证的自评条目施加上限保护，避免“刚看懂就排太远”
  const capDays = (mistake.relapse_count > 0 || (mistake.count || 1) >= 3) ? 1.5 : 3.0
  const nextDays = round2(clamp(rawDays, 0.5, capDays))

  mistake.status = 'consolidating'
  mistake.half_life_days = round4(itemFit.half_life_days)
  mistake.anchor_at = mistake.anchor_at || nowIso
  mistake.due_at = nowMs + Math.round(nextDays * DAY_MS)
  mistake.updated_at = nowIso
  mistake.episodes = appendEpisode(mistake.episodes, {
    at: nowIso,
    outcome: 'self_fixed',
    note: opts.note ? String(opts.note).slice(0, 120) : '标为已改掉，进入遗忘曲线巩固',
  })

  return {
    mistake,
    intervalDays: nextDays,
    label: formatInterval(nextDays * DAY_MS, locale),
    halfLifeDays: mistake.half_life_days,
    risk: round4(risk),
  }
}

/**
 * 由 AI 自主判别或自动归档调用：驱动错因遗忘曲线前进或回流重测。
 * - independent_pass: 拉长半衰期与复测间隔（满足证据门禁晋升 stable）
 * - assisted_pass:    看提示做对，绝不跳过独立验证，固定次日复测（不增半衰期）
 * - fail:             再次答错/复发，打回 active 队列，缩短半衰期，记录 relapse_count
 */
export function recordMistakeOutcome(mistake, rawOutcome, allMistakes = [], nowMs = Date.now(), opts = {}) {
  const outcome = normalizeOutcome(rawOutcome)
  const nowIso = new Date(nowMs).toISOString()
  const locale = opts.locale || 'zh-CN'
  const targetRetention = clamp(Number(opts.targetRetention) || 0.85, 0.7, 0.96)
  const note = String(opts.note || '').trim().slice(0, 180)
  const userFit = fitUserHalfLife(allMistakes, mistake.id)

  const anchorMs = mistake.anchor_at ? Date.parse(mistake.anchor_at) : NaN
  const elapsedDays = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / DAY_MS) : null

  let intervalDays = 0
  let label = ''

  if (outcome === 'fail') {
    const prevHalfLife = Number(mistake.half_life_days) || MISTAKE_MODEL_POLICY.prior_half_life_days
    const wasConsolidating = mistake.status === 'consolidating' || mistake.status === 'stable'
    mistake.count = (Number(mistake.count) || 0) + 1
    mistake.independent_incorrect = (Number(mistake.independent_incorrect) || 0) + 1
    mistake.independent_streak = 0
    if (wasConsolidating) {
      mistake.relapse_count = (Number(mistake.relapse_count) || 0) + 1
    }
    if (elapsedDays !== null && elapsedDays >= MISTAKE_MODEL_POLICY.minimum_elapsed_days) {
      mistake.review_samples = appendSample(mistake.review_samples, {
        id: `ms-${randomUUID().slice(0, 8)}`,
        at: nowIso,
        anchor_at: mistake.anchor_at,
        elapsed_days: round2(elapsedDays),
        recalled: 0,
        outcome: 'fail',
      })
      const fit = fitHalfLife(mistake.review_samples, { priorHalfLifeDays: userFit.half_life_days })
      // 复发失败必须切实收紧半衰期，避免仅凭旧成功惯性高估保持率
      mistake.half_life_days = round4(Math.max(0.5, Math.min(fit.half_life_days, prevHalfLife * 0.75)))
    } else {
      mistake.half_life_days = round4(Math.max(0.5, prevHalfLife * 0.6))
    }
    // 严格对齐 learning_models.py：失败打断旧锚点
    mistake.anchor_at = null
    mistake.status = 'active'
    mistake.due_at = 0
    mistake.updated_at = nowIso
    mistake.episodes = appendEpisode(mistake.episodes, {
      at: nowIso,
      outcome: 'fail',
      note: note || (wasConsolidating ? '巩固期复发，已打回重测' : '再次踩坑'),
    })
    label = locale.toLowerCase().startsWith('en') ? 'Now' : '立即重测'
    return { mistake, outcome, intervalDays: 0, label, halfLifeDays: mistake.half_life_days }
  }

  if (outcome === 'assisted_pass') {
    mistake.assisted_count = (Number(mistake.assisted_count) || 0) + 1
    // 严格对齐 reducer.py:_review_time()：辅助正确只安排次日再确认，不增加 independent_correct 与半衰期
    intervalDays = 1
    mistake.status = 'consolidating'
    mistake.anchor_at = null
    mistake.due_at = nowMs + DAY_MS
    mistake.updated_at = nowIso
    mistake.episodes = appendEpisode(mistake.episodes, {
      at: nowIso,
      outcome: 'assisted_pass',
      note: note || '看提示做对，次日独立再确认',
    })
    label = formatInterval(DAY_MS, locale)
    return { mistake, outcome, intervalDays, label, halfLifeDays: mistake.half_life_days }
  }

  // independent_pass：无提示独立做对
  mistake.independent_correct = (Number(mistake.independent_correct) || 0) + 1
  mistake.independent_streak = (Number(mistake.independent_streak) || 0) + 1

  if (elapsedDays !== null && elapsedDays >= MISTAKE_MODEL_POLICY.minimum_elapsed_days) {
    mistake.review_samples = appendSample(mistake.review_samples, {
      id: `ms-${randomUUID().slice(0, 8)}`,
      at: nowIso,
      anchor_at: mistake.anchor_at,
      elapsed_days: round2(elapsedDays),
      recalled: 1,
      outcome: 'independent_pass',
    })
    const fit = fitHalfLife(mistake.review_samples, { priorHalfLifeDays: userFit.half_life_days })
    mistake.half_life_days = round4(fit.half_life_days)
    const mapDays = intervalDaysForRetention(fit.half_life_days, targetRetention)
    const reducerExpand = Math.max(3, Math.min(365, elapsedDays * 2))
    intervalDays = round2(clamp(Math.max(mapDays, reducerExpand), 2, 365))
  } else {
    const variantLevel = String(opts.variantLevel || '').toLowerCase()
    const baseDays =
      variantLevel === 'mixed_transfer'
        ? 14
        : variantLevel === 'near_transfer' || variantLevel === 'boundary'
          ? 7
          : 3
    const fit = fitHalfLife(mistake.review_samples, { priorHalfLifeDays: userFit.half_life_days })
    const mapDays = intervalDaysForRetention(fit.half_life_days, targetRetention)
    // 随连续独立答对平滑拉长，无延迟样本时保守封顶 14 天
    const streakFactor = Math.min(4, mistake.independent_streak)
    intervalDays = round2(clamp(Math.max(baseDays, mapDays * (0.7 + 0.3 * streakFactor)), 2, 14))
    mistake.half_life_days = round4(Math.max(fit.half_life_days, intervalDays * 0.8))
  }

  mistake.anchor_at = nowIso
  mistake.due_at = nowMs + Math.round(intervalDays * DAY_MS)
  mistake.updated_at = nowIso

  const hasDelayedPass = mistake.review_samples.some((s) => s.recalled === 1 && s.elapsed_days >= 1)
  if (
    mistake.independent_correct >= 2 &&
    hasDelayedPass &&
    mistake.half_life_days >= 14 &&
    intervalDays >= 14
  ) {
    mistake.status = 'stable'
  } else {
    mistake.status = 'consolidating'
  }

  mistake.episodes = appendEpisode(mistake.episodes, {
    at: nowIso,
    outcome: 'independent_pass',
    note: note || '独立答对',
  })
  label = formatInterval(intervalDays * DAY_MS, locale)
  return { mistake, outcome, intervalDays, label, halfLifeDays: mistake.half_life_days }
}

function normalizeExactKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s,.;:!?，。；：！？、'"“”‘’()（）[\]【】]+/g, '')
}

function extractSimilarityTokens(text) {
  let cleaned = String(text || '').toLowerCase()
  for (const re of STOPWORD_PATTERNS) {
    cleaned = cleaned.replace(re, ' ')
  }
  const tokens = new Set()
  // 中文 2-gram
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(run.slice(i, i + 2))
      }
    }
  }
  // 英文词元（>= 2 字母）
  const words = cleaned.match(/[a-z]{2,}/g) || []
  for (const w of words) tokens.add(w)
  return tokens
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

/**
 * 双层语义归并查找：
 * 1) 优先匹配显式 matchedMistakeId；
 * 2) 归一化标题精确匹配（含巩固/稳固中条目，支持复发归并）；
 * 3) 中文 2-gram + 英文词元 Jaccard 相似度匹配（同科目 >= 0.45，跨科目 >= 0.65）。
 */
export function findSimilarMistake(items = [], candidate = {}) {
  if (!Array.isArray(items) || items.length === 0) return null

  const matchedId = String(candidate.matchedMistakeId ?? candidate.matched_mistake_id ?? '').trim()
  if (matchedId) {
    const byId = items.find((it) => it && it.id === matchedId)
    if (byId) return byId
  }

  const candTitle = String(candidate.title || '').trim()
  if (!candTitle) return null
  const exactKey = normalizeExactKey(candTitle)
  if (exactKey) {
    const byExact = items.find((it) => it && normalizeExactKey(it.title) === exactKey)
    if (byExact) return byExact
  }

  const candTokens = extractSimilarityTokens(candTitle)
  if (candTokens.size === 0) return null
  const candSub = String(candidate.subject || '').trim().toLowerCase()

  let bestItem = null
  let bestScore = 0
  for (const item of items) {
    if (!item || !item.title) continue
    const itemTokens = extractSimilarityTokens(item.title)
    const sim = jaccardSimilarity(candTokens, itemTokens)
    const itemSub = String(item.subject || '').trim().toLowerCase()
    const sameSubject = !candSub || !itemSub || candSub === itemSub
    const threshold = sameSubject ? 0.45 : 0.65
    if (sim >= threshold && sim > bestScore) {
      bestScore = sim
      bestItem = item
    }
  }
  return bestItem
}
