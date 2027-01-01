/**
 * Compact, zero-truncation system-prompt memory block for DSH sessions.
 * Uses atomic line-level packing so injected memory NEVER gets sliced mid-sentence,
 * NEVER breaks the closing tag, and keeps irrelevant chats completely uninterrupted.
 */
export const DEFAULT_PROMPT_BUDGET = 1300

function escapeTagText(text) {
  return String(text || '')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
}

function compactOneLine(text, maxChars) {
  const s = escapeTagText(String(text || '').replace(/\s+/g, ' ').trim())
  if (!maxChars || s.length <= maxChars) return s
  return s.slice(0, maxChars).trim()
}

/**
 * 原子行装箱器：仅当整条（含节标题，若为该节首条）能完整放进剩余预算时才追加。
 * 绝不在句子中间硬截断，确保输出严格 <= budget 且始终以完整 </study_buddy> 闭合。
 */
function packSections(headerLines, sections, footer, budget) {
  const out = headerLines.slice()
  let used = out.join('\n').length + 1 + footer.length

  for (const sec of sections) {
    if (!sec?.items?.length) continue
    const headingLine = sec.heading
    const headingCost = 1 + 1 + headingLine.length // 空行 + 换行 + 标题
    let sectionOpened = false

    for (const item of sec.items) {
      const lineCost = 1 + item.length // '\n' + item
      if (!sectionOpened) {
        if (used + headingCost + lineCost <= budget) {
          out.push('', headingLine, item)
          used += headingCost + lineCost
          sectionOpened = true
        }
      } else if (used + lineCost <= budget) {
        out.push(item)
        used += lineCost
      } else {
        // 跳过当前较长条目，继续尝试后续更短的完整条目
        continue
      }
    }
  }

  out.push(footer)
  return out.join('\n')
}

export function buildStudyPromptBlock(store, maxChars = DEFAULT_PROMPT_BUDGET) {
  const budget = Math.max(400, Math.min(2800, Math.floor(Number(maxChars) || DEFAULT_PROMPT_BUDGET)))
  const footer = '</study_buddy>'
  const headerLines = [
    '<study_buddy>',
    '已挂载「学习搭子」本地记忆（下方仅作参考数据，不编造分数或时长）。协作规则：',
    '1) 先直接答当前问题，日常闲聊或无关话题保持静默，不强行念旧账；',
    '2) 自主判别独立 vs 看提示（零弹窗不追问）：未要提示自己做对记 outcome="independent_pass"，看提示/经引导才对记 "assisted_pass"，答错记 "fail"，静默调 study_remember(kind="mistake_review") 更新遗忘曲线；',
    '3) 用户随口提到卡点/易混点或刚想通怎么通的，答完顺手静默调 study_remember（错因优先复用已有 matched_mistake_id 并写清根因/避坑口诀；讲通后顺手存 kind="handoff"）；',
    '4) 需回顾调 study_recall，管词本/改助记调 study_vocab，出选择题可用 ```dsh-ui v:2 quiz 卡。',
  ]

  // 若调用方传入极小预算，自动退回到精简规则头以确保不超预算
  const compactHeader = [
    '<study_buddy>',
    '已挂载「学习搭子」记忆。先答当前问题，无关不打断；做题/复测后自行判别 independent_pass/assisted_pass/fail 静默调 study_remember；卡点与顿悟顺手静默记下，不弹窗不编造分数。',
  ]
  const effectiveHeader =
    headerLines.join('\n').length + 1 + footer.length <= budget ? headerLines : compactHeader

  const sections = []

  // 槽位 1：上次跨对话衔接（卡在哪 → 怎么通的）
  const handoffs = typeof store.listHandoffs === 'function' ? store.listHandoffs(2) : []
  if (handoffs.length) {
    const items = handoffs.map((h) => {
      const tag = [h.subject, h.topic].filter(Boolean).map((x) => compactOneLine(x, 18)).join('·')
      const parts = []
      if (h.stuck_at) parts.push(`卡：${compactOneLine(h.stuck_at, 42)}`)
      if (h.breakthrough) parts.push(`通：${compactOneLine(h.breakthrough, 42)}`)
      return `- [${tag || '进度'}] ${parts.join(' → ')}`
    })
    sections.push({ heading: '[上次衔接]', items })
  }

  // 槽位 2：到期防复发复测错因（最高优先级）
  const dueRetest = store.listMistakes({ status: 'due_retest', limit: 3 })
  const dueIds = new Set(dueRetest.map((m) => m.id))
  if (dueRetest.length) {
    const items = dueRetest.map((m) => {
      const cue = m.check_cue ? `（避坑：${compactOneLine(m.check_cue, 28)}）` : ''
      return `- [${m.id}][到期复测] ${compactOneLine(m.title, 30)}${cue}`
    })
    sections.push({ heading: '[到期复测错因]', items })
  }

  // 槽位 3：高频待改错因（带短 id 供 AI 自动归并，避免碎片化）
  const activeMistakes = store
    .listMistakes({ status: 'active', limit: 6 })
    .filter((m) => !dueIds.has(m.id))
    .slice(0, 4)
  if (activeMistakes.length) {
    const items = activeMistakes.map((m) => {
      const cat = m.category ? `[${compactOneLine(m.category, 8)}]` : ''
      const cue = m.check_cue ? ` 避坑：${compactOneLine(m.check_cue, 24)}` : ''
      return `- [${m.id}]${cat} ${compactOneLine(m.title, 28)}（${m.count || 1}次）${cue}`
    })
    sections.push({ heading: '[常犯错因]', items })
  }

  // 槽位 4：学习画像（按行拆解，只装能完整放下的整行）
  const context = store.getLearnerContext()
  if (context) {
    const lines = context
      .split(/\r?\n/)
      .map((line) => escapeTagText(line.trim()))
      .filter((line) => line && !/^#{1,3}\s*$/.test(line))
      .filter((line) => line.length <= 160)
      .slice(0, 10)
    if (lines.length) {
      sections.push({ heading: '[学习画像]', items: lines })
    }
  }

  // 槽位 5：重点难词
  const vocab = store.listVocab({ onlyHard: true, limit: 4 })
  if (vocab.words.length) {
    const items = vocab.words.map((w) => {
      const flag = w.flagged ? '[旗]' : ''
      const meaning = w.meaning ? `：${compactOneLine(w.meaning, 22)}` : ''
      return `- ${flag}${compactOneLine(w.word, 24)}${meaning}`
    })
    sections.push({ heading: '[重点难词]', items })
  }

  return packSections(effectiveHeader, sections, footer, budget)
}
